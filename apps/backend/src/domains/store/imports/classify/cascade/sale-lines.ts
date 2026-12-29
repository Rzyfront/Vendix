import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { SalesHistoryColumns, saleKey } from '../../archive/sales-history/sales-history-columns';
import type { CascadeTableInput, CascadeTableResult } from './cascade.types';
import { isListSheet, mentionsSupplier, tableNameOf } from './signatures';

/** Of what the numbers of the products have to be among the ones of the sales: a few in common may be chance. */
const MIN_SHARED = 0.5;
const PURCHASES = /compra|proveedor/i;
/** What there is of a product today is of a list, not of what was sold. */
const ON_HAND = /\b(existencias?|exist|stock|stk|inventario|disponibles?)\b/;
/** «Productos vendidos», «Productos por factura»: a list only by its first word. */
const SOLD = /\b(vendid[oa]s?|ventas?|facturas?|facturad[oa]s?|detalles?)\b/;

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

export interface SaleLineTables {
  /** They are past sales. */
  sales: Set<string>;
  /** They may be, or a list with its rows numbered: the person says. */
  asked: Set<string>;
}

/**
 * The sheets with the products of past sales (§18.3, u6-06): «Factura, SKU,
 * Producto, Cantidad, Precio» says nothing of when nor to whom, so on its own
 * it is asked about. Next to a sheet of the same workbook already known as
 * past sales, and with its same numbers, it is one of them. If its numbers are
 * also of purchases to suppliers, nobody decides.
 *
 * A list of products next to the sales is never one of them, however its rows
 * are numbered. And «No.» may count the rows of anything: it takes a second
 * sign, a number of several rows or one with letters.
 *
 * Only the sample of each sheet is compared.
 */
export function saleLineTables(tables: readonly CascadeTableInput[], results: readonly CascadeTableResult[]): SaleLineTables {
  const kindOf = new Map(results.map((result) => [result.table_id, result.unsupported_kind]));
  const heads = tables.filter((table) => ['historical_sales', 'purchases_history'].includes(kindOf.get(table.table_id) ?? ''));
  const found: SaleLineTables = { sales: new Set(), asked: new Set() };
  const numbersOf = new Map(heads.map((head) => [head, new Set(numbered(head)?.numbers.flatMap((number) => number ?? []))]));
  if (!heads.some((table) => kindOf.get(table.table_id) === 'historical_sales')) return found;
  for (const table of tables) {
    if (heads.includes(table) || !table.table) continue;
    const others = heads.filter((head) => head.source_id === table.source_id);
    if (others.length === 0) continue;
    const headers = table.table.columns.map((c) => headerKey(c.header));
    const sheet = table.sheet_name ?? tableNameOf(table.locator) ?? '';
    if (table.table.columns.some((c) => mentionsSupplier(c.header)) || [...headers, sheet].some((name) => PURCHASES.test(name))) continue;
    if (headers.some((header) => ON_HAND.test(header)) || (isListSheet(sheet) && !SOLD.test(headerKey(sheet)))) continue;
    const lines = numbered(table);
    if (!lines?.columns.hasLines) continue;
    const own = lines.numbers.filter((number) => number !== null);
    // «No.» that counts the rows: 1, 2, 3…
    if (own.length === 0 || (own.length > 1 && lines.numbers.every((number, at) => number?.[0] === String(at + 1)))) continue;
    const distinct = new Map(own.map((number) => [number[0], number]));
    const sharedWith = (head: CascadeTableInput) => [...distinct.values()].filter((number) => number.some((key) => numbersOf.get(head)!.has(key)));
    const matching = others.filter((head) => sharedWith(head).length >= distinct.size * MIN_SHARED);
    if (matching.length === 0 || matching.some((head) => kindOf.get(head.table_id) !== 'historical_sales')) continue;
    const sure = !lines.columns.genericNumber || distinct.size < own.length || matching.some((head) => sharedWith(head).some(([key]) => /[A-Z]/.test(key)));
    (sure ? found.sales : found.asked).add(table.table_id);
  }
  return found;
}
