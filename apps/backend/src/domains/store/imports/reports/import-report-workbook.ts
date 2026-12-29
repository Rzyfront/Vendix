import { once } from 'events';
import { PassThrough, type Writable } from 'stream';
import { stream } from 'exceljs';
import type { Cell } from 'exceljs';
import { textCell, type ImportReportCell } from './import-report-cells';

/**
 * XLSX writer of the importer downloads (§11.2, §13.5).
 *
 * It is not `common/reports/ReportBuilder` on purpose: that builder types a
 * whole COLUMN (`text`, `number`, …), while an imported row is typed per
 * CELL — the same column may hold `-5` (a number cell) and `=1+1` (a
 * neutralized text cell). Styling follows the shared builder (bold header
 * with a soft fill, frozen header row).
 *
 * It streams (`stream.xlsx.WorkbookWriter`): each row is written and
 * committed as it comes, and `rows` may be a lazy iterable, so a run of up
 * to 50.000 rows (D6) never holds a full in-memory workbook model.
 */
export interface ImportReportSheet {
  name: string;
  headers: string[];
  /** Rows of cells; an iterable is consumed once, row by row. */
  rows: Iterable<ImportReportCell[]> | AsyncIterable<ImportReportCell[]>;
  widths?: number[];
}

const INVALID_SHEET_CHARS = /[*?:\\/[\]]/g;
const MAX_SHEET_NAME = 31;
const HEADER_FILL_ARGB = 'FFF1F5F9';
const HEADER_TEXT_ARGB = 'FF0F172A';
const HEADER_BORDER_ARGB = 'FFCBD5E1';
const DEFAULT_WIDTH = 18;

/** Excel-safe, unique worksheet name (31 chars, no reserved characters). */
export function importReportSheetName(name: string, taken: Set<string>): string {
  const base = (name ?? '').replace(INVALID_SHEET_CHARS, ' ').replace(/^'+|'+$/g, '').trim().slice(0, MAX_SHEET_NAME) || 'Hoja';
  let candidate = base;
  for (let n = 2; taken.has(candidate.toLowerCase()); n++) {
    const suffix = ` (${n})`;
    candidate = `${base.slice(0, MAX_SHEET_NAME - suffix.length)}${suffix}`;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

function writeCell(cell: Cell, value: ImportReportCell): void {
  switch (value.kind) {
    case 'number':
      // A real numeric cell (`t="n"`): `-5` stays the number -5.
      cell.value = value.value;
      break;
    case 'boolean':
      cell.value = value.value;
      break;
    case 'date':
      cell.value = value.value;
      cell.numFmt = 'yyyy-mm-dd';
      break;
    case 'text':
      // Always a plain string (`t="s"` / inline): ExcelJS only writes a
      // formula for `{ formula }`, never for a string that starts with `=`.
      cell.value = value.value;
      break;
    default:
      cell.value = null;
  }
}

/** Renders the sheets to an XLSX buffer (at least one sheet), streaming row by row. */
export async function buildImportReportWorkbook(sheets: readonly ImportReportSheet[]): Promise<Buffer> {
  const output = new PassThrough();
  const chunks: Buffer[] = [];
  output.on('data', (chunk: Buffer) => chunks.push(chunk));
  const done = new Promise<void>((resolve, reject) => {
    output.on('end', resolve);
    output.on('error', reject);
  });
  await writeImportReportWorkbook(output, sheets);
  await done;
  return Buffer.concat(chunks);
}

/** Rows written before waiting for `output` to take what it has. */
const DRAIN_EVERY = 500;

/** The same workbook into any stream (a file, when it is too big to hold); ends `output`. */
export async function writeImportReportWorkbook(output: Writable, sheets: readonly ImportReportSheet[]): Promise<void> {
  const workbook = new stream.xlsx.WorkbookWriter({ stream: output, useStyles: true, useSharedStrings: false });
  workbook.creator = 'Vendix';
  workbook.created = new Date();
  const taken = new Set<string>();

  for (const sheet of sheets.length > 0 ? sheets : [{ name: 'Hoja 1', headers: [], rows: [] }]) {
    const worksheet = workbook.addWorksheet(importReportSheetName(sheet.name, taken), {
      views: [{ state: 'frozen', ySplit: 1 }],
    });
    worksheet.columns = sheet.headers.map((_, index) => ({ width: sheet.widths?.[index] ?? DEFAULT_WIDTH }));

    const header = worksheet.getRow(1);
    sheet.headers.forEach((title, index) => {
      const cell = header.getCell(index + 1);
      writeCell(cell, textCell(title));
      cell.font = { bold: true, color: { argb: HEADER_TEXT_ARGB } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: HEADER_FILL_ARGB } };
      cell.border = { bottom: { style: 'thin', color: { argb: HEADER_BORDER_ARGB } } };
    });
    header.commit();

    let rowNumber = 2;
    for await (const cells of sheet.rows) {
      const row = worksheet.getRow(rowNumber++);
      cells.forEach((value, colIndex) => writeCell(row.getCell(colIndex + 1), value));
      row.commit();
      if (rowNumber % DRAIN_EVERY === 0 && output.writableNeedDrain) await once(output, 'drain');
    }
    worksheet.commit();
  }

  await workbook.commit();
}
