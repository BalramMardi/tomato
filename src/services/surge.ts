import type { Database } from '../db/index.js';
import type { LocationStore } from '../location/index.js';
import { spatialCellKey } from '../lib/geo.js';

export interface SurgeInfo {
  zone_key: string;
  surge_multiplier: number;
  demand_orders: number;
  available_riders: number;
  demand_supply_ratio: number;
  level: 'NORMAL' | 'MODERATE' | 'HIGH' | 'PEAK';
}

export class SurgeService {
  constructor(
    private readonly db: Database,
    private readonly locationStore: LocationStore,
  ) {}

  async getZoneSurge(lat: number, lng: number, radiusKm = 4): Promise<SurgeInfo> {
    const zoneKey = spatialCellKey(lat, lng, 0.02);
    const latDelta = radiusKm / 111.32;
    const lngDelta = radiusKm / (111.32 * Math.max(0.1, Math.cos((lat * Math.PI) / 180)));

    const demandRow = await this.db.get<{ cnt: number | string }>(
      `SELECT COUNT(*) as cnt FROM orders
       WHERE status IN ('READY', 'ACCEPTED', 'PLACED')
         AND pickup_lat BETWEEN ? AND ?
         AND pickup_lng BETWEEN ? AND ?`,
      [lat - latDelta, lat + latDelta, lng - lngDelta, lng + lngDelta],
    );
    const demandOrders = Number(demandRow?.cnt ?? 0);

    const nearby = await this.locationStore.findNearest(lat, lng, radiusKm, 200);
    let availableRiders = 0;
    if (nearby.length > 0) {
      const ids = nearby.map((n) => n.rider_id);
      const placeholders = ids.map(() => '?').join(',');
      const riders = await this.db.all<{ id: string; capacity: number; active_load: number }>(
        `SELECT id, capacity, active_load FROM riders WHERE id IN (${placeholders})`,
        ids,
      );
      for (const r of riders) {
        if (r.active_load < r.capacity) {
          availableRiders += r.capacity - r.active_load;
        }
      }
    }

    const ratio = availableRiders === 0 ? (demandOrders > 0 ? 3.0 : 1.0) : demandOrders / availableRiders;

    let multiplier = 1.0;
    let level: SurgeInfo['level'] = 'NORMAL';
    if (ratio >= 2.5) {
      multiplier = 1.8;
      level = 'PEAK';
    } else if (ratio >= 1.8) {
      multiplier = 1.5;
      level = 'HIGH';
    } else if (ratio >= 1.2) {
      multiplier = 1.25;
      level = 'MODERATE';
    }

    return {
      zone_key: zoneKey,
      surge_multiplier: multiplier,
      demand_orders: demandOrders,
      available_riders: availableRiders,
      demand_supply_ratio: Number(ratio.toFixed(2)),
      level,
    };
  }
}
