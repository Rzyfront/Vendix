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

/** Orígenes que pueden validarse. Separe y reservas solo se listan. */
export type PaymentSourceType = 'order_payment' | 'payment_request';

/** Orígenes del listado unificado. */
export type PaymentListSource =
  | 'order_payment'
  | 'payment_request'
  | 'layaway_payment'
  | 'lodging_payment';

export const VALIDATABLE_SOURCES: readonly PaymentSourceType[] = [
  'order_payment',
  'payment_request',
];

export interface PaymentRef {
  source_type: PaymentListSource;
  source_id: number;
}

/** `order_payment:123` → `{ source_type, source_id }`; 400 si no es válida. */
export function parsePaymentRef(ref: string): PaymentRef {
  const match = /^(order_payment|payment_request|layaway_payment|lodging_payment):([1-9]\d{0,9})$/.exec(
    String(ref ?? '').trim(),
  );
  const id = match ? Number(match[2]) : NaN;
  if (!match || !Number.isSafeInteger(id) || id > 2147483647) {
    throw new VendixHttpException(ErrorCodes.PAYVAL_INVALID_REF);
  }
  return { source_type: match[1] as PaymentListSource, source_id: id };
}

export function formatPaymentRef(ref: PaymentRef): string {
  return `${ref.source_type}:${ref.source_id}`;
}

/** Igual que `parsePaymentRef` pero exige un origen validable. */
export function parseValidatableRef(ref: string): { source_type: PaymentSourceType; source_id: number } {
  const parsed = parsePaymentRef(ref);
  if (!(VALIDATABLE_SOURCES as readonly string[]).includes(parsed.source_type)) {
    throw new VendixHttpException(ErrorCodes.PAYVAL_INVALID_REF);
  }
  return parsed as { source_type: PaymentSourceType; source_id: number };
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
  /** `pos` usa la ventana ±pos_window_minutes. */
  channel: string | null;
  customer_name: string | null;
  bank_account_id: number | null;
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
  /** Dominios `From` reales del banco (lista blanca). */
  sender_domains: readonly string[];
}

export const SUPPORTED_BANKS: readonly SupportedBank[] = Object.freeze([
  { key: 'bancolombia', name: 'Bancolombia', status: 'active', sender_domains: ['notificacionesbancolombia.com'] },
  { key: 'bbva', name: 'BBVA', status: 'coming_soon', sender_domains: [] },
  { key: 'davivienda', name: 'Davivienda', status: 'coming_soon', sender_domains: [] },
  { key: 'nequi', name: 'Nequi', status: 'coming_soon', sender_domains: [] },
  { key: 'daviplata', name: 'Daviplata', status: 'coming_soon', sender_domains: [] },
]);

/**
 * Contrato de IA del asistente (S9). PR1: la IA va apagada; no hay
 * implementación. Toda implementación futura debe llamar
 * `AiPoolService.assertAvailable` antes y `consume` después de cada uso, y
 * registrar la fila en `payment_assistant_ai_usage`. Sin saldo, el asistente
 * sigue solo con reglas y lo indica (`ai_status: 'no_balance'`).
 */
export interface PaymentAssistantAiPort {
  readReceipt(input: { store_id: number; source_type: PaymentSourceType; source_id: number }): Promise<null>;
  parseUnknownNotice(input: { store_id: number; notice_id: number }): Promise<null>;
}

export const PAYMENT_ASSISTANT_AI = Symbol('PAYMENT_ASSISTANT_AI');

/** Implementación de PR1: IA apagada, nunca consume saldo. */
export class DisabledPaymentAssistantAi implements PaymentAssistantAiPort {
  async readReceipt(): Promise<null> {
    return null;
  }
  async parseUnknownNotice(): Promise<null> {
    return null;
  }
}
