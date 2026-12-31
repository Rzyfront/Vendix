/**
 * QUI-1197 — contratos compartidos del módulo Pagos y del asistente de
 * validación de pagos. Plan: odd/tasks/qui-1197-pagos-validacion.md.
 *
 * Este archivo es la única fuente de los tipos que cruzan servicios
 * (recepción de avisos, conciliación y lectura). No dupliques estas
 * definiciones en otros archivos.
 */
import { VendixHttpException } from '../../../common/errors/vendix-http.exception';
import { ErrorCodes } from '../../../common/errors/error-codes';

/** Dinero que recibe la tienda y que puede compararse con el banco. */
export type PaymentSourceType =
  | 'order_payment'
  | 'payment_request'
  | 'layaway_payment'
  | 'lodging_payment'
  | 'lodging_deposit'
  | 'service_deposit'
  | 'ar_payment'
  | 'route_stop'
  | 'wallet_topup';

/** Orígenes del listado unificado: desde QUI-1488 todos pueden verificarse. */
export type PaymentListSource = PaymentSourceType;

export const VALIDATABLE_SOURCES: readonly PaymentSourceType[] = [
  'order_payment',
  'payment_request',
  'layaway_payment',
  'lodging_payment',
  'lodging_deposit',
  'service_deposit',
  'ar_payment',
  'route_stop',
  'wallet_topup',
];

export const REF_PATTERN = new RegExp(`^(${VALIDATABLE_SOURCES.join('|')}):([1-9]\\d{0,9})$`);

export interface PaymentRef {
  source_type: PaymentListSource;
  source_id: number;
}

/** `order_payment:123` → `{ source_type, source_id }`; 400 si no es válida. */
export function parsePaymentRef(ref: string): PaymentRef {
  const match = REF_PATTERN.exec(String(ref ?? '').trim());
  const id = match ? Number(match[2]) : NaN;
  if (!match || !Number.isSafeInteger(id) || id > 2147483647) {
    throw new VendixHttpException(ErrorCodes.PAYVAL_INVALID_REF);
  }
  return { source_type: match[1] as PaymentListSource, source_id: id };
}

export function formatPaymentRef(ref: PaymentRef): string {
  return `${ref.source_type}:${ref.source_id}`;
}

/** Referencia de un pago que puede verificarse. */
export function parseValidatableRef(ref: string): { source_type: PaymentSourceType; source_id: number } {
  return parsePaymentRef(ref);
}

/** Estado de validación expuesto por la API. */
export type PaymentValidationState =
  /** Pago que no requiere validación manual (efectivo, pasarela, ya cobrado…). */
  | 'not_required'
  | 'pending'
  | 'validated'
  | 'rejected';

/** Bandas del puntaje (ticket 32). */
export type MatchBand = 'verified' | 'review' | 'no_match' | 'alert';

/** Un aviso candidato para un pago, con su puntaje y explicación (ticket 31-33). */
export interface NoticeCandidate {
  notice_id: number;
  payment_ref: string;
  score: number;
  band: MatchBand;
  /** Una línea, en español: «Valor exacto, 3 minutos de diferencia, nombre coincide». */
  explanation: string;
  /** Hay otro pago (u otro aviso) con el mismo valor en la ventana. */
  ambiguous: boolean;
  /** El aviso es confiable (firma verificada + remitente autorizado). */
  trusted: boolean;
  /**
   * D18: etiqueta visible de un candidato no confiable (sin firma del banco o
   * remitente no autorizado). Sirve para validar a mano; nunca valida solo.
   */
  trust_label: string | null;
  /** QUI-1197 F4 (H4): señales de la IA que movieron el puntaje, en palabras. */
  ai_signals?: string[];
  /** QUI-1197 F4 (H10): el aviso lo leyó la IA (formato desconocido): solo sugiere. */
  ai_read_notice?: boolean;
  /** Banco desde el que pagaron, si el aviso lo dice. Solo informa (QUI-1450). */
  payer_bank?: string | null;
  /** Puntaje explicado dato por dato, en lenguaje simple (T153). */
  breakdown?: ScoreBreakdown;
}

/**
 * - `ok`: coincide. `partial`: coincide a medias.
 * - `missing`: no hay con qué comprobarlo. `against`: contradice o resta.
 * - `neutral`: es normal que falte (el banco no lo envía…); no es una falla.
 */
export type ScoreItemState = 'ok' | 'partial' | 'missing' | 'against' | 'neutral';

export interface ScoreItem {
  key: 'amount' | 'time' | 'account' | 'payer_name' | 'reference' | 'receipt' | 'unique' | 'fraud';
  state: ScoreItemState;
  text: string;
  /** Lo que sumó (o restó) al puntaje. */
  points: number;
  /** Lo máximo que puede sumar (0 en las señales que solo restan). */
  max: number;
  /** Refuerzo: suma si está, pero no hace falta para llegar a «Verificado» (T154). */
  optional: boolean;
}

export interface ScoreBreakdown {
  /** «Coincide el valor, la hora y la cuenta. Falta comprobar el nombre.» */
  conclusion: string;
  items: ScoreItem[];
  /** Puntaje desde el que un candidato puede quedar «Verificado». */
  verified_from: number;
}

/** D18: texto de la etiqueta de un aviso no confiable. */
export const UNTRUSTED_NOTICE_LABEL = 'No confiable: verifica en tu banco antes de validar';

/** Datos mínimos de un pago para cruzarlo con avisos. */
export interface MatchablePayment {
  ref: string;
  source_type: PaymentSourceType;
  source_id: number;
  amount: number;
  /** Momento en que se registró el pago (inicio de la ventana). */
  registered_at: Date;
  /** Quién atiende la orden (`saleLane`), no el canal que se muestra: `pos` usa la ventana ±pos_window_minutes. */
  channel: string | null;
  customer_name: string | null;
  bank_account_id: number | null;
  /** Cuándo se subió el comprobante actual y su archivo: las lecturas de uno anterior no cuentan. */
  resubmitted_at?: Date | null;
  receipt_key?: string | null;
}

/** Configuración resuelta del asistente (defaults del ticket si no hay fila). */
export interface ResolvedAssistantSettings {
  exists: boolean;
  enabled: boolean;
  notices_email_enabled: boolean;
  ai_enabled: boolean;
  mode: 'indicator' | 'auto';
  window_before_minutes: number;
  window_after_minutes: number;
  pos_window_minutes: number;
  amount_tolerance_abs: number;
  amount_tolerance_pct: number;
  auto_threshold: number;
  auto_max_amount: number;
  /** QUI-1449: desde cuándo valida solo; los pagos anteriores no se tocan. */
  auto_enabled_at?: Date | null;
  /** QUI-1489: finalizar la orden sola cuando se valide su pago. */
  auto_finish_orders?: boolean;
  mailbox_local_part: string | null;
  mailbox_domain: string | null;
  authorized_forwarder_email: string | null;
  last_notice_at: Date | null;
  destination_bank_account_ids: number[];
}

export const DEFAULT_ASSISTANT_SETTINGS: ResolvedAssistantSettings = Object.freeze({
  exists: false,
  enabled: false,
  notices_email_enabled: false,
  ai_enabled: false,
  mode: 'indicator',
  window_before_minutes: 10,
  window_after_minutes: 72 * 60,
  pos_window_minutes: 15,
  amount_tolerance_abs: 0,
  amount_tolerance_pct: 0,
  auto_threshold: 80,
  auto_max_amount: 2_000_000,
  mailbox_local_part: null,
  mailbox_domain: null,
  authorized_forwarder_email: null,
  last_notice_at: null,
  destination_bank_account_ids: [],
}) as ResolvedAssistantSettings;

/** Límites de configuración (ticket 22 y 24). */
export const ASSISTANT_LIMITS = Object.freeze({
  max_amount_tolerance_abs: 100,
  max_amount_tolerance_pct: 0.5,
  min_window_minutes: 0,
  max_window_before_minutes: 24 * 60,
  max_window_after_minutes: 30 * 24 * 60,
  max_pos_window_minutes: 24 * 60,
  min_auto_threshold: 50,
  max_auto_threshold: 100,
});

/** Prefijo de la dirección opaca del buzón de avisos: `pagos-<hex32>@<dominio>`. */
export const PAYMENT_MAILBOX_PREFIX = 'pagos-';
export const PAYMENT_MAILBOX_ALIAS = /^pagos-[0-9a-f]{32}$/;

/** Retención del correo original en el bucket de recepción (≤ 90 días, D9). */
export const NOTICE_RAW_RETENTION_DAYS = 30;

/** Bancos admitidos (ticket 19). `active` = parser disponible. */
export interface SupportedBank {
  key: string;
  name: string;
  status: 'active' | 'coming_soon';
  /**
   * Dominios exactos del banco que firman sus avisos (DKIM `d=`, y también el
   * `dkim=pass` que sella ARC). Un subdominio nuevo se agrega aquí a mano, con
   * un aviso real como evidencia: nunca se acepta cualquiera.
   */
  sender_domains: readonly string[];
  /**
   * Remitentes visibles exactos (`From`), cuando se conocen por separado de los
   * dominios que firman. Solo sirven para saber de qué banco DICE ser el
   * correo: no lo vuelven confiable.
   */
  sender_addresses?: readonly string[];
  /** Datos que los avisos de este banco nunca traen: su ausencia no es una falla. */
  never_sends?: readonly ('reference' | 'account')[];
}

export const SUPPORTED_BANKS: readonly SupportedBank[] = Object.freeze([
  {
    key: 'bancolombia',
    name: 'Bancolombia',
    status: 'active',
    // `an.` es el que firma las «Alertas y Notificaciones» reales (T153, 26-dic-2026).
    sender_domains: ['notificacionesbancolombia.com', 'an.notificacionesbancolombia.com'],
    never_sends: ['reference'],
  },
  {
    key: 'nequi',
    name: 'Nequi',
    status: 'active',
    // PENDIENTE (QUI-1450): falta confirmar con un correo ORIGINAL (no reenviado
    // a mano) qué dominio firma los avisos de Nequi: el `d=` de su
    // `DKIM-Signature`. Escríbelo aquí, exacto; es lo único que falta. No se
    // supone: mientras la lista esté vacía, todo aviso de Nequi queda «no
    // confiable» (para revisar) y nunca sale «Verificado».
    sender_domains: [],
    sender_addresses: ['notificaciones@nequi.com.co'],
    never_sends: ['reference', 'account'],
  },
  { key: 'bbva', name: 'BBVA', status: 'coming_soon', sender_domains: [] },
  { key: 'davivienda', name: 'Davivienda', status: 'coming_soon', sender_domains: [] },
  { key: 'daviplata', name: 'Daviplata', status: 'coming_soon', sender_domains: [] },
]);

export function supportedBank(key: string | null | undefined): SupportedBank | null {
  return SUPPORTED_BANKS.find((bank) => bank.key === key) ?? null;
}

/**
 * El aviso de este banco nunca dice a qué cuenta llegó el dinero (Nequi): la
 * cuenta solo se comprueba por el destinatario firmado (QUI-1450).
 */
export function neverSendsAccount(key: string | null | undefined): boolean {
  return !!supportedBank(key)?.never_sends?.includes('account');
}

/** Banco activo cuyo dominio de firma aún no se confirma: sus avisos solo quedan para revisar. */
export function signerPending(bank: SupportedBank | null): boolean {
  return bank?.status === 'active' && bank.sender_domains.length === 0;
}

/** Bancos cuya firma aún no se puede comprobar: sus avisos llegan bien y los revisa una persona. */
export const SIGNER_PENDING_BANKS = SUPPORTED_BANKS.filter(signerPending).map((bank) => bank.key);

// ===========================================================================
// QUI-1197 F4 — IA opcional (odd/tasks/qui-1197-pagos-ia.md, H1-H15).
// Contratos compartidos entre los adaptadores de IA (ai/adapters) y el
// orquestador (ai/). Única fuente: no dupliques estos tipos.
// ===========================================================================

/** Veredicto cerrado del modelo de decisión (H2). */
export type AiVerdict = 'CONSISTENT' | 'INCONSISTENT' | 'FRAUD_SUSPECTED' | 'INSUFFICIENT_DATA';

export const AI_VERDICTS: readonly AiVerdict[] = Object.freeze([
  'CONSISTENT',
  'INCONSISTENT',
  'FRAUD_SUSPECTED',
  'INSUFFICIENT_DATA',
]);

export const AI_VERDICT_LABELS: Readonly<Record<AiVerdict, string>> = Object.freeze({
  CONSISTENT: 'Consistente',
  INCONSISTENT: 'Inconsistente',
  FRAUD_SUSPECTED: 'Sospecha de fraude',
  INSUFFICIENT_DATA: 'Datos insuficientes',
});

/** Camino que produjo el resultado (H1, H2, H12). */
export type AiEnginePath = 'primary' | 'fallback' | 'rules_only';

/** Apps del motor de IA de esta fase (H15). */
export const PAYMENT_AI_APP_KEYS = Object.freeze({
  receipt_vision: 'payment_receipt_vision',
  classifier: 'payment_validation_classifier',
  classifier_chat: 'payment_validation_classifier_chat',
  notice_extractor: 'payment_notice_extractor',
});

/** Tipos de fila de `payment_ai_analyses` y de `payment_assistant_ai_usage`. */
export type PaymentAiKind = 'receipt_read' | 'classification' | 'notice_parse';

/** Datos leídos del comprobante por el modelo de visión (H1). */
export interface ReceiptReading {
  amount: number | null;
  currency: string | null;
  /** `YYYY-MM-DDTHH:mm` (hora local de la tienda) o `YYYY-MM-DD`. */
  occurred_at: string | null;
  bank: string | null;
  payer_name: string | null;
  reference: string | null;
  destination_account_last4: string | null;
  scheduled: boolean;
  edit_signals: string[];
  /** 0-100: qué tan legible es el comprobante. */
  confidence: number | null;
}

/** Datos leídos de un aviso con formato desconocido (H10). */
export interface NoticeExtraction {
  is_transfer_received: boolean;
  amount: number | null;
  occurred_at: string | null;
  payer_name: string | null;
  reference: string | null;
  destination_account_last4: string | null;
  confidence: number | null;
}

/** Resultado del modelo de decisión o de su respaldo. */
export interface ClassificationResult {
  verdict: AiVerdict;
  /** 0-1. */
  confidence: number;
  /** Motivo corto del respaldo de chat; null con decisions (H3: lo arman las reglas). */
  reason: string | null;
}

/** Traza de UNA llamada a un modelo (auditoría H12). */
export interface AiCallTrace {
  app_key: string;
  /** Modelo que respondió (o el intentado, si falló). */
  model: string | null;
  engine_path: 'primary' | 'fallback';
  ok: boolean;
  tokens: number;
  cost_usd: number | null;
  /** Código del fallo (`timeout`, `provider_error`, `invalid_response`, `not_configured`…). */
  error_code?: string | null;
}

/**
 * Resultado de un adaptador. `no_balance`: el ai-pool o el plan no dejan
 * usar IA (no se llamó o el motor lo rechazó; nunca cobra). `failed`:
 * primario y respaldo fallaron (o no hay config) → solo reglas.
 */
export type PaymentAiOutcome<T> =
  | { ok: true; data: T; path: 'primary' | 'fallback'; calls: AiCallTrace[] }
  | { ok: false; reason: 'no_balance' | 'failed'; error_code: string | null; calls: AiCallTrace[] };

/** Archivo del comprobante ya descargado (imagen o PDF). */
export interface ReceiptFile {
  buffer: Buffer;
  mimetype: string;
  size: number;
  originalname: string;
}

/**
 * Lector de comprobantes (H1, H4). `dedup_id` es la llave estable de cobro
 * del ai-pool (H5): misma llave = un solo cobro aunque se reintente.
 */
export interface ReceiptVisionPort {
  read(input: { store_id: number; file: ReceiptFile; dedup_id: string }): Promise<PaymentAiOutcome<ReceiptReading>>;
}

/** Fila de la comparación campo a campo (H3; también la muestra la UI). */
export interface AiComparisonRow {
  field: 'amount' | 'occurred_at' | 'bank' | 'payer_name' | 'reference' | 'destination_account_last4';
  label: string;
  receipt: string | number | null;
  payment: string | number | null;
  notice: string | number | null;
  match: 'match' | 'diff' | 'unknown';
  /** Aclaración en lenguaje simple: «Pagó desde Nequi», «Bancolombia no la envía» (T154). */
  note?: string | null;
  /** Solo en la fecha: la hora del comprobante también cuadra con la del aviso (±15 min). */
  time_matches?: boolean;
  /** Solo en el banco: la tienda eligió «Otro», así que no se compara (QUI-1461). */
  other_bank?: boolean;
}

/** Entrada estructurada del modelo de decisión (H2, S3). Sin imagen ni texto crudo. */
export interface ClassificationInput {
  payment: {
    amount: number;
    currency: string;
    registered_at: string;
    customer_name: string | null;
    destination_account_last4: string | null;
  };
  receipt: ReceiptReading | null;
  notice: {
    bank: string | null;
    amount: number | null;
    occurred_at: string | null;
    payer_name: string | null;
    reference: string | null;
    destination_account_last4: string | null;
    trusted: boolean;
    ai_read: boolean;
  } | null;
  reuse: { reused: boolean; reasons: Array<'same_image' | 'same_reference_amount'>; other_payments: number };
  rule_comparison: AiComparisonRow[];
}

/** Modelo de decisión: decisions primario → chat JSON de respaldo (H2). */
export interface PaymentClassifierPort {
  classify(input: { store_id: number; data: ClassificationInput; dedup_id: string }): Promise<PaymentAiOutcome<ClassificationResult>>;
}

/** Lector de avisos con formato desconocido (H10). `text` = texto plano del correo. */
export interface NoticeExtractorPort {
  extract(input: { store_id: number; text: string; dedup_id: string }): Promise<PaymentAiOutcome<NoticeExtraction>>;
}

export const PAYMENT_RECEIPT_VISION = Symbol('PAYMENT_RECEIPT_VISION');
export const PAYMENT_CLASSIFIER = Symbol('PAYMENT_CLASSIFIER');
export const PAYMENT_NOTICE_EXTRACTOR = Symbol('PAYMENT_NOTICE_EXTRACTOR');

/** Etiqueta de un candidato cuyo aviso leyó la IA (H10). */
export const AI_READ_NOTICE_LABEL = 'Leído con IA: solo sugerencia';

/** Cola de la fase (H7). */
export const PAYMENT_AI_QUEUE = 'payment-ai-analysis';

/** Topes del barrido (H7). */
export const PAYMENT_AI_LIMITS = Object.freeze({
  max_jobs_per_store_per_sweep: 20,
  max_auto_analyses_per_receipt: 3,
  job_attempts: 3,
  max_receipt_bytes: 10 * 1024 * 1024,
  max_receipt_pages: 2,
  /** Una fila `pending`/`running` sin tocar por este tiempo quedó cortada y se retoma. */
  stale_claim_ms: 10 * 60_000,
  /**
   * Una fila `failed` con intentos por gastar espera su reintento como mucho
   * esto (backoff de 30 y 60 s, más la fila de trabajos). Después ya nadie la
   * retoma: la pantalla dice que no se pudo leer (T153).
   */
  retry_grace_ms: 5 * 60_000,
  /** El barrido automático no lee comprobantes más viejos que esto (H6 r3). */
  auto_receipt_max_age_days: 7,
});
