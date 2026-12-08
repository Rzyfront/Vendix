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

const BOGOTA_OFFSET_MS = 5 * 3_600_000;
const DAY_MS = 24 * 3_600_000;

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

/** Día calendario de Bogotá, como número de día, de una fecha absoluta. */
function bogotaDayNumber(date: Date): number {
  return Math.floor((date.getTime() - BOGOTA_OFFSET_MS) / DAY_MS);
}

/** `YYYY-MM-DDTHH:mm` o `YYYY-MM-DD` (hora local de la tienda) → número de día. */
function receiptDayNumber(value: string | null): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value ?? '').trim());
  if (!m) return null;
  const day = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / DAY_MS;
  return Number.isFinite(day) ? Math.floor(day) : null;
}

function sameDayWithinOne(receiptDay: number | null, other: Date | null): boolean | null {
  if (receiptDay == null || !other || Number.isNaN(other.getTime())) return null;
  return Math.abs(receiptDay - bogotaDayNumber(other)) <= 1;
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
  /** El comprobante cuadra con el aviso: valor exacto, fecha ±1 día y cuenta si ambos la traen. */
  coherent_with_notice: boolean;
}

/** Comparación campo a campo (H3, ticket 31): comprobante vs pago vs aviso. */
export function compareReceipt(
  receipt: ReceiptReading | null,
  payment: ComparisonPayment,
  notice: ComparisonNotice | null,
): ReceiptComparison {
  const r = receipt;
  const rDay = receiptDayNumber(r?.occurred_at ?? null);
  const noticeAmount = notice?.amount ?? null;

  const amountVsPayment = amountsAgree(r?.amount ?? null, payment.amount);
  const amountVsNotice = amountsAgree(r?.amount ?? null, noticeAmount);
  const dateVsPayment = sameDayWithinOne(rDay, payment.registered_at);
  const dateVsNotice = sameDayWithinOne(rDay, notice?.occurred_at ?? null);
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
        namesAgree(r?.payer_name ?? null, notice?.payer_name ?? null),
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
        refsAgree(r?.reference ?? null, notice?.reference ?? null),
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

  const coherent_with_notice =
    !!r && !!notice && amountVsNotice === true && dateVsNotice === true && last4VsNotice !== false;
  return { rows, coherent_with_notice };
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
    receipt_coherent: !!reading && input.coherent_with_notice,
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

export const readKey = (type: PaymentSourceType, id: number, sha: string, nonce?: string | null): string =>
  withNonce(`read:${type}:${id}:${sha}`, nonce);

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
 * `YYYY-MM-DDTHH:mm` (hora local de la tienda, Bogotá UTC-5) → instante UTC.
 * Sin hora (`YYYY-MM-DD`) o ilegible → null: un aviso sin hora no sirve para
 * el cruce por ventana y no se actualiza.
 */
export function parseLocalDateTime(value: string | null | undefined): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(value ?? '').trim());
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5])) + BOGOTA_OFFSET_MS;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date;
}
