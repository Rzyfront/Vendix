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
  ROUNDING_CENTS,
  RETURNED_CHARGE_KEY,
  type ReturnedChargeSale,
  type ReturnedSaleParts,
  UNTYPED,
  centsOf,
  centsOfParts,
  isValid,
  largest,
  minus,
  partsOf,
  plus,
  readReturnedCharge,
  slice,
  splitSigned,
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
  /** Lo que la persona eligió para el pedido. Sin elegir, queda debiendo. */
  order_effect?: string | null;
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
  /** Ya se había cerrado como reembolsada o cancelada. */
  closed: boolean;
}

const isClosed = (order: { state: string }) => ['cancelled', 'refunded'].includes(order.state);

const RECEIVED_STATES = ['succeeded', 'captured', 'partially_refunded', 'refunded'];

/**
 * Sobrante de los abonos en línea de una venta a crédito: es del cliente y nunca pagó
 * la venta. El que ya salió con su pago completo no se cuenta otra vez.
 */
function creditSurplusCents(order: {
  payment_form: string | null;
  payments: readonly { id: number; state: string; amount: unknown; gateway_response?: unknown }[];
  refunds: readonly { payment_id: number | null; amount: unknown }[];
}): number {
  if (order.payment_form !== '2') return 0;
  return order.payments
    .filter((payment) => RECEIVED_STATES.includes(payment.state))
    .filter((payment) => !order.refunds.some(
      (row) => row.payment_id === payment.id && toCents(row.amount) >= toCents(payment.amount),
    ))
    .reduce((sum, payment) => sum + toCents(customerCreditAmount(payment)), 0);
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
      state: true,
      payment_form: true,
      grand_total: true,
      tip_amount: true,
      payments: {
        select: { id: true, state: true, amount: true, withheld_amount: true, gateway_response: true },
      },
      refunds: COMPLETED_REFUNDS_NET_SELECT,
    },
  });
  if (!order) return { cents: 0, sale: null, closed: false };
  const closed = isClosed(order);
  const cents =
    toCents(order.grand_total) - toCents(getPaidTowardSale(order)) + creditSurplusCents(order);
  if (cents <= 0) return { cents: 0, sale: {}, closed };
  const amount = fromCents(cents);
  const sale = await resolvePaymentReceivedSaleFields(tx, { order_id, payment_id: 0, amount });
  return { cents, sale: saleShareMatches(sale, amount) ? centsOf(sale) : null, closed };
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
      order_effect: true, order_discount_amount: true,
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
    // Quedó como descuento: ya no está en la venta de hoy.
    if (toCents(row.order_discount_amount) > 0) continue;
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
 * Dinero sin asentar que sigue en la tienda, en todos los pagos de la orden. En los
 * libros es uno solo: si una devolución ya lo gastó, no lo gasta otra, salga del pago
 * que salga. `lender`: el pago asentado que se devolvió gastando lo sin asentar de otro.
 */
function unbookedLeft(
  order: SettledOrder,
  others: readonly SettledRefund[],
  payment_id: number,
): { cents: number; lender: number | null } {
  const unbooked = new Map(
    order.payments
      .filter((row) => row.id === payment_id || RECEIVED_STATES.includes(row.state))
      .map((row) => [row.id, toCents(unbookedPaymentAmount(row))]),
  );
  let cents = [...unbooked.values()].reduce((sum, value) => sum + value, 0);
  let lender: number | null = null;
  for (const row of others) {
    const own = row.payment_id == null ? undefined : unbooked.get(row.payment_id);
    if (own === undefined) continue;
    const noted = (row.gateway_response as Prisma.JsonObject | null)?.[UNBOOKED_REFUND_KEY];
    if (noted != null) {
      cents -= toCents(noted);
      if (toCents(noted) > own) lender = row.payment_id;
    } else if (!readReturnedCharge(row.gateway_response) && returnsChargeOnly(row)) {
      cents -= Math.min(own, toCents(row.amount));
    }
  }
  return { cents: Math.max(cents, 0), lender };
}

/**
 * QUI-1397 — desglosa un reembolso sin productos recién completado, en la misma
 * transacción. `before`: `readOwedSale` de antes de completarlo.
 *
 *  - Si el pedido vuelve a deber, solo guarda el desglose de su asiento: la venta
 *    sigue siendo la misma y los reportes no la restan.
 *  - Si otro pago sin asentar la sigue pagando (una mesa pagada dos veces), ese dinero
 *    ocupa el lugar del devuelto: ni los libros ni los reportes restan esa parte.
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
  const free = unbookedLeft(order, others, refund.payment_id);
  const ownUnbooked = payment ? toCents(unbookedPaymentAmount(payment)) : 0;
  const unbooked = Math.min(Math.max(ownUnbooked - earlierHere, 0), free.cents);
  const ownOutside = Math.min(surplus + unbooked, refunded);

  const tipOnly = isTipOnlyRefund(
    { ...(refund as Parameters<typeof isTipOnlyRefund>[0]), subtotal_refund: 0, tax_refund: 0, shipping_refund: 0 },
    order.tip_amount,
  );
  const chosen = refund.order_effect != null;
  // Un crédito solo vuelve a deber lo devuelto cuando la persona lo eligió.
  const sells = (order.payment_form !== '2' || chosen) && order.active_financial_split_id == null;
  const closed = isClosed(order);
  const after = await readOwedSale(tx, order.id);
  // Con centavos pagados de más, el pedido vuelve a deber un poco menos de lo devuelto.
  const owedAgain = after.cents - before.cents;
  // Lo que el pedido no vuelve a deber porque lo paga el dinero sin asentar de otro pago.
  const covered =
    sells && !closed && !tipOnly
      ? Math.min(Math.max(refunded - ownOutside - owedAgain, 0), free.cents - unbooked)
      : 0;
  const outside = ownOutside + covered;
  const value = refunded - outside;
  const left_debt =
    sells && value > 0 && !closed && owedAgain > 0 &&
    (chosen || Math.abs(value - owedAgain) <= ROUNDING_CENTS);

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
  // El próximo cobro asienta exactamente esta diferencia. Con productos o propina ya
  // devueltos sale de lo que queda, y ese cobro la lee de aquí (`returnedSaleFields`).
  const itemized = others.some(
    (row) => returnsProducts(row) || isTipOnlyRefund(row, order.tip_amount),
  );
  if (left_debt && after.sale && before.sale && !itemized) {
    const difference = minus(after.sale, before.sale);
    const biggest = largest(difference);
    difference[biggest] = (difference[biggest] ?? 0) + value - owedAgain;
    if (isValid(difference, value)) cents = difference;
  }
  // La última se lleva exactamente lo que queda, aunque quepa en la propina.
  const last = available ? allThatIsLeft(available, value) : null;
  if (!cents && tipOnly && !last) {
    const tip = available ? Math.min(Math.max(available.tip ?? 0, 0), value) : value;
    const rest = takeFrom({ ...available, tip: 0 }, value - tip);
    cents = rest && plus(rest, { tip });
  }
  if (!cents && (!tipOnly || last) && (available || value === 0)) cents = takeFrom(available ?? {}, value);
  const tip = cents ? (cents.tip ?? 0) : Math.max(available?.tip ?? 0, 0);
  // Una sola vez: si la venta ya se había cerrado, eso ya se contó.
  const closing =
    order.state === 'refunded' && !before.closed
      ? closingRows(others, before.cents, whole, Math.max(value - tip, 0))
      : [];
  let correction: Cents | null = null;
  // Lo que restan los reportes; con una corrección lleva conceptos en negativo.
  let signed = cents;
  if (!cents && last && closing.length && !left_debt) {
    signed = last;
    ({ back: cents, correction } = splitSigned(last));
  }
  if (!cents) {
    const taxed =
      toCents(order.tax_amount) + toCents(order.shipping_tax_amount) > 0 ||
      order.order_items.some((item) =>
        item.order_item_taxes.some((row) => toCents(row.tax_amount) > 0),
      );
    if (taxed) return null;
    cents = { subtotal: value };
  }
  signed ??= cents;

  // Una propina devuelta con la orden abierta sigue sin columnas: así la reconoce el saldo.
  const rows =
    left_debt || (tipOnly && !closed)
      ? []
      : [...closing, { id: refund.id, amount: refunded, cents: signed }].filter(
          (row) => withoutTip(row.cents) > 0,
        );
  const columns = columnsOf(order, others, rows);
  // Las filas que se cierran no explican lo que se devolvió de más.
  if (correction && !columns.every(isPositive)) return null;

  const { tip: _tip, ...uncollected } = before.sale ?? {};
  const sale: ReturnedChargeSale = {
    ...partsOf(cents),
    amount: fromCents(value),
    // Un pago sin asiento propio que ya ocupó el lugar de otro se deshace como ese otro.
    payment_id:
      payment && free.lender != null && ownUnbooked >= toCents(payment.amount)
        ? free.lender
        : refund.payment_id,
    left_debt,
    ...(sells && closed && !before.closed && total(uncollected) > 0
      ? { uncollected: partsOf(uncollected) }
      : {}),
    ...(correction ? { correction: partsOf(correction) } : {}),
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
  for (const [index, row] of rows.entries()) {
    const { subtotal, tax, shipping } = columns[index];
    await tx.refunds.updateMany({
      where: { id: row.id },
      data: {
        subtotal_refund: fromCents(subtotal + Math.min(tax, 0)),
        tax_refund: fromCents(Math.max(tax, 0)),
        shipping_refund: fromCents(shipping),
      },
    });
  }
  return sale;
}

const returnsProducts = (row: Parameters<typeof isShippingOnlyRefund>[0]): boolean =>
  !!row.refund_items?.length || isShippingOnlyRefund(row);

interface ClosingRow {
  id: number;
  amount: number;
  cents: Cents;
}

const withoutTip = (cents: Cents) => total(cents) - (cents.tip ?? 0);

/** Sin negativos, salvo el redondeo del impuesto del envío. */
const isPositive = (cents: Cents) =>
  Object.values(cents).every((value) => value >= -ROUNDING_CENTS);

/**
 * QUI-1397 — última devolución cuando las anteriores ya se llevaron de más de algún
 * concepto, que queda en negativo: se corrige. `null`: no es la última.
 */
function allThatIsLeft(available: Cents, value: number): Cents | null {
  const rounding = value - total(available);
  if (Math.abs(rounding) > ROUNDING_CENTS || (available.tip ?? 0) < 0) return null;
  const biggest = Object.keys(available).reduce((a, b) => (available[b] > available[a] ? b : a));
  return { ...available, [biggest]: available[biggest] + rounding };
}

/**
 * Al cerrar la venta también se devolvió lo que las anteriores dejaron debiendo y nadie
 * volvió a pagar (las más recientes; de una pagada en parte, solo el resto). Entre todas
 * nunca restan más que la venta: `sold` sin propina, que no va en las columnas. También
 * cuenta lo que no era propina en una devolución que la incluyó: seguía sin columnas.
 */
function closingRows(
  others: readonly SettledRefund[],
  owedCents: number,
  sold: Cents | null,
  current: number,
): ClosingRow[] {
  let owed = owedCents;
  let room = sold
    ? others.reduce((left, row) => {
        const columns =
          toCents(row.subtotal_refund) + toCents(row.tax_refund) + toCents(row.shipping_refund);
        const unbooked = toCents(
          (row.gateway_response as Prisma.JsonObject | null)?.[UNBOOKED_REFUND_KEY],
        );
        return left - Math.max(columns - unbooked, 0) + leftOrder(row).amount;
      }, withoutTip(sold) - current)
    : Infinity;
  const rows: ClosingRow[] = [];
  for (const row of [...others].reverse()) {
    const saved = readReturnedCharge(row.gateway_response);
    if (!saved || !returnsChargeOnly(row) || room <= 0) continue;
    // Quedó como descuento: ni se debe ni está en la venta que se cierra.
    if (toCents(row.order_discount_amount) > 0) continue;
    const whole = centsOfParts(saved);
    const size = total(whole);
    let amount = toCents(row.amount);
    if (saved.left_debt) {
      amount = Math.min(amount, owed);
      owed -= amount;
    }
    if (amount <= 0 || withoutTip(whole) <= 0) continue;
    let part = whole;
    if (amount < toCents(row.amount) || withoutTip(whole) > room) {
      amount = Math.min(amount, size);
      part = slice(whole, size - amount, amount);
      if (withoutTip(part) > room) {
        const tip = part.tip ?? 0;
        part = { ...slice({ ...part, tip: 0 }, 0, room), tip };
        amount = room + tip;
      }
    }
    room -= withoutTip(part);
    rows.unshift({ id: row.id, amount, cents: part });
  }
  return rows;
}

/**
 * Columnas de `refunds`: el envío va con su impuesto y `tax` solo lleva el de los
 * productos. Lo que nunca se asentó queda en el subtotal (`UNBOOKED_REFUND_KEY`). Los
 * reportes no admiten negativos: una fila cambia lo que le falta con las otras que se
 * cierran, sin cambiar lo que suma cada una.
 */
function columnsOf(
  order: { shipping_cost: unknown; shipping_tax_amount: unknown },
  others: readonly SettledRefund[],
  rows: readonly ClosingRow[],
): Cents[] {
  const cost = toCents(order.shipping_cost);
  const costTax = toCents(order.shipping_tax_amount);
  const prior = others.map((row) => toCents(row.shipping_refund)).filter((row) => row > 0);
  const columns = rows.map(({ amount, cents }) => {
    const net = cents.shipping ?? 0;
    const taxOf = (gross: number) => prorateShippingTaxRefundCents(cost, costTax, prior, gross);
    let shipping = net;
    if (net > 0 && costTax > 0 && cost > costTax) {
      const guess = net + proportionalShippingTaxCents(cost - costTax, costTax, net);
      shipping = [0, 1, -1, 2, -2].map((step) => guess + step).find((gross) => gross - taxOf(gross) === net) ?? guess;
    }
    if (shipping > 0) prior.push(shipping);
    const tip = cents.tip ?? 0;
    const taxes = total(cents) - (cents.subtotal ?? 0) - net - tip;
    const tax = taxes - (shipping - net);
    return { subtotal: amount - tip - tax - shipping, tax, shipping };
  });
  for (const row of columns as Cents[]) {
    for (const lacking of Object.keys(row)) {
      for (const other of columns as Cents[]) {
        for (const spare of Object.keys(row)) {
          const moved = Math.min(-row[lacking], other[lacking], row[spare]);
          if (moved <= 0) continue;
          row[lacking] += moved;
          other[lacking] -= moved;
          row[spare] -= moved;
          other[spare] += moved;
        }
      }
    }
  }
  return columns;
}
