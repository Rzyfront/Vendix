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
 * - Values keep the type the pipeline gave them and are never re-parsed: a
 *   JS number is a numeric cell (`-5` → -5), a `Date` is a date cell, and a
 *   string is a text cell with its exact characters. The one exception is a
 *   field the target declares as `date`: the normalizer stores it as ISO
 *   `YYYY-MM-DD` (JSONB has no date type), so that exact shape is written as
 *   a date cell (§11.2 «las fechas se escriben con su tipo»). Re-parsing text
 *   would alter it (`+573001234567` → 573001234567, `-0.125` with
 *   `decimal_sep '.'` → -125, `-007` → -7): the normalizer forbids it
 *   (normalize.types.ts, «never re-parse raw»).
 * - A signed numeric literal written as text (`-5`, `+573001234567`,
 *   `-1.250,50`) is not prefixed: `parseMoneyCell` reads it as a number, so it
 *   is not a formula, and an XLSX text cell is never evaluated.
 */

/** First characters a spreadsheet may evaluate (§11.2). */
export const IMPORT_REPORT_FORMULA_TRIGGERS: readonly string[] = ['=', '+', '-', '@', '\t', '\r'];

/** A sign followed only by digits and separators: `-5`, `+3`, `-1.250,50`. */
const SIGNED_NUMBER_TEXT = /^[+-]\d[\d.,]*$/;

export type ImportReportCell =
  | { kind: 'empty' }
  | { kind: 'number'; value: number }
  | { kind: 'boolean'; value: boolean }
  | { kind: 'date'; value: Date }
  | { kind: 'text'; value: string };

/**
 * `-5`, `+573001234567`, `-1.250,50`: a signed literal `parseMoneyCell` reads
 * as a number. Only spaces around it are ignored: a tab or carriage return in
 * front (`\t-5`) is a trigger of its own, so that text is still prefixed.
 */
function isSignedNumberText(text: string): boolean {
  const trimmed = text.replace(/^ +| +$/g, '');
  return SIGNED_NUMBER_TEXT.test(trimmed) && parseMoneyCell(trimmed) !== null;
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
  if (isSignedNumberText(text)) return text;
  return `'${text}`;
}

/**
 * One value of a staged or imported row as a typed report cell: numbers as
 * numbers, dates as dates, strings as neutralized text with their exact
 * characters (never re-parsed), objects and arrays as their JSON.
 */
export function toImportReportCell(value: unknown, fieldType?: string | null): ImportReportCell {
  if (value === null || value === undefined) return { kind: 'empty' };
  if (fieldType === 'date' && typeof value === 'string') {
    const date = isoDateOnly(value);
    if (date) return { kind: 'date', value: date };
  }
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? { kind: 'number', value }
      : { kind: 'text', value: neutralizeReportText(String(value)) };
  }
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isSafeInteger(asNumber)
      ? { kind: 'number', value: asNumber }
      : { kind: 'text', value: value.toString() };
  }
  if (typeof value === 'boolean') return { kind: 'boolean', value };
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? { kind: 'empty' } : { kind: 'date', value };
  }
  if (typeof value === 'string') {
    if (value === '') return { kind: 'empty' };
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

/** `YYYY-MM-DD` exactly (the normalizer's date value) as a UTC date; `null` otherwise. */
function isoDateOnly(text: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day ? date : null;
}

/** Fixed text of the report (headers, labels): always neutralized. */
export function textCell(value: string | null | undefined): ImportReportCell {
  if (value === null || value === undefined || value === '') return { kind: 'empty' };
  return { kind: 'text', value: neutralizeReportText(value) };
}

const IMPORT_CODE_SET: ReadonlySet<string> = new Set(IMPORT_ERROR_CODES);

/**
 * Row issue codes of the adapters that mean «the referenced record does not
 * exist» (`issue('sku' | 'location' | 'price_tier', 'not_found')`). Explicit
 * list, never a name heuristic: `not_found_for_update` (the row to update
 * does not exist) is not a relation and stays `IMPORT_ROW_INVALID`.
 */
export const IMPORT_RELATION_MISSING_ISSUE_CODES: readonly string[] = ['not_found'];

/**
 * `IMPORT_*` code of a row issue (§13.5, catalog of u0-03): a code of the
 * catalog is kept; a code of `IMPORT_RELATION_MISSING_ISSUE_CODES` is
 * `IMPORT_ROW_RELATION_MISSING`; every other row issue (`required`,
 * `duplicate_in_file`, …) is `IMPORT_ROW_INVALID` and keeps its own code as
 * the detail.
 */
export function importRowErrorCode(code: unknown): ImportErrorCode {
  if (typeof code === 'string') {
    if (IMPORT_CODE_SET.has(code)) return code as ImportErrorCode;
    if (IMPORT_RELATION_MISSING_ISSUE_CODES.includes(code)) return 'IMPORT_ROW_RELATION_MISSING';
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
