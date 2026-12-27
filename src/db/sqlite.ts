import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Database, DbClient, QueryResult } from './database.js';

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('customer', 'restaurant', 'rider', 'admin')),
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS restaurants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  avg_prep_seconds INTEGER NOT NULL DEFAULT 900,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS riders (
  id TEXT PRIMARY KEY,
  capacity INTEGER NOT NULL CHECK (capacity >= 1),
  active_load INTEGER NOT NULL DEFAULT 0 CHECK (active_load >= 0 AND active_load <= capacity),
  status TEXT NOT NULL DEFAULT 'OFFLINE' CHECK (status IN ('ONLINE', 'OFFLINE')),
  last_lat REAL,
  last_lng REAL,
  last_seen_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  customer_id TEXT NOT NULL,
  restaurant_id TEXT NOT NULL,
  assigned_rider_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED')),
  payment_status TEXT NOT NULL CHECK (payment_status IN ('PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED')),
  items_json TEXT NOT NULL,
  subtotal REAL NOT NULL,
  delivery_fee REAL NOT NULL,
  surge_multiplier REAL NOT NULL DEFAULT 1.0,
  total REAL NOT NULL,
  currency TEXT NOT NULL DEFAULT 'INR',
  pickup_lat REAL NOT NULL,
  pickup_lng REAL NOT NULL,
  dropoff_lat REAL NOT NULL,
  dropoff_lng REAL NOT NULL,
  eta_seconds INTEGER,
  eta_updated_at INTEGER,
  accepted_at INTEGER,
  ready_at INTEGER,
  assigned_at INTEGER,
  picked_up_at INTEGER,
  delivered_at INTEGER,
  cancelled_at INTEGER,
  cancel_reason TEXT,
  delay_reason TEXT,
  batch_with_order_id TEXT,
  is_batched INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, updated_at);
CREATE INDEX IF NOT EXISTS idx_orders_rider_status ON orders(assigned_rider_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_customer ON orders(customer_id, created_at);
CREATE INDEX IF NOT EXISTS idx_orders_restaurant ON orders(restaurant_id, status);

CREATE TABLE IF NOT EXISTS order_assignments (
  order_id TEXT PRIMARY KEY,
  rider_id TEXT NOT NULL,
  offer_id TEXT NOT NULL,
  assigned_at INTEGER NOT NULL,
  released_at INTEGER,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'COMPLETED', 'RELEASED'))
);

CREATE TABLE IF NOT EXISTS offers (
  id TEXT PRIMARY KEY,
  order_id TEXT NOT NULL,
  rider_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'ACCEPTED', 'EXPIRED', 'SUPERSEDED', 'REJECTED')),
  distance_km REAL,
  is_batched INTEGER NOT NULL DEFAULT 0,
  batch_with_order_id TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  responded_at INTEGER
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
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS webhook_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  order_id TEXT,
  payload_hash TEXT NOT NULL,
  status TEXT NOT NULL,
  received_at INTEGER NOT NULL,
  processed_at INTEGER
);

CREATE TABLE IF NOT EXISTS order_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  order_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT,
  actor_id TEXT,
  actor_role TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_order_events_order ON order_events(order_id, id);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  dedupe_key TEXT,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'DONE', 'FAILED')),
  run_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  locked_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_jobs_ready ON jobs(status, run_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_dedupe
  ON jobs(dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('PENDING', 'PROCESSING');
`;

export class SqliteDatabase implements Database {
  public readonly kind = 'sqlite' as const;
  private db: DatabaseSync;
  private txChain: Promise<unknown> = Promise.resolve();
  private inTransaction = false;

  constructor(private readonly filePath: string) {
    if (filePath !== ':memory:') {
      const dir = path.dirname(path.resolve(filePath));
      fs.mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(filePath);
  }

  async init(): Promise<void> {
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec(SQLITE_SCHEMA);
  }

  private execClient(): DbClient {
    const db = this.db;
    return {
      async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
        const stmt = db.prepare(sql);
        const row = stmt.get(...(params as (string | number | bigint | Uint8Array | null)[]));
        return (row as T | undefined) ?? null;
      },
      async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
        const stmt = db.prepare(sql);
        const rows = stmt.all(...(params as (string | number | bigint | Uint8Array | null)[]));
        return rows as T[];
      },
      async run(sql: string, params: unknown[] = []): Promise<QueryResult> {
        const stmt = db.prepare(sql);
        const info = stmt.run(...(params as (string | number | bigint | Uint8Array | null)[]));
        return { rowCount: Number(info.changes ?? 0) };
      },
    };
  }

  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | null> {
    if (this.inTransaction) {
      return this.enqueueOperation(() => this.execClient().get<T>(sql, params));
    }
    return this.execClient().get<T>(sql, params);
  }

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (this.inTransaction) {
      return this.enqueueOperation(() => this.execClient().all<T>(sql, params));
    }
    return this.execClient().all<T>(sql, params);
  }

  async run(sql: string, params: unknown[] = []): Promise<QueryResult> {
    if (this.inTransaction) {
      return this.enqueueOperation(() => this.execClient().run(sql, params));
    }
    return this.execClient().run(sql, params);
  }

  private enqueueOperation<T>(op: () => Promise<T>): Promise<T> {
    const next = this.txChain.then(op, op);
    this.txChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async withTransaction<T>(fn: (tx: DbClient) => Promise<T>): Promise<T> {
    const execute = async (): Promise<T> => {
      const client = this.execClient();
      this.inTransaction = true;
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        const result = await fn(client);
        this.db.exec('COMMIT;');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // ignore rollback error if transaction already closed
        }
        throw err;
      } finally {
        this.inTransaction = false;
      }
    };

    return this.enqueueOperation(execute);
  }

  async close(): Promise<void> {
    await this.txChain;
    this.db.close();
  }
}
