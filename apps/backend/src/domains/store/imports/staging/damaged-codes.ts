import type { FieldSpecType, ImportRowIssue } from '../contracts/imports-contract';
import { SHEET_ERROR_CODE, type FieldReading } from './staging-layout';

/** Fields that hold a code, a name or a document: «7,70123E+12» is never what somebody wrote there. */
const CODE_TYPES: readonly FieldSpecType[] = ['string', 'phone', 'document', 'reference'];

/** A long number as Excel writes it when it saves a CSV. */
const SCIENTIFIC = /^(\d)(?:[.,](\d+))?E\+(\d{2})$/i;

/** «7.701234567890E+12» → «7701234567890»; `null` when digits are missing; `undefined` when it is another text. */
export function longNumberOf(text: string): string | null | undefined {
  const parts = SCIENTIFIC.exec(text.trim());
  if (!parts) return undefined;
  const [, first, rest = '', exponent] = parts;
  return rest.length === Number(exponent) ? first + rest : null;
}

type Column = { ref: string; field: string | null; header?: string };

/** What is left of each damaged cell, by column ref. `native`: the workbook still had the whole number. */
function damagedCells(
  values: Readonly<Record<string, string>>,
  written: Readonly<Record<string, string>>,
  columns: readonly Column[],
  fields: ReadonlyMap<string, FieldReading>,
  native: readonly string[] = [],
): { column: Column; text: string; code: string | null }[] {
  return columns.flatMap((column) => {
    const type = column.field ? fields.get(column.field)?.type : undefined;
    if (!type || !CODE_TYPES.includes(type)) return [];
    const text = written[column.ref] ?? values[column.ref] ?? '';
    const code = longNumberOf(text);
    if (code === undefined) return [];
    const whole = values[column.ref] ?? '';
    return [{ column, text, code: native.includes(column.ref) && /^\d+$/.test(whole) ? whole : code }];
  });
}

/** The cells of a row with each damaged code read whole, or left empty: half a code is another product or another person. */
export function withWholeCodes(
  values: Record<string, string>,
  written: Record<string, string>,
  columns: readonly Column[],
  fields: ReadonlyMap<string, FieldReading>,
  native?: readonly string[],
): { values: Record<string, string>; written: Record<string, string> } {
  const fixed = Object.fromEntries(damagedCells(values, written, columns, fields, native).map(({ column, code }) => [column.ref, code ?? '']));
  return { values: { ...values, ...fixed }, written: { ...written, ...fixed } };
}

/** The codes Excel cut: the person writes them whole, or leaves the cell empty. */
export function damagedCodeIssues(
  values: Readonly<Record<string, string>> | null,
  written: Readonly<Record<string, string>>,
  columns: readonly Column[],
  fields: ReadonlyMap<string, FieldReading>,
  native?: readonly string[],
): ImportRowIssue[] {
  return damagedCells(values ?? {}, written, columns, fields, native).flatMap(({ column, text, code }) =>
    code === null
      ? [{
          field: column.field as string,
          code: SHEET_ERROR_CODE,
          message: `${column.header ? `«${column.header}»` : 'La celda'} dice «${text.trim()}»: Excel recortó el número y le faltan cifras. Escríbelo completo o deja la celda vacía si no lo tienes.`,
          severity: 'error' as const,
        }]
      : [],
  );
}
