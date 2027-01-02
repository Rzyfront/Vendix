import {
  DatePreset,
  DateRangeFilter,
} from '../../../../../shared/interfaces/date-range-filter.interface';
import { resolveLast24Hours, resolvePresetRange } from '../../../../../shared/utils/date-range-presets.util';

/**
 * Período de la lista de órdenes en UN solo texto (`date_range`), el que viaja
 * en la URL, en los filtros fijados y en la memoria de «Mi restaurante»: el
 * nombre de un atajo (`today`, `lastMonth`...), que se recalcula cada día
 * (`last24h`, en cada consulta), o
 * `inicio~fin` para fechas elegidas a mano, con hora opcional. Puede faltar un
 * extremo (`inicio~` o `~fin`): ese lado no limita.
 */
const SEPARATOR = '~';
const RANGE_END = /^\d{4}-\d{2}-\d{2}(T([01]\d|2[0-3]):[0-5]\d)?$/;

/** «24H»: las últimas 24 horas, sin cortar a medianoche (QUI-1555). */
export const LAST_24H_RANGE = 'last24h';

/**
 * Fechas de un `date_range`, o `null` si está vacío o no se entiende. `timezone`
 * es la zona de la tienda, que solo «24H» necesita.
 */
export function parseOrderDateRange(
  value: string | null | undefined,
  today: string,
  timezone?: string | null,
): DateRangeFilter | null {
  if (!value) return null;
  if (value === LAST_24H_RANGE) return resolveLast24Hours(timezone);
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
  // El calendario lo cambia a `custom` en cuanto se toca una fecha u hora.
  if (preset === LAST_24H_RANGE) return LAST_24H_RANGE;
  const named = resolvePresetRange(preset as DatePreset, today);
  if (named && preset !== 'day' && named.start_date === start && named.end_date === end) {
    return preset as string;
  }
  return `${start}${SEPARATOR}${end}`;
}
