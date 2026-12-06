import { Booking } from '../interfaces/reservation.interface';
import { ORDER_CANCELLED_LABEL, isBookingOfCancelledOrder } from './booking-order-cancelled.util';

const booking = (status: Booking['status'], orderState?: string): Pick<Booking, 'status' | 'order'> => ({
  status,
  order: orderState ? { id: 1, order_number: 'ORD-1', state: orderState } : undefined,
});

describe('isBookingOfCancelledOrder (QUI-1151)', () => {
  it('flags a live booking whose order was cancelled', () => {
    expect(isBookingOfCancelledOrder(booking('confirmed', 'cancelled'))).toBeTrue();
    expect(isBookingOfCancelledOrder(booking('pending', 'cancelled'))).toBeTrue();
    expect(isBookingOfCancelledOrder(booking('attending', 'cancelled'))).toBeTrue();
  });

  it('leaves alone bookings without an order or with an active order', () => {
    expect(isBookingOfCancelledOrder(booking('confirmed'))).toBeFalse();
    expect(isBookingOfCancelledOrder(booking('confirmed', 'processing'))).toBeFalse();
    expect(isBookingOfCancelledOrder(booking('confirmed', 'finished'))).toBeFalse();
    expect(isBookingOfCancelledOrder(null)).toBeFalse();
  });

  it('a cancelled booking keeps its own «Cancelada» status, not the order label', () => {
    expect(isBookingOfCancelledOrder(booking('cancelled', 'cancelled'))).toBeFalse();
  });

  it('exposes the label the agenda shows', () => {
    expect(ORDER_CANCELLED_LABEL).toBe('Orden cancelada');
  });
});
