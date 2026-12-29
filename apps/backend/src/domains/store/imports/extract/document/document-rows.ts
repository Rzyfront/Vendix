import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { headerSemantic } from '../../normalize/semantic-types';
import { isTotalLine } from '../../normalize/layout-detection';
import { cellText } from '../../normalize/value-parsers';
import type { DocumentCheckColumn, DocumentCheckRow, DocumentCheckTable } from './document-check.types';
import { documentAmount, printedAmount, tolerance } from './document-figures';
import {
  type SummaryKind,
  CARRIED,
  labelKey,
  summaryKind,
  labelFigure,
  isPayable,
  soundsLikeTotal,
  asksToPay,
  maybeDocumentTotal,
} from './document-labels';

/** What each column of a table read from a document holds, and which of its rows say a total instead of a line. */

// ─── Columns ────────────────────────────────────────────────────────────────

/** `balance`: what is left to pay of the value of the line («Valor · Saldo» of a portfolio). */
export type ColumnRole = 'balance' | 'amount' | 'value' | 'price' | 'quantity' | 'tax' | 'discount' | 'code' | 'account' | 'debit' | 'credit';

const ROLE_HEADERS: readonly [ColumnRole, RegExp][] = [
  ['debit', /^((valor|total|saldo|movimiento) )?(debitos?|debe)$/],
  ['credit', /^((valor|total|saldo|movimiento) )?(creditos?|haber)$/],
  ['account', /^((codigo|cod|numero|no) (de )?)?(la )?cuenta( (contable|puc))?$|^((codigo|cod) )?puc$|^(codigo|cod) contable$/],
  ['price', /^((precio|valor|vr|vlr|v|p|costo) ?(unitario|unidad|unit|uni|und|u)|precio|costo|unitario|vunit|vrunit)$/],
  [
    'amount',
    /^((((valor|vr|vlr|v|precio|costo|importe) )?(total|parcial|neto|importe)|(valor|vr|vlr|total|importe) bruto)( (linea|item|bruto|neto|venta|cop))?( (con|sin|mas) (iva|impuestos?)| (iva|impuestos?) incluidos?)?|sub ?total|total (de )?(la )?linea)$/,
  ],
  ['quantity', /^(cantidad(es)?|cant|cnt|qty|unidades|und|unds|existencias?|stock)$/],
  ['tax', /^((valor|vr|total|porcentaje|tarifa) )?(de )?(iva|impuestos?|inc|impoconsumo)$/],
  ['discount', /^((valor|vr|total|porcentaje) )?(de )?(descuentos?|dcto|dto)$/],
  ['code', /^(codigo|cod|referencia|ref|sku|item|no|n|numero|codigo de barras|ean)$/],
  ['value', /^(valor|vr|vlr|monto)( (cop|venta))?( (con|mas) (iva|impuestos?))?$/],
];

const ROLE_FIELDS: Readonly<Record<string, ColumnRole>> = {
  quantity: 'quantity',
  unit_cost: 'price',
  unit_price: 'price',
  amount: 'value',
  total: 'amount',
  tax_rate: 'tax',
  sku: 'code',
  debit: 'debit',
  credit: 'credit',
  account_code: 'account',
};

/**
 * Where the header says nothing: a table written by hand has the labels of
 * the module, and one read without titles has «Columna 1».
 */
const UNTITLED_ROLE_FIELDS: Readonly<Record<string, ColumnRole>> = { ...ROLE_FIELDS, base_price: 'price', cost_price: 'price', stock_quantity: 'quantity' };

export type Roles = Partial<Record<ColumnRole, DocumentCheckColumn>>;

const BALANCE_HEADER = /^((valor|vr) )?saldo( (actual|pendiente|total|final|cop|por pagar|por cobrar))?$/;

const isUntitled = (column: DocumentCheckColumn): boolean => /^(columna \d+)?$/.test(headerKey(column.header));

/** What a column holds, by its header alone. */
const headerRole = (column: DocumentCheckColumn): ColumnRole | undefined => {
  const key = headerKey(column.header.replace(/%/g, ' ').replace(/\+/g, ' mas '));
  return ROLE_HEADERS.find(([, pattern]) => pattern.test(key))?.[0];
};

/** What each column holds: by its header, and by the field it is mapped to when the header says nothing. */
export function rolesOf({ columns, rows, manual }: DocumentCheckTable): Roles {
  const roles: Roles = {};
  const byHeader = new Set<string>();
  for (const column of columns) {
    // «Código» may be the one of an account: there the person knows better.
    const role = column.field === 'account_code' ? 'account' : headerRole(column);
    if (!role) continue;
    byHeader.add(column.ref);
    // «Subtotal» next to «Total»: the last one is the total of the line. Of
    // «INC» and «IVA», the one the line loads its tax from.
    if (role === 'amount' || !roles[role] || (role === 'tax' && column.field === 'tax_rate')) roles[role] = column;
  }
  for (const column of columns) {
    const fields = manual || isUntitled(column) ? UNTITLED_ROLE_FIELDS : ROLE_FIELDS;
    const role = column.field && !byHeader.has(column.ref) ? fields[column.field] : undefined;
    if (role && !roles[role]) roles[role] = column;
  }
  roles.balance = columns.find((c) => BALANCE_HEADER.test(headerKey(c.header)));
  // «Código · Nombre · Débito · Crédito»: a journal when the codes are accounts.
  if (roles.debit && roles.credit && !roles.account && roles.code) {
    const { ref } = roles.code;
    const codes = rows.map((row) => cellText((row.values ?? row.read)[ref])).filter((text) => /^\d/.test(text));
    if (codes.length && codes.every((text) => /^[1-9]\d{3,}$/.test(text))) roles.account = roles.code;
  }
  return roles;
}

// ─── Rows of totals ─────────────────────────────────────────────────────────

export interface SummaryRow {
  kind: SummaryKind;
  amount: number;
  /** Column the amount was read in. */
  column: string;
  payable: boolean;
  bare?: boolean;
  /** «Total USD»: not known of what, so it says that it was not compared. */
  unnamed?: boolean;
  /** «Total bodega norte»: compared when the document prints no other total. */
  candidate?: boolean;
  /** «SUBTOTAL ⏎ IVA ⏎ TOTAL» in one cell, with the figures in another. */
  stack?: SummaryRow[];
}

/** A table while its rows of totals are told apart: what all of them need, worked out once. */
interface TableScan {
  table: DocumentCheckTable;
  roles: Roles;
  /** See {@link isSummaryTable}. */
  box: boolean;
  /** Last row of the table with anything in it. */
  last: DocumentCheckRow | undefined;
  /** What the other lines add up to in a column: with the edits, and as read. */
  sumOfOthers(row: DocumentCheckRow, ref: string): (number | null)[];
}

export function scanOf(table: DocumentCheckTable, roles: Roles): TableScan {
  const cellsOf = (row: DocumentCheckRow, from: 'values' | 'read') => row[from] ?? row.read;
  const lines: Partial<Record<'values' | 'read', Set<DocumentCheckRow>>> = {};
  const linesOf = (from: 'values' | 'read'): Set<DocumentCheckRow> =>
    (lines[from] ??= new Set(
      table.rows.filter((row) => !stackedTotals(table, row) && !table.columns.some((c) => summaryKind(cellText(cellsOf(row, from)[c.ref])) !== null)),
    ));
  const sums = new Map<string, { sum: number; count: number }>();
  const sumOf = (from: 'values' | 'read', ref: string): { sum: number; count: number } => {
    const key = `${from}:${ref}`;
    let found = sums.get(key);
    if (!found) {
      found = { sum: 0, count: 0 };
      for (const row of linesOf(from)) {
        const value = documentAmount(cellsOf(row, from)[ref]);
        if (value === null) continue;
        found.sum += value;
        found.count++;
      }
      sums.set(key, found);
    }
    return found;
  };
  return {
    table,
    roles,
    box: isSummaryTable(table),
    last: [...table.rows].reverse().find((row) => table.columns.some((c) => cellText((row.values ?? row.read)[c.ref]) !== '')),
    sumOfOthers: (row, ref) =>
      (['values', 'read'] as const).map((from) => {
        const { sum, count } = sumOf(from, ref);
        const own = linesOf(from).has(row) ? documentAmount(cellsOf(row, from)[ref]) : null;
        return count - (own === null ? 0 : 1) > 0 ? sum - (own ?? 0) : null;
      }),
  };
}

export const CURRENCY = /\$|\b(?:cop|pesos)\b/i;

/**
 * Whether the figure a row of totals has in `column` is money. «TOTAL | 15 |»
 * under «Cantidad» counts units, and the sum of the unit costs is not the value
 * of the goods: comparing either with the lines tells a difference that is not
 * there.
 */
function isMoneyFigure({ roles, sumOfOthers }: TableScan, row: DocumentCheckRow, column: DocumentCheckColumn): boolean {
  const amount = printedAmount((row.values ?? row.read)[column.ref]);
  const role = headerRole(column) ?? (Object.keys(roles) as ColumnRole[]).find((r) => r !== 'balance' && roles[r] === column);
  if (role === 'amount' || role === 'value' || CURRENCY.test((row.values ?? row.read)[column.ref] ?? '')) return true;
  const semantic = headerSemantic(column.header);
  if (role ? role !== 'price' : semantic !== null && semantic !== 'money') return false;
  // Its own column says what it is: the sum of what is above it, or, where the
  // lines have nothing, the place the document prints the total in.
  const sums = sumOfOthers(row, column.ref);
  if (sums.every((sum) => sum === null)) return true;
  if (sums.some((sum) => sum !== null && Math.abs(sum - (amount ?? 0)) <= tolerance(sum))) return false;
  return role === 'price' || semantic === 'money' || column === roles.balance;
}

/**
 * «SUBTOTAL ⏎ IVA ⏎ TOTAL» read in one cell, with the figures in another one or
 * next to each label. Without a figure for each label, `stack` is empty.
 */
function stackedTotals(table: DocumentCheckTable, row: DocumentCheckRow): SummaryRow | null {
  const values = row.values ?? row.read;
  const cells = table.columns.flatMap(({ ref }) => {
    const text = values[ref] ?? '';
    return /[\r\n]|<br/i.test(text) ? [{ ref, lines: text.split(/\r\n?|\n|<br\s*\/?>/i).map((line) => cellText(line)).filter(Boolean) }] : [];
  });
  const labels = cells.find(({ lines }) => lines.length > 1 && lines.every((line) => {
    const label = labelFigure(line)?.label ?? line;
    return summaryKind(label) !== null || soundsLikeTotal(label);
  }));
  if (!labels) return null;
  const beside = cells.filter((c) => c !== labels && c.lines.length === labels.lines.length && c.lines.every((line) => printedAmount(line) !== null)).pop();
  const column = beside?.ref ?? labels.ref;
  const stack = labels.lines.flatMap((line, i): SummaryRow[] => {
    const inLabel = beside ? null : labelFigure(line);
    const label = inLabel?.label ?? line;
    const amount = beside ? printedAmount(beside.lines[i]) : inLabel && !inLabel.loose ? inLabel.amount : null;
    if (amount === null) return [];
    const kind = summaryKind(label) ?? (asksToPay(label) ? 'total' : null);
    return [{ kind: kind ?? 'count', amount, column, payable: isPayable(label), ...(kind ? {} : { unnamed: true, candidate: maybeDocumentTotal(label) }) }];
  });
  return { kind: 'count', amount: 0, column, payable: false, stack };
}

/** «TOTAL | | | 1.250.000» inside the table: it says a total, it is not a line. */
export function summaryOf(scan: TableScan, row: DocumentCheckRow): SummaryRow | null {
  const { table, roles, box } = scan;
  const stacked = stackedTotals(table, row);
  if (stacked) return stacked;
  const values = row.values ?? row.read;
  const filled = table.columns.filter((c) => cellText(values[c.ref]) !== '');
  // «TOTAL | 15 und | | 1.250.000»: how many, next to the total.
  const texts = filled.filter((c) => printedAmount(values[c.ref]) === null && !/^(cop|usd|eur|\$|\d[\d.,]* ?\p{L}+\.?)$/iu.test(cellText(values[c.ref])));
  const figures = filled.filter((c) => printedAmount(values[c.ref]) !== null);
  const read = texts.map((c) => {
    const text = cellText(values[c.ref]);
    const inLabel = labelFigure(text);
    return { ref: c.ref, inLabel, label: inLabel?.label ?? text };
  });
  // «Son: un millón… | | TOTAL | 1.250.000»: the only text that names a total,
  // in a row without the quantity or the price of a line.
  const crowded = read.length > 1;
  const named = crowded ? read.filter(({ label }) => ['total', 'subtotal'].includes(summaryKind(label) ?? '')) : read;
  if (named.length !== 1) return null;
  const [{ ref: at, inLabel, label }] = named;
  const payable = isPayable(label);
  // The label itself may be under «Código».
  const blank = (role: ColumnRole): boolean => {
    const ref = roles[role]?.ref;
    return ref === undefined || ref === at || cellText(values[ref]) === '';
  };
  // Only where every line has a quantity or a price, and this row has none.
  const apart = box || ((!!roles.quantity || !!roles.price) && blank('quantity') && blank('price') && blank('code'));
  const notes = roles.code ? cellText(values[roles.code.ref]).includes(' ') : false;
  if (crowded && !((!!roles.quantity || !!roles.price) && blank('quantity') && blank('price') && (blank('code') || notes))) return null;
  let kind = summaryKind(label);
  let unnamed = false;
  // «Van», with its quantity and its price, is a vehicle.
  if (kind === 'count' && CARRIED.test(labelKey(label)) && !(blank('quantity') && blank('price'))) return null;
  if (!kind) {
    // «Total a pagar cliente» at the end of a list of expenses closes it.
    const closes = asksToPay(label) && row === scan.last && /^total\b/.test(labelKey(label));
    // «Total de la bodega»: not a line; the printed total only if there is no other.
    const partial = (apart || closes) && (figures.length > 0 || inLabel !== null) && soundsLikeTotal(label);
    if (!partial && !isTotalLine(table.columns.map((c) => cellText(values[c.ref])))) return null;
    kind = partial && asksToPay(label) ? 'total' : 'count';
    unnamed = partial && kind === 'count';
  }
  // «Transporte» may be an expense of the list, not a charge of the document.
  if (kind !== 'total' && kind !== 'subtotal' && kind !== 'count' && !apart) return null;
  const money = figures.filter((c) => box || isMoneyFigure(scan, row, c));
  const column = money.find((c) => c.ref === (roles.amount ?? roles.value)?.ref) ?? money[money.length - 1];
  const unsure = unnamed ? { unnamed, candidate: maybeDocumentTotal(label) } : {};
  if (!column && inLabel) {
    // «Bolsa 500» is a product; «Total 15», a number of something.
    if (inLabel.loose && kind !== 'total' && kind !== 'subtotal' && kind !== 'count') return null;
    return { kind: inLabel.loose ? 'count' : kind, amount: inLabel.amount, column: at, payable, bare: inLabel.bare, ...(inLabel.loose ? {} : unsure) };
  }
  if (!column) return figures.length ? { kind: 'count', amount: printedAmount(values[figures[0].ref]) as number, column: figures[0].ref, payable } : null;
  return { kind, amount: printedAmount(values[column.ref]) as number, column: column.ref, payable, ...unsure };
}

/** A line whose only text is «Total papelería»: an expense, or a total nobody recognized. */
export function mayBeTotal(table: DocumentCheckTable, row: DocumentCheckRow): boolean {
  const values = row.values ?? row.read;
  const texts = table.columns.map((c) => cellText(values[c.ref])).filter((text) => text !== '' && printedAmount(text) === null);
  const inLabel = texts.length === 1 ? labelFigure(texts[0]) : null;
  if (inLabel && soundsLikeTotal(inLabel.label)) return true;
  return texts.length === 1 && soundsLikeTotal(texts[0]) && table.columns.some((c) => printedAmount(values[c.ref]) !== null);
}

/**
 * A box with only «Subtotal», «IVA», «Total»: read as a table of its own.
 * «Transporte» and «Total» alone are a receipt of one expense.
 */
function isSummaryTable(table: DocumentCheckTable): boolean {
  let totals = 0;
  let rows = 0;
  for (const row of table.rows) {
    const values = row.values ?? row.read;
    const texts = table.columns.map((c) => cellText(values[c.ref])).filter((t) => t !== '');
    if (!texts.length) continue;
    rows++;
    const label = labelFigure(texts[0])?.label ?? texts[0];
    const kind = summaryKind(label);
    if (!kind && !soundsLikeTotal(label)) return false;
    if (kind === 'subtotal' || kind === 'tax') totals++;
  }
  return rows > 0 && totals > 0;
}
