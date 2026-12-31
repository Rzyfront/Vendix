import { Prisma } from '@prisma/client';
import { needsColumn } from '../../adapters/products-measure';
import type { ImportTargetKey } from '../../contracts/imports-contract';
import { decimalText, readLayoutOps } from '../../staging/staging-layout';

/**
 * The «Total» row of the file, by line of the report (S26b). Pure: it reads
 * `import_tables.column_map` and `source_totals`, which say what each column is.
 */

interface MappedColumn {
  column_index?: unknown;
  header?: unknown;
  field?: unknown;
}

/** Column of each target whose total is the one of a line. */
const TOTAL_OF: Partial<Record<ImportTargetKey, Readonly<Record<string, string>>>> = {
  products: { stock_quantity: 'inventory_units' },
  inventory_adjustments: { quantity: 'inventory_units' },
  org_inventory_adjustments: { quantity: 'inventory_units' },
  inventory_batches: { quantity: 'inventory_units' },
  receivables_opening: { balance: 'receivables' },
  payables_opening: { balance: 'payables' },
  wallets_opening: { balance: 'wallets' },
  layaway_opening: { paid: 'layaway' },
  opening_balances: { debit: 'opening_debit', credit: 'opening_credit' },
  journal_entries: { debit: 'journal_debit', credit: 'journal_credit' },
};

/** Vendix loads no column with the value of the stock: its header says it. */
const STOCK_VALUE_HEADERS = ['valor total', 'valor inventario', 'valor del inventario', 'costo total', 'total costo'];
/** These say cost: the other ones give way to them. */
const COST_HEADERS = ['costo total', 'total costo'];
/** In a list with sale prices it may be what the stock sells for, not what it cost. */
const AMBIGUOUS_VALUE = 'valor total';
export const STOCK_TARGETS: readonly ImportTargetKey[] = ['products', 'inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches'];

const columnsOf = (column_map: unknown): MappedColumn[] => (Array.isArray(column_map) ? (column_map as MappedColumn[]) : []);

/** A trial balance: its debits and credits are the ones of the period, not the ones of the opening entry. */
export const hasBalances = (column_map: unknown): boolean =>
  columnsOf(column_map).some(({ field }) => field === 'final_balance' || field === 'previous_balance');

const plain = (header: unknown): string =>
  String(header ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function printedLines(
  target: ImportTargetKey,
  column_map: unknown,
  source_totals: unknown,
  { plans_repeat, lines, layout_ops, units }: {
    plans_repeat: boolean;
    lines: readonly string[];
    layout_ops?: unknown;
    /** The total of the quantities as their column was read; `null`, nobody can tell. Missing: as it was read alone. */
    units?: string | null;
  },
): Record<string, string> {
  const { values, texts } = (source_totals ?? {}) as { values?: Record<string, unknown>; texts?: Record<string, unknown> };
  const fields = TOTAL_OF[target];
  // A plan that takes several rows repeats its figures: their total counts them more than once.
  if (!values || !fields || (target === 'layaway_opening' && plans_repeat) || (target === 'opening_balances' && hasBalances(column_map))) return {};
  const printed: Record<string, string> = {};
  const stockValues: { amount: string; cost: boolean }[] = [];
  const priced = columnsOf(column_map).some(({ field }) => field === 'base_price');
  for (const { column_index, header, field } of columnsOf(column_map)) {
    // Read as its rows: with the decimals the person said after the analysis.
    const decimal = readLayoutOps(layout_ops).find((op) => op.op === 'parse' && op.col === column_index && op.decimal);
    const written = texts?.[String(column_index)];
    const again = decimal?.op === 'parse' && decimal.decimal && typeof written === 'string' ? decimalText(written, decimal.decimal) : null;
    const counted = typeof field === 'string' && fields[field] === 'inventory_units';
    const value = again ?? (counted && units !== undefined ? units : values[String(column_index)]);
    if (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value)) continue;
    const line = typeof field === 'string' ? fields[field] : STOCK_TARGETS.includes(target) && STOCK_VALUE_HEADERS.includes(plain(header)) && !(priced && plain(header) === AMBIGUOUS_VALUE) ? 'inventory_value' : undefined;
    if (!line) continue;
    const amount = line === 'inventory_units' ? new Prisma.Decimal(value).toDecimalPlaces(6, Prisma.Decimal.ROUND_HALF_UP).toFixed() : new Prisma.Decimal(value).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed();
    if (line === 'inventory_value') {
      stockValues.push({ amount, cost: COST_HEADERS.includes(plain(header)) });
      continue;
    }
    if (target !== 'journal_entries') {
      printed[line] = amount;
      continue;
    }
    // The total of a book of several years is not the one of any of them.
    const years = lines.filter((key) => key.startsWith(`${line}:`));
    printed[`${line}:all`] = amount;
    if (years.length === 1) printed[years[0]] = amount;
  }
  // Two columns that say it with different figures: nobody can tell which one is the cost.
  const costs = stockValues.some(({ cost }) => cost) ? stockValues.filter(({ cost }) => cost) : stockValues;
  if (new Set(costs.map(({ amount }) => amount)).size === 1) printed.inventory_value = costs[0].amount;
  return printed;
}

/** Text of the total of the quantities, when its separator may be read in two ways and nobody said which one it is. */
export function unitsTotalText(target: ImportTargetKey, column_map: unknown, source_totals: unknown, layout_ops: unknown): string | null {
  const entry = columnsOf(column_map).find(({ field }) => typeof field === 'string' && TOTAL_OF[target]?.[field] === 'inventory_units');
  if (!entry || readLayoutOps(layout_ops).some((op) => op.op === 'parse' && op.col === entry.column_index && op.decimal)) return null;
  const text = (source_totals as { texts?: Record<string, unknown> } | null)?.texts?.[String(entry.column_index)];
  return typeof text === 'string' && needsColumn(text) ? text : null;
}
