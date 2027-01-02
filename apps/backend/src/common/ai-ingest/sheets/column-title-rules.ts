import { titleKey } from './column-mapper';

/**
 * What a column title can never be, whatever else it says and even when no
 * other column takes that field (QUI-1471). What each title IS comes from the
 * closed list of its field; the table both are tested with is
 * `imports/classify/cascade/column-titles.table-spec.ts`.
 */

/** How somebody or something is called. */
const NAME_FIELDS: ReadonlySet<string> = new Set(['name', 'product_name', 'first_name', 'last_name', 'full_name', 'legal_name']);
/** «Código del producto», «Marca», «Estado», «Tipo de cliente», «Referencia», «SKU»: something of it, not its name. */
const NOT_A_NAME = /^(codigos?|cod|marcas?|estados?|tipos?|referencias?|ref|sku)\b/;

/** What the store sells at. */
const SALE_FIELDS: ReadonlySet<string> = new Set(['base_price', 'sale_price', 'price']);
/** «Precio unitario de compra», «Valor unitario costo»: what it paid. */
const PAID_BY_THE_STORE = /\b(compras?|costos?|costes?|adquisicion|cost|purchase)\b/;

/** How many there are. */
const COUNT_FIELDS: ReadonlySet<string> = new Set(['stock_quantity', 'stock', 'initial_stock', 'quantity_on_hand', 'quantity']);
/** «Inventario valorizado», «Valor existencias», «Saldo en pesos»: money. */
const IN_MONEY = /\b(valor(es)?|vr|vlr|valorizad[oa]s?|valorad[oa]s?|precios?|costos?|costes?|importe|monto|pesos|cop)\b/;

export function neverTakes(title: string, field: string): boolean {
  const key = titleKey(title);
  if (NAME_FIELDS.has(field)) return NOT_A_NAME.test(key);
  if (SALE_FIELDS.has(field)) return PAID_BY_THE_STORE.test(key);
  return COUNT_FIELDS.has(field) && (IN_MONEY.test(key) || title.includes('$'));
}
