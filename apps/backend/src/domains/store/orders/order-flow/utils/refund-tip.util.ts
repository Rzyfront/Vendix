import { Prisma } from '@prisma/client';
import { isTipOnlyRefund } from '../../shared/refund-cancelled-lines.util';

type MoneyLike = Prisma.Decimal | number | string | null | undefined;

const cents = (value: MoneyLike) =>
  new Prisma.Decimal(value ?? 0).times(100).toDecimalPlaces(0).toNumber();

/**
 * QUI-1293 — propina que devolvió una fila de `refunds`: el residuo
 * `amount − subtotal_refund − tax_refund − shipping_refund` (centavos, ≥ 0).
 * Es la misma lectura que hacen el asiento (`onRefundCompleted`, carril NC) y
 * la entrega manual (`buildManualRefundFiscalPayload`): el reembolso guarda la
 * propina dentro de `amount` y fuera de `subtotal_refund`, igual que la
 * cancelación.
 */
export function refundTipCents(row: {
  amount?: MoneyLike;
  subtotal_refund?: MoneyLike;
  tax_refund?: MoneyLike;
  shipping_refund?: MoneyLike;
}): number {
  return Math.max(
    0,
    cents(row.amount) -
      cents(row.subtotal_refund) -
      cents(row.tax_refund) -
      cents(row.shipping_refund),
  );
}

/**
 * QUI-1300 — propina que cada reembolso imprime como «Propina» (centavos).
 *
 * El residuo de `refundTipCents` solo es propina en un reembolso por
 * productos o en uno solo de propina (`isTipOnlyRefund`): un reembolso directo
 * del pago o una fila sin productos ni desglose dejan todo su monto como
 * residuo. Por eso solo esas filas cuentan y, en el orden recibido
 * (cronológico), cada una toma como máximo lo que falta de la propina cobrada:
 * `min(residuo, cobrada − ya atribuida)`. Si la orden no cobró propina, todas
 * dan 0. La suma de las filas nunca supera la propina cobrada.
 */
export function attributeRefundTipCents<
  T extends {
    amount?: MoneyLike;
    subtotal_refund?: MoneyLike;
    tax_refund?: MoneyLike;
    shipping_refund?: MoneyLike;
    order_effect?: string | null;
    refund_items?: ReadonlyArray<unknown> | null;
  },
>(rows: ReadonlyArray<T>, orderTipAmount: MoneyLike): Map<T, number> {
  let left = Math.max(0, cents(orderTipAmount));
  const byRow = new Map<T, number>();
  for (const row of rows) {
    const eligible =
      (row.refund_items ?? []).length > 0 ||
      isTipOnlyRefund(row, orderTipAmount ?? 0);
    const tip = eligible ? Math.min(refundTipCents(row), left) : 0;
    left -= tip;
    byRow.set(row, tip);
  }
  return byRow;
}

/**
 * QUI-1300 — propina ya devuelta acumulada (centavos) con la misma regla de
 * atribución que el tiquete y la reimpresión (`attributeRefundTipCents`):
 * solo cuentan reembolsos por productos o solo de propina, nunca un reembolso
 * directo del pago (sin productos ni desglose por encima de la propina).
 */
export function totalRefundedTipCents(
  rows: ReadonlyArray<{
    amount?: MoneyLike;
    subtotal_refund?: MoneyLike;
    tax_refund?: MoneyLike;
    shipping_refund?: MoneyLike;
    order_effect?: string | null;
    refund_items?: ReadonlyArray<unknown> | null;
  }>,
  orderTipAmount: MoneyLike,
): number {
  let total = 0;
  for (const tip of attributeRefundTipCents(rows, orderTipAmount).values()) {
    total += tip;
  }
  return total;
}
