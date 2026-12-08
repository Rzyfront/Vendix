/**
 * QUI-1197 F3 · Payment assistant configuration (`store/payment-center/assistant/*`).
 * Shapes mirror `PaymentAssistantSettingsService` and `PaymentAssistantTestService`.
 */

export type AssistantMode = 'indicator' | 'auto';

export interface AssistantDestinationAccount {
  id: number;
  name: string;
  bank_name: string | null;
  last4: string | null;
}

export interface AssistantSupportedBank {
  key: string;
  name: string;
  status: 'active' | 'coming_soon';
}

export interface AssistantModeOption {
  value: AssistantMode;
  label: string;
  available: boolean;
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
  limits: AssistantLimits;
}

export type AssistantSettingsUpdate = Partial<{
  enabled: boolean;
  notices_email_enabled: boolean;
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
  expires_at: string | null;
}

export type AssistantTestResult =
  | { state: 'disabled' }
  | { state: 'waiting' }
  | {
      state: 'notice';
      notice_id: number;
      bank: string | null;
      bank_name: string | null;
      readable: boolean;
      trusted: boolean;
      received_at: string;
    }
  | { state: 'gmail_code'; received_at: string }
  | { state: 'discarded'; reason: string | null; received_at: string };

/** Why a mail that reached the mailbox was discarded (receiver `status_reason`). */
export const DISCARD_REASON_TEXT: Record<string, string> = {
  not_bank_sender: 'no viene de un banco admitido ni de un reenvío autenticado',
  not_payment_notice: 'es un correo del banco, pero no es un aviso de transferencia recibida',
  unreadable: 'no se pudo abrir el correo',
  too_large: 'el correo es demasiado grande',
  virus: 'el correo traía un archivo sospechoso',
  spam: 'el correo fue marcado como spam',
};

export function discardReasonText(reason: string | null): string {
  return (reason && DISCARD_REASON_TEXT[reason]) || 'no es un aviso de transferencia que Vendix pueda leer';
}

/** Polling of «Probar»: every 5 s, at most 10 minutes. */
export const ASSISTANT_TEST_POLL_MS = 5_000;
export const ASSISTANT_TEST_MAX_MS = 10 * 60_000;
