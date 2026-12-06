import {
  bookingEndDateFor,
  clipBookingToDay,
  entrySpans,
  freeEntryClockSlots,
  freeEntryRunsPastWindow,
  isOvernight,
  validateWeeklyBlocks,
  windowMinutes,
} from './schedule-window.util';

describe('schedule-window.util (frontend)', () => {
  it('keeps daytime blocks as before and detects overnight ones', () => {
    expect(isOvernight({ start_time: '09:00', end_time: '18:00' })).toBeFalse();
    expect(isOvernight({ start_time: '20:00', end_time: '03:00' })).toBeTrue();
    expect(windowMinutes({ start_time: '09:00', end_time: '18:00' })).toBe(540);
    expect(windowMinutes({ start_time: '20:00', end_time: '03:00' })).toBe(420);
    expect(windowMinutes({ start_time: '00:00', end_time: '00:00' })).toBe(1440);
  });

  it('sets end_date to D+1 only when the booking crosses midnight', () => {
    expect(bookingEndDateFor('2026-03-31', '23:00', '01:00')).toBe('2026-04-01');
    expect(bookingEndDateFor('2026-03-31', '10:00', '11:00')).toBeNull();
  });

  it('validates overnight blocks and rejects overlap with the previous day spill', () => {
    expect(
      validateWeeklyBlocks([{ day: 5, start_time: '20:00', end_time: '03:00' }]),
    ).toBeNull();
    expect(
      validateWeeklyBlocks([
        { day: 5, start_time: '20:00', end_time: '03:00' },
        { day: 6, start_time: '02:00', end_time: '05:00' },
      ]),
    ).toEqual({ day: 6, reason: 'overlap' });
    expect(
      validateWeeklyBlocks([{ day: 1, start_time: '9:00', end_time: '18:00' }]),
    ).toEqual({ day: 1, reason: 'format' });
  });

  it('clips an overnight booking on both days (A14)', () => {
    const booking = { date: '2026-03-06', start_time: '23:00', end_time: '01:00' };
    expect(clipBookingToDay(booking, '2026-03-06')).toEqual({ startMin: 1380, endMin: 1440 });
    expect(clipBookingToDay(booking, '2026-03-07')).toEqual({ startMin: 0, endMin: 60 });
    expect(clipBookingToDay(booking, '2026-03-08')).toBeNull();
  });

  it('QUI-1123 r3: every service enters every 30 min, 30 and 60 min included', () => {
    const day = { startMin: 480, endMin: 600 };
    expect(entrySpans(day, 30).map((s) => s.startMin)).toEqual([480, 510, 540, 570]);
    expect(entrySpans(day, 60).map((s) => s.startMin)).toEqual([480, 510, 540]);
    expect(entrySpans(day, 45).map((s) => s.startMin)).toEqual([480, 510, 540]);
    expect(freeEntryRunsPastWindow(60)).toBeFalse();
    expect(freeEntryRunsPastWindow(61)).toBeTrue();
    // With a professional the whole span fits their hours: 10 h in 07:00–18:00.
    expect(entrySpans({ startMin: 420, endMin: 1080 }, 600).map((s) => s.startMin)).toEqual([420, 450, 480]);
  });

  it('QUI-1123 r2: a 10 h tour without professional enters every 30 min and ends past midnight', () => {
    const slots = freeEntryClockSlots(600);
    expect(slots).toHaveSize(20);
    expect(slots[0]).toEqual({ time: '08:00', endTime: '18:00' });
    expect(slots[19]).toEqual({ time: '17:30', endTime: '03:30' });
  });

  it('QUI-1123 r3: a free booking of 60 min enters every 30 min and still ends by 18:00', () => {
    const slots = freeEntryClockSlots(60);
    expect(slots).toHaveSize(19);
    expect(slots[1]).toEqual({ time: '08:30', endTime: '09:30' });
    expect(slots[18]).toEqual({ time: '17:00', endTime: '18:00' });
  });
});
