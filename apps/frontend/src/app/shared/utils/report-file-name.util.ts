import { rangeDay, storeToday, toLocalDateString } from './date.util';

export interface ReportFileRange {
  start_date?: string | null;
  end_date?: string | null;
}

/**
 * Nombre de un reporte descargado, sin extensión. Mismo formato que el backend
 * (`buildRangedReportFilename`): `<reporte>_<desde>[_HHmm]_a_<hasta>[_HHmm]`,
 * un solo día sin repetirlo y, sin rango, la fecha de hoy en la tienda.
 */
export function reportFileName(
  base: string,
  range?: ReportFileRange | null,
  options: { timezone?: string | null; dayOnly?: boolean } = {},
): string {
  const start = range?.start_date;
  const end = range?.end_date;
  if (!start || !end) {
    const today = options.timezone ? storeToday(options.timezone) : toLocalDateString();
    return `${base}_${today}`;
  }
  const part = (value: string) =>
    (options.dayOnly ? rangeDay(value) : value).replace('T', '_').replace(':', '');
  const from = part(start);
  const to = part(end);
  return from === to ? `${base}_${from}` : `${base}_${from}_a_${to}`;
}
