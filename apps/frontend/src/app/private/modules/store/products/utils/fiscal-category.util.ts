import type { FiscalCategorySuggestion } from '../../../../../shared/official-fiscal/store-official-fiscal.service';
import { formatFraction } from '../../../../../shared/official-fiscal/official-fiscal.model';
import { effectiveTaxType } from './product-tax-combination.util';
import { parseTaxRateFraction } from './product-tax-inclusive.util';

/** Lo mínimo que se lee de un impuesto de la tienda. */
export interface StoreTaxLike {
  id: number;
  name?: string;
  tax_type?: string | null;
  rate?: number | string | null;
  tax_rates?: { rate?: number | string | null }[] | null;
}

/** Datos con los que se abre «Nuevo impuesto de venta». `rate` en porcentaje. */
export interface TaxPrefill {
  name: string;
  tax_type: 'iva' | 'inc';
  rate: number;
}

/**
 * Qué hacer en el producto con el impuesto que propone una categoría (QUI-1208).
 * - `ready`: se puede poner; trae cómo quedaría.
 * - `missing`: la tienda no tiene creado ese impuesto.
 * - `vat_blocked`: el comercio no es responsable de IVA, no puede cobrarlo.
 * - `informative`: no es un porcentaje que cobre la tienda (IBUA, ICUI, bolsas).
 */
export type FiscalSuggestionPlan =
  | { status: 'ready'; taxIds: number[]; excluded: boolean }
  | { status: 'missing'; prefill: TaxPrefill }
  | { status: 'vat_blocked' }
  | { status: 'informative' };

const isIva = (tax: StoreTaxLike) => effectiveTaxType(tax.tax_type) === 'iva';
const isIvaOrInc = (tax: StoreTaxLike) =>
  ['iva', 'inc'].includes(effectiveTaxType(tax.tax_type));

/** Quita de `ids` los impuestos del catálogo que cumplan `drop`. */
function without(
  ids: number[],
  catalog: readonly StoreTaxLike[],
  drop: (tax: StoreTaxLike) => boolean,
): number[] {
  const dropped = new Set(catalog.filter(drop).map((tax) => tax.id));
  return ids.filter((id) => !dropped.has(id));
}

export function withoutIva(ids: number[], catalog: readonly StoreTaxLike[]): number[] {
  return without(ids, catalog, isIva);
}

export function hasIva(ids: number[], catalog: readonly StoreTaxLike[]): boolean {
  return catalog.some((tax) => isIva(tax) && ids.includes(tax.id));
}

/**
 * Pone un impuesto recién creado desde la propuesta: si es IVA o consumo
 * reemplaza al que había, porque el producto solo admite uno de los dos.
 */
export function withCreatedTax(
  ids: number[],
  created: StoreTaxLike,
  catalog: readonly StoreTaxLike[],
): number[] {
  const kept = isIvaOrInc(created) ? without(ids, catalog, isIvaOrInc) : ids;
  return [...kept.filter((id) => id !== created.id), created.id];
}

function findStoreTax(
  catalog: readonly StoreTaxLike[],
  selected: number[],
  type: string,
  rate: number,
): StoreTaxLike | undefined {
  const matches = catalog.filter((tax) => {
    if (effectiveTaxType(tax.tax_type) !== type || (tax.tax_rates?.length ?? 0) > 1) {
      return false;
    }
    const raw = tax.rate ?? tax.tax_rates?.[0]?.rate;
    if (raw === null || raw === undefined) return false;
    // Un IVA 0 % que la tienda llamó «Excluido» no es la figura exenta.
    if (rate === 0 && /exclu/i.test(tax.name ?? '')) return false;
    return Math.abs(parseTaxRateFraction(raw) - rate) < 1e-6;
  });
  return matches.find((tax) => selected.includes(tax.id)) ?? matches[0];
}

export function planFiscalSuggestion(
  suggestion: FiscalCategorySuggestion,
  selected: number[],
  catalog: readonly StoreTaxLike[],
  vatBlocked: boolean,
): FiscalSuggestionPlan {
  const { tax_type, treatment, rate } = suggestion.tax.data;
  if (treatment === 'excluido') {
    // También quita el consumo: puede venir de una categoría elegida por error.
    return { status: 'ready', taxIds: without(selected, catalog, isIvaOrInc), excluded: true };
  }
  if ((tax_type !== 'iva' && tax_type !== 'inc') || rate === null) {
    return { status: 'informative' };
  }
  if (tax_type === 'iva' && vatBlocked) return { status: 'vat_blocked' };

  const match = findStoreTax(catalog, selected, tax_type, rate);
  if (!match) {
    const label = tax_type === 'iva' ? 'IVA' : 'Impuesto al consumo';
    return {
      status: 'missing',
      prefill: {
        name: treatment === 'exento' ? 'IVA Exento' : `${label} ${formatFraction(rate)}`,
        tax_type,
        rate: Number((rate * 100).toFixed(4)),
      },
    };
  }
  return {
    status: 'ready',
    taxIds: selected.includes(match.id)
      ? without(selected, catalog, (tax) => isIvaOrInc(tax) && tax.id !== match.id)
      : withCreatedTax(selected, match, catalog),
    excluded: false,
  };
}
