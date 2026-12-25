import { Prisma } from '@prisma/client';
import { buildTaxBreakdown, scaleBreakdownToTotal } from '@common/interfaces/tax-breakdown.interface';
import {
  REFUND_TIP_KEY,
  UNBOOKED_REFUND_KEY,
} from '../../accounting/auto-entries/manual-refund-accounting.util';
import {
  COMPLETED_REFUNDS_NET_SELECT,
  isShippingOnlyRefund,
  isTipOnlyRefund,
} from '../../orders/shared/refund-cancelled-lines.util';
import {
  proportionalShippingTaxCents,
  prorateShippingTaxRefundCents,
} from '../../shipping/utils/shipping-tax.util';
import { getPaidTowardSale } from '../services/payment-validator.service';
import { customerCreditAmount, fromCents, toCents } from './credit-payment-legs.util';
import {
  readRecognizedSale,
  resolvePaymentReceivedSaleFields,
  saleShareMatches,
  unbookedPaymentAmount,
} from './payment-sale-share.util';
import { settledPaymentAmount, type SettledPaymentRow } from './payment-settled-amount.util';
import {
  type Cents,
  RETURNED_CHARGE_KEY,
  type ReturnedChargeSale,
  type ReturnedSaleParts,
  UNTYPED,
  centsOf,
  centsOfParts,
  isValid,
  minus,
  partsOf,
  plus,
  readReturnedCharge,
  slice,
  takeFrom,
  total,
} from './returned-charge-parts.util';

export { type ReturnedChargeSale, readReturnedCharge } from './returned-charge-parts.util';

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

/** La venta completa de la orden, como está hoy. `null`: ya no tiene total. */
async function orderSale(
  tx: Prisma.TransactionClient,
  order: { id: number; grand_total: unknown },
): Promise<Cents | null> {
  const amount = fromCents(toCents(order.grand_total));
  if (amount <= 0) return null;
  const sale = await resolvePaymentReceivedSaleFields(
    { orders: tx.orders, payments: { findMany: async () => [] } },
    { order_id: order.id, payment_id: 0, amount },
  );
  return saleShareMatches(sale, amount) ? centsOf(sale) : null;
}

const SETTLE_SELECT = {
  id: true,
  state: true,
  payment_form: true,
  active_financial_split_id: true,
  grand_total: true,
  tax_amount: true,
  tip_amount: true,
  shipping_cost: true,
  shipping_tax_amount: true,
  shipping_tax_type: true,
  order_items: { select: { order_item_taxes: { select: { tax_amount: true } } } },
  payments: {
    select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true },
  },
  refunds: {
    where: { state: 'completed' },
    orderBy: { id: 'asc' },
    select: {
      id: true, state: true, amount: true, payment_id: true, notes: true, gateway_response: true,
      subtotal_refund: true, tax_refund: true, shipping_refund: true,
      refund_items: {
        select: {
          refund_amount: true,
          tax_amount: true,
          order_items: {
            select: {
              cancelled_at: true,
              order_item_taxes: { select: { tax_type: true, tax_amount: true } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.ordersSelect;
type SettledOrder = Prisma.ordersGetPayload<{ select: typeof SETTLE_SELECT }>;
type SettledRefund = SettledOrder['refunds'][number];

/** Un reembolso de productos quitados antes de entregar: ya no están en el total. */
const leftOrder = (row: SettledRefund) => {
  const items = row.refund_items.filter((item) => item.order_items?.cancelled_at);
  const sum = (key: 'refund_amount' | 'tax_amount') =>
    items.reduce((acc, item) => acc + toCents(item[key]), 0);
  return { amount: sum('refund_amount'), tax: sum('tax_amount') };
};

/** Lo que un reembolso con desglose se llevó de la venta que hoy tiene la orden. */
function partsOfRow(
  order: SettledOrder,
  row: SettledRefund,
  whole: Cents,
  priorShipping: readonly number[],
): Cents {
  const gone = leftOrder(row);
  const tax = toCents(row.tax_refund) - gone.tax;
  const shipping = toCents(row.shipping_refund);
  const shippingTax = prorateShippingTaxRefundCents(
    toCents(order.shipping_cost), toCents(order.shipping_tax_amount), priorShipping, shipping,
  );
  const untyped = UNTYPED in whole;
  let typed: Cents = {};
  for (const item of row.refund_items) {
    if (untyped || item.order_items?.cancelled_at) continue;
    const taxes = scaleBreakdownToTotal(
      buildTaxBreakdown(item.order_items?.order_item_taxes ?? []),
      Number(item.tax_amount ?? 0),
    );
    typed = taxes.reduce(
      (acc, { tax_type, tax_amount }) => plus(acc, { [`${UNTYPED}${tax_type}`]: toCents(tax_amount) }),
      typed,
    );
  }
  // Sin líneas (una cancelación) o sin su impuesto: en la proporción de la venta.
  if (total(typed) === 0) {
    typed = Object.fromEntries(Object.entries(whole).filter(([key]) => key.startsWith(UNTYPED)));
  }
  const productTax: Cents =
    tax <= 0
      ? {}
      : untyped || total(typed) === 0
        ? { [UNTYPED]: tax }
        : slice(typed, 0, tax);
  return [
    productTax,
    shippingTax > 0
      ? { [untyped ? UNTYPED : `${UNTYPED}${order.shipping_tax_type ?? 'iva'}`]: shippingTax }
      : {},
  ].reduce((acc, part) => plus(acc, part), {
    subtotal: toCents(row.subtotal_refund) - (gone.amount - gone.tax),
    shipping: shipping - shippingTax,
    tip: Math.max(
      toCents(row.amount) - toCents(row.subtotal_refund) - toCents(row.tax_refund) - shipping,
      0,
    ),
  });
}

/**
 * Lo que queda por devolver de cada concepto: la venta, menos lo que se llevaron los
 * reembolsos de productos, envío o propina, menos lo que el pedido ya debe (`owed`).
 * Sin saldo propio (a crédito o cuenta dividida) nada se cobra otra vez: cuenta cada
 * devolución anterior.
 */
function leftToReturn(
  order: SettledOrder,
  others: readonly SettledRefund[],
  whole: Cents,
  owed: Cents | null,
): Cents {
  const priorShipping: number[] = [];
  let left = owed ? minus(whole, owed) : whole;
  for (const row of others) {
    const itemized =
      row.refund_items.length > 0 ||
      isShippingOnlyRefund(row) ||
      isTipOnlyRefund(row, order.tip_amount);
    if (itemized || !owed) {
      const saved = readReturnedCharge(row.gateway_response);
      const parts = saved
        ? centsOfParts(saved)
        : itemized || !returnsChargeOnly(row)
          ? partsOfRow(order, row, whole, priorShipping)
          : slice(whole, 0, toCents(row.amount));
      left = minus(left, parts);
    }
    if (toCents(row.shipping_refund) > 0) priorShipping.push(toCents(row.shipping_refund));
  }
  return left;
}

/**
 * QUI-1397 — desglosa un reembolso sin productos recién completado, en la misma
 * transacción. `before`: `readOwedSale` de antes de completarlo.
 *
 *  - Si el pedido vuelve a deber, solo guarda el desglose de su asiento: la venta
 *    sigue siendo la misma y los reportes no la restan.
 *  - Si no, la venta se devolvió: escribe también las columnas del reembolso, como
 *    `flow/refund`, para que reportes e impuestos digan lo mismo que los libros.
 *
 * `null`: no se sabe qué impuesto devolvió. No se inventa: su asiento queda por revisar.
 */
export async function settleReturnedCharge(
  tx: Prisma.TransactionClient,
  refund: RefundRow & { payment_id: number },
  before: OwedSale,
): Promise<ReturnedChargeSale | null> {
  const order = await tx.orders.findUnique({
    where: { id: refund.order_id },
    select: SETTLE_SELECT,
  });
  if (!order) return null;
  const payment = order.payments.find((row) => row.id === refund.payment_id);
  const refunded = toCents(refund.amount);
  const others = order.refunds.filter((row) => row.id !== refund.id);
  const sameCharge = others.filter((row) => row.payment_id === refund.payment_id);
  const earlierHere = sameCharge.reduce((sum, row) => sum + toCents(row.amount), 0);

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
  const closed = ['cancelled', 'refunded'].includes(order.state);
  const after = await readOwedSale(tx, order.id);
  const left_debt = sells && value > 0 && !closed && after.cents - before.cents === value;

  const whole = await orderSale(tx, order);
  let available: Cents | null = null;
  if (whole) {
    available = leftToReturn(order, others, whole, sells ? before.sale : null);
  } else if (payment) {
    // La orden ya no tiene total: cuenta la venta que reconoció este cobro.
    const own = readRecognizedSale(
      payment.gateway_response,
      settledPaymentAmount(payment as SettledPaymentRow),
    );
    if (own) available = leftToReturn(order, sameCharge, centsOf(own), null);
  }

  let cents: Cents | null = null;
  // El próximo cobro asienta exactamente esta diferencia. Con productos ya devueltos
  // sale de lo que queda, y ese cobro la lee de aquí (`returnedSaleFields`).
  if (left_debt && after.sale && before.sale && !others.some(returnsProducts)) {
    const difference = minus(after.sale, before.sale);
    if (isValid(difference, value)) cents = difference;
  }
  if (!cents && tipOnly) {
    const tip = available ? Math.min(Math.max(available.tip ?? 0, 0), value) : value;
    const rest = takeFrom({ ...available, tip: 0 }, value - tip);
    cents = rest && plus(rest, { tip });
  }
  if (!cents && !tipOnly && (available || value === 0)) cents = takeFrom(available ?? {}, value);
  if (!cents) {
    const taxed =
      toCents(order.tax_amount) + toCents(order.shipping_tax_amount) > 0 ||
      order.order_items.some((item) =>
        item.order_item_taxes.some((row) => toCents(row.tax_amount) > 0),
      );
    if (taxed) return null;
    cents = { subtotal: value };
  }

  const { tip: _tip, ...uncollected } = before.sale ?? {};
  const sale: ReturnedChargeSale = {
    ...partsOf(cents),
    payment_id: refund.payment_id,
    left_debt,
    ...(sells && closed && total(uncollected) > 0 ? { uncollected: partsOf(uncollected) } : {}),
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
  // Una propina devuelta con la orden abierta sigue sin columnas: así la reconoce el saldo.
  if (left_debt || (tipOnly && !closed)) return sale;

  const closing =
    order.state === 'refunded' ? closingRows(others, before.cents, whole, cents) : [];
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

const returnsProducts = (row: Parameters<typeof isShippingOnlyRefund>[0]): boolean =>
  !!row.refund_items?.length || isShippingOnlyRefund(row);

/**
 * Al cerrar la venta también se devolvió lo que las anteriores dejaron debiendo y nadie
 * volvió a pagar (las más recientes; de una pagada en parte, solo el resto). Entre todas
 * nunca restan más que la venta: `sold` sin propina, que no va en las columnas.
 */
function closingRows(
  others: readonly SettledRefund[],
  owedCents: number,
  sold: Cents | null,
  current: Cents,
): { id: number; amount: number; sale: ReturnedSaleParts }[] {
  const withoutTip = (cents: Cents) => total(cents) - (cents.tip ?? 0);
  let owed = owedCents;
  let room = sold
    ? others.reduce((left, row) => {
        const columns =
          toCents(row.subtotal_refund) + toCents(row.tax_refund) + toCents(row.shipping_refund);
        const unbooked = toCents(
          (row.gateway_response as Prisma.JsonObject | null)?.[UNBOOKED_REFUND_KEY],
        );
        return left - Math.max(columns - unbooked, 0) + leftOrder(row).amount;
      }, withoutTip(sold) - withoutTip(current))
    : Infinity;
  const rows: { id: number; amount: number; sale: ReturnedSaleParts }[] = [];
  for (const row of [...others].reverse()) {
    const saved = readReturnedCharge(row.gateway_response);
    if (!saved?.left_debt || !returnsChargeOnly(row) || owed <= 0 || room <= 0) continue;
    const whole = centsOfParts(saved);
    const size = total(whole);
    let amount = Math.min(toCents(row.amount), owed);
    owed -= amount;
    let part = whole;
    if (amount < toCents(row.amount) || withoutTip(whole) > room) {
      amount = Math.min(amount, size);
      part = slice(whole, size - amount, amount);
      if (withoutTip(part) > room) {
        amount = Math.floor((amount * room) / withoutTip(part));
        part = slice(whole, size - amount, amount);
      }
    }
    room -= withoutTip(part);
    rows.unshift({ id: row.id, amount, sale: partsOf(part) });
  }
  return rows;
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
