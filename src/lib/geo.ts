import type { LatLng, OrderStatus } from '../types.js';

const EARTH_RADIUS_KM = 6371;
const ROAD_TORTUOSITY_FACTOR = 1.35;
const DEFAULT_URBAN_SPEED_MPS = 7.0; // ~25.2 km/h
const MIN_EFFECTIVE_SPEED_MPS = 4.2; // ~15 km/h
const MAX_EFFECTIVE_SPEED_MPS = 12.5; // ~45 km/h
const PICKUP_HANDOFF_SECONDS = 120;

export function toRadians(deg: number): number {
  return (deg * Math.PI) / 180;
}

export function haversineKm(a: LatLng, b: LatLng): number {
  const dLat = toRadians(b.lat - a.lat);
  const dLng = toRadians(b.lng - a.lng);
  const lat1 = toRadians(a.lat);
  const lat2 = toRadians(b.lat);
  const sinDLat = Math.sin(dLat / 2);
  const sinDLng = Math.sin(dLng / 2);
  const h = sinDLat * sinDLat + Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

export function bearingDegrees(from: LatLng, to: LatLng): number {
  const lat1 = toRadians(from.lat);
  const lat2 = toRadians(to.lat);
  const dLng = toRadians(to.lng - from.lng);
  const y = Math.sin(dLng) * Math.cos(lat2);
  const x =
    Math.cos(lat1) * Math.sin(lat2) -
    Math.sin(lat1) * Math.cos(lat2) * Math.cos(dLng);
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function angleDifferenceDegrees(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return diff > 180 ? 360 - diff : diff;
}

export function effectiveSpeedMps(reportedSpeedMps: number | null | undefined): number {
  if (reportedSpeedMps == null || !Number.isFinite(reportedSpeedMps) || reportedSpeedMps < 1.0) {
    return DEFAULT_URBAN_SPEED_MPS;
  }
  return Math.max(MIN_EFFECTIVE_SPEED_MPS, Math.min(MAX_EFFECTIVE_SPEED_MPS, reportedSpeedMps));
}

export function estimateTravelSeconds(
  from: LatLng,
  to: LatLng,
  reportedSpeedMps?: number | null,
): number {
  const roadDistanceMeters = haversineKm(from, to) * ROAD_TORTUOSITY_FACTOR * 1000;
  const speed = effectiveSpeedMps(reportedSpeedMps);
  return Math.max(30, Math.round(roadDistanceMeters / speed));
}

export function computeOrderEtaSeconds(params: {
  status: OrderStatus;
  pickup: LatLng;
  dropoff: LatLng;
  riderLocation?: LatLng | null;
  riderSpeedMps?: number | null;
  prepSecondsRemaining?: number;
}): number | null {
  const { status, pickup, dropoff, riderLocation, riderSpeedMps, prepSecondsRemaining } = params;

  if (status === 'DELIVERED') return 0;
  if (status === 'CANCELLED') return null;

  const legToCustomer = estimateTravelSeconds(pickup, dropoff, riderSpeedMps);

  if (status === 'PLACED' || status === 'ACCEPTED') {
    const prep = prepSecondsRemaining ?? (status === 'PLACED' ? 900 : 720);
    return Math.round(prep + PICKUP_HANDOFF_SECONDS + legToCustomer);
  }

  if (status === 'READY') {
    if (riderLocation) {
      const legToRestaurant = estimateTravelSeconds(riderLocation, pickup, riderSpeedMps);
      return Math.round(legToRestaurant + PICKUP_HANDOFF_SECONDS + legToCustomer);
    }
    // Unassigned READY order: add estimated dispatch/pickup overhead
    return Math.round(240 + PICKUP_HANDOFF_SECONDS + legToCustomer);
  }

  if (status === 'PICKED_UP') {
    const origin = riderLocation ?? pickup;
    return estimateTravelSeconds(origin, dropoff, riderSpeedMps);
  }

  return null;
}

export function formatEtaText(etaSeconds: number | null): string | null {
  if (etaSeconds === null) return null;
  if (etaSeconds <= 0) return 'Arrived';
  const mins = Math.ceil(etaSeconds / 60);
  if (mins <= 1) return '1 min';
  return `${mins} mins`;
}

export function computeBatchDetourRatio(params: {
  riderStart: LatLng;
  orderAPickup: LatLng;
  orderADropoff: LatLng;
  orderBPickup: LatLng;
  orderBDropoff: LatLng;
}): number {
  const { riderStart, orderAPickup, orderADropoff, orderBPickup, orderBDropoff } = params;
  const directTotal =
    haversineKm(riderStart, orderAPickup) +
    haversineKm(orderAPickup, orderADropoff) +
    haversineKm(orderBPickup, orderBDropoff);
  if (directTotal <= 0.05) return 1;

  // Evaluate both dropoff orderings: (P_A -> P_B -> D_A -> D_B) and (P_A -> P_B -> D_B -> D_A)
  const routeAB =
    haversineKm(riderStart, orderAPickup) +
    haversineKm(orderAPickup, orderBPickup) +
    haversineKm(orderBPickup, orderADropoff) +
    haversineKm(orderADropoff, orderBDropoff);

  const routeBA =
    haversineKm(riderStart, orderAPickup) +
    haversineKm(orderAPickup, orderBPickup) +
    haversineKm(orderBPickup, orderBDropoff) +
    haversineKm(orderBDropoff, orderADropoff);

  return Math.min(routeAB, routeBA) / directTotal;
}

export function spatialCellKey(lat: number, lng: number, cellSizeDeg = 0.02): string {
  const latCell = Math.floor(lat / cellSizeDeg);
  const lngCell = Math.floor(lng / cellSizeDeg);
  return `${latCell}:${lngCell}`;
}
