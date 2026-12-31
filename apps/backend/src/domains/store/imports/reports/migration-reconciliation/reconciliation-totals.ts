import { Prisma } from '@prisma/client';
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
  { plans_repeat, lines, layout_ops }: { plans_repeat: boolean; lines: readonly string[]; layout_ops?: unknown },
): Record<string, string> {
  const { values, texts } = (source_totals ?? {}) as { values?: Record<string, unknown>; texts?: Record<string, unknown> };
  const fields = TOTAL_OF[target];
  // A plan that takes several rows repeats its figures: their total counts them more than once.
  if (!values || !fields || (target === 'layaway_opening' && plans_repeat) || (target === 'opening_balances' && hasBalances(column_map))) return {};
  const printed: Record<string, string> = {};
  for (const { column_index, header, field } of columnsOf(column_map)) {
    // Read as its rows: with the decimals the person said after the analysis.
    const decimal = readLayoutOps(layout_ops).find((op) => op.op === 'parse' && op.col === column_index && op.decimal);
    const written = texts?.[String(column_index)];
    const again = decimal?.op === 'parse' && decimal.decimal && typeof written === 'string' ? decimalText(written, decimal.decimal) : null;
    const value = again ?? values[String(column_index)];
    if (typeof value !== 'string' || !/^-?\d+(\.\d+)?$/.test(value)) continue;
    const line = typeof field === 'string' ? fields[field] : STOCK_TARGETS.includes(target) && STOCK_VALUE_HEADERS.includes(plain(header)) ? 'inventory_value' : undefined;
    if (!line) continue;
    const amount = line === 'inventory_units' ? new Prisma.Decimal(value).toFixed() : new Prisma.Decimal(value).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toFixed();
    if (target !== 'journal_entries') {
      printed[line] = amount;
      continue;
    }
    // The total of a book of several years is not the one of any of them.
    const years = lines.filter((key) => key.startsWith(`${line}:`));
    printed[`${line}:all`] = amount;
    if (years.length === 1) printed[years[0]] = amount;
  }
  return printed;
}
