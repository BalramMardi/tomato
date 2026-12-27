import type { RiderLocationEntry } from '../types.js';

export interface LocationUpdateInput {
  rider_id: string;
  lat: number;
  lng: number;
  heading?: number | null;
  speed_mps?: number | null;
  accuracy_m?: number | null;
  timestamp_ms?: number;
  now_ms?: number;
}

export interface LocationUpdateResult {
  accepted: boolean;
  was_offline: boolean;
  entry: RiderLocationEntry;
}

export interface LocationStore {
  readonly kind: 'memory' | 'redis';
  updateLocation(input: LocationUpdateInput): Promise<LocationUpdateResult>;
  getRiderLocation(riderId: string, nowMs?: number): Promise<RiderLocationEntry | null>;
  isRiderOnline(riderId: string, nowMs?: number): Promise<boolean>;
  findNearest(
    lat: number,
    lng: number,
    radiusKm: number,
    limit?: number,
    nowMs?: number,
  ): Promise<RiderLocationEntry[]>;
  sweepOffline(nowMs?: number): Promise<string[]>;
  getOnlineCount(nowMs?: number): Promise<number>;
  getMetrics(): { pings_accepted: number; pings_rejected_stale: number; online_sweeps_removed: number };
  close(): Promise<void>;
}
