/**
 * ReportBuilder — the ONE styled/typed/TZ-aware XLSX writer every admin report
 * builds on. Built on ExcelJS.
 *
 * Design goals:
 *  - Consistent styling: bold header row with a soft fill + thin bottom border,
 *    applied column widths, and per-type cell alignment.
 *  - Real typing: `number`/`currency`/`percent` are written as REAL numbers with
 *    an Excel `numFmt` (so they sum/sort natively); `text` is a string.
 *  - Root fix for the date off-by-one bug: a `date` cell is pinned to the store's
 *    LOCAL calendar day via `store-timezone.util`. We NEVER do
 *    `.toISOString().split('T')[0]` (that buckets in UTC and drifts a day for
 *    late-evening store-local timestamps, e.g. 23:00 America/Bogota = 04:00Z next
 *    day). The date is anchored to UTC-midnight of the local calendar day, so
 *    ExcelJS's UTC-based serial serialization renders the correct day for every
 *    viewer regardless of their timezone.
 *
 * Pure/testable: {@link formatCellDate} is exported so the date resolution can be
 * asserted directly (see report-builder.spec.ts).
 */
import { Workbook } from 'exceljs';
import type { Worksheet, Cell } from 'exceljs';
import {
  DEFAULT_STORE_TIMEZONE,
  localCivil,
} from '../utils/civil-time.util';
import {
  ReportColumn,
  ReportColumnAlign,
  ReportColumnType,
  ReportSheet,
  ReportWorkbookInput,
} from './report-column.types';
import { buildInWorker } from './report-worker';

/** Per-type default Excel number formats. */
const DEFAULT_NUM_FMT: Record<
  Exclude<ReportColumnType, 'text'>,
  string
> = {
  number: '#,##0.######',
  currency: '#,##0.00',
  percent: '0.00%',
  date: 'dd/mm/yyyy',
  datetime: 'dd/mm/yyyy hh:mm',
  'date-only': 'dd/mm/yyyy',
};

/** Per-type default column widths (Excel width units). */
const DEFAULT_WIDTH: Record<ReportColumnType, number> = {
  text: 24,
  number: 14,
  currency: 16,
  date: 14,
  datetime: 18,
  percent: 12,
  'date-only': 14,
};

/** Bounds for auto-sized columns (Excel width units). */
const MAX_AUTO_WIDTH = 48;
/** Rows measured to size a column; enough without re-reading a long report. */
const AUTO_WIDTH_SAMPLE = 500;

/**
 * Width of a column without an explicit one: its type default, widened so the
 * header and (for text) the sampled values are not cut.
 */
function autoWidth(column: ReportColumn, rows: Record<string, unknown>[]): number {
  let width = Math.max(DEFAULT_WIDTH[column.type], column.header.length + 4);
  if (column.type === 'text') {
    for (const row of rows.slice(0, AUTO_WIDTH_SAMPLE)) {
      const value = row[column.key];
      if (value !== null && value !== undefined) {
        width = Math.max(width, String(value).length + 2);
      }
    }
  }
  return Math.min(width, MAX_AUTO_WIDTH);
}

/** Per-type default horizontal alignment. */
const DEFAULT_ALIGN: Record<ReportColumnType, ReportColumnAlign> = {
  text: 'left',
  number: 'right',
  currency: 'right',
  date: 'center',
  datetime: 'center',
  percent: 'right',
  'date-only': 'center',
};

/** Soft header fill (light slate) + text color, matching the admin UI. */
const HEADER_FILL_ARGB = 'FFF1F5F9';
const HEADER_TEXT_ARGB = 'FF0F172A';
const HEADER_BORDER_ARGB = 'FFCBD5E1';

/** Excel forbids these characters in a worksheet name, and caps it at 31 chars. */
const INVALID_SHEET_CHARS = /[*?:\\/[\]]/g;
const MAX_SHEET_NAME = 31;

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Formats a UTC instant as the store-LOCAL calendar date `YYYY-MM-DD`.
 *
 * Root fix for the date-drift bug: resolves the wall-clock day in `tz` via
 * `localCivil` (Intl-based, DST-safe) instead of slicing an ISO string in UTC.
 * Exported for direct unit testing.
 *
 * @example formatCellDate('2026-02-01T04:00:00Z', 'America/Bogota') === '2026-01-31'
 */
export function formatCellDate(
  utc: Date | string | number,
  tz: string,
): string {
  const date = utc instanceof Date ? utc : new Date(utc);
  const parts = localCivil(date, tz);
  return `${parts.year}-${pad2(parts.month)}-${pad2(parts.day)}`;
}

/**
 * Formats a business-date column (Prisma `@db.Date`) as the raw UTC calendar
 * day, with NO timezone conversion. Use this for `date-only` columns where
 * the source value is a business date (issue_date, due_date, payment_due_date,
 * order_date, etc.) — not an instant in time.
 *
 * Why no TZ: Prisma materializes `@db.Date` as `Date` at UTC midnight of the
 * business day. Applying `formatCellDate` with `America/Bogota` (UTC-5) would
 * walk the instant back into the previous calendar day, causing the off-by-one
 * date-drift bug that the leader flagged in PR #571.
 *
 * @example formatDateOnly('2026-02-01T00:00:00Z') === '2026-02-01'
 * @example formatDateOnly(new Date('2026-02-01T05:00:00Z')) === '2026-02-01'
 */
export function formatDateOnly(utc: Date | string | number): string {
  const date = utc instanceof Date ? utc : new Date(utc);
  return `${date.getUTCFullYear()}-${pad2(date.getUTCMonth() + 1)}-${pad2(date.getUTCDate())}`;
}

/**
 * Builds a `Date` anchored at UTC-midnight of the store-LOCAL calendar day.
 * ExcelJS serializes dates via their UTC epoch, so anchoring to UTC-midnight of
 * the local day makes the rendered cell show the correct calendar date for every
 * viewer, with no timezone drift.
 */
function toCellDate(utc: Date | string | number, tz: string): Date {
  const date = utc instanceof Date ? utc : new Date(utc);
  const parts = localCivil(date, tz);
  return new Date(Date.UTC(parts.year, parts.month - 1, parts.day));
}

/**
 * Builds a `Date` whose UTC components ARE the store-LOCAL wall clock of `utc`.
 * Same anchoring trick as {@link toCellDate}, keeping hour/minute/second: Excel
 * has no timezone, so the serial written must already be the local clock for
 * a 20:00 Bogotá movement (01:00Z next day) to read `20:00` of ITS day.
 */
export function toCellDateTime(utc: Date | string | number, tz: string): Date {
  const date = utc instanceof Date ? utc : new Date(utc);
  const parts = localCivil(date, tz);
  return new Date(
    Date.UTC(
      parts.year,
      parts.month - 1,
      parts.day,
      parts.hour,
      parts.minute,
      parts.second,
    ),
  );
}

/**
 * Coerces an unknown value into a finite number, or `null` when not numeric.
 * Handles native numbers, bigints, numeric strings (Prisma serializes Decimal as
 * a string), and Decimal-like objects exposing `toNumber()`.
 */
function coerceNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (
    typeof value === 'object' &&
    value !== null &&
    'toNumber' in value &&
    typeof (value as { toNumber: unknown }).toNumber === 'function'
  ) {
    const n = (value as { toNumber: () => number }).toNumber();
    return Number.isFinite(n) ? n : null;
  }
  if (typeof value === 'string' || typeof value === 'boolean') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** Resolves the effective timezone for a date column: column -> sheet -> default. */
function resolveColumnTz(column: ReportColumn, sheet: ReportSheet): string {
  return column.tz ?? sheet.tz ?? DEFAULT_STORE_TIMEZONE;
}

/** Sanitizes a worksheet name to Excel's rules; never throws. */
function sanitizeSheetName(name: string, index: number): string {
  const cleaned = (name ?? '')
    .replace(INVALID_SHEET_CHARS, ' ')
    .trim()
    .slice(0, MAX_SHEET_NAME);
  return cleaned.length > 0 ? cleaned : `Hoja ${index + 1}`;
}

/**
 * Writes a single typed value into `cell` according to the column type.
 * Sets the number format and (unless a totals-bold override is supplied) the
 * per-type alignment.
 */
function applyTypedCell(
  cell: Cell,
  column: ReportColumn,
  value: unknown,
  tz: string,
): void {
  const align = column.align ?? DEFAULT_ALIGN[column.type];
  cell.alignment = { ...cell.alignment, horizontal: align, vertical: 'middle' };

  switch (column.type) {
    case 'text':
      cell.value = value === null || value === undefined ? null : String(value);
      break;
    case 'date': {
      if (value === null || value === undefined || value === '') {
        cell.value = null;
      } else {
        cell.value = toCellDate(value as Date | string | number, tz);
      }
      cell.numFmt = column.numFmt ?? DEFAULT_NUM_FMT.date;
      break;
    }
    case 'datetime': {
      if (value === null || value === undefined || value === '') {
        cell.value = null;
      } else {
        cell.value = toCellDateTime(value as Date | string | number, tz);
      }
      cell.numFmt = column.numFmt ?? DEFAULT_NUM_FMT.datetime;
      break;
    }
    case 'date-only': {
      // Business-date columns (Prisma `@db.Date`) — NO timezone conversion.
      // The source Date IS the business day at UTC midnight; rendering it
      // through formatCellDate(tz) would walk the instant back a day in any
      // tz west of UTC. See formatDateOnly.
      if (value === null || value === undefined || value === '') {
        cell.value = null;
      } else {
        cell.value = formatDateOnly(value as Date | string | number);
      }
      cell.numFmt = column.numFmt ?? DEFAULT_NUM_FMT.date;
      break;
    }
    case 'number':
    case 'currency':
    case 'percent': {
      cell.value = coerceNumber(value);
      cell.numFmt = column.numFmt ?? DEFAULT_NUM_FMT[column.type];
      break;
    }
    default:
      cell.value = value === null || value === undefined ? null : String(value);
  }
}

/**
 * The shared XLSX report writer.
 *
 * Stateless: a single instance can build many workbooks. Kept as a plain class
 * (no NestJS DI dependencies) so it can be used directly or wrapped in a provider.
 */
export class ReportBuilder {
  /**
   * Renders the workbook and resolves to an xlsx {@link Buffer}.
   */
  async build(input: ReportWorkbookInput): Promise<Buffer> {
    const workbook = new Workbook();
    workbook.creator = 'Vendix';
    workbook.created = new Date();

    const sheets = input.sheets ?? [];
    sheets.forEach((sheet, sheetIndex) => {
      const worksheet = workbook.addWorksheet(
        sanitizeSheetName(sheet.name, sheetIndex),
      );
      this.renderSheet(worksheet, sheet);
    });

    // Guarantee at least one worksheet so ExcelJS produces a valid file.
    if (sheets.length === 0) {
      workbook.addWorksheet('Hoja 1');
    }

    const raw = await workbook.xlsx.writeBuffer();
    return Buffer.from(raw as ArrayBuffer);
  }

  private renderSheet(worksheet: Worksheet, sheet: ReportSheet): void {
    const columns = sheet.columns ?? [];

    // Column definitions create the (auto) header row and set widths/keys.
    worksheet.columns = columns.map((col) => ({
      header: col.header,
      key: col.key,
      width: col.width ?? autoWidth(col, sheet.rows ?? []),
    }));

    this.styleHeaderRow(worksheet, columns);
    this.enableNavigation(worksheet, columns.length, (sheet.rows ?? []).length);

    // Data rows — explicit per-cell typing (row 1 is the header).
    let rowIndex = 2;
    for (const rowData of sheet.rows ?? []) {
      const row = worksheet.getRow(rowIndex);
      columns.forEach((col, colIndex) => {
        applyTypedCell(
          row.getCell(colIndex + 1),
          col,
          rowData[col.key],
          resolveColumnTz(col, sheet),
        );
      });
      rowIndex += 1;
    }

    // Optional bold totals row.
    if (sheet.totals) {
      const totalsRow = worksheet.getRow(rowIndex);
      columns.forEach((col, colIndex) => {
        const cell = totalsRow.getCell(colIndex + 1);
        applyTypedCell(
          cell,
          col,
          sheet.totals?.[col.key],
          resolveColumnTz(col, sheet),
        );
        cell.font = { ...cell.font, bold: true };
      });
    }
  }

  /** Header always visible, and filterable without swallowing the totals row. */
  private enableNavigation(
    worksheet: Worksheet,
    columnCount: number,
    rowCount: number,
  ): void {
    worksheet.views = [{ state: 'frozen', ySplit: 1 }];
    if (columnCount > 0 && rowCount > 0) {
      worksheet.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: rowCount + 1, column: columnCount },
      };
    }
  }

  private styleHeaderRow(
    worksheet: Worksheet,
    columns: ReportColumn[],
  ): void {
    const headerRow = worksheet.getRow(1);
    headerRow.height = 20;
    columns.forEach((col, colIndex) => {
      const cell = headerRow.getCell(colIndex + 1);
      cell.font = { bold: true, color: { argb: HEADER_TEXT_ARGB } };
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: HEADER_FILL_ARGB },
      };
      cell.alignment = {
        horizontal: col.align ?? DEFAULT_ALIGN[col.type],
        vertical: 'middle',
      };
      cell.border = {
        bottom: { style: 'thin', color: { argb: HEADER_BORDER_ARGB } },
      };
    });
  }
}

/** From here on a workbook is worth its own thread (starting one takes ~0.1 s). */
const WORKER_MIN_CELLS = 10_000;

/**
 * Only what {@link applyTypedCell} would read, as values that can cross to
 * another thread: a `Decimal` loses its methods on the way, so numbers and
 * texts are resolved here with the same rules, and resolving twice is a no-op.
 */
export function toTransferable(input: ReportWorkbookInput): ReportWorkbookInput {
  const pick = (
    columns: ReportColumn[],
    row: Record<string, unknown>,
  ): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const { key, type } of columns) {
      const value = row[key];
      if (type === 'number' || type === 'currency' || type === 'percent') {
        out[key] = coerceNumber(value);
      } else if (
        value === null ||
        value === undefined ||
        type === 'date' ||
        type === 'datetime' ||
        type === 'date-only'
      ) {
        out[key] = value;
      } else {
        out[key] = String(value);
      }
    }
    return out;
  };
  return {
    sheets: input.sheets.map((sheet) => ({
      ...sheet,
      rows: (sheet.rows ?? []).map((row) => pick(sheet.columns ?? [], row)),
      totals: sheet.totals && pick(sheet.columns ?? [], sheet.totals),
    })),
  };
}

/**
 * Convenience one-shot: builds an xlsx buffer without managing an instance.
 * Large workbooks are built off the server thread (QUI-1396).
 */
export async function buildReportBuffer(
  input: ReportWorkbookInput,
): Promise<Buffer> {
  const cells = (input.sheets ?? []).reduce(
    (sum, sheet) =>
      sum + (sheet.rows ?? []).length * (sheet.columns ?? []).length,
    0,
  );
  const built =
    cells >= WORKER_MIN_CELLS
      ? await buildInWorker(toTransferable(input))
      : null;
  return built ?? new ReportBuilder().build(input);
}
