import type { DateRangeFilter } from '../../../../../../shared/interfaces/date-range-filter.interface';
import type {
  WaTemplateCategory,
  WaTemplateDesign,
} from '../../../../../../shared/constants/whatsapp-templates';
/** Shapes of `/store/customers/crm/conversations` (PLAN-CRM §4.3). */

export type CrmChannel = 'whatsapp' | 'sms' | 'email';
export type CrmConversationStatus = 'open' | 'pending' | 'snoozed' | 'closed';
export type CrmMessageDirection = 'inbound' | 'outbound';
export type CrmMessageChannel = CrmChannel | 'internal_note';
export type CrmMessageStatus =
  | 'queued'
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'bounced'
  | 'failed'
  | 'received';

/** Who originated an email of the store (QUI-1198). */
export type CrmEmailOrigin =
  | 'notification'
  | 'direct'
  | 'campaign'
  | 'flow'
  | 'resend';

/** Delivery filter; `failed_or_bounced` groups both failures. */
export type CrmEmailStatusFilter =
  | 'queued'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'bounced'
  | 'failed'
  | 'failed_or_bounced';

export interface CrmPerson {
  id: number;
  first_name: string | null;
  last_name: string | null;
}

/** Customer of a conversation; a company only has `legal_name`. */
export interface CrmConversationCustomer extends CrmPerson {
  legal_name?: string | null;
}

/** QUI-1256 · Customer of the store with the number or email of a conversation. */
export interface CrmContactMatch extends CrmConversationCustomer {
  email: string | null;
  phone: string | null;
  document_number: string | null;
  whatsapp_username?: string | null;
}

/** `POST …/conversations/:id/customer/detect`. */
export interface CrmCustomerDetection {
  conversation: CrmConversation;
  /** Candidates to choose from; empty when it was linked or nobody matches. */
  matches: CrmContactMatch[];
}

export interface CrmLastMessagePreview {
  text: string;
  direction: CrmMessageDirection;
  status: CrmMessageStatus;
  created_at: string;
}

export interface CrmAdRef {
  id: number;
  source_id: string;
  headline: string | null;
  source_url: string | null;
}

export interface CrmConversation {
  id: number;
  channel: CrmChannel;
  contact_address: string;
  /** Name of the WhatsApp profile, when it arrived with a message (QUI-1256). */
  contact_name?: string | null;
  /** WhatsApp user name, without «@» (QUI-1257). */
  contact_username?: string | null;
  /** The person hides the number: `contact_address` is an internal id, never shown. */
  contact_hidden_phone?: boolean;
  status: CrmConversationStatus;
  customer: CrmConversationCustomer | null;
  assigned_user: CrmPerson | null;
  social_channel_id: number | null;
  unread_count: number;
  last_message_at: string | null;
  last_inbound_at: string | null;
  snoozed_until: string | null;
  closed_at: string | null;
  created_at: string;
  window_open: boolean;
  window_expires_at: string | null;
  /** Meta ad that opened the conversation (Click to WhatsApp), if any. */
  ad?: CrmAdRef | null;
  ad_referred_at?: string | null;
  /** Only on list rows. */
  last_message_preview?: CrmLastMessagePreview | null;
  /** QUI-1545 · Last person who answered from the inbox. Only on list rows. */
  attending_user?: CrmPerson | null;
  /**
   * QUI-1545 · Until when «Orden creada» shows: 8 h after the newest order of the
   * open 24 h window, or when that window closes. Only on list rows.
   */
  order_mark_expires_at?: string | null;
  /** QUI-1215 · State of the AI agent of a flow on this chat; null when none attends it. */
  agent_state?: CrmAgentStateView | null;
  /** QUI-1215 · Actions the AI asked permission for and nobody decided yet. */
  pending_actions?: number;
}

export type CrmAgentStatus = 'active' | 'paused' | 'handed_off';

/** `GET …/conversations/:id/agent`. Dates arrive as ISO strings. */
export interface CrmAgentStateView {
  conversation_id: number;
  status: CrmAgentStatus;
  pause_reason: string | null;
  paused_by_user_id: number | null;
  paused_at: string | null;
  silenced_until: string | null;
  human_replied_at: string | null;
  resumed_at: string | null;
  replies_count: number;
  replies_cap: number | null;
  definition_id: number | null;
  last_instance_id: number | null;
  handoff_summary: string | null;
  handoff_to_user_id: number | null;
  handed_off_at: string | null;
}

/** An action the AI asked permission for (`…/agent/pending-actions`). */
export interface CrmAgentPendingAction {
  call_key: string;
  instance_id: number;
  stage_key: string | null;
  capability: string;
  label: string;
  permission: string;
  args: Record<string, unknown>;
  requested_at: string;
  can_decide: boolean;
}

/** Filter «IA» of the list. */
export type CrmAiFilter = 'attended' | 'active' | 'paused' | 'handed_off';

export interface CrmConversationStats {
  open: number;
  unassigned: number;
  mine: number;
  unread: number;
}

export interface CrmMessageMedia {
  type: string | null;
  mime: string | null;
  filename: string | null;
  /** Original file, by signed URL. */
  url: string | null;
  /** QUI-1524 · Signed URL that saves the original with its name instead of showing it. */
  download_url?: string | null;
  /**
   * QUI-1524 · Small still picture of a photo or sticker. Null in older
   * messages and in other files: use `url`. An animated sticker only moves in `url`.
   */
  thumb_url?: string | null;
  /** Size of the original file; null in older messages. */
  size_bytes?: number | null;
  error: string | null;
}

/** Attachment metadata of an email (the file is downloaded by signed URL). */
export interface CrmEmailAttachment {
  id: number;
  filename: string;
  content_type: string | null;
  size_bytes: number | null;
  /** Inline image of the HTML (`cid:`), shown inside the preview. */
  inline: boolean;
  /**
   * What the file is when its name does not say it (r9 H13), e.g. the DIAN
   * ZIP of an invoice: «Factura electrónica (ZIP con el PDF y el XML de la DIAN)».
   */
  description?: string | null;
  /** True only when the file is stored and the content is not protected. */
  available: boolean;
}

/** Campaign of a message and who sent or scheduled it; internal (QUI-1482). */
export interface CrmMessageCampaign {
  id: number;
  name: string;
  scheduled: boolean;
  /** `null` when it is not known (old sends). */
  sent_by: { id: number; name: string; via: 'vex' | 'external_ai' | null } | null;
}

export interface CrmMessage {
  id: number;
  conversation_id: number;
  direction: CrmMessageDirection;
  channel: CrmMessageChannel;
  status: CrmMessageStatus;
  body: string | null;
  /** QUI-1517 · Edited in WhatsApp: `body` is the last text. */
  edited_at?: string | null;
  body_before_edit?: string | null;
  template_name: string | null;
  template_language: string | null;
  media: CrmMessageMedia[];
  sent_by: CrmPerson | null;
  error_code: string | null;
  error_message: string | null;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
  /** Set when the API returned the first send of a repeated `client_request_id`. */
  duplicate?: boolean;
  /** QUI-1495 · Advertising still in the queue: when the law lets it out. */
  waits_until?: string | null;
  // QUI-1198 · Email data (null or absent for other channels).
  subject?: string | null;
  from_address?: string | null;
  /** Inbound reply: false when its sender could not be verified (r2 H1). */
  sender_verified?: boolean | null;
  origin?: CrmEmailOrigin | null;
  origin_name?: string | null;
  template_key?: string | null;
  /** Readable name of the fixed notice (QUI-1198 r1 H4); null for templates. */
  notice_label?: string | null;
  is_automatic?: boolean;
  content_protected?: boolean;
  status_reason?: string | null;
  attachments?: CrmEmailAttachment[];
  bounced_at?: string | null;
  /** QUI-1215 · Sent by the AI of a flow. */
  is_ai?: boolean;
  campaign?: CrmMessageCampaign | null;
  /** QUI-1312 · Order created from the chat that this automatic note announces. */
  order_id?: number | null;
}

/** Why an email cannot be sent again (detail of `/crm/emails/:id`). */
export type CrmEmailResendBlockReason =
  | 'protected'
  | 'content_unavailable'
  | 'attachment_unavailable'
  | 'invalid_address'
  | 'bounced_permanent'
  | 'complained'
  /** The original is still queued or sending (r5 H7). */
  | 'in_progress';

export interface CrmEmailEvent {
  id: number;
  event_type: string;
  reason_code: string | null;
  reason_text: string | null;
  occurred_at: string;
}

/** Same shape in the thread and in the detail (r9 N11). */
export type CrmEmailDetailAttachment = CrmEmailAttachment;

/** `GET /store/customers/crm/emails/:messageId`. */
export interface CrmEmailDetail {
  id: number;
  conversation_id: number;
  conversation: {
    id: number;
    contact_address: string;
    customer: CrmPerson | null;
  };
  to_address: string;
  subject: string | null;
  status: CrmMessageStatus;
  status_reason_code: string | null;
  status_reason: string | null;
  origin: CrmEmailOrigin | null;
  origin_key: string | null;
  notice_label?: string | null;
  origin_name: string | null;
  template_key: string | null;
  is_automatic: boolean;
  sent_by: CrmPerson | null;
  business_ref: { type: string; id: number } | null;
  content_protected: boolean;
  preview_available: boolean;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
  bounced_at: string | null;
  attachments: CrmEmailDetailAttachment[];
  events: CrmEmailEvent[];
  can_resend: boolean;
  resend_blocked_reason: CrmEmailResendBlockReason | null;
  resent_from: { id: number; created_at: string } | null;
}

/** Stored HTML of an email (`/crm/emails/:id/preview`). */
export interface CrmEmailPreview {
  html: string;
  /** Origins of the signed URLs of its inline (`cid:`) images. */
  inline_image_origins: string[];
  /** It loads images from somewhere else (blocked until the advisor asks, r2 H11). */
  remote_images: boolean;
}

export interface CrmEmailAttachmentUrl {
  url: string;
  filename: string;
  content_type: string | null;
}

export interface CrmEmailResendResult {
  resent: boolean;
  to_address: string;
  conversation_id: number;
}

/** Row of the flat sent-emails list (`GET /store/customers/crm/emails`). */
export interface CrmEmailListItem {
  id: number;
  conversation_id: number;
  to_address: string;
  customer: CrmPerson | null;
  subject: string | null;
  status: CrmMessageStatus;
  status_reason_code: string | null;
  status_reason: string | null;
  origin: CrmEmailOrigin | null;
  origin_key: string | null;
  notice_label?: string | null;
  origin_name: string | null;
  template_key: string | null;
  is_automatic: boolean;
  sent_by: CrmPerson | null;
  attachments_count: number;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
  bounced_at: string | null;
}

/** Filters of the sent-emails view; dates are days of the store's timezone. */
export interface SentEmailsFilters {
  origin?: CrmEmailOrigin;
  status?: CrmEmailStatusFilter;
  date_from?: string;
  date_to?: string;
  /** Preset chosen in the date filter (r9 H10). Screen state only, never sent to the API. */
  date_preset?: DateFilterPreset;
}

/** Date filter preset shown again when Filtros reopens (r9 H10). */
export type DateFilterPreset = NonNullable<DateRangeFilter['preset']>;

export interface CrmEmailsQuery extends Omit<SentEmailsFilters, 'date_preset'> {
  q?: string;
  customer_id?: number;
  page?: number;
  limit?: number;
}

export interface CrmEmailsPage {
  data: CrmEmailListItem[];
  total: number;
  page: number;
  totalPages: number;
}

/** `GET /store/customers/crm/emails/stats`: same filters, every state. */
export interface CrmEmailStats {
  /** Accepted by the provider: sent, delivered or opened. */
  sent: number;
  /** Delivered or opened. */
  delivered: number;
  opened: number;
  failed_or_bounced: number;
}

export interface CrmMessagesPage {
  data: CrmMessage[];
  has_more: boolean;
  next_before_id: number | null;
}

export interface CrmConversationsPage {
  data: CrmConversation[];
  total: number;
  page: number;
  totalPages: number;
}

/** Tabs of the inbox list. */
export type InboxFilter = 'all' | 'unread' | 'unassigned' | 'mine' | 'open' | 'closed';

/** Channel, origin, delivery and date filters of the inbox list. */
export interface InboxAdvancedFilters {
  channel?: CrmChannel;
  origin?: CrmEmailOrigin;
  message_status?: CrmEmailStatusFilter;
  date_from?: string;
  date_to?: string;
  /** Screen state only (r9 H10): never sent to the API. */
  date_preset?: DateFilterPreset;
  /** QUI-1215 · Chats the AI of a flow attends. */
  ai?: CrmAiFilter;
}

export interface CrmConversationsQuery {
  status?: CrmConversationStatus;
  channel?: CrmChannel;
  assigned?: 'me' | 'unassigned' | number;
  q?: string;
  /** QUI-1198 · Email filters: they apply together to one outbound email. */
  origin?: CrmEmailOrigin;
  message_status?: CrmEmailStatusFilter;
  /** Days `YYYY-MM-DD` of the store's timezone. */
  date_from?: string;
  date_to?: string;
  /** QUI-1215 · AI attention filter. */
  ai?: CrmAiFilter;
  /** QUI-1537 · Only chats with unread messages. */
  unread?: true;
  page?: number;
  limit?: number;
}

export interface CrmTemplateInput {
  name: string;
  language: string;
  /** Body variables, in order. */
  variables: string[];
  /** Variables outside the body (header, buttons, carousel cards). */
  parameters?: { key: string; value: string }[];
}

/** QUI-1337 · A variable to fill before sending a template. */
export interface CrmInboxTemplateField {
  /** `header`, `body.0`, `button.1`, `card.0.body.0`, `card.0.button.1`. */
  key: string;
  label: string;
  example: string;
  /** What the store already knows of the customer; empty when it does not. */
  value: string;
}

/** Approved and active template that can be sent in a conversation. */
export interface CrmInboxTemplate {
  id: number;
  name: string;
  language: string;
  category: WaTemplateCategory;
  design: WaTemplateDesign;
  fields: CrmInboxTemplateField[];
}

export interface CrmInboxTemplates {
  /** False when the store has no connected WhatsApp channel. */
  connected: boolean;
  /** Approved templates left out because Vendix cannot send them. */
  hidden_count: number;
  /** When an advertising one sent now goes out; `null` = at once (QUI-1495). */
  advertising_waits_until?: string | null;
  templates: CrmInboxTemplate[];
}

/** QUI-1524 · What a person can attach to a WhatsApp message. */
export type CrmAttachmentType = 'image' | 'video' | 'audio' | 'document' | 'sticker';

/** File stored by `POST :id/attachments`, ready to be sent. */
export interface CrmUploadedAttachment {
  type: CrmAttachmentType;
  key: string;
  filename: string;
  mime: string;
  size_bytes: number;
  url: string | null;
}

export interface SendCrmMessageRequest {
  /** With an attachment, its caption. */
  body?: string;
  template?: CrmTemplateInput;
  attachments?: Pick<CrmUploadedAttachment, 'type' | 'key' | 'filename' | 'mime'>[];
  client_request_id: string;
}

/** SSE payloads: ids and states only, the client re-reads through REST. */
export interface CrmInboxEvent {
  type: 'crm.message' | 'crm.conversation';
  conversation_id: number;
  assigned_user_id: number | null;
  message_id?: number;
  status?: string;
  direction?: CrmMessageDirection;
  /** QUI-1215 · Pending AI actions of the chat, when the event carries them. */
  pending_actions?: number;
}

// ---- QUI-1218 · Composer: quick replies, payment link and quotation ----

export interface CrmQuickReply {
  id: number;
  title: string;
  /** Stored without the leading `/`, lowercase. */
  shortcut: string;
  body: string;
  category: string | null;
  is_active: boolean;
}

export interface CrmQuickReplyInput {
  title: string;
  shortcut: string;
  body: string;
  category: string | null;
  is_active: boolean;
}

export interface CrmPayableOrder {
  id: number;
  order_number: string;
  grand_total: number;
  remaining_balance: number;
  currency: string | null;
  created_at: string;
}

export interface CrmPaymentLinkRequest {
  amount?: number;
  order_id?: number;
  description?: string;
  client_request_id: string;
}

export interface CrmPaymentLinkResult {
  /** Null only for a retry whose original request is no longer readable. */
  payment_request_id: number | null;
  url: string | null;
  message: CrmMessage;
}

export interface CrmQuotationShareResult {
  quotation_id: number;
  /** False when the summary went out but the quotation stayed in draft. */
  quotation_sent?: boolean;
  message: CrmMessage;
}
