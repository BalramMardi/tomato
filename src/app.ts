import crypto from 'node:crypto';
import express, { type Express, type NextFunction, type Response } from 'express';
import swaggerUi from 'swagger-ui-express';
import type { Config } from './config.js';
import { createDatabase, type Database } from './db/index.js';
import { createEventBus, type EventBus } from './events/index.js';
import { createLocationStore, type LocationStore } from './location/index.js';
import { extractBearerToken, verifyJwt, type AuthenticatedRequest } from './lib/auth.js';
import { errorHandler, notFoundHandler } from './lib/errors.js';
import { createRateLimiter } from './lib/rate-limit.js';
import { openApiSpec } from './openapi/spec.js';
import { JobQueue } from './queue/queue.js';
import { RealtimeGateway } from './realtime/gateway.js';
import { createAuthRouter } from './routes/auth.js';
import { createEvalRouter } from './routes/eval.js';
import { createOpsRouter } from './routes/ops.js';
import { createOrdersRouter } from './routes/orders.js';
import { createPaymentsRouter } from './routes/payments.js';
import { createRidersRouter } from './routes/riders.js';
import { createSupportRouter } from './routes/support.js';
import { AiSupportService } from './services/ai-support.js';
import { DispatchService } from './services/dispatch.js';
import { OrderService } from './services/orders.js';
import { PaymentService } from './services/payments.js';
import { SurgeService } from './services/surge.js';
import { TrackingService } from './services/tracking.js';
import { DispatchWorker } from './worker/dispatch-worker.js';

export interface TomatoApp {
  app: Express;
  config: Config;
  db: Database;
  locationStore: LocationStore;
  eventBus: EventBus;
  jobQueue: JobQueue;
  dispatchService: DispatchService;
  dispatchWorker: DispatchWorker;
  realtimeGateway: RealtimeGateway;
  init(): Promise<void>;
  close(): Promise<void>;
}

export function createTomatoApp(config: Config): TomatoApp {
  const db = createDatabase(config);
  const locationStore = createLocationStore(config);
  const eventBus = createEventBus(config);
  const jobQueue = new JobQueue(db, eventBus);

  const surgeService = new SurgeService(db, locationStore);
  const trackingService = new TrackingService(db, locationStore, eventBus);
  const orderService = new OrderService(
    config,
    db,
    locationStore,
    eventBus,
    jobQueue,
    surgeService,
    trackingService,
  );
  const dispatchService = new DispatchService(
    config,
    db,
    locationStore,
    eventBus,
    jobQueue,
  );
  const paymentService = new PaymentService(config, db, eventBus);
  const aiSupportService = new AiSupportService(config, db, locationStore, orderService);
  const realtimeGateway = new RealtimeGateway(config, eventBus, orderService, trackingService);
  const dispatchWorker = new DispatchWorker(
    config,
    db,
    locationStore,
    eventBus,
    jobQueue,
    dispatchService,
  );

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);

  // Request ID & basic security headers
  app.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-request-id'];
    const requestId =
      typeof incoming === 'string' && incoming.trim()
        ? incoming.trim()
        : `req_${crypto.randomUUID().replaceAll('-', '').slice(0, 12)}`;
    req.requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, X-Signature, X-Request-Id');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  // Capture exact rawBody buffer for HMAC-SHA256 webhook signature verification
  app.use(
    express.json({
      limit: '1mb',
      verify: (req: AuthenticatedRequest, _res, buf) => {
        req.rawBody = Buffer.from(buf);
      },
    }),
  );

  // Health & OpenAPI docs (exempt from rate limits)
  app.get('/health', async (_req, res) => {
    res.status(200).json({
      status: 'ok',
      service: 'tomato-backend',
      mode: config.mode,
      storage: { database: db.kind, location_store: locationStore.kind },
      eval_hooks_enabled: config.enableEvalHooks,
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/openapi.json', (_req, res) => {
    res.status(200).json(openApiSpec);
  });

  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  // Default rate limiter keyed per authenticated user (falls back to IP for unauthenticated calls)
  // so high-volume load tests / multi-actor clients sharing one IP don't collide on a single bucket.
  const defaultLimiter = createRateLimiter({
    enabled: config.rateLimitEnabled,
    windowMs: config.rateLimitWindowMs,
    max: config.rateLimitDefaultMax,
    bucketName: 'api-default',
    keyGenerator: (req) => {
      const token = extractBearerToken(req, true);
      if (token) {
        try {
          return `user:${verifyJwt(token, config.jwtSecret).sub}`;
        } catch {
          // fall back to IP if token is invalid/expired
        }
      }
      return `ip:${req.ip || req.socket.remoteAddress || 'unknown'}`;
    },
  });

  app.use('/api/auth', defaultLimiter, createAuthRouter(config, db));
  app.use('/api/orders', defaultLimiter, createOrdersRouter(config, db, orderService, realtimeGateway));
  app.use('/api/riders', createRidersRouter(config, db, locationStore, dispatchService, trackingService));
  app.use('/api/payments', createPaymentsRouter(paymentService));
  app.use('/api/support', defaultLimiter, createSupportRouter(config, aiSupportService));
  app.use(
    '/api/ops',
    defaultLimiter,
    createOpsRouter({
      config,
      db,
      locationStore,
      jobQueue,
      dispatchService,
      surgeService,
      aiSupportService,
      realtimeGateway,
    }),
  );
  app.use('/api/eval', createEvalRouter(config, db, locationStore));

  app.use(notFoundHandler);
  app.use(errorHandler);

  return {
    app,
    config,
    db,
    locationStore,
    eventBus,
    jobQueue,
    dispatchService,
    dispatchWorker,
    realtimeGateway,
    async init() {
      await db.init();
    },
    async close() {
      dispatchWorker.stop();
      await realtimeGateway.close();
      await eventBus.close();
      await locationStore.close();
      await db.close();
    },
  };
}
