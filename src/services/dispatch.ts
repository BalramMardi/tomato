import crypto from 'node:crypto';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { LocationStore } from '../location/index.js';
import { AppError } from '../lib/errors.js';
import {
  angleDifferenceDegrees,
  bearingDegrees,
  computeBatchDetourRatio,
  computeOrderEtaSeconds,
  formatEtaText,
  haversineKm,
} from '../lib/geo.js';
import { isUniqueConstraintError, JobQueue } from '../queue/queue.js';
import type { AuthUser, OfferRecord, OrderRecord, RiderRecord } from '../types.js';

interface CandidateScore {
  rider: RiderRecord;
  distance_km: number;
  score: number;
  is_batched: boolean;
  batch_with_order_id: string | null;
}

export class DispatchService {
  private totalOffersCreated = 0;
  private totalOffersExpired = 0;
  private totalAssignments = 0;
  private totalBatchedAssignments = 0;

  constructor(
    private readonly config: Config,
    private readonly db: Database,
    private readonly locationStore: LocationStore,
    private readonly eventBus: EventBus,
    private readonly jobQueue: JobQueue,
  ) {}

  async processDispatchJob(payload: {
    order_id: string;
    tried_rider_ids?: string[];
    retry_count?: number;
  }): Promise<{ action: string; offer_id?: string; rider_id?: string }> {
    const { order_id: orderId } = payload;
    const now = Date.now();
    const order = await this.db.get<OrderRecord>(`SELECT * FROM orders WHERE id = ?`, [orderId]);
    if (!order || order.status !== 'READY' || order.assigned_rider_id) {
      return { action: 'skipped_not_ready_or_assigned' };
    }

    // Expire any stale pending offer for this order first
    await this.db.run(
      `UPDATE offers SET status = 'EXPIRED', responded_at = ?
       WHERE order_id = ? AND status = 'PENDING' AND expires_at <= ?`,
      [now, orderId, now],
    );

    const activeOffer = await this.db.get<OfferRecord>(
      `SELECT * FROM offers WHERE order_id = ? AND status = 'PENDING' AND expires_at > ?`,
      [orderId, now],
    );
    if (activeOffer) {
      return { action: 'skipped_pending_offer_exists', offer_id: activeOffer.id };
    }

    // Load per-rider offer history for this order so untried eligible riders go first
    // (nearest first), and once all eligible riders have been tried we rotate fairly
    // by least-recently-offered (tie-broken by fewer offers, then score/distance).
    const offerHistoryRows = await this.db.all<{
      rider_id: string;
      cnt: number | string;
      last_offered_at: number | string;
    }>(
      `SELECT rider_id, COUNT(*) as cnt, MAX(created_at) as last_offered_at
       FROM offers WHERE order_id = ? GROUP BY rider_id`,
      [orderId],
    );
    const offerHistory = new Map<string, { count: number; last_offered_at: number }>();
    for (const row of offerHistoryRows) {
      offerHistory.set(row.rider_id, {
        count: Number(row.cnt),
        last_offered_at: Number(row.last_offered_at),
      });
    }
    const excludedSet = new Set<string>(payload.tried_rider_ids ?? []);

    const radiusRings = Array.from(
      new Set([
        Math.min(3, this.config.dispatchRadiusKm),
        Math.min(6, this.config.dispatchRadiusKm),
        this.config.dispatchRadiusKm,
      ]),
    ).sort((a, b) => a - b);

    const compareCandidates = (
      a: CandidateScore & { offer_count: number; last_offered_at: number },
      b: CandidateScore & { offer_count: number; last_offered_at: number },
    ): number => {
      const aTried = a.offer_count > 0 ? 1 : 0;
      const bTried = b.offer_count > 0 ? 1 : 0;
      if (aTried !== bTried) return aTried - bTried;
      if (a.last_offered_at !== b.last_offered_at) return a.last_offered_at - b.last_offered_at;
      if (a.offer_count !== b.offer_count) return a.offer_count - b.offer_count;
      return a.score - b.score;
    };

    const evaluatedRiderIds = new Set<string>();
    let chosen: (CandidateScore & { offer_count: number; last_offered_at: number }) | null = null;

    for (const radiusKm of radiusRings) {
      const nearby = await this.locationStore.findNearest(
        order.pickup_lat,
        order.pickup_lng,
        radiusKm,
        100,
        now,
      );
      if (nearby.length === 0) continue;

      const candidateIds = nearby
        .filter((n) => !excludedSet.has(n.rider_id) && !evaluatedRiderIds.has(n.rider_id))
        .map((n) => n.rider_id);
      if (candidateIds.length === 0) continue;
      for (const id of candidateIds) evaluatedRiderIds.add(id);

      const placeholders = candidateIds.map(() => '?').join(',');
      const riders = await this.db.all<RiderRecord>(
        `SELECT * FROM riders WHERE id IN (${placeholders}) AND active_load < capacity`,
        candidateIds,
      );
      if (riders.length === 0) continue;

      const riderMap = new Map<string, RiderRecord>(riders.map((r) => [r.id, r]));

      // Count pending unexpired offers per candidate rider to avoid dogpiling a single rider
      const pendingRows = await this.db.all<{ rider_id: string; cnt: number | string }>(
        `SELECT rider_id, COUNT(*) as cnt FROM offers
         WHERE rider_id IN (${placeholders}) AND status = 'PENDING' AND expires_at > ?
         GROUP BY rider_id`,
        [...candidateIds, now],
      );
      const pendingCountMap = new Map<string, number>();
      for (const p of pendingRows) {
        pendingCountMap.set(p.rider_id, Number(p.cnt));
      }

      const scored: Array<CandidateScore & { offer_count: number; last_offered_at: number }> = [];

      for (const loc of nearby) {
        const rider = riderMap.get(loc.rider_id);
        if (!rider) continue;
        const pendingOffers = pendingCountMap.get(rider.id) ?? 0;

        // Avoid overloading a rider with too many simultaneous pending offers
        if (rider.active_load + pendingOffers >= rider.capacity) {
          continue;
        }

        const distanceKm = loc.distance_km ?? haversineKm({ lat: loc.lat, lng: loc.lng }, { lat: order.pickup_lat, lng: order.pickup_lng });
        let isBatched = false;
        let batchWithOrderId: string | null = null;
        let score = distanceKm;

        if (rider.active_load === 0) {
          // Slight priority for free riders over busy ones; slight bonus for spare capacity during surge
          score = distanceKm - Math.min(0.2, (rider.capacity - 1) * 0.05);
        } else {
          // Bonus feature: evaluate route batching for a 2nd order on one route
          const activeOrder = await this.db.get<OrderRecord>(
            `SELECT * FROM orders
             WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')
             ORDER BY created_at ASC LIMIT 1`,
            [rider.id],
          );
          if (!activeOrder) continue;

          const pickupGapKm = haversineKm(
            { lat: activeOrder.pickup_lat, lng: activeOrder.pickup_lng },
            { lat: order.pickup_lat, lng: order.pickup_lng },
          );
          if (pickupGapKm > this.config.batchMaxPickupDistanceKm) {
            continue;
          }

          const detourRatio = computeBatchDetourRatio({
            riderStart: { lat: loc.lat, lng: loc.lng },
            orderAPickup: { lat: activeOrder.pickup_lat, lng: activeOrder.pickup_lng },
            orderADropoff: { lat: activeOrder.dropoff_lat, lng: activeOrder.dropoff_lng },
            orderBPickup: { lat: order.pickup_lat, lng: order.pickup_lng },
            orderBDropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
          });

          const bearingA = bearingDegrees(
            { lat: activeOrder.pickup_lat, lng: activeOrder.pickup_lng },
            { lat: activeOrder.dropoff_lat, lng: activeOrder.dropoff_lng },
          );
          const bearingB = bearingDegrees(
            { lat: order.pickup_lat, lng: order.pickup_lng },
            { lat: order.dropoff_lat, lng: order.dropoff_lng },
          );
          const bearingDiff = angleDifferenceDegrees(bearingA, bearingB);

          if (detourRatio > this.config.batchMaxDetourRatio && bearingDiff > 60) {
            continue;
          }

          isBatched = true;
          batchWithOrderId = activeOrder.id;
          // Small detour penalty compared to a brand-new idle rider at the exact same spot
          score = distanceKm + (detourRatio - 1) * 2.0 + 0.35;
        }

        const history = offerHistory.get(rider.id);
        scored.push({
          rider,
          distance_km: Number(distanceKm.toFixed(3)),
          score,
          is_batched: isBatched,
          batch_with_order_id: batchWithOrderId,
          offer_count: history?.count ?? 0,
          last_offered_at: history?.last_offered_at ?? 0,
        });
      }

      if (scored.length > 0) {
        scored.sort(compareCandidates);
        if (!chosen || compareCandidates(scored[0], chosen) < 0) {
          chosen = scored[0];
        }
        // Fast path: stop expanding rings once we have an untried eligible rider in the nearest ring.
        // Otherwise keep scanning outward so untried riders in outer rings go before repeating tried riders.
        if (chosen.offer_count === 0) {
          break;
        }
      }
    }

    if (!chosen) {
      // No eligible rider available right now: schedule retry with backoff
      const retryCount = (payload.retry_count ?? 0) + 1;
      const delayMs = Math.min(10_000, 1000 * Math.min(retryCount, 5));
      await this.jobQueue.enqueue({
        type: 'dispatch_order',
        payload: { order_id: orderId, tried_rider_ids: [], retry_count: retryCount },
        dedupeKey: `dispatch:${orderId}:retry:${retryCount}`,
        runAtMs: now + delayMs,
      });
      return { action: 'requeued_no_rider' };
    }

    const offerId = `off_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const expiresAt = now + this.config.offerTtlSeconds * 1000;

    let created = false;
    try {
      await this.db.withTransaction(async (tx) => {
        const freshOrder = await tx.get<OrderRecord>(
          this.db.kind === 'postgres'
            ? `SELECT * FROM orders WHERE id = ? FOR UPDATE`
            : `SELECT * FROM orders WHERE id = ?`,
          [orderId],
        );
        if (!freshOrder || freshOrder.status !== 'READY' || freshOrder.assigned_rider_id) {
          return;
        }

        const freshRider = await tx.get<RiderRecord>(
          this.db.kind === 'postgres'
            ? `SELECT * FROM riders WHERE id = ? FOR UPDATE`
            : `SELECT * FROM riders WHERE id = ?`,
          [chosen!.rider.id],
        );
        if (!freshRider || freshRider.active_load >= freshRider.capacity) {
          return;
        }

        await tx.run(
          `INSERT INTO offers (id, order_id, rider_id, status, distance_km, is_batched, batch_with_order_id, expires_at, created_at)
           VALUES (?, ?, ?, 'PENDING', ?, ?, ?, ?, ?)`,
          [
            offerId,
            orderId,
            chosen!.rider.id,
            chosen!.distance_km,
            chosen!.is_batched ? 1 : 0,
            chosen!.batch_with_order_id,
            expiresAt,
            now,
          ],
        );

        await tx.run(
          `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, 'OFFER_SENT', 'READY', 'READY', ?, 'system', ?, ?)`,
          [
            orderId,
            chosen!.rider.id,
            JSON.stringify({
              offer_id: offerId,
              distance_km: chosen!.distance_km,
              is_batched: chosen!.is_batched,
              batch_with_order_id: chosen!.batch_with_order_id,
              expires_at: new Date(expiresAt).toISOString(),
            }),
            now,
          ],
        );

        await this.jobQueue.enqueue(
          {
            type: 'offer_timeout',
            payload: { offer_id: offerId, order_id: orderId, rider_id: chosen!.rider.id },
            dedupeKey: `timeout:${offerId}`,
            runAtMs: expiresAt,
          },
          tx,
        );
        created = true;
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return { action: 'skipped_concurrent_offer_created' };
      }
      throw err;
    }

    if (!created) {
      // Candidate lost capacity or order state changed; retry dispatch promptly
      await this.jobQueue.enqueue({
        type: 'dispatch_order',
        payload: { order_id: orderId, retry_count: (payload.retry_count ?? 0) + 1 },
        runAtMs: now + 200,
      });
      await this.eventBus.notifyDispatchQueue();
      return { action: 'requeued_state_changed' };
    }

    this.totalOffersCreated += 1;

    await this.eventBus.publishOrderEvent({
      event: 'offer',
      order_id: orderId,
      data: {
        offer_id: offerId,
        rider_id: chosen.rider.id,
        status: 'PENDING',
        distance_km: chosen.distance_km,
        is_batched: chosen.is_batched,
        expires_at: new Date(expiresAt).toISOString(),
      },
      ts: new Date(now).toISOString(),
    });

    return { action: 'offer_created', offer_id: offerId, rider_id: chosen.rider.id };
  }

  async processOfferTimeoutJob(payload: {
    offer_id: string;
    order_id: string;
    rider_id: string;
  }): Promise<{ action: string }> {
    const now = Date.now();
    let shouldRedispatch = false;

    await this.db.withTransaction(async (tx) => {
      const res = await tx.run(
        `UPDATE offers SET status = 'EXPIRED', responded_at = ?
         WHERE id = ? AND status = 'PENDING' AND expires_at <= ?`,
        [now, payload.offer_id, now],
      );
      if (res.rowCount !== 1) {
        return;
      }

      const order = await tx.get<OrderRecord>(`SELECT * FROM orders WHERE id = ?`, [payload.order_id]);
      if (!order || order.status !== 'READY' || order.assigned_rider_id) {
        return;
      }

      await tx.run(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
         VALUES (?, 'OFFER_EXPIRED', 'READY', 'READY', ?, 'system', ?, ?)`,
        [
          payload.order_id,
          payload.rider_id,
          JSON.stringify({ offer_id: payload.offer_id }),
          now,
        ],
      );

      await this.jobQueue.enqueue(
        {
          type: 'dispatch_order',
          payload: { order_id: payload.order_id },
          dedupeKey: `dispatch:${payload.order_id}:after:${payload.offer_id}`,
          runAtMs: now,
        },
        tx,
      );
      shouldRedispatch = true;
    });

    if (shouldRedispatch) {
      this.totalOffersExpired += 1;
      await this.eventBus.notifyDispatchQueue();
      await this.eventBus.publishOrderEvent({
        event: 'offer',
        order_id: payload.order_id,
        data: {
          offer_id: payload.offer_id,
          rider_id: payload.rider_id,
          status: 'EXPIRED',
        },
        ts: new Date(now).toISOString(),
      });
      return { action: 'expired_and_redispatched' };
    }

    return { action: 'noop' };
  }

  async acceptOffer(params: {
    riderId: string;
    offerId: string;
    user: AuthUser;
    nowMs?: number;
  }): Promise<{
    offer_id: string;
    order_id: string;
    rider_id: string;
    assigned_at: string;
    is_batched: boolean;
    batch_with_order_id: string | null;
    eta_seconds: number | null;
    eta_text: string | null;
  }> {
    const { riderId, offerId, user } = params;
    const now = params.nowMs ?? Date.now();

    if (user.role !== 'admin' && (user.role !== 'rider' || user.sub !== riderId)) {
      throw new AppError(403, 'FORBIDDEN', 'You can only accept offers assigned to your rider account');
    }

    let expiredError: AppError | null = null;
    let shouldWakeDispatch = false;
    let result: {
      offer_id: string;
      order_id: string;
      rider_id: string;
      assigned_at: string;
      is_batched: boolean;
      batch_with_order_id: string | null;
      eta_seconds: number | null;
      eta_text: string | null;
    } | null = null;

    await this.db.withTransaction(async (tx) => {
      const offer = await tx.get<OfferRecord>(
        this.db.kind === 'postgres'
          ? `SELECT * FROM offers WHERE id = ? FOR UPDATE`
          : `SELECT * FROM offers WHERE id = ?`,
        [offerId],
      );
      if (!offer) {
        throw new AppError(404, 'OFFER_NOT_FOUND', `Offer ${offerId} not found`);
      }
      if (offer.rider_id !== riderId) {
        throw new AppError(403, 'FORBIDDEN', 'Offer does not belong to this rider');
      }

      if (offer.status === 'EXPIRED') {
        throw new AppError(409, 'OFFER_EXPIRED', 'Offer has already expired');
      }
      if (offer.status !== 'PENDING') {
        throw new AppError(
          409,
          'OFFER_NOT_PENDING',
          `Offer cannot be accepted because its status is ${offer.status}`,
          { offer_status: offer.status },
        );
      }

      // Enforce TTL strictly inside the transaction even if the timeout worker hasn't fired yet
      if (offer.expires_at <= now) {
        await tx.run(
          `UPDATE offers SET status = 'EXPIRED', responded_at = ? WHERE id = ? AND status = 'PENDING'`,
          [now, offerId],
        );
        await tx.run(
          `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, 'OFFER_EXPIRED_ON_LATE_ACCEPT', 'READY', 'READY', ?, ?, ?, ?)`,
          [
            offer.order_id,
            riderId,
            user.role,
            JSON.stringify({ offer_id: offerId }),
            now,
          ],
        );
        await this.jobQueue.enqueue(
          {
            type: 'dispatch_order',
            payload: { order_id: offer.order_id },
            dedupeKey: `dispatch:${offer.order_id}:after:${offerId}`,
            runAtMs: now,
          },
          tx,
        );
        shouldWakeDispatch = true;
        expiredError = new AppError(
          409,
          'OFFER_EXPIRED',
          'Offer expired before acceptance; order has been queued for the next rider',
        );
        return;
      }

      // Lock & check order in deterministic order (order -> rider) to prevent deadlocks
      const order = await tx.get<OrderRecord>(
        this.db.kind === 'postgres'
          ? `SELECT * FROM orders WHERE id = ? FOR UPDATE`
          : `SELECT * FROM orders WHERE id = ?`,
        [offer.order_id],
      );
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${offer.order_id} not found`);
      }
      if (order.status !== 'READY' || order.assigned_rider_id !== null) {
        await tx.run(
          `UPDATE offers SET status = 'SUPERSEDED', responded_at = ? WHERE id = ? AND status = 'PENDING'`,
          [now, offerId],
        );
        throw new AppError(
          409,
          'ORDER_ALREADY_ASSIGNED',
          'Order is no longer available for assignment',
          { order_status: order.status, assigned_rider_id: order.assigned_rider_id },
        );
      }

      // Atomic capacity check and increment (also enforced by DB CHECK active_load <= capacity)
      const riderUpdate = await tx.run(
        `UPDATE riders SET active_load = active_load + 1, updated_at = ?
         WHERE id = ? AND active_load < capacity`,
        [now, riderId],
      );
      if (riderUpdate.rowCount !== 1) {
        throw new AppError(
          409,
          'RIDER_AT_CAPACITY',
          'Rider has reached maximum concurrent order capacity',
        );
      }

      // Hard DB guarantee: order_assignments.order_id is PRIMARY KEY
      try {
        await tx.run(
          `INSERT INTO order_assignments (order_id, rider_id, offer_id, assigned_at, status)
           VALUES (?, ?, ?, ?, 'ACTIVE')`,
          [order.id, riderId, offerId, now],
        );
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order was already assigned to another rider');
        }
        throw err;
      }

      const riderLoc = await this.locationStore.getRiderLocation(riderId, now);
      const etaSeconds = computeOrderEtaSeconds({
        status: 'READY',
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
        riderSpeedMps: riderLoc?.speed_mps ?? null,
      });

      // Atomic conditional assignment on orders row
      const orderUpdate = await tx.run(
        `UPDATE orders
         SET assigned_rider_id = ?, assigned_at = ?, eta_seconds = ?, eta_updated_at = ?,
             is_batched = ?, batch_with_order_id = ?, updated_at = ?
         WHERE id = ? AND status = 'READY' AND assigned_rider_id IS NULL`,
        [
          riderId,
          now,
          etaSeconds,
          now,
          offer.is_batched,
          offer.batch_with_order_id,
          now,
          order.id,
        ],
      );
      if (orderUpdate.rowCount !== 1) {
        throw new AppError(409, 'ORDER_ALREADY_ASSIGNED', 'Order was assigned concurrently');
      }

      await tx.run(
        `UPDATE offers SET status = 'ACCEPTED', responded_at = ? WHERE id = ? AND status = 'PENDING'`,
        [now, offerId],
      );
      await tx.run(
        `UPDATE offers SET status = 'SUPERSEDED', responded_at = ?
         WHERE order_id = ? AND id != ? AND status = 'PENDING'`,
        [now, order.id, offerId],
      );

      await tx.run(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
         VALUES (?, 'RIDER_ASSIGNED', 'READY', 'READY', ?, ?, ?, ?)`,
        [
          order.id,
          riderId,
          user.role,
          JSON.stringify({
            offer_id: offerId,
            is_batched: Boolean(offer.is_batched),
            batch_with_order_id: offer.batch_with_order_id,
            eta_seconds: etaSeconds,
          }),
          now,
        ],
      );

      result = {
        offer_id: offerId,
        order_id: order.id,
        rider_id: riderId,
        assigned_at: new Date(now).toISOString(),
        is_batched: Boolean(offer.is_batched),
        batch_with_order_id: offer.batch_with_order_id,
        eta_seconds: etaSeconds,
        eta_text: formatEtaText(etaSeconds),
      };
    });

    if (shouldWakeDispatch) {
      this.totalOffersExpired += 1;
      await this.eventBus.notifyDispatchQueue();
    }

    if (expiredError) {
      throw expiredError;
    }

    this.totalAssignments += 1;
    if (result!.is_batched) {
      this.totalBatchedAssignments += 1;
    }

    await this.eventBus.publishOrderEvent({
      event: 'rider_assigned',
      order_id: result!.order_id,
      data: {
        rider_id: result!.rider_id,
        offer_id: result!.offer_id,
        is_batched: result!.is_batched,
        batch_with_order_id: result!.batch_with_order_id,
        eta_seconds: result!.eta_seconds,
        eta_text: result!.eta_text,
        assigned_at: result!.assigned_at,
      },
      ts: result!.assigned_at,
    });

    return result!;
  }

  async getActiveOffersForRider(riderId: string, user: AuthUser): Promise<{
    offers: Array<{
      offer_id: string;
      order_id: string;
      status: string;
      distance_km: number | null;
      is_batched: boolean;
      batch_with_order_id: string | null;
      expires_at: string;
    }>;
  }> {
    if (user.role !== 'admin' && (user.role !== 'rider' || user.sub !== riderId)) {
      throw new AppError(403, 'FORBIDDEN', 'You can only view offers for your own rider account');
    }

    const now = Date.now();
    // Lazily expire any timed-out offers for this rider
    const expired = await this.db.all<{ id: string; order_id: string }>(
      `SELECT id, order_id FROM offers
       WHERE rider_id = ? AND status = 'PENDING' AND expires_at <= ?`,
      [riderId, now],
    );
    for (const row of expired) {
      await this.processOfferTimeoutJob({ offer_id: row.id, order_id: row.order_id, rider_id: riderId });
    }

    const rows = await this.db.all<OfferRecord>(
      `SELECT * FROM offers
       WHERE rider_id = ? AND status = 'PENDING' AND expires_at > ?
       ORDER BY created_at ASC`,
      [riderId, now],
    );

    return {
      offers: rows.map((r) => ({
        offer_id: r.id,
        order_id: r.order_id,
        status: r.status,
        distance_km: r.distance_km,
        is_batched: Boolean(r.is_batched),
        batch_with_order_id: r.batch_with_order_id,
        expires_at: new Date(r.expires_at).toISOString(),
      })),
    };
  }

  getMetrics() {
    return {
      offers_created: this.totalOffersCreated,
      offers_expired: this.totalOffersExpired,
      assignments_completed: this.totalAssignments,
      batched_assignments: this.totalBatchedAssignments,
    };
  }
}
