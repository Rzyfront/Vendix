/**
 * QUI-1397 — partes de una venta en centavos y lo que guarda un reembolso sin
 * productos. Lógica pura: la comparten el desglose de ese reembolso
 * (`returned-charge-sale.util`), el cobro que lo vuelve a pagar
 * (`payment-sale-share.util`) y los lectores de contabilidad.
 */
import type { TaxBreakdownItem } from '@common/interfaces/tax-breakdown.interface';
import { fromCents, toCents } from './credit-payment-legs.util';
import type { PaymentReceivedSaleFields } from './payment-sale-share.util';

/** Clave de `refunds.gateway_response` con el `ReturnedChargeSale`. */
export const RETURNED_CHARGE_KEY = 'returned_charge';

/**
 * Clave de `refunds.gateway_response`: impuestos que un descuento quitó de los productos
 * (`DiscountedTax[]`). El IVA de la venta sigue en su período y este baja en el suyo.
 */
export const DISCOUNTED_TAXES_KEY = 'discounted_taxes';

export interface DiscountedTax {
  tax_type: string | null;
  tax_rate: number;
  tax_amount: number;
}

export function readDiscountedTaxes(gateway_response: unknown): DiscountedTax[] {
  const saved = (gateway_response as Record<string, unknown> | null | undefined)?.[
    DISCOUNTED_TAXES_KEY
  ];
  return Array.isArray(saved) ? (saved as DiscountedTax[]) : [];
}

/** Parte de la venta que lleva un monto. `subtotal` y `shipping`, sin impuesto. */
export interface ReturnedSaleParts {
  amount: number;
  subtotal: number;
  tax_amount: number;
  tax_breakdown: TaxBreakdownItem[];
  shipping: number;
  tip_amount: number;
}

/** Lo que devolvió un reembolso sin productos, para su asiento. */
export interface ReturnedChargeSale extends ReturnedSaleParts {
  payment_id: number;
  /** El pedido vuelve a deber este valor: se cobrará otra vez. */
  left_debt: boolean;
  /**
   * Al cerrar la venta: lo que ya se debía por devoluciones anteriores (sin
   * propina), que tampoco se cobrará.
   */
  uncollected?: ReturnedSaleParts;
  /**
   * Al cerrar la venta: lo que las devoluciones anteriores se llevaron de más de algún
   * concepto (un producto con más impuesto que el resto). Está incluido en las partes,
   * que por eso suman `amount + correction.amount`, y vuelve a su cuenta.
   */
  correction?: ReturnedSaleParts;
}

export function readReturnedCharge(gateway_response: unknown): ReturnedChargeSale | null {
  const saved = (gateway_response as Record<string, unknown> | null | undefined)?.[
    RETURNED_CHARGE_KEY
  ];
  return saved && typeof saved === 'object' ? (saved as ReturnedChargeSale) : null;
}

/** Centavos por concepto; los impuestos, por tipo (`tax:`). */
export type Cents = Record<string, number>;
export const UNTYPED = 'tax:';
/** Diferencia que solo puede venir de redondear cada devolución. */
export const ROUNDING_CENTS = 5;

export function centsOf(sale: PaymentReceivedSaleFields): Cents {
  const cents: Cents = {
    subtotal: toCents(sale.subtotal_amount) - toCents(sale.discount_amount),
    shipping: toCents(sale.shipping_amount),
    tip: toCents(sale.tip_amount),
  };
  const rows = sale.tax_breakdown ?? [];
  const typed = rows.reduce((sum, row) => sum + toCents(row.tax_amount), 0);
  if (rows.length && typed === toCents(sale.tax_amount)) {
    for (const row of rows) {
      const key = `${UNTYPED}${row.tax_type}`;
      cents[key] = (cents[key] ?? 0) + toCents(row.tax_amount);
    }
  } else if (toCents(sale.tax_amount) > 0) {
    cents[UNTYPED] = toCents(sale.tax_amount);
  }
  return cents;
}

/**
 * Los campos de venta de un cobro; el subtotal ya va sin descuento. El desglose va
 * aunque esté vacío: así nadie lo completa con el impuesto de la orden.
 */
const fieldsOf = ({ subtotal, tax_amount, tax_breakdown, shipping, tip_amount }: ReturnedSaleParts) => ({
  subtotal_amount: subtotal,
  discount_amount: 0,
  tax_amount,
  shipping_amount: shipping,
  tip_amount,
  tax_breakdown,
});

export const centsOfParts = (parts: ReturnedSaleParts): Cents => centsOf(fieldsOf(parts));

export const total = (cents: Cents) => Object.values(cents).reduce((sum, value) => sum + value, 0);

export function plus(a: Cents, b: Cents, sign = 1): Cents {
  return Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => [
      key,
      (a[key] ?? 0) + sign * (b[key] ?? 0),
    ]),
  );
}
export const minus = (a: Cents, b: Cents): Cents => plus(a, b, -1);

export function partsOf(cents: Cents): ReturnedSaleParts {
  const taxes = Object.entries(cents).filter(([key, value]) => key.startsWith(UNTYPED) && value > 0);
  return {
    amount: fromCents(total(cents)),
    subtotal: fromCents(cents.subtotal ?? 0),
    tax_amount: fromCents(taxes.reduce((sum, [, value]) => sum + value, 0)),
    tax_breakdown: taxes
      .filter(([key]) => key !== UNTYPED)
      .map(([key, value]) => ({
        tax_type: key.slice(UNTYPED.length) as TaxBreakdownItem['tax_type'],
        tax_amount: fromCents(value),
      })),
    shipping: fromCents(cents.shipping ?? 0),
    tip_amount: fromCents(cents.tip ?? 0),
  };
}

/** Separa lo que se devuelve de lo que se corrige (los conceptos en negativo). */
export function splitSigned(cents: Cents): { back: Cents; correction: Cents } {
  const only = (sign: number) =>
    Object.fromEntries(Object.entries(cents).map(([key, value]) => [key, Math.max(sign * value, 0)]));
  return { back: only(1), correction: only(-1) };
}

/**
 * Lo que asienta una devolución que cierra la venta, junto con lo que las anteriores
 * dejaron sin cobrar (`uncollected`). Lo uno puede compensar la corrección de lo otro.
 */
export function closingSale(
  charge: ReturnedChargeSale,
  uncollected?: ReturnedSaleParts,
): { sale: ReturnedSaleParts; correction: ReturnedSaleParts } {
  let cents = centsOfParts(charge);
  if (uncollected) cents = plus(cents, centsOfParts(uncollected));
  if (charge.correction) cents = minus(cents, centsOfParts(charge.correction));
  const { back, correction } = splitSigned(cents);
  return { sale: partsOf(back), correction: partsOf(correction) };
}

export const largest = (cents: Cents): string =>
  Object.keys(cents).reduce((a, b) => ((cents[b] ?? 0) > (cents[a] ?? 0) ? b : a), 'subtotal');

/**
 * Parte de `whole` que ocupan `value` centavos después de `prior`; Σ partes = todo.
 * El redondeo queda en el concepto más grande.
 */
export function slice(whole: Cents, prior: number, value: number): Cents {
  const base = total(whole);
  const rest = largest(whole);
  const upTo = (key: string, cents: number) =>
    base > 0 ? Math.round((whole[key] * Math.min(cents, base)) / base) : 0;
  const part = Object.fromEntries(
    Object.keys(whole)
      .filter((key) => key !== rest)
      .map((key) => [key, upTo(key, prior + value) - upTo(key, prior)]),
  );
  return { ...part, [rest]: value - total(part) };
}

export const isValid = (cents: Cents, value: number) =>
  total(cents) === value && Object.values(cents).every((part) => part >= 0);

/**
 * `value` centavos de lo que queda por devolver. Si es todo, se lleva exactamente lo
 * que queda de cada concepto. `null`: no cabe, o a un concepto ya se le devolvió de más.
 */
export function takeFrom(available: Cents, value: number): Cents | null {
  if (value <= 0) return {};
  const left = value - total(available);
  if (Math.abs(left) <= ROUNDING_CENTS) {
    const exact = { ...available };
    let rounding = left;
    for (const [key, part] of Object.entries(exact)) {
      if (part >= 0 || part < -ROUNDING_CENTS) continue;
      rounding += part;
      exact[key] = 0;
    }
    const rest = largest(exact);
    exact[rest] = (exact[rest] ?? 0) + rounding;
    return isValid(exact, value) ? exact : null;
  }
  const open = Object.fromEntries(Object.entries(available).filter(([, part]) => part > 0));
  if (left > 0 || value > total(open)) return null;
  const part = slice(open, 0, value);
  return isValid(part, value) ? part : null;
}

/**
 * Venta de un cobro que vuelve a pagar devoluciones anteriores: la misma que ellas
 * deshicieron, de la más antigua a la más reciente. `repaid`: lo que ya se volvió a
 * pagar. `null`: no alcanzan para `amount`.
 */
export function returnedSaleFields(
  charges: readonly ReturnedChargeSale[],
  repaid: number,
  amount: number,
): PaymentReceivedSaleFields | null {
  let skip = repaid;
  let left = amount;
  let sale: Cents = {};
  for (const charge of charges) {
    const whole = centsOfParts(charge);
    const size = total(whole);
    const from = Math.min(skip, size);
    skip -= from;
    const value = Math.min(left, size - from);
    if (value <= 0) continue;
    left -= value;
    sale = plus(sale, slice(whole, from, value));
  }
  return left === 0 && isValid(sale, amount) ? fieldsOf(partsOf(sale)) : null;
}
