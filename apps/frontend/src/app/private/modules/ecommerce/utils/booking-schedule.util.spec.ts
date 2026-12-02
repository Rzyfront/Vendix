import { formatBookingSchedule, pendingBookingSchedule, readPendingBookings } from './booking-schedule.util';

describe('booking schedule text', () => {
  afterEach(() => sessionStorage.removeItem('pending_bookings'));

  it('shows the day and the time range', () => {
    expect(formatBookingSchedule('2026-12-17', '08:00', '12:00')).toBe('jue 17 dic · 8:00 a. m. – 12:00 p. m.');
  });

  it('a @db.Date ISO value keeps its calendar day (UTC)', () => {
    expect(formatBookingSchedule('2026-12-17T00:00:00.000Z', '14:30', '15:30')).toBe(
      'jue 17 dic · 2:30 p. m. – 3:30 p. m.',
    );
  });

  it('a service booked by date shows only the day', () => {
    expect(formatBookingSchedule('2026-12-17')).toBe('jue 17 dic');
    expect(formatBookingSchedule(null)).toBe('');
  });

  it('reads the appointment chosen for a cart line from the pending selection', () => {
    sessionStorage.setItem(
      'pending_bookings',
      JSON.stringify({ '7:base': { date: '2026-12-17', start_time: '08:00', end_time: '12:00' } }),
    );
    expect(pendingBookingSchedule(7, null)).toBe('jue 17 dic · 8:00 a. m. – 12:00 p. m.');
    expect(pendingBookingSchedule(8, null)).toBeNull();
  });

  it('reads the selection passed in (the cart keeps it in a signal) and drops an entry without time for a timed service', () => {
    const bookings = { '7:base': { date: '2026-12-18', start_time: '09:00', end_time: '10:00' }, '9:base': { date: '2026-12-18' } };
    expect(pendingBookingSchedule(7, null, bookings)).toBe('vie 18 dic · 9:00 a. m. – 10:00 a. m.');
    expect(pendingBookingSchedule(9, null, bookings, true)).toBe('vie 18 dic');
    expect(pendingBookingSchedule(9, null, bookings, false)).toBeNull();
  });

  it('an unreadable selection is empty', () => {
    sessionStorage.setItem('pending_bookings', '{not json');
    expect(readPendingBookings()).toEqual({});
  });
});
