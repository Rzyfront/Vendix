import { AiVerdict, NoticeCandidate, PAYMENT_AI_LIMITS, ResolvedAssistantSettings } from '../payment-validation.types';
import { isExactAmount, pesos } from '../services/payment-scoring';

/**
 * QUI-1449 — reglas de la validación automática (en pruebas). Puro: sin DI ni
 * datos. Un pago se valida solo únicamente si se cumple TODO; cualquier duda lo
 * deja «Por validar» con el motivo que lee la persona. Se evalúan dos veces: al
 * barrer y otra vez dentro de la transacción que confirma.
 */
export type AutoReasonCode =
  | 'advance_payment'
  | 'not_pending'
  | 'before_activation'
  | 'partial_payment'
  | 'over_balance'
  | 'split_order'
  | 'on_delivery_pending'
  | 'digital_pending'
  | 'coupon_exhausted'
  | 'shared_account'
  | 'register_stock'
  | 'above_cap'
  | 'no_notice'
  | 'not_unique'
  | 'other_payment_same_amount'
  | 'repeated_notice'
  | 'notice_released'
  | 'notice_untrusted'
  | 'amount_not_exact'
  | 'account_not_confirmed'
  | 'receipt_amount_differs'
  | 'receipt_alert'
  | 'receipt_unread'
  | 'receipt_unconfirmed'
  | 'receipt_waiting'
  | 'below_threshold'
  | 'disclaimer_pending'
  | 'plan_not_included'
  | 'ai_off'
  | 'ai_unavailable'
  | 'receipt_missing';

export interface AutoReason {
  code: AutoReasonCode;
  text: string;
}

export interface AutoDecision {
  /** `waiting`: puede validarse solo más adelante. `blocked`: necesita una persona. */
  status: 'off' | 'ready' | 'waiting' | 'blocked';
  reasons: AutoReason[];
}

/** Falta aceptar el aviso de responsabilidad vigente: mientras tanto solo sugiere (QUI-1464). */
export const DISCLAIMER_PENDING: AutoDecision = Object.freeze({
  status: 'blocked',
  reasons: [
    {
      code: 'disclaimer_pending',
      text: 'La validación automática está en pausa: falta aceptar el aviso de responsabilidad en Pagos, en la pestaña del asistente.',
    },
  ],
}) as AutoDecision;

/** El plan de la tienda no incluye la automática: solo sugiere y conserva los ajustes (QUI-1522). */
export const PLAN_NOT_INCLUDED: AutoDecision = Object.freeze({
  status: 'blocked',
  reasons: [
    {
      code: 'plan_not_included',
      text: 'La validación automática está en pausa: tu plan no la incluye. Tus ajustes se conservan y una persona valida cada pago.',
    },
  ],
}) as AutoDecision;

/** Aviso candidato, leído de la base (nunca del puntaje). */
export interface AutoNotice {
  status: string;
  parse_status: string;
  signature_verified: boolean;
  forwarder_authorized: boolean;
  amount: number | null;
}

export interface AutoFacts {
  settings: Pick<ResolvedAssistantSettings, 'enabled' | 'mode' | 'ai_enabled' | 'auto_enabled_at' | 'auto_threshold' | 'auto_max_amount'>;
  /** La tienda tiene saldo de IA ahora. Sin IA la automática no decide (QUI-1522). */
  ai_available: boolean;
  payment: { source_type: string; amount: number; registered_at: Date };
  /** Por verificar: pendiente en una orden pendiente de pago, o ya cobrada (QUI-1488); sin rechazo vigente ni aviso ya reservado. */
  still_pending: boolean;
  covers_order: boolean;
  /** La transferencia es mayor que lo que hoy se debe de la orden. */
  exceeds_balance: boolean;
  /** Bloqueo propio de la orden que el confirmador no deja pasar. */
  order_block: 'split' | 'on_delivery' | 'digital' | 'coupon' | null;
  /** La tienda descuenta inventario de la bodega de la caja: hace falta la caja de una persona. */
  register_stock: boolean;
  /** Otra tienda de la organización también puede recibir en la cuenta del pago. */
  shared_account: boolean;
  candidates: NoticeCandidate[];
  notice: AutoNotice | null;
  /** Otra transferencia del mismo valor o muy parecido, cobrada o no, sigue sin su propio aviso: este podría ser el suyo. */
  other_payment_same_amount: boolean;
  /** Un aviso idéntico (valor, hora y cuenta) ya validó otro pago o fue descartado. */
  repeated_notice: boolean;
  /** Una persona ya revirtió una validación hecha con este aviso. */
  notice_released: boolean;
  receipt: ReceiptCheck;
}

/**
 * `clear`: la IA avaló el comprobante con ESTE aviso (sin aviso todavía, solo que
 * ya lo revisó), o está apagada. `unconfirmed`: lo revisó y no lo avaló.
 * `missing`: no hay comprobante que revisar.
 */
export interface ReceiptCheck {
  state: 'clear' | 'waiting' | 'unread' | 'unconfirmed' | 'missing';
  alert: boolean;
  /** Valor leído en el comprobante, solo si no es el del pago. */
  other_amount?: number;
}

const WAITING_CODES: readonly AutoReasonCode[] = ['no_notice', 'receipt_waiting', 'receipt_missing', 'ai_unavailable'];

export function decideAutoValidation(facts: AutoFacts): AutoDecision {
  const { settings, payment, candidates, notice } = facts;
  if (!settings.enabled || settings.mode !== 'auto' || !settings.auto_enabled_at) {
    return { status: 'off', reasons: [] };
  }
  const reasons: AutoReason[] = [];
  const add = (code: AutoReasonCode, text: string) => reasons.push({ code, text });

  // QUI-1522: valida la comparación de datos junto con la IA, nunca solo las reglas.
  if (!settings.ai_enabled) {
    add('ai_off', 'La validación automática requiere IA y está apagada: enciéndela en Pagos, en la pestaña del asistente.');
  } else if (!facts.ai_available) {
    add('ai_unavailable', 'La validación automática requiere IA y ahora no hay saldo de IA: se intenta de nuevo cuando vuelva, o valídalo a mano.');
  }
  if (payment.source_type === 'payment_request') {
    add('advance_payment', 'Los anticipos se validan a mano.');
  }
  if (!facts.still_pending) add('not_pending', 'El pago o su orden ya no están pendientes.');
  // `!(a >= b)` deja por fuera también una fecha inválida.
  if (!(payment.registered_at.getTime() >= settings.auto_enabled_at.getTime())) {
    add('before_activation', 'El pago se registró antes de activar la validación automática.');
  }
  if (!facts.covers_order) {
    add('partial_payment', 'La transferencia no cubre el saldo de la orden o hay otro pago por confirmar.');
  }
  if (facts.exceeds_balance) {
    add('over_balance', 'La transferencia supera el saldo de la orden: valídala a mano y revisa qué hacer con lo que sobra.');
  }
  if (facts.order_block === 'split') {
    add('split_order', 'La cuenta de esta orden está dividida: cobra cada parte desde la orden.');
  }
  if (facts.order_block === 'on_delivery') {
    add('on_delivery_pending', 'La orden también tiene un pago contra entrega sin recibir.');
  }
  if (facts.order_block === 'digital') {
    add('digital_pending', 'La orden también tiene un cobro en línea sin confirmar.');
  }
  if (facts.order_block === 'coupon') {
    add('coupon_exhausted', 'El cupón de esta orden ya no tiene usos disponibles: revísalo en la orden antes de cobrar.');
  }
  if (facts.register_stock) {
    add('register_stock', 'Tu tienda descuenta el inventario de la bodega de la caja: valida con tu caja abierta.');
  }
  if (facts.shared_account) {
    add('shared_account', 'Esta cuenta también la usan otras tiendas: confirma de cuál es el dinero.');
  }
  if (!(payment.amount > 0 && payment.amount <= settings.auto_max_amount)) {
    add('above_cap', 'El valor supera el tope de tu tienda para validar solo.');
  }

  const candidate = candidates[0];
  if (!candidate || !notice) {
    add('no_notice', 'Todavía no llega un aviso del banco que coincida con este pago.');
  } else {
    if (candidates.length !== 1 || candidate.ambiguous) {
      add('not_unique', 'Hay otro pago o aviso con el mismo valor en esas horas.');
    }
    if (facts.other_payment_same_amount) {
      add('other_payment_same_amount', 'Hay otra transferencia del mismo valor o muy parecido sin su propio aviso (cobrada, pendiente, rechazada o cancelada): este aviso podría ser de esa.');
    }
    if (facts.repeated_notice) {
      add('repeated_notice', 'Un aviso igual ya se usó para validar otro pago o alguien lo descartó.');
    }
    if (facts.notice_released) {
      add('notice_released', 'Alguien ya revirtió una validación hecha con este aviso.');
    }
    const authentic =
      notice.status === 'unassigned' &&
      notice.signature_verified === true &&
      notice.forwarder_authorized === true &&
      notice.parse_status === 'template' &&
      candidate.trusted &&
      !candidate.ai_read_notice;
    if (!authentic) add('notice_untrusted', 'No pudimos confirmar que el aviso sea del banco.');
    if (notice.amount == null || !isExactAmount(payment.amount, notice.amount)) {
      add('amount_not_exact', 'El valor del aviso no es exactamente el del pago.');
    }
    if (candidate.breakdown?.items.find((item) => item.key === 'account')?.state !== 'ok') {
      add('account_not_confirmed', 'No pudimos confirmar que el dinero llegó a la cuenta de destino del pago.');
    }
    if (!(candidate.score >= settings.auto_threshold)) {
      add('below_threshold', `El puntaje es ${candidate.score} y tu tienda pide ${settings.auto_threshold}.`);
    }
  }

  const fraud = candidate?.band === 'alert' || !!candidate?.breakdown?.items.some((item) => item.key === 'fraud');
  if (facts.receipt.other_amount != null) {
    add('receipt_amount_differs', `El comprobante dice ${pesos(facts.receipt.other_amount)} y el pago es de ${pesos(payment.amount)}.`);
  }
  if (facts.receipt.alert || fraud) add('receipt_alert', 'El comprobante tiene una alerta.');
  else if (facts.receipt.state === 'unconfirmed') {
    add('receipt_unconfirmed', 'La IA no pudo confirmar el comprobante: valídalo a mano.');
  }
  // Sin saldo ya se dijo por qué se espera.
  if (facts.receipt.state === 'waiting' && facts.ai_available) add('receipt_waiting', 'Estamos terminando de leer el comprobante.');
  if (facts.receipt.state === 'missing') {
    add('receipt_missing', 'Falta el comprobante: la IA lo revisa antes de validar solo. Súbelo o valida el pago a mano.');
  }
  if (facts.receipt.state === 'unread') {
    add('receipt_unread', 'No pudimos leer el comprobante para comprobar que no tenga alertas.');
  }

  if (!reasons.length) return { status: 'ready', reasons };
  const blocking = reasons.filter((reason) => !WAITING_CODES.includes(reason.code));
  return blocking.length ? { status: 'blocked', reasons: blocking } : { status: 'waiting', reasons };
}

/** Fila de `payment_ai_analyses` (lectura o análisis), la más nueva primero. */
export interface AnalysisFact {
  kind: string;
  status: string;
  attempts: number;
  notice_id: number | null;
  manual: boolean;
  verdict: string | null;
  result: unknown;
  receipt_sha256: string | null;
  created_at: Date;
  updated_at: Date;
}

/** Pasado este tiempo sin una fila de la IA, ya no se espera: revisa una persona. */
export const RECEIPT_WAIT_MAX_MS = 60 * 60_000;
const ALERT_VERDICTS: readonly AiVerdict[] = ['INCONSISTENT', 'FRAUD_SUSPECTED'];

type StoredRead = {
  amount?: number | null;
  scheduled?: boolean;
  rejected?: boolean;
  not_receipt?: boolean;
  edit_signals?: unknown[];
  reuse?: { reused?: boolean };
  no_retry?: boolean;
  /** Archivo al que corresponde la lectura, si el cliente volvió a subir el mismo. */
  receipt_key?: string;
};

/**
 * Filas del comprobante ACTUAL: las creadas desde su subida y, si el cliente
 * volvió a subir el mismo archivo, las de esa lectura, que se reutiliza con su
 * fecha anterior (`bindToReceipt`).
 */
export function rowsOfReceipt<T extends Pick<AnalysisFact, 'kind' | 'result' | 'created_at' | 'receipt_sha256'>>(
  rows: T[],
  receiptKey: string,
  uploadedAt: Date,
): T[] {
  const reused = new Set(
    rows
      .filter((row) => row.kind === 'receipt_read' && (row.result as StoredRead | null)?.receipt_key === receiptKey)
      .map((row) => row.receipt_sha256),
  );
  return rows.filter(
    (row) => row.created_at.getTime() >= uploadedAt.getTime() || (!!row.receipt_sha256 && reused.has(row.receipt_sha256)),
  );
}

/**
 * Qué sabe la IA del comprobante ACTUAL (`rows` ya viene filtrado con
 * `rowsOfReceipt`). Solo lo avala un `CONSISTENT` en el último análisis de ESTE
 * aviso; que la IA haya corrido no basta (QUI-1522). Con la IA apagada no se
 * espera nada, pero una alerta que ya exista sigue contando.
 */
export function checkReceipt(input: {
  has_receipt: boolean;
  ai_enabled: boolean;
  uploaded_at: Date;
  payment_amount: number;
  notice_id: number | null;
  rows: AnalysisFact[];
  now: number;
}): ReceiptCheck {
  const { rows, now } = input;
  if (!input.has_receipt) return { state: 'missing', alert: false };
  const reads = rows.filter((row) => row.kind === 'receipt_read');
  const analyses = rows.filter((row) => row.kind === 'classification');
  const resultOf = (row?: AnalysisFact) => (row?.result && typeof row.result === 'object' ? (row.result as StoredRead) : {});
  const lastRead = resultOf(reads.find((row) => row.status === 'done'));
  // El análisis de ESTE aviso, aunque después se haya analizado con otro que ya no aplica.
  const ofNotice = input.notice_id == null ? analyses : analyses.filter((row) => row.notice_id === input.notice_id);
  const lastVerdicts = [analyses, ofNotice].map((list) => list.find((row) => row.status === 'done')?.verdict);
  const alert =
    reads.some((row) => resultOf(row).reuse?.reused === true) ||
    lastRead.scheduled === true ||
    (lastRead.edit_signals?.length ?? 0) > 0 ||
    lastVerdicts.some((verdict) => ALERT_VERDICTS.includes(verdict as AiVerdict));
  const differs = lastRead.amount != null && !isExactAmount(input.payment_amount, Number(lastRead.amount));
  const found = { alert, ...(differs ? { other_amount: Number(lastRead.amount) } : {}) };
  if (!input.ai_enabled) return { state: 'clear', ...found };

  const step = (row: AnalysisFact | undefined, since: Date): ReceiptCheck['state'] => {
    if (!row) return now - since.getTime() > RECEIPT_WAIT_MAX_MS ? 'unread' : 'waiting';
    if (row.status === 'done') return 'clear';
    if (row.status === 'pending' || row.status === 'running') return 'waiting';
    // Sin saldo: el barrido repite el último automático cuando vuelve; uno pedido a mano, no.
    if (row.status === 'no_balance' && row === rows.find((other) => other.kind === row.kind && !other.manual)) return 'waiting';
    const retries =
      row.status === 'failed' &&
      row.attempts < PAYMENT_AI_LIMITS.job_attempts &&
      !resultOf(row).no_retry &&
      now - row.updated_at.getTime() < PAYMENT_AI_LIMITS.retry_grace_ms;
    return retries ? 'waiting' : 'unread';
  };
  const read = step(reads[0], input.uploaded_at);
  if (read !== 'clear') return { state: read, ...found };
  // Lo que la propia foto niega, o sin valor que comparar: no hay nada que avalar.
  if (lastRead.not_receipt === true || lastRead.rejected === true || lastRead.amount == null) {
    return { state: 'unconfirmed', ...found };
  }
  // Tope gastado sin analizar este aviso: ya no se analizará solo.
  const capped = analyses.filter((row) => !row.manual).length >= PAYMENT_AI_LIMITS.max_auto_analyses_per_receipt;
  if (!ofNotice.length && capped) return { state: 'unconfirmed', ...found };
  const analysis = step(ofNotice[0] ?? analyses[0], reads[0].updated_at);
  if (analysis !== 'clear') return { state: analysis, ...found };
  // Sin análisis de este aviso se espera: el barrido lo pide.
  if (!ofNotice.length) return { state: 'waiting', ...found };
  // Sin aviso el veredicto aún no decide: al llegar uno se analiza de nuevo.
  const endorsed = input.notice_id == null || ofNotice[0].verdict === 'CONSISTENT';
  return { state: endorsed ? 'clear' : 'unconfirmed', ...found };
}
