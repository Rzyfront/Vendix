import { Prisma } from '@prisma/client';
import type { TaxBreakdownItem } from '@common/interfaces/tax-breakdown.interface';
import {
  REFUND_TIP_KEY,
  UNBOOKED_REFUND_KEY,
} from '../../accounting/auto-entries/manual-refund-accounting.util';
import { COMPLETED_REFUNDS_NET_SELECT, isTipOnlyRefund } from '../../orders/shared/refund-cancelled-lines.util';
import {
  proportionalShippingTaxCents,
  prorateShippingTaxRefundCents,
} from '../../shipping/utils/shipping-tax.util';
import { getPaidTowardSale } from '../services/payment-validator.service';
import { customerCreditAmount, fromCents, toCents } from './credit-payment-legs.util';
import {
  type PaymentReceivedSaleFields,
  readRecognizedSale,
  resolvePaymentReceivedSaleFields,
  saleShareMatches,
  unbookedPaymentAmount,
} from './payment-sale-share.util';
import { settledPaymentAmount, type SettledPaymentRow } from './payment-settled-amount.util';

/** QUI-1397 — clave de `refunds.gateway_response` con el `ReturnedChargeSale`. */
export const RETURNED_CHARGE_KEY = 'returned_charge';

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
}

export function readReturnedCharge(gateway_response: unknown): ReturnedChargeSale | null {
  const saved = (gateway_response as Record<string, unknown> | null | undefined)?.[
    RETURNED_CHARGE_KEY
  ];
  return saved && typeof saved === 'object' ? (saved as ReturnedChargeSale) : null;
}

interface RefundRow {
  id: number;
  order_id: number;
  payment_id: number | null;
  amount: unknown;
  subtotal_refund?: unknown;
  tax_refund?: unknown;
  shipping_refund?: unknown;
  notes?: string | null;
  refund_items?: readonly unknown[] | null;
}

/**
 * ¿Devuelve un cobro sin decir qué productos, envío o propina? Los demás
 * reembolsos ya traen su desglose, también los de una cancelación.
 */
export function returnsChargeOnly(refund: Omit<RefundRow, 'id' | 'order_id' | 'amount'>): boolean {
  return (
    refund.payment_id != null &&
    !refund.refund_items?.length &&
    !refund.notes?.startsWith('Cancelación') &&
    [refund.subtotal_refund, refund.tax_refund, refund.shipping_refund].every(
      (value) => toCents(value) === 0,
    )
  );
}

/** Centavos por concepto; los impuestos, por tipo (`tax:`). */
type Cents = Record<string, number>;
const UNTYPED = 'tax:';

function centsOf(sale: PaymentReceivedSaleFields): Cents {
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

const total = (cents: Cents) => Object.values(cents).reduce((sum, value) => sum + value, 0);

function minus(a: Cents, b: Cents): Cents {
  return Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((key) => [
      key,
      (a[key] ?? 0) - (b[key] ?? 0),
    ]),
  );
}

function partsOf(cents: Cents): ReturnedSaleParts {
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

/** Parte de `whole` que ocupan `value` centavos después de `prior`; Σ partes = todo. */
function slice(whole: Cents, prior: number, value: number): Cents {
  const base = total(whole);
  const upTo = (key: string, cents: number) =>
    Math.round(((whole[key] ?? 0) * Math.min(cents, base)) / base);
  const part = Object.fromEntries(
    Object.keys(whole)
      .filter((key) => key !== 'subtotal')
      .map((key) => [key, upTo(key, prior + value) - upTo(key, prior)]),
  );
  return { ...part, subtotal: value - total(part) };
}

const isValid = (cents: Cents, value: number) =>
  total(cents) === value && Object.values(cents).every((part) => part >= 0);

/** Lo que el pedido debe y la venta que asentaría su cobro. */
export interface OwedSale {
  cents: number;
  /** `null`: sus totales no permiten repartirlo. */
  sale: Cents | null;
}

/**
 * Lo que asentaría cobrar hoy todo lo que se debe. Con la orden bloqueada, se lee
 * antes y después de completar el reembolso: la diferencia es exactamente lo que
 * se deshace ahora y volverá a asentar el próximo cobro, al centavo.
 */
export async function readOwedSale(
  tx: Prisma.TransactionClient,
  order_id: number,
): Promise<OwedSale> {
  const order = await tx.orders.findUnique({
    where: { id: order_id },
    select: {
      grand_total: true,
      tip_amount: true,
      payments: {
        select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true },
      },
      refunds: COMPLETED_REFUNDS_NET_SELECT,
    },
  });
  if (!order) return { cents: 0, sale: null };
  const cents = toCents(order.grand_total) - toCents(getPaidTowardSale(order));
  if (cents <= 0) return { cents: 0, sale: {} };
  const amount = fromCents(cents);
  const sale = await resolvePaymentReceivedSaleFields(tx, { order_id, payment_id: 0, amount });
  return { cents, sale: saleShareMatches(sale, amount) ? centsOf(sale) : null };
}

/** La venta completa de la orden, o la que reconoció el cobro si ya no tiene total. */
async function wholeSale(
  tx: Prisma.TransactionClient,
  order: { id: number; grand_total: unknown },
  payment: { amount: unknown; withheld_amount?: unknown; gateway_response: unknown } | undefined,
): Promise<Cents | null> {
  const amount = fromCents(toCents(order.grand_total));
  if (amount > 0) {
    const sale = await resolvePaymentReceivedSaleFields(
      { orders: tx.orders, payments: { findMany: async () => [] } },
      { order_id: order.id, payment_id: 0, amount },
    );
    if (saleShareMatches(sale, amount)) return centsOf(sale);
  }
  const recognized = payment
    ? readRecognizedSale(payment.gateway_response, settledPaymentAmount(payment as SettledPaymentRow))
    : null;
  const cents = recognized && centsOf(recognized);
  return cents && total(cents) > 0 ? cents : null;
}

/**
 * QUI-1397 — desglosa un reembolso sin productos recién completado, en la misma
 * transacción. `before`: `readOwedSale` de antes de completarlo.
 *
 *  - Si el pedido vuelve a deber, solo guarda el desglose de su asiento: la venta
 *    sigue siendo la misma y los reportes no la restan.
 *  - Si no, la venta se devolvió: escribe también las columnas del reembolso, como
 *    `flow/refund`, para que reportes e impuestos digan lo mismo que los libros.
 */
export async function settleReturnedCharge(
  tx: Prisma.TransactionClient,
  refund: RefundRow & { payment_id: number },
  before: OwedSale,
): Promise<ReturnedChargeSale | null> {
  const order = await tx.orders.findUnique({
    where: { id: refund.order_id },
    select: {
      id: true,
      state: true,
      payment_form: true,
      active_financial_split_id: true,
      grand_total: true,
      tip_amount: true,
      shipping_cost: true,
      shipping_tax_amount: true,
      payments: { select: { id: true, amount: true, withheld_amount: true, gateway_response: true } },
      refunds: {
        where: { state: 'completed' },
        orderBy: { id: 'asc' },
        select: {
          id: true, amount: true, payment_id: true, notes: true, gateway_response: true,
          subtotal_refund: true, tax_refund: true, shipping_refund: true,
          refund_items: { select: { id: true } },
        },
      },
    },
  });
  if (!order) return null;
  const payment = order.payments.find((row) => row.id === refund.payment_id);
  const refunded = toCents(refund.amount);
  const others = order.refunds.filter((row) => row.id !== refund.id);
  const earlierHere = others
    .filter((row) => row.payment_id === refund.payment_id)
    .reduce((sum, row) => sum + toCents(row.amount), 0);

  // Dinero que no es de la venta: el que nunca se asentó sale primero; el
  // sobrante de un crédito solo sale con el pago completo y tiene su asiento.
  const surplus =
    payment && refunded >= toCents(payment.amount) ? toCents(customerCreditAmount(payment)) : 0;
  const unbooked = payment
    ? Math.max(toCents(unbookedPaymentAmount(payment)) - earlierHere, 0)
    : 0;
  const outside = Math.min(surplus + unbooked, refunded);
  const value = refunded - outside;

  const tipOnly = isTipOnlyRefund(
    { ...(refund as Parameters<typeof isTipOnlyRefund>[0]), subtotal_refund: 0, tax_refund: 0, shipping_refund: 0 },
    order.tip_amount,
  );
  const sells = order.payment_form !== '2' && order.active_financial_split_id == null;
  const after = await readOwedSale(tx, order.id);
  const returnsToDebt = sells && value > 0 && after.cents - before.cents === value;

  let cents: Cents | null = tipOnly ? { tip: value } : null;
  if (!cents && returnsToDebt && after.sale && before.sale) {
    const difference = minus(after.sale, before.sale);
    if (isValid(difference, value)) cents = difference;
  }
  if (!cents && value > 0) {
    const whole = await wholeSale(tx, order, payment);
    if (whole) {
      const prior = others
        .filter((row) => !row.refund_items.length)
        .reduce((sum, row) => sum + toCents(row.amount), 0);
      const part = slice(whole, prior, value);
      if (isValid(part, value)) cents = part;
    }
  }
  cents ??= { subtotal: value };

  const left_debt = returnsToDebt && !['cancelled', 'refunded'].includes(order.state);
  const { tip: _tip, ...uncollected } = before.sale ?? {};
  const sale: ReturnedChargeSale = {
    ...partsOf(cents),
    payment_id: refund.payment_id,
    left_debt,
    ...(sells && !left_debt && total(uncollected) > 0 ? { uncollected: partsOf(uncollected) } : {}),
  };

  const current = order.refunds.find((row) => row.id === refund.id)?.gateway_response;
  await tx.refunds.updateMany({
    where: { id: refund.id },
    data: {
      gateway_response: {
        ...(current && typeof current === 'object' && !Array.isArray(current)
          ? (current as Prisma.JsonObject)
          : current == null
            ? {}
            : { message: current }),
        [RETURNED_CHARGE_KEY]: sale,
        [REFUND_TIP_KEY]: sale.tip_amount,
        ...(outside > 0 ? { [UNBOOKED_REFUND_KEY]: fromCents(outside) } : {}),
      } as unknown as Prisma.InputJsonObject,
    },
  });
  if (left_debt) return sale;

  // Cierra la venta: también se devolvió lo que las anteriores dejaron debiendo y
  // nadie volvió a pagar (las más recientes).
  let owed = order.state === 'refunded' ? before.cents : 0;
  const closing: { id: number; amount: number; sale: ReturnedChargeSale }[] = [];
  for (const row of [...others].reverse()) {
    const saved = readReturnedCharge(row.gateway_response);
    const amount = toCents(row.amount);
    if (!saved?.left_debt || !returnsChargeOnly(row) || amount > owed) continue;
    owed -= amount;
    closing.unshift({ id: row.id, amount, sale: saved });
  }
  const priorShipping = others.map((row) => toCents(row.shipping_refund)).filter((row) => row > 0);
  for (const row of [...closing, { id: refund.id, amount: refunded, sale }]) {
    if (toCents(row.sale.amount) <= toCents(row.sale.tip_amount)) continue;
    const columns = refundColumns(order, row.amount, row.sale, priorShipping);
    if (columns.shipping > 0) priorShipping.push(columns.shipping);
    await tx.refunds.updateMany({
      where: { id: row.id },
      data: {
        subtotal_refund: fromCents(columns.subtotal),
        tax_refund: fromCents(columns.tax),
        shipping_refund: fromCents(columns.shipping),
      },
    });
  }
  return sale;
}

/**
 * Columnas de `refunds`: el envío va con su impuesto y `tax_refund` solo lleva el de
 * los productos. Lo que nunca se asentó queda en el subtotal (`UNBOOKED_REFUND_KEY`).
 */
function refundColumns(
  order: { shipping_cost: unknown; shipping_tax_amount: unknown },
  amount: number,
  sale: ReturnedSaleParts,
  prior: number[],
): { subtotal: number; tax: number; shipping: number } {
  const cost = toCents(order.shipping_cost);
  const costTax = toCents(order.shipping_tax_amount);
  const net = toCents(sale.shipping);
  const taxOf = (gross: number) => prorateShippingTaxRefundCents(cost, costTax, prior, gross);
  let shipping = net;
  if (net > 0 && costTax > 0 && cost > costTax) {
    const guess = net + proportionalShippingTaxCents(cost - costTax, costTax, net);
    shipping = [0, 1, -1, 2, -2].map((step) => guess + step).find((gross) => gross - taxOf(gross) === net) ?? guess;
  }
  const tax = Math.max(toCents(sale.tax_amount) - (shipping - net), 0);
  return { shipping, tax, subtotal: amount - toCents(sale.tip_amount) - tax - shipping };
}
