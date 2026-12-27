import { Router } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { LocationStore } from '../location/index.js';
import { requireAuth, type AuthenticatedRequest } from '../lib/auth.js';
import { AppError, asyncHandler } from '../lib/errors.js';
import { createRateLimiter } from '../lib/rate-limit.js';
import type { DispatchService } from '../services/dispatch.js';
import type { TrackingService } from '../services/tracking.js';

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  heading: z.number().min(0).max(360).nullable().optional(),
  speed_mps: z.number().min(0).max(60).nullable().optional(),
  accuracy_m: z.number().min(0).max(1000).nullable().optional(),
  timestamp: z.union([z.number(), z.string()]).optional(),
});

export function createRidersRouter(
  config: Config,
  db: Database,
  locationStore: LocationStore,
  dispatchService: DispatchService,
  trackingService: TrackingService,
): Router {
  const router = Router();

  const locationLimiter = createRateLimiter({
    enabled: config.rateLimitEnabled,
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitLocationMax,
    bucketName: 'rider-location',
    keyGenerator: (req) => req.params.id || req.ip || 'unknown',
  });

  router.post(
    '/:id/location',
    locationLimiter,
    requireAuth(config.jwtSecret),
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      const riderId = req.params.id;
      const user = req.user!;
      if (user.role !== 'admin' && (user.role !== 'rider' || user.sub !== riderId)) {
        throw new AppError(403, 'FORBIDDEN', 'You can only update your own rider location');
      }

      const body = locationSchema.parse(req.body);
      const rider = await db.get<{ id: string; status: string }>(
        `SELECT id, status FROM riders WHERE id = ?`,
        [riderId],
      );
      if (!rider) {
        throw new AppError(404, 'RIDER_NOT_FOUND', `Rider ${riderId} not found`);
      }

      const nowMs = Date.now();
      let timestampMs = nowMs;
      if (typeof body.timestamp === 'number') {
        // Accept both unix seconds and unix milliseconds
        timestampMs = body.timestamp < 1e12 ? body.timestamp * 1000 : body.timestamp;
      } else if (typeof body.timestamp === 'string') {
        const parsed = Date.parse(body.timestamp);
        if (Number.isFinite(parsed)) timestampMs = parsed;
      }

      // Fast path: write to Redis GEO / in-memory spatial grid (no DB write per 5s ping!)
      const update = await locationStore.updateLocation({
        rider_id: riderId,
        lat: body.lat,
        lng: body.lng,
        heading: body.heading ?? null,
        speed_mps: body.speed_mps ?? null,
        accuracy_m: body.accuracy_m ?? null,
        timestamp_ms: timestampMs,
        now_ms: nowMs,
      });

      if (!update.accepted) {
        res.status(202).json({
          accepted: false,
          reason: 'STALE_TIMESTAMP',
          rider_id: riderId,
          latest_timestamp: new Date(update.entry.timestamp_ms).toISOString(),
        });
        return;
      }

      // Only write status transition to relational DB when going OFFLINE -> ONLINE
      if (update.was_offline || rider.status !== 'ONLINE') {
        await db.run(
          `UPDATE riders SET status = 'ONLINE', last_lat = ?, last_lng = ?, last_seen_at = ?, updated_at = ? WHERE id = ?`,
          [body.lat, body.lng, nowMs, nowMs, riderId],
        );
      }

      // Fan out live location + ETA updates to any active assigned orders
      const ordersUpdated = await trackingService.onRiderLocationUpdated({
        rider_id: riderId,
        lat: update.entry.lat,
        lng: update.entry.lng,
        heading: update.entry.heading,
        speed_mps: update.entry.speed_mps,
        timestamp_ms: update.entry.last_seen_ms,
      });

      res.status(200).json({
        accepted: true,
        rider_id: riderId,
        status: 'ONLINE',
        lat: update.entry.lat,
        lng: update.entry.lng,
        orders_updated: ordersUpdated,
        updated_at: new Date(update.entry.last_seen_ms).toISOString(),
      });
    }),
  );

  // Required test hook: GET /api/riders/:id/offers -> {"offers": [{"offer_id", "order_id", ...}]}
  router.get(
    '/:id/offers',
    requireAuth(config.jwtSecret),
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      const result = await dispatchService.getActiveOffersForRider(req.params.id, req.user!);
      res.status(200).json(result);
    }),
  );

  router.post(
    '/:id/offers/:offerId/accept',
    requireAuth(config.jwtSecret),
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      const result = await dispatchService.acceptOffer({
        riderId: req.params.id,
        offerId: req.params.offerId,
        user: req.user!,
      });
      res.status(200).json(result);
    }),
  );

  return router;
}
