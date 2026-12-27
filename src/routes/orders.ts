import { Router } from 'express';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import { requireAuth, requireRoles, type AuthenticatedRequest } from '../lib/auth.js';
import { AppError, asyncHandler } from '../lib/errors.js';
import type { RealtimeGateway } from '../realtime/gateway.js';
import type { OrderService } from '../services/orders.js';
import { mapOrderRecordToDTO } from '../services/tracking.js';
import type { OrderRecord } from '../types.js';

const itemSchema = z
  .object({
    name: z.string().min(1).max(200).default('Item'),
    quantity: z.number().int().positive().max(100).optional(),
    qty: z.number().int().positive().max(100).optional(),
    unit_price: z.number().positive().max(100000).optional(),
    price: z.number().positive().max(100000).optional(),
  })
  .refine((i) => i.unit_price !== undefined || i.price !== undefined, {
    message: 'Each item must include unit_price (or price)',
  })
  .transform((i) => ({
    name: i.name,
    quantity: i.quantity ?? i.qty ?? 1,
    unit_price: i.unit_price ?? i.price!,
  }));

const latLngSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const createOrderSchema = z
  .object({
    restaurant_id: z.string().min(1),
    items: z.array(itemSchema).min(1).max(100),
    dropoff_location: latLngSchema.optional(),
    dropoff: latLngSchema.optional(),
    currency: z.string().length(3).optional(),
  })
  .refine((b) => b.dropoff_location !== undefined || b.dropoff !== undefined, {
    message: 'dropoff_location {lat, lng} is required',
  });

const updateStatusSchema = z.object({
  status: z.enum(['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED']),
  reason: z.string().max(300).optional(),
});

export function createOrdersRouter(
  config: Config,
  db: Database,
  orderService: OrderService,
  realtimeGateway: RealtimeGateway,
): Router {
  const router = Router();

  router.post(
    '/',
    requireAuth(config.jwtSecret),
    requireRoles('customer', 'admin'),
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      const idempotencyKeyRaw = req.headers['idempotency-key'];
      const idempotencyKey =
        typeof idempotencyKeyRaw === 'string' ? idempotencyKeyRaw.trim() : '';
      if (!idempotencyKey) {
        throw new AppError(
          400,
          'MISSING_IDEMPOTENCY_KEY',
          'The Idempotency-Key header is required for POST /api/orders',
        );
      }

      const body = createOrderSchema.parse(req.body);
      const { order, statusCode, replayed } = await orderService.createOrder({
        user: req.user!,
        idempotencyKey,
        input: {
          restaurant_id: body.restaurant_id,
          items: body.items,
          dropoff_location: (body.dropoff_location ?? body.dropoff)!,
          currency: body.currency,
        },
      });

      if (replayed) {
        res.setHeader('Idempotent-Replay', 'true');
      }
      res.status(statusCode).json(order);
    }),
  );

  router.get(
    '/',
    requireAuth(config.jwtSecret),
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      const user = req.user!;
      const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 50));
      let rows: OrderRecord[];
      if (user.role === 'admin') {
        rows = await db.all<OrderRecord>(
          `SELECT * FROM orders ORDER BY created_at DESC LIMIT ?`,
          [limit],
        );
      } else if (user.role === 'customer') {
        rows = await db.all<OrderRecord>(
          `SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC LIMIT ?`,
          [user.sub, limit],
        );
      } else if (user.role === 'restaurant') {
        rows = await db.all<OrderRecord>(
          `SELECT * FROM orders WHERE restaurant_id = ? ORDER BY created_at DESC LIMIT ?`,
          [user.sub, limit],
        );
      } else {
        rows = await db.all<OrderRecord>(
          `SELECT * FROM orders WHERE assigned_rider_id = ? ORDER BY created_at DESC LIMIT ?`,
          [user.sub, limit],
        );
      }
      res.status(200).json({ orders: rows.map((r) => mapOrderRecordToDTO(r)) });
    }),
  );

  router.get(
    '/:id',
    requireAuth(config.jwtSecret),
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      const order = await orderService.getOrderForUser(req.params.id, req.user!, true);
      res.status(200).json(order);
    }),
  );

  router.post(
    '/:id/status',
    requireAuth(config.jwtSecret),
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      const body = updateStatusSchema.parse(req.body);
      const order = await orderService.transitionStatus({
        orderId: req.params.id,
        targetStatus: body.status,
        user: req.user!,
        reason: body.reason,
      });
      res.status(200).json(order);
    }),
  );

  // SSE tracking endpoint (supports Authorization header or ?token= for EventSource)
  router.get(
    '/:id/track',
    requireAuth(config.jwtSecret, { allowQueryToken: true }),
    asyncHandler(async (req: AuthenticatedRequest, res) => {
      await realtimeGateway.handleSseTrack(req, res);
    }),
  );

  return router;
}
