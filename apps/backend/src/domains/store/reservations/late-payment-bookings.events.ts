// «El pago gana siempre» (#1512): events and payment markers shared by the
// payment webhook and the reservations domain. No imports: safe from both sides.

/** Emitted by the payment webhook after a gateway approval on an order with released bookings. */
export const LATE_PAYMENT_BOOKINGS_EVENT = 'order.late_payment_bookings';
/** Emitted once per released booking whose slot/seats were taken meanwhile: the admin decides. */
export const LATE_PAYMENT_BOOKING_UNAVAILABLE_EVENT = 'booking.late_payment_unavailable';
/** Emitted when the payment entered but its cancelled order could not be reopened. */
export const LATE_PAYMENT_ORDER_NOT_REOPENED_EVENT = 'order.late_payment_not_reopened';
/**
 * Key on the payment's `gateway_response`: ids of the bookings this payment
 * paid for but could not get back. The customer order view reads it to say
 * «Tu pago entró. La tienda te contactará para confirmar tu cita».
 */
export const LATE_PAYMENT_UNAVAILABLE_KEY = 'late_payment_unavailable_booking_ids';
/** Key on the payment's `gateway_response`: the admin was already told the order could not be reopened. */
export const LATE_PAYMENT_ORDER_ALERTED_KEY = 'late_payment_order_not_reopened_alerted';

/** Key on the payment's `gateway_response`: this approval claimed (under the order lock) the reopen of its cancelled order. */
export const LATE_REOPEN_CLAIMED_KEY = 'late_payment_reopen_claimed';

export interface LatePaymentBookingsEvent {
  store_id: number;
  order_id: number;
  payment_id: number;
  /** false when the order stayed `cancelled` (reopening it failed). */
  order_reopened: boolean;
}

/**
 * Bookings a settled payment paid for but could not get back (slot taken):
 * the customer sees «Tu pago entró. La tienda te contactará para confirmar tu cita».
 */
export function lateUnavailableBookingIds(
  payments: ReadonlyArray<{ state: string; gateway_response?: unknown }>,
): Set<number> {
  const ids = new Set<number>();
  for (const p of payments) {
    if (!['succeeded', 'captured'].includes(p.state)) continue;
    const response = p.gateway_response;
    if (!response || typeof response !== 'object' || Array.isArray(response)) continue;
    const list = (response as Record<string, unknown>)[LATE_PAYMENT_UNAVAILABLE_KEY];
    if (Array.isArray(list)) for (const id of list) if (typeof id === 'number') ids.add(id);
  }
  return ids;
}
