import type { ChargeTicketRef } from '../../../../../core/utils/charge-ticket.util';
import { InstanceComment } from './workflow-ops.interfaces';
import { WorkflowFieldDef } from '../../../../../shared/workflows/contract/workflow-contract';

/** Paginated envelope of `ResponseService.paginated()`. */
export interface PaginatedApiResponse<T> {
  success: boolean;
  message?: string;
  data: T[];
  meta: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    hasNextPage: boolean;
    hasPreviousPage: boolean;
  };
}

export interface ApiResponse<T> {
  success: boolean;
  message?: string;
  data: T;
}

export type WorkflowDefinitionStatus = 'draft' | 'active' | 'archived';

export interface WorkflowDefinitionRow {
  id: number;
  key: string;
  name: string;
  description: string | null;
  status: WorkflowDefinitionStatus;
  published_version: { version: number; published_at: string } | null;
  has_unpublished_changes: boolean;
  /** P2.11: a disabled flow starts no new requests; live ones keep going. */
  is_enabled: boolean;
  /**
   * QUI-1094: the published version has AI nodes and the plan lacks «Nodos de
   * IA en flujos». The flow reads as inactive and cannot be switched on.
   */
  ai_plan_locked?: boolean;
  /**
   * QUI-1215 (H14, review r1): the flow has the «Mensaje de WhatsApp
   * recibido» trigger. Absent = unknown (older API): the flow is listed.
   */
  listens_whatsapp?: boolean;
  /**
   * QUI-1258: the published version has the «Inicio manual» trigger. `false`
   * = only its other triggers start it. Absent = unknown: it can be started.
   */
  manual_start?: boolean;
  /** The caller may design (edit) this flow. Absent = unknown: the flow is listed. */
  can_design?: boolean;
  updated_at: string;
}

export interface WorkflowIssueView {
  code: string;
  path: string;
  message: string;
  stage_key?: string;
}

export interface ValidateDefinitionResult {
  valid: boolean;
  errors: WorkflowIssueView[];
  warnings: WorkflowIssueView[];
}

export interface PublishResult {
  unchanged: boolean;
  version: number;
  warnings: WorkflowIssueView[];
}

export interface ExportDefinitionResult {
  source: unknown;
  definition: unknown;
}

export interface CreateDefinitionBody {
  name: string;
  key?: string;
  description?: string;
  definition?: unknown;
}

export type WorkflowInstanceStatus =
  | 'active'
  | 'completed'
  | 'rejected'
  | 'cancelled'
  | 'failed';

export interface WorkflowInstanceRow {
  id: number;
  reference: string;
  title: string;
  status: WorkflowInstanceStatus;
  definition_name: string;
  version: number;
  current_stage_name: string | null;
  stage_due_at: string | null;
  overdue: boolean;
  created_at: string;
}

export interface WorkflowInstanceQuery {
  page?: number;
  limit?: number;
  definition_id?: number;
  status?: string;
  overdue?: boolean;
  search?: string;
}

export interface StartInstanceBody {
  definition_id: number;
  title?: string;
  data?: Record<string, unknown>;
}

export interface StartInstanceResult {
  id: number;
  reference?: string;
  replayed?: boolean;
}

export interface StageRequirementView {
  key: string;
  kind: string;
  label: string;
  accept?: string[];
  max_size_mb?: number;
  blocks_exit?: boolean;
}

export interface TaskAssigneeView {
  type: string;
  id: number | null;
  name: string | null;
}

export interface TaskView {
  id: number;
  status: string;
  assignee: TaskAssigneeView | null;
  claimed_at: string | null;
  due_at: string | null;
  can_act: boolean;
  /** P2.1: set on the task of one branch of a parallel stage. */
  branch_key?: string | null;
  branch_name?: string | null;
  /** Fields this task asks for (the branch form, or the stage form). */
  form_fields?: WorkflowFieldDef[];
}

export interface TimelineEventView {
  seq: number;
  type: string;
  from_stage_key: string | null;
  to_stage_key: string | null;
  actor_name: string | null;
  payload: Record<string, unknown> | null;
  occurred_at: string;
}

export interface DossierItemView {
  id: number;
  kind: string;
  requirement_key: string | null;
  field_key: string | null;
  stage_key: string | null;
  status: string;
  supersedes_id: number | null;
  created_at: string;
  file: {
    id: number;
    original_name: string;
    mime_type: string;
    size_bytes: number | string;
    sha256: string;
    /** P4.4: purged by a retention policy (no download). */
    purged_at?: string | null;
    purge_policy_name?: string | null;
  } | null;
}

export interface InstanceStageView {
  key: string;
  name: string;
  type: string;
  description: string | null;
  form_fields: WorkflowFieldDef[];
  requirements: StageRequirementView[];
}

export interface InstanceLinkView {
  id: number;
  reference: string;
  title: string;
}

export interface InstanceChildView extends InstanceLinkView {
  status: WorkflowInstanceStatus;
  current_stage_key: string | null;
  current_stage_name: string | null;
  definition_name: string | null;
}

export interface InstanceWaitView {
  until: string;
  kind: string;
}

export type ParallelBranchStatus = 'open' | 'done' | 'cancelled';

export interface InstanceParallelView {
  join: 'all' | 'any' | 'n_of_m';
  required: number | null;
  total: number;
  done: number;
  branches: {
    key: string;
    name: string;
    status: ParallelBranchStatus;
    completed_by_name: string | null;
    completed_at: string | null;
  }[];
}

export interface FailedActionView {
  id: number;
  action: string;
  label: string;
  stage_key: string | null;
  error: string | null;
  attempts: number;
  failed_at: string;
}

/** QUI-1225: a tool call of the AI step waiting for a person (mode «pide permiso»). */
export interface AiToolPendingCall {
  call_key: string;
  instance_id: number;
  stage_key: string | null;
  capability: string;
  label: string;
  permission: string;
  args: Record<string, unknown>;
  requested_at: string;
  /** The current user holds the capability permission (or is the owner). */
  can_decide: boolean;
}

export type AiToolCallStatus = 'done' | 'failed' | 'pending_approval' | 'rejected';

/** Result of approving or rejecting a pending AI tool call. */
export interface AiToolCallDecision {
  status: AiToolCallStatus;
  error?: string;
  record_id?: number | null;
  /** Venta que quedó cobrada al aprobar. */
  ticket_cobro?: ChargeTicketRef;
  [key: string]: unknown;
}

export interface WorkflowInstanceDetail {
  id: number;
  /** P5.5: branch (store location) of the request. */
  location?: { id: number; name: string } | null;
  reference: string;
  title: string;
  status: WorkflowInstanceStatus;
  row_version: number;
  current_stage_key: string | null;
  stage_entered_at: string | null;
  stage_due_at: string | null;
  data: Record<string, unknown>;
  subject_type?: string | null;
  subject_id?: number | null;
  /** Declared fields (label and type) to show the request data. */
  data_fields?: {
    key: string;
    label: string;
    type: string;
    /** Options of a list field, to show the label of the stored value. */
    options?: { value: string; label: string }[];
  }[];
  started_by: { name: string } | null;
  created_at: string;
  completed_at: string | null;
  definition: { id: number; name: string; version: number; is_enabled?: boolean };
  /** P2.2 */
  parent?: InstanceLinkView | null;
  children?: InstanceChildView[];
  /** P2.3 */
  wait?: InstanceWaitView | null;
  /** P2.1 */
  parallel?: InstanceParallelView | null;
  /** P2.7 */
  failed_actions?: FailedActionView[];
  stage: InstanceStageView | null;
  tasks: TaskView[];
  timeline: TimelineEventView[];
  pending_requirements: { key: string; label: string }[];
  allowed_outcomes: string[];
  dossier: { id: number; reference: string; items: DossierItemView[] } | null;
  comments?: InstanceComment[];
}

export interface CompleteTaskBody {
  outcome: string;
  values?: Record<string, unknown>;
  comment?: string;
  expected_row_version: number;
}

export interface UploadedFileResult {
  file_id: number;
  [key: string]: unknown;
}

export interface FileDownloadResult {
  url: string;
  expires_in: number;
  original_name: string;
  mime_type: string;
  sha256: string;
}

/** Error as the facade shows it: parsed code + user-facing message. */
export interface WorkflowApiError {
  code: string | null;
  message: string;
  status: number | null;
  details: unknown;
}

// ─── Editor (design) ───────────────────────────────────────────────────

export interface DefinitionDraft {
  id: number;
  key: string;
  definition: unknown;
  draft_updated_at: string | null;
}

export interface SaveDraftResult {
  id: number;
  draft_updated_at: string;
}

export interface WorkflowVersionRow {
  /** Id of the version row; the migration endpoints take it. */
  id: number;
  version: number;
  published_at: string;
  published_by_user_id: number | null;
  changelog: string | null;
  definition_hash: string;
}

export interface WorkflowVersionDetail extends WorkflowVersionRow {
  definition: unknown;
}

export interface WorkGroupRow {
  id: number;
  key: string;
  name: string;
  is_active: boolean;
}

export interface SimulateBody {
  definition?: unknown;
  /** Trigger to start from (only without `state`). */
  trigger_id?: string;
  state?: { stage_key: string; data: Record<string, unknown> };
  outcome?: string;
  values?: Record<string, unknown>;
  comment?: string;
  satisfied_requirements?: string[];
}

export interface SimulatedAction {
  action: 'vendix.purchase_order.create_draft' | 'vendix.crm_task.create';
  map_resolved: Record<string, string | { kind: string }>;
}

export interface SimulationResult {
  valid: boolean;
  issues: WorkflowIssueView[];
  form_errors: { field: string; message: string }[];
  comment_required: boolean;
  pending_requirements: { key: string; label: string }[];
  no_transition: boolean;
  from_stage: { key: string; name: string } | null;
  to_stage: { key: string; name: string; type: string } | null;
  transition: { on: string; label?: string; when_text?: string } | null;
  path: string[];
  data: Record<string, unknown>;
  tasks: {
    stage_key: string;
    kind: string;
    assignee: { kind: string; label: string } | null;
  }[];
  notifications: { to: string; message: string }[];
  /** `vendix.*` actions the run would queue; never executed by the simulator. */
  actions?: SimulatedAction[];
  ended: { outcome: string } | null;
  loop_guard: boolean;
  watermark: string;
  /** Plain-language remarks of the run (e.g. the simulator does not call the AI). */
  notes?: string[];
}

// ─── Migration of live requests between versions (P2.8) ────────────────

export interface MigrationBody {
  from_version_id: number;
  /** Old stage key → stage key of the published version. */
  stage_map: Record<string, string>;
}

export interface MigrationPreviewStage {
  from_stage_key: string;
  from_stage_name: string;
  count: number;
  to_stage_key: string | null;
  to_stage_name: string | null;
  ok: boolean;
  reason: string | null;
  /** Requests still waiting for live child requests: the migration skips them. */
  waiting_children: number;
}

export interface MigrationPreview {
  from_version: { id: number; version: number };
  to_version: { id: number; version: number };
  total: number;
  ready: boolean;
  stages: MigrationPreviewStage[];
  target_stages: { key: string; name: string; type: string }[];
}

export interface MigrationResult {
  migrated: number;
  failed: { instance_id: number; reference: string; error: string }[];
}

// ─── "Probar paso de IA" (P6.1) ────────────────────────────────────────

export type AiStepSampleValue = string | number | boolean | null;

export interface AiStepTestBody {
  stage_key: string;
  /** Only the declared inputs of the step, scalar values. */
  data: Record<string, AiStepSampleValue>;
}

export type AiStepTestResult =
  | {
      status: 'success';
      values: Record<string, unknown>;
      confidence: number | null;
      reason: string | null;
      model: string | null;
      tokens: number;
    }
  | {
      status: 'skipped_quota' | 'invalid_output' | 'failed';
      message: string;
      tokens?: number;
    };

/** Roles (by name) and people allowed to do something in a flow (P7.3). */
export interface WorkflowAccessGroup {
  roles: string[];
  user_ids: number[];
}

/** `workflow_definitions.access`; `null` / missing keys mean open. */
export interface WorkflowAccessDoc {
  design?: WorkflowAccessGroup;
  view?: WorkflowAccessGroup;
  stages?: Record<string, { act: WorkflowAccessGroup }>;
}

/** What the "Permisos" panel needs: the document plus what to pick from. */
export interface WorkflowAccessView {
  access: WorkflowAccessDoc | null;
  /** `start_roles` of the published version (edited in the flow's start settings). */
  start_roles: string[];
  stages: Array<{ key: string; name: string }>;
  options: {
    roles: string[];
    users: Array<{ id: number; name: string }>;
  };
}
