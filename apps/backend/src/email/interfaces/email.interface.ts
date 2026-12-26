import {
  EmailBranding,
  WelcomeEmailOptions,
  PasswordResetEmailOptions,
} from './branding.interface';
import type { DeliveryReasonCode } from '../outbound-log/delivery-reason';

// Interfaz base para todos los proveedores de email
export interface EmailProvider {
  sendEmail(
    to: string,
    subject: string,
    html: string,
    text?: string,
    /**
     * Optional sender override. When provided, the email is sent FROM this
     * address instead of the default platform `EMAIL_FROM`. Used by
     * notifications emitted on behalf of a store (e.g. reschedule decisions)
     * so the customer sees the store owner's name + email — not the generic
     * Vendix Corp address.
     *
     * Shape mirrors the default `fromName` + `fromEmail` so providers can
     * render `"<name>" <<email>>` directly.
     */
    from?: { name: string; email: string },
  ): Promise<EmailResult>;
  sendEmailWithAttachments(
    to: string,
    subject: string,
    html: string,
    attachments: EmailAttachment[],
    text?: string,
    from?: { name: string; email: string },
  ): Promise<EmailResult>;
  sendVerificationEmail(
    to: string,
    token: string,
    username: string,
    organizationSlug?: string,
  ): Promise<EmailResult>;
  sendPasswordResetEmail(
    to: string,
    token: string,
    username: string,
    options?: PasswordResetEmailOptions,
  ): Promise<EmailResult>;
  sendWelcomeEmail(
    to: string,
    username: string,
    options?: WelcomeEmailOptions,
  ): Promise<EmailResult>;
  sendOnboardingEmail(
    to: string,
    username: string,
    step: string,
  ): Promise<EmailResult>;
  sendInvitationEmail(
    to: string,
    token: string,
    username: string,
    organizationSlug?: string,
    app?: string,
  ): Promise<EmailResult>;
}

export interface EmailResult {
  success: boolean;
  messageId?: string;
  /**
   * Id the provider assigned to the message (SES: the id in the SMTP reply
   * `250 Ok <id>`). Delivery events reference it. `messageId` keeps the RFC
   * `Message-ID` header as before.
   */
  providerMessageId?: string;
  error?: string;
  /**
   * QUI-1279: reason the inbox shows when the sender already knows why it
   * failed. Absent: the recorder derives it from `error`.
   */
  failureReason?: DeliveryReasonCode;
}

/** QUI-1198: who originated an outbound email recorded in the store inbox. */
export type OutboundEmailOrigin =
  | 'notification'
  | 'direct'
  | 'campaign'
  | 'flow'
  | 'resend';

export type OutboundEmailBusinessRefType =
  | 'order'
  | 'invoice'
  | 'quotation'
  | 'booking'
  | 'document'
  | 'pqr'
  | 'credit'
  | 'workflow_instance';

/**
 * QUI-1198: context that makes an email sent to a store customer land in the
 * store inbox. Without `store_id` nothing is recorded: internal emails (staff,
 * Vendix to the store) simply never carry it.
 */
export interface OutboundEmailLogContext {
  store_id: number;
  origin: OutboundEmailOrigin;
  /** Stable key of the sender (e.g. `order_created`, `invoice_delivery`). */
  origin_key: string;
  /** Visible name of the campaign or flow. */
  origin_name?: string;
  template_key?: string;
  email_template_id?: number;
  /**
   * Known customer of THIS recipient. Absent or `null`: resolved by address
   * among the store customers (r2 H2: a send to several addresses, like a
   * flow, passes `null` so a copy to someone else never lands on the customer).
   */
  customer_id?: number | null;
  business_ref?: { type: OutboundEmailBusinessRefType; id: number };
  /** Staff member who triggered it (direct message, manual reminder, resend). */
  sent_by_user_id?: number;
  /** The inbox message already exists (CRM worker): link it, never duplicate it. */
  crm_message_id?: number;
  resent_from_message_id?: number;
  /** OTP, PIN, token or credential: the send is recorded, the content is not. */
  protected_content?: boolean;
  /**
   * `false` when the caller sends a fallback email if this one fails (a
   * template that replaces a fixed email, r7 H6): a failed send is then not
   * recorded, so the inbox keeps one row per email the customer could get.
   */
  record_failure?: boolean;
  /**
   * r2 H3: lookups that only matter to the inbox run in the recorder, after
   * the send and off its path (the send never waits for them).
   *
   * `exclude_recipient`: `true` (or a failure) means the address is internal
   * (e.g. the store's own staff in a flow) and nothing is recorded for it.
   */
  exclude_recipient?: (address: string) => Promise<boolean>;
  /** Current visible name (e.g. the flow's); `origin_name` is the fallback. */
  resolve_origin_name?: () => Promise<string | null | undefined>;
}

export interface EmailSendOptions {
  /**
   * Inbox context of the send: only this records the email (an implicit
   * `OutboundEmailContext` alone never does, r4 H2). `null` or absent marks
   * an internal email (e.g. a flow copy to the store staff): never recorded.
   */
  outbound_log?: OutboundEmailLogContext | null;
}

export interface EmailConfig {
  provider: 'resend' | 'sendgrid' | 'ses' | 'mailgun' | 'smtp' | 'console';
  apiKey?: string;
  domain?: string;
  fromEmail: string;
  fromName: string;
  // Configuración específica por proveedor
  smtp?: {
    host: string;
    port: number;
    secure: boolean;
    auth: {
      user: string;
      pass: string;
    };
  };
  /**
   * QUI-1198 r10 H6: SES configuration set whose events (delivery, bounce,
   * complaint) reach the inbox. When set, the SES provider names it on every
   * email (`X-SES-CONFIGURATION-SET`) instead of relying on the default set
   * of the sender identity. Unset: no header, sends unchanged.
   */
  sesConfigurationSet?: string;
}

/** What `EmailService.getConfig()` reports: how emails go out. */
export interface EmailConfigSummary extends Omit<EmailConfig, 'smtp'> {
  smtp?: Pick<NonNullable<EmailConfig['smtp']>, 'host' | 'port' | 'secure'>;
}

export interface EmailAttachment {
  filename: string;
  content: Buffer;
  contentType: string;
  /**
   * Optional Content-ID for inline-embedded images (`<img src="cid:...">`).
   * Only the SES/SMTP provider propagates it today; Resend/SendGrid treat
   * the asset as a regular download attachment and the inline reference
   * renders as a broken image in their clients.
   */
  cid?: string;
}

export interface EmailTemplate {
  subject: string;
  html: string;
  text: string;
}
