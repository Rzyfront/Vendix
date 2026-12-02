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

export interface LatePaymentBookingsEvent {
  store_id: number;
  order_id: number;
  payment_id: number;
  /** false when the order stayed `cancelled` (reopening it failed). */
  order_reopened: boolean;
}
