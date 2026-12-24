import { resolveLineTotals } from '@money-kernel/tax-inclusive-math';

import type { TaxCategory } from '../../../products/interfaces';
import {
  effectiveTaxType,
  taxCategoryBlockReason,
} from '../../../products/utils/product-tax-combination.util';
import { parseTaxRateFraction } from '../../../products/utils/product-tax-inclusive.util';
import type { PlanTaxBreakdown } from '../interfaces';

const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;

/** Tarifa del impuesto como fracción (0.19). */
export const planTaxRate = (tax: TaxCategory): number =>
  parseTaxRateFraction(tax.tax_rates?.[0]?.rate ?? tax.rate);

/** Por qué un impuesto no sirve para un plan, o `null`. El backend decide. */
export function planTaxBlockReason(
  tax: TaxCategory,
  isVatBlocked: boolean,
): string | null {
  const type = effectiveTaxType(tax.tax_type);
  if (type === 'iva' && isVatBlocked) return 'requiere ser responsable de IVA';
  if (type !== 'iva' && type !== 'inc') return 'solo IVA o INC';
  if (planTaxRate(tax) <= 0) return 'sin tarifa';
  return taxCategoryBlockReason(tax, []) ? 'tiene varias tarifas' : null;
}

/**
 * Desglose cuando se cobra `amount`. Otro monto es un total escrito a mano: el
 * impuesto sale de adentro, igual que en el servidor (`buildPlanCharge`).
 */
export function planTaxForAmount(plan: PlanTaxBreakdown, amount: number): PlanTaxBreakdown {
  return round2(amount) === round2(plan.total)
    ? plan
    : previewPlanTax(amount, plan.name, plan.rate_percent / 100, true);
}

/** Vista previa de lo que se cobrará, con el mismo cálculo del servidor. */
export function previewPlanTax(
  price: number,
  name: string,
  rate: number,
  is_inclusive: boolean,
): PlanTaxBreakdown {
  const resolved = resolveLineTotals(price, [{ rate, is_inclusive }]);
  const total = round2(is_inclusive ? price : resolved.total);
  const tax = round2(resolved.total_tax_amount);
  return {
    name,
    rate_percent: round2(rate * 100),
    is_inclusive,
    base: round2(total - tax),
    tax,
    total,
  };
}
