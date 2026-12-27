import { Router } from 'express';
import type { Config } from '../config.js';
import type { Database } from '../db/index.js';
import type { LocationStore } from '../location/index.js';
import { requireAuth, requireRoles } from '../lib/auth.js';
import { asyncHandler } from '../lib/errors.js';
import type { JobQueue } from '../queue/queue.js';
import type { RealtimeGateway } from '../realtime/gateway.js';
import type { AiSupportService } from '../services/ai-support.js';
import type { DispatchService } from '../services/dispatch.js';
import type { SurgeService } from '../services/surge.js';

export function createOpsRouter(params: {
  config: Config;
  db: Database;
  locationStore: LocationStore;
  jobQueue: JobQueue;
  dispatchService: DispatchService;
  surgeService: SurgeService;
  aiSupportService: AiSupportService;
  realtimeGateway: RealtimeGateway;
}): Router {
  const {
    config,
    db,
    locationStore,
    jobQueue,
    dispatchService,
    surgeService,
    aiSupportService,
    realtimeGateway,
  } = params;
  const router = Router();

  router.get(
    '/delays',
    requireAuth(config.jwtSecret),
    requireRoles('admin'),
    asyncHandler(async (_req, res) => {
      const report = await aiSupportService.getOpsDelaysReport();
      res.status(200).json(report);
    }),
  );

  router.get(
    '/surge',
    requireAuth(config.jwtSecret),
    asyncHandler(async (req, res) => {
      const lat = req.query.lat !== undefined ? Number(req.query.lat) : config.defaultCityLat;
      const lng = req.query.lng !== undefined ? Number(req.query.lng) : config.defaultCityLng;
      const radiusKm = req.query.radius_km !== undefined ? Number(req.query.radius_km) : 4;
      const surge = await surgeService.getZoneSurge(lat, lng, radiusKm);
      res.status(200).json(surge);
    }),
  );

  router.get(
    '/metrics',
    requireAuth(config.jwtSecret),
    requireRoles('admin'),
    asyncHandler(async (_req, res) => {
      const [onlineRiders, queueStats, orderRows, assignmentRow] = await Promise.all([
        locationStore.getOnlineCount(),
        jobQueue.getStats(),
        db.all<{ status: string; cnt: number | string }>(
          `SELECT status, COUNT(*) as cnt FROM orders GROUP BY status`,
        ),
        db.get<{ cnt: number | string }>(`SELECT COUNT(*) as cnt FROM order_assignments`),
      ]);
      const ordersByStatus: Record<string, number> = {};
      for (const r of orderRows) {
        ordersByStatus[r.status] = Number(r.cnt);
      }

      res.status(200).json({
        storage: {
          database: db.kind,
          location_store: locationStore.kind,
        },
        online_riders: onlineRiders,
        orders_by_status: ordersByStatus,
        total_assignments: Number(assignmentRow?.cnt ?? 0),
        queue: queueStats,
        dispatch: dispatchService.getMetrics(),
        location_store: locationStore.getMetrics(),
        realtime: realtimeGateway.getMetrics(),
      });
    }),
  );

  return router;
}
