import crypto from 'node:crypto';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { LocationStore } from '../location/index.js';
import { AppError } from '../lib/errors.js';
import { computeOrderEtaSeconds, formatEtaText } from '../lib/geo.js';
import { sha256Hex } from '../lib/hmac.js';
import { isUniqueConstraintError, JobQueue } from '../queue/queue.js';
import type { AuthUser, LatLng, OrderDTO, OrderItem, OrderRecord, OrderStatus } from '../types.js';
import { assertLegalTransition, assertRoleCanTransition } from './state-machine.js';
import type { SurgeService } from './surge.js';
import { mapOrderRecordToDTO, TrackingService } from './tracking.js';

export interface CreateOrderInput {
  restaurant_id: string;
  items: OrderItem[];
  dropoff_location: LatLng;
  currency?: string;
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function canonicalizeForHash(input: CreateOrderInput): string {
  return JSON.stringify({
    restaurant_id: input.restaurant_id,
    items: input.items.map((i) => ({
      name: i.name,
      quantity: i.quantity,
      unit_price: roundMoney(i.unit_price),
    })),
    dropoff_location: {
      lat: Number(input.dropoff_location.lat.toFixed(6)),
      lng: Number(input.dropoff_location.lng.toFixed(6)),
    },
    currency: input.currency || 'INR',
  });
}

export class OrderService {
  constructor(
    private readonly config: Config,
    private readonly db: Database,
    private readonly locationStore: LocationStore,
    private readonly eventBus: EventBus,
    private readonly jobQueue: JobQueue,
    private readonly surgeService: SurgeService,
    private readonly trackingService: TrackingService,
  ) {}

  async createOrder(params: {
    user: AuthUser;
    idempotencyKey: string;
    input: CreateOrderInput;
  }): Promise<{ order: OrderDTO; statusCode: number; replayed: boolean }> {
    const { user, idempotencyKey, input } = params;
    const requestHash = sha256Hex(canonicalizeForHash(input));

    // Fast path: check existing idempotency key
    const existing = await this.db.get<{
      request_hash: string;
      status_code: number;
      response_json: string;
    }>(
      `SELECT request_hash, status_code, response_json FROM idempotency_keys
       WHERE user_id = ? AND idempotency_key = ?`,
      [user.sub, idempotencyKey],
    );

    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'Idempotency-Key was already used with a different request payload',
        );
      }
      return {
        order: JSON.parse(existing.response_json) as OrderDTO,
        statusCode: existing.status_code,
        replayed: true,
      };
    }

    const restaurant = await this.db.get<{
      id: string;
      lat: number;
      lng: number;
      avg_prep_seconds: number;
    }>(`SELECT id, lat, lng, avg_prep_seconds FROM restaurants WHERE id = ?`, [
      input.restaurant_id,
    ]);
    if (!restaurant) {
      throw new AppError(404, 'RESTAURANT_NOT_FOUND', `Restaurant ${input.restaurant_id} not found`);
    }

    const surge = await this.surgeService.getZoneSurge(restaurant.lat, restaurant.lng);
    const subtotal = roundMoney(
      input.items.reduce((sum, item) => sum + item.quantity * item.unit_price, 0),
    );
    const deliveryFee = roundMoney(this.config.baseDeliveryFee * surge.surge_multiplier);
    const total = roundMoney(subtotal + deliveryFee);
    const currency = input.currency || 'INR';
    const orderId = `ord_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const now = Date.now();
    const etaSeconds = computeOrderEtaSeconds({
      status: 'PLACED',
      pickup: { lat: restaurant.lat, lng: restaurant.lng },
      dropoff: input.dropoff_location,
      prepSecondsRemaining: restaurant.avg_prep_seconds,
    });

    const record: OrderRecord = {
      id: orderId,
      customer_id: user.sub,
      restaurant_id: restaurant.id,
      assigned_rider_id: null,
      status: 'PLACED',
      payment_status: 'PENDING',
      items_json: JSON.stringify(input.items),
      subtotal,
      delivery_fee: deliveryFee,
      surge_multiplier: surge.surge_multiplier,
      total,
      currency,
      pickup_lat: restaurant.lat,
      pickup_lng: restaurant.lng,
      dropoff_lat: input.dropoff_location.lat,
      dropoff_lng: input.dropoff_location.lng,
      eta_seconds: etaSeconds,
      eta_updated_at: now,
      accepted_at: null,
      ready_at: null,
      assigned_at: null,
      picked_up_at: null,
      delivered_at: null,
      cancelled_at: null,
      cancel_reason: null,
      delay_reason: null,
      batch_with_order_id: null,
      is_batched: 0,
      created_at: now,
      updated_at: now,
    };

    const orderDto = mapOrderRecordToDTO(record);
    const responseJson = JSON.stringify(orderDto);

    try {
      await this.db.withTransaction(async (tx) => {
        await tx.run(
          `INSERT INTO orders (
            id, customer_id, restaurant_id, assigned_rider_id, status, payment_status,
            items_json, subtotal, delivery_fee, surge_multiplier, total, currency,
            pickup_lat, pickup_lng, dropoff_lat, dropoff_lng,
            eta_seconds, eta_updated_at, is_batched, created_at, updated_at
          ) VALUES (?, ?, ?, NULL, 'PLACED', 'PENDING', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
          [
            record.id,
            record.customer_id,
            record.restaurant_id,
            record.items_json,
            record.subtotal,
            record.delivery_fee,
            record.surge_multiplier,
            record.total,
            record.currency,
            record.pickup_lat,
            record.pickup_lng,
            record.dropoff_lat,
            record.dropoff_lng,
            record.eta_seconds,
            record.eta_updated_at,
            record.created_at,
            record.updated_at,
          ],
        );

        await tx.run(
          `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
           VALUES (?, 'ORDER_PLACED', NULL, 'PLACED', ?, ?, ?, ?)`,
          [
            record.id,
            user.sub,
            user.role,
            JSON.stringify({ total, surge_multiplier: surge.surge_multiplier, zone_key: surge.zone_key }),
            now,
          ],
        );

        await tx.run(
          `INSERT INTO idempotency_keys (user_id, idempotency_key, request_hash, order_id, status_code, response_json, created_at)
           VALUES (?, ?, ?, ?, 201, ?, ?)`,
          [user.sub, idempotencyKey, requestHash, record.id, responseJson, now],
        );
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        const winner = await this.db.get<{
          request_hash: string;
          status_code: number;
          response_json: string;
        }>(
          `SELECT request_hash, status_code, response_json FROM idempotency_keys
           WHERE user_id = ? AND idempotency_key = ?`,
          [user.sub, idempotencyKey],
        );
        if (winner) {
          if (winner.request_hash !== requestHash) {
            throw new AppError(
              409,
              'IDEMPOTENCY_CONFLICT',
              'Idempotency-Key was already used with a different request payload',
            );
          }
          return {
            order: JSON.parse(winner.response_json) as OrderDTO,
            statusCode: winner.status_code,
            replayed: true,
          };
        }
      }
      throw err;
    }

    await this.eventBus.publishOrderEvent({
      event: 'status',
      order_id: record.id,
      data: {
        status: 'PLACED',
        payment_status: 'PENDING',
        eta_seconds: etaSeconds,
        eta_text: formatEtaText(etaSeconds),
      },
      ts: new Date(now).toISOString(),
    });

    return { order: orderDto, statusCode: 201, replayed: false };
  }

  async getOrderForUser(orderId: string, user: AuthUser, includeTimeline = true): Promise<OrderDTO> {
    const order = await this.db.get<OrderRecord>(`SELECT * FROM orders WHERE id = ?`, [orderId]);
    if (!order) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }

    await this.assertCanReadOrder(order, user);
    const snapshot = await this.trackingService.buildOrderSnapshot(orderId, includeTimeline);
    if (!snapshot) {
      throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
    }
    return snapshot;
  }

  async assertCanReadOrder(order: OrderRecord, user: AuthUser): Promise<void> {
    if (user.role === 'admin') return;
    if (user.role === 'customer' && order.customer_id === user.sub) return;
    if (user.role === 'restaurant' && order.restaurant_id === user.sub) return;
    if (user.role === 'rider') {
      if (order.assigned_rider_id === user.sub) return;
      const offer = await this.db.get<{ id: string }>(
        `SELECT id FROM offers WHERE order_id = ? AND rider_id = ? AND status IN ('PENDING', 'ACCEPTED') LIMIT 1`,
        [order.id, user.sub],
      );
      if (offer) return;
    }
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  async transitionStatus(params: {
    orderId: string;
    targetStatus: OrderStatus;
    user: AuthUser;
    reason?: string;
  }): Promise<OrderDTO> {
    const { orderId, targetStatus, user, reason } = params;
    const now = Date.now();
    let shouldWakeDispatch = false;
    let shouldEmitEvent = true;

    const updated = await this.db.withTransaction(async (tx) => {
      const order = await tx.get<OrderRecord>(
        this.db.kind === 'postgres'
          ? `SELECT * FROM orders WHERE id = ? FOR UPDATE`
          : `SELECT * FROM orders WHERE id = ?`,
        [orderId],
      );
      if (!order) {
        throw new AppError(404, 'ORDER_NOT_FOUND', `Order ${orderId} not found`);
      }

      // 1. Ensure caller is a participant on this order (prevents leaking order state to outsiders)
      const isParticipant =
        user.role === 'admin' ||
        (user.role === 'customer' && order.customer_id === user.sub) ||
        (user.role === 'restaurant' && order.restaurant_id === user.sub) ||
        (user.role === 'rider' && order.assigned_rider_id === user.sub);
      if (!isParticipant) {
        throw new AppError(403, 'FORBIDDEN', 'You do not have permission to update this order');
      }

      // 2. Validate state machine legality & payment gate
      const { idempotentAccept } = assertLegalTransition(
        order.status,
        targetStatus,
        order.payment_status,
      );

      // 3. Enforce role-specific transition permissions
      assertRoleCanTransition({
        role: user.role,
        userId: user.sub,
        to: targetStatus,
        from: order.status,
        customerId: order.customer_id,
        restaurantId: order.restaurant_id,
        assignedRiderId: order.assigned_rider_id,
      });

      if (idempotentAccept) {
        shouldEmitEvent = false;
        return order;
      }

      if (targetStatus === 'PICKED_UP' && !order.assigned_rider_id) {
        throw new AppError(
          409,
          'NO_RIDER_ASSIGNED',
          'Order cannot be picked up before a rider is assigned',
        );
      }

      const riderLoc = order.assigned_rider_id
        ? await this.locationStore.getRiderLocation(order.assigned_rider_id, now)
        : null;

      const etaSeconds = computeOrderEtaSeconds({
        status: targetStatus,
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
        riderSpeedMps: riderLoc?.speed_mps ?? null,
      });

      const acceptedAt = targetStatus === 'ACCEPTED' ? now : order.accepted_at;
      const readyAt = targetStatus === 'READY' ? now : order.ready_at;
      const pickedUpAt = targetStatus === 'PICKED_UP' ? now : order.picked_up_at;
      const deliveredAt = targetStatus === 'DELIVERED' ? now : order.delivered_at;
      const cancelledAt = targetStatus === 'CANCELLED' ? now : order.cancelled_at;
      const cancelReason = targetStatus === 'CANCELLED' ? reason || 'Cancelled by user' : order.cancel_reason;

      const res = await tx.run(
        `UPDATE orders
         SET status = ?, eta_seconds = ?, eta_updated_at = ?,
             accepted_at = ?, ready_at = ?, picked_up_at = ?, delivered_at = ?, cancelled_at = ?,
             cancel_reason = ?, updated_at = ?
         WHERE id = ? AND status = ?`,
        [
          targetStatus,
          etaSeconds,
          now,
          acceptedAt,
          readyAt,
          pickedUpAt,
          deliveredAt,
          cancelledAt,
          cancelReason,
          now,
          orderId,
          order.status,
        ],
      );

      if (res.rowCount !== 1) {
        throw new AppError(409, 'CONCURRENT_MODIFICATION', 'Order state changed concurrently; retry');
      }

      // Release rider capacity & active offers on cancellation or delivery
      if (targetStatus === 'DELIVERED' && order.assigned_rider_id) {
        await tx.run(
          `UPDATE riders SET active_load = active_load - 1, updated_at = ?
           WHERE id = ? AND active_load > 0`,
          [now, order.assigned_rider_id],
        );
        await tx.run(
          `UPDATE order_assignments SET status = 'COMPLETED', released_at = ? WHERE order_id = ?`,
          [now, orderId],
        );
      }

      if (targetStatus === 'CANCELLED') {
        await tx.run(
          `UPDATE offers SET status = 'SUPERSEDED', responded_at = ?
           WHERE order_id = ? AND status = 'PENDING'`,
          [now, orderId],
        );
        if (order.assigned_rider_id) {
          await tx.run(
            `UPDATE riders SET active_load = active_load - 1, updated_at = ?
             WHERE id = ? AND active_load > 0`,
            [now, order.assigned_rider_id],
          );
          await tx.run(
            `UPDATE order_assignments SET status = 'RELEASED', released_at = ? WHERE order_id = ?`,
            [now, orderId],
          );
        }
      }

      // Trigger async dispatch via persistent job queue (NEVER run inline in HTTP handler)
      if (targetStatus === 'READY' && !order.assigned_rider_id) {
        await this.jobQueue.enqueue(
          {
            type: 'dispatch_order',
            payload: { order_id: orderId, tried_rider_ids: [] },
            dedupeKey: `dispatch:${orderId}`,
            runAtMs: now,
          },
          tx,
        );
        shouldWakeDispatch = true;
      }

      await tx.run(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata_json, created_at)
         VALUES (?, 'STATUS_CHANGED', ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          order.status,
          targetStatus,
          user.sub,
          user.role,
          reason ? JSON.stringify({ reason }) : null,
          now,
        ],
      );

      return {
        ...order,
        status: targetStatus,
        eta_seconds: etaSeconds,
        eta_updated_at: now,
        accepted_at: acceptedAt,
        ready_at: readyAt,
        picked_up_at: pickedUpAt,
        delivered_at: deliveredAt,
        cancelled_at: cancelledAt,
        cancel_reason: cancelReason,
        updated_at: now,
      } as OrderRecord;
    });

    if (shouldWakeDispatch) {
      await this.eventBus.notifyDispatchQueue();
    }

    if (shouldEmitEvent) {
      await this.eventBus.publishOrderEvent({
        event: 'status',
        order_id: orderId,
        data: {
          status: updated.status,
          assigned_rider_id: updated.assigned_rider_id,
          eta_seconds: updated.eta_seconds,
          eta_text: formatEtaText(updated.eta_seconds),
          cancel_reason: updated.cancel_reason,
        },
        ts: new Date(now).toISOString(),
      });
    }

    const dto = await this.trackingService.buildOrderSnapshot(orderId, true);
    return dto!;
  }
}
