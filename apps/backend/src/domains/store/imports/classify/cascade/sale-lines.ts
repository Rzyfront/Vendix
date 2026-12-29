import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { SalesHistoryColumns, saleKey } from '../../archive/sales-history/sales-history-columns';
import type { CascadeTableInput, CascadeTableResult } from './cascade.types';
import { mentionsSupplier, tableNameOf } from './signatures';

/** Of what the numbers of the products have to be among the ones of the sales: a few in common may be chance. */
const MIN_SHARED = 0.5;
const PURCHASES = /compra|proveedor/i;

interface Numbered {
  columns: SalesHistoryColumns;
  /** The numbers of its rows, also without a prefix that comes apart; `null`: that row has none. */
  numbers: (string[] | null)[];
}

function numbered(table: CascadeTableInput): Numbered | null {
  if (!table.table) return null;
  const { columns: all, rows } = table.table;
  const columns = new SalesHistoryColumns(all.map((c) => c.header));
  if (!columns.hasNumber) return null;
  const numbers = rows.map((row) => {
    const number = columns.numberOf(all.map((c) => row.cells[c.index]?.raw ?? ''));
    return number && [number.key, saleKey(number.bare)];
  });
  return { columns, numbers };
}

/**
 * The sheets with the products of past sales (§18.3, u6-06): «Factura, SKU,
 * Producto, Cantidad, Precio» says nothing of when nor to whom, so on its own
 * it is asked about. Next to a sheet of the same workbook already known as
 * past sales, and with its same numbers, it is one of them. If its numbers are
 * also of purchases to suppliers, nobody decides.
 *
 * Only the sample of each sheet is compared.
 */
export function saleLineTables(tables: readonly CascadeTableInput[], results: readonly CascadeTableResult[]): Set<string> {
  const kindOf = new Map(results.map((result) => [result.table_id, result.unsupported_kind]));
  const heads = tables.filter((table) => ['historical_sales', 'purchases_history'].includes(kindOf.get(table.table_id) ?? ''));
  const found = new Set<string>();
  const numbersOf = new Map(heads.map((head) => [head, new Set(numbered(head)?.numbers.flatMap((number) => number ?? []))]));
  if (!heads.some((table) => kindOf.get(table.table_id) === 'historical_sales')) return found;
  for (const table of tables) {
    if (heads.includes(table) || !table.table) continue;
    const others = heads.filter((head) => head.source_id === table.source_id);
    if (others.length === 0) continue;
    const headers = table.table.columns.map((c) => c.header);
    if (headers.some(mentionsSupplier) || headers.some((header) => PURCHASES.test(headerKey(header))) || PURCHASES.test(table.sheet_name ?? tableNameOf(table.locator) ?? '')) continue;
    const lines = numbered(table);
    if (!lines?.columns.hasLines) continue;
    const own = lines.numbers.filter((number) => number !== null);
    // «No.» that counts the rows: 1, 2, 3…
    if (own.length === 0 || (own.length > 1 && lines.numbers.every((number, at) => number?.[0] === String(at + 1)))) continue;
    const shares = (head: CascadeTableInput): boolean => {
      const theirs = numbersOf.get(head)!;
      const distinct = new Map(own.map((number) => [number[0], number]));
      const shared = [...distinct.values()].filter((number) => number.some((key) => theirs.has(key)));
      return shared.length >= distinct.size * MIN_SHARED;
    };
    const kinds = new Set(others.filter(shares).map((head) => kindOf.get(head.table_id)));
    if (kinds.size === 1 && kinds.has('historical_sales')) found.add(table.table_id);
  }
  return found;
}
