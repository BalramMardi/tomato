import crypto from 'node:crypto';
import type { Database, DbClient } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { JobRecord } from '../types.js';

export type JobType = 'dispatch_order' | 'offer_timeout';

export interface EnqueueOptions {
  type: JobType;
  payload: Record<string, unknown>;
  runAtMs?: number;
  dedupeKey?: string;
  maxAttempts?: number;
}

export class JobQueue {
  constructor(
    private readonly db: Database,
    private readonly eventBus: EventBus,
  ) {}

  async enqueue(options: EnqueueOptions, tx?: DbClient): Promise<string> {
    const client = tx ?? this.db;
    const now = Date.now();
    const id = `job_${crypto.randomUUID().replaceAll('-', '').slice(0, 16)}`;
    const runAt = options.runAtMs ?? now;
    const maxAttempts = options.maxAttempts ?? 5;
    const payloadJson = JSON.stringify(options.payload);
    const dedupeKey = options.dedupeKey ?? null;

    if (dedupeKey) {
      const existing = await client.get<{ id: string }>(
        `SELECT id FROM jobs WHERE dedupe_key = ? AND status IN ('PENDING', 'PROCESSING')`,
        [dedupeKey],
      );
      if (existing) {
        return existing.id;
      }
    }

    try {
      await client.run(
        `INSERT INTO jobs (id, type, payload_json, dedupe_key, status, run_at, attempts, max_attempts, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'PENDING', ?, 0, ?, ?, ?)`,
        [id, options.type, payloadJson, dedupeKey, runAt, maxAttempts, now, now],
      );
    } catch (err) {
      // Handle concurrent dedupe race cleanly
      if (dedupeKey && isUniqueConstraintError(err)) {
        const existing = await client.get<{ id: string }>(
          `SELECT id FROM jobs WHERE dedupe_key = ? AND status IN ('PENDING', 'PROCESSING')`,
          [dedupeKey],
        );
        if (existing) return existing.id;
      }
      throw err;
    }

    if (!tx && runAt <= now) {
      await this.eventBus.notifyDispatchQueue();
    }
    return id;
  }

  async claimBatch(limit = 20, nowMs = Date.now()): Promise<JobRecord[]> {
    return this.db.withTransaction(async (tx) => {
      // Recover stale PROCESSING locks older than 30 seconds
      await tx.run(
        `UPDATE jobs SET status = 'PENDING', locked_at = NULL, updated_at = ?
         WHERE status = 'PROCESSING' AND locked_at < ?`,
        [nowMs, nowMs - 30_000],
      );

      const candidates = await tx.all<JobRecord>(
        `SELECT * FROM jobs
         WHERE status = 'PENDING' AND run_at <= ?
         ORDER BY run_at ASC, created_at ASC
         LIMIT ?`,
        [nowMs, limit],
      );

      const claimed: JobRecord[] = [];
      for (const job of candidates) {
        const res = await tx.run(
          `UPDATE jobs SET status = 'PROCESSING', locked_at = ?, attempts = attempts + 1, updated_at = ?
           WHERE id = ? AND status = 'PENDING'`,
          [nowMs, nowMs, job.id],
        );
        if (res.rowCount === 1) {
          claimed.push({ ...job, status: 'PROCESSING', attempts: job.attempts + 1, locked_at: nowMs });
        }
      }
      return claimed;
    });
  }

  async complete(jobId: string): Promise<void> {
    await this.db.run(
      `UPDATE jobs SET status = 'DONE', locked_at = NULL, updated_at = ? WHERE id = ?`,
      [Date.now(), jobId],
    );
  }

  async failOrRetry(job: JobRecord, errorMessage: string): Promise<void> {
    const now = Date.now();
    if (job.attempts >= job.max_attempts) {
      await this.db.run(
        `UPDATE jobs SET status = 'FAILED', locked_at = NULL, last_error = ?, updated_at = ? WHERE id = ?`,
        [errorMessage.slice(0, 500), now, job.id],
      );
      return;
    }
    const backoffMs = Math.min(30_000, 1000 * 2 ** job.attempts);
    await this.db.run(
      `UPDATE jobs SET status = 'PENDING', locked_at = NULL, run_at = ?, last_error = ?, updated_at = ? WHERE id = ?`,
      [now + backoffMs, errorMessage.slice(0, 500), now, job.id],
    );
  }

  async getStats(): Promise<Record<string, number>> {
    const rows = await this.db.all<{ status: string; cnt: number | string }>(
      `SELECT status, COUNT(*) as cnt FROM jobs GROUP BY status`,
    );
    const out: Record<string, number> = { PENDING: 0, PROCESSING: 0, DONE: 0, FAILED: 0 };
    for (const r of rows) {
      out[r.status] = Number(r.cnt);
    }
    return out;
  }
}

export function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { code?: string; errcode?: number; message?: string };
  if (e.code === '23505' || e.code === 'SQLITE_CONSTRAINT_UNIQUE' || e.code === 'SQLITE_CONSTRAINT_PRIMARYKEY') {
    return true;
  }
  const msg = e.message || '';
  return msg.includes('UNIQUE constraint failed') || msg.includes('PRIMARY KEY constraint failed') || msg.includes('duplicate key value');
}
