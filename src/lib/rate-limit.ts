import type { NextFunction, Request, Response } from 'express';
import { AppError } from './errors.js';

interface BucketEntry {
  timestamps: number[];
}

export interface RateLimitOptions {
  enabled: boolean;
  windowMs: number;
  max: number;
  bucketName: string;
  keyGenerator?: (req: Request) => string;
}

export function createRateLimiter(options: RateLimitOptions) {
  const buckets = new Map<string, BucketEntry>();

  // Periodic cleanup to keep memory bounded
  const cleanupInterval = setInterval(() => {
    const cutoff = Date.now() - options.windowMs;
    for (const [key, entry] of buckets) {
      while (entry.timestamps.length > 0 && entry.timestamps[0] <= cutoff) {
        entry.timestamps.shift();
      }
      if (entry.timestamps.length === 0) {
        buckets.delete(key);
      }
    }
  }, Math.max(options.windowMs, 30_000));
  cleanupInterval.unref?.();

  return (req: Request, res: Response, next: NextFunction): void => {
    if (!options.enabled) {
      next();
      return;
    }

    const now = Date.now();
    const cutoff = now - options.windowMs;
    const identity = options.keyGenerator
      ? options.keyGenerator(req)
      : req.ip || req.socket.remoteAddress || 'unknown';
    const key = `${options.bucketName}:${identity}`;

    let entry = buckets.get(key);
    if (!entry) {
      entry = { timestamps: [] };
      buckets.set(key, entry);
    }

    while (entry.timestamps.length > 0 && entry.timestamps[0] <= cutoff) {
      entry.timestamps.shift();
    }

    const remaining = Math.max(0, options.max - entry.timestamps.length - 1);
    const resetSec = Math.ceil((now + options.windowMs) / 1000);
    res.setHeader('X-RateLimit-Limit', String(options.max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetSec));

    if (entry.timestamps.length >= options.max) {
      const oldest = entry.timestamps[0];
      const retryAfterSec = Math.max(1, Math.ceil((oldest + options.windowMs - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      next(
        new AppError(
          429,
          'RATE_LIMITED',
          `Too many requests. Please retry after ${retryAfterSec} seconds.`,
          { retry_after_seconds: retryAfterSec, limit: options.max, window_ms: options.windowMs },
        ),
      );
      return;
    }

    entry.timestamps.push(now);
    next();
  };
}
