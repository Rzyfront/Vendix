import type { Order, Payment } from '../interfaces/order.interface';
import type { TransferMark } from '../../payment-center/interfaces/payment-center.interface';
import type { BadgeVariant } from '../../../../../shared/components/badge/badge.component';

/** QUI-1551 — estado de pago de una orden, tal como lo lee la tienda. */
export type OrderPaymentStatusKind = 'unpaid' | 'pending' | 'paid';

export interface OrderPaymentStatus {
  kind: OrderPaymentStatusKind;
  /** Hay una transferencia registrada que nadie ha comparado con el banco. */
  unvalidated: boolean;
}

/** Palabras y colores de la barra; los chips de cada pago usan los mismos. */
export const ORDER_PAYMENT_STATUS_VIEW: Record<
  OrderPaymentStatusKind,
  { label: string; variant: BadgeVariant; tint: string }
> = {
  unpaid: { label: 'Sin pagar', variant: 'neutral', tint: 'bg-surface border-border' },
  pending: { label: 'Pago pendiente', variant: 'warning', tint: 'bg-warning/10 border-warning/25' },
  paid: { label: 'Pagado', variant: 'info', tint: 'bg-info/10 border-info/25' },
};

const REGISTERED_STATES: ReadonlySet<string> = new Set(['succeeded', 'captured', 'partially_refunded']);
const ANNOUNCED_STATES: ReadonlySet<string> = new Set(['pending', 'authorized']);
const CLOSED_LABELS: Record<string, { label: string; variant: BadgeVariant }> = {
  failed: { label: 'Fallido', variant: 'error' },
  cancelled: { label: 'Cancelado', variant: 'neutral' },
  refunded: { label: 'Reembolsado', variant: 'neutral' },
};
const AMOUNT_EPSILON = 0.005;

/** QUI-1406 — Addi lo aprobó tarde y todavía no se sabe si lo paga: no es dinero recibido. */
export function isAddiUnderReview(payment: Payment): boolean {
  const status = payment.gateway_response?.late_return?.status;
  return !!status && !['kept', 'returned'].includes(status);
}

/** QUI-1488 — caja ya lo confirmó y solo falta que llegue al banco. Lo que no llegó vuelve a estar pendiente. */
function isAwaitingBank(payment: Payment): boolean {
  const metadata = payment.gateway_response?.metadata;
  if (payment.state !== 'pending' || metadata?.awaiting_bank !== true) return false;
  const rejectedAt = metadata.bank_rejected_at;
  const receiptAt = payment.receipt_uploaded_at;
  return !rejectedAt || (!!receiptAt && new Date(receiptAt).getTime() > new Date(rejectedAt).getTime());
}

/** `null`: el pago se cerró sin dejar dinero (fallido, cancelado o reembolsado). */
function paymentKind(payment: Payment): 'pending' | 'paid' | null {
  if (isAddiUnderReview(payment)) return 'pending';
  if (REGISTERED_STATES.has(payment.state) || isAwaitingBank(payment)) return 'paid';
  return ANNOUNCED_STATES.has(payment.state) ? 'pending' : null;
}

const markOf = (payment: Payment, marks: readonly TransferMark[]) =>
  marks.find((mark) => mark.payment_id === Number(payment.id));

/** Sin marca no se afirma nada: el pago no requiere validación o esta persona no puede consultarla. */
const isUnvalidated = (payment: Payment, marks: readonly TransferMark[]): boolean => {
  const mark = markOf(payment, marks);
  return !!mark && mark.validation_state !== 'validated';
};

/** Estado de la barra; `null` en una orden anulada o que no cobra nada. */
export function orderPaymentStatus(
  order: Order | null,
  marks: readonly TransferMark[] = [],
): OrderPaymentStatus | null {
  if (!order || order.state === 'cancelled' || order.state === 'refunded') return null;
  const payments = order.payments ?? [];
  const registered = payments.filter((payment) => paymentKind(payment) === 'paid');
  const total = Number(order.grand_total) || 0;
  if (!registered.length && total <= 0) return null;

  // El servidor todavía cuenta como saldo lo que caja confirmó y espera al banco.
  const awaiting = registered
    .filter((payment) => !REGISTERED_STATES.has(payment.state))
    .reduce((sum, payment) => sum + (Number(payment.amount) || 0), 0);
  const due = (order.pending_balance ?? (registered.length ? 0 : total)) - awaiting;
  const unvalidated = registered.some((payment) => isUnvalidated(payment, marks));

  if (due <= AMOUNT_EPSILON) return { kind: 'paid', unvalidated };
  const started = registered.length > 0 || payments.some((payment) => paymentKind(payment) === 'pending');
  return { kind: started ? 'pending' : 'unpaid', unvalidated: false };
}

export interface PaymentRowStatus {
  kind: 'pending' | 'paid' | null;
  label: string;
  unvalidated: boolean;
  variant: BadgeVariant;
  tint: string;
}

/** Chip y recuadro de un pago, con las palabras y los colores de la barra. */
export function paymentRowStatus(payment: Payment, marks: readonly TransferMark[] = []): PaymentRowStatus {
  const kind = paymentKind(payment);
  if (!kind) {
    const closed = CLOSED_LABELS[payment.state] ?? { label: payment.state, variant: 'neutral' as const };
    return { kind, ...closed, unvalidated: false, tint: ORDER_PAYMENT_STATUS_VIEW.unpaid.tint };
  }
  const view = ORDER_PAYMENT_STATUS_VIEW[kind];
  const unvalidated = kind === 'paid' && isUnvalidated(payment, marks);
  const validated = kind === 'paid' && markOf(payment, marks)?.validation_state === 'validated';
  let label = view.label;
  if (validated) label = 'Pago validado';
  if (payment.state === 'partially_refunded') label = 'Reembolso parcial';
  if (isAddiUnderReview(payment)) label = 'Por revisar con Addi';
  else if (payment.state === 'pending' && payment.store_payment_method?.system_payment_method?.type === 'addi') {
    label = 'Esperando a Addi';
  }
  return { kind, label, unvalidated, variant: view.variant, tint: view.tint };
}
