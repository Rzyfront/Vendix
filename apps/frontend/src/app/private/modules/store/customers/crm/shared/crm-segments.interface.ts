/** Segment filter v1 and campaigns (PLAN-CRM §4.5 / §4.7). */

export type SegmentOperator =
  | 'eq'
  | 'neq'
  | 'in'
  | 'gte'
  | 'lte'
  | 'between'
  | 'exists'
  | 'within_days'
  | 'older_than_days';

export type SegmentValue =
  | number
  | string
  | boolean
  | number[]
  | string[]
  | [number, number]
  | [string, string];

export interface SegmentRule {
  field: string;
  cmp: SegmentOperator;
  value: SegmentValue;
}

export interface SegmentGroup {
  op: 'and' | 'or';
  rules: Array<SegmentRule | SegmentGroup>;
}

export interface CrmSegment {
  id: number;
  name: string;
  description: string | null;
  filter: SegmentGroup;
  filter_version: number;
  is_dynamic: boolean;
  last_count: number | null;
  last_counted_at: string | null;
  created_by_user_id: number | null;
  created_at: string;
  updated_at: string;
}

/** Customer of a segment; contact data arrives already masked. */
export interface SegmentCustomer {
  id: number;
  first_name: string;
  last_name: string;
  email: string | null;
  phone: string | null;
  orders_count: number;
  total_spent: string;
  last_order_at: string | null;
}

export interface SegmentPreview {
  count: number;
  sample: SegmentCustomer[];
  filter: SegmentGroup;
}

export interface SegmentCustomersPage {
  data: SegmentCustomer[];
  total: number;
  page: number;
  totalPages: number;
}

export interface SaveCrmSegment {
  name: string;
  description?: string | null;
  filter: SegmentGroup;
}

/** A segment without rules: its customers are added by hand from their profile. */
export interface SaveManualCrmSegment {
  name: string;
  description?: string | null;
  is_dynamic: false;
}

/** Outcome of adding customers to a segment by hand, in bulk. */
export interface SegmentMembersAddResult {
  added: number;
  already: number;
  not_found: number[];
  total: number | null;
}

export interface SegmentMembersRemoveResult {
  removed: number;
  total: number | null;
}

/** Outcome of importing a file of emails, documents or phones. */
export interface SegmentMembersImportResult {
  added: number;
  already: number;
  matched: number;
  not_found: string[];
  total: number | null;
}

export type CampaignChannel = 'whatsapp' | 'sms' | 'email';
export type CampaignStatus =
  | 'draft'
  | 'scheduled'
  | 'sending'
  | 'sent'
  | 'cancelled'
  | 'failed';

export interface CampaignTemplateInput {
  name: string;
  language: string;
  variables?: string[];
}

/**
 * What is sent and to whom; shared by the estimate and the campaign itself.
 * The audience is `segment_ids` (one or more) or a single `segment_id`; a
 * prepared campaign has neither.
 */
export interface CampaignContentInput {
  segment_id?: number;
  segment_ids?: number[];
  channel: CampaignChannel;
  template?: CampaignTemplateInput;
  body?: string;
  subject?: string;
  /** QUI-1132 · «Enviar este WhatsApp» of the campaign template (off by default). */
  whatsapp_template_enabled?: boolean;
  /** Email only: library template of the campaign (QUI-1131). */
  email_template_id?: number;
  /** «Enviar este correo» switch: only on does the template replace `body`. */
  email_template_enabled?: boolean;
  /** Coupon that fills the `{{promotion.*}}` tokens of the template. */
  coupon_id?: number;
}

/** Active store coupon offered to an email template campaign (QUI-1131). */
export interface CampaignCoupon {
  id: number;
  code: string;
  name: string;
}

/** Library email template as the campaign wizard lists it. */
export interface CampaignEmailTemplate {
  id: number;
  name: string;
  subject: string;
  is_active: boolean;
}

export interface CampaignTestEmailResult {
  sent_to: string;
}

export interface CreateCrmCampaign extends CampaignContentInput {
  name: string;
  scheduled_at?: string;
  /** Saved ready to launch, without segments (QUI-1133). */
  prepared?: boolean;
}

/** Launch of a prepared campaign to one or more segments (QUI-1133). */
export interface LaunchCrmCampaign {
  segment_ids: number[];
  scheduled_at?: string;
  confirm_estimated_cost: number;
}

/** New content of a draft or a prepared campaign (QUI-1482). */
export interface UpdateCrmCampaign extends CreateCrmCampaign {
  /** Prepared: also apply it to its scheduled sends, confirming their cost. */
  update_scheduled?: boolean;
  confirm_scheduled_cost?: number;
}

/** Scheduled sends of a prepared campaign with new content (QUI-1482). */
export interface ScheduledSendsEstimate {
  sends: Array<{
    id: number;
    scheduled_at: string;
    segments: Array<{ id: number; name: string }>;
    recipients: number;
    estimated_cost: number;
    confirmed_cost: number;
  }>;
  recipients: number;
  estimated_cost: number;
  currency: 'USD';
}

/** What the first eligible recipient would receive. */
export interface CampaignSample {
  customer_name: string;
  subject: string | null;
  body: string | null;
  template_variables: string[];
}

export interface CampaignEstimate {
  segment_id: number;
  segment_ids: number[];
  channel: CampaignChannel;
  /** Unique customers across the segments. */
  segment_total: number;
  /** Customers in more than one segment, counted once. */
  segments_overlap: number;
  recipients: number;
  excluded_no_consent: number;
  /** Of `excluded_no_consent`: customers who unsubscribed. */
  excluded_opted_out?: number;
  /** Of `excluded_no_consent`: no answer recorded (0 while «sin dato» counts as accepted). */
  excluded_unknown?: number;
  excluded_no_address: number;
  excluded_duplicate: number;
  /** USD, up to 4 decimals. */
  estimated_cost: number;
  currency: 'USD';
  spend_remaining: number | null;
  exceeds_spend_limit: boolean;
  max_recipients: number;
  exceeds_max_recipients: boolean;
  template_verified: boolean | null;
  sample: CampaignSample | null;
}

export interface CrmCampaign {
  id: number;
  name: string;
  channel: CampaignChannel;
  segment_id: number | null;
  template_name: string | null;
  template_language: string | null;
  template_variables: string[] | null;
  body: string | null;
  subject: string | null;
  status: CampaignStatus;
  scheduled_at: string | null;
  started_at: string | null;
  finished_at: string | null;
  recipients_total: number;
  recipients_sent: number;
  recipients_failed: number;
  /** Counted from the messages: total = sent + failed + pending (QUI-1482). */
  recipients_delivered?: number;
  recipients_pending?: number;
  /** Why a send that failed before starting did not go out. */
  failure_reason?: string | null;
  estimated_cost: string | number | null;
  /** Prepared campaign: content only, launched to segments later. */
  is_prepared: boolean;
  launched_from_id: number | null;
  launched_from: { id: number; name: string } | null;
  segment_ids: number[];
  /** Every segment of the send, in order. */
  segments: Array<{ id: number; name: string }>;
  _count?: { launches: number };
  created_at: string;
  updated_at: string;
  segment: { id: number; name: string } | null;
  /** Email campaigns sent from a library template. */
  email_template_id?: number | null;
  email_template_name?: string | null;
  /** «Enviar este correo» switch of the campaign template. */
  email_template_enabled?: boolean;
  coupon_id?: number | null;
}

export interface CampaignMetrics {
  queued: number;
  sent: number;
  delivered: number;
  read: number;
  /** Any customer message within 72 h, or the template button. */
  replied?: number;
  /** Failed plus bounced: every recipient whose email did not arrive. */
  failed: number;
  /** Of `failed`, the ones the mail server bounced (QUI-1198 r5 H1). */
  bounced?: number;
  opted_out: number;
  failed_by_reason: Record<string, number>;
  /** The same failures in plain words (QUI-1482). */
  failures?: Array<{ reason: string; count: number }>;
}

export interface CrmCampaignDetail extends CrmCampaign {
  metrics: CampaignMetrics;
  /** Launches of a prepared campaign, newest first; empty for a send. */
  launches: CrmCampaign[];
}

export interface CrmCampaignWithEstimate extends CrmCampaign {
  /** `null` for a prepared campaign: it has no audience yet. */
  estimate: CampaignEstimate | null;
}

export interface CampaignsPage {
  data: CrmCampaign[];
  total: number;
  page: number;
  totalPages: number;
}

export type CampaignRecipientStatus =
  | 'queued'
  /** Being handed to the provider. */
  | 'sending'
  | 'sent'
  | 'delivered'
  | 'read'
  | 'failed'
  /** Email the recipient's server rejected after it left (QUI-1198). */
  | 'bounced';

export interface CampaignRecipient {
  id: number;
  status: CampaignRecipientStatus;
  error_code: string | null;
  /** Plain reason of a failed or bounced message (QUI-1482). */
  failure_reason?: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
  cost_amount: string | number | null;
  conversation_id: number;
  customer: { id: number; first_name: string | null; last_name: string | null } | null;
  /** Masked unless the viewer has `store:customers:contact:read`. */
  address: string;
}

export interface CampaignRecipientsPage {
  data: CampaignRecipient[];
  total: number;
  page: number;
  totalPages: number;
}
