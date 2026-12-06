import { Booking } from '../interfaces/reservation.interface';

/** Label the agenda shows on a booking whose order was cancelled (QUI-1151). */
export const ORDER_CANCELLED_LABEL = 'Orden cancelada';

/**
 * QUI-1151: the booking is still alive (not cancelled itself) but its order was
 * cancelled — a booking kept by its deposit, one already in progress, or a
 * legacy row the order cascade never reached. It no longer occupies the agenda
 * (the backend occupancy rule ignores it), so the agenda must not show it as an
 * active appointment.
 */
export function isBookingOfCancelledOrder(
  booking: Pick<Booking, 'status' | 'order'> | null | undefined,
): boolean {
  if (!booking || booking.status === 'cancelled') return false;
  return booking.order?.state === 'cancelled';
}
