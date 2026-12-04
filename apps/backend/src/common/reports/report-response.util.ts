/**
 * HTTP response helpers for XLSX reports.
 *
 * Centralizes the download headers so report controllers do not hand-roll the
 * content-type / disposition each time (they currently do, and each copy is a
 * place a mistake can creep in). Mirrors the existing convention used by the
 * bulk-download controllers (`res.set({...}); res.end(buffer)`).
 */
import type { Response } from 'express';
import { DEFAULT_STORE_TIMEZONE } from '@common/utils/store-timezone.util';
import { formatCellDate } from './report-builder';

/** MIME type for `.xlsx` (OpenXML spreadsheet). */
export const XLSX_CONTENT_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

/** MIME type for `.pdf`. */
export const PDF_CONTENT_TYPE = 'application/pdf';

/**
 * Control chars + filename-hostile characters (`< > : " / \ | ? *`) + whitespace.
 * NOTE: only `\x00-\x1f` is a range; the rest are literal, so digits/letters are
 * preserved.
 */
// eslint-disable-next-line no-control-regex
const UNSAFE_FILENAME_CHARS = /[\x00-\x1f<>:"/\\|?*\s]+/g;

/** Strips characters unsafe in a `Content-Disposition` filename. */
function sanitizeFilename(filename: string): string {
  const cleaned = (filename ?? 'reporte.xlsx')
    .replace(UNSAFE_FILENAME_CHARS, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 200);
  return cleaned.length > 0 ? cleaned : 'reporte.xlsx';
}

/**
 * Dual-mode response helper for analytics list endpoints that may be consumed
 * either by an export-XLSX flow (the caller passes the full array and uses
 * `rows` for the sheet) or by an in-browser paginator (the caller slices
 * server-side using `page` / `limit`).
 *
 * **Always returns a paginated envelope** (`{ data, meta: { total, page,
 * limit, totalPages, ... } }`) — even when no `page` / `limit` were passed,
 * so every analytics endpoint exposes a consistent shape to clients. The
 * non-paginated branch delegates to `responseService.paginated(rows,
 * rows.length, 1, rows.length || 1)` which keeps `meta.total === rows.length`
 * and `meta.limit === rows.length` (1 when the array is empty, so the meta
 * stays a single-page envelope).
 *
 * FB-01 contract requires `{ data, meta: { total, page, limit } }` on every
 * successful response, so we never fall back to `responseService.success(rows)`
 * (which omits `meta` and breaks `rows.meta?.total ?? 0` on the frontend).
 *
 * Centralized here (QUI-573 transversal) so every analytics controller uses
 * the same shape — no copy/pasted `if (Array.isArray)` branches per route.
 */
export function paginatedOrAll<T = unknown>(
  responseService: {
    success: (rows: T[]) => unknown;
    paginated: (
      data: T[],
      total: number,
      page: number,
      limit: number,
    ) => unknown;
  },
  query: { page?: number; limit?: number } | undefined,
  rows: T[],
): unknown {
  const page = query?.page;
  const limit = query?.limit;
  if (!page || !limit) {
    // No pagination requested: still emit a paginated envelope with
    // meta.total === rows.length and meta.limit === rows.length so the
    // client sees the same shape it gets from the paginated branch.
    return responseService.paginated(
      rows,
      rows.length,
      1,
      rows.length || 1,
    );
  }
  const total = rows.length;
  const offset = (page - 1) * limit;
  return responseService.paginated(
    rows.slice(offset, offset + limit),
    total,
    page,
    limit,
  );
}

/**
 * Builds a report filename with a store-LOCAL date suffix, e.g.
 * `ventas_2026-01-31.xlsx`. Uses the store timezone (not UTC) so the suffix
 * matches the business day the user sees — reusing the same TZ fix as the cells.
 */
export function buildReportFilename(
  base: string,
  options?: { date?: Date; tz?: string; extension?: string },
): string {
  const date = options?.date ?? new Date();
  const tz = options?.tz ?? DEFAULT_STORE_TIMEZONE;
  const extension = options?.extension ?? 'xlsx';
  const suffix = formatCellDate(date, tz);
  const cleanedBase = sanitizeFilename(base).replace(/\.[a-z0-9]+$/i, '');
  return `${cleanedBase}_${suffix}.${extension}`;
}

/**
 * Writes an xlsx buffer to the HTTP response as a file download.
 */
export function sendXlsxReport(
  res: Response,
  buffer: Buffer,
  filename: string,
): void {
  const safeName = sanitizeFilename(filename);
  res.set({
    'Content-Type': XLSX_CONTENT_TYPE,
    'Content-Disposition': `attachment; filename="${safeName}"`,
    'Content-Length': buffer.length,
  });
  res.end(buffer);
}

/**
 * Writes a PDF buffer to the HTTP response as a file download (same headers
 * convention as {@link sendXlsxReport}).
 */
export function sendPdfReport(
  res: Response,
  buffer: Buffer,
  filename: string,
): void {
  const safeName = sanitizeFilename(filename);
  res.set({
    'Content-Type': PDF_CONTENT_TYPE,
    'Content-Disposition': `attachment; filename="${safeName}"`,
    'Content-Length': buffer.length,
  });
  res.end(buffer);
}
