/**
 * The K `format` question (§7.7, D19, D20): one closed question per doubtful
 * column, inside the same K call of its table. K only picks an operation;
 * it never returns values. The SAME builder turns a person's choice in the
 * Columnas panel into the same op (D20: without AI the partition is done by
 * hand and gives the same result). Pure.
 */
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type { CascadeFormatOp } from './cascade.types';
import type { NormalizedColumn, NormalizedRow } from '../../normalize/normalize.types';
import { unitOf } from '../../normalize/value-parsers';

export type FormatDoubtKind = 'split' | 'unit' | 'date_order' | 'decimal_separator';

/** A column the deterministic normalizer flagged as worth asking. */
export interface FormatDoubt {
  /** Column position in the normalized table. */
  index: number;
  header: string;
  kind: FormatDoubtKind;
  /** `split`: the literal separator seen in the sample (closed domain, §7.6). */
  separator?: string;
  /** `unit`: dominant unit at the end of the cells. */
  unit?: string;
}

/** Choices of each kind of doubt (closed options, §7.7). */
export const FORMAT_CHOICES: Readonly<Record<FormatDoubtKind, readonly string[]>> = {
  date_order: ['dmy', 'mdy', 'ymd'],
  decimal_separator: ['comma', 'dot'],
  split: ['split', 'keep'],
  unit: ['strip', 'keep'],
};

const TRAILING_UNIT = /\s(\d+(?:[.,]\d+)?)\s?([a-zA-Z.]{1,12})$/;

/** The words a column that names the product is written with. */
const PRODUCT_NAME_WORDS =
  /^((nombres?|nom|titulos?|productos?|articulos?|descripcion(es)?|detalles?|items?|servicios?|platos?|bebidas?|insumos?|mercancias?|materiales|material|repuestos?|medicamentos?|name|product|item|description)\b ?|(de|del|la|el|los|las|y|o|base|obligatorio|requerido|comercial|completo|completa|corta|corto|larga|largo|generico|\d+)\b ?)+$/;

/**
 * The column names the product and nothing else, so its unit is the
 * presentation («Café molido 500 g»): it stays as it comes and nothing is
 * asked (QUI-1469). Any other word is of how much there is («Contenido», «Peso
 * del producto», «Stock producto») and is still asked.
 */
function isProductName(column: NormalizedColumn): boolean {
  const key = headerKey(column.header);
  // «Largo del producto» measures it; «Descripción larga» does not.
  return PRODUCT_NAME_WORDS.test(key) && !/^(largo|corto|\d)/.test(key);
}

/** Unit most cells of the column end with («500 g» → `g`). */
function dominantUnit(index: number, rows: readonly NormalizedRow[]): string | null {
  const counts = new Map<string, number>();
  for (const row of rows.slice(0, 200)) {
    const raw = row.cells[index]?.raw ?? '';
    const match = TRAILING_UNIT.exec(raw);
    const unit = match ? unitOf(match[2]) : null;
    if (unit) counts.set(unit, (counts.get(unit) ?? 0) + 1);
  }
  let best: string | null = null;
  let max = 0;
  for (const [unit, n] of counts) if (n > max) [best, max] = [unit, n];
  return best;
}

/**
 * Doubtful columns of a table, one doubt per column (a compound cell first:
 * splitting it changes what the other doubts apply to).
 */
export function formatDoubts(
  columns: readonly NormalizedColumn[],
  rows: readonly NormalizedRow[],
): FormatDoubt[] {
  const doubts: FormatDoubt[] = [];
  for (const column of columns) {
    const base = { index: column.index, header: column.header };
    if (column.compound_separator) {
      doubts.push({ ...base, kind: 'split', separator: column.compound_separator });
    } else if (column.embedded_unit && !isProductName(column)) {
      const unit = dominantUnit(column.index, rows);
      if (unit) doubts.push({ ...base, kind: 'unit', unit });
    } else if (column.date_ambiguous) {
      doubts.push({ ...base, kind: 'date_order' });
    } else if (column.decimal_ambiguous) {
      doubts.push({ ...base, kind: 'decimal_separator' });
    }
  }
  return doubts;
}

function capitalize(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

/** Name of the new column a split creates: the word separator, or «<col> (2)». */
export function splitSecondColumn(header: string, separator: string): string {
  const word = separator.trim();
  return /^[\p{L}]+$/u.test(word) ? capitalize(word) : `${header} (2)`;
}

/**
 * The deterministic op for a choice, by K or by hand (same builder, D20).
 * `keep` and unknown choices give `null` (nothing to apply).
 */
export function formatOpForChoice(doubt: FormatDoubt, choice: string): CascadeFormatOp | null {
  const column = doubt.header;
  const column_index = doubt.index;
  switch (doubt.kind) {
    case 'date_order':
      return choice === 'dmy' || choice === 'mdy' || choice === 'ymd'
        ? { op: 'date_order', column, column_index, order: choice }
        : null;
    case 'decimal_separator':
      if (choice === 'comma') return { op: 'decimal_separator', column, column_index, separator: ',' };
      if (choice === 'dot') return { op: 'decimal_separator', column, column_index, separator: '.' };
      return null;
    case 'split':
      return choice === 'split' && doubt.separator
        ? {
            op: 'split',
            column,
            column_index,
            pattern: doubt.separator,
            into: [column, splitSecondColumn(column, doubt.separator)],
          }
        : null;
    case 'unit':
      return choice === 'strip' && doubt.unit ? { op: 'unit', column, column_index, unit: doubt.unit } : null;
  }
}

/** Criteria K reads for one doubt (static copy plus the literal separator / unit). */
export function formatCriteria(doubt: FormatDoubt): Record<string, string> {
  switch (doubt.kind) {
    case 'date_order':
      return {
        dmy: 'Las fechas van con el día primero, luego el mes y al final el año.',
        mdy: 'Las fechas van con el mes primero, luego el día y al final el año.',
        ymd: 'Las fechas van con el año primero, luego el mes y al final el día.',
      };
    case 'decimal_separator':
      return {
        comma: 'La coma separa los decimales y el punto separa los miles.',
        dot: 'El punto separa los decimales y la coma separa los miles.',
      };
    case 'split':
      return {
        split: `Cada celda trae dos datos unidos por «${(doubt.separator ?? '').trim()}»: partir la columna en dos.`,
        keep: 'Cada celda es un solo dato: no partir la columna.',
      };
    case 'unit':
      return {
        strip: `Las celdas terminan en una cantidad con su unidad (${doubt.unit}): separar la unidad del texto.`,
        keep: 'Dejar el texto como está.',
      };
  }
}

/**
 * Option labels of the `format` decision card. They name the separator /
 * unit seen in the sample, never the header: `import_decisions.options`
 * outlives the run (§4.2 rule 3, D15); the card shows the column from
 * `column_map` while it exists.
 */
export function formatOptionLabels(doubt: FormatDoubt): { value: string; label: string }[] {
  const separator = (doubt.separator ?? '').trim() || (doubt.separator ?? '');
  const labels: Record<string, string> = {
    dmy: 'Día / mes / año',
    mdy: 'Mes / día / año',
    ymd: 'Año / mes / día',
    comma: 'Coma decimal',
    dot: 'Punto decimal',
    split: `Partir en dos columnas por «${separator}»`,
    strip: `Separar la unidad (${doubt.unit ?? ''})`,
    keep: 'Dejar como está',
  };
  return FORMAT_CHOICES[doubt.kind].map((value) => ({ value, label: labels[value] }));
}
