import type { PendingBookingSummary } from '../interfaces';
import { nextBookingOf } from './next-booking.util';

const booking = (date: string, start_time: string, end_time: string, first_name = 'Ana'): PendingBookingSummary => ({
  id: 1, booking_number: 'R1', date: `${date}T00:00:00.000Z`, start_time, end_time, status: 'confirmed',
  customer: { id: 1, first_name, last_name: 'Rojas' }, product: null,
});

describe('nextBookingOf (QUI-1388)', () => {
  const now = '2026-12-31T19:00';

  it('sin reservas no hay nada que mostrar', () => {
    expect(nextBookingOf([], now)).toBeNull();
    expect(nextBookingOf(undefined, now)).toBeNull();
  });

  it('salta la que ya terminó y conserva la que está en curso', () => {
    const past = booking('2026-12-31', '12:00', '13:00', 'Luis');
    const current = booking('2026-12-31', '18:30', '20:00');
    expect(nextBookingOf([past, current], now)).toEqual({ time: '6:30 p. m.', day: null, customer: 'Ana Rojas' });
    expect(nextBookingOf([past], now)?.customer).toBe('Luis Rojas');
  });

  it('una reserva que cruza la medianoche sigue vigente', () => {
    const late = booking('2026-12-31', '18:00', '01:00', 'Luis');
    expect(nextBookingOf([late, booking('2027-01-01', '12:00', '13:00')], now)?.customer).toBe('Luis Rojas');
  });

  it('dice el día cuando no es hoy, también al cambiar de año', () => {
    expect(nextBookingOf([booking('2027-01-01', '12:00', '13:00')], now)?.day).toBe('Mañana');
    expect(nextBookingOf([booking('2027-01-05', '12:00', '13:00')], now)?.day).toBe('5 ene');
  });
});
