/** Shapes of the store CRM API (PLAN-CRM §4.4-§4.6). */

export interface CrmPerson {
  id: number;
  first_name: string | null;
  last_name: string | null;
}

/** Customer of a task or opportunity; a company only has `legal_name`. */
export interface CrmCustomer extends CrmPerson {
  legal_name?: string | null;
  person_type?: string | null;
  phone?: string | null;
  email?: string | null;
  document_type?: string | null;
  document_number?: string | null;
}

export type CrmConsent = 'unknown' | 'opted_in' | 'opted_out';
export type CrmConsentKind = 'whatsapp' | 'sms' | 'email' | 'ai_ads';

/** One change of a customer permission (newest first from the API). */
export interface CrmConsentEvent {
  id: number;
  consent: CrmConsentKind;
  previous_value: CrmConsent | null;
  new_value: CrmConsent;
  source: string;
  note: string | null;
  created_at: string;
  /** null = the customer did it (e.g. replied «BAJA»). */
  actor: CrmPerson | null;
}
export type CrmCustomerSource =
  | 'pos'
  | 'ecommerce'
  | 'whatsapp'
  | 'landing'
  | 'import'
  | 'manual'
  | 'referral'
  | 'meta_ad';

export interface CrmTag {
  id: number;
  name: string;
  color: string | null;
  /** Grupo del catálogo (`Temperatura`, `Prioridad`, …); `null` = sin grupo. */
  group_name: string | null;
  /** «Cuándo se pone»: la regla humana para usar la etiqueta. */
  description: string | null;
  customers_count?: number;
}

/** Editable fields of a tag (`PATCH /store/customers/crm/tags/:id`). */
export interface SaveCrmTag {
  name?: string;
  color?: string | null;
  group_name?: string | null;
  description?: string | null;
}

/** How a customer belongs to a segment: by its rules, added by hand, or both. */
export type CrmSegmentMembershipVia = 'rule' | 'manual' | 'both';

export interface CrmSegmentMembership {
  id: number;
  name: string;
  is_dynamic: boolean;
  via: CrmSegmentMembershipVia;
}

/** Segments and tags of one customer (customer list and profile). */
export interface CustomerCrmMemberships {
  customer_id: number;
  tags: CrmTag[];
  segments: CrmSegmentMembership[];
}

export interface CrmStage {
  id: number;
  pipeline_id: number;
  name: string;
  kind: 'open' | 'won' | 'lost';
  probability: number | null;
  color: string | null;
  sort_order?: number;
  is_active?: boolean;
  /** QUI-1135: on entering the stage, add the customer to this segment (null = off). */
  on_enter_add_segment_id?: number | null;
  /** QUI-1135: on entering the stage, remove the customer from this segment (null = off). */
  on_enter_remove_segment_id?: number | null;
  /** QUI-1220: days in the stage before a card shows as stalled (null = no alert). */
  stale_after_days?: number | null;
}

/** QUI-1135: where a manual segment change is made from (shown in the customer history). */
export type CrmSegmentOrigin =
  | { source: 'pipeline'; opportunity_id: number }
  | { source: 'task'; task_id: number };

export interface CrmRfm {
  period_days: number;
  recency_days: number | null;
  frequency: number;
  monetary: string;
  last_purchase_at: string | null;
  scores: { r: number; f: number; m: number } | null;
  segment: string | null;
  description: string | null;
}

export interface CrmAdOrigin {
  ad_id: number;
  source_id: string;
  headline: string | null;
  source_url: string | null;
  campaign_name: string | null;
  at: string | null;
}

export interface CustomerCrmProfile {
  customer: CrmCustomer | null;
  owner: CrmPerson | null;
  source: CrmCustomerSource | null;
  stage: CrmStage | null;
  last_contact_at: string | null;
  consents: {
    whatsapp: CrmConsent;
    sms: CrmConsent;
    email: CrmConsent;
    ai_ads: CrmConsent;
    updated_at: string | null;
    source: string | null;
  };
  tags: CrmTag[];
  open_tasks: number;
  overdue_tasks: number;
  open_opportunities: { count: number; amount: string };
  rfm: CrmRfm;
  ad_origin?: CrmAdOrigin | null;
  /**
   * QUI-1219 · Open receivables balance (cartera `open|partial|overdue`),
   * decimal string; null when the user lacks `store:accounts_receivable:read`.
   */
  pending_balance?: string | null;
  /** QUI-1219 · Next `pending|confirmed` booking from today, or null. */
  next_booking?: CrmNextBooking | null;
  /** QUI-1257 · The customer already wrote on WhatsApp: the chat can be answered without a phone. */
  has_whatsapp_chat?: boolean;
}

/** QUI-1219 · Next booking shown in the profile header. */
export interface CrmNextBooking {
  id: number;
  booking_number: string;
  /** `YYYY-MM-DD` (date only). */
  date: string;
  start_time: string;
  status: string;
  product_name: string | null;
}

export interface UpdateCustomerCrmProfile {
  owner_user_id?: number | null;
  source?: CrmCustomerSource | null;
  stage_id?: number | null;
  consents?: Partial<Record<CrmConsentKind, CrmConsent>>;
}

/** Kind of an item of the customer timeline. */
export type CrmTimelineItemType =
  | 'order'
  | 'payment'
  | 'quotation'
  | 'booking'
  | 'message'
  | 'task'
  | 'note'
  | 'segment'
  // QUI-1219 · invoices and logged activities (calls, meetings, visits).
  | 'invoice'
  | 'activity';

/**
 * Filter of the customer timeline: an item type, or one of the message
 * channels (QUI-1219): `email`/`whatsapp` return `message` items of that
 * channel and `other_message` the rest (SMS…). `note` also returns the
 * internal notes of the Bandeja.
 */
export type CrmTimelineFilter = CrmTimelineItemType | 'email' | 'whatsapp' | 'other_message';

/** QUI-1219 · Kind of a CRM note: a plain note or a logged activity. */
export type CrmNoteKind = 'note' | 'call' | 'meeting' | 'visit' | 'other';

export interface CrmTimelineItem {
  type: CrmTimelineItemType;
  at: string;
  title: string;
  summary: string | null;
  status: string | null;
  amount: string | null;
  currency: string | null;
  ref: { kind: CrmTimelineItemType; id: number };
  actor: CrmPerson | null;
  /** Tasks: `created` (when it was created) or `completed` (with its outcome). */
  event?: 'created' | 'completed';
  outcome_note?: string | null;
  /** A follow-up task names the task it came from. */
  previous_task?: { id: number; title: string } | null;
  /** Tasks: due date, formatted in the store time zone. */
  due_at?: string | null;
  /** QUI-1219 · Messages: channel (`whatsapp`, `email`, `sms`, `internal_note`). */
  channel?: string | null;
  /** QUI-1219 · Activities: what was logged (call, meeting, visit, other). */
  activity_kind?: CrmNoteKind | null;
  /** QUI-1254 · Notes written in the inbox: the conversation they came from. */
  source_conversation_id?: number | null;
}

export interface CrmTimelinePage {
  data: CrmTimelineItem[];
  meta: { has_more: boolean; next_before: string | null };
}

export interface CrmNote {
  id: number;
  body: string;
  is_pinned: boolean;
  /** QUI-1219 · `note` unless it is a logged activity. */
  kind?: CrmNoteKind;
  created_at: string;
  created_by: CrmPerson | null;
  /**
   * QUI-1254 · Written as an internal note in the inbox: the conversation it
   * came from. Its text is the chat's and is not edited from the profile.
   */
  source_conversation_id?: number | null;
}

export type CrmTaskStatus = 'pending' | 'done' | 'cancelled';

export interface CrmTask {
  id: number;
  title: string;
  description: string | null;
  status: CrmTaskStatus;
  due_at: string | null;
  is_overdue: boolean;
  completed_at: string | null;
  customer: CrmCustomer | null;
  assigned_user: CrmPerson | null;
  created_by: CrmPerson | null;
  opportunity: { id: number; title: string } | null;
  /** People who help with the task; they see it and can complete it. */
  support_users?: CrmPerson[];
  /** Stage the linked opportunity moves to when the task is completed. */
  move_to_stage?: Pick<CrmStage, 'id' | 'name' | 'kind' | 'color'> | null;
  /** Only in the answer of the step to `done` of a task that moves. */
  opportunity_move?: CrmTaskOpportunityMove | null;
  /** «¿Qué pasó?»: written when the task was completed. */
  outcome_note?: string | null;
  /** Task this one came from («Crear siguiente tarea»). */
  previous_task?: { id: number; title: string; status: CrmTaskStatus } | null;
  /** Only in the answer of the step that completed the task and created the next one. */
  next_task?: CrmTask;
  conversation_id: number | null;
  created_at: string;
}

/** Why completing a task did not move its opportunity. */
export type CrmTaskMoveSkipReason =
  | 'opportunity_missing'
  | 'opportunity_closed'
  | 'already_in_stage'
  | 'stage_unavailable'
  | 'failed';

export interface CrmTaskOpportunityMove {
  moved: boolean;
  reason: CrmTaskMoveSkipReason | null;
  stage: { id: number; name: string; kind: CrmStage['kind'] } | null;
}

/** Open opportunity of a customer, offered by the task form. */
export interface CrmOpenOpportunity {
  id: number;
  title: string;
  pipeline: { id: number; name: string };
  stage: CrmStage | null;
  /** Active stages of its pipeline, in board order. */
  stages: CrmStage[];
}

export interface CrmTasksQuery {
  assigned?: string;
  status?: CrmTaskStatus;
  due?: 'overdue' | 'today' | 'week';
  customer_id?: number;
  q?: string;
  page?: number;
  limit?: number;
}

export interface CrmTasksPage {
  data: CrmTask[];
  total: number;
  page: number;
  totalPages: number;
}

export interface CrmTasksToday {
  overdue: CrmTask[];
  today: CrmTask[];
  counts: { overdue: number; today: number; upcoming_week: number };
}

export interface CrmTaskStats {
  overdue: number;
  today: number;
  open: number;
  done_last_7_days: number;
}

export interface SaveCrmTask {
  title?: string;
  description?: string | null;
  due_at?: string | null;
  assigned_user_id?: number | null;
  customer_id?: number;
  opportunity_id?: number;
  status?: CrmTaskStatus;
  /** Replaces the whole set on update; the assignee is dropped by the API. */
  support_user_ids?: number[];
  move_to_stage_id?: number | null;
}

/** Opportunity and stage chosen when completing a task that moves nothing. */
export interface CompleteCrmTaskMove {
  opportunity_id: number;
  move_to_stage_id: number;
}

/** Follow-up created in the same step; customer and opportunity come from the task. */
export interface CompleteCrmNextTask {
  title: string;
  due_at?: string;
  assigned_user_id?: number | null;
}

/** Body of completing a task: every part is optional. */
export interface CompleteCrmTaskBody extends Partial<CompleteCrmTaskMove> {
  outcome_note?: string;
  next_task?: CompleteCrmNextTask;
}

export type CrmOpportunityStatus = 'open' | 'won' | 'lost';

/** QUI-1220: natural or legal person. */
export type CrmPersonType = 'natural' | 'juridica';

/** QUI-1220: where an opportunity came from. */
export type CrmOpportunitySource =
  | 'whatsapp'
  | 'meta_ad'
  | 'ecommerce'
  | 'landing'
  | 'referral'
  | 'manual'
  | 'pos'
  | 'import';

export const CRM_OPPORTUNITY_SOURCE_LABELS: Record<CrmOpportunitySource, string> = {
  whatsapp: 'WhatsApp',
  meta_ad: 'Anuncio de Meta',
  ecommerce: 'Tienda en línea',
  landing: 'Página de captación',
  referral: 'Referido',
  manual: 'Manual',
  pos: 'Punto de venta',
  import: 'Importado',
};

export const CRM_PERSON_TYPE_LABELS: Record<CrmPersonType, string> = {
  natural: 'Persona natural',
  juridica: 'Persona jurídica',
};

/** Lost reasons offered when a pipeline has none configured. */
export const CRM_DEFAULT_LOST_REASONS = [
  'Precio',
  'Eligió a la competencia',
  'Sin presupuesto',
  'No respondió',
];

export interface CrmOpportunityProduct {
  id: number;
  name: string;
  sku: string | null;
}

export interface CrmCardTask {
  id: number;
  title: string;
  due_at: string | null;
}

export interface CrmOpportunityAttachment {
  id: number;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  created_at: string;
  url: string | null;
  uploaded_by: CrmPerson | null;
}

export interface CrmOpportunity {
  id: number;
  title: string;
  amount: string | null;
  currency: string | null;
  status: CrmOpportunityStatus;
  probability: number | null;
  pipeline_id: number;
  stage_id: number;
  stage: CrmStage | null;
  customer: CrmCustomer | null;
  owner: CrmPerson | null;
  quotation: { id: number; quotation_number: string; status: string } | null;
  order_id: number | null;
  expected_close_date: string | null;
  won_at: string | null;
  lost_at: string | null;
  lost_reason: string | null;
  sort_order: number;
  created_at: string;
  updated_at: string;
  // ── QUI-1220 ──
  /** Own probability; null = follows the stage (`probability` is the effective one). */
  own_probability?: number | null;
  /** amount × effective probability / 100. */
  weighted_amount?: number;
  person_type?: CrmPersonType | null;
  source?: CrmOpportunitySource | null;
  stage_entered_at?: string;
  days_in_stage?: number;
  is_stale?: boolean;
  assignees?: CrmPerson[];
  products?: CrmOpportunityProduct[];
  attachments_count?: number;
  pending_tasks?: number;
  next_task?: CrmCardTask | null;
  last_activity_at?: string;
}

export interface CrmBoardStage extends CrmStage {
  count: number;
  total_amount: string;
  /** QUI-1220: Σ amount × probability of the column. */
  weighted_amount?: string;
  stale_count?: number;
  opportunities: CrmOpportunity[];
}

export interface CrmBoardPipelineRef {
  id: number;
  name: string;
  is_default: boolean;
}

export interface CrmBoard {
  pipeline: CrmBoardPipelineRef & { is_archived?: boolean; lost_reasons?: string[] };
  pipelines: CrmBoardPipelineRef[];
  /** QUI-1220: the viewer's pinned pipeline (null = none). */
  pinned_pipeline_id?: number | null;
  /** QUI-1220: open cards of the whole pipeline. */
  totals?: { open_count: number; open_amount: string; weighted_amount: string };
  stages: CrmBoardStage[];
  truncated: boolean;
}

export interface CrmPipeline {
  id: number;
  name: string;
  is_default: boolean;
  stages: CrmStage[];
  sort_order?: number;
  is_archived?: boolean;
  lost_reasons?: string[] | unknown;
}

/** QUI-1220: a pipeline as the manager sees it. */
export interface CrmManagedPipeline extends CrmPipeline {
  sort_order: number;
  is_archived: boolean;
  lost_reasons: string[];
  open_count: number;
}

export interface UpdateCrmPipeline {
  name?: string;
  lost_reasons?: string[];
  is_archived?: boolean;
  is_default?: true;
}

export type CrmStageKind = CrmStage['kind'];

export interface CrmStageTemplateStage {
  name: string;
  kind: CrmStageKind;
  color: string | null;
  probability: number | null;
}

export interface CrmStageTemplate {
  id: number;
  name: string;
  stages: CrmStageTemplateStage[];
  created_at: string;
  updated_at: string;
}

export interface SaveCrmStageTemplate {
  name?: string;
  stages?: CrmStageTemplateStage[];
}

export interface CrmBoardQuery {
  pipeline_id?: number;
  owner?: string;
  status?: CrmOpportunityStatus;
  customer_id?: number;
  q?: string;
  /** QUI-1220 filters. */
  tag_id?: number;
  source?: CrmOpportunitySource;
  close_from?: string;
  close_to?: string;
  stale?: 'true';
}

export interface SaveCrmOpportunity {
  customer_id?: number;
  title?: string;
  amount?: number | null;
  stage_id?: number;
  pipeline_id?: number;
  owner_user_id?: number | null;
  quotation_id?: number | null;
  expected_close_date?: string | null;
  lost_reason?: string;
  person_type?: CrmPersonType | null;
  probability?: number | null;
  source?: CrmOpportunitySource | null;
  assignee_ids?: number[];
  product_ids?: number[];
}

export function personName(person: CrmPerson | null | undefined): string {
  if (!person) return '';
  return [person.first_name, person.last_name].filter(Boolean).join(' ').trim();
}
