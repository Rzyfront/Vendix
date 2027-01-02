/**
 * Reads one cell by the semantic type of its column. A cell that does not
 * fit keeps its `raw`, gets `value: null` and an `issue` (never a silent 0).
 * `source` is the value as the extractor gave it: a native number (JSON) is
 * handed to `parseMoneyCell` as a number, the same call the writer makes,
 * so `0.125` stays 0.125 instead of being re-read as «0.125» (thousands).
 * A figure rendered by SheetJS in en-US (column `decimal_separator: '.'`)
 * is turned into its number first and takes the same path; so is a figure
 * of a column whose system declares `,` as decimal (`decimal_separator: ','`,
 * D19): «320,125» is 320.125, never 320125.
 */
import type { NormalizedCell, NormalizedColumn } from './normalize.types';
import { parseMoneyCell } from '@common/money-kernel/parse-money-cell';
import {
  parseBooleanCell,
  parseDateCell,
  parseDocumentCell,
  parseNumberCell,
  parsePhoneCell,
  parseQuantityCell,
  parseRenderedNumber,
  parseCommaDecimalNumber,
  isDashZero,
  isEmailText,
  hasTwoDigitYear,
  pastCenturyDate,
} from './value-parsers';

/** Columns whose dates can only be in the past («Fecha de nacimiento»). */
function isPastOnlyDate(column: NormalizedColumn): boolean {
  return / (nacimiento|nacio|cumpleanos) /.test(` ${column.header_key} `);
}

/**
 * `today` (ISO `YYYY-MM-DD`) decides the century of a two-digit birth year;
 * the session injects it so the same file always reads the same.
 */
export function readCell(
  text: string,
  column: NormalizedColumn,
  source?: unknown,
  today: string = new Date().toISOString().slice(0, 10),
): NormalizedCell {
  const cell = readByType(text, column, source, today);
  if (typeof source === 'number' && Number.isFinite(source) && NATIVE_TYPES.has(column.semantic) && (/[.,]/.test(text) || parseNumberCell(text) !== source))
    cell.native = source;
  return cell;
}

/**
 * Columns where a number of the source is a figure. In a text or empty one it
 * still counts: the person may say later that the column is a quantity.
 */
const NATIVE_TYPES = new Set<NormalizedColumn['semantic']>([
  'money',
  'percent',
  'number',
  'integer',
  'quantity',
  'text',
  'empty',
]);

function readByType(
  text: string,
  column: NormalizedColumn,
  source: unknown,
  today: string,
): NormalizedCell {
  if (text === '') return { raw: '', value: null };
  const rendered =
    column.decimal_separator === '.'
      ? parseRenderedNumber(text)
      : column.decimal_separator === ','
        ? parseCommaDecimalNumber(text)
        : null;
  const native =
    typeof source === 'number' && Number.isFinite(source)
      ? parseMoneyCell(source)
      : rendered !== null
        ? parseMoneyCell(rendered)
        : null;

  switch (column.semantic) {
    case 'money':
    case 'percent':
    case 'number':
    case 'integer': {
      const value = native ?? (isDashZero(text) ? 0 : parseNumberCell(text));
      return value === null
        ? { raw: text, value: null, issue: 'invalid_number' }
        : { raw: text, value };
    }
    case 'quantity': {
      const parsed = parseQuantityCell(text);
      if (native !== null)
        return parsed?.unit && parsed.unit !== column.unit
          ? { raw: text, value: native, unit: parsed.unit }
          : { raw: text, value: native };
      if (isDashZero(text)) return { raw: text, value: 0 };
      if (!parsed) return { raw: text, value: null, issue: 'invalid_number' };
      const cell: NormalizedCell = { raw: text, value: parsed.value };
      if (parsed.unit && parsed.unit !== column.unit) cell.unit = parsed.unit;
      return cell;
    }
    case 'date': {
      let value = parseDateCell(text, column.date_order ?? 'dmy', true);
      // A birth date is never in the future: «1/1/28» is 1928.
      if (value !== null && isPastOnlyDate(column) && hasTwoDigitYear(text))
        value = pastCenturyDate(value, today);
      return value === null
        ? { raw: text, value: null, issue: 'invalid_date' }
        : { raw: text, value };
    }
    case 'email': {
      const value = text.toLowerCase();
      return isEmailText(value)
        ? { raw: text, value }
        : { raw: text, value: null, issue: 'invalid_email' };
    }
    case 'phone': {
      const value = parsePhoneCell(text);
      return value === null
        ? { raw: text, value: null, issue: 'invalid_phone' }
        : { raw: text, value };
    }
    case 'document': {
      const parsed = parseDocumentCell(text, column.document_kind ?? 'mixed');
      if (!parsed) return { raw: text, value: null, issue: 'invalid_document' };
      const cell: NormalizedCell = {
        raw: text,
        value: parsed.document.number,
        document: parsed.document,
      };
      if (parsed.dv_mismatch) cell.issue = 'nit_dv_mismatch';
      return cell;
    }
    case 'boolean': {
      const value = parseBooleanCell(text);
      return value === null ? { raw: text, value: text } : { raw: text, value };
    }
    case 'barcode':
    case 'account_code':
      return { raw: text, value: text.replace(/[\s.]/g, '') };
    default:
      return { raw: text, value: text };
  }
}
