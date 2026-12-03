import { bookingDaySpan, bookingDurationMinutes } from './booking-day-span.util';

describe('bookingDaySpan', () => {
  it('keeps a daytime booking unchanged', () => {
    const b = { date: '2026-03-06', start_time: '10:00', end_time: '11:30' };
    expect(bookingDaySpan(b, '2026-03-06')).toEqual({ start: '10:00', end: '11:30' });
  });

  it('clips an overnight booking on both days', () => {
    const b = { date: '2026-03-06T00:00:00.000Z', end_date: '2026-03-07', start_time: '23:00', end_time: '01:00' };
    expect(bookingDaySpan(b, '2026-03-06')).toEqual({ start: '23:00', end: '24:00' });
    expect(bookingDaySpan(b, '2026-03-07')).toEqual({ start: '00:00', end: '01:00' });
  });
});

describe('bookingDurationMinutes (QUI-971)', () => {
  it('counts a daytime booking', () => {
    expect(bookingDurationMinutes({ date: '2026-03-06', start_time: '10:00', end_time: '11:30' })).toBe(90);
  });

  it('counts an overnight booking with or without end_date', () => {
    expect(
      bookingDurationMinutes({ date: '2026-03-06T00:00:00.000Z', end_date: '2026-03-07', start_time: '23:00', end_time: '01:00' }),
    ).toBe(120);
    expect(bookingDurationMinutes({ date: '2026-03-06', start_time: '23:00:00', end_time: '01:00:00' })).toBe(120);
  });

  it('counts every day of a multi-day booking', () => {
    expect(
      bookingDurationMinutes({ date: '2026-03-06', end_date: '2026-03-08', start_time: '10:00', end_time: '10:00' }),
    ).toBe(2880);
  });

  it('returns 0 when the booking cannot be read', () => {
    expect(bookingDurationMinutes({ date: 'x', start_time: '', end_time: '' })).toBe(0);
  });
});
