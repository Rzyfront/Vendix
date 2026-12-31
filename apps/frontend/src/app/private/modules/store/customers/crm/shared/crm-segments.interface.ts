/** Segment filter v1 and campaigns (PLAN-CRM §4.5 / §4.7). */

export type SegmentOperator =
  | 'eq'
  | 'neq'
  | 'in'
  | 'not_in'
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

export type OpportunityStatus = 'open' | 'won' | 'lost';

export interface SegmentRule {
  field: string;
  cmp: SegmentOperator;
  value: SegmentValue;
  /** Only `pipeline`: opportunities it counts; absent = only the open ones. */
  statuses?: OpportunityStatus[];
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
/** How a customer got into a segment. */
export type SegmentMembershipVia = 'rule' | 'manual' | 'both';

export interface SegmentCustomer {
  id: number;
  first_name: string;
  last_name: string;
  legal_name?: string | null;
  person_type?: string | null;
  /** Only in the customers of a saved segment. */
  via?: SegmentMembershipVia;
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
  /** Customers listed: the whole segment, or the matches of a search. */
  total: number;
  /** Size of the segment, the same with and without a search. */
  segmentTotal: number;
  /** A search nobody of the segment matches: store customers that do. */
  outside: { total: number; customers: SegmentCustomer[] } | null;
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

export type CampaignChannel = 'whatsapp' | 'sms' | 'email' | 'loyalty_card';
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

/** What a campaign leaves on the loyalty card (QUI-1492). */
export type LoyaltyBenefitKind = 'double_stamp' | 'early_reward' | 'coupon';

export interface CampaignLoyaltyBenefit {
  kind: LoyaltyBenefitKind;
  starts_at?: string | null;
  /** Only the double stamp chooses when it ends. */
  ends_at?: string | null;
  coupon_id?: number | null;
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
  /** Loyalty card only; `body` is the message people read on it. */
  loyalty_benefit?: CampaignLoyaltyBenefit;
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
  confirm_prizes?: ConfirmedPrizes;
}

/** Loyalty card: the people and the cost of the rewards the person confirmed (QUI-1492). */
export interface ConfirmedPrizes {
  recipients: number;
  prize_cost: number | null;
}

/** New content of a draft or a prepared campaign (QUI-1482). */
export interface UpdateCrmCampaign extends CreateCrmCampaign {
  /** Prepared: also apply it to its scheduled sends, confirming their cost. */
  update_scheduled?: boolean;
  confirm_scheduled_cost?: number;
  confirm_scheduled_prizes?: ConfirmedPrizes;
}

/** Scheduled sends of a prepared campaign with new content (QUI-1482). */
export interface ScheduledSendsEstimate {
  sends: Array<{
    id: number;
    scheduled_at: string;
    segments: Array<{ id: number; name: string }>;
    recipients: number;
    recipients_unknown_consent?: number;
    estimated_cost: number;
    confirmed_cost: number;
    prize_cost?: CampaignPrizeCost;
  }>;
  recipients: number;
  /** Loyalty card: rewards of all of them. */
  prize_cost?: CampaignPrizeCost;
  recipients_unknown_consent?: number;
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

/** What the rewards of a card campaign may cost the store (QUI-1492). */
export interface CampaignPrizeCost {
  amount: number | null;
  currency: string;
  basis: 'cost' | 'price' | 'value';
  /** Coupon only: uses it has left, when they do not reach everybody. */
  uses_left?: number;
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
  /** Of `recipients`: without a recorded permission; they receive it too. */
  recipients_unknown_consent?: number;
  excluded_no_consent: number;
  /** Of `excluded_no_consent`: customers who unsubscribed. */
  excluded_opted_out?: number;
  /** Of `excluded_no_consent`: no answer recorded (0 while «sin dato» counts as accepted). */
  excluded_unknown?: number;
  excluded_no_address: number;
  excluded_duplicate: number;
  /** Retry only: failed messages that would fail again (QUI-1482). */
  excluded_not_retryable?: number;
  /** To the segments of the card: already got every contact of the week (QUI-1492). */
  excluded_limit?: number;
  /** They are out because the store has the notices of the card at 0 a week. */
  notices_off?: boolean;
  /**
   * Loyalty card: what the rewards may cost the store, in its own currency.
   * `null` when there is not enough data to tell.
   */
  prize_cost?: CampaignPrizeCost;
  /** Loyalty card: when the double stamp of this send ends. */
  benefit_ends_at?: string | null;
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

/** When a send goes out by the legal hours of advertising (QUI-1495). */
export interface CampaignSendWindow {
  /** At the moment asked for; otherwise `send_at` is the next allowed one. */
  allowed: boolean;
  reason: 'sunday' | 'holiday' | 'before_hours' | 'after_hours' | null;
  send_at: string;
}

/** Person who sent or scheduled a campaign; internal, the customer never sees it. */
export interface CampaignSender {
  id: number;
  name: string;
  /** Through Vex or an AI connected by the store; `null` = from the screen. */
  via: 'vex' | 'external_ai' | null;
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
  /** Its messages wait for the legal hours of advertising (QUI-1495). */
  waiting_until?: string | null;
  /** Why a send that failed before starting did not go out. */
  failure_reason?: string | null;
  estimated_cost: string | number | null;
  recipients_read?: number;
  /** Sum of the price Vendix kept for each SMS; no provider reports what it charged. */
  charged_cost?: number | null;
  /** Estimated cost: the confirmed one, and only of what left once it ended. */
  cost?: number | null;
  cost_is_estimated?: boolean;
  sent_by?: CampaignSender | null;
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
  loyalty_benefit?: CampaignLoyaltyBenefit | null;
}

export interface CampaignMetrics {
  queued: number;
  sent: number;
  delivered: number;
  read: number;
  /** First message of the customer in the same channel within 7 days. */
  replied?: number;
  /** Follow-up groups: unread + read_no_reply + replied = sent. */
  unread?: number;
  read_no_reply?: number;
  /** Customers of each group for the follow-up, without who opted out. */
  follow_up?: Record<CampaignFollowUpGroup, number>;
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
  /** Failed messages that «Reintentar fallidos» can send again. */
  retryable?: number;
  /** Loyalty card: what the rewards already given may cost. */
  prize_cost?: CampaignPrizeCost;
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
  /** Loyalty card: it has the benefit, but its notice did not sound and why. */
  notice_note?: string | null;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
  cost_amount: string | number | null;
  /** `null` when the viewer may not open that chat (QUI-1482). */
  conversation_id: number | null;
  /** The message as it left for this customer. */
  subject?: string | null;
  body?: string | null;
  template_variables?: string[];
  /** Email with a template: `body` only has its name. */
  email_templated?: boolean;
  /** The email as it left was kept and the viewer may open it. */
  email_preview?: boolean;
  replied_at?: string | null;
  /** First answer; only for whoever may open the chat. */
  reply_text?: string | null;
  opted_out_at?: string | null;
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

/** One figure of a send: the list filtered by it has exactly that many rows. */
export type CampaignResult =
  | 'sent'
  | 'delivered'
  | 'read'
  | 'replied'
  | 'failed'
  | 'pending'
  | 'opted_out'
  | 'unread'
  | 'read_no_reply'
  | 'no_reply';

export type CampaignHistoryStatus = Exclude<CampaignStatus, 'draft'>;

/** Filters of «Historial de envíos» (QUI-1482). */
export interface CampaignHistoryQuery {
  page?: number;
  limit?: number;
  search?: string;
  channel?: CampaignChannel | '';
  segment_id?: number | null;
  status?: CampaignHistoryStatus | '';
  date_from?: string;
  date_to?: string;
}

export type CampaignFollowUpGroup = 'unread' | 'read_no_reply' | 'no_reply' | 'replied';
export type CampaignFollowUpAction = 'segment' | 'task' | 'opportunity';

export interface CampaignFollowUpInput {
  group: CampaignFollowUpGroup;
  action: CampaignFollowUpAction;
  /** Name of the segment, or title of each task or opportunity. */
  name: string;
  confirm_customers: number;
  assigned_user_id?: number;
  due_at?: string;
}

export interface CampaignFollowUpResult {
  created: number;
  failed: number;
  segment: { id: number; name: string } | null;
}

/** A campaign one customer received. */
export interface CustomerCampaignMessage {
  id: number;
  status: CampaignRecipientStatus;
  channel: CampaignChannel;
  created_at: string;
  sent_at: string | null;
  delivered_at: string | null;
  read_at: string | null;
  failed_at: string | null;
  failure_reason: string | null;
  conversation_id: number | null;
  campaign: { id: number; name: string } | null;
}

export interface CustomerCampaignsPage {
  data: CustomerCampaignMessage[];
  total: number;
  page: number;
  totalPages: number;
}
