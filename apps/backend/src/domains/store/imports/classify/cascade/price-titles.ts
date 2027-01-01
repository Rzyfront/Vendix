import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type { FieldSpec, ImportTargetKey } from '../../contracts/imports-contract';
import { isOtherSalary } from '../../staging/staging-layout';
import { isProductTarget } from './rule-level';

/**
 * Titles that hold the word «precio», «valor» or «costo» and may not be the one
 * of a unit as the store keeps it (QUI-1471): the person says which field it is.
 * - `total`: «Valor total», «Costo total», «Valor inventario» are of the whole row.
 * - `salary`: «Salario neto», «Salario anterior» are not the base salary of today.
 * - `tax`: «Precio con IVA», «Precio s/IVA»: whether the tax goes inside is of the store's tax, not of the file.
 */
export type PriceTitleDoubt = 'total' | 'tax' | 'salary';

/** Targets with a price or a cost per unit. */
const STOCK_TARGETS: ReadonlySet<ImportTargetKey> = new Set(['inventory_adjustments', 'org_inventory_adjustments', 'inventory_batches']);

const OF_THE_ROW = /\b(total(es)?|inventario|existencias?|stock)\b/;
const OF_ONE = /\b(unit(ari[oa])?|unidad|und|cu|c u)\b/;
const TAX = '(iva|imp(uestos?)?|inc|impoconsumo)';
/** «c/IVA» reads «c iva», and «c/u s/IVA», «cus iva»: `headerKey` glues the loose letters. */
const SAYS_TAX = new RegExp(`\\b(con|sin|mas|antes( de)?|incl\\w*|(cu)?[cs]) (el )?${TAX}\\b|\\b[cs]iva\\b|\\b${TAX} (incl\\w*|inc)\\b`);
/** «Precio + IVA»: the sign is lost in the key. */
const PLUS_TAX = /\+\s*(iva|i\.v\.a|imp|inc)/i;

/** Why a column R took for `field` of `target` is asked; `null` = it is not. */
export function priceTitleDoubt(header: string, field: Pick<FieldSpec, 'key' | 'type'> | undefined, target: ImportTargetKey): PriceTitleDoubt | null {
  if (target === 'employees') return field?.key === 'base_salary' && isOtherSalary(header) ? 'salary' : null;
  if (field?.type !== 'money' || !(isProductTarget(target) || STOCK_TARGETS.has(target))) return null;
  const title = headerKey(header);
  if (OF_THE_ROW.test(title) && !OF_ONE.test(title)) return 'total';
  // A cost is written without its tax: only the sale price depends on how the tax of the store is set.
  return !/cost/.test(field.key) && (SAYS_TAX.test(title) || PLUS_TAX.test(header)) ? 'tax' : null;
}
