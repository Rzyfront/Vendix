import { Prisma } from '@prisma/client';

/** Un pedido con dinero devuelto que quedó como descuento no se vuelve a calcular. */
export const RETURNED_DISCOUNT_EDIT_MESSAGE =
  'Este pedido tiene dinero devuelto que quedó como descuento: ya no se pueden cambiar sus productos. Si lo vas a cobrar, cobra lo que falta desde el detalle de la orden.';

/** Campos de `refund_items` que necesita `refundedOnCancelledLines`. */
export const REFUND_ITEMS_NET_SELECT = {
  select: {
    refund_amount: true,
    tax_amount: true,
    order_items: { select: { cancelled_at: true } },
  },
} as const;

/**
 * `refunds` que necesita el saldo de una orden (`getPaidTowardSale`). Va junto
 * con el `id` de sus pagos y el `tip_amount` de la orden: sin ellos no se sabe
 * qué cobro se devolvió.
 */
export const COMPLETED_REFUNDS_NET_SELECT = {
  where: { state: 'completed' },
  select: {
    state: true,
    amount: true,
    payment_id: true,
    subtotal_refund: true,
    tax_refund: true,
    shipping_refund: true,
    order_effect: true,
    order_discount_amount: true,
    // QUI-1398 — una orden reembolsada solo debe los intereses que se dejaron debiendo.
    interest_kept_owed: true,
    refund_items: REFUND_ITEMS_NET_SELECT,
  },
} as const;

/**
 * Parte de los reembolsos que YA salió del total de la orden: líneas canceladas
 * antes de entregar y dinero devuelto que quedó como descuento (QUI-1397). Este
 * último no aporta `tax`: su reembolso tampoco lo guarda en `tax_refund`.
 *
 * Reembolsar una línea antes de entregarla la cancela y baja `grand_total` e
 * impuestos de la orden, pero la fila de `refunds` conserva el monto completo.
 * Quien calcule un neto debe restar `reembolsado − esto`; si resta todo lo
 * reembolsado, descuenta dos veces la misma plata. El envío devuelto no está
 * en `refund_items`: se sigue restando, porque `shipping_cost` no baja.
 */
export function refundedOnCancelledLines(
  refunds: ReadonlyArray<{
    order_discount_amount?: Prisma.Decimal.Value | null;
    refund_items?: ReadonlyArray<{
      refund_amount?: Prisma.Decimal.Value | null;
      tax_amount?: Prisma.Decimal.Value | null;
      order_items?: { cancelled_at?: Date | string | null } | null;
    }> | null;
  }>,
): { amount: Prisma.Decimal; tax: Prisma.Decimal } {
  let amount = new Prisma.Decimal(0);
  let tax = new Prisma.Decimal(0);
  for (const refund of refunds) {
    amount = amount.plus(refund.order_discount_amount ?? 0);
    for (const item of refund.refund_items ?? []) {
      if (!item.order_items?.cancelled_at) continue;
      amount = amount.plus(item.refund_amount ?? 0);
      tax = tax.plus(item.tax_amount ?? 0);
    }
  }
  return { amount, tax };
}

/**
 * QUI-1397 — dinero devuelto que el cliente quedó debiendo: la venta vale lo mismo y
 * esa plata es saldo por cobrar, así que no baja ningún neto. En un pedido cancelado o
 * reembolsado ya nadie la debe: ahí sí se resta, como cualquier devolución.
 */
export function staysOwed(
  refund: { order_effect?: string | null },
  order_state: string | null | undefined,
): boolean {
  return (
    refund.order_effect === 'owed' && !['cancelled', 'refunded'].includes(order_state ?? '')
  );
}

/**
 * QUI-1300 — reembolso SOLO de propina: sin `refund_items`, con productos,
 * impuestos y envío en cero explícito y un monto mayor que cero que no supera
 * la propina cobrada, sobre una orden que cobró propina. Se distingue así de
 * las patas de cancelación (que siempre traen subtotal), de las filas legacy
 * sin desglose y del reembolso directo de un pago (columnas en su default 0,
 * pero por un monto mayor que la propina). QUI-1397: si la persona eligió qué pasa
 * con el pedido (`order_effect`), devolvió parte de la venta, nunca la propina.
 */
export function isTipOnlyRefund(
  refund: {
    amount?: Prisma.Decimal.Value | null;
    subtotal_refund?: Prisma.Decimal.Value | null;
    tax_refund?: Prisma.Decimal.Value | null;
    shipping_refund?: Prisma.Decimal.Value | null;
    order_effect?: string | null;
    refund_items?: ReadonlyArray<unknown> | null;
  },
  orderTipAmount: Prisma.Decimal.Value | null | undefined,
): boolean {
  if (refund.order_effect) return false;
  if ((refund.refund_items ?? []).length > 0) return false;
  const orderTip = new Prisma.Decimal(orderTipAmount ?? 0);
  if (!orderTip.gt(0)) return false;
  const zero = (value: Prisma.Decimal.Value | null | undefined) =>
    value != null && new Prisma.Decimal(value).isZero();
  const amount = new Prisma.Decimal(refund.amount ?? 0);
  return (
    zero(refund.subtotal_refund) &&
    zero(refund.tax_refund) &&
    zero(refund.shipping_refund) &&
    amount.gt(0) &&
    amount.lte(orderTip)
  );
}

/** Reembolso SOLO de envío: sin ítems y sin parte de productos. */
export function isShippingOnlyRefund(refund: {
  subtotal_refund?: Prisma.Decimal.Value | null;
  shipping_refund?: Prisma.Decimal.Value | null;
  refund_items?: ReadonlyArray<unknown> | null;
}): boolean {
  return (
    (refund.refund_items ?? []).length === 0 &&
    new Prisma.Decimal(refund.shipping_refund ?? 0).gt(0) &&
    new Prisma.Decimal(refund.subtotal_refund ?? 0).isZero()
  );
}

/**
 * Lo devuelto por fuera de las líneas: envío y propina. Un reembolso por ítems
 * los guarda en `refunds.amount` y no en `refund_items`, así que sumar solo las
 * líneas imprime de menos. Las filas sin ítems (cancelaciones) no cuentan: no
 * son parte de la sección de reembolsos por línea. QUI-1300: un reembolso solo
 * de propina (`isTipOnlyRefund`) sí cuenta completo, y lo que quedó como descuento
 * también (QUI-1397).
 */
export function refundedBeyondItems(
  refunds: ReadonlyArray<{
    amount?: Prisma.Decimal.Value | null;
    subtotal_refund?: Prisma.Decimal.Value | null;
    tax_refund?: Prisma.Decimal.Value | null;
    shipping_refund?: Prisma.Decimal.Value | null;
    order_effect?: string | null;
    order_discount_amount?: Prisma.Decimal.Value | null;
    refund_items?: ReadonlyArray<{
      refund_amount?: Prisma.Decimal.Value | null;
    }> | null;
  }>,
  orderTipAmount?: Prisma.Decimal.Value | null,
): Prisma.Decimal {
  let total = new Prisma.Decimal(0);
  for (const refund of refunds) {
    const items = refund.refund_items ?? [];
    if (isTipOnlyRefund(refund, orderTipAmount)) {
      total = total.plus(refund.amount ?? 0);
      continue;
    }
    if (items.length === 0) {
      total = total.plus(refund.order_discount_amount ?? 0);
      continue;
    }
    const inItems = items.reduce(
      (sum, item) => sum.plus(item.refund_amount ?? 0),
      new Prisma.Decimal(0),
    );
    const beyond = new Prisma.Decimal(refund.amount ?? 0).minus(inItems);
    if (beyond.gt(0)) total = total.plus(beyond);
  }
  return total;
}
