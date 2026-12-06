import {
  bookingEndDateFor,
  clipBookingToDay,
  endsOnLaterDayLabel,
  entryEndDate,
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

  it('QUI-1123 r3/r4: every service also enters every 30 min, 30 and 60 min included', () => {
    const day = { startMin: 480, endMin: 600 };
    expect(entrySpans(day, 30).map((s) => s.startMin)).toEqual([480, 510, 540, 570]);
    expect(entrySpans(day, 60).map((s) => s.startMin)).toEqual([480, 510, 540]);
    // 45 min keeps 08:45 of its own grid; with a 15 min buffer its grid is 08:00, 09:00.
    expect(entrySpans(day, 45).map((s) => s.startMin)).toEqual([480, 510, 525, 540]);
    expect(entrySpans(day, 45, { buffer: 15 }).map((s) => s.startMin)).toEqual([480, 510, 540]);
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

  // QUI-1123 r4 (additive): the entries offered before (develop) are kept and the 30 min
  // entries are added. Oracles: the previous grids of the booking page and the slot picker.
  describe('QUI-1123 r4 — no regression against the previous grids', () => {
    const clock = (m: number) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
    /** Booking page before r3: step = duration (a 12 h+ service every 30 min by its entry). */
    const developBookingPage = (duration: number) => {
      const long = duration >= 720;
      const out: string[] = [];
      for (let m = 480; long ? m < 1080 : m + duration <= 1080; m += long ? 30 : duration) out.push(clock(m));
      return out;
    };
    /** Slot picker before r3: step = duration, whole span inside 08:00-18:00. */
    const developSlotPicker = (duration: number) => {
      const out: string[] = [];
      for (let m = 480; m + duration <= 1080; m += duration) out.push(clock(m));
      return out;
    };

    for (const duration of [15, 20, 30, 45, 60, 90, 300, 720]) {
      it(`${duration} min: the free booking grid contains every previous entry`, () => {
        const offered = freeEntryClockSlots(duration).map((s) => s.time);
        expect(offered).toEqual(jasmine.arrayContaining(developBookingPage(duration)));
        expect(offered).toEqual(jasmine.arrayContaining(developSlotPicker(duration)));
        expect(offered.length).toBeGreaterThanOrEqual(developBookingPage(duration).length);
      });
    }

    it('15 min keeps an entry every 15 min; 20 min keeps 08:20 and 08:40 and adds 08:30', () => {
      const firstHour = (duration: number) =>
        freeEntryClockSlots(duration)
          .map((s) => s.time)
          .filter((t) => t < '09:00');
      expect(firstHour(15)).toEqual(['08:00', '08:15', '08:30', '08:45']);
      expect(firstHour(20)).toEqual(['08:00', '08:20', '08:30', '08:40']);
    });

    it('60 min + 15 buffer keeps 09:15 and 10:30 (grid 75 min) and adds the half hours', () => {
      const spans = entrySpans({ startMin: 480, endMin: 720 }, 60, { buffer: 15 });
      expect(spans.map((s) => s.startMin)).toEqual([480, 510, 540, 555, 570, 600, 630, 660]);
      expect(spans.filter((s) => !s.stepOnly).map((s) => s.startMin)).toEqual([480, 555, 630]);
    });
  });

  describe('QUI-1155 pulido — end day of an entry', () => {
    // Saturday 2030-01-19 (local noon so the day never shifts with the timezone).
    const today = new Date(2030, 0, 19, 12, 0);

    it('a 12 h entry at 15:00 ends the next day; a 60 min one the same day', () => {
      expect(entryEndDate('2030-01-19', '15:00', 720)).toBe('2030-01-20');
      expect(entryEndDate('2030-01-19', '07:00', 720)).toBe('2030-01-19');
      expect(entryEndDate('2030-01-19', '09:00', 2880)).toBe('2030-01-21');
      expect(entryEndDate('2030-01-19T00:00:00.000Z', '12:00', 720)).toBe('2030-01-20');
    });

    it('says «termina mañana 3:00 a. m.» when the end day is tomorrow', () => {
      expect(endsOnLaterDayLabel('2030-01-19', '2030-01-20', '03:00', today)).toBe('termina mañana 3:00 a. m.');
    });

    it('names the weekday of a later end («termina el lun 9:00 a. m.»), and its day a week or more later', () => {
      expect(endsOnLaterDayLabel('2030-01-19', '2030-01-21', '09:00', today)).toBe('termina el lun 9:00 a. m.');
      expect(endsOnLaterDayLabel('2030-01-20', '2030-01-21', '15:30', today)).toBe('termina el lun 3:30 p. m.');
      expect(endsOnLaterDayLabel('2030-01-19', '2030-01-28', '09:00', today)).toBe('termina el lun 28 9:00 a. m.');
    });

    it('no label when the entry ends the same day (short services keep their text)', () => {
      expect(endsOnLaterDayLabel('2030-01-19', '2030-01-19', '18:00', today)).toBeNull();
      expect(endsOnLaterDayLabel('2030-01-19', null, '18:00', today)).toBeNull();
    });
  });
});
