import { Prisma } from '@prisma/client';

/**
 * QUI-1376 — lo que una ruta no entregó de una orden con pago pendiente en
 * datáfono. Ese valor sale del pago pendiente (nadie lo debe) y queda anotado en
 * él, por parada, para que el total de la orden siga intacto y el saldo cuadre.
 */
export interface RouteUndeliveredEntry {
  stop_id: number;
  dispatch_note_id: number;
  amount: number;
}

type PaymentLike = { gateway_response?: unknown };

export function routeUndeliveredEntries(
  gateway_response: unknown,
): RouteUndeliveredEntry[] {
  const entries = (
    gateway_response as { route_undelivered?: unknown } | null | undefined
  )?.route_undelivered;
  return Array.isArray(entries) ? (entries as RouteUndeliveredEntry[]) : [];
}

/** Valor que la orden (o una de sus remisiones) dejó de deber. */
export function routeUndeliveredAmount(
  payments: ReadonlyArray<PaymentLike> | null | undefined,
  dispatch_note_id?: number,
): Prisma.Decimal {
  return (payments ?? [])
    .flatMap((payment) => routeUndeliveredEntries(payment.gateway_response))
    .filter(
      (entry) =>
        dispatch_note_id === undefined ||
        entry.dispatch_note_id === dispatch_note_id,
    )
    .reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0));
}
