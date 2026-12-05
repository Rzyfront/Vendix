/**
 * ReportPdf — the ONE "report rows -> PDF" renderer every admin report shares
 * (payroll today; official books and the rest of the reports reuse it).
 *
 * It takes the SAME column/row/totals contract as {@link ReportBuilder} (XLSX),
 * so a report builds its data once and renders it to either file with the same
 * rows and the same totals as the screen.
 *
 * Header (always printed): company name, NIT when available, report title,
 * period, applied filters and generation date/time in the store timezone.
 * Internal ids never go in: callers pass human labels only.
 *
 * Pure/testable: {@link buildReportPdfModel} returns the already-formatted
 * text matrix (header lines + table) that {@link buildReportPdf} then paints.
 */
import { PDFDocument } from '@common/pdf/pdfkit';
import {
  DEFAULT_STORE_TIMEZONE,
  localCivil,
} from '@common/utils/store-timezone.util';
import { formatCellDate, formatDateOnly } from './report-builder';
import { ReportColumn } from './report-column.types';

export interface ReportPdfCompany {
  /** Legal name when known, otherwise the commercial name. */
  name?: string | null;
  /** NIT / tax id as stored (with DV already appended when it applies). */
  tax_id?: string | null;
}

export interface ReportPdfInput {
  /** Report title, e.g. "Provisiones laborales". */
  title: string;
  company: ReportPdfCompany;
  /** Human period, e.g. "01/11/2026 - 30/11/2026". */
  period?: string | null;
  /** Applied filters as readable "Label: value" strings. */
  filters?: string[];
  /** Generation instant (rendered in `tz`). */
  generatedAt: Date;
  tz?: string;
  columns: ReportColumn[];
  rows: Record<string, unknown>[];
  /** Optional totals row (same contract as the XLSX totals). */
  totals?: Record<string, unknown>;
}

export interface ReportPdfModel {
  /** Lines printed above the table (company, NIT, title, period, filters, date). */
  headerLines: string[];
  /** Column headers. */
  head: string[];
  /** Formatted body rows (same order as `input.rows`). */
  body: string[][];
  /** Formatted totals row, when totals were supplied. */
  footer: string[] | null;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return Number(value);
  if (
    typeof value === 'object' &&
    'toNumber' in (value as object) &&
    typeof (value as { toNumber: unknown }).toNumber === 'function'
  ) {
    const n = (value as { toNumber: () => number }).toNumber();
    return Number.isFinite(n) ? n : null;
  }
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * Formats one cell as the screen does (currency without decimals, es-CO
 * grouping, store-local dates). Exported so tests can assert screen = file.
 */
export function formatReportPdfCell(
  column: ReportColumn,
  value: unknown,
  tz: string,
): string {
  if (value === null || value === undefined || value === '') return '';
  switch (column.type) {
    case 'currency': {
      const n = toNumber(value);
      if (n === null) return String(value);
      return (
        '$' +
        n.toLocaleString('es-CO', {
          minimumFractionDigits: 0,
          maximumFractionDigits: 0,
        })
      );
    }
    case 'number': {
      const n = toNumber(value);
      return n === null ? String(value) : n.toLocaleString('es-CO');
    }
    case 'percent': {
      const n = toNumber(value);
      if (n === null) return String(value);
      return (
        (n * 100).toLocaleString('es-CO', {
          minimumFractionDigits: 1,
          maximumFractionDigits: 1,
        }) + '%'
      );
    }
    case 'date-only':
      return formatDateOnlyDisplay(value as Date | string | number);
    case 'date': {
      const iso = formatCellDate(value as Date | string | number, column.tz ?? tz);
      return isoToDisplay(iso);
    }
    case 'datetime': {
      const date = value instanceof Date ? value : new Date(value as string);
      const parts = localCivil(date, column.tz ?? tz);
      return `${pad2(parts.day)}/${pad2(parts.month)}/${parts.year} ${pad2(parts.hour)}:${pad2(parts.minute)}`;
    }
    default:
      return String(value);
  }
}

function isoToDisplay(iso: string): string {
  const [y, m, d] = iso.split('-');
  return `${d}/${m}/${y}`;
}

function formatDateOnlyDisplay(value: Date | string | number): string {
  return isoToDisplay(formatDateOnly(value));
}

/** Builds the formatted text model (header lines + table) of a report PDF. */
export function buildReportPdfModel(input: ReportPdfInput): ReportPdfModel {
  const tz = input.tz ?? DEFAULT_STORE_TIMEZONE;
  const headerLines: string[] = [];
  if (input.company.name) headerLines.push(input.company.name);
  if (input.company.tax_id) headerLines.push(`NIT: ${input.company.tax_id}`);
  headerLines.push(input.title);
  if (input.period) headerLines.push(`Período: ${input.period}`);
  for (const filter of input.filters ?? []) {
    if (filter) headerLines.push(filter);
  }
  const parts = localCivil(input.generatedAt, tz);
  headerLines.push(
    `Generado el ${pad2(parts.day)}/${pad2(parts.month)}/${parts.year} ${pad2(parts.hour)}:${pad2(parts.minute)}`,
  );

  const format = (row: Record<string, unknown>) =>
    input.columns.map((col) => formatReportPdfCell(col, row[col.key], tz));

  return {
    headerLines,
    head: input.columns.map((col) => col.header),
    body: input.rows.map(format),
    footer: input.totals ? format(input.totals) : null,
  };
}

const MARGIN = 36;
const FONT_SIZE = 8;
const CELL_PAD_X = 4;
const CELL_PAD_Y = 3;
const HEADER_FILL = '#F1F5F9';
const BORDER = '#CBD5E1';

/** Relative column weight: text columns get more room than figures. */
function columnWeight(column: ReportColumn): number {
  if (column.width) return column.width;
  return column.type === 'text' ? 24 : 14;
}

/** Renders the report as a PDF buffer (landscape when it has many columns). */
export async function buildReportPdf(input: ReportPdfInput): Promise<Buffer> {
  const model = buildReportPdfModel(input);
  const landscape = input.columns.length > 6;
  const doc = new PDFDocument({
    size: 'LETTER',
    layout: landscape ? 'landscape' : 'portrait',
    margin: MARGIN,
    bufferPages: true,
    info: { Title: input.title, Creator: 'Vendix' },
  });

  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const usable = doc.page.width - MARGIN * 2;
  const totalWeight = input.columns.reduce((s, c) => s + columnWeight(c), 0) || 1;
  const widths = input.columns.map((c) => (columnWeight(c) / totalWeight) * usable);
  const aligns = input.columns.map((c) =>
    c.align ?? (c.type === 'text' ? 'left' : c.type.startsWith('date') ? 'center' : 'right'),
  );

  // Header block: company, NIT, title, period, filters, generation date.
  let y = MARGIN;
  model.headerLines.forEach((line, index) => {
    const isCompany = index === 0 && !!input.company.name;
    const isTitle = line === input.title;
    doc
      .font(isCompany || isTitle ? 'Helvetica-Bold' : 'Helvetica')
      .fontSize(isCompany ? 13 : isTitle ? 11 : 9)
      .fillColor('#0F172A')
      .text(line, MARGIN, y, { width: usable });
    y = doc.y + 1;
  });
  y += 8;

  const rowHeight = (cells: string[], bold: boolean): number => {
    doc.font(bold ? 'Helvetica-Bold' : 'Helvetica').fontSize(FONT_SIZE);
    const heights = cells.map((text, i) =>
      doc.heightOfString(text, { width: widths[i] - CELL_PAD_X * 2 }),
    );
    return Math.max(...heights, FONT_SIZE) + CELL_PAD_Y * 2;
  };

  const drawRow = (cells: string[], bold: boolean, fill?: string): void => {
    const height = rowHeight(cells, bold);
    if (y + height > doc.page.height - MARGIN - 14) {
      doc.addPage();
      y = MARGIN;
      drawRow(model.head, true, HEADER_FILL);
    }
    let x = MARGIN;
    cells.forEach((text, i) => {
      if (fill) doc.rect(x, y, widths[i], height).fill(fill);
      doc
        .rect(x, y, widths[i], height)
        .lineWidth(0.5)
        .strokeColor(BORDER)
        .stroke();
      doc
        .font(bold ? 'Helvetica-Bold' : 'Helvetica')
        .fontSize(FONT_SIZE)
        .fillColor('#0F172A')
        .text(text, x + CELL_PAD_X, y + CELL_PAD_Y, {
          width: widths[i] - CELL_PAD_X * 2,
          align: aligns[i],
        });
      x += widths[i];
    });
    y += height;
  };

  drawRow(model.head, true, HEADER_FILL);
  for (const row of model.body) drawRow(row, false);
  if (model.footer) drawRow(model.footer, true, HEADER_FILL);
  if (model.body.length === 0) {
    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#475569')
      .text('Sin datos para los filtros aplicados.', MARGIN, y + 6, {
        width: usable,
      });
  }

  // Page numbers.
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    // Footer text sits inside the bottom margin: without this pdfkit adds a page.
    doc.page.margins.bottom = 0;
    doc
      .font('Helvetica')
      .fontSize(8)
      .fillColor('#64748B')
      .text(
        `Página ${i - range.start + 1} de ${range.count}`,
        MARGIN,
        doc.page.height - MARGIN + 6,
        { width: usable, align: 'right', lineBreak: false },
      );
  }

  doc.end();
  return done;
}
