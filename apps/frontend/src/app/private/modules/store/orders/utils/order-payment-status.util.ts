import type { Order, Payment } from '../interfaces/order.interface';
import type { OrderPaymentSeal, TransferMark } from '../../payment-center/interfaces/payment-center.interface';
import type { BadgeVariant } from '../../../../../shared/components/badge/badge.component';

/** QUI-1551 — estado de pago de una orden, tal como lo lee la tienda. */
export type OrderPaymentStatusKind = 'unpaid' | 'pending' | 'paid';

export interface OrderPaymentStatus {
  kind: OrderPaymentStatusKind;
  note: PaymentNote | null;
}

/** Lo que falta saber de una transferencia ya registrada: nadie la comparó con el banco, o no llegó. */
export type PaymentNote = 'unvalidated' | 'rejected';

export const PAYMENT_NOTE_VIEW: Record<PaymentNote, { label: string; hint: string }> = {
  unvalidated: { label: 'No validado', hint: 'El pago fue registrado pero no se ha validado con la cuenta bancaria' },
  rejected: { label: 'No llegó', hint: 'El pago fue registrado pero se marcó que no llegó al banco' },
};

/** Palabras y colores de la barra; los chips de cada pago usan los mismos. */
export const ORDER_PAYMENT_STATUS_VIEW: Record<
  OrderPaymentStatusKind,
  { label: string; variant: BadgeVariant; tint: string }
> = {
  unpaid: { label: 'Sin pagar', variant: 'neutral', tint: 'bg-surface border-border' },
  pending: { label: 'Pago pendiente', variant: 'warning', tint: 'bg-warning/10 border-warning/25' },
  paid: { label: 'Pagado', variant: 'info', tint: 'bg-info/10 border-info/25' },
};

/** Un pago registrado que no llegó al banco conserva su palabra, pero en naranja. */
export function orderPaymentStatusView({ kind, note }: OrderPaymentStatus): { label: string; variant: BadgeVariant; tint: string } {
  const { label } = ORDER_PAYMENT_STATUS_VIEW[kind];
  return { ...ORDER_PAYMENT_STATUS_VIEW[note === 'rejected' ? 'pending' : kind], label };
}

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

/**
 * El propio pago dice que espera al banco, haya marca o no. En los demás, sin marca no se afirma nada:
 * no requiere validación o esta persona no puede consultarla.
 */
function paymentNote(payment: Payment, marks: readonly TransferMark[]): PaymentNote | null {
  if (isAwaitingBank(payment)) return 'unvalidated';
  const state = markOf(payment, marks)?.validation_state;
  if (!state || state === 'validated') return null;
  return state === 'rejected' ? 'rejected' : 'unvalidated';
}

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
  const notes = registered.map((payment) => paymentNote(payment, marks));
  const note = notes.find((value) => value === 'rejected') ?? notes.find((value) => !!value) ?? null;

  if (due <= AMOUNT_EPSILON) return { kind: 'paid', note };
  const started = registered.length > 0 || payments.some((payment) => paymentKind(payment) === 'pending');
  return { kind: started ? 'pending' : 'unpaid', note: null };
}

export interface PaymentRowStatus {
  kind: 'pending' | 'paid' | null;
  label: string;
  note: PaymentNote | null;
  /** Compact score or reason for a fraud-flagged payment (e.g. `45/100`, `Repetido`). */
  detail?: string | null;
  variant: BadgeVariant;
  tint: string;
}

/**
 * Compact score or reason shown inside the fraud status pill on the summary strip and payment row.
 * Reused or scheduled receipts can score 100/100, so their reason takes precedence over the score.
 */
export function fraudSealDetail(seal: OrderPaymentSeal): string | null {
  if (seal.status !== 'possible_fraud') return null;
  if (seal.alert === 'reused') return 'Repetido';
  if (seal.alert === 'scheduled') return 'Programado';
  if (seal.score !== null) return `${seal.score}/100`;
  return seal.alert === 'altered' ? 'Sospechoso' : null;
}

/** Plain-language explanation shown in the mobile strip dropdown when fraud is detected. */
export function fraudSealExplanation(seal: OrderPaymentSeal): string {
  if (seal.alert === 'reused') {
    return 'Este comprobante de transferencia ya fue usado en otro pago de la tienda.';
  }
  if (seal.alert === 'scheduled') {
    return 'El comprobante corresponde a una transferencia programada, no a un pago recibido en la cuenta bancaria.';
  }
  return 'El comprobante de transferencia no coincide con la cuenta bancaria de la tienda (comprobante repetido o alterado).';
}

function sealMatchesPayment(payment: Payment, seal: OrderPaymentSeal, marks: readonly TransferMark[]): boolean {
  const mark = markOf(payment, marks);
  if (mark) return mark.ref === seal.payment_ref;
  const id = String(payment.id);
  return seal.payment_ref === `order_payment:${id}` || seal.payment_ref === `p-${id}`;
}

/** Chip y recuadro de un pago, con las palabras y los colores de la barra. */
export function paymentRowStatus(
  payment: Payment,
  marks: readonly TransferMark[] = [],
  seal: OrderPaymentSeal | null = null,
): PaymentRowStatus {
  const kind = paymentKind(payment);
  if (!kind) {
    const closed = CLOSED_LABELS[payment.state] ?? { label: payment.state, variant: 'neutral' as const };
    return { kind, ...closed, note: null, detail: null, tint: ORDER_PAYMENT_STATUS_VIEW.unpaid.tint };
  }
  if (seal?.status === 'possible_fraud' && sealMatchesPayment(payment, seal, marks)) {
    return {
      kind,
      label: 'Posible estafa',
      note: null,
      detail: fraudSealDetail(seal),
      variant: 'error',
      tint: 'bg-error/15 border-error/40',
    };
  }
  const note = kind === 'paid' ? paymentNote(payment, marks) : null;
  const view = orderPaymentStatusView({ kind, note });
  const validated = kind === 'paid' && !note && markOf(payment, marks)?.validation_state === 'validated';
  let label = view.label;
  if (validated) label = 'Pago validado';
  if (payment.state === 'partially_refunded') label = 'Reembolso parcial';
  if (isAddiUnderReview(payment)) label = 'Por revisar con Addi';
  else if (payment.state === 'pending' && payment.store_payment_method?.system_payment_method?.type === 'addi') {
    label = 'Esperando a Addi';
  }
  return { kind, label, note, detail: null, variant: view.variant, tint: view.tint };
}
