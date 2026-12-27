import type { BadgeVariant } from '../../../../../shared/components/badge/badge.component';

/**
 * QUI-1197 F4 · IA opcional del asistente de validación. Contratos de
 * `store/payment-center/payments/:ref/ai` y `assistant/ai-usage`.
 * Plan: odd/tasks/qui-1197-pagos-ia.md (sección API).
 */

export type PaymentAiStatus = 'disabled' | 'pending' | 'read' | 'unread' | 'no_balance' | 'no_receipt';
export type PaymentAiVerdictValue = 'CONSISTENT' | 'INCONSISTENT' | 'FRAUD_SUSPECTED' | 'INSUFFICIENT_DATA';
export type PaymentAiAnalysisStatus = 'pending' | 'done' | 'failed' | 'no_balance';
export type PaymentAiMatch = 'match' | 'diff' | 'unknown';
export type PaymentAiReuseReason = 'same_image' | 'same_reference_amount';
export type PaymentAiEngineKind = 'primary' | 'fallback';

export interface PaymentAiReceipt {
  amount: number | null;
  currency: string | null;
  occurred_at: string | null;
  bank: string | null;
  payer_name: string | null;
  reference: string | null;
  destination_account_last4: string | null;
  scheduled: boolean;
  edit_signals: string[];
  confidence: number | null;
}

export interface PaymentAiComparisonRow {
  field: string;
  label: string;
  receipt: string | number | null;
  payment: string | number | null;
  notice: string | number | null;
  match: PaymentAiMatch;
  /** Plain-language note: «Pagó desde Nequi», «Bancolombia no la envía» (T154). */
  note?: string | null;
}

export interface PaymentAiVerdict {
  value: PaymentAiVerdictValue;
  label: string;
  /** Never shown (T154): the score is the only number on the screen. */
  confidence: number | null;
  explanation: string;
}

export interface PaymentAiReuse {
  reused: boolean;
  matches: { ref: string; reason: PaymentAiReuseReason }[];
}

export interface PaymentAi {
  enabled: boolean;
  status: PaymentAiStatus;
  /** Verdict analysis of the shown reading; `pending` while it is queued or running. */
  analysis_status: PaymentAiAnalysisStatus | null;
  analyzed_at: string | null;
  engine: {
    vision: PaymentAiEngineKind | null;
    classifier: PaymentAiEngineKind | 'rules_only' | null;
  };
  receipt: PaymentAiReceipt | null;
  comparison: PaymentAiComparisonRow[];
  verdict: PaymentAiVerdict | null;
  /** Both models failed and the analysis stayed with rules only (`analysis_status = 'failed'`). */
  rules_explanation: string | null;
  reuse: PaymentAiReuse;
  can_reanalyze: boolean;
  /** Why the reading failed, in plain words and without a final period (`status = 'unread'`). */
  unread_reason?: string | null;
  /** An attempt failed and another one is on its way. */
  retrying?: boolean;
}

export interface PaymentAiReanalyzeResult {
  status: 'pending' | 'no_balance';
}

export interface AssistantAiUsage {
  enabled: boolean;
  balance: {
    allowed: boolean;
    level: string | null;
    paused_until: string | null;
    message: string | null;
    tier_label: string | null;
    windows?: unknown;
  };
  month: {
    from: string;
    receipt_reads: number;
    analyses: number;
    notice_parses: number;
    tokens: number;
  };
}

/**
 * Polling of «Lectura del comprobante» while it is pending: every 5 s for the
 * first 2 minutes, then every 30 s up to 10 minutes (the sweep runs every
 * 2 minutes plus queue and retry backoff). After that, an «Actualizar» button.
 */
export const PAYMENT_AI_POLL_MS = 5_000;
export const PAYMENT_AI_POLL_FAST_MS = 2 * 60_000;
export const PAYMENT_AI_POLL_SLOW_MS = 30_000;
export const PAYMENT_AI_POLL_MAX_MS = 10 * 60_000;

/** Delay before each poll tick (ms), following the schedule above. */
export function paymentAiPollDelays(): number[] {
  const delays: number[] = [];
  let elapsed = 0;
  while (elapsed + PAYMENT_AI_POLL_MS <= PAYMENT_AI_POLL_FAST_MS) {
    delays.push(PAYMENT_AI_POLL_MS);
    elapsed += PAYMENT_AI_POLL_MS;
  }
  while (elapsed + PAYMENT_AI_POLL_SLOW_MS <= PAYMENT_AI_POLL_MAX_MS) {
    delays.push(PAYMENT_AI_POLL_SLOW_MS);
    elapsed += PAYMENT_AI_POLL_SLOW_MS;
  }
  return delays;
}

/**
 * Something is still on its way: the reading, or the verdict of a reading that
 * already finished. The section keeps polling while this holds.
 */
export function isPaymentAiBusy(ai: Pick<PaymentAi, 'status' | 'analysis_status'> | null | undefined): boolean {
  return !!ai && (ai.status === 'pending' || ai.analysis_status === 'pending');
}

/** Subscription plans page («Mejorar plan»). */
export const PLANS_ROUTE = '/admin/subscription/plans';

export const PAYMENT_AI_STATUS_TEXT: Record<PaymentAiStatus, string> = {
  disabled: 'Apagado',
  pending: 'Pendiente',
  read: 'Leído',
  unread: 'No leído',
  no_balance: 'Sin saldo',
  no_receipt: 'Sin comprobante',
};

export const PAYMENT_AI_STATUS_VARIANTS: Record<PaymentAiStatus, BadgeVariant> = {
  disabled: 'neutral',
  pending: 'info',
  read: 'success',
  unread: 'warning',
  no_balance: 'warning',
  no_receipt: 'neutral',
};

export const PAYMENT_AI_STATUS_HINT: Record<PaymentAiStatus, string> = {
  disabled: '',
  pending: 'Estamos leyendo el comprobante. Esto puede tardar unos minutos.',
  read: '',
  unread: 'No pudimos leer el comprobante; puedes validarlo a mano.',
  no_balance: 'Sin saldo de IA: el asistente sigue solo con reglas.',
  no_receipt: 'Este pago no tiene comprobante para leer.',
};

export const PAYMENT_AI_RETRYING_TEXT = 'Reintentando';
export const PAYMENT_AI_RETRYING_HINT = 'El intento anterior no terminó bien. Estamos reintentando; no tienes que hacer nada.';

/** «No se pudo leer: <reason>.», with the way out for who can re-analyze. */
export function unreadHint(reason: string | null | undefined, canReanalyze: boolean): string {
  if (!reason) return PAYMENT_AI_STATUS_HINT.unread;
  return `No se pudo leer el comprobante: ${reason}. ${
    canReanalyze ? 'Usa «Volver a analizar» o valida el pago a mano.' : 'Puedes revisarlo a mano.'
  }`;
}

/** The reading is done but the AI balance ran out before the verdict (H2 r4). */
export const PAYMENT_AI_ANALYSIS_NO_BALANCE_TEXT =
  'Sin saldo de IA para comparar el comprobante: el asistente sigue solo con reglas.';

export const PAYMENT_AI_VERDICT_LABELS: Record<PaymentAiVerdictValue, string> = {
  CONSISTENT: 'Consistente',
  INCONSISTENT: 'Inconsistente',
  FRAUD_SUSPECTED: 'Sospecha de fraude',
  INSUFFICIENT_DATA: 'Datos insuficientes',
};

export const PAYMENT_AI_VERDICT_VARIANTS: Record<PaymentAiVerdictValue, BadgeVariant> = {
  CONSISTENT: 'success',
  INCONSISTENT: 'warning',
  FRAUD_SUSPECTED: 'error',
  INSUFFICIENT_DATA: 'neutral',
};

export const PAYMENT_AI_REUSE_REASON_TEXT: Record<PaymentAiReuseReason, string> = {
  same_image: 'misma imagen',
  same_reference_amount: 'misma referencia y valor',
};

/** Footnote about the engine path used (never says «IA validó»). */
export function engineFootnote(engine: PaymentAi['engine']): string {
  const parts: string[] = [];
  if (engine.vision === 'primary') parts.push('Leído con el modelo principal');
  else if (engine.vision === 'fallback') parts.push('Leído con el modelo de respaldo');
  if (engine.classifier === 'rules_only') parts.push('Análisis: solo reglas');
  else if (engine.classifier === 'fallback') parts.push('Análisis con el modelo de respaldo');
  return parts.join(' · ');
}
