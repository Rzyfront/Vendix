/**
 * Schedule windows that may cross midnight (S21) — shared pure kernel.
 *
 * Contract:
 *  - A block is `{ start_time, end_time }` in `HH:MM`.
 *  - `end <= start` means the block ends the NEXT day. `00:00-00:00` is 24 h.
 *    A close at `00:00` after a daytime start (e.g. 09:00-00:00) ends at the end
 *    of that same day.
 *  - A block belongs to the day it starts (A5): "open at 01:00 Saturday" is true
 *    when Friday has a block that runs past midnight.
 *  - Spans are expressed in minutes relative to 00:00 of the date under test, so
 *    `endMin` can exceed 1440 (overnight) and a spill from the previous day has
 *    `startMin` clipped to 0.
 *
 * Wall-clock to instant conversion is NOT done here: use `bookingInterval`,
 * which delegates to `zonedWallClockToUtc` (store-timezone.util).
 */
import { daysBetweenDateStrings, zonedWallClockToUtc } from './store-timezone.util';

export interface ClockWindow {
  start_time: string;
  end_time: string;
}

export interface Span {
  startMin: number;
  endMin: number;
}

const DAY_MIN = 1440;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isClockTime(value: unknown): value is string {
  return typeof value === 'string' && HHMM.test(value);
}

export function toMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

/** True when the block ends on the day after it starts. */
export function isOvernight(w: ClockWindow): boolean {
  return toMinutes(w.end_time) <= toMinutes(w.start_time) && !(w.end_time === '00:00' && w.start_time !== '00:00');
}

/** Span of a block in minutes from its own start day, `endMin` up to 2880. */
export function windowSpan(w: ClockWindow): Span {
  const startMin = toMinutes(w.start_time);
  let endMin = toMinutes(w.end_time);
  if (endMin <= startMin) endMin += DAY_MIN;
  return { startMin, endMin };
}

export function spansOverlap(a: Span, b: Span): boolean {
  return a.startMin < b.endMin && a.endMin > b.startMin;
}

const prevDay = (weekday: number) => (weekday + 6) % 7;
const nextDay = (weekday: number) => (weekday + 1) % 7;

/**
 * Own blocks of `weekday` plus the overnight spill of the previous weekday,
 * in minutes relative to 00:00 of `weekday`. The spill keeps only the part
 * after midnight (`startMin` clipped to 0).
 */
export function windowsForDate(byWeekday: Map<number, ClockWindow[]>, weekday: number): Span[] {
  const spans: Span[] = (byWeekday.get(weekday) ?? []).map(windowSpan);
  for (const w of byWeekday.get(prevDay(weekday)) ?? []) {
    const s = windowSpan(w);
    if (s.endMin > DAY_MIN) spans.push({ startMin: 0, endMin: s.endMin - DAY_MIN });
  }
  return spans.sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
}

export function isOpenAt(byWeekday: Map<number, ClockWindow[]>, weekday: number, minuteOfDay: number): boolean {
  return windowsForDate(byWeekday, weekday).some((s) => minuteOfDay >= s.startMin && minuteOfDay < s.endMin);
}

function mergeSpans(spans: Span[]): Span[] {
  const merged: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.startMin - b.startMin)) {
    const last = merged[merged.length - 1];
    if (last && s.startMin <= last.endMin) last.endMin = Math.max(last.endMin, s.endMin);
    else merged.push({ ...s });
  }
  return merged;
}

/**
 * Merged union of every span that covers `weekday` (minutes from its 00:00):
 * own blocks, the previous day's overnight spill (clipped to 0) and the next
 * day's own blocks shifted by +1440.
 */
export function coverageForDate(byWeekday: Map<number, ClockWindow[]>, weekday: number): Span[] {
  const spans = windowsForDate(byWeekday, weekday);
  for (const w of byWeekday.get(nextDay(weekday)) ?? []) {
    const s = windowSpan(w);
    spans.push({ startMin: s.startMin + DAY_MIN, endMin: s.endMin + DAY_MIN });
  }
  return mergeSpans(spans);
}

/**
 * Union coverage: true when [startMin, endMin) (relative to 00:00 of `weekday`,
 * `endMin` may exceed 1440) lies inside `coverageForDate`.
 */
export function coversSpan(byWeekday: Map<number, ClockWindow[]>, weekday: number, startMin: number, endMin: number): boolean {
  return coverageForDate(byWeekday, weekday).some((s) => startMin >= s.startMin && endMin <= s.endMin);
}

/**
 * QUI-1060 — a service of a full day or more (`>= 1440` min) never fits one
 * working day, so availability offers it as ONE departure at the opening of the
 * day (it runs through the following days). Every validator uses this same
 * threshold so what availability offers is exactly what booking accepts.
 */
export const MULTI_DAY_MIN_MINUTES = DAY_MIN;

export function isMultiDaySpan(minutes: number): boolean {
  return minutes >= MULTI_DAY_MIN_MINUTES;
}

/**
 * QUI-1155 — a service of 12 hours or more is "long": it never fits a working
 * day, so wherever the whole span has to fit a calendar (a provider's schedule,
 * a station), only its START has to fall inside the working window and it runs
 * its whole duration from the entry, past the closing time and into the next
 * days if needed. The whole span still has to be free (bookings, allocations,
 * station exceptions). Every validator uses this same threshold so what
 * availability offers is exactly what booking accepts. Multi-day services
 * (QUI-1060/QUI-1123) are long services too.
 *
 * QUI-1123 r2/r3 (Rafael): every service also enters every 30 min and a
 * service without provider longer than an hour has a free entry (`entrySpans`).
 */
export const LONG_SERVICE_MIN_MINUTES = 720;

export function isLongServiceSpan(minutes: number): boolean {
  return minutes >= LONG_SERVICE_MIN_MINUTES;
}

/**
 * QUI-1155 / QUI-1123 r3 (Rafael) — every service ALSO offers an entry every
 * 30 min, whatever its duration and buffer. QUI-1123 r4: additive — these
 * entries are added to the grid the service already offered (`entrySpans`),
 * they never replace it. Inside a provider's schedule each span must still fit
 * it, and a package on a fixed departure keeps its fixed hour.
 */
export const AGENDA_ENTRY_STEP_MINUTES = 30;

/**
 * QUI-1123 r2 — a free booking (no provider) of MORE than this only needs its
 * entry inside the store window and runs its whole duration from it, past the
 * closing time if needed. A service of an hour or less still fits the window
 * (a salon or spa service ends before the store closes). Depends on the
 * duration only, never on the buffer.
 */
export const FREE_ENTRY_FIT_MAX_MINUTES = 60;

/** True when a free booking (no provider) of `duration` may run past the window end. */
export function freeEntryRunsPastWindow(duration: number): boolean {
  return duration > FREE_ENTRY_FIT_MAX_MINUTES;
}

/**
 * An entry of `entrySpans`. `stepOnly` marks an entry added by the 30 min step
 * that the grid of the service did not offer (QUI-1123 r4): only those keep the
 * buffer free around them (`entryOccupancySpan`).
 */
export interface EntrySpan extends Span {
  stepOnly: boolean;
}

export interface EntrySpanOptions {
  /** Minutes after each booking of the service (`buffer_minutes`); spaces its grid. */
  buffer?: number;
  /**
   * QUI-1123 r2: a free booking (no provider): an entry of the 30 min step of a
   * service longer than an hour only needs its START inside the window.
   */
  freeEntry?: boolean;
  /**
   * QUI-1123 r4 P1-2: extra minutes that must fit in the window after each span
   * (a station: the buffer, the interval `ServiceAllocationCoordinator` requires
   * to fit). Long services (>= 12 h) are still checked by their entry only.
   */
  fitTail?: number;
}

/**
 * Entry spans of a service inside `window` (minutes from the window's start day),
 * sorted and without repeated starts. The UNION of (QUI-1123 r4, additive):
 * - the grid of the service (as before QUI-1123 r3): anchored at the window
 *   start in steps of `duration + buffer`, every span fully inside the window;
 *   a long service (>= 12 h, QUI-1155) every 30 min, only by its START;
 * - an entry every `AGENDA_ENTRY_STEP_MINUTES` from the window start (QUI-1123
 *   r3, Rafael), every span fully inside the window, except long services and,
 *   with `freeEntry`, a service longer than an hour (`freeEntryRunsPastWindow`):
 *   those only need the entry before the window end and may run past it.
 * So a 15 or 20 min service keeps its entries every 15 or 20 min, and a 60 min
 * service with a 15 min buffer keeps 9:15 (window from 8:00) and adds 8:30, 9:00...
 */
export function entrySpans(
  window: Span,
  duration: number,
  options: EntrySpanOptions = {},
): EntrySpan[] {
  if (duration <= 0) return [];
  const buffer = Math.max(0, options.buffer ?? 0);
  const tail = Math.max(0, options.fitTail ?? 0);
  const long = isLongServiceSpan(duration);
  const fits = (start: number) => start + duration + tail <= window.endMin;
  const byStart = new Map<number, EntrySpan>();
  const gridStep = long ? AGENDA_ENTRY_STEP_MINUTES : duration + buffer;
  for (let start = window.startMin; long ? start < window.endMin : fits(start); start += gridStep) {
    byStart.set(start, { startMin: start, endMin: start + duration, stepOnly: false });
  }
  const free = long || (options.freeEntry === true && freeEntryRunsPastWindow(duration));
  for (
    let start = window.startMin;
    free ? start < window.endMin : fits(start);
    start += AGENDA_ENTRY_STEP_MINUTES
  ) {
    if (!byStart.has(start)) {
      byStart.set(start, { startMin: start, endMin: start + duration, stepOnly: true });
    }
  }
  return [...byStart.values()].sort((a, b) => a.startMin - b.startMin);
}

/**
 * QUI-1123 r3 — minutes an entry of the 30 min step must keep from the bookings
 * around it: the buffer. That step does not space the entries by the buffer, so
 * the buffer pads the span instead (the extra time after a booking stays occupied).
 */
export function occupancyPadMinutes(buffer: number): number {
  return Math.max(0, buffer);
}

/** `span` widened by `pad` minutes on both sides (see `occupancyPadMinutes`). */
export function paddedSpan(span: Span, pad: number): Span {
  return pad > 0 ? { startMin: span.startMin - pad, endMin: span.endMin + pad } : span;
}

/**
 * QUI-1123 r4 — span checked against the bookings to decide if `entry` is free:
 * an entry of the grid of the service keeps exactly its previous check (its own
 * span); only an entry added by the 30 min step is padded with the buffer.
 */
export function entryOccupancySpan(entry: EntrySpan, buffer: number): Span {
  const span = { startMin: entry.startMin, endMin: entry.endMin };
  return entry.stepOnly ? paddedSpan(span, occupancyPadMinutes(buffer)) : span;
}

/**
 * QUI-1123 — end of a service of a full day or more: exactly `duration` minutes
 * after the entry (`N` days = `N × 24` h). Returns null for shorter services
 * (their end keeps the legacy rule: D+1 only when `end <= start`).
 */
export function longServiceEnd(
  date: string,
  startTime: string,
  duration: number,
): { endDate: string; endTime: string } | null {
  if (!isMultiDaySpan(duration)) return null;
  // A full day or more always lands on a later day, so `end_date` is set.
  const end = durationEnd(date, startTime, duration);
  return { endDate: end.end_date!, endTime: end.end_time };
}

/** True when `startMin` falls inside a span of `spans` (the departure of a multi-day service). */
export function startsWithinSpans(spans: Span[], startMin: number): boolean {
  return spans.some((s) => startMin >= s.startMin && startMin < s.endMin);
}

/** `startsWithinSpans` over the weekly coverage of `weekday` (overnight spill included). */
export function startsWithin(byWeekday: Map<number, ClockWindow[]>, weekday: number, startMin: number): boolean {
  return startsWithinSpans(coverageForDate(byWeekday, weekday), startMin);
}

/**
 * QUI-1060 — Prisma `where` for the bookings that can overlap a scan that starts
 * on `scanFrom` and ends on `scanTo` (`YYYY-MM-DD`): the ones that START inside
 * it plus the multi-day ones that started before and are still running.
 */
export function bookingsOverlappingRangeWhere(scanFrom: string, scanTo: string) {
  const from = new Date(`${scanFrom}T00:00:00.000Z`);
  return {
    OR: [
      { date: { gte: from, lte: new Date(`${scanTo}T00:00:00.000Z`) } },
      { date: { lt: from }, end_date: { gte: from } },
    ],
  };
}

/** Days after the start day a span of `minutes` can reach (start late on the day included). */
export function daysReachedBy(minutes: number): number {
  return Math.max(1, Math.ceil(minutes / DAY_MIN) + 1);
}

/** Intersection of one span with a list of spans (empty intersections dropped). */
export function intersectSpans(span: Span, list: Span[]): Span[] {
  const out: Span[] = [];
  for (const s of list) {
    const startMin = Math.max(span.startMin, s.startMin);
    const endMin = Math.min(span.endMin, s.endMin);
    if (endMin > startMin) out.push({ startMin, endMin });
  }
  return out;
}

/** `YYYY-MM-DD` + n days (UTC calendar arithmetic, no timezone involved). */
export function addDaysToDateString(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** `end_date` to store for a booking: D+1 when it crosses midnight, null otherwise. */
export function bookingEndDateFor(date: string, startTime: string, endTime: string): string | null {
  return toMinutes(endTime) <= toMinutes(startTime) ? addDaysToDateString(date, 1) : null;
}

/**
 * QUI-1155 / QUI-1123 — end of a service that lasts exactly `duration` minutes
 * from `startTime` on `date`. A clock time alone cannot say on which day a long
 * service ends (2 days from 09:00 ends at 09:00 of D+2, not D+1), so the day is
 * derived from the duration. `end_date` is null when it ends that same day.
 */
export function durationEnd(
  date: string,
  startTime: string,
  duration: number,
): { end_time: string; end_date: string | null } {
  const endMin = toMinutes(startTime) + duration;
  const days = Math.floor(endMin / DAY_MIN);
  const clock = endMin % DAY_MIN;
  return {
    end_time: `${String(Math.floor(clock / 60)).padStart(2, '0')}:${String(clock % 60).padStart(2, '0')}`,
    end_date: days >= 1 ? addDaysToDateString(date.slice(0, 10), days) : null,
  };
}

type DateLike = Date | string;

function dateOnly(value: DateLike): string {
  return typeof value === 'string' ? value.slice(0, 10) : value.toISOString().slice(0, 10);
}

/**
 * Real instants of a booking in the store timezone.
 * End day = `end_date` ?? (end <= start ? date + 1 : date).
 */
export function bookingInterval(
  b: { date: DateLike; end_date?: DateLike | null; start_time: string; end_time: string },
  tz: string,
): { startAt: Date; endAt: Date } {
  const startDay = dateOnly(b.date);
  const endDay = b.end_date ? dateOnly(b.end_date) : bookingEndDateFor(startDay, b.start_time, b.end_time) ?? startDay;
  const at = (day: string, hhmm: string) => {
    const [y, mo, d] = day.split('-').map(Number);
    const [h, mi] = hhmm.split(':').map(Number);
    return zonedWallClockToUtc(y, mo, d, h, mi, 0, 0, tz);
  };
  return { startAt: at(startDay, b.start_time), endAt: at(endDay, b.end_time) };
}

/**
 * Booking as a span in wall-clock minutes relative to 00:00 of `refDate`
 * (`YYYY-MM-DD`), honoring `end_date` (or D+1 when end <= start). Pure calendar
 * arithmetic, so it needs no timezone.
 */
export function bookingMinuteSpan(
  b: { date: DateLike; end_date?: DateLike | null; start_time: string; end_time: string },
  refDate: string,
): Span {
  const startDay = dateOnly(b.date);
  const endDay = b.end_date ? dateOnly(b.end_date) : bookingEndDateFor(startDay, b.start_time, b.end_time) ?? startDay;
  return {
    startMin: daysBetweenDateStrings(refDate, startDay) * DAY_MIN + toMinutes(b.start_time),
    endMin: daysBetweenDateStrings(refDate, endDay) * DAY_MIN + toMinutes(b.end_time),
  };
}

export interface WeeklyBlock {
  day: number;
  start_time: string;
  end_time: string;
}

/** `00:00-00:00`: the explicit "open 24 hours" block. */
export function isFullDay(w: ClockWindow): boolean {
  return w.start_time === '00:00' && w.end_time === '00:00';
}

/**
 * Span of `w` (minutes from 00:00 of its own day) extended through the next
 * day's block that starts exactly where `w` ends, so consecutive 24 h days or
 * `17:00-04:00` followed by `04:00-...` read as one continuous window and a
 * booking may cross midnight. One step only: the result never exceeds 2880.
 * Same-day blocks keep their span (a block ending before 24:00 never chains).
 */
export function continuousSpan(w: ClockWindow, nextDayBlocks: ClockWindow[] = []): Span {
  const own = windowSpan(w);
  if (own.endMin < DAY_MIN) return own;
  const joinAt = own.endMin - DAY_MIN;
  let endMin = own.endMin;
  for (const next of nextDayBlocks) {
    const s = windowSpan(next);
    if (s.startMin === joinAt) endMin = Math.max(endMin, DAY_MIN + s.endMin);
  }
  return { startMin: own.startMin, endMin: Math.min(endMin, 2 * DAY_MIN) };
}

export type WeeklyBlockProblem = { day: number; reason: 'format' | 'overlap' | 'zero' };

/**
 * Validates a week of blocks: HH:MM format and no overlap on spans, including
 * the previous day's overnight spill. Returns the first offending day or null.
 *
 * `rejectZeroLength` (store and provider hours): a block whose end equals its
 * start is rejected unless it is the explicit 24 h block `00:00-00:00`.
 */
export function validateWeeklyBlocks(
  blocks: WeeklyBlock[],
  options: { rejectZeroLength?: boolean } = {},
): WeeklyBlockProblem | null {
  for (const b of blocks) {
    if (!isClockTime(b.start_time) || !isClockTime(b.end_time)) return { day: b.day, reason: 'format' };
  }
  if (options.rejectZeroLength) {
    for (const b of blocks) {
      if (b.start_time === b.end_time && !isFullDay(b)) return { day: b.day, reason: 'zero' };
    }
  }
  const byDay = new Map<number, ClockWindow[]>();
  for (const b of blocks) {
    const list = byDay.get(b.day) ?? [];
    list.push({ start_time: b.start_time, end_time: b.end_time });
    byDay.set(b.day, list);
  }
  for (const [day, own] of byDay) {
    const spans: Span[] = own.map(windowSpan);
    for (const w of byDay.get(prevDay(day)) ?? []) {
      const s = windowSpan(w);
      if (s.endMin > DAY_MIN) spans.push({ startMin: 0, endMin: s.endMin - DAY_MIN });
    }
    for (let i = 0; i < spans.length; i++) {
      for (let j = i + 1; j < spans.length; j++) {
        if (spansOverlap(spans[i], spans[j])) return { day, reason: 'overlap' };
      }
    }
  }
  return null;
}
