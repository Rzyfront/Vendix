/**
 * QUI-1197 F3 · Payment assistant configuration (`store/payment-center/assistant/*`).
 * Shapes mirror `PaymentAssistantSettingsService` and `PaymentAssistantTestService`.
 */

export type AssistantMode = 'indicator' | 'auto';

export interface AssistantDestinationAccount {
  id: number;
  name: string;
  bank_name: string | null;
  /** `otro`: the store said it is none of the list (QUI-1461). */
  bank_code?: string | null;
  last4: string | null;
  /** `false`: chosen before, but closed or no longer available in this store. */
  available?: boolean;
}

export interface AssistantSupportedBank {
  key: string;
  name: string;
  status: 'active' | 'coming_soon';
  /** Notices of this bank are read, but Vendix cannot check its signature yet: always for review. */
  review_only?: boolean;
}

export interface AssistantModeOption {
  value: AssistantMode;
  label: string;
  available: boolean;
  /** «En pruebas»: works, but may be wrong (QUI-1449). */
  testing?: boolean;
  reason?: string;
}

export interface AssistantLimits {
  max_amount_tolerance_abs: number;
  max_amount_tolerance_pct: number;
  min_window_minutes: number;
  max_window_before_minutes: number;
  max_window_after_minutes: number;
  max_pos_window_minutes: number;
  min_auto_threshold: number;
  max_auto_threshold: number;
}

export interface AssistantSettings {
  exists: boolean;
  enabled: boolean;
  notices_email_enabled: boolean;
  mode: AssistantMode;
  window_before_minutes: number;
  window_after_minutes: number;
  pos_window_minutes: number;
  amount_tolerance_abs: number;
  amount_tolerance_pct: number;
  auto_threshold: number;
  auto_max_amount: number;
  authorized_forwarder_email: string | null;
  last_notice_at: string | null;
  destination_bank_account_ids: number[];
  destination_accounts: AssistantDestinationAccount[];
  mailbox: { address: string | null; rotated_at: string | null };
  supported_banks: AssistantSupportedBank[];
  ai: { available: boolean; enabled: boolean };
  mode_options: AssistantModeOption[];
  /** Who turned the automatic validation on and when; null while it is off. */
  auto?: { enabled_at: string | null; enabled_by: string | null } | null;
  limits: AssistantLimits;
}

export type AssistantSettingsUpdate = Partial<{
  enabled: boolean;
  notices_email_enabled: boolean;
  /** QUI-1197 F4 · «Mejorar precisión con IA». */
  ai_enabled: boolean;
  mode: AssistantMode;
  /** Required to turn the automatic validation on. */
  acknowledge_auto_risk: boolean;
  /** Version of the disclaimer the person read; also required to turn it on (QUI-1464). */
  disclaimer_version: number;
  window_before_minutes: number;
  window_after_minutes: number;
  pos_window_minutes: number;
  amount_tolerance_abs: number;
  amount_tolerance_pct: number;
  auto_threshold: number;
  auto_max_amount: number;
  authorized_forwarder_email: string | null;
  destination_bank_account_ids: number[];
}>;

export type AssistantConnectionStatus =
  | { state: 'disabled' }
  | { state: 'waiting_first_notice' }
  | { state: 'receiving'; last_notice_at: string; last_bank: string | null }
  | { state: 'stale'; last_notice_at: string; days_without_notices: number };

export interface AssistantGmailCode {
  available: boolean;
  code: string | null;
  /** Google confirmation link, only when the Gmail mail brought no code. */
  link?: string | null;
  expires_at: string | null;
}

export type AssistantTestState =
  | { state: 'disabled' }
  | { state: 'waiting' }
  | {
      state: 'notice';
      notice_id: number;
      bank: string | null;
      bank_name: string | null;
      readable: boolean;
      trusted: boolean;
      /** `unsigned` (no bank signature), `forwarder_not_authorized` or `signer_pending` (Vendix cannot check it yet). */
      untrusted_reason?: string | null;
      received_at: string;
    }
  | { state: 'gmail_code'; received_at: string }
  | { state: 'discarded'; reason: string | null; received_at: string };

/** `since` is the server-side start of the test; later polls send it back. */
export type AssistantTestResult = AssistantTestState & { since?: string };

/** Why a received notice is not trusted (receiver `status_reason`). */
export function untrustedReasonText(reason: string | null | undefined): string {
  if (reason === 'signer_pending') {
    return 'Queda para revisar: por ahora Vendix no puede comprobar la firma de este banco. No tienes que cambiar nada.';
  }
  if (reason === 'unsigned') {
    return 'Quedó como no confiable porque el correo no trae la firma del banco: revisa que lo reenvíes sin modificarlo desde el correo donde llegó.';
  }
  return 'Quedó como no confiable: revisa que el reenvío salga desde el remitente autorizado.';
}

/** Why a mail that reached the mailbox was discarded (receiver `status_reason`). */
export const DISCARD_REASON_TEXT: Record<string, string> = {
  not_bank_sender: 'no viene de un banco admitido ni de un reenvío autenticado',
  manual_forward: 'se reenvió a mano; el reenvío tiene que ser automático',
  bank_not_supported: 'viene de un banco que Vendix todavía no lee',
  not_payment_notice: 'es un correo del banco, pero no es un aviso de transferencia recibida',
  unreadable: 'no se pudo abrir el correo',
  too_large: 'el correo es demasiado grande',
  virus: 'el correo traía un archivo sospechoso',
  spam: 'el correo fue marcado como spam',
  manual: 'una persona lo descartó desde la Bandeja de avisos',
};

export function discardReasonText(reason: string | null): string {
  return (reason && DISCARD_REASON_TEXT[reason]) || 'no es un aviso de transferencia que Vendix pueda leer';
}

/** Polling of «Probar»: every 5 s, at most 10 minutes. */
export const ASSISTANT_TEST_POLL_MS = 5_000;
export const ASSISTANT_TEST_MAX_MS = 10 * 60_000;
/** Consecutive failed polls tolerated before «Probar» shows the error (a blip on the network). */
export const ASSISTANT_TEST_MAX_FAILURES = 3;
