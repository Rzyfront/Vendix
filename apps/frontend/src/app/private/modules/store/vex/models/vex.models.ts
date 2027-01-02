import type { ChargeTicketRef } from '../../../../../core/utils/charge-ticket.util';

export type VexMessageRole = 'user' | 'agent';

export type VexUiBlockKind =
  | 'table'
  | 'chart'
  | 'kpi'
  | 'image'
  | 'file'
  | 'markdown'
  | 'timeline'
  | 'list'
  // F4 T29: learning blocks (help center post, video, learning path).
  | 'help_article'
  | 'video'
  | 'learning_path'
  // F5 T34: batch write card
  | 'write_batch'
  // QUI-1462: ¿entró este pago?
  | 'payment_check'
  // u5-13: link to the Importer with its live state
  | 'import_handoff';

export interface VexPaymentCheckSale {
  payment_ref: string;
  order_label: string;
  amount: number;
  registered_at: string;
}

export interface VexPaymentCheckMatch {
  notice_id: number;
  occurred_at: string;
  payer_name: string | null;
  bank: string;
  /** Ya respalda otra venta. */
  used: boolean;
}

/** Lo que la tarjeta usa de `GET store/payment-checks/:id`. `message` ya viene en palabras. */
export type VexPaymentCheck = { message: string } & (
  | {
      outcome: 'answered';
      check_id: number;
      status: 'confirmed' | 'pending' | 'already_used' | 'mismatch';
      sale_options: VexPaymentCheckSale[];
      can_apply: boolean;
      follow_up_until: string | null;
      applied_to: { payment_ref: string; order_label: string } | null;
      /** Cobrada, pero hay que revisar la mesa o la orden. */
      warning?: boolean;
    }
  | {
      outcome: 'needs_input';
      reason: 'assistant_off' | 'reading_off' | 'unreadable' | 'missing_amount' | 'not_receipt' | 'several_matches' | 'reading';
      /** Solo en `several_matches`: los pagos iguales entre los que hay que elegir. */
      matches: VexPaymentCheckMatch[];
      asked_amount: number | null;
    }
);

/**
 * A UI block Vex rendered inside a turn.
 *
 * `spec` describes HOW to render (columns, chart type, formats) and `data`
 * carries the payload. Both are server-owned: the backend stores the block
 * (`ai_ui_blocks`) so later turns can read/transform it by `block_id`.
 */
export interface VexUiBlock {
  block_id: string;
  kind: VexUiBlockKind;
  spec: VexBlockSpec;
  data: Record<string, unknown>;
  version: number;
}

/** Python analysis behind a block's figures (server-owned, optional on any spec). */
export interface VexAnalysisInfo {
  run_id: string;
  source_hash: string;
  /** `js` = Code Mode run (F10): the source is NOT in the block, it is fetched by `run_id`. */
  language: 'python' | 'js';
  purpose: string;
  source: string;
}

/** «Ver cómo lo calculé»: one Code Mode run, read-only (never args or results). */
export interface VexScriptRun {
  id: string;
  outcome: string;
  manifest: string[];
  calls: Array<{
    seq: number;
    tool: string;
    status: string;
    rows: number | null;
    duration_ms: number | null;
  }>;
  rounds: number | null;
  duration_ms: number | null;
  cut_reason: string | null;
  created_at: string;
  is_owner: boolean;
  expired: boolean;
  /** Null unless the requester ran it and it is inside the 7-day window. */
  source: string | null;
  source_hidden_reason: string | null;
}

export type VexBlockSpec =
  | VexTableSpec
  | VexChartSpec
  | VexKpiSpec
  | VexImageSpec
  | VexFileSpec
  | VexMarkdownSpec
  | VexTimelineSpec
  | VexListSpec
  | VexLearningSpec
  | VexWriteBatchSpec
  | VexImportHandoffSpec;

export interface VexTableColumn {
  key: string;
  label: string;
  type?: 'text' | 'number' | 'currency' | 'date' | 'datetime';
  align?: 'left' | 'right' | 'center';
  sortable?: boolean;
}

export interface VexTableSpec {
  kind: 'table';
  title?: string;
  columns: VexTableColumn[];
  /** Row selection enabled (default true). Selection emits a block interaction. */
  selectable?: boolean;
  page_size?: number;
  analysis?: VexAnalysisInfo;
}

export interface VexChartSeries {
  key: string;
  label?: string;
  /** Per-series geometry for `combo` charts (default: first bar, rest line). */
  type?: 'bar' | 'line';
}

export interface VexChartSpec {
  kind: 'chart';
  title?: string;
  chart_type:
    | 'bar'
    | 'line'
    | 'pie'
    | 'doughnut'
    | 'area'
    | 'radar'
    | 'scatter'
    | 'gauge'
    | 'rose'
    | 'stacked_bar'
    | 'combo'
    | 'funnel'
    | 'heatmap';
  /** Key of each row holding the category label (bar/line/area). */
  x_axis_key?: string;
  /** Keys of each row holding the series values. */
  series?: VexChartSeries[];
  stacked?: boolean;
  analysis?: VexAnalysisInfo;
}

export interface VexKpiSpec {
  kind: 'kpi';
  label: string;
  format?: 'currency' | 'number' | 'percent';
  icon?: string;
  /** Key of `data` holding the main value (default 'value'). */
  value_key?: string;
  delta_key?: string;
  delta_label?: string;
  /** When true the delta renders with inverted sentiment colors. */
  invert_delta?: boolean;
  analysis?: VexAnalysisInfo;
}

export interface VexImageSpec {
  kind: 'image';
  alt?: string;
  caption?: string;
}

export interface VexFileSpec {
  kind: 'file';
  filename?: string;
  mime_type?: string;
}

export interface VexMarkdownSpec {
  kind: 'markdown';
  title?: string;
}

export type VexBlockTone = 'success' | 'warning' | 'error' | 'info' | 'neutral';

export interface VexTimelineSpec {
  kind: 'timeline';
  title?: string;
}

export interface VexTimelineEvent {
  id?: string;
  title: string;
  description?: string;
  /** ISO 8601 instant. */
  timestamp?: string;
  status?: VexBlockTone;
  actor?: string;
}

export interface VexTimelineData {
  events: VexTimelineEvent[];
}

export interface VexListSpec {
  kind: 'list';
  title?: string;
  layout?: 'cards' | 'rows';
}

export interface VexListItem {
  id?: string;
  title: string;
  subtitle?: string;
  description?: string;
  badge?: { label: string; tone?: VexBlockTone };
  fields?: Array<{ label: string; value: string | number }>;
}

export interface VexListData {
  items: VexListItem[];
}

/** F4 T29: payload lives in `data` (article / video / series), see CONTRACT. */
export interface VexLearningSpec {
  kind: 'help_article' | 'video' | 'learning_path';
  title?: string;
}

/** Table/chart payload shape: rows plus the total the server counted. */
export interface VexBlockTabularData {
  rows: Array<Record<string, unknown>>;
  total?: number;
}

/** What the user did on a block, sent to the next turn as context. */
export interface VexBlockInteraction {
  type: 'row_select' | 'chart_click' | 'filter';
  selection?: Array<Record<string, unknown>>;
  point?: Record<string, unknown>;
  filter?: Record<string, unknown>;
}

export type VexPlanStepStatus =
  | 'unknown'
  | 'pending'
  | 'approved'
  | 'running'
  | 'done'
  | 'failed'
  | 'skipped'
  /** Server-side: the plan was cancelled before this step ran. */
  | 'cancelled';

export interface VexPlanStepChange {
  field: string;
  label: string;
  from: unknown;
  to: unknown;
}

/**
 * FV0 · TV0.2 — who answers for a fiscal or accounting write: `standard`
 * (accounting) or `strict` (fiscal, reinforced notice). Absent on everything
 * else, so queries and exports never show the notice.
 */
export type VexFiscalResponsibility = 'standard' | 'strict';

/** Strongest responsibility among several previews (`strict` wins). */
export function strongestFiscalResponsibility(
  levels: ReadonlyArray<VexFiscalResponsibility | undefined>,
): VexFiscalResponsibility | null {
  if (levels.includes('strict')) return 'strict';
  if (levels.includes('standard')) return 'standard';
  return null;
}

/** One write inside a proposed plan, with its previewed diff. */
export interface VexPlanStep {
  step_id: string;
  tool: string;
  /** Human sentence describing the step ("Crear cotización Q-1024"). */
  summary: string;
  arguments?: Record<string, unknown>;
  preview?: {
    status: 'ok' | 'warning' | 'error';
    target: string;
    changes: VexPlanStepChange[];
    message?: string;
    /** FV0: stamped by the server registry on fiscal/accounting writes. */
    fiscalResponsibility?: VexFiscalResponsibility;
  };
  /** Irreversible steps always ask their own confirmation. */
  irreversible: boolean;
  /** Single-use token for the step's own confirmation, when the backend issued one. */
  confirmation_token?: string;
  status: VexPlanStepStatus;
  /** Server message when the step failed (`metadata.plan.steps[].error`). */
  error?: string;
}

export type VexPlanStatus =
  | 'unknown_effect'
  | 'proposed'
  | 'approved'
  | 'rejected'
  | 'executing'
  | 'done'
  /** Some steps applied, others failed or were left unapplied. */
  | 'partially_applied'
  | 'failed';

export interface VexPlanProposal {
  plan_id: string;
  title: string;
  steps: VexPlanStep[];
  status: VexPlanStatus;
}

export interface VexToolStep {
  id: string;
  name: string;
  summary?: string;
  status: 'running' | 'done' | 'failed' | 'waiting' | 'unknown';
}

export type VexFollowupKind = 'reminder' | 'log_entry';
export type VexFollowupStatus = 'suggested' | 'saved' | 'dismissed';

/**
 * A follow-up Vex suggested on its own (never written until the person saves
 * it). Persisted server-side in the message metadata, so it survives a reload.
 */
export interface VexFollowup {
  id: string;
  kind: VexFollowupKind;
  title: string;
  note?: string | null;
  /** ISO instant (UTC); `null` for a dateless log entry. */
  remind_at?: string | null;
  link_label?: string | null;
  source_phrase?: string | null;
  status: VexFollowupStatus;
  reminder_id?: number | null;
}

/** What the person changed on the card before saving. */
export interface VexFollowupEdits {
  title?: string;
  note?: string | null;
  /** Store-local wall clock `YYYY-MM-DDTHH:mm`, or `null` for no date. */
  remind_at?: string | null;
}

export interface VexMessage {
  id: string;
  role: VexMessageRole;
  content: string;
  created_at: Date;
  /** Blocks rendered inside this message, in arrival order. */
  blocks?: VexUiBlock[];
  /** Plan awaiting approval, when the turn proposed one. */
  plan?: VexPlanProposal | null;
  /** Live trace of the turn that produced this message. */
  tool_steps?: VexToolStep[];
  /** True while the stream is still appending to this message. */
  streaming?: boolean;
  /** Non-empty when the turn ended in an error. */
  error?: string | null;
  /** The conversation is blocked or busy: offer "Empezar de nuevo". */
  restart_suggested?: boolean;
  /** User message that never reached the server: offer «Reintentar». */
  send_failed?: boolean;
  /** Attachment handles sent with a user message, kept to resend them on retry. */
  attachment_ids?: string[];
  /** The answer was cut: offer «Reintentar» (resends the last user message). */
  can_retry?: boolean;
  /** Vex was cut while going on after a card: offer «Continuar». */
  can_continue?: boolean;
  /**
   * The turn closed without doing what it announced (backend turn-close
   * contract, `pending_continuation`): offer «Continuar».
   */
  pending_continuation?: boolean;
  /** Follow-ups Vex suggested in this turn (at most one per turn). */
  followups?: VexFollowup[];
}

/** `context_budget` of the `done` frame: how full the model window is for the next turn. */
export interface VexContextBudget {
  estimated_input_tokens: number;
  omitted_messages: number;
  context_window_tokens: number;
  provenance: 'configured' | 'fallback';
  method: 'conservative_estimate';
  /** Output the engine reserved for the answer. */
  max_output_tokens?: number;
  /** Percent at which the ring warns and the server compacts (≤ 75, under the engine ceiling). */
  compaction_percent?: number;
}

/** Rolling summary of the older part of a conversation (compaction). */
export interface VexCompaction {
  summary: string;
  /** Local message id (`m-<row id>`) after which the divider renders; null = top of the thread. */
  through_message_id: string | null;
}

export interface VexConversation {
  id: string;
  title: string;
  messages: VexMessage[];
  created_at: Date;
  updated_at: Date;
  status?: string;
  /** «No sugerir en este chat»: Vex stops suggesting follow-ups here. */
  followups_muted?: boolean;
  /** Not created on the server yet (its first message could not be sent). Hidden from the list. */
  local?: boolean;
}

export interface VexModelOption {
  id: string;
  label: string;
}

export const VEX_MODEL_OPTIONS: VexModelOption[] = [
  { id: 'vex-flash', label: 'Flash' },
  { id: 'vex-pro', label: 'Pro' },
];

// ── F5: write batch (one approval for up to 25 reversible writes) ──

/** `write_batch` blocks carry everything in `data`; the spec is empty. */
export type VexWriteBatchSpec = Record<string, never>;

/** `import_handoff` blocks carry everything in `data`; the spec is empty. */
export interface VexImportHandoffSpec {
  kind: 'import_handoff';
}

/** `data` of a persisted `import_handoff` block: a pointer, the state is read live. */
export interface VexImportHandoffData {
  /** `null` = there is no import yet: the link opens a new one of `context`. */
  public_id: string | null;
  context: string | null;
  reason: string | null;
  message: string | null;
  /** Built by the server (`buildImportHandoffUrl`), never by the model. */
  url: string | null;
  /** It was started with a file of the chat. */
  from_attachment: boolean;
}

/** `data` of a persisted `write_batch` block (the card re-fetches by id). */
export interface VexWriteBatchBlockData {
  batch_id: string;
  goal: string;
  part_index: number;
  part_total: number;
  step_count: number;
}

export type VexWriteBatchStatus =
  | 'proposed'
  | 'executing'
  | 'applied'
  | 'partially_applied'
  | 'failed'
  | 'unknown_effect'
  | 'rejected'
  | 'expired';

export type VexWriteBatchStepStatus =
  | 'pending'
  | 'running'
  | 'applied'
  | 'failed'
  | 'unknown'
  | 'skipped'
  | 'unselected'
  | 'cancelled'
  | 'compensating'
  | 'compensated'
  | 'compensation_failed';

export interface VexWriteBatchStep {
  step_id: string;
  order: number;
  tool: string;
  label: string;
  preview: {
    status: 'ok' | 'warning';
    target: string;
    changes: Array<{ field: string; label: string; from: unknown; to: unknown }>;
    message?: string;
    domain?: string;
    /** FV0: stamped by the server registry on fiscal/accounting writes. */
    fiscalResponsibility?: VexFiscalResponsibility;
  };
  compensable: boolean;
  can_undo: boolean;
  status: VexWriteBatchStepStatus;
  result_summary?: string;
  error?: string;
  /** Cobros de este paso: solo se usan si se perdió la respuesta de la aprobación. */
  tickets_cobro?: ChargeTicketRef[];
}

export interface VexWriteBatchSummary {
  applied: number;
  failed: number;
  unknown: number;
  skipped: number;
  unselected: number;
  compensable: number;
  applied_through_order: number;
  message: string;
}

/** Mirror of the backend `WriteBatchView` (fields the card uses). */
export interface VexWriteBatch {
  id: string;
  conversation_id?: number | null;
  goal: string;
  status: VexWriteBatchStatus;
  part_index: number;
  part_total: number;
  step_count: number;
  steps: VexWriteBatchStep[];
  summary: VexWriteBatchSummary | null;
  undo_until: string | null;
  expires_at: string;
}

export interface VexWriteBatchResult {
  batch: VexWriteBatch;
  replayed: boolean;
  /** Cobros hechos por esta aprobación: el panel saca sus tickets. */
  tickets_cobro?: ChargeTicketRef[];
}

/** T39: a prebuilt task offered in the welcome gallery «Tareas». */
export interface VexLaunchablePlaybook {
  id: string;
  title: string;
  description: string;
  prompt: string;
}
