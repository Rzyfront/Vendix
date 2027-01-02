import { DatePreset, DateRangeFilter } from '../interfaces/date-range-filter.interface';
import {
  RANGE_DAY_END,
  RANGE_DAY_START,
  rangeDay,
  rangeTime,
  toLocalDateString,
  toStoreWallClock,
} from './date.util';

/** Fin de los presets del periodo actual: hasta hoy o hasta el cierre del periodo. */
export type DatePresetRange = 'toDate' | 'fullPeriod';

/** Suma días a una fecha civil `YYYY-MM-DD`. */
export function addDays(day: string, amount: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return toLocalDateString(new Date(y, m - 1, d + amount));
}

/** Rango de un preset con nombre, contado desde `today` (`YYYY-MM-DD`). */
export function resolvePresetRange(
  preset: DatePreset | null,
  todayString: string,
  presetRange: DatePresetRange = 'toDate',
): DateRangeFilter | null {
  // Fecha civil (sin hora) de hoy como `Date` local, para operar por días.
  const [year, month, day] = todayString.split('-').map(Number);
  const today = new Date(year, month - 1, day);
  const weekStart = day - today.getDay();
  const fullPeriod = presetRange === 'fullPeriod';
  let start: Date;
  let end: Date;

  switch (preset) {
    case 'today':
    case 'day':
      start = today;
      end = today;
      break;
    case 'yesterday':
      start = new Date(year, month - 1, day - 1);
      end = start;
      break;
    case 'thisWeek':
      start = new Date(year, month - 1, weekStart);
      end = fullPeriod ? new Date(year, month - 1, weekStart + 6) : today;
      break;
    case 'lastWeek':
      start = new Date(year, month - 1, weekStart - 7);
      end = new Date(year, month - 1, weekStart - 1);
      break;
    case 'thisMonth':
      start = new Date(year, month - 1, 1);
      end = fullPeriod ? new Date(year, month, 0) : today;
      break;
    case 'lastMonth':
      start = new Date(year, month - 2, 1);
      end = new Date(year, month - 1, 0);
      break;
    case 'thisYear':
      start = new Date(year, 0, 1);
      end = fullPeriod ? new Date(year, 11, 31) : today;
      break;
    case 'lastYear':
      start = new Date(year - 1, 0, 1);
      end = new Date(year - 1, 11, 31);
      break;
    default:
      return null;
  }

  return { start_date: toLocalDateString(start), end_date: toLocalDateString(end), preset };
}

/** «24H»: nombre visible del atajo `last24h`. */
export const LAST_24H_LABEL = '24H';

/**
 * Las últimas 24 horas en la hora de la tienda, contadas desde `now`. A
 * diferencia de «Hoy» no se corta a medianoche. Se guarda por su nombre
 * (`last24h`) y se vuelve a calcular en cada consulta. Sin zona, la del equipo.
 */
export function resolveLast24Hours(
  timezone: string | null | undefined,
  now: Date = new Date(),
): DateRangeFilter {
  const tz = timezone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const dayBefore = new Date(now.getTime() - 86_400_000);
  return {
    start_date: toStoreWallClock(dayBefore.toISOString(), tz),
    end_date: toStoreWallClock(now.toISOString(), tz),
    preset: 'last24h',
  };
}

/** Atajo del calendario: un preset con nombre o los últimos N días, hoy incluido. */
export interface RangeShortcut {
  label: string;
  preset?: DatePreset;
  lastDays?: number;
}

export const RANGE_SHORTCUTS: readonly RangeShortcut[] = [
  { label: 'Hoy', preset: 'today' },
  { label: 'Ayer', preset: 'yesterday' },
  { label: 'Últimos 7 días', lastDays: 7 },
  { label: 'Últimos 15 días', lastDays: 15 },
  { label: 'Últimos 30 días', lastDays: 30 },
  { label: 'Esta semana', preset: 'thisWeek' },
  { label: 'Semana pasada', preset: 'lastWeek' },
  { label: 'Este mes', preset: 'thisMonth' },
  { label: 'Mes pasado', preset: 'lastMonth' },
  { label: 'Este año', preset: 'thisYear' },
  { label: 'Año pasado', preset: 'lastYear' },
];

/** Los atajos de siempre con «24H» junto a «Hoy». */
export const RANGE_SHORTCUTS_WITH_24H: readonly RangeShortcut[] = [
  RANGE_SHORTCUTS[0],
  { label: LAST_24H_LABEL, preset: 'last24h' },
  ...RANGE_SHORTCUTS.slice(1),
];

/**
 * Rango de un atajo. «Últimos N días» viaja como `custom`: los consumidores y
 * los filtros guardados sólo conocen los presets de siempre.
 */
export function resolveShortcut(
  shortcut: RangeShortcut,
  today: string,
  presetRange: DatePresetRange = 'toDate',
): DateRangeFilter | null {
  if (shortcut.lastDays) {
    return { start_date: addDays(today, 1 - shortcut.lastDays), end_date: today, preset: 'custom' };
  }
  return resolvePresetRange(shortcut.preset ?? null, today, presetRange);
}

export const MONTH_NAMES = [
  'enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio',
  'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre',
];

/** `1 dic 2026`; sin año cuando el otro extremo ya lo dice. */
export function shortDay(day: string, withYear = true): string {
  const [year, month, date] = day.split('-').map(Number);
  return `${date} ${MONTH_NAMES[month - 1].slice(0, 3)}${withYear ? ` ${year}` : ''}`;
}

/** `1 dic 08:00 – 12 dic 2026 18:30`; las horas sólo si alguna se eligió. */
export function describeRange(start: string, end: string): string {
  const from = rangeDay(start);
  const to = rangeDay(end);
  const hours = !!rangeTime(start) || !!rangeTime(end);
  const fromTime = rangeTime(start) ?? RANGE_DAY_START;
  const toTime = rangeTime(end) ?? RANGE_DAY_END;
  if (from === to) return `${shortDay(from)}${hours ? ` ${fromTime} – ${toTime}` : ''}`;
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  return (
    `${shortDay(from, !sameYear)}${hours ? ` ${fromTime}` : ''} – ` +
    `${shortDay(to)}${hours ? ` ${toTime}` : ''}`
  );
}

/**
 * Texto de un rango al que le puede faltar un extremo: ese lado no limita.
 */
export function describeOpenRange(start: unknown, end: unknown): string {
  const from = typeof start === 'string' ? start : '';
  const to = typeof end === 'string' ? end : '';
  if (from && to) return describeRange(from, to);
  const only = from || to;
  if (!only) return '';
  const time = rangeTime(only);
  return `${from ? 'Desde' : 'Hasta'} ${shortDay(rangeDay(only))}${time ? ` ${time}` : ''}`;
}
