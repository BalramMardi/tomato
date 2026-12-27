export type UserRole = 'customer' | 'restaurant' | 'rider' | 'admin';

export type OrderStatus =
  | 'PLACED'
  | 'ACCEPTED'
  | 'READY'
  | 'PICKED_UP'
  | 'DELIVERED'
  | 'CANCELLED';

export type PaymentStatus = 'PENDING' | 'SUCCEEDED' | 'FAILED' | 'REFUNDED';

export type OfferStatus = 'PENDING' | 'ACCEPTED' | 'EXPIRED' | 'SUPERSEDED' | 'REJECTED';

export type RiderStatus = 'ONLINE' | 'OFFLINE';

export type DelayReason =
  | 'ON_TIME'
  | 'PAYMENT_PENDING'
  | 'KITCHEN_PREP_DELAY'
  | 'NO_RIDER_AVAILABLE'
  | 'DISPATCH_TIMEOUT_CHURN'
  | 'PICKUP_DELAY'
  | 'TRAFFIC_OR_ROUTE_DELAY'
  | 'RIDER_OFFLINE'
  | 'CANCELLED'
  | 'COMPLETED';

export interface LatLng {
  lat: number;
  lng: number;
}

export interface AuthUser {
  sub: string;
  role: UserRole;
  name?: string;
  email?: string;
}

export interface UserRecord {
  id: string;
  email: string;
  password_hash: string;
  role: UserRole;
  name: string;
  created_at: number;
}

export interface RestaurantRecord {
  id: string;
  name: string;
  lat: number;
  lng: number;
  avg_prep_seconds: number;
  created_at: number;
}

export interface RiderRecord {
  id: string;
  capacity: number;
  active_load: number;
  status: RiderStatus;
  last_lat: number | null;
  last_lng: number | null;
  last_seen_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface OrderItem {
  name: string;
  quantity: number;
  unit_price: number;
}

export interface OrderRecord {
  id: string;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items_json: string;
  subtotal: number;
  delivery_fee: number;
  surge_multiplier: number;
  total: number;
  currency: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  eta_seconds: number | null;
  eta_updated_at: number | null;
  accepted_at: number | null;
  ready_at: number | null;
  assigned_at: number | null;
  picked_up_at: number | null;
  delivered_at: number | null;
  cancelled_at: number | null;
  cancel_reason: string | null;
  delay_reason: DelayReason | null;
  batch_with_order_id: string | null;
  is_batched: number;
  created_at: number;
  updated_at: number;
}

export interface OrderAssignmentRecord {
  order_id: string;
  rider_id: string;
  offer_id: string;
  assigned_at: number;
  released_at: number | null;
  status: 'ACTIVE' | 'COMPLETED' | 'RELEASED';
}

export interface OfferRecord {
  id: string;
  order_id: string;
  rider_id: string;
  status: OfferStatus;
  distance_km: number | null;
  is_batched: number;
  batch_with_order_id: string | null;
  expires_at: number;
  created_at: number;
  responded_at: number | null;
}

export interface OrderEventRecord {
  id: number;
  order_id: string;
  event_type: string;
  from_status: OrderStatus | null;
  to_status: OrderStatus | null;
  actor_id: string | null;
  actor_role: string | null;
  metadata_json: string | null;
  created_at: number;
}

export interface JobRecord {
  id: string;
  type: 'dispatch_order' | 'offer_timeout';
  payload_json: string;
  dedupe_key: string | null;
  status: 'PENDING' | 'PROCESSING' | 'DONE' | 'FAILED';
  run_at: number;
  attempts: number;
  max_attempts: number;
  locked_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

export interface RiderLocationEntry {
  rider_id: string;
  lat: number;
  lng: number;
  heading: number | null;
  speed_mps: number | null;
  accuracy_m: number | null;
  timestamp_ms: number;
  last_seen_ms: number;
  distance_km?: number;
}

export interface OrderDTO {
  id: string;
  status: OrderStatus;
  total: number;
  subtotal: number;
  delivery_fee: number;
  surge_multiplier: number;
  currency: string;
  payment_status: PaymentStatus;
  customer_id: string;
  restaurant_id: string;
  assigned_rider_id: string | null;
  items: OrderItem[];
  pickup_location: LatLng;
  dropoff_location: LatLng;
  eta_seconds: number | null;
  eta_text: string | null;
  eta_updated_at: string | null;
  rider_location?: {
    lat: number;
    lng: number;
    heading: number | null;
    speed_mps: number | null;
    updated_at: string;
  } | null;
  is_batched: boolean;
  batch_with_order_id: string | null;
  delay_reason: DelayReason | null;
  cancel_reason: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  assigned_at: string | null;
  picked_up_at: string | null;
  delivered_at: string | null;
  cancelled_at: string | null;
  created_at: string;
  updated_at: string;
  timeline?: Array<{
    event_type: string;
    from_status: OrderStatus | null;
    to_status: OrderStatus | null;
    actor_id: string | null;
    actor_role: string | null;
    metadata: Record<string, unknown> | null;
    created_at: string;
  }>;
}

export interface RealtimeEvent {
  event: 'snapshot' | 'status' | 'rider_assigned' | 'location' | 'eta' | 'offer' | 'payment';
  order_id: string;
  data: Record<string, unknown>;
  ts: string;
}
