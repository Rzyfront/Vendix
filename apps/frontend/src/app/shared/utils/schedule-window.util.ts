import { panelClock } from './panel-reading.util';

/**
 * Schedule windows that may cross midnight (S21) — frontend mirror of the
 * backend kernel (`apps/backend/src/common/utils/schedule-window.util.ts`).
 *
 * Contract (identical to the backend):
 *  - A block is `{ start_time, end_time }` in `HH:MM`.
 *  - `end <= start` means the block ends the NEXT day. `00:00-00:00` is 24 h.
 *    A close at `00:00` after a daytime start (09:00-00:00) ends that same day.
 *  - A block belongs to the day it starts (A5).
 *
 * Pure functions, no Angular and no timezone math: wall-clock minutes only.
 */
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
  return (
    toMinutes(w.end_time) <= toMinutes(w.start_time) &&
    !(w.end_time === '00:00' && w.start_time !== '00:00')
  );
}

/** Span of a block in minutes from its own start day, `endMin` up to 2880. */
export function windowSpan(w: ClockWindow): Span {
  const startMin = toMinutes(w.start_time);
  let endMin = toMinutes(w.end_time);
  if (endMin <= startMin) endMin += DAY_MIN;
  return { startMin, endMin };
}

/** Duration of a block in minutes (overnight aware). */
export function windowMinutes(w: ClockWindow): number {
  const s = windowSpan(w);
  return s.endMin - s.startMin;
}

export function spansOverlap(a: Span, b: Span): boolean {
  return a.startMin < b.endMin && a.endMin > b.startMin;
}

/** `YYYY-MM-DD` + n days (UTC calendar arithmetic). */
export function addDaysToDateString(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** `end_date` of a booking: D+1 when it crosses midnight, null otherwise. */
export function bookingEndDateFor(
  date: string,
  startTime: string,
  endTime: string,
): string | null {
  return toMinutes(endTime) <= toMinutes(startTime)
    ? addDaysToDateString(date, 1)
    : null;
}

export interface WeeklyBlock {
  day: number;
  start_time: string;
  end_time: string;
}

/**
 * Validates a week of blocks: HH:MM format and no overlap, including the
 * previous day's overnight spill. Returns the first offending day or null.
 */
export function validateWeeklyBlocks(
  blocks: WeeklyBlock[],
): { day: number; reason: 'format' | 'overlap' } | null {
  for (const b of blocks) {
    if (!isClockTime(b.start_time) || !isClockTime(b.end_time)) {
      return { day: b.day, reason: 'format' };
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
    for (const w of byDay.get((day + 6) % 7) ?? []) {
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

/**
 * Part of a booking that falls on `day` (A14): an overnight booking is drawn
 * clipped on both days. Minutes are relative to 00:00 of `day`; null when the
 * booking does not touch it.
 */
export function clipBookingToDay(
  b: { date: string; end_date?: string | null; start_time: string; end_time: string },
  day: string,
): Span | null {
  const startDay = b.date.slice(0, 10);
  const endDay = b.end_date
    ? b.end_date.slice(0, 10)
    : (bookingEndDateFor(startDay, b.start_time, b.end_time) ?? startDay);
  const offset = (d: string) =>
    Math.round((Date.parse(`${d}T00:00:00Z`) - Date.parse(`${day}T00:00:00Z`)) / 86_400_000);
  const startMin = offset(startDay) * DAY_MIN + toMinutes(b.start_time);
  const endMin = offset(endDay) * DAY_MIN + toMinutes(b.end_time);
  const start = Math.max(0, startMin);
  const end = Math.min(DAY_MIN, endMin);
  return end > start ? { startMin: start, endMin: end } : null;
}

/** `HH:MM` of a minute count, wrapped to the clock (1500 → `01:00`). */
export function clockTimeOf(minutes: number): string {
  const day = ((minutes % DAY_MIN) + DAY_MIN) % DAY_MIN;
  return `${String(Math.floor(day / 60)).padStart(2, '0')}:${String(day % 60).padStart(2, '0')}`;
}

/**
 * Agenda entry rule — mirror of the backend `schedule-window.util.ts` (QUI-1155, QUI-1123 r3/r4):
 *  - every service keeps the grid it already offered (anchored at the window start, step
 *    `duration + buffer`; a service of 12 h or more every 30 min) and ALSO offers an entry every
 *    `AGENDA_ENTRY_STEP_MINUTES` (additive: no entry of before disappears);
 *  - the whole span must fit in the window (a professional's working hours), except a
 *    service of 12 h or more, and a 30 min entry of a free booking (no professional) longer
 *    than an hour, which only need the ENTRY inside the window and run their whole duration
 *    from it, past the closing time.
 */
export const LONG_SERVICE_MIN_MINUTES = 720;
export const AGENDA_ENTRY_STEP_MINUTES = 30;
export const FREE_ENTRY_FIT_MAX_MINUTES = 60;

export function isLongServiceSpan(minutes: number): boolean {
  return minutes >= LONG_SERVICE_MIN_MINUTES;
}

/** True when a free booking (no professional) of `duration` may run past the window end. */
export function freeEntryRunsPastWindow(duration: number): boolean {
  return duration > FREE_ENTRY_FIT_MAX_MINUTES;
}

/** An entry of `entrySpans`; `stepOnly` marks one added by the 30 min step (QUI-1123 r4). */
export interface EntrySpan extends Span {
  stepOnly: boolean;
}

/** Entries of a service inside `window` (see the rule above), sorted and without repeated starts. */
export function entrySpans(
  window: Span,
  duration: number,
  options: { buffer?: number; freeEntry?: boolean } = {},
): EntrySpan[] {
  if (duration <= 0) return [];
  const buffer = Math.max(0, options.buffer ?? 0);
  const long = isLongServiceSpan(duration);
  const fits = (start: number) => start + duration <= window.endMin;
  const byStart = new Map<number, EntrySpan>();
  const gridStep = long ? AGENDA_ENTRY_STEP_MINUTES : duration + buffer;
  for (let start = window.startMin; long ? start < window.endMin : fits(start); start += gridStep) {
    byStart.set(start, { startMin: start, endMin: start + duration, stepOnly: false });
  }
  const free = long || (options.freeEntry === true && freeEntryRunsPastWindow(duration));
  for (let start = window.startMin; free ? start < window.endMin : fits(start); start += AGENDA_ENTRY_STEP_MINUTES) {
    if (!byStart.has(start)) byStart.set(start, { startMin: start, endMin: start + duration, stepOnly: true });
  }
  return [...byStart.values()].sort((a, b) => a.startMin - b.startMin);
}

/**
 * Synthetic grid of a free booking (no professional) on a storefront that does not know the
 * store hours: entries from `openMin` to `closeMin` by the rule above (its previous grid, step
 * `duration`, plus an entry every 30 min), as `HH:MM` (the end wraps past midnight).
 */
export function freeEntryClockSlots(
  duration: number,
  openMin = 480,
  closeMin = 1080,
): Array<{ time: string; endTime: string }> {
  return entrySpans({ startMin: openMin, endMin: closeMin }, duration, { freeEntry: true }).map((s) => ({
    time: clockTimeOf(s.startMin),
    endTime: clockTimeOf(s.endMin),
  }));
}

/** Day an entry of `duration` minutes starting at `startTime` on `date` ends (`YYYY-MM-DD`). */
export function entryEndDate(date: string, startTime: string, duration: number): string {
  const day = date.slice(0, 10);
  if (!isClockTime(startTime) || !(duration > 0)) return day;
  return addDaysToDateString(day, Math.floor((toMinutes(startTime) + duration) / DAY_MIN));
}

const SHORT_WEEKDAYS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

/**
 * QUI-1155: what the customer or the cashier reads when an entry ends on a later day than it
 * starts — «termina mañana 3:00 a. m.» (the end day is tomorrow), «termina el lun 9:00 a. m.»
 * (within a week of the entry) or «termina el lun 14 9:00 a. m.». Null when it ends the same day.
 */
export function endsOnLaterDayLabel(
  date: string,
  endDate: string | null | undefined,
  endTime: string,
  today: Date = new Date(),
): string | null {
  const startDay = date.slice(0, 10);
  const endDay = (endDate ?? '').slice(0, 10);
  if (!endDay || endDay <= startDay || !isClockTime(endTime)) return null;
  const [h, m] = endTime.split(':').map(Number);
  const clock = panelClock(
    endTime,
    `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'a. m.' : 'p. m.'}`,
  );
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  if (endDay === addDaysToDateString(todayStr, 1)) return `termina mañana ${clock}`;
  const end = new Date(`${endDay}T00:00:00.000Z`);
  const weekday = SHORT_WEEKDAYS[end.getUTCDay()];
  const daysLater = Math.round((end.getTime() - Date.parse(`${startDay}T00:00:00.000Z`)) / 86_400_000);
  return `termina el ${weekday}${daysLater >= 7 ? ` ${end.getUTCDate()}` : ''} ${clock}`;
}
