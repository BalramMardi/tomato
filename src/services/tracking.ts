import type { Database } from '../db/index.js';
import type { EventBus } from '../events/index.js';
import type { LocationStore } from '../location/index.js';
import { computeOrderEtaSeconds, formatEtaText, haversineKm } from '../lib/geo.js';
import type { OrderDTO, OrderEventRecord, OrderItem, OrderRecord } from '../types.js';

export function toIso(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined) return null;
  return new Date(Number(ms)).toISOString();
}

export function mapOrderRecordToDTO(
  row: OrderRecord,
  options: {
    riderLocation?: OrderDTO['rider_location'];
    timeline?: OrderEventRecord[];
  } = {},
): OrderDTO {
  let items: OrderItem[] = [];
  try {
    items = JSON.parse(row.items_json) as OrderItem[];
  } catch {
    items = [];
  }

  const dto: OrderDTO = {
    id: row.id,
    status: row.status,
    total: Number(Number(row.total).toFixed(2)),
    subtotal: Number(Number(row.subtotal).toFixed(2)),
    delivery_fee: Number(Number(row.delivery_fee).toFixed(2)),
    surge_multiplier: Number(row.surge_multiplier),
    currency: row.currency,
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    assigned_rider_id: row.assigned_rider_id,
    items,
    pickup_location: { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) },
    dropoff_location: { lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) },
    eta_seconds: row.eta_seconds !== null ? Number(row.eta_seconds) : null,
    eta_text: formatEtaText(row.eta_seconds !== null ? Number(row.eta_seconds) : null),
    eta_updated_at: toIso(row.eta_updated_at),
    rider_location: options.riderLocation ?? null,
    is_batched: Boolean(row.is_batched),
    batch_with_order_id: row.batch_with_order_id,
    delay_reason: row.delay_reason,
    cancel_reason: row.cancel_reason,
    accepted_at: toIso(row.accepted_at),
    ready_at: toIso(row.ready_at),
    assigned_at: toIso(row.assigned_at),
    picked_up_at: toIso(row.picked_up_at),
    delivered_at: toIso(row.delivered_at),
    cancelled_at: toIso(row.cancelled_at),
    created_at: toIso(row.created_at)!,
    updated_at: toIso(row.updated_at)!,
  };

  if (options.timeline) {
    dto.timeline = options.timeline.map((e) => ({
      event_type: e.event_type,
      from_status: e.from_status,
      to_status: e.to_status,
      actor_id: e.actor_id,
      actor_role: e.actor_role,
      metadata: e.metadata_json ? (JSON.parse(e.metadata_json) as Record<string, unknown>) : null,
      created_at: toIso(e.created_at)!,
    }));
  }

  return dto;
}

export class TrackingService {
  constructor(
    private readonly db: Database,
    private readonly locationStore: LocationStore,
    private readonly eventBus: EventBus,
  ) {}

  async buildOrderSnapshot(orderId: string, includeTimeline = false): Promise<OrderDTO | null> {
    const order = await this.db.get<OrderRecord>(`SELECT * FROM orders WHERE id = ?`, [orderId]);
    if (!order) return null;

    let riderLocation: OrderDTO['rider_location'] = null;
    if (order.assigned_rider_id && (order.status === 'READY' || order.status === 'PICKED_UP')) {
      const loc = await this.locationStore.getRiderLocation(order.assigned_rider_id);
      if (loc) {
        riderLocation = {
          lat: loc.lat,
          lng: loc.lng,
          heading: loc.heading,
          speed_mps: loc.speed_mps,
          updated_at: new Date(loc.last_seen_ms).toISOString(),
        };
      }
    }

    const timeline = includeTimeline
      ? await this.db.all<OrderEventRecord>(
          `SELECT * FROM order_events WHERE order_id = ? ORDER BY id ASC`,
          [orderId],
        )
      : undefined;

    return mapOrderRecordToDTO(order, { riderLocation, timeline });
  }

  async onRiderLocationUpdated(params: {
    rider_id: string;
    lat: number;
    lng: number;
    heading: number | null;
    speed_mps: number | null;
    timestamp_ms: number;
  }): Promise<number> {
    const activeOrders = await this.db.all<OrderRecord>(
      `SELECT * FROM orders WHERE assigned_rider_id = ? AND status IN ('READY', 'PICKED_UP')`,
      [params.rider_id],
    );
    if (activeOrders.length === 0) return 0;

    const now = Date.now();
    const isoNow = new Date(params.timestamp_ms).toISOString();

    for (const order of activeOrders) {
      const etaSeconds = computeOrderEtaSeconds({
        status: order.status,
        pickup: { lat: order.pickup_lat, lng: order.pickup_lng },
        dropoff: { lat: order.dropoff_lat, lng: order.dropoff_lng },
        riderLocation: { lat: params.lat, lng: params.lng },
        riderSpeedMps: params.speed_mps,
      });

      const target =
        order.status === 'READY'
          ? { lat: order.pickup_lat, lng: order.pickup_lng }
          : { lat: order.dropoff_lat, lng: order.dropoff_lng };
      const distanceRemainingKm = Number(
        haversineKm({ lat: params.lat, lng: params.lng }, target).toFixed(3),
      );

      await this.db.run(
        `UPDATE orders SET eta_seconds = ?, eta_updated_at = ?, updated_at = ? WHERE id = ?`,
        [etaSeconds, now, now, order.id],
      );

      await this.eventBus.publishOrderEvent({
        event: 'location',
        order_id: order.id,
        data: {
          rider_id: params.rider_id,
          status: order.status,
          lat: params.lat,
          lng: params.lng,
          heading: params.heading,
          speed_mps: params.speed_mps,
          distance_remaining_km: distanceRemainingKm,
          eta_seconds: etaSeconds,
          eta_text: formatEtaText(etaSeconds),
          updated_at: isoNow,
        },
        ts: isoNow,
      });

      if (etaSeconds !== order.eta_seconds) {
        await this.eventBus.publishOrderEvent({
          event: 'eta',
          order_id: order.id,
          data: {
            eta_seconds: etaSeconds,
            eta_text: formatEtaText(etaSeconds),
            distance_remaining_km: distanceRemainingKm,
          },
          ts: isoNow,
        });
      }
    }

    return activeOrders.length;
  }
}
