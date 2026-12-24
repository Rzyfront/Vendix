import {
  DatePreset,
  DateRangeFilter,
} from '../../../../../shared/interfaces/date-range-filter.interface';
import { resolvePresetRange } from '../../../../../shared/utils/date-range-presets.util';

/**
 * Período de la lista de órdenes en UN solo texto (`date_range`), el que viaja
 * en la URL, en los filtros fijados y en la memoria de «Mi restaurante»: el
 * nombre de un atajo (`today`, `lastMonth`...), que se recalcula cada día, o
 * `inicio~fin` para fechas elegidas a mano, con hora opcional. Puede faltar un
 * extremo (`inicio~` o `~fin`): ese lado no limita.
 */
const SEPARATOR = '~';
const RANGE_END = /^\d{4}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d)?$/;

/** Fechas de un `date_range`, o `null` si está vacío o no se entiende. */
export function parseOrderDateRange(
  value: string | null | undefined,
  today: string,
): DateRangeFilter | null {
  if (!value) return null;
  const [start, end, ...rest] = value.split(SEPARATOR);
  if (end === undefined) return resolvePresetRange(value as DatePreset, today);
  if (rest.length || (!start && !end)) return null;
  if ([start, end].some((day) => day && !RANGE_END.test(day))) return null;
  return { start_date: start, end_date: end, preset: 'custom' };
}

/** Texto `date_range` de lo elegido en el calendario; `undefined` sin fechas. */
export function formatOrderDateRange(
  range: { start: unknown; end: unknown; preset: unknown },
  today: string,
): string | undefined {
  const start = typeof range.start === 'string' ? range.start : '';
  const end = typeof range.end === 'string' ? range.end : '';
  const preset = range.preset;
  if (!start && !end) return undefined;
  const named = resolvePresetRange(preset as DatePreset, today);
  if (named && preset !== 'day' && named.start_date === start && named.end_date === end) {
    return preset as string;
  }
  return `${start}${SEPARATOR}${end}`;
}
