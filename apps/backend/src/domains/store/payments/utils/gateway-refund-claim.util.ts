import { Prisma, refunds_state_enum } from '@prisma/client';
import { readAddiAttempt } from './addi-attempt.util';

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

/**
 * Espera antes de liberar un reembolso sin confirmar («Fallido» u otro canal): la
 * pasarela puede anular el pago minutos después de no haber respondido.
 */
export const LATE_VOID_WINDOW_MS = 10 * 60_000;

/** Estados de un reembolso por pasarela que todavía no tiene respuesta final. */
export const OPEN_GATEWAY_REFUND_STATES: refunds_state_enum[] = [
  refunds_state_enum.processing,
  refunds_state_enum.pending_approval,
];

/**
 * ¿La pasarela todavía no confirma este reembolso? Mientras tanto el dinero puede no
 * haber salido: no se pide ni se acepta su nota crédito.
 */
export function awaitsGatewayConfirmation(refund: {
  state: string;
  gateway_response?: unknown;
}): boolean {
  return (
    (OPEN_GATEWAY_REFUND_STATES as string[]).includes(refund.state) &&
    (refund.gateway_response as { awaiting_gateway?: unknown } | null | undefined)
      ?.awaiting_gateway === true
  );
}

/** `refunds.gateway_response` mientras la pasarela responde. */
export const gatewayRefundClaim = (now = Date.now()) => ({
  awaiting_gateway: true,
  answer_due_at: new Date(now + GATEWAY_ANSWER_WINDOW_MS).toISOString(),
  // Si el proceso muere sin respuesta, la espera ya quedó guardada.
  ...lateVoidWait(now + GATEWAY_ANSWER_WINDOW_MS),
});

/** Hasta cuándo un reembolso sin confirmar no se puede liberar. */
export const lateVoidWait = (from = Date.now()) => ({
  late_void_until: new Date(from + LATE_VOID_WINDOW_MS).toISOString(),
});

/** Minutos que faltan para `until`, hacia arriba. `0`: ya venció o no hay plazo. */
export function minutesUntil(until: string | null | undefined, now = Date.now()): number {
  const left = until ? Date.parse(until) - now : 0;
  return left > 0 ? Math.ceil(left / 60_000) : 0;
}

export const waitText = (minutes: number): string =>
  minutes === 1 ? 'Falta 1 minuto.' : `Faltan ${minutes} minutos.`;

/** Cuándo avisó la pasarela que anuló este pago (`payments.gateway_response`). */
export function readVoidNoticedAt(response: unknown): string | null {
  const at = (response as { void_noticed_at?: unknown } | null | undefined)?.void_noticed_at;
  return typeof at === 'string' ? at : null;
}

const throughGateway = (refund: { refund_method?: string | null }): boolean =>
  refund.refund_method === 'original_payment' || refund.refund_method === 'gateway';

/** QUI-1406 — Addi recibe una sola devolución por compra: ¿este pago ya la usó? */
export function usedAddiRefund(
  paymentId: number,
  refunds:
    | ReadonlyArray<{ state: string; payment_id?: number | null; refund_method?: string | null }>
    | null
    | undefined,
): boolean {
  return (refunds ?? []).some(
    (refund) =>
      throughGateway(refund) &&
      (refund.payment_id == null || refund.payment_id === paymentId) &&
      (refund.state === refunds_state_enum.completed ||
        (OPEN_GATEWAY_REFUND_STATES as string[]).includes(refund.state)),
  );
}

/**
 * QUI-1360 — ¿el cliente ya recibió este pago COMPLETO, con lo que pagó de más? El
 * pago puede seguir `succeeded`: la venta ya no debía nada y nadie lo movió.
 *   · Por la pasarela: Wompi solo anula el cobro entero. Addi (QUI-1406) también
 *     devuelve una parte: cuenta si cubre todo el pago.
 *   · A mano, al cerrar por otro medio una devolución pedida a la pasarela: no trae
 *     productos y cubre todo el pago. La de una venta cancelada devuelve solo lo
 *     que se le aplicó, y su sobrante sigue siendo del cliente.
 */
export function paymentFullyReturned(
  payment: { id: number; amount?: unknown; gateway_response?: unknown },
  refunds: ReadonlyArray<{
    state: string;
    payment_id?: number | null;
    refund_method?: string | null;
    amount?: unknown;
    withholding_reversed?: unknown;
    interest_refund?: unknown;
    refund_items?: readonly unknown[] | null;
  }>,
): boolean {
  const cents = (value: unknown) => Math.round(Number(value || 0) * 100);
  const returnsParts = readAddiAttempt(payment.gateway_response) !== null;
  return (
    readVoidNoticedAt(payment.gateway_response) !== null ||
    refunds.some(
      (refund) =>
        refund.payment_id === payment.id &&
        refund.state === refunds_state_enum.completed &&
        ((throughGateway(refund) && !returnsParts) ||
          ((throughGateway(refund) || !refund.refund_items?.length) &&
            cents(refund.amount) -
              cents(refund.withholding_reversed) +
              cents(refund.interest_refund) >=
              cents(payment.amount))),
    )
  );
}

/** Lo que `paymentFullyReturned` lee de cada reembolso. */
export const RETURNED_PAYMENT_REFUND_SELECT = {
  state: true,
  payment_id: true,
  refund_method: true,
  amount: true,
  withholding_reversed: true,
  interest_refund: true,
  refund_items: { select: { id: true } },
} as const;

/**
 * Pagos que la pasarela ya anuló y Vendix todavía cuenta como dinero recibido:
 * devolverlos por otro medio le daría el dinero dos veces al cliente. No cuentan los
 * que ya tienen su propio reembolso por la pasarela, abierto o completado.
 */
export function voidedPaymentsStillHeld<
  P extends { id: number; state: string; amount?: unknown; gateway_response?: unknown },
>(
  payments: readonly P[] | null | undefined,
  refunds:
    | ReadonlyArray<{ state: string; payment_id?: number | null; refund_method?: string | null }>
    | null
    | undefined,
): P[] {
  const settledByGateway = (paymentId: number) =>
    (refunds ?? []).some(
      (r) =>
        r.payment_id === paymentId &&
        throughGateway(r) &&
        (r.state === refunds_state_enum.completed ||
          (OPEN_GATEWAY_REFUND_STATES as string[]).includes(r.state)),
    );
  return (payments ?? []).filter(
    (p) =>
      ['succeeded', 'captured', 'partially_refunded'].includes(p.state) &&
      readVoidNoticedAt(p.gateway_response) !== null &&
      !settledByGateway(p.id),
  );
}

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

/** Se canceló una venta y la pasarela no devolvió (o no confirmó) su pago. */
export const CANCELLATION_UNRETURNED_EVENT = 'refund.cancellation_unreturned';

export interface CancellationUnreturnedEvent {
  store_id: number;
  order_id: number;
  order_number: string | null;
  refund_id: number;
  amount: number;
  /** `true`: la pasarela todavía no confirma. `false`: no lo devolvió. */
  awaiting_gateway: boolean;
  /** Se había abonado con saldo a favor del cliente: la pasarela no interviene. */
  customer_credit?: boolean;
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
