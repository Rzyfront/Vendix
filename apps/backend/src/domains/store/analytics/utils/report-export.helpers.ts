import type { ReportColumn, ReportSheet } from '@common/reports/report-column.types';

/** One indicator of a KPI report. */
export type KpiEntry = [label: string, value: number | null | undefined];

const KPI_COLUMNS: ReportColumn[] = [
  { key: 'metric', header: 'Indicador', type: 'text' },
  { key: 'value', header: 'Valor', type: 'number', numFmt: '#,##0.##' },
];

/**
 * Indicator / value sheet. A report where every indicator is zero or absent has
 * nothing to tell, so it yields no rows (and the export is refused as empty).
 */
export function kpiSheet(
  name: string,
  entries: readonly KpiEntry[],
  tz: string,
  options: { informative?: boolean } = {},
): ReportSheet {
  const hasData = entries.some(([, value]) => Number(value ?? 0) !== 0);
  return {
    name,
    columns: KPI_COLUMNS,
    rows: hasData
      ? entries.map(([metric, value]) => ({ metric, value: value ?? null }))
      : [],
    tz,
    ...(options.informative ? { informative: true } : {}),
  };
}

/** Row of totals adding only the named measures. Never use it for ratios. */
export function sumTotals(
  labelKey: string,
  rows: readonly object[],
  keys: readonly string[],
): Record<string, unknown> | undefined {
  if (!rows.length) return undefined;
  const totals: Record<string, unknown> = { [labelKey]: 'Total' };
  for (const key of keys) {
    const sum = rows.reduce<number>(
      (acc, row) => acc + Number((row as Record<string, unknown>)[key] ?? 0),
      0,
    );
    totals[key] = Math.round(sum * 100) / 100;
  }
  return totals;
}

/** Notice for the filters sheet when a cap left rows out of the file. */
export function truncationNotice(shown: number): { label: string; value: string } {
  return {
    label: 'Aviso',
    value: `Resultados truncados: el archivo contiene ${shown} filas. Acota el período o los filtros.`,
  };
}

/**
 * Why two reports show different refund figures, for the filters sheet. Same
 * words as the note of each screen.
 */
export const REFUND_NOTES = {
  refunds:
    'Incluye lo devuelto de ventas canceladas, y el IVA del envío va dentro de Envíos. Por eso el IVA puede ser distinto al de Resumen de Impuestos.',
  taxes:
    'Los impuestos devueltos no incluyen las ventas canceladas, porque su impuesto tampoco está en lo cobrado, y sí incluyen el IVA del envío. Por eso pueden ser distintos a los de Resumen de Reembolsos.',
  financial:
    'Las devoluciones totales incluyen las ventas canceladas; los impuestos devueltos no, porque su impuesto tampoco está en lo recaudado. El IVA del envío devuelto está en la línea de impuestos y también en la de envíos: por eso las líneas pueden sumar más que el total.',
  payments:
    'La hoja Pagos muestra también lo reembolsado de ventas canceladas. La tarjeta Reembolsado de la pantalla no lo suma, porque esos cobros tampoco están en Recaudado.',
} as const;

export function noteFilter(value: string): { label: string; value: string } {
  return { label: 'Nota', value };
}
