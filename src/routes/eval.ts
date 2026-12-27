import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { LocationStore } from '../location/index.js';
import { hashPassword, signJwt } from '../lib/auth.js';
import { AppError, asyncHandler } from '../lib/errors.js';
import { createRateLimiter } from '../lib/rate-limit.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

export function createEvalRouter(
  config: Config,
  db: Database,
  locationStore: LocationStore,
): Router {
  const router = Router();

  const evalLimiter = createRateLimiter({
    enabled: config.rateLimitEnabled,
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitEvalMax,
    bucketName: 'eval-hooks',
  });

  // Exact required contract: POST /api/eval/actors
  router.post(
    '/actors',
    evalLimiter,
    asyncHandler(async (req, res) => {
      if (!config.enableEvalHooks) {
        throw new AppError(
          403,
          'EVAL_HOOKS_DISABLED',
          'Eval hooks are disabled. Set ENABLE_EVAL_HOOKS=true to enable.',
        );
      }

      const body = evalActorsSchema.parse(req.body);
      const centerLat = body.near?.lat ?? config.defaultCityLat;
      const centerLng = body.near?.lng ?? config.defaultCityLng;
      const now = Date.now();
      const passwordHash = hashPassword(crypto.randomBytes(12).toString('hex'));

      const ridersOut: Array<{ id: string; token: string; capacity: number }> = [];
      const restaurantsOut: Array<{ id: string; token: string }> = [];
      const customersOut: Array<{ id: string; token: string }> = [];

      const riderSeeds: Array<{ id: string; lat: number; lng: number }> = [];

      await db.withTransaction(async (tx) => {
        for (let i = 0; i < body.riders; i++) {
          const id = `rider_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
          const jitterLat = (Math.random() - 0.5) * 0.008;
          const jitterLng = (Math.random() - 0.5) * 0.008;
          const lat = centerLat + jitterLat;
          const lng = centerLng + jitterLng;

          await tx.run(
            `INSERT INTO users (id, email, password_hash, role, name, created_at)
             VALUES (?, ?, ?, 'rider', ?, ?)`,
            [id, `${id}@eval.tomato.local`, passwordHash, `Eval Rider ${i + 1}`, now],
          );
          await tx.run(
            `INSERT INTO riders (id, capacity, active_load, status, last_lat, last_lng, last_seen_at, created_at, updated_at)
             VALUES (?, ?, 0, 'ONLINE', ?, ?, ?, ?, ?)`,
            [id, body.rider_capacity, lat, lng, now, now, now],
          );

          riderSeeds.push({ id, lat, lng });
          ridersOut.push({
            id,
            token: signJwt(
              { sub: id, role: 'rider', name: `Eval Rider ${i + 1}` },
              config.jwtSecret,
              config.jwtExpiresInSeconds,
            ),
            capacity: body.rider_capacity,
          });
        }

        for (let i = 0; i < body.restaurants; i++) {
          const id = `rest_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
          const jitterLat = (Math.random() - 0.5) * 0.006;
          const jitterLng = (Math.random() - 0.5) * 0.006;

          await tx.run(
            `INSERT INTO users (id, email, password_hash, role, name, created_at)
             VALUES (?, ?, ?, 'restaurant', ?, ?)`,
            [id, `${id}@eval.tomato.local`, passwordHash, `Eval Restaurant ${i + 1}`, now],
          );
          await tx.run(
            `INSERT INTO restaurants (id, name, lat, lng, avg_prep_seconds, created_at)
             VALUES (?, ?, ?, ?, 600, ?)`,
            [id, `Eval Restaurant ${i + 1}`, centerLat + jitterLat, centerLng + jitterLng, now],
          );

          restaurantsOut.push({
            id,
            token: signJwt(
              { sub: id, role: 'restaurant', name: `Eval Restaurant ${i + 1}` },
              config.jwtSecret,
              config.jwtExpiresInSeconds,
            ),
          });
        }

        for (let i = 0; i < body.customers; i++) {
          const id = `cust_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
          await tx.run(
            `INSERT INTO users (id, email, password_hash, role, name, created_at)
             VALUES (?, ?, ?, 'customer', ?, ?)`,
            [id, `${id}@eval.tomato.local`, passwordHash, `Eval Customer ${i + 1}`, now],
          );

          customersOut.push({
            id,
            token: signJwt(
              { sub: id, role: 'customer', name: `Eval Customer ${i + 1}` },
              config.jwtSecret,
              config.jwtExpiresInSeconds,
            ),
          });
        }
      });

      // Seed initial rider positions near `near` so dispatch works out of the box
      // (subsequent POST /api/riders/:id/location pings immediately overwrite them)
      await Promise.all(
        riderSeeds.map((seed) =>
          locationStore.updateLocation({
            rider_id: seed.id,
            lat: seed.lat,
            lng: seed.lng,
            now_ms: now,
            timestamp_ms: now,
          }),
        ),
      );

      res.status(201).json({
        riders: ridersOut,
        restaurants: restaurantsOut,
        customers: customersOut,
      });
    }),
  );

  return router;
}
