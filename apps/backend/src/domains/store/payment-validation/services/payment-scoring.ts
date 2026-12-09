/**
 * QUI-1197 — puntaje y filtro duro del cruce pago ↔ aviso bancario.
 * Pesos del ticket 31, bandas del ticket 32, ventana y tolerancia del
 * ticket 22 (decisión D11). Puro: sin DI ni acceso a datos.
 */
import {
  AI_READ_NOTICE_LABEL,
  ASSISTANT_LIMITS,
  MatchablePayment,
  MatchBand,
  NoticeCandidate,
  ResolvedAssistantSettings,
  UNTRUSTED_NOTICE_LABEL,
} from '../payment-validation.types';

export interface ScorablePayment extends MatchablePayment {
  /** Referencia que el cliente escribió al subir el comprobante. */
  receipt_reference?: string | null;
}

export interface ScorableNotice {
  id: number;
  amount: number;
  occurred_at: Date;
  payer_name: string | null;
  reference: string | null;
  trusted: boolean;
}

/**
 * QUI-1197 F4 (H4): señales de la IA que mueven el puntaje. Solo existen con el
 * interruptor encendido y una lectura `done`; sin ellas `scoreCandidate` da el
 * mismo resultado de siempre, byte a byte.
 */
export interface ScoreAiSignals {
  /** El comprobante coincide con el aviso en valor exacto, fecha (±1 día) y cuenta si ambos la traen. */
  receipt_coherent: boolean;
  /** Referencia leída del comprobante; se usa solo si el pago no trae una escrita por el cliente. */
  receipt_reference: string | null;
  /** Veredicto FRAUD_SUSPECTED, o señales de edición con INCONSISTENT. */
  fraud: boolean;
  /** El comprobante ya se usó en otro pago de la tienda. */
  reused: boolean;
  /** El comprobante es de una transferencia programada. */
  scheduled: boolean;
  /** El aviso lo leyó la IA (formato desconocido): solo sugiere. */
  ai_read_notice?: boolean;
}

export const SCORE_WEIGHTS = Object.freeze({
  exact_amount: 40,
  time_10_min: 25,
  time_1_hour: 15,
  time_24_hours: 5,
  payer_name: 15,
  reference: 20,
  receipt_coherent: 10,
  unique_candidate: 10,
  fraud_penalty: -30,
});

export const BAND_THRESHOLDS = Object.freeze({ verified: 80, review: 50 });

export const NAME_SIMILARITY_MIN = 0.85;

const MS_PER_MINUTE = 60_000;
const AMOUNT_EPSILON = 0.005;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(Math.max(value, min), max);
}

/** Tolerancia en pesos: max(abs, valor × pct/100), cada parte dentro de su tope. */
export function amountTolerance(
  paymentAmount: number,
  settings: Pick<ResolvedAssistantSettings, 'amount_tolerance_abs' | 'amount_tolerance_pct'>,
): number {
  const abs = clamp(
    Number(settings.amount_tolerance_abs),
    0,
    ASSISTANT_LIMITS.max_amount_tolerance_abs,
  );
  const pct = clamp(
    Number(settings.amount_tolerance_pct),
    0,
    ASSISTANT_LIMITS.max_amount_tolerance_pct,
  );
  return Math.max(abs, (Math.abs(paymentAmount) * pct) / 100);
}

export function amountDifference(paymentAmount: number, noticeAmount: number): number {
  return Math.abs(Number(paymentAmount) - Number(noticeAmount));
}

export function isExactAmount(paymentAmount: number, noticeAmount: number): boolean {
  return amountDifference(paymentAmount, noticeAmount) < AMOUNT_EPSILON;
}

/** El valor del aviso coincide con el del pago, dentro de la tolerancia. */
export function amountMatches(
  paymentAmount: number,
  noticeAmount: number,
  settings: Pick<ResolvedAssistantSettings, 'amount_tolerance_abs' | 'amount_tolerance_pct'>,
): boolean {
  return (
    amountDifference(paymentAmount, noticeAmount) <=
    amountTolerance(paymentAmount, settings) + AMOUNT_EPSILON
  );
}

/** Ventana de tiempo: por defecto 10 min antes … 72 h después; POS ±pos_window_minutes. */
export function withinWindow(
  payment: Pick<MatchablePayment, 'registered_at' | 'channel'>,
  occurredAt: Date,
  settings: Pick<
    ResolvedAssistantSettings,
    'window_before_minutes' | 'window_after_minutes' | 'pos_window_minutes'
  >,
): boolean {
  const deltaMinutes =
    (occurredAt.getTime() - payment.registered_at.getTime()) / MS_PER_MINUTE;
  if (Number.isNaN(deltaMinutes)) return false;
  if (payment.channel === 'pos') {
    return Math.abs(deltaMinutes) <= settings.pos_window_minutes;
  }
  return (
    deltaMinutes >= -settings.window_before_minutes &&
    deltaMinutes <= settings.window_after_minutes
  );
}

function normalizeName(value: string | null | undefined): string[] {
  if (!value) return [];
  return value
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9*]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function tokensMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const aMasked = a.includes('*');
  const bMasked = b.includes('*');
  if (!aMasked && !bMasked) return false;
  // «JUA*» coincide con «JUAN»: el prefijo antes del primer asterisco.
  const prefix = (token: string) => token.slice(0, token.indexOf('*'));
  if (aMasked && bMasked) {
    const pa = prefix(a);
    const pb = prefix(b);
    return pa.length > 0 && pb.length > 0 && (pa.startsWith(pb) || pb.startsWith(pa));
  }
  const masked = aMasked ? a : b;
  const plain = aMasked ? b : a;
  const p = prefix(masked);
  return p.length > 0 && plain.startsWith(p);
}

/**
 * Similitud por conjunto de palabras: coincidencias / palabras del nombre
 * más corto. Exige al menos 2 palabras en el más corto (una sola palabra no
 * identifica a nadie). Tolera palabras enmascaradas («JUA* PER*»).
 */
export function nameSimilarity(a: string | null | undefined, b: string | null | undefined): number {
  const ta = normalizeName(a);
  const tb = normalizeName(b);
  const smaller = ta.length <= tb.length ? ta : tb;
  const larger = ta.length <= tb.length ? tb : ta;
  if (smaller.length < 2) return 0;
  const pool = [...larger];
  let matched = 0;
  for (const token of smaller) {
    const index = pool.findIndex((candidate) => tokensMatch(token, candidate));
    if (index >= 0) {
      matched += 1;
      pool.splice(index, 1);
    }
  }
  return matched / smaller.length;
}

export function normalizeReference(value: string | null | undefined): string {
  return (value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function describeDistance(minutes: number): string {
  const rounded = Math.round(minutes);
  if (rounded < 60) {
    return rounded === 1 ? '1 minuto de diferencia' : `${rounded} minutos de diferencia`;
  }
  const hours = Math.round(minutes / 60);
  if (hours < 48) {
    return hours === 1 ? '1 hora de diferencia' : `${hours} horas de diferencia`;
  }
  const days = Math.round(hours / 24);
  return `${days} días de diferencia`;
}

export function bandFor(score: number, ambiguous: boolean, trusted: boolean): MatchBand {
  if (score >= BAND_THRESHOLDS.verified && !ambiguous && trusted) return 'verified';
  if (score >= BAND_THRESHOLDS.review) return 'review';
  return 'no_match';
}

export function scoreCandidate(input: {
  payment: ScorablePayment;
  notice: ScorableNotice;
  ambiguous: boolean;
  settings: ResolvedAssistantSettings;
  ai?: ScoreAiSignals;
}): NoticeCandidate {
  const { payment, notice, ambiguous, settings, ai } = input;
  const positives: string[] = [];
  const negatives: string[] = [];
  let score = 0;

  if (isExactAmount(payment.amount, notice.amount)) {
    score += SCORE_WEIGHTS.exact_amount;
    positives.push('valor exacto');
  } else if (amountMatches(payment.amount, notice.amount, settings)) {
    positives.push('valor dentro de la tolerancia, no exacto');
  } else {
    negatives.push('valor distinto');
  }

  const distanceMinutes =
    Math.abs(notice.occurred_at.getTime() - payment.registered_at.getTime()) / MS_PER_MINUTE;
  if (distanceMinutes <= 10) score += SCORE_WEIGHTS.time_10_min;
  else if (distanceMinutes <= 60) score += SCORE_WEIGHTS.time_1_hour;
  else if (distanceMinutes <= 24 * 60) score += SCORE_WEIGHTS.time_24_hours;
  positives.push(describeDistance(distanceMinutes));

  if (nameSimilarity(payment.customer_name, notice.payer_name) >= NAME_SIMILARITY_MIN) {
    score += SCORE_WEIGHTS.payer_name;
    positives.push('nombre coincide');
  }

  const receiptRef = normalizeReference(payment.receipt_reference);
  if (receiptRef && receiptRef === normalizeReference(notice.reference)) {
    score += SCORE_WEIGHTS.reference;
    positives.push('referencia coincide');
  }

  // QUI-1197 F4 (H4): la IA solo aporta señales, cada una explicada. Con `ai`
  // ausente este bloque no ejecuta nada y el resultado es el de antes.
  const aiSignals: string[] = [];
  if (ai) {
    if (ai.receipt_coherent) {
      score += SCORE_WEIGHTS.receipt_coherent;
      aiSignals.push('comprobante coherente');
    }
    // La referencia que escribió el cliente manda; la leída por la IA solo la
    // reemplaza si el pago no trae ninguna (misma regla +20).
    const aiRef = normalizeReference(ai.receipt_reference);
    if (!receiptRef && aiRef && aiRef === normalizeReference(notice.reference)) {
      score += SCORE_WEIGHTS.reference;
      aiSignals.push('referencia del comprobante coincide');
    }
    if (ai.fraud) {
      score += SCORE_WEIGHTS.fraud_penalty;
      aiSignals.push('señales de fraude en el comprobante');
    }
    if (ai.reused) aiSignals.push('comprobante ya usado en otro pago');
    if (ai.scheduled) aiSignals.push('transferencia programada');
    if (ai.ai_read_notice) aiSignals.push('aviso leído con IA: solo sugiere');
  }

  if (!ambiguous) {
    score += SCORE_WEIGHTS.unique_candidate;
  } else {
    negatives.push('otro pago con el mismo valor en la ventana');
  }
  if (!notice.trusted) negatives.push('aviso no confiable');

  score = clamp(Math.round(score), 0, 100);
  const text = [...positives, ...aiSignals, ...negatives].join(', ');

  // Banda: `bandFor` sigue exigiendo aviso confiable y sin ambigüedad para
  // «verified». La IA nunca la sube: un aviso leído por IA o un comprobante con
  // señales de fraude topan en «review»; reutilizado o programado → «alert».
  let band = bandFor(score, ambiguous, notice.trusted);
  if (ai) {
    if ((ai.ai_read_notice || ai.fraud) && band === 'verified') band = 'review';
    if (ai.reused || ai.scheduled) band = 'alert';
  }

  const candidate: NoticeCandidate = {
    notice_id: notice.id,
    payment_ref: payment.ref,
    score,
    band,
    explanation: text.charAt(0).toUpperCase() + text.slice(1),
    ambiguous,
    // H10 r3: un aviso leído con IA (formato desconocido) nunca sale como confiable.
    trusted: notice.trusted && !ai?.ai_read_notice,
    trust_label: notice.trusted ? null : UNTRUSTED_NOTICE_LABEL,
  };
  if (ai) {
    if (aiSignals.length) candidate.ai_signals = aiSignals;
    if (ai.ai_read_notice) {
      candidate.ai_read_notice = true;
      if (notice.trusted) candidate.trust_label = AI_READ_NOTICE_LABEL;
    }
  }
  return candidate;
}
