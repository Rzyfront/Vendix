import { Prisma, refunds_state_enum } from '@prisma/client';

/**
 * QUI-1359 — reserva de una devolución por pasarela.
 *
 * Las dos rutas que le piden dinero a la pasarela (la orden y
 * `POST /store/payments/:id/refund`, la de Vexi) registran su reembolso en
 * `processing` bajo el bloqueo de la orden ANTES de llamarla, sin transacción
 * abierta durante la llamada. La que llega segunda ve la reserva y se rechaza.
 */

/** Longer than the worst case of a gateway call (bounded by its own timeouts). */
export const GATEWAY_ANSWER_WINDOW_MS = 3 * 60_000;

/** Estados de un reembolso por pasarela que todavía no tiene respuesta final. */
export const OPEN_GATEWAY_REFUND_STATES: refunds_state_enum[] = [
  refunds_state_enum.processing,
  refunds_state_enum.pending_approval,
];

/** `refunds.gateway_response` mientras la pasarela responde. */
export const gatewayRefundClaim = (now = Date.now()) => ({
  awaiting_gateway: true,
  answer_due_at: new Date(now + GATEWAY_ANSWER_WINDOW_MS).toISOString(),
});

/**
 * Bloquea la fila del reembolso antes de guardar una respuesta SIN confirmar. `true`:
 * mientras tanto llegó el aviso de que la pasarela sí devolvió, y no se puede pisar.
 */
export async function lockRefundAndReadVoidNotice(
  tx: Prisma.TransactionClient,
  refundId: number,
): Promise<boolean> {
  await tx.$queryRaw`SELECT id FROM refunds WHERE id = ${refundId} FOR UPDATE`;
  const row = await tx.refunds.findFirst({
    where: { id: refundId },
    select: { gateway_response: true },
  });
  const saved = row?.gateway_response as { gateway_reversed?: unknown } | null | undefined;
  return saved?.gateway_reversed === true;
}

/** La pasarela avisó que devolvió un pago que Vendix no tenía cerrado como devuelto por ella. */
export const GATEWAY_VOID_NOTICED_EVENT = 'refund.gateway_void_noticed';

export interface GatewayVoidNoticedEvent {
  store_id: number;
  order_id: number;
  order_number: string | null;
  payment_id: number;
  /** `null`: ese pago no tiene ningún reembolso en Vendix. */
  refund_id: number | null;
  amount: number;
  /**
   * `to_close`: falta completar el reembolso. `paid_twice`: la venta también tiene un
   * reembolso por otro medio. `failed`: figura «Fallido» y no se pudo reabrir.
   * `no_refund`: nadie registró un reembolso de ese pago.
   */
  outcome: 'to_close' | 'paid_twice' | 'failed' | 'no_refund';
}
