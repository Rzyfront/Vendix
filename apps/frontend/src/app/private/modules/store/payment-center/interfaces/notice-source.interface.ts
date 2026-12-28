/** QUI-1467 · «Correos que avisan» (`store/payment-center/assistant/sources`). Mirrors `PaymentNoticeSourcesService`. */

export type NoticeSourceState = 'connected' | 'unfinished' | 'unconfirmed' | 'stale' | 'paused';

export interface NoticeSource {
  id: number;
  /** `organization`: it also serves other stores. */
  scope: 'store' | 'organization';
  name: string;
  email: string;
  /** Empty when the environment receives no email. */
  mailbox_address: string;
  state: NoticeSourceState;
  last_notice_at: string | null;
  days_without_notices: number;
  bank_account_ids: number[];
  accounts: Array<{ id: number; name: string; bank_name: string; last4: string | null }>;
  store_ids: number[];
  /** `active: false`: the store was deactivated; it gets nothing until it is active again. */
  stores: Array<{ id: number; name: string; active: boolean; assistant_on: boolean }>;
  can_edit: boolean;
}

export interface NoticeSourceList {
  sources: NoticeSource[];
  /** Mails that forwarded a notice without being in the list. `verified: false`: it could not be proven to be from the bank. */
  unlisted: Array<{ email: string; last_notice_at: string; verified: boolean }>;
  /** Stores this person can share a mail with; empty with a single store. */
  stores: Array<{ id: number; name: string }>;
}

export type NoticeSourceUpdate = Partial<{
  name: string;
  bank_account_ids: number[];
  store_ids: number[];
  paused: boolean;
}>;

export interface HeldNotice {
  id: number;
  reason: 'no_sale' | 'several_stores' | 'several_accounts' | 'unreadable';
  bank_name: string | null;
  amount: number | null;
  occurred_at: string | null;
  received_at: string;
  payer_name: string | null;
  destination_account_last4: string | null;
  /** `false`: it could not be proven to be an authentic notice. */
  trusted: boolean;
  source: { name: string; email: string | null };
  stores: Array<{ id: number; name: string }>;
}

export const SOURCE_STATE: Record<NoticeSourceState, { label: string; variant: 'success' | 'warning' | 'info' | 'neutral' }> = {
  connected: { label: 'Conectado', variant: 'success' },
  unfinished: { label: 'Falta terminar', variant: 'warning' },
  unconfirmed: { label: 'Esperando el primer aviso', variant: 'info' },
  stale: { label: 'Hace días no avisa', variant: 'warning' },
  paused: { label: 'En pausa', variant: 'neutral' },
};

export const HELD_REASON_TEXT: Record<HeldNotice['reason'], string> = {
  no_sale: 'Ninguna tienda tiene todavía una venta por ese valor sin su aviso.',
  several_stores: 'Más de una tienda tiene una venta por ese valor.',
  several_accounts: 'El aviso no dice a qué cuenta entró, y ese correo avisa de cuentas de varias tiendas.',
  unreadable: 'No pudimos leer el valor o la hora del aviso.',
};
