import { DateRangeFilter } from '../../../../../shared/interfaces/date-range-filter.interface';
import { rangeDay } from '../../../../../shared/utils/date.util';
import { ReportDefinition } from '../interfaces/report.interface';

type PeriodReport = Pick<ReportDefinition, 'requiresDateRange' | 'periodMode'>;

const PERIOD_NOTES: Record<NonNullable<ReportDefinition['periodMode']>, string> = {
  day: 'Este reporte cuenta por días completos: no usa horas.',
  mixed: 'Las ventas respetan la hora; los gastos cuentan por día completo.',
  snapshot: 'Muestra el estado de este momento: el período no lo cambia.',
};

/** Aviso que acompaña al calendario cuando el reporte no usa la hora tal cual. */
export function reportPeriodNote(report: PeriodReport | null | undefined): string {
  return report?.periodMode ? PERIOD_NOTES[report.periodMode] : '';
}

export function reportUsesTime(report: PeriodReport | null | undefined): boolean {
  return !report?.periodMode || report.periodMode === 'mixed';
}

/**
 * Rango que de verdad aplica un reporte. El compartido puede traer hora de otra
 * vista; un reporte por día la descarta igual en pantalla, en el Excel y en el
 * PDF, y `undefined` si el reporte no lleva período.
 */
export function reportRange<T extends DateRangeFilter>(
  report: PeriodReport,
  range: T,
): T | undefined {
  if (!report.requiresDateRange) return undefined;
  if (reportUsesTime(report) || !range) return range;
  return { ...range, start_date: rangeDay(range.start_date), end_date: rangeDay(range.end_date) };
}
