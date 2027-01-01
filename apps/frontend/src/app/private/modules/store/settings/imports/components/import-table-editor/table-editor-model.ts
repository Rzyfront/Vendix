import { InjectionToken, type Signal, inject, signal } from '@angular/core';

import { IMPORT_REVIEW_COPY, importCellError } from '../../constants/copy/review';
import type {
  ImportReviewCell,
  ImportReviewColumns,
  ImportReviewRow,
} from '../../services/review.api';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import type { ImportRowIssue } from '../../../../../../../shared/constants/imports-contract';

/** From here on the rows are a grid; below, one card per row (ODD §14.4 «Tabla»). */
const WIDE_QUERY = '(min-width: 1024px)';

export const IMPORT_WIDE_SCREEN = new InjectionToken<Signal<boolean>>('IMPORT_WIDE_SCREEN', {
  providedIn: 'root',
  factory: () => {
    const wide = signal(true);
    if (typeof matchMedia === 'function') {
      const query = matchMedia(WIDE_QUERY);
      wide.set(query.matches);
      query.addEventListener('change', (event) => wide.set(event.matches));
    }
    return wide.asReadonly();
  },
});

/** Data that is money or an amount: aligned to the right and with its thousands in sight. */
const MONEY_FIELD = /(^|_)(price|cost|amount|salary|total|balance|debit|credit)$/;
const COUNT_FIELD = /(^|_)(quantity|stock|units|weight)$/;

export type ImportColumnKind = 'text' | 'count' | 'money';

export const importColumnKind = (field: string | null): ImportColumnKind =>
  !field ? 'text' : MONEY_FIELD.test(field) ? 'money' : COUNT_FIELD.test(field) ? 'count' : 'text';

/** A plain figure as the server writes it: «28000», «21000.5», «12.3750». Any other text is shown as it came. */
const PLAIN_FIGURE = /^(-?)(0|[1-9]\d*)(?:\.(\d+))?$/;

/**
 * Where a figure comes from, which says what exactly three decimals are:
 * - `cell`: «833.333» loads as 833333. The server writes a fourth decimal when they are decimals («833.3330»).
 * - `asked`: the person has not said yet how the column writes its decimals, so it is shown as it came.
 * - `record`: a number of a saved record or compared with one, so they are always decimals.
 */
export type ImportFigureSource = 'cell' | 'asked' | 'record';

export type ImportFigureText = (field: string | null, value: string, source: ImportFigureSource) => string;

/**
 * «28000» → «$28.000», with the symbol, its place and the separators of the store. Only
 * how it looks: every decimal stays and what is edited or sent is the value.
 */
export function injectImportFigures(): ImportFigureText {
  const currency = inject(CurrencyFormatService);
  return (field, value, source) => {
    const kind = importColumnKind(field);
    const figure = kind === 'text' ? null : PLAIN_FIGURE.exec(value.trim());
    if (!figure) return value;
    let [, , whole, decimals = ''] = figure;
    // «0.125» is never thousands.
    if (decimals.length === 3 && whole !== '0' && source !== 'record') {
      if (source === 'asked') return value;
      whole += decimals;
      decimals = '';
    }
    const style = currency.currencyFormatStyle();
    const [thousands, decimal] = style === 'comma_dot' ? [',', '.'] : [style === 'space_comma' ? '\u00a0' : '.', ','];
    decimals = decimals.replace(/0+$/, '');
    const text = whole.replace(/\B(?=(\d{3})+(?!\d))/g, thousands) + (decimals ? decimal + decimals : '');
    if (kind !== 'money') return figure[1] + text;
    const symbol = currency.currencySymbol();
    return figure[1] + (currency.currencyPosition() === 'before' ? symbol + text : text + symbol);
  };
}

/** A column of the table: one the file brings, or data taken from another cell. */
export interface ImportEditorColumn {
  ref: string;
  /** Data it goes to; `null` while nobody decided. */
  field: string | null;
  label: string;
  /** Name in the file, when it is not the same. */
  header: string | null;
  kind: ImportColumnKind;
}

export interface ImportEditorCell {
  column: ImportEditorColumn;
  value: string;
  before: string | null;
  error: string | null;
  /** «Usamos el código de barras como SKU», «Nueva: se crea al cargar». */
  note: string | null;
}

export type ImportRowTone = 'success' | 'warning' | 'error' | 'neutral' | 'info';

export interface ImportEditorRow {
  row: ImportReviewRow;
  name: string;
  cells: ImportEditorCell[];
  badge: { label: string; tone: ImportRowTone };
  /** What does not belong to a cell on screen and nobody else says. */
  issues: ImportRowIssue[];
}

export interface ImportCellsEdit {
  row: ImportReviewRow;
  cells: Record<string, string | null>;
}

/** Mapped columns and the ones waiting for an answer; what is not imported stays in «Columnas». */
export function importEditorColumns(columns: ImportReviewColumns | null, open: ReadonlySet<string>): ImportEditorColumn[] {
  if (!columns) return [];
  const labelOf = (field: string): string => columns.fields.find((entry) => entry.key === field)?.label ?? field;
  const fromFile = columns.columns
    .map((column, index) => ({ column, header: column.header || IMPORT_REVIEW_COPY.columnUnnamed(index + 1) }))
    .filter(({ column }) => column.field !== null || open.has(column.column))
    .map(({ column, header }): ImportEditorColumn => {
      const label = column.field ? labelOf(column.field) : header;
      return {
        ref: column.column,
        field: column.field,
        label,
        header: label === header ? null : header,
        kind: importColumnKind(column.field),
      };
    });
  const derived = columns.derived_columns.map(
    (column): ImportEditorColumn => ({
      ref: column.column,
      field: column.field,
      label: labelOf(column.field),
      header: null,
      kind: importColumnKind(column.field),
    }),
  );
  return [...fromFile, ...derived];
}

const isPossible = (row: ImportReviewRow): boolean =>
  row.match?.by === 'name' || row.issues.some((issue) => issue.message.startsWith('Posible repetido'));

function badgeOf(row: ImportReviewRow): ImportEditorRow['badge'] {
  const copy = IMPORT_REVIEW_COPY.status;
  if (row.excluded) return { label: copy.excluded, tone: 'neutral' };
  if (row.action === 'error') {
    return { label: row.match && row.existing_choice === 'create_separate' ? copy.needs_key : copy.error, tone: 'error' };
  }
  if (row.action === 'create') return { label: copy.create, tone: 'success' };
  if (row.action === 'update') {
    const label = row.match?.other_store ? copy.link : row.existing_choice === 'replace' ? copy.replace : copy.update;
    return { label, tone: 'info' };
  }
  if (row.match?.other_store) return { label: copy.other_store, tone: 'neutral' };
  if (row.match?.by) {
    return isPossible(row) ? { label: copy.possible, tone: 'warning' } : { label: copy.existing, tone: 'neutral' };
  }
  return { label: copy.skip, tone: 'neutral' };
}

/** «Se creará la categoría «Lácteos»» → what is created and its name. */
export function importCreatedReference(issue: ImportRowIssue): { noun: string; name: string } | null {
  const match = issue.code === 'will_create_reference' ? /^Se creará la (\S+) «(.+)»/.exec(issue.message) : null;
  return match && { noun: match[1], name: match[2] };
}

/** Names a cell creates; said in the cell, and together below the table. */
function createdNote(row: ImportReviewRow, column: ImportEditorColumn, value: string): string | null {
  if (row.excluded || !column.field) return null;
  const names = row.issues.flatMap((issue) =>
    issue.field === column.field ? (importCreatedReference(issue)?.name ?? []) : [],
  );
  if (names.length === 0) return null;
  return IMPORT_REVIEW_COPY.createdNote(names, names.length === 1 && names[0] === value.trim());
}

export function importEditorRow(row: ImportReviewRow, columns: readonly ImportEditorColumn[]): ImportEditorRow {
  const byRef = new Map(row.cells.map((cell): [string, ImportReviewCell] => [cell.column, cell]));
  const cells = columns.map((column): ImportEditorCell => {
    const cell = byRef.get(column.ref);
    return {
      column,
      value: cell?.value ?? '',
      before: cell?.before ?? null,
      error: cell?.error ? importCellError(cell.error.message) : null,
      note: cell?.derived
        ? (IMPORT_REVIEW_COPY.derived[column.field ?? ''] ?? IMPORT_REVIEW_COPY.derivedOther)
        : createdNote(row, column, cell?.value ?? ''),
    };
  });
  const shown = new Set(columns.map((column) => byRef.get(column.ref)?.error?.message));
  // Said by the note of its cell; with an error there, or without that column, the row says it.
  const noted = new Set(cells.filter((cell) => cell.note && !cell.error).map((cell) => cell.column.field));
  const named = cells.find((cell) => cell.column.field === 'name' && cell.value) ?? cells.find((cell) => cell.value);
  return {
    row,
    name: named?.value || IMPORT_REVIEW_COPY.rowName(row.row_number),
    cells,
    badge: badgeOf(row),
    issues: row.issues.filter(
      (issue) =>
        issue.code !== 'derived_key' &&
        !(importCreatedReference(issue) && (row.excluded || noted.has(issue.field ?? null))) &&
        !shown.has(issue.message) &&
        // The match says it with its link and what changes.
        !((row.match?.by || row.match?.other_store) && /^(Ya existe|Posible repetido)/.test(issue.message)),
    ),
  };
}

/**
 * Cells of a card: the ones to fix, then the ones that change, then the first
 * ones. They are 3, and more only when another one has something to say: what
 * its error or its note says is not said anywhere else on the card.
 */
export function importCardCells(row: ImportEditorRow): ImportEditorCell[] {
  const weight = (cell: ImportEditorCell): number => (cell.error ? 0 : cell.before !== null ? 1 : cell.note ? 2 : 3);
  return row.cells
    .filter((cell) => cell.error || cell.note || cell.value !== row.name)
    .sort((a, b) => weight(a) - weight(b))
    .filter((cell, index) => index < 3 || !!cell.error || !!cell.note);
}
