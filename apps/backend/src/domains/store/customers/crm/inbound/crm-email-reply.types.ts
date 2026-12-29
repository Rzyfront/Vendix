import type { Readable } from 'node:stream';

/**
 * Injection token of the inbox reply receiver (QUI-1198 P6). The
 * document-reception SQS consumer resolves it lazily through `ModuleRef`, the
 * same way it resolves the workflow mailbox receiver.
 */
export const CRM_EMAIL_REPLY_RECEIVER = Symbol('CRM_EMAIL_REPLY_RECEIVER');

export interface CrmEmailReplyDelivery {
  /** Full address (`bandeja-<hex>@<domain>`), domain already checked by the caller. */
  recipient: string;
  /** SES message id: unique per delivered mail. */
  ses_message_id: string;
  /** `From` header as SES reports it (may carry a display name). */
  from_header: string | null;
  /**
   * SES receipt verdicts. `spf`, `dkim` and `dmarc` authenticate the sender
   * (QUI-1198 r2 H1): DMARC PASS is the only one that vouches for the `From`
   * domain; SPF or DKIM alone may pass for any domain the sender controls.
   */
  facts: {
    virus_status: string;
    spam_status: string;
    spf_status?: string;
    dkim_status?: string;
    dmarc_status?: string;
  };
  /** Opens the raw MIME; only called once the mail passed the cheap checks. */
  openRaw: () => Promise<Readable>;
  signal?: AbortSignal;
}

export type CrmEmailReplyOutcome =
  | { status: 'accepted'; message_id: number; conversation_id: number }
  | { status: 'duplicate' | 'ignored' | 'rejected' };

export interface CrmEmailReplyReceiver {
  /** Never throws for a bad mail; a throw means a transient failure (retry). */
  receive(delivery: CrmEmailReplyDelivery): Promise<CrmEmailReplyOutcome>;
}

/** `crm_messages.origin_key` of an automatic reply («fuera de la oficina»): it is not an answer. */
export const EMAIL_AUTO_REPLY_ORIGIN_KEY = 'email_auto_reply';
