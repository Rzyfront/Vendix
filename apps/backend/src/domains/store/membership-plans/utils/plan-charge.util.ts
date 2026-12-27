import type { FullTaxRow } from '../../orders/utils/catalog-line-pricing.util';
import { roundMoney2 } from '../../taxes/utils/final-price.util';
import { resolveLineTotals } from '../../taxes/utils/tax-inclusive-math.util';

/** Lo que el cobro lee de un plan. */
export interface PlanTaxFields {
  price?: unknown;
  tax_category_id?: number | null;
  tax_is_inclusive?: boolean | null;
}

/** precio + impuesto = total, al centavo. */
export interface PlanCharge {
  base: number;
  tax: number;
  total: number;
  row: FullTaxRow;
}

/** Lo que muestran las pantallas y Vex. */
export interface PlanTaxBreakdown {
  name: string;
  rate_percent: number;
  is_inclusive: boolean;
  base: number;
  tax: number;
  total: number;
}

const cents = (value: number) => Math.round(value * 100);

/**
 * Cobro de un plan con impuesto. `price` es lo que se escribió en el plan: con el
 * impuesto incluido es el total, si no es la base.
 *
 * `amount` es un total escrito a mano y se respeta: es lo que paga la persona, y
 * el impuesto se saca de adentro. Si es el mismo total del plan, el reparto es el
 * del plan.
 */
export function buildPlanCharge(
  price: number,
  row: FullTaxRow,
  amount?: number | null,
): PlanCharge {
  const own = split(price, row);
  return amount == null || cents(amount) === cents(own.total)
    ? own
    : { ...split(amount, { ...row, is_inclusive: true }), row };
}

function split(price: number, row: FullTaxRow): PlanCharge {
  const resolved = resolveLineTotals(price, [row]);
  // Con el impuesto adentro el total es el precio exacto: el despeje trunca como la
  // DIAN y hay montos en los que se queda un centavo corto.
  const total = roundMoney2(row.is_inclusive ? price : resolved.total);
  const tax = roundMoney2(resolved.total_tax_amount);
  // La base sale por diferencia: la orden y el asiento cierran al centavo.
  return { base: roundMoney2(total - tax), tax, total, row };
}

export function toPlanTaxBreakdown(
  charge: PlanCharge | null,
): PlanTaxBreakdown | null {
  if (!charge) return null;
  const { base, tax, total, row } = charge;
  return {
    name: row.name,
    rate_percent: roundMoney2(row.rate * 100),
    is_inclusive: row.is_inclusive,
    base,
    tax,
    total,
  };
}
