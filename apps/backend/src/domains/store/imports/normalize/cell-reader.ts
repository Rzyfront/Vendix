/**
 * Reads one cell by the semantic type of its column. A cell that does not
 * fit keeps its `raw`, gets `value: null` and an `issue` (never a silent 0).
 */
import type { NormalizedCell, NormalizedColumn } from './normalize.types';
import {
  parseBooleanCell,
  parseDateCell,
  parseDocumentCell,
  parseNumberCell,
  parsePhoneCell,
  parseQuantityCell,
  isEmailText,
} from './value-parsers';

export function readCell(
  text: string,
  column: NormalizedColumn,
): NormalizedCell {
  if (text === '') return { raw: '', value: null };

  switch (column.semantic) {
    case 'money':
    case 'percent':
    case 'number':
    case 'integer': {
      const value = parseNumberCell(text);
      return value === null
        ? { raw: text, value: null, issue: 'invalid_number' }
        : { raw: text, value };
    }
    case 'quantity': {
      const parsed = parseQuantityCell(text);
      if (!parsed) return { raw: text, value: null, issue: 'invalid_number' };
      const cell: NormalizedCell = { raw: text, value: parsed.value };
      if (parsed.unit && parsed.unit !== column.unit) cell.unit = parsed.unit;
      return cell;
    }
    case 'date': {
      const value = parseDateCell(text, column.date_order ?? 'dmy', true);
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
