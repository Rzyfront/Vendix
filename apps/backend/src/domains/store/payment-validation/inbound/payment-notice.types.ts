import type { Readable } from 'node:stream';

/**
 * Injection token of the bank payment notice receiver (QUI-1197). The
 * document-reception consumer resolves it lazily through `ModuleRef`, the
 * same pattern as `WORKFLOW_MAILBOX_RECEIVER`, so the modules stay decoupled.
 */
export const PAYMENT_NOTICE_RECEIVER = Symbol('PAYMENT_NOTICE_RECEIVER');

export interface PaymentNoticeDelivery {
  /** Full address (`pagos-<hex32>@<domain>`), domain already checked by the caller. */
  recipient: string;
  /** SES message id: unique per delivered mail. */
  ses_message_id: string;
  /** `From` header as SES reports it (may carry a display name). */
  from_header: string | null;
  /** SES `mail.source`: the SMTP envelope sender (Gmail auto-forward: `user+caf_=...@gmail.com`). */
  envelope_sender: string | null;
  received_at: Date;
  raw_bucket: string;
  raw_key: string;
  /** Veredicto SPF de SES para el remitente de sobre (`PASS` | `FAIL` | `GRAY` | …). */
  spf_status: string;
  facts: { virus_status: string; spam_status: string; gmail_authenticated: boolean };
  /** Opens the raw MIME; only called once the mail passed the cheap checks. */
  openRaw: () => Promise<Readable>;
  signal?: AbortSignal;
}

export type PaymentNoticeOutcome =
  | { status: 'accepted'; notice_id: number | null; kind: 'notice' | 'gmail_code' }
  | { status: 'duplicate' | 'ignored' | 'discarded' };

export interface PaymentNoticeReceiver {
  /**
   * Never throws for a bad mail: it records `discarded` (or ignores) and
   * returns. A throw means a transient failure (database, storage): the
   * delivery is left unacknowledged and retried.
   */
  receive(delivery: PaymentNoticeDelivery): Promise<PaymentNoticeOutcome>;
}
