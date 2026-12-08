/**
 * QUI-1197 — puntaje y filtro duro del cruce pago ↔ aviso bancario.
 * Pesos del ticket 31, bandas del ticket 32, ventana y tolerancia del
 * ticket 22 (decisión D11). Puro: sin DI ni acceso a datos.
 */
import {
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

function normalizeReference(value: string | null | undefined): string {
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
}): NoticeCandidate {
  const { payment, notice, ambiguous, settings } = input;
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

  // «Comprobante coherente» (+10) necesita lectura con IA: 0 en PR1.
  // «Señales de fraude» (−30): sin señales en PR1.

  if (!ambiguous) {
    score += SCORE_WEIGHTS.unique_candidate;
  } else {
    negatives.push('otro pago con el mismo valor en la ventana');
  }
  if (!notice.trusted) negatives.push('aviso no confiable');

  score = clamp(Math.round(score), 0, 100);
  const text = [...positives, ...negatives].join(', ');

  return {
    notice_id: notice.id,
    payment_ref: payment.ref,
    score,
    band: bandFor(score, ambiguous, notice.trusted),
    explanation: text.charAt(0).toUpperCase() + text.slice(1),
    ambiguous,
    trusted: notice.trusted,
    trust_label: notice.trusted ? null : UNTRUSTED_NOTICE_LABEL,
  };
}
