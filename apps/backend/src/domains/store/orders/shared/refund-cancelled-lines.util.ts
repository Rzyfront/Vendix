import { Prisma } from '@prisma/client';

/** Campos de `refund_items` que necesita `refundedOnCancelledLines`. */
export const REFUND_ITEMS_NET_SELECT = {
  select: {
    refund_amount: true,
    tax_amount: true,
    order_items: { select: { cancelled_at: true } },
  },
} as const;

/**
 * Parte de los reembolsos que YA salió del total de la orden.
 *
 * Reembolsar una línea antes de entregarla la cancela y baja `grand_total` e
 * impuestos de la orden, pero la fila de `refunds` conserva el monto completo.
 * Quien calcule un neto debe restar `reembolsado − esto`; si resta todo lo
 * reembolsado, descuenta dos veces la misma plata. El envío devuelto no está
 * en `refund_items`: se sigue restando, porque `shipping_cost` no baja.
 */
export function refundedOnCancelledLines(
  refunds: ReadonlyArray<{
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
    for (const item of refund.refund_items ?? []) {
      if (!item.order_items?.cancelled_at) continue;
      amount = amount.plus(item.refund_amount ?? 0);
      tax = tax.plus(item.tax_amount ?? 0);
    }
  }
  return { amount, tax };
}
