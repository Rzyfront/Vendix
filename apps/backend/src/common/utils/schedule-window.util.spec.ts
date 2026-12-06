import {
  ClockWindow,
  addDaysToDateString,
  bookingEndDateFor,
  bookingInterval,
  bookingMinuteSpan,
  coverageForDate,
  intersectSpans,
  coversSpan,
  isOpenAt,
  spansOverlap,
  validateWeeklyBlocks,
  continuousSpan,
  windowSpan,
  windowsForDate,
  bookingsOverlappingRangeWhere,
  daysReachedBy,
  isMultiDaySpan,
  startsWithin,
  entrySpans,
  freeEntryRunsPastWindow,
  entryOccupancySpan,
  occupancyPadMinutes,
  paddedSpan,
  isLongServiceSpan,
  durationEnd,
  longServiceEnd,
} from './schedule-window.util';

const week = (entries: Record<number, ClockWindow[]>) =>
  new Map<number, ClockWindow[]>(
    Object.entries(entries).map(([k, v]) => [Number(k), v]),
  );

describe('schedule-window.util', () => {
  describe('windowSpan', () => {
    it('keeps a same-day block as is (previous behavior)', () => {
      expect(windowSpan({ start_time: '09:00', end_time: '18:00' })).toEqual({
        startMin: 540,
        endMin: 1080,
      });
    });

    it('treats end <= start as ending the next day', () => {
      expect(windowSpan({ start_time: '20:00', end_time: '03:00' })).toEqual({
        startMin: 1200,
        endMin: 1620,
      });
    });

    it('treats 00:00-00:00 as 24 hours', () => {
      expect(windowSpan({ start_time: '00:00', end_time: '00:00' })).toEqual({
        startMin: 0,
        endMin: 1440,
      });
    });

    it('treats a close at 00:00 as the end of that same day', () => {
      expect(windowSpan({ start_time: '09:00', end_time: '00:00' })).toEqual({
        startMin: 540,
        endMin: 1440,
      });
    });
  });

  describe('windowsForDate / isOpenAt (A5: a block belongs to the day it starts)', () => {
    const hours = week({ 5: [{ start_time: '20:00', end_time: '03:00' }] });

    it('keeps the own block of the starting day', () => {
      expect(windowsForDate(hours, 5)).toEqual([{ startMin: 1200, endMin: 1620 }]);
    });

    it('adds the previous day overnight spill clipped to the day start', () => {
      expect(windowsForDate(hours, 6)).toEqual([{ startMin: 0, endMin: 180 }]);
    });

    it('wraps Saturday to Sunday', () => {
      const sat = week({ 6: [{ start_time: '22:00', end_time: '02:00' }] });
      expect(windowsForDate(sat, 0)).toEqual([{ startMin: 0, endMin: 120 }]);
    });

    it('is open at 01:00 Saturday thanks to Friday', () => {
      expect(isOpenAt(hours, 6, 60)).toBe(true);
      expect(isOpenAt(hours, 6, 180)).toBe(false);
      expect(isOpenAt(hours, 5, 1300)).toBe(true);
      expect(isOpenAt(hours, 5, 60)).toBe(false);
    });

    it('daytime blocks keep their previous result', () => {
      const day = week({ 1: [{ start_time: '09:00', end_time: '18:00' }] });
      expect(windowsForDate(day, 1)).toEqual([{ startMin: 540, endMin: 1080 }]);
      expect(windowsForDate(day, 2)).toEqual([]);
      expect(isOpenAt(day, 1, 540)).toBe(true);
      expect(isOpenAt(day, 1, 1080)).toBe(false);
    });
  });

  describe('coversSpan', () => {
    const hours = week({ 5: [{ start_time: '20:00', end_time: '03:00' }] });

    it('covers an interval that crosses midnight inside one overnight block', () => {
      expect(coversSpan(hours, 5, 1380, 1500)).toBe(true); // 23:00-01:00
    });

    it('rejects an interval that exceeds the block', () => {
      expect(coversSpan(hours, 5, 1380, 1700)).toBe(false);
    });

    it('covers an interval that starts after midnight on the spill day', () => {
      expect(coversSpan(hours, 6, 30, 150)).toBe(true);
    });

    it('unions contiguous blocks (split shift with no gap)', () => {
      const split = week({
        1: [
          { start_time: '09:00', end_time: '12:00' },
          { start_time: '12:00', end_time: '18:00' },
        ],
      });
      expect(coversSpan(split, 1, 600, 1000)).toBe(true);
    });

    it('does not cross a gap between blocks (previous behavior)', () => {
      const split = week({
        1: [
          { start_time: '09:00', end_time: '12:00' },
          { start_time: '14:00', end_time: '18:00' },
        ],
      });
      expect(coversSpan(split, 1, 660, 900)).toBe(false);
    });

    it('chains into the next day own block when contiguous', () => {
      const chain = week({
        5: [{ start_time: '20:00', end_time: '03:00' }],
        6: [{ start_time: '03:00', end_time: '10:00' }],
      });
      expect(coversSpan(chain, 5, 1380, 1800)).toBe(true);
    });

    it('rejects when nothing is configured', () => {
      expect(coversSpan(new Map(), 1, 600, 660)).toBe(false);
    });
  });

  describe('bookingEndDateFor / bookingInterval', () => {
    it('returns null for a same-day booking', () => {
      expect(bookingEndDateFor('2026-11-13', '10:00', '11:00')).toBeNull();
    });

    it('returns D+1 when the booking crosses midnight', () => {
      expect(bookingEndDateFor('2026-11-13', '23:00', '01:00')).toBe('2026-11-14');
    });

    it('rolls over the month end', () => {
      expect(addDaysToDateString('2026-11-30', 1)).toBe('2026-12-01');
    });

    it('builds UTC instants in the store timezone (same-day)', () => {
      const { startAt, endAt } = bookingInterval(
        { date: new Date('2026-11-13T00:00:00.000Z'), start_time: '10:00', end_time: '11:00' },
        'America/Bogota',
      );
      expect(startAt.toISOString()).toBe('2026-11-13T15:00:00.000Z');
      expect(endAt.toISOString()).toBe('2026-11-13T16:00:00.000Z');
    });

    it('uses end_date when present', () => {
      const { endAt } = bookingInterval(
        {
          date: new Date('2026-11-13T00:00:00.000Z'),
          end_date: new Date('2026-11-14T00:00:00.000Z'),
          start_time: '22:00',
          end_time: '03:00',
        },
        'America/Bogota',
      );
      expect(endAt.toISOString()).toBe('2026-11-14T08:00:00.000Z');
    });

    it('infers D+1 when end_date is null and end <= start', () => {
      const { endAt } = bookingInterval(
        { date: '2026-11-13', end_date: null, start_time: '23:00', end_time: '01:00' },
        'America/Bogota',
      );
      expect(endAt.toISOString()).toBe('2026-11-14T06:00:00.000Z');
    });
  });

  describe('validateWeeklyBlocks', () => {
    it('accepts a daytime block', () => {
      expect(
        validateWeeklyBlocks([{ day: 1, start_time: '09:00', end_time: '18:00' }]),
      ).toBeNull();
    });

    it('accepts a block ending the next day', () => {
      expect(
        validateWeeklyBlocks([{ day: 5, start_time: '18:00', end_time: '03:00' }]),
      ).toBeNull();
    });

    it('rejects overlapping blocks of the same day', () => {
      expect(
        validateWeeklyBlocks([
          { day: 1, start_time: '09:00', end_time: '13:00' },
          { day: 1, start_time: '12:00', end_time: '18:00' },
        ]),
      ).toEqual({ day: 1, reason: 'overlap' });
    });

    it('rejects a block that overlaps the previous day spill', () => {
      expect(
        validateWeeklyBlocks([
          { day: 5, start_time: '20:00', end_time: '03:00' },
          { day: 6, start_time: '02:00', end_time: '10:00' },
        ]),
      ).toEqual({ day: 6, reason: 'overlap' });
    });

    it('accepts the next day starting exactly when the spill ends', () => {
      expect(
        validateWeeklyBlocks([
          { day: 5, start_time: '20:00', end_time: '03:00' },
          { day: 6, start_time: '03:00', end_time: '10:00' },
        ]),
      ).toBeNull();
    });

    it('rejects an invalid format', () => {
      expect(
        validateWeeklyBlocks([{ day: 1, start_time: '9:00', end_time: '18:00' }]),
      ).toEqual({ day: 1, reason: 'format' });
    });

    it('keeps accepting a zero-length block unless asked (stations, rate windows)', () => {
      expect(
        validateWeeklyBlocks([{ day: 1, start_time: '09:00', end_time: '09:00' }]),
      ).toBeNull();
    });

    it('rejects a zero-length block for store and provider hours', () => {
      expect(
        validateWeeklyBlocks([{ day: 2, start_time: '09:00', end_time: '09:00' }], { rejectZeroLength: true }),
      ).toEqual({ day: 2, reason: 'zero' });
    });

    it('accepts the explicit 24 h block on consecutive days', () => {
      expect(
        validateWeeklyBlocks(
          [
            { day: 1, start_time: '00:00', end_time: '00:00' },
            { day: 2, start_time: '00:00', end_time: '00:00' },
          ],
          { rejectZeroLength: true },
        ),
      ).toBeNull();
    });

    it('rejects a block that overlaps a 17:00-04:00 night shift spill', () => {
      expect(
        validateWeeklyBlocks(
          [
            { day: 1, start_time: '17:00', end_time: '04:00' },
            { day: 2, start_time: '03:00', end_time: '12:00' },
          ],
          { rejectZeroLength: true },
        ),
      ).toEqual({ day: 2, reason: 'overlap' });
    });
  });

  describe('continuousSpan', () => {
    it('keeps a daytime block as is', () => {
      expect(continuousSpan({ start_time: '09:00', end_time: '18:00' }, [{ start_time: '00:00', end_time: '00:00' }])).toEqual({
        startMin: 540,
        endMin: 1080,
      });
    });

    it('joins two consecutive 24 h days', () => {
      expect(continuousSpan({ start_time: '00:00', end_time: '00:00' }, [{ start_time: '00:00', end_time: '00:00' }])).toEqual({
        startMin: 0,
        endMin: 2880,
      });
    });

    it('joins a night shift with the next day block that starts at its close', () => {
      expect(continuousSpan({ start_time: '17:00', end_time: '04:00' }, [{ start_time: '04:00', end_time: '12:00' }])).toEqual({
        startMin: 1020,
        endMin: 2160,
      });
    });

    it('does not join when the next day starts later', () => {
      expect(continuousSpan({ start_time: '00:00', end_time: '00:00' }, [{ start_time: '08:00', end_time: '18:00' }])).toEqual({
        startMin: 0,
        endMin: 1440,
      });
    });

    it('caps the window at two days', () => {
      expect(continuousSpan({ start_time: '17:00', end_time: '17:00' }, [{ start_time: '17:00', end_time: '17:00' }]).endMin).toBe(2880);
    });
  });

  describe('spansOverlap', () => {
    it('is half open', () => {
      expect(spansOverlap({ startMin: 0, endMin: 60 }, { startMin: 60, endMin: 120 })).toBe(false);
      expect(spansOverlap({ startMin: 0, endMin: 61 }, { startMin: 60, endMin: 120 })).toBe(true);
    });
  });

  describe('coverageForDate', () => {
    it('merges own blocks, the previous day spill and the next day own blocks', () => {
      const chain = week({
        5: [{ start_time: '20:00', end_time: '03:00' }],
        6: [{ start_time: '03:00', end_time: '10:00' }],
      });
      expect(coverageForDate(chain, 5)).toEqual([{ startMin: 1200, endMin: 1440 + 600 }]);
      expect(coverageForDate(chain, 6)).toEqual([{ startMin: 0, endMin: 600 }]);
    });

    it('keeps a daytime day as its own single span (previous behavior)', () => {
      const day = week({ 1: [{ start_time: '09:00', end_time: '18:00' }] });
      expect(coverageForDate(day, 1)).toEqual([{ startMin: 540, endMin: 1080 }]);
      expect(coverageForDate(day, 2)).toEqual([]);
    });
  });

  describe('intersectSpans', () => {
    it('intersects one span with a list', () => {
      expect(
        intersectSpans({ startMin: 600, endMin: 1000 }, [
          { startMin: 0, endMin: 700 },
          { startMin: 900, endMin: 1500 },
          { startMin: 1100, endMin: 1200 },
        ]),
      ).toEqual([
        { startMin: 600, endMin: 700 },
        { startMin: 900, endMin: 1000 },
      ]);
    });
  });

  describe('bookingMinuteSpan', () => {
    it('places a same-day booking on its date', () => {
      expect(
        bookingMinuteSpan({ date: '2026-11-13', start_time: '10:00', end_time: '11:00' }, '2026-11-13'),
      ).toEqual({ startMin: 600, endMin: 660 });
    });

    it('shifts by the distance to the reference date and honors end_date', () => {
      expect(
        bookingMinuteSpan(
          { date: new Date('2026-11-13T00:00:00.000Z'), end_date: new Date('2026-11-14T00:00:00.000Z'), start_time: '22:00', end_time: '03:00' },
          '2026-11-14',
        ),
      ).toEqual({ startMin: -120, endMin: 180 });
    });

    it('infers the next day when end_date is null and end <= start', () => {
      expect(
        bookingMinuteSpan({ date: '2026-11-13', end_date: null, start_time: '23:00', end_time: '01:00' }, '2026-11-13'),
      ).toEqual({ startMin: 1380, endMin: 1500 });
    });
  });
  // QUI-1060 — servicios de varios días.
  describe('multi-día (QUI-1060)', () => {
    it('isMultiDaySpan: desde 24 h exactas', () => {
      expect(isMultiDaySpan(1439)).toBe(false);
      expect(isMultiDaySpan(1440)).toBe(true);
      expect(isMultiDaySpan(2880)).toBe(true);
    });

    it('startsWithin: la salida cae dentro de la cobertura del día', () => {
      const w = week({ 1: [{ start_time: '08:00', end_time: '18:00' }] });
      expect(startsWithin(w, 1, 9 * 60)).toBe(true);
      expect(startsWithin(w, 1, 7 * 60)).toBe(false);
      expect(startsWithin(w, 1, 18 * 60)).toBe(false);
      expect(startsWithin(w, 2, 9 * 60)).toBe(false);
    });

    it('bookingsOverlappingRangeWhere: las que empiezan en el rango y las de varios días en curso', () => {
      expect(bookingsOverlappingRangeWhere('2026-11-17', '2026-11-20')).toEqual({
        OR: [
          { date: { gte: new Date('2026-11-17T00:00:00.000Z'), lte: new Date('2026-11-20T00:00:00.000Z') } },
          { date: { lt: new Date('2026-11-17T00:00:00.000Z') }, end_date: { gte: new Date('2026-11-17T00:00:00.000Z') } },
        ],
      });
    });

    it('daysReachedBy: días que puede alcanzar un tramo que sale tarde', () => {
      expect(daysReachedBy(60)).toBe(2);
      expect(daysReachedBy(1440)).toBe(2);
      expect(daysReachedBy(2880)).toBe(3);
    });
  });

  describe('QUI-1155 — entry hours of long services', () => {
    const window = { startMin: 7 * 60, endMin: 19 * 60 };

    const starts = (spans: Array<{ startMin: number }>) => spans.map((s) => s.startMin);
    /** Grid offered before QUI-1123 r3 (develop), copied verbatim as the non-regression oracle. */
    const developGrid = (w: { startMin: number; endMin: number }, duration: number, buffer: number) => {
      const out: number[] = [];
      if (duration <= 0) return out;
      if (isLongServiceSpan(duration)) {
        for (let start = w.startMin; start < w.endMin; start += 30) out.push(start);
        return out;
      }
      for (let start = w.startMin; start + duration <= w.endMin; start += duration + buffer) out.push(start);
      return out;
    };

    it('a 12 h service gets an entry every 30 minutes; each runs 12 h, past the closing time', () => {
      const spans = entrySpans(window, 720);
      expect(spans[0]).toEqual({ startMin: 420, endMin: 1140, stepOnly: false });
      expect(spans[1]).toEqual({ startMin: 450, endMin: 1170, stepOnly: false });
      expect(spans).toHaveLength(24); // 07:00 .. 18:30
      // 15:00 runs until 03:00 of the next day.
      expect(spans.find((s) => s.startMin === 15 * 60)).toEqual({ startMin: 900, endMin: 1620, stepOnly: false });
      expect(spans[spans.length - 1].startMin).toBe(18 * 60 + 30);
    });

    // QUI-1123 r4 (additive): the 30 min entries are ADDED to the grid each service
    // already offered (duration + buffer); no entry of develop disappears.
    it('services of 30 and 60 min (and 15, 20, 45+15, 60+15) keep at least every entry of develop', () => {
      const day = { startMin: 8 * 60, endMin: 18 * 60 };
      for (const [duration, buffer] of [[30, 0], [60, 0], [15, 0], [20, 0], [45, 15], [60, 15], [90, 0], [120, 15]]) {
        const offered = starts(entrySpans(day, duration, { buffer }));
        for (const start of developGrid(day, duration, buffer)) {
          expect({ duration, buffer, start, offered: offered.includes(start) }).toEqual({ duration, buffer, start, offered: true });
        }
        // Daily capacity: never fewer entries than develop.
        expect(offered.length).toBeGreaterThanOrEqual(developGrid(day, duration, buffer).length);
        // Sorted and without repeated starts.
        expect(offered).toEqual([...new Set(offered)].sort((a, b) => a - b));
      }
    });

    it('15 min keeps an entry every 15 min; 20 min keeps 8:20 and 8:40 and adds 8:30', () => {
      const day = { startMin: 8 * 60, endMin: 9 * 60 };
      expect(starts(entrySpans(day, 15))).toEqual([480, 495, 510, 525]);
      expect(entrySpans(day, 20)).toEqual([
        { startMin: 480, endMin: 500, stepOnly: false },
        { startMin: 500, endMin: 520, stepOnly: false },
        { startMin: 510, endMin: 530, stepOnly: true },
        { startMin: 520, endMin: 540, stepOnly: false },
      ]);
    });

    it('60 min + 15 buffer keeps 9:15 and 10:30 and adds the half hours', () => {
      const day = { startMin: 8 * 60, endMin: 12 * 60 };
      const spans = entrySpans(day, 60, { buffer: 15 });
      expect(starts(spans)).toEqual([480, 510, 540, 555, 570, 600, 630, 660]);
      expect(spans.filter((s) => !s.stepOnly).map((s) => s.startMin)).toEqual([480, 555, 630]); // 8:00, 9:15, 10:30
    });

    it('30 and 60 min: the 30 min step adds 8:30 to 60 min; 30 min stays the same', () => {
      const day = { startMin: 8 * 60, endMin: 10 * 60 };
      expect(starts(entrySpans(day, 30))).toEqual([480, 510, 540, 570]);
      expect(entrySpans(day, 60)).toEqual([
        { startMin: 480, endMin: 540, stepOnly: false },
        { startMin: 510, endMin: 570, stepOnly: true },
        { startMin: 540, endMin: 600, stepOnly: false },
      ]);
      expect(starts(entrySpans(day, 45, { buffer: 15 }))).toEqual([480, 510, 540]);
      expect(entrySpans(day, 0)).toEqual([]);
      const longer = { startMin: 8 * 60, endMin: 11 * 60 };
      expect(starts(entrySpans(longer, 90))).toEqual([480, 510, 540, 570]);
    });

    it('fitTail: a station 08:00-14:00 with 120 min + 15 buffer never offers 12:00 (QUI-1123 r4 P1-2)', () => {
      const station = { startMin: 8 * 60, endMin: 14 * 60 };
      const offered = starts(entrySpans(station, 120, { buffer: 15, fitTail: 15 }));
      expect(offered).not.toContain(12 * 60);
      // Develop offered 8:00 and 10:15 (step 135): both still there; the last entry ends at 13:45 + 15.
      expect(offered).toEqual(expect.arrayContaining([480, 615]));
      expect(Math.max(...offered)).toBe(11 * 60 + 30);
      // A long service is still checked by its entry only.
      expect(starts(entrySpans(station, 720, { buffer: 15, fitTail: 15 }))).toContain(13 * 60 + 30);
    });

    it('free entry: an hour or less still fits the window; longer runs past the closing (QUI-1123 r2/r3)', () => {
      const day = { startMin: 8 * 60, endMin: 10 * 60 };
      expect(starts(entrySpans(day, 60, { freeEntry: true }))).toEqual([480, 510, 540]);
      expect(starts(entrySpans(day, 90, { freeEntry: true }))).toEqual([480, 510, 540, 570]);
      expect(freeEntryRunsPastWindow(60)).toBe(false);
      expect(freeEntryRunsPastWindow(61)).toBe(true);
    });

    it('free entry: a 10 h service without provider enters every 30 min and runs past the closing (QUI-1123 r2)', () => {
      const store = { startMin: 7 * 60, endMin: 18 * 60 };
      // Fitting the window (a provider working 07:00-18:00) it only enters 07:00 .. 08:00.
      expect(starts(entrySpans(store, 600))).toEqual([420, 450, 480]);
      const free = entrySpans(store, 600, { freeEntry: true });
      expect(free).toHaveLength(22); // 07:00 .. 17:30
      expect(free[0]).toEqual({ startMin: 420, endMin: 1020, stepOnly: false });
      expect(free[free.length - 1]).toEqual({ startMin: 17 * 60 + 30, endMin: 17 * 60 + 30 + 600, stepOnly: true });
    });

    it('only the entries added by the 30 min step are padded with the buffer (QUI-1123 r4)', () => {
      expect(occupancyPadMinutes(0)).toBe(0);
      expect(occupancyPadMinutes(15)).toBe(15);
      expect(occupancyPadMinutes(-5)).toBe(0);
      expect(paddedSpan({ startMin: 600, endMin: 720 }, 15)).toEqual({ startMin: 585, endMin: 735 });
      expect(paddedSpan({ startMin: 600, endMin: 720 }, 0)).toEqual({ startMin: 600, endMin: 720 });
      expect(entryOccupancySpan({ startMin: 555, endMin: 615, stepOnly: false }, 15)).toEqual({ startMin: 555, endMin: 615 });
      expect(entryOccupancySpan({ startMin: 540, endMin: 600, stepOnly: true }, 15)).toEqual({ startMin: 525, endMin: 615 });
    });

    it('the long threshold is 12 h', () => {
      expect(isLongServiceSpan(719)).toBe(false);
      expect(isLongServiceSpan(720)).toBe(true);
      expect(isLongServiceSpan(2880)).toBe(true);
    });

    it('durationEnd: the end day comes from the duration, not from the clock (PR #1667 r3 P1-A)', () => {
      expect(durationEnd('2027-01-09', '09:00', 2880)).toEqual({ end_time: '09:00', end_date: '2027-01-11' });
      expect(durationEnd('2027-01-09', '15:00', 720)).toEqual({ end_time: '03:00', end_date: '2027-01-10' });
      expect(durationEnd('2027-01-09', '12:00', 720)).toEqual({ end_time: '00:00', end_date: '2027-01-10' });
      expect(durationEnd('2027-01-09', '08:00', 720)).toEqual({ end_time: '20:00', end_date: null });
    });
  });

  describe('QUI-1123 — end of a service of N days', () => {
    it('N days = N x 24 h from the entry', () => {
      // Saturday 09:00 + 2 days = Monday 09:00.
      expect(longServiceEnd('2026-12-12', '09:00', 2880)).toEqual({ endDate: '2026-12-14', endTime: '09:00' });
      expect(longServiceEnd('2026-12-12T00:00:00.000Z', '15:30', 1440)).toEqual({ endDate: '2026-12-13', endTime: '15:30' });
      expect(longServiceEnd('2026-12-12', '22:00', 3 * 1440 + 180)).toEqual({ endDate: '2026-12-16', endTime: '01:00' });
    });

    it('shorter services keep the legacy end rule (null)', () => {
      expect(longServiceEnd('2026-12-12', '15:00', 720)).toBeNull();
      expect(longServiceEnd('2026-12-12', '09:00', 60)).toBeNull();
    });
  });
});
