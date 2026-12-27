import type { OrderStatus, UserRole } from '../types.js';
import { AppError } from '../lib/errors.js';

export const ALLOWED_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};

export function assertLegalTransition(
  from: OrderStatus,
  to: OrderStatus,
  paymentStatus: string,
): { idempotentAccept: boolean } {
  // Payment-gated idempotent confirmation: webhook auto-accepts PLACED -> ACCEPTED once paid,
  // so allowing ACCEPTED -> ACCEPTED when already paid ensures restaurant confirmation calls stay smooth.
  if (from === 'ACCEPTED' && to === 'ACCEPTED' && paymentStatus === 'SUCCEEDED') {
    return { idempotentAccept: true };
  }

  const allowed = ALLOWED_TRANSITIONS[from];
  if (!allowed.includes(to)) {
    throw new AppError(
      409,
      'INVALID_TRANSITION',
      `Cannot transition order from ${from} to ${to}`,
      { from, to, allowed },
    );
  }

  if (to === 'ACCEPTED' && paymentStatus !== 'SUCCEEDED') {
    throw new AppError(
      409,
      'PAYMENT_REQUIRED',
      'Order cannot be accepted until payment succeeds',
      { payment_status: paymentStatus },
    );
  }

  return { idempotentAccept: false };
}

export function assertRoleCanTransition(params: {
  role: UserRole;
  userId: string;
  to: OrderStatus;
  from: OrderStatus;
  customerId: string;
  restaurantId: string;
  assignedRiderId: string | null;
}): void {
  const { role, userId, to, from, customerId, restaurantId, assignedRiderId } = params;
  if (role === 'admin') return;

  if (to === 'ACCEPTED' || to === 'READY') {
    if (role !== 'restaurant' || userId !== restaurantId) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the owning restaurant or admin can mark an order ${to}`,
      );
    }
    return;
  }

  if (to === 'PICKED_UP' || to === 'DELIVERED') {
    if (role !== 'rider' || !assignedRiderId || userId !== assignedRiderId) {
      throw new AppError(
        403,
        'FORBIDDEN',
        `Only the assigned rider or admin can mark an order ${to}`,
      );
    }
    return;
  }

  if (to === 'CANCELLED') {
    if (role === 'customer' && userId === customerId) {
      if (from === 'PLACED' || from === 'ACCEPTED') return;
      throw new AppError(
        409,
        'CANCELLATION_NOT_ALLOWED',
        `Customers cannot cancel an order once it is ${from}`,
      );
    }
    if (role === 'restaurant' && userId === restaurantId) {
      if (from === 'PLACED' || from === 'ACCEPTED' || from === 'READY') return;
      throw new AppError(
        409,
        'CANCELLATION_NOT_ALLOWED',
        `Restaurants cannot cancel an order once it is ${from}`,
      );
    }
    throw new AppError(403, 'FORBIDDEN', 'You are not permitted to cancel this order');
  }
}
