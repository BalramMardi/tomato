import pg from 'pg';
import { convertPlaceholdersToPg, type Database, type DbClient, type QueryResult } from './database.js';

const { Pool } = pg;

const POSTGRES_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  avg_prep_seconds INTEGER NOT NULL DEFAULT 900,
  created_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  capacity INTEGER NOT NULL CHECK (capacity >= 1),
  active_load INTEGER NOT NULL DEFAULT 0 CHECK (active_load >= 0 AND active_load <= capacity),
  status TEXT NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('ONLINE', 'OFFLINE')),
  last_lat DOUBLE PRECISION,
  last_lng DOUBLE PRECISION,
  last_seen_at BIGINT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  assigned_rider_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED')),
  items_json TEXT NOT NULL,
  subtotal DOUBLE PRECISION NOT NULL,
  delivery_fee DOUBLE PRECISION NOT NULL,
  surge_multiplier DOUBLE PRECISION NOT NULL DEFAULT 1.0,
  total DOUBLE PRECISION NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  pickup_lat DOUBLE PRECISION NOT NULL,
  pickup_lng DOUBLE PRECISION NOT NULL,
  dropoff_lat DOUBLE PRECISION NOT NULL,
  dropoff_lng DOUBLE PRECISION NOT NULL,
  eta_seconds INTEGER,
  eta_updated_at BIGINT,
  accepted_at BIGINT,
  ready_at BIGINT,
  assigned_at BIGINT,
  picked_up_at BIGINT,
  delivered_at BIGINT,
  cancelled_at BIGINT,
  cancel_reason TEXT,
  delay_reason TEXT,
  batch_with_order_id TEXT,
  is_batched INTEGER NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_orders_rider_status ON orders(assigned_rider_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id, status);

CREATE TABLE IF NOT EXISTS order_assignments (
  order_id TEXT PRIMARY KEY,
  rider_id TEXT NOT NULL,
  offer_id TEXT NOT NULL,
  assigned_at BIGINT NOT NULL,
  released_at BIGINT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'RELEASED'))
);

CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'SUPERSEDED', 'REJECTED')),
  distance_km DOUBLE PRECISION,
  is_batched INTEGER NOT NULL DEFAULT 0,
  batch_with_order_id TEXT,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  responded_at BIGINT
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_offers_one_pending_per_order
  ON offers(order_id) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_offers_rider_status
  ON offers(rider_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_offers_order
  ON offers(order_id, created_at);

CREATE TABLE IF NOT EXISTS idempotency_keys (
  user_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  order_id TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (user_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  order_id TEXT,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  received_at BIGINT NOT NULL,
  processed_at BIGINT
);

CREATE TABLE IF NOT EXISTS order_events (
  id BIGSERIAL PRIMARY KEY,
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  actor_id TEXT,
  actor_role TEXT,
  metadata_json TEXT,
  created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, id);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  dedupe_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'DONE', 'FAILED')),
  run_at BIGINT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  locked_at BIGINT,
  last_error TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_ready ON jobs(status, run_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_dedupe
  ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('PENDING', 'PROCESSING');
`;

function normalizePgBigIntRow<T>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (
      typeof v === 'string' &&
      (k.endsWith('_at') || k === 'id' && /^\d+$/.test(v) || k === 'eta_seconds')
    ) {
      if (/^-?\d+$/.test(v)) {
        const num = Number(v);
        if (Number.isSafeInteger(num)) {
          out[k] = num;
          continue;
        }
      }
    }
    out[k] = v;
  }
  return out as T;
}

function wrapClient(client: pg.Pool | pg.PoolClient): DbClient {
  return {
    async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
      const res = await client.query(convertPlaceholdersToPg(sql), params);
      if (!res.rows[0]) return null;
      return normalizePgBigIntRow<T>(res.rows[0] as Record<string, unknown>);
    },
    async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
      const res = await client.query(convertPlaceholdersToPg(sql), params);
      return res.rows.map((r) => normalizePgBigIntRow<T>(r as Record<string, unknown>));
    },
    async run(sql: string, params: unknown[] = []): Promise<QueryResult> {
      const res = await client.query(convertPlaceholdersToPg(sql), params);
      return { rowCount: res.rowCount ?? 0 };
    },
  };
}

export class PostgresDatabase implements Database {
  public readonly kind = 'postgres' as const;
  private pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({ connectionString, max: 20 });
  }

  async init(): Promise<void> {
    await this.pool.query(POSTGRES_SCHEMA);
  }

  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
    return wrapClient(this.pool).get<T>(sql, params);
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    return wrapClient(this.pool).all<T>(sql, params);
  }

  async run(sql: string, params: unknown[] = []): Promise<QueryResult> {
    return wrapClient(this.pool).run(sql, params);
  }

  async withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(wrapClient(client));
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    await this.pool.end();
  }
}
