/**
 * Outbound messaging contract (PLAN-CRM §5.0).
 *
 * Callers never pick a provider or touch credentials: they describe the
 * message and `MessagingService` resolves the store channel from
 * `social_channels`, decrypts its token in memory and routes to a provider.
 */

export type MessagingChannel = 'whatsapp' | 'sms' | 'email' | 'loyalty_card';

export type MessagingProviderName =
  | 'meta_cloud'
  | 'sns_sms'
  | 'ses_email'
  | 'loyalty_card'
  | 'console';

export type MessagingMediaType = 'image' | 'document' | 'audio' | 'video' | 'sticker';

export interface OutboundMedia {
  type: MessagingMediaType;
  /** Public or presigned URL Meta can download. */
  url: string;
  filename?: string;
  /** Audio in mono Ogg/Opus shown as a voice note (QUI-1524). */
  voice?: boolean;
}

export interface OutboundTemplate {
  name: string;
  language: string;
  /** Positional body variables (`{{1}}`, `{{2}}`…), in order. */
  variables: string[];
  header_media?: {
    type: 'image' | 'document' | 'video';
    url: string;
    filename?: string;
    /** File already uploaded to Meta; when present it replaces `url`. */
    media_id?: string;
  };
  /** Value of the header text `{{1}}`, when the template has one. */
  header_text?: string;
  /** Dynamic part of a button: URL suffix, coupon code or quick reply payload, by button index. */
  buttons?: { index: number; sub_type: 'url' | 'copy_code' | 'quick_reply'; value: string }[];
  /** Carousel template: the file, variables and buttons of every card. */
  carousel?: OutboundCarouselCard[];
  /** Limited-time offer with countdown: when the offer ends (ms since epoch). */
  limited_time_offer?: { expiration_time_ms: number };
}

/** A type alias (not an interface) so it can be stored as Prisma JSON. */
export type OutboundCarouselCard = {
  card_index: number;
  header_media: { type: 'image' | 'video'; url: string };
  body: string[];
  /** Quick replies carry their payload; links their `{{1}}` suffix. */
  buttons: { index: number; sub_type: 'quick_reply' | 'url'; value: string }[];
};

/** WhatsApp: botones de respuesta (máx. 3) o una lista (máx. 10 filas). */
export type OutboundInteractive =
  | { type: 'buttons'; buttons: { id: string; title: string }[] }
  | { type: 'list'; button: string; rows: { id: string; title: string; description?: string }[] };

export interface OutboundMessage {
  store_id: number;
  channel: MessagingChannel;
  /**
   * E.164 phone (`+573001234567`) or email address. On WhatsApp, also the user
   * id Meta gives of a person who hides their phone (`CO.1349…`).
   */
  to: string;
  body?: string;
  /** WhatsApp only: choices shown under `body`. */
  interactive?: OutboundInteractive;
  /**
   * Email only: ready-made, already sanitized HTML (a campaign rendered from a
   * library template). `body` stays the plain-text alternative. Absent means
   * the provider builds the HTML from `body`.
   */
  html?: string;
  subject?: string;
  template?: OutboundTemplate;
  /** At most one attachment per message (WhatsApp sends one media per message). */
  media?: OutboundMedia[];
  /**
   * Last inbound message of the conversation. WhatsApp only accepts free-form
   * text/media within 24 h of it; `null`/absent means the window is closed.
   */
  last_inbound_at?: Date | null;
  /**
   * Customer of the conversation, when linked. SMS and email are skipped
   * when this customer opted out of the channel in this store.
   */
  customer_id?: number | null;
  /**
   * Marketing message (a campaign). It is only sent when the customer's
   * consent for the channel allows marketing: never after an opt-out, and on
   * WhatsApp only with an explicit opt-in. Checked even in dry-run.
   */
  marketing?: boolean;
  /** `crm_messages.id` of the row being delivered. */
  idempotency_key: string;
  /**
   * QUI-1198: inbox row being delivered (email): the send is linked to it in
   * the store inbox, never duplicated.
   */
  crm_message_id?: number;
  /** Campaign the message belongs to: its benefit is what a card receives (QUI-1492). */
  campaign_id?: number;
  /** QUI-1198: campaign name shown as the origin of the email in the inbox. */
  campaign_name?: string | null;
}

/**
 * Normalized error codes. `provider_error_code` keeps the raw provider code
 * (e.g. Meta `131047`) for diagnostics.
 */
export type MessagingErrorCode =
  | 'RATE_LIMITED'
  | 'INVALID_RECIPIENT'
  | 'WINDOW_CLOSED'
  | 'OPTED_OUT'
  | 'AUTH'
  | 'SPEND_LIMIT'
  | 'TEMPLATE_INVALID'
  | 'INVALID_REQUEST'
  | 'CHANNEL_NOT_CONFIGURED'
  | 'TIMEOUT'
  | 'LOYALTY_OFF'
  | 'BENEFIT_ENDED'
  | 'CARD_CLOSED'
  | 'CARD_NOT_ELIGIBLE'
  | 'PROVIDER_ERROR'
  | 'UNKNOWN';

export interface SendResult {
  status: 'sent' | 'failed';
  provider: MessagingProviderName;
  provider_message_id?: string;
  error_code?: MessagingErrorCode;
  provider_error_code?: string;
  error_message?: string;
  /** Whether the queue may try again later (rate limits, transient errors). */
  retryable: boolean;
  cost_amount?: number;
}

/** Channel resolved from `social_channels`, with the token decrypted in memory. */
export interface ResolvedChannel {
  id: number;
  store_id: number;
  channel_type: string;
  provider: string;
  phone_number_id: string | null;
  waba_id: string | null;
  /** Plain token. Never log or persist it. */
  access_token: string | null;
  graph_version: string;
  /**
   * Non-secret channel settings from `social_channels.metadata`
   * (`sender_id` for SMS; `from_name`, `reply_to` for email).
   */
  settings?: Record<string, unknown>;
  /** Store name, used as the email sender label when none is configured. */
  store_name?: string;
}

export interface MessagingProvider {
  readonly name: MessagingProviderName;
  send(
    message: OutboundMessage,
    channel: ResolvedChannel | null,
  ): Promise<SendResult>;
}
