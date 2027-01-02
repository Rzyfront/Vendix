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

/** «Valor inventario», «Costo total»: an amount of money, whose figures may look like a code. */
export const saysMoney = (title: string): boolean => IN_MONEY.test(titleKey(title)) || title.includes('$');

export function neverTakes(title: string, field: string): boolean {
  const key = titleKey(title);
  if (NAME_FIELDS.has(field)) return NOT_A_NAME.test(key);
  if (SALE_FIELDS.has(field)) return PAID_BY_THE_STORE.test(key);
  return COUNT_FIELDS.has(field) && saysMoney(title);
}

/** Where taking one of two columns loads another amount: prices, costs, salaries and quantities. */
const AMOUNT_FIELDS: ReadonlySet<string> = new Set([...SALE_FIELDS, ...COUNT_FIELDS, 'cost_price', 'unit_cost', 'base_salary', 'debit', 'credit']);
export const isAmountField = (field: string): boolean => AMOUNT_FIELDS.has(field);

/** Names that give way to any other title of their list: «Descripción del producto» next to «Nombre», «Nombre comercial» next to «Nombre». */
const LAST_RESORT: Readonly<Record<string, RegExp>> = {
  name: /^(nombre comercial|descripcion (producto|articulo|item))$/,
  first_name: /^nombre comercial$/,
};
const COUNTED = /\b(conteo|contad[oa]s?|fisic[oa]s?)\b/;
export const isCounted = (title: string): boolean => COUNTED.test(titleKey(title)) && !/^(fecha|dia)\b/.test(titleKey(title));

/** «Stock inicial» next to «Stock actual»: what there was and what there is. */
const AT_THE_START = /\binicial(es)?\b/;
const TODAY = /\b(cantidad|cant|stock|existencias?|inventario|saldo|unidades) actual(es)?\b/;
const isOfToday = (title: string): boolean => TODAY.test(titleKey(title)) && !neverTakes(title, 'quantity');

/** Whether another column of the table goes first: what was counted, before what the system said there was; what there is, before what there was. */
export function givesWay(title: string, field: string, titles: readonly string[]): boolean {
  if (COUNT_FIELDS.has(field)) {
    if (isCounted(title)) return false;
    return titles.some(isCounted) || (AT_THE_START.test(titleKey(title)) && titles.some(isOfToday));
  }
  return LAST_RESORT[field]?.test(titleKey(title)) ?? false;
}
