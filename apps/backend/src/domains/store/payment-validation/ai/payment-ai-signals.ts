/**
 * QUI-1197 F4 — lógica pura de la IA del asistente de pagos (H3, H4, H8, H9).
 * Sin DI ni acceso a datos: comparación campo a campo del comprobante contra el
 * pago y contra el aviso, señales para el puntaje, motivo en una línea y llaves
 * de deduplicación. La IA solo aporta señales; nada de aquí valida un pago.
 */
import { createHash } from 'node:crypto';
import {
  AI_VERDICT_LABELS,
  AiComparisonRow,
  AiVerdict,
  PaymentSourceType,
  ReceiptReading,
} from '../payment-validation.types';
import {
  ScoreAiSignals,
  isExactAmount,
  nameSimilarity,
  NAME_SIMILARITY_MIN,
  normalizeReference,
} from '../services/payment-scoring';
import {
  DEFAULT_STORE_TIMEZONE,
  localDateString,
  zonedWallClockToUtc,
} from '../../../../common/utils/store-timezone.util';

const DAY_MS = 24 * 3_600_000;
/** Hora del comprobante vs hora del aviso: más de esto es otra transferencia (H1 r1). */
export const RECEIPT_NOTICE_TIME_TOLERANCE_MS = 15 * 60_000;

/** Datos del pago registrado que entran a la comparación. */
export interface ComparisonPayment {
  amount: number;
  registered_at: Date;
  customer_name: string | null;
  /** Referencia escrita por el cliente al subir el comprobante. */
  receipt_reference: string | null;
  destination_account_last4: string | null;
  bank: string | null;
}

/** Datos del aviso candidato que entran a la comparación. */
export interface ComparisonNotice {
  amount: number | null;
  occurred_at: Date | null;
  payer_name: string | null;
  reference: string | null;
  destination_account_last4: string | null;
  bank: string | null;
}

export type ReuseReason = 'same_image' | 'same_reference_amount';

/** Resumen de reutilización (H9) guardado con la lectura. */
export interface ReuseSummary {
  reused: boolean;
  reasons: ReuseReason[];
  matches: Array<{ ref: string; reason: ReuseReason }>;
}

export const EMPTY_REUSE: ReuseSummary = Object.freeze({ reused: false, reasons: [], matches: [] }) as ReuseSummary;

export function buildReuseSummary(matches: Array<{ ref: string; reason: ReuseReason }>): ReuseSummary {
  const reasons = [...new Set(matches.map((m) => m.reason))];
  return { reused: matches.length > 0, reasons, matches };
}

/** Día calendario en la zona de la tienda, como número de día, de una fecha absoluta. */
function localDayNumber(date: Date, tz: string): number {
  return receiptDayNumber(localDateString(date, tz)) ?? Math.floor(date.getTime() / DAY_MS);
}

/** `YYYY-MM-DDTHH:mm` o `YYYY-MM-DD` (hora local de la tienda) → número de día. */
function receiptDayNumber(value: string | null): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? '').trim());
  if (!m) return null;
  const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS;
  return Number.isFinite(day) ? Math.floor(day) : null;
}

function sameDayWithinOne(receiptDay: number | null, other: Date | null, tz: string): boolean | null {
  if (receiptDay == null || !other || Number.isNaN(other.getTime())) return null;
  return Math.abs(receiptDay - localDayNumber(other, tz)) <= 1;
}

/** Hora del comprobante (`HH:mm` en la zona de la tienda) a ±15 min del aviso; null sin hora. */
function timeWithinTolerance(receiptAt: string | null, other: Date | null, tz: string): boolean | null {
  const at = parseLocalDateTime(receiptAt, tz);
  if (!at || !other || Number.isNaN(other.getTime())) return null;
  return Math.abs(at.getTime() - other.getTime()) <= RECEIPT_NOTICE_TIME_TOLERANCE_MS;
}

function norm(value: string | null | undefined): string {
  return String(value ?? '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function banksAgree(a: string | null, b: string | null): boolean | null {
  const x = norm(a);
  const y = norm(b);
  if (!x || !y) return null;
  return x === y || x.includes(y) || y.includes(x);
}

function refsAgree(a: string | null, b: string | null): boolean | null {
  const x = normalizeReference(a);
  const y = normalizeReference(b);
  if (!x || !y) return null;
  return x === y;
}

function last4Agree(a: string | null, b: string | null): boolean | null {
  const x = String(a ?? '').replace(/\D/g, '').slice(-4);
  const y = String(b ?? '').replace(/\D/g, '').slice(-4);
  if (x.length < 4 || y.length < 4) return null;
  return x === y;
}

function namesAgree(a: string | null, b: string | null): boolean | null {
  // Una sola palabra no identifica a nadie (misma regla del puntaje): sin dato.
  const words = (v: string | null) => String(v ?? '').trim().split(/\s+/).filter(Boolean).length;
  if (words(a) < 2 || words(b) < 2) return null;
  return nameSimilarity(a, b) >= NAME_SIMILARITY_MIN;
}

function amountsAgree(a: number | null, b: number | null): boolean | null {
  if (a == null || b == null || !Number.isFinite(a) || !Number.isFinite(b)) return null;
  return isExactAmount(a, b);
}

/** match si todas las comparaciones posibles coinciden; diff si alguna difiere; unknown si no hay ninguna. */
function verdictOf(checks: Array<boolean | null>): 'match' | 'diff' | 'unknown' {
  const real = checks.filter((c): c is boolean => c !== null);
  if (!real.length) return 'unknown';
  return real.every(Boolean) ? 'match' : 'diff';
}

export interface ReceiptComparison {
  rows: AiComparisonRow[];
  /**
   * El comprobante cuadra con el aviso (H1 r1): valor exacto y fecha ±1 día;
   * ningún dato comparable en contra (cuenta, referencia, pagador, hora ±15 min);
   * y al menos un dato que identifique la transferencia coincide (referencia,
   * pagador u hora). Valor y fecha solos los cumple cualquier comprobante fabricado.
   */
  coherent_with_notice: boolean;
}

/** Comparación campo a campo (H3, ticket 31): comprobante vs pago vs aviso. */
export function compareReceipt(
  receipt: ReceiptReading | null,
  payment: ComparisonPayment,
  notice: ComparisonNotice | null,
  tz: string = DEFAULT_STORE_TIMEZONE,
): ReceiptComparison {
  const r = receipt;
  const rDay = receiptDayNumber(r?.occurred_at ?? null);
  const noticeAmount = notice?.amount ?? null;

  const amountVsPayment = amountsAgree(r?.amount ?? null, payment.amount);
  const amountVsNotice = amountsAgree(r?.amount ?? null, noticeAmount);
  const dateVsPayment = sameDayWithinOne(rDay, payment.registered_at, tz);
  const dateVsNotice = sameDayWithinOne(rDay, notice?.occurred_at ?? null, tz);
  const timeVsNotice = timeWithinTolerance(r?.occurred_at ?? null, notice?.occurred_at ?? null, tz);
  const refVsNotice = refsAgree(r?.reference ?? null, notice?.reference ?? null);
  const payerVsNotice = namesAgree(r?.payer_name ?? null, notice?.payer_name ?? null);
  const last4VsPayment = last4Agree(r?.destination_account_last4 ?? null, payment.destination_account_last4);
  const last4VsNotice = last4Agree(r?.destination_account_last4 ?? null, notice?.destination_account_last4 ?? null);

  const rows: AiComparisonRow[] = [
    {
      field: 'amount',
      label: 'Valor',
      receipt: r?.amount ?? null,
      payment: payment.amount,
      notice: noticeAmount,
      match: verdictOf([amountVsPayment, amountVsNotice]),
    },
    {
      field: 'occurred_at',
      label: 'Fecha y hora',
      receipt: r?.occurred_at ?? null,
      payment: payment.registered_at.toISOString(),
      notice: notice?.occurred_at ? notice.occurred_at.toISOString() : null,
      match: verdictOf([dateVsPayment, dateVsNotice]),
    },
    {
      field: 'bank',
      label: 'Banco',
      receipt: r?.bank ?? null,
      payment: payment.bank,
      notice: notice?.bank ?? null,
      match: verdictOf([banksAgree(r?.bank ?? null, payment.bank), banksAgree(r?.bank ?? null, notice?.bank ?? null)]),
    },
    {
      field: 'payer_name',
      label: 'Pagador',
      receipt: r?.payer_name ?? null,
      payment: payment.customer_name,
      notice: notice?.payer_name ?? null,
      match: verdictOf([
        namesAgree(r?.payer_name ?? null, payment.customer_name),
        payerVsNotice,
      ]),
    },
    {
      field: 'reference',
      label: 'Referencia',
      receipt: r?.reference ?? null,
      payment: payment.receipt_reference,
      notice: notice?.reference ?? null,
      match: verdictOf([
        refsAgree(r?.reference ?? null, payment.receipt_reference),
        refVsNotice,
      ]),
    },
    {
      field: 'destination_account_last4',
      label: 'Cuenta destino',
      receipt: r?.destination_account_last4 ?? null,
      payment: payment.destination_account_last4,
      notice: notice?.destination_account_last4 ?? null,
      match: verdictOf([last4VsPayment, last4VsNotice]),
    },
  ];

  const nothingAgainst = [last4VsNotice, refVsNotice, payerVsNotice, timeVsNotice].every((c) => c !== false);
  const identifies = refVsNotice === true || payerVsNotice === true || timeVsNotice === true;
  const coherent_with_notice =
    !!r && !!notice && amountVsNotice === true && dateVsNotice === true && nothingAgainst && identifies;
  return { rows, coherent_with_notice };
}

/**
 * Veredicto acotado por las reglas (H2 r2). El modelo lee datos que vienen del
 * comprobante (texto que alguien pudo dirigirle): su veredicto nunca puede
 * contradecir lo que las reglas ya saben.
 * - Comprobante reutilizado → sospecha de fraude.
 * - «Consistente» con el valor distinto o transferencia programada → inconsistente.
 * - «Consistente» con señales de edición → datos insuficientes. No sube a
 *   inconsistente: eso, junto con las señales, ya es señal de fraude (H4) y las
 *   señales de edición solas, sin que el modelo las confirme, no lo son.
 */
export function boundVerdict(
  model: AiVerdict,
  rules: { rows: AiComparisonRow[]; reuse: ReuseSummary | null; scheduled: boolean; edit_signals: number },
): AiVerdict {
  if (rules.reuse?.reused) return 'FRAUD_SUSPECTED';
  if (model !== 'CONSISTENT') return model;
  const amountDiff = rules.rows.some((r) => r.field === 'amount' && r.match === 'diff');
  if (amountDiff || rules.scheduled) return 'INCONSISTENT';
  if (rules.edit_signals > 0) return 'INSUFFICIENT_DATA';
  return model;
}

/** FRAUD_SUSPECTED, o señales de edición junto con INCONSISTENT (H4). */
export function isFraudSignal(
  reading: Pick<ReceiptReading, 'edit_signals'> | null,
  verdict: AiVerdict | null,
): boolean {
  if (verdict === 'FRAUD_SUSPECTED') return true;
  return verdict === 'INCONSISTENT' && (reading?.edit_signals?.length ?? 0) > 0;
}

/** Señales de IA para `scoreCandidate` de UN aviso candidato (H4). */
export function buildScoreSignals(input: {
  reading: ReceiptReading | null;
  verdict: AiVerdict | null;
  reuse: ReuseSummary | null;
  coherent_with_notice: boolean;
  ai_read_notice: boolean;
}): ScoreAiSignals {
  const { reading, verdict, reuse } = input;
  return {
    // Un veredicto en contra nunca suma coherencia (H1 r1): la IA solo puede bajar confianza con evidencia contraria.
    receipt_coherent:
      !!reading && input.coherent_with_notice && verdict !== 'INCONSISTENT' && verdict !== 'FRAUD_SUSPECTED',
    receipt_reference: reading?.reference ?? null,
    fraud: isFraudSignal(reading, verdict),
    reused: !!reuse?.reused,
    scheduled: !!reading?.scheduled,
    ai_read_notice: input.ai_read_notice,
  };
}

/**
 * Motivo en una línea y en lenguaje simple (H3). No depende del modelo:
 * sale de la comparación por reglas. `verdict` null = solo reglas.
 */
export function rulesExplanation(input: {
  verdict: AiVerdict | null;
  rows: AiComparisonRow[];
  reuse: ReuseSummary | null;
  scheduled: boolean;
  edit_signals: number;
}): string {
  const lower = (s: string) => s.toLowerCase();
  const match = input.rows.filter((r) => r.match === 'match').map((r) => lower(r.label));
  const diff = input.rows.filter((r) => r.match === 'diff').map((r) => lower(r.label));
  const head = input.verdict ? `${AI_VERDICT_LABELS[input.verdict]}: ` : 'Solo reglas: ';
  const parts: string[] = [];
  if (diff.length) parts.push(`no coinciden ${diff.join(', ')}`);
  if (match.length) parts.push(`coinciden ${match.join(', ')}`);
  if (!parts.length) parts.push('no hay datos suficientes para comparar');
  const extras: string[] = [];
  if (input.reuse?.reused) extras.push('el comprobante ya se usó en otro pago');
  if (input.scheduled) extras.push('es una transferencia programada');
  if (input.edit_signals > 0) extras.push('el comprobante muestra señales de edición');
  const text = `${head}${parts.join('; ')}${extras.length ? `; ${extras.join('; ')}` : ''}.`;
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}

// ---------------------------------------------------------------- llaves (H8)

function withNonce(key: string, nonce?: string | null): string {
  return nonce ? `${key}:manual:${nonce}` : key;
}

/**
 * Lectura de «Volver a analizar» (H1 r2): no lleva el sha porque la fila se crea
 * al pedirla, antes de que el trabajo descargue el archivo. El nonce ya la hace única.
 */
export const manualReadKey = (type: PaymentSourceType, id: number, nonce: string): string =>
  `read:${type}:${id}:manual:${nonce}`;

export const readKey = (type: PaymentSourceType, id: number, sha: string, nonce?: string | null): string =>
  nonce ? manualReadKey(type, id, nonce) : `read:${type}:${id}:${sha}`;

export const classificationKey = (
  type: PaymentSourceType,
  id: number,
  sha: string,
  noticeId: number | null,
  nonce?: string | null,
): string => withNonce(`cls:${type}:${id}:${sha}:${noticeId ?? 'none'}`, nonce);

export const noticeParseKey = (noticeId: number): string => `notice:${noticeId}`;

/** El ledger guarda `dedup_id` ≤ 120: una llave más larga se resume con sha256. */
export function ledgerDedupId(key: string): string {
  return key.length <= 120 ? key : `h:${createHash('sha256').update(key).digest('hex')}`;
}

/**
 * BullMQ no admite «:» en un jobId personalizado: se sustituye por «|».
 * Formato: `<store>|<llave con «|» en lugar de «:»>`.
 */
export function jobIdFor(storeId: number, key: string): string {
  return `${storeId}|${key.replace(/:/g, '|')}`;
}

/** Tipo de archivo por la extensión de la llave S3 (el lector admite imagen o PDF). */
export function mimetypeFromKey(key: string): string {
  const ext = /\.([a-z0-9]+)$/i.exec(key)?.[1]?.toLowerCase();
  switch (ext) {
    case 'pdf':
      return 'application/pdf';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'heic':
      return 'image/heic';
    default:
      return 'image/jpeg';
  }
}

/**
 * `YYYY-MM-DDTHH:mm` (hora local en la zona de la tienda, Bogotá si no hay) → instante UTC.
 * Sin hora (`YYYY-MM-DD`) o ilegible → null: un aviso sin hora no sirve para
 * el cruce por ventana y no se actualiza.
 */
export function parseLocalDateTime(value: string | null | undefined, tz: string = DEFAULT_STORE_TIMEZONE): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(value ?? '').trim());
  if (!m) return null;
  const [y, mo, d, h, mi] = m.slice(1, 6).map(Number);
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
  const date = zonedWallClockToUtc(y, mo, d, h, mi, 0, 0, tz);
  return Number.isNaN(date.getTime()) ? null : date;
}
