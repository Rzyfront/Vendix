import {
  bookingEndDateFor,
  clipBookingToDay,
  entrySpans,
  entryStepMinutes,
  freeEntryClockSlots,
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

  it('QUI-1123 r2: 30 and 60 min keep their own grid; longer services enter every 30 min', () => {
    expect(entryStepMinutes(30)).toBe(30);
    expect(entryStepMinutes(60)).toBe(60);
    expect(entryStepMinutes(45, 15)).toBe(60);
    expect(entryStepMinutes(60, 15)).toBe(30);
    expect(entryStepMinutes(90)).toBe(30);
    expect(entryStepMinutes(600)).toBe(30);
    // With a professional the whole span fits his hours: 10 h in 07:00–18:00.
    expect(entrySpans({ startMin: 420, endMin: 1080 }, 600).map((s) => s.startMin)).toEqual([420, 450, 480]);
  });

  it('QUI-1123 r2: a 10 h tour without professional enters every 30 min and ends past midnight', () => {
    const slots = freeEntryClockSlots(600);
    expect(slots).toHaveSize(20);
    expect(slots[0]).toEqual({ time: '08:00', endTime: '18:00' });
    expect(slots[19]).toEqual({ time: '17:30', endTime: '03:30' });
  });

  it('QUI-1123 r2: a free booking of 60 min keeps its hourly grid 08:00–18:00', () => {
    const slots = freeEntryClockSlots(60);
    expect(slots).toHaveSize(10);
    expect(slots[9]).toEqual({ time: '17:00', endTime: '18:00' });
  });
});
