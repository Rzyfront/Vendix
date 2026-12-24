import type { OfficialTaxRateData } from '@common/services/official-fiscal-resolver';
import { extractTypedRates } from '../../taxes/utils/final-price.util';
import { resolveLineTotals } from '../../taxes/utils/tax-inclusive-math.util';
import { resolveCatalogInclusiveDefault } from '../dto/bulk-edit-products.dto';
import { effectiveTaxType } from '../services/product-tax-combination.util';
import {
  describeProductTaxState,
  type ProductTaxState,
  sameProductTaxState,
} from '../services/product-tax-change.util';
import type {
  ProductTaxChange,
  StoreTaxCategory,
  TaxPriceEffect,
  TaxTarget,
} from './product-tax-review.types';

export interface TaxPlanProduct {
  id: number;
  name: string;
  sku: string | null;
  iva_excluded: boolean;
  fiscal_category_code: string | null;
  /** Precio base efectivo (con oferta si la tiene), antes de impuestos. */
  price: number;
  /** Alguna variante se vende con un precio distinto al base. */
  variant_prices?: boolean;
  assignments: Array<{ is_inclusive: boolean; category: StoreTaxCategory }>;
}

const isMain = (category: StoreTaxCategory) =>
  ['iva', 'inc'].includes(effectiveTaxType(category.tax_type));

/** «Excluido 0 %» como categoría de IVA: no es un exento, es un error común. */
const namedExcluded = (name: string) => /exclu/i.test(name);

/** IVA e impuesto al consumo que tiene el producto. */
export const mainTaxesOf = (product: TaxPlanProduct) =>
  product.assignments.filter((row) => isMain(row.category));

function ratesOf(category: StoreTaxCategory, store_id: number): number[] {
  return category.tax_rates
    .filter((row) => row.store_id === null || row.store_id === store_id)
    .map((row) => Number(row.rate));
}

/**
 * Tratamiento de IVA/INC que tiene hoy un producto, comparable con el de la
 * tabla: `excluido`, `iva:0.19`, `inc:0.08`, `ninguno` o `mixto`.
 */
export function currentTaxKey(product: TaxPlanProduct, store_id: number): string {
  const main = mainTaxesOf(product);
  if (!main.length) return product.iva_excluded ? 'excluido' : 'ninguno';
  if (main.length > 1) return 'mixto';
  const rates = ratesOf(main[0].category, store_id);
  if (rates.length !== 1) return 'mixto';
  const type = effectiveTaxType(main[0].category.tax_type);
  if (type === 'iva' && rates[0] === 0 && namedExcluded(main[0].category.name)) {
    return 'excluido_como_cero';
  }
  return `${type}:${rates[0]}`;
}

/** Tratamiento que propone la tabla; `null` si no se asigna al producto. */
export function officialTaxKey(tax: OfficialTaxRateData): string | null {
  if (tax.treatment === 'excluido') return 'excluido';
  if (tax.rate === null || !['iva', 'inc'].includes(tax.tax_type)) return null;
  return `${tax.tax_type}:${tax.rate}`;
}

/**
 * El cambio le baja o le quita el impuesto a un producto que hoy lo cobra: si la
 * categoría está mal, la tienda deja de declararlo sin que nadie lo note.
 */
export function lowersTax(current: string, wanted: string | null): boolean {
  const [type, rate] = current.split(':');
  if (!Number(rate) || wanted === null) return false;
  const [wantedType, wantedRate] = wanted.split(':');
  return (
    Number(wantedRate ?? 0) < Number(rate) ||
    (type === 'iva' && wantedType !== 'iva')
  );
}

/** Tarifa general: rige para todo lo que la norma no exceptúa. */
export const GENERAL_TAX_KEY = 'iva:0.19';

/** Impuesto de la tienda con ese tipo y tarifa; prefiere el que ya usa. */
export function findStoreTax(
  tax: OfficialTaxRateData,
  categories: readonly StoreTaxCategory[],
  store_id: number,
  assigned_ids: readonly number[] = [],
): StoreTaxCategory | null {
  const rate = tax.rate;
  if (rate === null) return null;
  const fits = categories.filter((category) => {
    if (category.archived_at) return false;
    if (effectiveTaxType(category.tax_type) !== tax.tax_type) return false;
    if (rate === 0 && namedExcluded(category.name)) return false;
    const rates = ratesOf(category, store_id);
    return rates.length === 1 && Math.abs(rates[0] - rate) < 1e-6;
  });
  return (
    fits.find((category) => assigned_ids.includes(category.id)) ??
    fits.find((category) => category.store_id === store_id) ??
    fits[0] ??
    null
  );
}

export function taxStateOf(product: TaxPlanProduct): ProductTaxState {
  return {
    assignments: product.assignments.map((row) => ({
      tax_category_id: row.category.id,
      name: row.category.name,
      is_inclusive: row.is_inclusive,
    })),
    iva_excluded: product.iva_excluded,
    fiscal_category_code: product.fiscal_category_code,
  };
}

/** Huella del impuesto revisado: si cambia antes de aplicar, no se escribe. */
export function taxFingerprint(state: ProductTaxState): string {
  const rows = state.assignments
    .map((row) => `${row.tax_category_id}:${row.is_inclusive ? 1 : 0}`)
    .sort();
  return [
    state.iva_excluded ? 'x' : '-',
    state.fiscal_category_code ?? '',
    ...rows,
  ].join('|');
}

const money = new Intl.NumberFormat('es-CO', {
  style: 'currency',
  currency: 'COP',
  maximumFractionDigits: 2,
  minimumFractionDigits: 0,
});

function finalPrice(price: number, rows: TaxPlanProduct['assignments']): number {
  return resolveLineTotals(
    price,
    extractTypedRates({
      product_tax_assignments: rows.map((row) => ({
        is_inclusive: row.is_inclusive,
        tax_categories: {
          tax_rates: row.category.tax_rates.map((rate) => ({
            rate: Number(rate.rate),
          })),
        },
      })),
    }),
  ).total;
}

/**
 * Lo que pasa al dejar `target` como impuesto principal. Solo reemplaza IVA y
 * consumo: cualquier otro impuesto del producto se conserva. Si el producto ya
 * tenía el impuesto incluido en el precio (o sumado), el nuevo queda igual.
 */
export function planTaxChange(
  product: TaxPlanProduct,
  target: TaxTarget,
  fiscal_category_code?: string,
): ProductTaxChange {
  const main = mainTaxesOf(product);
  const kept = product.assignments.filter((row) => !isMain(row.category));
  const next = [...kept];
  if (target.kind === 'tax') {
    next.push({
      category: target.category,
      is_inclusive:
        main.find((row) => row.category.id === target.category.id)
          ?.is_inclusive ??
        main[0]?.is_inclusive ??
        resolveCatalogInclusiveDefault(target.category),
    });
  }
  return compareTax(product, {
    ...product,
    iva_excluded: target.kind === 'excluded',
    fiscal_category_code: fiscal_category_code ?? product.fiscal_category_code,
    assignments: next,
  });
}

/** Antes, después y efecto en el precio entre dos estados del mismo producto. */
export function compareTax(
  product: TaxPlanProduct,
  next: TaxPlanProduct,
): ProductTaxChange {
  const before = taxStateOf(product);
  const after = taxStateOf(next);
  return {
    product_id: product.id,
    name: product.name,
    sku: product.sku,
    before,
    after,
    from: describeProductTaxState(before),
    to: describeProductTaxState(after),
    price: priceEffect(product, next.assignments),
    unchanged: sameProductTaxState(before, after),
  };
}

function priceEffect(
  product: TaxPlanProduct,
  next: TaxPlanProduct['assignments'],
): TaxPriceEffect {
  const before = finalPrice(product.price, product.assignments);
  const after = finalPrice(product.price, next);
  // Con precio base en cero (el precio vive en las variantes) el efecto se mide
  // sobre un precio de prueba, para no afirmar que nada cambia.
  const probe = 100000;
  const changes =
    product.price > 0
      ? Math.abs(after - before) >= 0.01
      : Math.abs(
          finalPrice(probe, next) - finalPrice(probe, product.assignments),
        ) >= 0.01;
  return {
    before,
    after,
    changes,
    text: !changes
      ? 'El precio final al cliente no cambia'
      : product.price > 0
        ? `El precio final al cliente pasa de ${money.format(before)} a ${money.format(after)}${
            product.variant_prices
              ? '; las variantes con precio propio cambian en la misma proporción'
              : ''
          }`
        : 'El precio final al cliente cambia',
  };
}

/** Lo mismo que manda el formulario del producto al guardar su impuesto. */
export function taxUpdatePayload(change: ProductTaxChange) {
  return {
    tax_category_ids: change.after.assignments.map((row) => row.tax_category_id),
    tax_inclusive_map: Object.fromEntries(
      change.after.assignments.map((row) => [
        String(row.tax_category_id),
        row.is_inclusive,
      ]),
    ) as Record<string, boolean>,
    iva_excluded: change.after.iva_excluded,
    fiscal_category_code: change.after.fiscal_category_code,
  };
}
