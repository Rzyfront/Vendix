import { Prisma } from '@prisma/client';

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
