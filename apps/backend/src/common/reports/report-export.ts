/**
 * The single way a report leaves as XLSX (QUI-1353 / QUI-1354).
 *
 * Every export shares three rules a person notices:
 *  1. The file name says which report and which range it holds.
 *  2. The last sheet lists the filters the numbers respond to.
 *  3. A report without rows is refused with a clear reason, never downloaded
 *     empty.
 */
import type { Response } from 'express';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { describeLocalRange } from '@common/utils/store-timezone.util';
import { buildReportBuffer, toCellDateTime } from './report-builder';
import { buildReportFilename, sendXlsxReport } from './report-response.util';
import type { ReportSheet } from './report-column.types';

export interface ReportRangeQuery {
  date_from?: string;
  date_to?: string;
  date_preset?: string;
}

/** A filter as the person reads it on screen: «Caja» → «Caja principal». */
export interface AppliedReportFilter {
  label: string;
  value: string;
}

export interface ReportExportContext {
  /** Report name as shown on screen, e.g. «Ventas por producto». */
  title: string;
  /** Store timezone. */
  tz: string;
  /** Range of the report. Omit for reports without period (current stock). */
  range?: ReportRangeQuery;
  /** The report works with whole days: any hour received does not apply. */
  dayOnly?: boolean;
  filters?: AppliedReportFilter[];
}

function rangeOf(ctx: ReportExportContext): { from: string; to: string } | null {
  if (!ctx.range) return null;
  const { from, to } = describeLocalRange(ctx.range, ctx.tz);
  return ctx.dayOnly ? { from: from.slice(0, 10), to: to.slice(0, 10) } : { from, to };
}

/** `2026-12-01T08:00` → `01/12/2026 08:00`. */
function readableEnd(value: string): string {
  const [day, time] = value.split('T');
  const [y, m, d] = day.split('-');
  return `${d}/${m}/${y}${time ? ` ${time}` : ''}`;
}

/**
 * `ventas_por_producto_2026-12-01_0800_a_2026-12-12_1830.xlsx`. A single whole
 * day is named once; without range, the store's current day is used.
 */
export function buildRangedReportFilename(
  base: string,
  ctx: ReportExportContext,
  extension = 'xlsx',
): string {
  const range = rangeOf(ctx);
  if (!range) return buildReportFilename(base, { tz: ctx.tz, extension });
  const part = (value: string) => value.replace('T', '_').replace(':', '');
  const suffix =
    range.from === range.to
      ? part(range.from)
      : `${part(range.from)}_a_${part(range.to)}`;
  return `${base}_${suffix}.${extension}`;
}

/** Sheet that tells which filters produced the numbers of the file. */
export function buildFiltersSheet(
  ctx: ReportExportContext,
  now: Date = new Date(),
): ReportSheet {
  const range = rangeOf(ctx);
  const generated = toCellDateTime(now, ctx.tz).toISOString().slice(0, 16);
  const rows = [
    { filter: 'Reporte', value: ctx.title },
    ...(range
      ? [
          { filter: 'Desde', value: readableEnd(range.from) },
          { filter: 'Hasta', value: readableEnd(range.to) },
        ]
      : []),
    ...(ctx.filters ?? []).map((f) => ({ filter: f.label, value: f.value })),
    { filter: 'Generado', value: readableEnd(generated) },
    { filter: 'Zona horaria', value: ctx.tz },
  ];
  return {
    name: 'Filtros aplicados',
    informative: true,
    columns: [
      { key: 'filter', header: 'Filtro', type: 'text' },
      { key: 'value', header: 'Valor', type: 'text' },
    ],
    rows,
  };
}

/** Refuses a download with no data rows in any sheet. */
export function assertReportHasRows(sheets: ReportSheet[]): void {
  const hasRows = sheets.some((s) => !s.informative && s.rows.length > 0);
  if (!hasRows) throw new VendixHttpException(ErrorCodes.REPORT_EXPORT_EMPTY);
}

/** Checks, renders and streams the workbook. */
export async function emitReportExport(
  res: Response,
  base: string,
  sheets: ReportSheet[],
  ctx: ReportExportContext,
): Promise<void> {
  assertReportHasRows(sheets);
  const buffer = await buildReportBuffer({
    sheets: [...sheets, buildFiltersSheet(ctx)],
  });
  sendXlsxReport(res, buffer, buildRangedReportFilename(base, ctx));
}
