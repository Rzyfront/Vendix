import { rangeCalendarDay, resolveLocalDateRange, localDateString } from '../../../../common/utils/store-timezone.util';
import { ComparedTo } from './payment-insights.types';

const DAY_MS = 86_400_000;

export interface InsightsRange {
  start: Date;
  end: Date;
  previous_start: Date;
  previous_end: Date;
  compared_to: ComparedTo;
}

const toUtcDay = (day: string): Date => new Date(`${day}T00:00:00.000Z`);
const fromUtcDay = (date: Date): string => date.toISOString().slice(0, 10);
const shiftDays = (day: string, days: number): string => fromUtcDay(new Date(toUtcDay(day).getTime() + days * DAY_MS));

/** Último día del mes de `day`. */
function monthEnd(day: string): string {
  const date = toUtcDay(day);
  return fromUtcDay(new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)));
}

/** El periodo con el que se compara, en días del calendario de la tienda. */
export function previousDays(from: string, to: string): { from: string; to: string; compared_to: ComparedTo } {
  if (from === to) return { from: shiftDays(from, -1), to: shiftDays(to, -1), compared_to: 'previous_day' };
  if (from.endsWith('-01') && from.slice(0, 7) === to.slice(0, 7)) {
    const lastMonthEnd = shiftDays(from, -1);
    const sameDay = `${lastMonthEnd.slice(0, 7)}${to.slice(7)}`;
    // Mes completo con mes completo; si va a la mitad, hasta el mismo día.
    const end = to === monthEnd(to) || sameDay > lastMonthEnd ? lastMonthEnd : sameDay;
    return { from: `${lastMonthEnd.slice(0, 7)}-01`, to: end, compared_to: 'previous_month' };
  }
  const length = Math.round((toUtcDay(to).getTime() - toUtcDay(from).getTime()) / DAY_MS) + 1;
  return { from: shiftDays(from, -length), to: shiftDays(to, -length), compared_to: 'previous_period' };
}

/**
 * Rango del panel en la zona de la tienda (sin fechas: el mes en curso) y el
 * anterior. Si el último día va por la mitad, el anterior se corta a la misma
 * hora: medio día no se compara con un día completo.
 */
export function resolveInsightsRange(
  query: { date_from?: string; date_to?: string },
  tz: string,
  now: Date = new Date(),
): InsightsRange {
  const today = localDateString(now, tz);
  const to = rangeCalendarDay(query.date_to) ?? today;
  const from = rangeCalendarDay(query.date_from) ?? `${to.slice(0, 7)}-01`;
  const range = resolveLocalDateRange({ date_from: from, date_to: to }, tz);
  const previous = previousDays(from, to);
  const previousRange = resolveLocalDateRange({ date_from: previous.from, date_to: previous.to }, tz);
  const left = to === today ? Math.max(0, range.endDate.getTime() - now.getTime()) : 0;
  return {
    start: range.startDate,
    end: range.endDate,
    previous_start: previousRange.startDate,
    previous_end: new Date(previousRange.endDate.getTime() - left),
    compared_to: previous.compared_to,
  };
}
