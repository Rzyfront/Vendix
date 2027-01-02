import type { BadgeVariant } from '../../../../../shared/components/badge/badge.component';

/**
 * QUI-1197 · Módulo Pagos — contratos de la API `store/payment-center` (PR1).
 * Fuente del backend: `apps/backend/src/domains/store/payment-validation/`.
 */

export const PAYMENTS_VIEW_PERMISSION = 'store:payments:view';
export const PAYMENTS_VALIDATE_PERMISSION = 'store:payments:validate';
/** Any of them creates bank accounts (`POST store/payments/bank-accounts`). */
export const BANK_ACCOUNT_CREATE_PERMISSIONS = ['store:settings:write', 'store:payment_methods:manage'] as const;

export type PaymentListSource =
  | 'order_payment'
  | 'payment_request'
  | 'layaway_payment'
  | 'lodging_payment'
  | 'lodging_deposit'
  | 'service_deposit'
  | 'ar_payment'
  | 'route_stop'
  | 'wallet_topup';
export type PaymentValidationState = 'not_required' | 'pending' | 'validated' | 'rejected';
export type PaymentValidator = 'manual' | 'assistant';
export type MatchBand = 'verified' | 'review' | 'no_match' | 'alert';
export type NoticeStatus = 'unassigned' | 'assigned' | 'untrusted' | 'discarded';

export interface PaymentOrigin {
  type: string;
  id: number | null;
  number: string | null;
  order_id: number | null;
  payment_request_id: number | null;
  layaway_plan_id: number | null;
  reservation_id: number | null;
}

/** `neutral`: it is normal that it is missing (the bank never sends it…), not a failure. */
export type ScoreItemState = 'ok' | 'partial' | 'missing' | 'against' | 'neutral';

export interface ScoreItem {
  key: string;
  state: ScoreItemState;
  text: string;
  points: number;
  max: number;
  /** Adds if present, but it is never needed to reach «Verificado». */
  optional: boolean;
}

export interface ScoreBreakdown {
  conclusion: string;
  items: ScoreItem[];
  verified_from: number;
}

export interface NoticeCandidate {
  notice_id: number;
  payment_ref: string;
  score: number;
  band: MatchBand;
  explanation: string;
  ambiguous: boolean;
  trusted: boolean;
  /** Visible label of an untrusted candidate (D18 of PR1): it only validates by hand. */
  trust_label?: string | null;
  /** QUI-1197 F4 · Signals the AI added to the score, one line each (empty without AI). */
  ai_signals?: string[];
  /** QUI-1197 F4 · The notice was read by AI: it only suggests, never validates. */
  ai_read_notice?: boolean;
  /** The score explained item by item, in plain words (T153). */
  breakdown?: ScoreBreakdown;
}

export interface PaymentCenterItem {
  ref: string;
  source_type: PaymentListSource;
  source_id: number;
  origin: PaymentOrigin;
  customer: { id: number | null; name: string } | null;
  method: { type: string | null; name: string | null } | null;
  bank_account: { id: number; name: string; last4: string | null } | null;
  amount: number;
  currency: string | null;
  state: string;
  validation_state: PaymentValidationState;
  /** Who validated it: a person or the assistant (QUI-1449). */
  validation_source?: PaymentValidator | null;
  /** QUI-1488 · The money was already charged: verifying it does not move it. */
  collected?: boolean;
  /** Pago de una mesa: verificarlo no emite la factura. */
  at_table?: boolean;
  /** The store receives notices from its bank; without them the mark reads «Sin verificar». */
  bank_connected?: boolean;
  has_receipt: boolean;
  channel: string | null;
  created_at: string | null;
  paid_at: string | null;
  /** Solo en la cola «Por verificar». */
  registered_at?: string | null;
  /** Mejor candidato (cola con el asistente activo). */
  match?: NoticeCandidate | null;
}

export interface PaymentActor {
  id: number | null;
  name: string | null;
}

export interface PaymentHistoryItem {
  at: string;
  action: string;
  actor: PaymentActor | null;
  reason: string | null;
}

/** `waiting`: it may still be validated alone. `blocked`: it needs a person. */
export interface AutoValidationView {
  status: 'ready' | 'waiting' | 'blocked';
  reasons: { code: string; text: string }[];
}

export interface PaymentCenterDetail extends PaymentCenterItem {
  reference: string | null;
  order_state: string | null;
  /** Revertir la validación también quita la propina de la orden. */
  revert_removes_tip?: boolean;
  /** `false`: reverting only leaves the payment «Por verificar» again (QUI-1488). */
  revert_voids_payment?: boolean;
  description: string | null;
  receipt: {
    available: boolean;
    url: string | null;
    /** Firmada con `Content-Disposition: attachment` (QUI-1197, «Descargar»). */
    download_url?: string | null;
    expires_in_seconds: number | null;
    uploaded_at: string | null;
    /** QUI-1351 — quién subió el comprobante vigente. */
    uploaded_by?: string | null;
  };
  validation: {
    state: PaymentValidationState;
    source: string | null;
    validated_by: PaymentActor | null;
    validated_at: string | null;
    rejected_by: PaymentActor | null;
    rejected_at: string | null;
    reason: string | null;
    score: number | null;
    explanation: string | null;
  };
  /** Why it was not validated alone; null while the automatic validation is off. */
  auto_validation?: AutoValidationView | null;
  matched_notice: {
    id: number;
    bank: string | null;
    amount: number | null;
    currency: string | null;
    occurred_at: string | null;
    payer_name: string | null;
    payer_bank?: string | null;
    destination_account_last4: string | null;
    reference: string | null;
    /** Mail it came through and account that received the money. */
    source?: { name: string; email: string | null } | null;
    destination_account_name?: string | null;
    used_at: string | null;
    method: string | null;
  } | null;
  history: PaymentHistoryItem[];
}

export interface PaymentCenterSummary {
  total_received: { amount: number; count: number };
  pending_validation: { amount: number; count: number };
  validated_today: { amount: number; count: number };
  rejected: { count: number };
}

/** Aviso descartado: solo estado, motivo y fecha (no es un aviso bancario). */
export interface BankNotice {
  id: number;
  status: NoticeStatus;
  received_at: string | null;
  reason?: string | null;
  bank?: string | null;
  amount?: number | null;
  currency?: string | null;
  occurred_at?: string | null;
  destination_account_last4?: string | null;
  payer_name?: string | null;
  /** Bank the money came from, when the notice says it (Nequi). */
  payer_bank?: string | null;
  reference?: string | null;
  parse_status?: string;
  suggestion_only?: boolean;
  trust?: {
    signature_method: string;
    signature_verified: boolean;
    forwarder_authorized: boolean;
    reason: string | null;
  };
  used_by?: { payment_ref: string; used_at: string | null } | null;
  /** «Sin leer / revisar» (D18 of PR1): the notice was not read safely. */
  review?: { needed: boolean; label: string | null; reason: string | null };
  /** Original email (.eml) download, while it is kept. */
  raw?: { available: boolean; expires_at: string | null };
  /** Mail it came through; null for the ones from before having several. */
  source?: { id: number; name: string; email: string | null } | null;
  /** The notice this one is a copy of; null in a copy = nobody has said yet whose payment it is. */
  duplicate_of_notice_id?: number | null;
}

export interface CandidatesResult {
  assistant_enabled: boolean;
  candidates: NoticeCandidate[];
}

export interface Page<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/** Filtros del listado (ticket 6). Las listas viajan como valores repetidos. */
export interface PaymentCenterFilters {
  page: number;
  limit: number;
  date_from?: string | null;
  date_to?: string | null;
  state?: string[];
  validation_state?: string[];
  validation_source?: string[];
  method_type?: string[];
  bank_account_id?: number[];
  source?: string[];
  channel?: string[];
  has_receipt?: boolean | null;
  amount_min?: number | null;
  amount_max?: number | null;
  search?: string;
  sort_by?: 'created_at' | 'amount';
  sort_order?: 'asc' | 'desc';
  /** `false` skips the assistant suggestion per row (the export does not use it). */
  include_match?: boolean;
}

export interface NoticeFilters {
  page: number;
  limit: number;
  status?: string[];
  date_from?: string | null;
  date_to?: string | null;
  search?: string;
  /** Only «Sin leer / revisar» notices (not discarded, incomplete reading). */
  needs_review?: boolean;
}

/**
 * Explicit «I checked it in my bank» flags. Each risk is confirmed on its own:
 * an untrusted or doubtfully read notice, and a manual link outside the
 * payment window or to an account not configured.
 */
export interface Acknowledgements {
  acknowledge_untrusted?: boolean;
  acknowledge_warnings?: boolean;
}

export interface ValidateResult {
  payment_ref: string;
  status: 'validated';
  notice_id: number | null;
  score: number | null;
  explanation: string | null;
  warning: string | null;
  /** La orden que este cobro dejó pagada, para sacar su ticket. */
  order_id?: number;
  payment_id?: number;
  /** El pago de la orden se registra después de responder. */
  await_payment?: boolean;
  /** `false`: este cobro no emite la factura. */
  invoice?: boolean;
}

export interface StoreBankAccount {
  id: number;
  name: string;
  bank_name: string | null;
  last4: string | null;
}

export interface RevertResult {
  ref: string;
  order_id: number | null;
  released_notice_id: number | null;
  warning?: string;
}

// ------------------------------------------------------------------ etiquetas

export const SOURCE_LABELS: Record<PaymentListSource, string> = {
  order_payment: 'Orden',
  payment_request: 'Anticipo',
  layaway_payment: 'Plan separe',
  lodging_payment: 'Reserva',
  lodging_deposit: 'Depósito de reserva',
  service_deposit: 'Anticipo de reserva',
  ar_payment: 'Abono de cartera',
  route_stop: 'Cobro en ruta',
  wallet_topup: 'Recarga de saldo',
};

/** Mark of a transfer inside its order (`orders/:id/verification`). */
export interface TransferMark {
  payment_id: number;
  ref: string;
  validation_state: PaymentValidationState;
  collected: boolean;
  bank_connected: boolean;
}

/** QUI-1520 · Vendix seal of an order (`orders/seals`); an order without one is shown as always. */
export interface OrderPaymentSeal {
  order_id: number;
  status: 'validated' | 'possible_fraud';
  /** Payment the seal leads to. */
  payment_ref: string;
  /** 0-100; null without a bank notice to score it, or when the score did not weigh the alert. */
  score: number | null;
  /** Why the receipt is doubted; null on the green seal. */
  alert: 'reused' | 'scheduled' | 'altered' | null;
  validated_at: string | null;
}

/** Why an order with its payment validated is still open (`orders/:id/auto-finish`, QUI-1489). */
export interface OrderAutoFinishStatus {
  status: 'waiting' | 'failed';
  message: string;
}

export const STATE_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  authorized: 'Autorizado',
  succeeded: 'Pagado',
  captured: 'Pagado',
  failed: 'Fallido',
  cancelled: 'Anulado',
  refunded: 'Reembolsado',
  partially_refunded: 'Reembolso parcial',
};

export const VALIDATION_LABELS: Record<PaymentValidationState, string> = {
  not_required: 'No requiere',
  pending: 'Por verificar',
  validated: 'Verificado',
  rejected: 'Rechazado o no llegó',
};

/** Collected money that never reached the bank. */
export const NOT_ARRIVED_LABEL = 'No llegó';
/** Nobody can say «no ha llegado» without notices from the bank. */
export const UNCONNECTED_LABEL = 'Sin verificar';

export const VALIDATED_BY_ASSISTANT_LABEL = 'Verificado por el asistente';

/** Filter «Verificado por» of the list. */
export const VALIDATOR_LABELS: Record<PaymentValidator, string> = {
  assistant: 'El asistente',
  manual: 'Una persona',
};

export const VALIDATION_VARIANTS: Record<PaymentValidationState, BadgeVariant> = {
  not_required: 'neutral',
  pending: 'warning',
  validated: 'success',
  rejected: 'error',
};

export const BAND_LABELS: Record<MatchBand, string> = {
  verified: 'Verificado',
  review: 'Revisar',
  no_match: 'Sin coincidencia',
  alert: 'Alerta',
};

export const BAND_VARIANTS: Record<MatchBand, BadgeVariant> = {
  verified: 'success',
  review: 'warning',
  no_match: 'neutral',
  alert: 'error',
};

export const NOTICE_STATUS_LABELS: Record<NoticeStatus, string> = {
  unassigned: 'Sin asignar',
  assigned: 'Asignado',
  untrusted: 'No confiable',
  discarded: 'Descartado',
};

export const NOTICE_STATUS_VARIANTS: Record<NoticeStatus, BadgeVariant> = {
  unassigned: 'info',
  assigned: 'success',
  untrusted: 'warning',
  discarded: 'neutral',
};

export const CHANNEL_LABELS: Record<string, string> = {
  pos: 'POS',
  ecommerce: 'Tienda en línea',
  agent: 'Agente',
  whatsapp: 'WhatsApp',
  marketplace: 'Marketplace',
};

export const METHOD_TYPE_LABELS: Record<string, string> = {
  cash: 'Efectivo',
  card: 'Tarjeta',
  bank_transfer: 'Transferencia',
  voucher: 'Voucher',
  wompi: 'Wompi',
  addi: 'Addi',
  wallet: 'Billetera',
  cash_on_delivery: 'Contra entrega',
  paypal: 'PayPal',
};

export const BANK_LABELS: Record<string, string> = {
  bancolombia: 'Bancolombia',
  bbva: 'BBVA',
  davivienda: 'Davivienda',
  nequi: 'Nequi',
  daviplata: 'Daviplata',
};

/** Acciones del historial (eventos de orden, anticipo y validación). */
export const HISTORY_LABELS: Record<string, string> = {
  created: 'Solicitud creada',
  receipt_submitted: 'Comprobante enviado',
  confirmed: 'Pago confirmado',
  validated: 'Pago verificado',
  auto_validated: VALIDATED_BY_ASSISTANT_LABEL,
  rejected: 'Pago rechazado',
  not_arrived: 'Marcado como «No llegó»',
  validation_reverted: 'Verificación revertida',
  notice_linked: 'Aviso del banco enlazado',
  notice_released: 'Aviso del banco liberado',
  payment_registered: 'Pago registrado',
  payment_received: 'Pago recibido',
  payment_confirmed: 'Pago confirmado',
  payment_rejected: 'Pago rechazado',
  payment_cancelled: 'Pago anulado',
  payment_refunded: 'Pago reembolsado',
  refund_created: 'Reembolso creado',
  refund_resolved: 'Reembolso resuelto',
  receipt_uploaded: 'Comprobante subido',
  payment_receipt_uploaded: 'Comprobante subido por la tienda',
  payment_receipt_replaced: 'Comprobante reemplazado',
  state_changed: 'Cambio de estado de la orden',
};

/** The copy of a payment already received through another mail (QUI-1467). */
export const DUPLICATE_SOURCE_REASON = 'duplicate_source';

export const isSourceCopy = (notice: BankNotice): boolean => notice.trust?.reason === DUPLICATE_SOURCE_REASON;

/** Set aside when the same payment arrived through another store's mail: no store uses it yet. */
export const WAITING_STORE_TEXT = 'El mismo pago llegó por el correo de otra tienda: no se usa mientras no se diga de cuál es';

/** Motivo legible de un aviso no confiable o descartado (`status_reason`). */
export const NOTICE_REASON_LABELS: Record<string, string> = {
  not_bank_sender: 'No viene de un banco admitido',
  manual_forward: 'Reenviado a mano: tiene que ser automático',
  bank_not_supported: 'De un banco que todavía no se admite',
  not_payment_notice: 'No es un aviso de transferencia',
  unsigned: 'Sin firma del banco',
  forwarder_not_authorized: 'Reenviado desde un correo que no está en la lista',
  other_mailbox: 'Llegó a la dirección de otro correo: copia en el reenvío la dirección de Vendix del correo que lo envió',
  manual: 'Descartado a mano',
  source_paused: 'Llegó por un correo que está en pausa',
  source_removed: 'Llegó por un correo que quitaste',
  [DUPLICATE_SOURCE_REASON]: 'El mismo pago ya había llegado por otro correo: cuenta una sola vez',
};

/** Why a notice is not trusted, in plain words, next to the suggestion (T153). */
export const UNTRUSTED_WHY: Record<string, string> = {
  unsigned: 'No pudimos comprobar que el correo lo haya firmado el banco.',
  forwarder_not_authorized: 'Llegó reenviado desde un correo que no está en la lista del asistente.',
  other_mailbox: 'El reenvío usa la dirección de Vendix de otro correo de la lista. Copia la del correo que lo envió.',
  source_paused: 'Llegó por un correo que está en pausa.',
  source_removed: 'Llegó por un correo que quitaste de la lista.',
};

/** «25 de 25», «opcional, hasta +15» for a reinforcement that is not there, or «−30». */
export function scorePointsText(item: ScoreItem): string {
  if (item.points < 0) return `−${Math.abs(item.points)}`;
  if (item.optional) return item.points > 0 ? `+${item.points}` : `opcional, hasta +${item.max}`;
  return `${item.points} de ${item.max}`;
}

export function historyLabel(action: string): string {
  return HISTORY_LABELS[action] ?? action.replace(/_/g, ' ');
}

export function noticeReasonLabel(reason: string | null | undefined): string {
  if (!reason) return '';
  return NOTICE_REASON_LABELS[reason] ?? reason.replace(/_/g, ' ');
}

export function bankLabel(bank: string | null | undefined): string {
  if (!bank) return 'Banco no identificado';
  return BANK_LABELS[bank] ?? bank;
}

export function originLabel(item: Pick<PaymentCenterItem, 'source_type' | 'origin'>): string {
  const base = SOURCE_LABELS[item.source_type] ?? 'Origen';
  const number = item.origin?.number;
  return number ? `${base} ${number.startsWith('#') ? number : `#${number}`}` : base;
}

/** Sources whose money can be marked verified; the others only once it was collected. */
export function isVerifiable(item: Pick<PaymentCenterItem, 'source_type' | 'collected'>): boolean {
  return !!item.collected || item.source_type === 'order_payment' || item.source_type === 'payment_request';
}

/** Ruta del admin del origen enlazado; `null` si no tiene pantalla propia. */
export function originRoute(item: Pick<PaymentCenterItem, 'source_type' | 'origin'>): string[] | null {
  const origin = item.origin;
  switch (item.source_type) {
    case 'order_payment':
      return origin?.order_id ? ['/admin/orders', String(origin.order_id)] : null;
    case 'layaway_payment':
      return origin?.layaway_plan_id ? ['/admin/orders/layaway', String(origin.layaway_plan_id)] : null;
    case 'payment_request':
      return ['/admin/reservations/payment-requests'];
    case 'lodging_payment':
    case 'lodging_deposit':
      return ['/admin/hospitality/front-desk'];
    case 'service_deposit':
      return ['/admin/reservations'];
    case 'ar_payment':
      return ['/admin/cartera/receivables'];
    case 'route_stop':
      return origin?.id ? ['/admin/orders/rutas', String(origin.id)] : ['/admin/orders/rutas'];
    case 'wallet_topup':
      return origin?.id ? ['/admin/customers', String(origin.id)] : null;
    default:
      return null;
  }
}

/** Un aviso no descartado con valor y fecha se puede enlazar (ticket 13). */
export function isNoticeLinkable(notice: BankNotice): boolean {
  return (
    (notice.status === 'unassigned' || notice.status === 'untrusted') &&
    !notice.used_by &&
    notice.amount != null &&
    !!notice.occurred_at
  );
}

export const NEEDS_REVIEW_LABEL = 'Sin leer / revisar';

/** The notice was not read safely (unknown format, or amount without a sure account). */
export function noticeNeedsReview(notice: BankNotice): boolean {
  return notice.review ? notice.review.needed : !!notice.suggestion_only;
}

/** Fila de la bandeja: «Sin leer / revisar» cuando el aviso no se leyó con seguridad. */
export function noticeDisplayStatus(notice: BankNotice): { label: string; variant: BadgeVariant } {
  if (notice.status !== 'discarded' && notice.status !== 'assigned' && noticeNeedsReview(notice)) {
    return { label: notice.review?.label || NEEDS_REVIEW_LABEL, variant: 'warning' };
  }
  return { label: NOTICE_STATUS_LABELS[notice.status], variant: NOTICE_STATUS_VARIANTS[notice.status] };
}

/** Order states in Spanish (same wording as the orders list). */
export const ORDER_STATE_LABELS: Record<string, string> = {
  draft: 'Borrador',
  created: 'Creada',
  pending_payment: 'Pago pendiente',
  pending_delivery: 'Pendiente de despacho',
  processing: 'Procesando',
  shipped: 'Enviada',
  delivered: 'Entregada',
  cancelled: 'Cancelada',
  refunded: 'Reembolsada',
  partially_refunded: 'Reembolso parcial',
  finished: 'Finalizada',
};

export function orderStateLabel(state: string | null | undefined): string {
  if (!state) return '';
  return ORDER_STATE_LABELS[state] ?? state;
}

/**
 * Notice a queue row may validate with in one click: only a non-ambiguous
 * «Verificado» or «Revisar» suggestion. «Alerta» and «Sin coincidencia» never
 * consume a notice from the row (the person decides in the detail).
 */
export function rowNoticeId(match: NoticeCandidate | null | undefined): number | undefined {
  if (!match || match.ambiguous) return undefined;
  return match.band === 'verified' || match.band === 'review' ? match.notice_id : undefined;
}
