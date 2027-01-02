import { parseMoneyCell } from '@common/money-kernel/parse-money-cell';
import { onlyDigits } from '@common/utils/nit.util';
import type {
  NormalizedCell,
  NormalizedColumn,
  NormalizedRow,
} from '../normalize/normalize.types';
import { cellText, parseQuantityCell } from '../normalize/value-parsers';
import { canonicalNumberText } from '../staging/staging-layout';

/**
 * Text of a normalized cell as `import_staging_rows.raw.cells` keeps it.
 *
 * The staging stores text and its later readers (preview, layout ops, target
 * adapters) read that text again, so it must say the same the normalizer
 * understood: «0.125» rendered by SheetJS is 0.125, never 125, and «3/4/26»
 * is an ISO date. What the normalizer could not read stays as it came, for
 * the row to show it with its error. That reading depends on the whole
 * column, so what the file says travels next to it (`file`) when it differs.
 */

/** Numeric `d/m/y` text: the only dates a `date_order` can still change. */
const NUMERIC_DATE = /^\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}\b/;

function numberText(raw: string, value: number, column: NormalizedColumn): string {
  // Plain digits read the same everywhere; codes keep their leading zeros.
  if (/^\d+$/.test(raw)) return raw;
  // The text stays, as long as it reads as the value the preview shows, when
  // nobody knows yet if «5.000» is thousands (the `format` card asks) or if
  // the figures are numbers at all: only the values look like one, the header
  // says nothing, and «01.02.003» may be the product code. The staging turns
  // it into a number once the column has a numeric field (`rowData`).
  const guessed = column.semantic === 'number' || column.semantic === 'integer';
  if ((column.decimal_ambiguous || guessed) && parseMoneyCell(raw) === value) return raw;
  return canonicalNumberText(value);
}

function dateText(raw: string, iso: string, column: NormalizedColumn): string {
  if (!column.date_ambiguous || !NUMERIC_DATE.test(raw)) return iso;
  // Same day with a four-digit year, in the order it was read: the column's
  // `date_order` op turns it into ISO and changing the order still works.
  const [year, month, day] = iso.split('-');
  if (column.date_order === 'mdy') return `${month}/${day}/${year}`;
  if (column.date_order === 'ymd') return iso;
  return `${day}/${month}/${year}`;
}

/** A number of the source, with the unit its format shows («12.375 kg» → «12.3750 kg»). */
function nativeText(cell: NormalizedCell, value: number, column: NormalizedColumn): string {
  const text = canonicalNumberText(value);
  const unit = column.semantic === 'quantity' && parseQuantityCell(cell.raw)?.unit ? /[a-záéíóú][a-záéíóú.]*$/i.exec(cell.raw) : null;
  return unit ? `${text} ${unit[0]}` : text;
}

export function stagedCellText(cell: NormalizedCell | undefined, column: NormalizedColumn): string {
  if (!cell) return '';
  if (cell.native !== undefined && !cell.issue) return nativeText(cell, cell.native, column);
  // Unread, or with its unit («500 g»): as it came. Only the field it goes
  // to knows if that unit is its own (`rowData`).
  if (cell.issue || (column.semantic === 'quantity' && parseQuantityCell(cell.raw)?.unit)) return cell.raw;
  const { value, raw } = cell;
  if (value === null) return raw;
  if (typeof value === 'number') return numberText(raw, value, column);
  if (typeof value === 'boolean') return raw;
  if (column.semantic === 'date') return dateText(raw, value, column);
  // The DV written in the cell is what tells a NIT from another document. One
  // from its own column stays there: glued to a cédula it is another number.
  const dv = cell.document?.provided_dv;
  return dv && onlyDigits(raw).endsWith(`${onlyDigits(value)}${dv}`) ? `${value}-${dv}` : value;
}

/** One text per column, in the order of `column_index`. */
export function stagedCells(row: NormalizedRow, columns: readonly NormalizedColumn[]): string[] {
  return columns.map((column) => stagedCellText(row.cells[column.index], column));
}

/** The cells and, only where they are a reading of it, the text of the file. */
export function stagedRow(
  row: NormalizedRow,
  columns: readonly NormalizedColumn[],
): { cells: string[]; file?: Record<string, string>; native?: string[]; merged?: string[] } {
  const cells = stagedCells(row, columns);
  const file: Record<string, string> = {};
  const native: string[] = [];
  const merged: string[] = [];
  columns.forEach((column, i) => {
    const raw = cellText(row.cells[column.index]?.raw);
    if (raw !== cellText(cells[i])) file[i] = raw;
    if (row.cells[column.index]?.native !== undefined) native.push(String(i));
    if (row.cells[column.index]?.merged) merged.push(String(i));
  });
  return {
    cells,
    ...(Object.keys(file).length ? { file } : {}),
    ...(native.length ? { native } : {}),
    ...(merged.length ? { merged } : {}),
  };
}
