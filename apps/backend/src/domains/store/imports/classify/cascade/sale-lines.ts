import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { SalesHistoryColumns, isOfReturns, mentionsReturns, saleKey } from '../../archive/sales-history/sales-history-columns';
import type { CascadeTableInput, CascadeTableResult } from './cascade.types';
import { isListSheet, mentionsSupplier, tableNameOf } from './signatures';

/** Of what the numbers of the products have to be among the ones of the sales: a few in common may be chance. */
const MIN_SHARED = 0.5;
const PURCHASES = /compra|proveedor/i;
/** What there is of a product today is of a list, not of what was sold. */
const ON_HAND = /\b(existencias?|exist|stock|stk|inventario|disponibles?)\b/;
/** «Productos vendidos», «Productos por factura»: a list only by its first word. */
const SOLD = /\b(vendid[oa]s?|ventas?|facturas?|facturad[oa]s?|detalles?)\b/;
/** What only a catalogue has, or another thing than sales: next to a «No.» that may count the rows, the sheet stays where it was. */
const OTHER_THING =
  /\b(costos?|cost|categorias?|category|marcas?|brand|(codigo|cod) (de )?barras?|barcode|ean|upc|tallas?|size|colou?r(es)?|recetas?|ingredientes?|insumos?|ajustes?|conteos?|cotizacion(es)?|proformas?|presupuestos?)\b/;

interface Numbered {
  columns: SalesHistoryColumns;
  /** The numbers of its rows, also without a prefix that comes apart; `null`: that row has none. */
  numbers: (string[] | null)[];
}

/** The sample of a sheet, as it is written. */
const cellsOf = ({ table }: CascadeTableInput): string[][] => table?.rows.map((row) => table.columns.map((c) => row.cells[c.index]?.raw ?? '')) ?? [];

function numbered(table: CascadeTableInput): Numbered | null {
  if (!table.table) return null;
  const columns = new SalesHistoryColumns(table.table.columns.map((c) => c.header));
  if (!columns.hasNumber) return null;
  const numbers = cellsOf(table).map((row) => {
    const number = columns.numberOf(row);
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
 * are numbered; nor is a sheet of returns, warranties, exchanges or credit
 * notes, which has the number of the sale too. And «No.» may count the rows of
 * anything, also several times (each section, each size): with only figures it
 * is asked about, unless the sheet says it is another thing. One with letters
 * («FV-120») that is also of the sales is the number of the sale.
 *
 * Only the sample of each sheet is compared.
 */
export function saleLineTables(tables: readonly CascadeTableInput[], results: readonly CascadeTableResult[]): SaleLineTables {
  const kindOf = new Map(results.map((result) => [result.table_id, result.unsupported_kind]));
  const nameOf = (table: CascadeTableInput): string => table.sheet_name ?? tableNameOf(table.locator) ?? '';
  const heads = tables.filter((table) => {
    const kind = kindOf.get(table.table_id);
    return kind === 'purchases_history' || (kind === 'historical_sales' && !isOfReturns(nameOf(table), table.table?.columns.map((c) => c.header) ?? [], cellsOf(table)));
  });
  const found: SaleLineTables = { sales: new Set(), asked: new Set() };
  const numbersOf = new Map(heads.map((head) => [head, new Set(numbered(head)?.numbers.flatMap((number) => number ?? []))]));
  if (!heads.some((table) => kindOf.get(table.table_id) === 'historical_sales')) return found;
  for (const table of tables) {
    if (heads.includes(table) || !table.table) continue;
    const others = heads.filter((head) => head.source_id === table.source_id);
    if (others.length === 0) continue;
    const headers = table.table.columns.map((c) => headerKey(c.header));
    const sheet = nameOf(table);
    if (table.table.columns.some((c) => mentionsSupplier(c.header)) || [...headers, sheet].some((name) => PURCHASES.test(name))) continue;
    if (mentionsReturns(sheet, headers)) continue;
    if (headers.some((header) => ON_HAND.test(header)) || (isListSheet(sheet) && !SOLD.test(headerKey(sheet)))) continue;
    const lines = numbered(table);
    if (!lines?.columns.hasLines) continue;
    const own = lines.numbers.filter((number) => number !== null);
    const { genericNumber } = lines.columns;
    // «No.» that counts the rows: 1, 2, 3…
    if (own.length === 0 || (genericNumber && own.length > 1 && lines.numbers.every((number, at) => number?.[0] === String(at + 1)))) continue;
    const distinct = new Map(own.map((number) => [number[0], number]));
    const sharedWith = (head: CascadeTableInput) => [...distinct.values()].filter((number) => number.some((key) => numbersOf.get(head)!.has(key)));
    const matching = others.filter((head) => sharedWith(head).length >= distinct.size * MIN_SHARED);
    if (matching.length === 0 || matching.some((head) => kindOf.get(head.table_id) !== 'historical_sales')) continue;
    const sure = !genericNumber || matching.some((head) => sharedWith(head).some(([key]) => /[A-Z]/.test(key)));
    if (!sure && [...headers, headerKey(sheet)].some((name) => OTHER_THING.test(name))) continue;
    (sure ? found.sales : found.asked).add(table.table_id);
  }
  return found;
}
