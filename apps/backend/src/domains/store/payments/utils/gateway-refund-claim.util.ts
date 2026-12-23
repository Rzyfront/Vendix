import { refunds_state_enum } from '@prisma/client';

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
