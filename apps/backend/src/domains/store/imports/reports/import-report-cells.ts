import { parseMoneyCell } from '@common/money-kernel/parse-money-cell';
import { IMPORT_ERROR_CODES, type ImportErrorCode } from '../contracts/imports-contract';

/**
 * Cell rules of the importer downloads («filas con error» and «lo importado»,
 * odd/tasks/importador-universal.md §11.2 «Inyección de fórmulas al exportar»,
 * §13.5).
 *
 * - Every TEXT cell whose first visible character is `=`, `+`, `-`, `@`, a tab
 *   or a carriage return is prefixed with `'`, so no spreadsheet runs it as a
 *   formula (`=HYPERLINK(...)` → `'=HYPERLINK(...)`, `-2+3` → `'-2+3`).
 * - Numbers keep their type: a JS number is a numeric cell, and a signed
 *   numeric literal that `parseMoneyCell` reads (`-5`, `-1.250,50`) is not
 *   text but a number, so it is written as a numeric cell and never prefixed.
 *   Unsigned text (`007`, a SKU) stays text: only what could be read as a
 *   formula is converted, nothing else changes type.
 */

/** First characters a spreadsheet may evaluate (§11.2). */
export const IMPORT_REPORT_FORMULA_TRIGGERS: readonly string[] = ['=', '+', '-', '@', '\t', '\r'];

/** A sign followed only by digits and separators: `-5`, `+3`, `-1.250,50`. */
const SIGNED_NUMBER_TEXT = /^[+-]\d[\d.,]*$/;

export type ImportReportCell =
  | { kind: 'empty' }
  | { kind: 'number'; value: number }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'text'; value: string };

/** `-5`, `-1.250,50`: a signed literal `parseMoneyCell` reads as a number. */
export function signedNumberText(text: string): number | null {
  const trimmed = text.trim();
  if (!SIGNED_NUMBER_TEXT.test(trimmed)) return null;
  return parseMoneyCell(trimmed);
}

/**
 * Text cell neutralized against formula injection. A signed number literal
 * is left as it is (it is a number, not a formula); anything else that starts
 * — after leading spaces — with a trigger gets the `'` prefix.
 */
export function neutralizeReportText(text: string): string {
  if (text === '') return text;
  const first = text[0];
  const firstVisible = text.trimStart()[0];
  const risky =
    IMPORT_REPORT_FORMULA_TRIGGERS.includes(first) ||
    (firstVisible !== undefined && IMPORT_REPORT_FORMULA_TRIGGERS.includes(firstVisible));
  if (!risky) return text;
  if (signedNumberText(text) !== null) return text;
  return `'${text}`;
}

/**
 * One value of a staged or imported row as a typed report cell: numbers as
 * numbers, signed numeric literals as numbers, everything else as neutralized
 * text (objects and arrays as their JSON).
 */
export function toImportReportCell(value: unknown): ImportReportCell {
  if (value === null || value === undefined) return { kind: 'empty' };
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { kind: 'number', value } : { kind: 'text', value: String(value) };
  }
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber)
      ? { kind: 'number', value: asNumber }
      : { kind: 'text', value: value.toString() };
  }
  if (typeof value === 'boolean') return { kind: 'boolean', value };
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? { kind: 'empty' } : { kind: 'text', value: value.toISOString() };
  }
  if (typeof value === 'string') {
    if (value === '') return { kind: 'empty' };
    const signed = signedNumberText(value);
    if (signed !== null) return { kind: 'number', value: signed };
    return { kind: 'text', value: neutralizeReportText(value) };
  }
  let json: string;
  try {
    json = JSON.stringify(value) ?? '';
  } catch {
    json = '';
  }
  return json === '' ? { kind: 'empty' } : { kind: 'text', value: neutralizeReportText(json) };
}

/** Fixed text of the report (headers, labels): always neutralized. */
export function textCell(value: string | null | undefined): ImportReportCell {
  if (value === null || value === undefined || value === '') return { kind: 'empty' };
  return { kind: 'text', value: neutralizeReportText(value) };
}

const IMPORT_CODE_SET: ReadonlySet<string> = new Set(IMPORT_ERROR_CODES);

/**
 * `IMPORT_*` code of a row issue (§13.5, catalog of u0-03): a code of the
 * catalog is kept; a relation that is missing is `IMPORT_ROW_RELATION_MISSING`; every
 * other row issue (`required`, `duplicate_in_file`, …) is `IMPORT_ROW_INVALID`
 * and keeps its own code as the detail.
 */
export function importRowErrorCode(code: unknown): ImportErrorCode {
  if (typeof code === 'string') {
    if (IMPORT_CODE_SET.has(code)) return code as ImportErrorCode;
    if (/relation/i.test(code)) return 'IMPORT_ROW_RELATION_MISSING';
  }
  return 'IMPORT_ROW_INVALID';
}

/**
 * Readable place of a row (§3.5): masked file name + locator + row number,
 * built from the table (never from the `source_id` of the row_ref, which in
 * part 2 of «Dividir» points to the source of part 1).
 */
export function importRowLocation(
  fileName: string | null | undefined,
  locator: string | null | undefined,
  rowNumber: number | null | undefined,
): string {
  const parts: string[] = [];
  if (fileName) parts.push(fileName);
  if (locator) parts.push(locator);
  if (rowNumber !== null && rowNumber !== undefined && Number.isFinite(rowNumber)) parts.push(`fila ${rowNumber}`);
  return parts.join(' · ');
}

/** Row number of an opaque row_ref (`…:s1:12` → 12, `…:p3:f7` → 7); `null` if none. */
export function rowNumberOfRef(rowRef: string | null | undefined): number | null {
  if (!rowRef) return null;
  const match = /(?:^|:)f?(\d{1,9})$/.exec(rowRef);
  return match ? Number(match[1]) : null;
}
