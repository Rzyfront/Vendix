import { headerKey, titleKey } from '@common/ai-ingest/sheets/column-mapper';
import type { FieldSpec, ImportTargetKey } from '../../contracts/imports-contract';
import { neverTakes } from '@common/ai-ingest/sheets/column-title-rules';
import { isOtherSalary } from '../../staging/staging-layout';
import { isProductTarget } from './rule-level';
import { IMPORT_STOCK_FIELDS } from './target-labels';

/**
 * Titles that hold the word «precio», «valor» or «costo» and may not be the one
 * of a unit as the store keeps it (QUI-1471): the person says which field it is.
 * - `total`: «Valor total», «Costo total», «Valor inventario» are of the whole row.
 * - `salary`: «Salario neto», «Salario anterior» are not the base salary of today.
 * - `tax`: «Precio con IVA», «Precio s/IVA»: whether the tax goes inside is of the store's tax, not of the file.
 *   Also «Costo con IVA»: a cost is kept without it.
 * - `other`: «Precio mayorista», «Precio anterior», «Precio en dólares», «Costo flete» are not what the store
 *   sells at or pays today. Nor «Valor IVA», «Valor utilidad» or «Valor descuento», «Costo mano de obra», a figure
 *   in thousands («Precio (miles)»), or a quantity that is not the stock («Unidades por caja», «Cantidad dañada»).
 * - `pack`: «Precio por caja» and «Precio x 12» are of many units, unless the store sells by the box.
 * - `system`: «Cantidad sistema» is what the other system said, not what was counted.
 * - `rival`: «Precio 1» and «Precio 2» say the same of the field: nobody but the person knows which one is it.
 * - `unlisted`: «Precio Rappi», «Precio US$»: no field has that title in its list ({@link isListedTitle}).
 */
export type PriceTitleDoubt = 'total' | 'tax' | 'salary' | 'other' | 'pack' | 'system' | 'rival' | 'unlisted';

/** Fields with the quantity of a row. */
const COUNT_FIELDS: ReadonlySet<string> = new Set([...IMPORT_STOCK_FIELDS, 'quantity']);
/** «Cantidad sistema», «Stock teórico»: what should be there. */
const OF_THE_SYSTEM = /\b(sistema|teoric[oa]s?|esperad[oa]s?|libros?|kardex)\b/;
/** «Unidades por caja», «Cantidad dañada», «Stock mínimo»: how many, but not how many there are. */
const NOT_THE_STOCK = /\b(por|x) (cajas?|docenas?|paquetes?|bultos?|pacas?|empaques?|embalajes?)\b|\b(danad|averiad|defectuos|vencid|minim|maxim|reservad|comprometid|apartad|vendid|pedid|solicitad|faltante|transito)[oa]?s?\b/;
/** Where taking one of two alike columns loads another amount: prices, costs, salaries and quantities. */
export const isRivalField = (field: Pick<FieldSpec, 'key' | 'type'> | undefined): boolean => field?.type === 'money' || COUNT_FIELDS.has(field?.key ?? '');

/** Targets with a price or a cost per unit. */
const STOCK_TARGETS: ReadonlySet<ImportTargetKey> = new Set(['inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches']);

const OF_THE_ROW = /\b(total(es)?|inventario|existencias?|stock)\b/;
const OF_ONE = /\b(unit(ari[oa])?|unidad|und|cu|c u)\b/;
const TAX = '(iva|imp(uestos?)?|inc|impoconsumo)';
/** «c/IVA» reads «c iva», «c/u s/IVA» reads «cus iva», and «Precio IVA 19%» / «Precio (19% IVA)» include a tax rate. */
const SAYS_TAX = new RegExp(`\\b(con|sin|mas|antes( de)?|incl\\w*|(cu)?[cs]) (el )?${TAX}\\b|\\b[cs]iva\\b|\\b${TAX} (incl\\w*|inc)\\b|\\b${TAX}\\s*\\d+\\b|\\b\\d+\\s*${TAX}\\b`);
/** «Precio + IVA»: the sign is lost in the key. */
const PLUS_TAX = /\+\s*(iva|i\.v\.a|imp|inc)/i;
/** «Costo sin IVA», «Costo antes de IVA», «Costo s/IVA»: as a cost is kept. */
const WITHOUT_TAX = new RegExp(`\\b(sin|antes( de)?|(cu)?s) (el )?${TAX}\\b|\\bsiva\\b`);
/** The price for somebody else, or of another time. */
const OTHER_PRICE = /\b(mayoristas?|mayoreo|(por|x) mayor|distribuidor(es)?|minim[oa]|maxim[oa]|competencia|emplead[oa]s?)\b/;
/** In another currency, or of taking it somewhere. */
const OTHER_AMOUNT = /\b(dolar(es)?|usd|euros?|eur|fletes?|envios?|transporte|domicilios?|adicional(es)?)\b/;
/** Part of what a product costs, or what is paid whatever is sold. */
const OTHER_COST = /\b(mano de obra|fij[oa]s?|indirect[oa]s?|administrativ[oa]s?)\b/;
/** «Precio (miles)», «Costo en millones», «Precio (000)»: 25 would be $25. */
const IN_THOUSANDS = /\b(miles|millones|000)\b/;
/** Also «Precio x 12», «Precio por 24»; «x 1» is of one. */
const OF_A_PACK = /\b(cajas?|docenas?|paquetes?|bultos?|pacas?|millar(es)?|cientos?)\b|\b(x|por) ?(?!1\b)\d+\b|\b(x|por) (mil|cien)\b/;
/** «Valor IVA», «Valor utilidad», «Valor descuento»: an amount of the product that is not its price. */
const NOT_A_PRICE = /\b(iva|ico|ica|inc|ibua|icui|imp(uestos?)?|impoconsumo|consumo|retencion(es)?|retefuente|utilidad(es)?|ganancias?|margen(es)?|rentabilidad|descuentos?|dto|dcto|comision(es)?|propinas?)\b/;
const SAYS_PRICE = /\b(precios?|pvp|tarifa|price)\b/;
const BEFORE = /\b(anterior(es)?|antigu[oa]|previ[oa]|viej[oa]|antes(?! (de|del|iva|imp\w*|inc)\b))\b/;

/** Why a column R took for `field` of `target` is asked; `null` = it is not. */
export function priceTitleDoubt(header: string, field: Pick<FieldSpec, 'key' | 'type'> | undefined, target: ImportTargetKey): PriceTitleDoubt | null {
  if (field && COUNT_FIELDS.has(field.key)) {
    if (OF_THE_SYSTEM.test(headerKey(header))) return 'system';
    return (isProductTarget(target) || STOCK_TARGETS.has(target)) && NOT_THE_STOCK.test(headerKey(header)) ? 'other' : null;
  }
  if (target === 'employees') return field?.key === 'base_salary' && (isOtherSalary(header) || IN_THOUSANDS.test(headerKey(header))) ? 'salary' : null;
  if (field?.type !== 'money' || !(isProductTarget(target) || STOCK_TARGETS.has(target) || target === 'memberships')) return null;
  const title = headerKey(header);
  if (OF_THE_ROW.test(title) && !OF_ONE.test(title)) return 'total';
  const cost = /cost/.test(field.key);
  if (BEFORE.test(title) || OTHER_AMOUNT.test(title) || IN_THOUSANDS.test(title) || (cost ? OTHER_COST : OTHER_PRICE).test(title)) return 'other';
  if (OF_A_PACK.test(title)) return 'pack';
  // A cost is kept without its tax: only the one that says it has it is asked.
  if (!SAYS_TAX.test(title) && NOT_A_PRICE.test(title) && !SAYS_PRICE.test(title) && !(cost && WITHOUT_TAX.test(title))) return 'other';
  return (SAYS_TAX.test(title) || PLUS_TAX.test(header)) && !(cost && WITHOUT_TAX.test(title)) ? 'tax' : null;
}

/** Modules whose fields are only taken by a title of their list: any other one is asked. */
const CLOSED_TARGETS: ReadonlySet<ImportTargetKey> = new Set(['products', 'customers', 'suppliers', 'employees', 'inventory_adjustments']);
export const isClosedTarget = (target: ImportTargetKey): boolean => CLOSED_TARGETS.has(target);

/** Whose the row is: «Teléfono cliente», «Dirección del proveedor» are its «Teléfono» and its «Dirección». */
const OF_THE_ROW_ITSELF: Partial<Record<ImportTargetKey, RegExp>> = {
  customers: / (cliente|tercero|principal|1)$/,
  suppliers: / (proveedor|tercero|principal|1)$/,
  employees: / (empleado|trabajador|colaborador|principal|1)$/,
};

/** The title is in the list of the field: nothing else gives it a field without asking. */
export function isListedTitle(header: string, field: Pick<FieldSpec, 'type'> | undefined, synonyms: readonly string[], target: ImportTargetKey): boolean {
  const title = titleKey(header);
  const own = field?.type === 'money' ? undefined : OF_THE_ROW_ITSELF[target];
  // «Estado del cliente» is how they are with the store, not the «Estado» of their address.
  const plain = own && !/^estado\b/.test(title) ? title.replace(own, '') : title;
  return synonyms.some((synonym) => [title, plain].includes(titleKey(synonym)));
}

/** Titles of the list that give way to any other one of it: «Precio x und» next to «Precio venta», «Descripción del producto» next to «Nombre». */
const LAST_RESORT: Readonly<Record<string, RegExp>> = {
  name: /^(nombre comercial|descripcion (producto|articulo|item))$/,
  base_price: /^precio ((x|por) )?(und|unidad)$/,
};
const COUNTED = /\b(conteo|contad[oa]s?|fisic[oa]s?)\b/;
const isCounted = (title: string): boolean => COUNTED.test(titleKey(title)) && !/^(fecha|dia)\b/.test(titleKey(title));

/** Whether another column of the table goes first: what was counted, before what the system said there was. */
export function givesWay(header: string, field: string, titles: readonly string[]): boolean {
  if (COUNT_FIELDS.has(field)) return !isCounted(header) && titles.some(isCounted);
  return LAST_RESORT[field]?.test(titleKey(header)) ?? false;
}
/** The quantity is read from what was counted, and there is another one in the table. */
export const isCountUsed = (header: string, field: string | null): boolean => field !== null && COUNT_FIELDS.has(field) && isCounted(header);
export const isOtherCount = (header: string): boolean => /\b(cantidad|cant|stock|existencias?|inventario|saldo|unidades)\b/.test(titleKey(header)) && !isCounted(header) && !neverTakes(header, 'quantity');
