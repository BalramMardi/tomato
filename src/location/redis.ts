import { Redis } from 'ioredis';
import type { RiderLocationEntry } from '../types.js';
import type { LocationStore, LocationUpdateInput, LocationUpdateResult } from './store.js';

const GEO_KEY = 'tomato:riders:geo';
const SEEN_ZSET_KEY = 'tomato:riders:seen';
const META_PREFIX = 'tomato:rider:meta:';

export class RedisLocationStore implements LocationStore {
  public readonly kind = 'redis' as const;
  private readonly redis: Redis;
  private pingsAccepted = 0;
  private pingsRejectedStale = 0;
  private onlineSweepsRemoved = 0;

  constructor(redisUrl: string, private readonly offlineThresholdMs: number) {
    this.redis = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
  }

  private metaKey(riderId: string): string {
    return `${META_PREFIX}${riderId}`;
  }

  async updateLocation(input: LocationUpdateInput): Promise<LocationUpdateResult> {
    const nowMs = input.now_ms ?? Date.now();
    const timestampMs = input.timestamp_ms ?? nowMs;
    const key = this.metaKey(input.rider_id);
    const existing = await this.redis.hgetall(key);

    const prevTs = existing.timestamp_ms ? Number(existing.timestamp_ms) : 0;
    const prevSeen = existing.last_seen_ms ? Number(existing.last_seen_ms) : 0;
    if (existing.rider_id && timestampMs < prevTs) {
      this.pingsRejectedStale += 1;
      return {
        accepted: false,
        was_offline: false,
        entry: {
          rider_id: input.rider_id,
          lat: Number(existing.lat),
          lng: Number(existing.lng),
          heading: existing.heading ? Number(existing.heading) : null,
          speed_mps: existing.speed_mps ? Number(existing.speed_mps) : null,
          accuracy_m: existing.accuracy_m ? Number(existing.accuracy_m) : null,
          timestamp_ms: prevTs,
          last_seen_ms: prevSeen,
        },
      };
    }

    const wasOffline = !existing.rider_id || nowMs - prevSeen > this.offlineThresholdMs;
    const entry: RiderLocationEntry = {
      rider_id: input.rider_id,
      lat: input.lat,
      lng: input.lng,
      heading: input.heading ?? (existing.heading ? Number(existing.heading) : null),
      speed_mps: input.speed_mps ?? (existing.speed_mps ? Number(existing.speed_mps) : null),
      accuracy_m: input.accuracy_m ?? null,
      timestamp_ms: timestampMs,
      last_seen_ms: nowMs,
    };

    const pipe = this.redis.pipeline();
    pipe.geoadd(GEO_KEY, entry.lng, entry.lat, entry.rider_id);
    pipe.zadd(SEEN_ZSET_KEY, nowMs, entry.rider_id);
    pipe.hset(key, {
      rider_id: entry.rider_id,
      lat: String(entry.lat),
      lng: String(entry.lng),
      heading: entry.heading !== null ? String(entry.heading) : '',
      speed_mps: entry.speed_mps !== null ? String(entry.speed_mps) : '',
      accuracy_m: entry.accuracy_m !== null ? String(entry.accuracy_m) : '',
      timestamp_ms: String(entry.timestamp_ms),
      last_seen_ms: String(entry.last_seen_ms),
    });
    // Expire stale metadata after 10x offline threshold
    pipe.pexpire(key, this.offlineThresholdMs * 10);
    await pipe.exec();

    this.pingsAccepted += 1;
    return { accepted: true, was_offline: wasOffline, entry };
  }

  async getRiderLocation(riderId: string, nowMs = Date.now()): Promise<RiderLocationEntry | null> {
    const data = await this.redis.hgetall(this.metaKey(riderId));
    if (!data.rider_id) return null;
    const lastSeen = Number(data.last_seen_ms);
    if (nowMs - lastSeen > this.offlineThresholdMs) return null;
    return {
      rider_id: data.rider_id,
      lat: Number(data.lat),
      lng: Number(data.lng),
      heading: data.heading !== '' ? Number(data.heading) : null,
      speed_mps: data.speed_mps !== '' ? Number(data.speed_mps) : null,
      accuracy_m: data.accuracy_m !== '' ? Number(data.accuracy_m) : null,
      timestamp_ms: Number(data.timestamp_ms),
      last_seen_ms: lastSeen,
    };
  }

  async isRiderOnline(riderId: string, nowMs = Date.now()): Promise<boolean> {
    const score = await this.redis.zscore(SEEN_ZSET_KEY, riderId);
    if (!score) return false;
    return nowMs - Number(score) <= this.offlineThresholdMs;
  }

  async findNearest(
    lat: number,
    lng: number,
    radiusKm: number,
    limit = 50,
    nowMs = Date.now(),
  ): Promise<RiderLocationEntry[]> {
    const raw = (await this.redis.call(
      'GEOSEARCH',
      GEO_KEY,
      'FROMLONLAT',
      String(lng),
      String(lat),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'COUNT',
      String(limit * 2),
      'WITHDIST',
      'WITHCOORD',
    )) as Array<[string, string, [string, string]]>;

    if (!raw || raw.length === 0) return [];
    const cutoff = nowMs - this.offlineThresholdMs;
    const pipe = this.redis.pipeline();
    for (const [riderId] of raw) {
      pipe.hgetall(this.metaKey(riderId));
    }
    const metaResults = await pipe.exec();
    const out: RiderLocationEntry[] = [];

    for (let i = 0; i < raw.length; i++) {
      const [riderId, distStr, coord] = raw[i];
      const meta = (metaResults?.[i]?.[1] ?? {}) as Record<string, string>;
      const lastSeen = meta.last_seen_ms ? Number(meta.last_seen_ms) : 0;
      if (!lastSeen || lastSeen < cutoff) continue;
      out.push({
        rider_id: riderId,
        lat: Number(coord[1]),
        lng: Number(coord[0]),
        heading: meta.heading ? Number(meta.heading) : null,
        speed_mps: meta.speed_mps ? Number(meta.speed_mps) : null,
        accuracy_m: meta.accuracy_m ? Number(meta.accuracy_m) : null,
        timestamp_ms: Number(meta.timestamp_ms || lastSeen),
        last_seen_ms: lastSeen,
        distance_km: Number(distStr),
      });
      if (out.length >= limit) break;
    }

    return out;
  }

  async sweepOffline(nowMs = Date.now()): Promise<string[]> {
    const cutoff = nowMs - this.offlineThresholdMs;
    const staleIds = await this.redis.zrangebyscore(SEEN_ZSET_KEY, '-inf', cutoff);
    if (staleIds.length === 0) return [];

    const pipe = this.redis.pipeline();
    pipe.zrem(SEEN_ZSET_KEY, ...staleIds);
    pipe.zrem(GEO_KEY, ...staleIds);
    await pipe.exec();

    this.onlineSweepsRemoved += staleIds.length;
    return staleIds;
  }

  async getOnlineCount(nowMs = Date.now()): Promise<number> {
    return this.redis.zcount(SEEN_ZSET_KEY, nowMs - this.offlineThresholdMs, '+inf');
  }

  getMetrics() {
    return {
      pings_accepted: this.pingsAccepted,
      pings_rejected_stale: this.pingsRejectedStale,
      online_sweeps_removed: this.onlineSweepsRemoved,
    };
  }

  async close(): Promise<void> {
    await this.redis.quit();
  }
}
