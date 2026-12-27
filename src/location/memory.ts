import { haversineKm } from '../lib/geo.js';
import type { RiderLocationEntry } from '../types.js';
import type { LocationStore, LocationUpdateInput, LocationUpdateResult } from './store.js';

const CELL_SIZE_DEG = 0.015; // ~1.67 km per grid cell
const KM_PER_DEG_LAT = 111.32;

function cellKey(latIdx: number, lngIdx: number): string {
  return `${latIdx}:${lngIdx}`;
}

function latToCell(lat: number): number {
  return Math.floor(lat / CELL_SIZE_DEG);
}

function lngToCell(lng: number): number {
  return Math.floor(lng / CELL_SIZE_DEG);
}

export class MemoryLocationStore implements LocationStore {
  public readonly kind = 'memory' as const;
  private readonly riders = new Map<string, RiderLocationEntry>();
  private readonly riderCell = new Map<string, string>();
  private readonly grid = new Map<string, Set<string>>();
  private pingsAccepted = 0;
  private pingsRejectedStale = 0;
  private onlineSweepsRemoved = 0;

  constructor(private readonly offlineThresholdMs: number) {}

  private addToCell(riderId: string, key: string): void {
    const prevKey = this.riderCell.get(riderId);
    if (prevKey === key) return;
    if (prevKey) {
      const prevSet = this.grid.get(prevKey);
      if (prevSet) {
        prevSet.delete(riderId);
        if (prevSet.size === 0) this.grid.delete(prevKey);
      }
    }
    let set = this.grid.get(key);
    if (!set) {
      set = new Set<string>();
      this.grid.set(key, set);
    }
    set.add(riderId);
    this.riderCell.set(riderId, key);
  }

  private removeFromGrid(riderId: string): void {
    const prevKey = this.riderCell.get(riderId);
    if (prevKey) {
      const prevSet = this.grid.get(prevKey);
      if (prevSet) {
        prevSet.delete(riderId);
        if (prevSet.size === 0) this.grid.delete(prevKey);
      }
      this.riderCell.delete(riderId);
    }
  }

  async updateLocation(input: LocationUpdateInput): Promise<LocationUpdateResult> {
    const nowMs = input.now_ms ?? Date.now();
    const timestampMs = input.timestamp_ms ?? nowMs;
    const existing = this.riders.get(input.rider_id);

    // Reject out-of-order stale pings older than the latest stored timestamp
    if (existing && timestampMs < existing.timestamp_ms) {
      this.pingsRejectedStale += 1;
      return { accepted: false, was_offline: false, entry: existing };
    }

    const wasOffline = !existing || !this.riderCell.has(input.rider_id) || nowMs - existing.last_seen_ms > this.offlineThresholdMs;
    const entry: RiderLocationEntry = {
      rider_id: input.rider_id,
      lat: input.lat,
      lng: input.lng,
      heading: input.heading ?? existing?.heading ?? null,
      speed_mps: input.speed_mps ?? existing?.speed_mps ?? null,
      accuracy_m: input.accuracy_m ?? null,
      timestamp_ms: timestampMs,
      last_seen_ms: nowMs,
    };

    this.riders.set(input.rider_id, entry);
    if (nowMs - entry.last_seen_ms <= this.offlineThresholdMs) {
      this.addToCell(input.rider_id, cellKey(latToCell(input.lat), lngToCell(input.lng)));
    }
    this.pingsAccepted += 1;
    return { accepted: true, was_offline: wasOffline, entry };
  }

  async getRiderLocation(riderId: string, nowMs = Date.now()): Promise<RiderLocationEntry | null> {
    const entry = this.riders.get(riderId);
    if (!entry) return null;
    if (nowMs - entry.last_seen_ms > this.offlineThresholdMs) return null;
    return { ...entry };
  }

  async isRiderOnline(riderId: string, nowMs = Date.now()): Promise<boolean> {
    const entry = this.riders.get(riderId);
    if (!entry) return false;
    return nowMs - entry.last_seen_ms <= this.offlineThresholdMs;
  }

  async findNearest(
    lat: number,
    lng: number,
    radiusKm: number,
    limit = 50,
    nowMs = Date.now(),
  ): Promise<RiderLocationEntry[]> {
    const latDeltaDeg = radiusKm / KM_PER_DEG_LAT;
    const cosLat = Math.max(0.1, Math.cos((lat * Math.PI) / 180));
    const lngDeltaDeg = radiusKm / (KM_PER_DEG_LAT * cosLat);

    const minLatCell = latToCell(lat - latDeltaDeg);
    const maxLatCell = latToCell(lat + latDeltaDeg);
    const minLngCell = lngToCell(lng - lngDeltaDeg);
    const maxLngCell = lngToCell(lng + lngDeltaDeg);

    const results: RiderLocationEntry[] = [];
    for (let cx = minLatCell; cx <= maxLatCell; cx++) {
      for (let cy = minLngCell; cy <= maxLngCell; cy++) {
        const set = this.grid.get(cellKey(cx, cy));
        if (!set) continue;
        for (const riderId of set) {
          const entry = this.riders.get(riderId);
          if (!entry) continue;
          if (nowMs - entry.last_seen_ms > this.offlineThresholdMs) continue;
          const dist = haversineKm({ lat, lng }, { lat: entry.lat, lng: entry.lng });
          if (dist <= radiusKm) {
            results.push({ ...entry, distance_km: dist });
          }
        }
      }
    }

    results.sort((a, b) => (a.distance_km ?? 0) - (b.distance_km ?? 0));
    return results.slice(0, limit);
  }

  async sweepOffline(nowMs = Date.now()): Promise<string[]> {
    const cutoff = nowMs - this.offlineThresholdMs;
    const wentOffline: string[] = [];
    for (const riderId of Array.from(this.riderCell.keys())) {
      const entry = this.riders.get(riderId);
      if (!entry || entry.last_seen_ms < cutoff) {
        this.removeFromGrid(riderId);
        wentOffline.push(riderId);
      }
    }
    this.onlineSweepsRemoved += wentOffline.length;
    return wentOffline;
  }

  async getOnlineCount(nowMs = Date.now()): Promise<number> {
    const cutoff = nowMs - this.offlineThresholdMs;
    let count = 0;
    for (const riderId of this.riderCell.keys()) {
      const entry = this.riders.get(riderId);
      if (entry && entry.last_seen_ms >= cutoff) count += 1;
    }
    return count;
  }

  getMetrics() {
    return {
      pings_accepted: this.pingsAccepted,
      pings_rejected_stale: this.pingsRejectedStale,
      online_sweeps_removed: this.onlineSweepsRemoved,
    };
  }

  async close(): Promise<void> {
    this.riders.clear();
    this.riderCell.clear();
    this.grid.clear();
  }
}
