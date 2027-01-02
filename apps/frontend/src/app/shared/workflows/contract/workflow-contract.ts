/**
 * vendix.workflow/v1 — types, limits, JSON Schema and a reference example.
 *
 * Copied byte for byte into libs/shared-types/workflows/ (canonical),
 * apps/backend/src/common/workflows/contract/ and
 * apps/frontend/src/app/shared/workflows/contract/. Parity is enforced by
 * workflow-contract.parity.spec.ts (backend). Pure TypeScript, no imports.
 */

export const WORKFLOW_SCHEMA_V1 = "vendix.workflow/v1";

export const WORKFLOW_LIMITS = {
  maxStages: 60,
  maxFields: 150,
  maxTransitionsPerStage: 20,
  maxJsonBytes: 262144,
  maxConditionDepth: 3,
  maxConditionRules: 30,
  maxActionsPerHook: 10,
  maxRequirementsPerStage: 20,
  maxSelectOptions: 100,
  /** P2: parallel branches per stage, children per subflow stage, guards. */
  maxBranches: 10,
  maxSubflows: 10,
  maxGuards: 10,
  /** P2.4: hard cap of `loop.max_iterations`. */
  maxLoopIterations: 100,
  /** P2.9: characters of a `compute` expression. */
  maxExpressionLength: 500,
  /** P2.2: nesting of subflows (a child of a child…). */
  maxSubflowDepth: 5,
  /** P2.7: retries an action may ask for before its error policy applies. */
  maxActionRetries: 5,
  /** P2.10: schedule triggers per flow. */
  maxSchedules: 5,
  /** P3.4: steps of a multi-step form; files above 25 MB use chunked upload. */
  maxFormSteps: 10,
  maxFileSizeMb: 100,
  /** P3.2: HTTP node timeout (seconds) and response fields it may map. */
  maxHttpTimeoutSeconds: 30,
  maxHttpOutputs: 20,
  /** P6.1: fields an AI step reads / writes and its instructions' length. */
  maxAiInputs: 20,
  maxAiOutputs: 20,
  maxAiInstructions: 2000,
  /** QUI-1225: catalog tools of one AI step and tool calls per run (default). */
  maxAiTools: 20,
  maxAiToolCalls: 20,
  defaultAiToolCalls: 5,
  /** P3.6: how many days before a record date a flow may start. */
  maxRecordDateDaysBefore: 365,
  /** QUI-1258: longest anti-duplicates window (one year). */
  maxNoRepeatHours: 8760,
} as const;

/** Keys of fields, stages, requirements and the definition itself. */
export const WORKFLOW_KEY_PATTERN = /^[a-z][a-z0-9_-]{0,79}$/;

export type WorkflowFieldType =
  | "text"
  | "textarea"
  | "number"
  | "money"
  | "date"
  | "boolean"
  | "select"
  | "multiselect"
  | "email"
  | "phone"
  | "file"
  | "user";

export const WORKFLOW_FIELD_TYPES: readonly WorkflowFieldType[] = [
  "text",
  "textarea",
  "number",
  "money",
  "date",
  "boolean",
  "select",
  "multiselect",
  "email",
  "phone",
  "file",
  "user",
];

export type WorkflowConditionOp =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "not_in"
  | "contains"
  | "is_empty"
  | "is_not_empty"
  | "is_true"
  | "is_false";

export const WORKFLOW_CONDITION_OPS: readonly WorkflowConditionOp[] = [
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "not_in",
  "contains",
  "is_empty",
  "is_not_empty",
  "is_true",
  "is_false",
];

/** Operators that take no `value`. */
export const VALUELESS_OPS: readonly WorkflowConditionOp[] = [
  "is_empty",
  "is_not_empty",
  "is_true",
  "is_false",
];

export const OPS_BY_FIELD_TYPE: Record<
  WorkflowFieldType,
  readonly WorkflowConditionOp[]
> = {
  number: ["eq", "neq", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"],
  money: ["eq", "neq", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"],
  date: ["eq", "neq", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"],
  text: ["eq", "neq", "contains", "in", "not_in", "is_empty", "is_not_empty"],
  textarea: [
    "eq",
    "neq",
    "contains",
    "in",
    "not_in",
    "is_empty",
    "is_not_empty",
  ],
  email: ["eq", "neq", "contains", "in", "not_in", "is_empty", "is_not_empty"],
  phone: ["eq", "neq", "contains", "in", "not_in", "is_empty", "is_not_empty"],
  select: ["eq", "neq", "in", "not_in", "is_empty", "is_not_empty"],
  multiselect: ["contains", "is_empty", "is_not_empty"],
  boolean: ["is_true", "is_false"],
  file: ["is_empty", "is_not_empty"],
  user: ["eq", "neq", "is_empty", "is_not_empty"],
};

export interface WorkflowConditionRule {
  field: string;
  op: WorkflowConditionOp;
  value?: string | number | boolean | (string | number)[];
}

export type WorkflowConditionNode =
  | WorkflowConditionRule
  | WorkflowConditionGroup;

export type WorkflowConditionGroup =
  | { all: WorkflowConditionNode[] }
  | { any: WorkflowConditionNode[] };

export interface WorkflowFieldDef {
  key: string;
  type: WorkflowFieldType;
  label: string;
  required?: boolean;
  help?: string;
  /** select / multiselect only (required there). */
  options?: { value: string; label: string }[];
  /** file only: mime types or `type/*`. */
  accept?: string[];
  /** file only: 1..100 (above 25 MB the upload goes in chunks). */
  max_size_mb?: number;
  visible_when?: WorkflowConditionGroup;
  /**
   * P2.9: calculated field. A closed, safe expression (see
   * `evaluateExpression` in workflow-expression.ts): arithmetic, comparisons,
   * text and date functions over other fields. Read-only in forms; the engine
   * recomputes it on every write. Types number, money, text and date only.
   */
  compute?: string;
}

export type WorkflowStageType =
  | "form"
  | "approval"
  | "review"
  | "automatic"
  | "ai"
  | "ai_agent"
  | "parallel"
  | "subflow"
  | "wait"
  | "loop"
  | "end";

export const WORKFLOW_STAGE_TYPES: readonly WorkflowStageType[] = [
  "form",
  "approval",
  "review",
  "automatic",
  "ai",
  "ai_agent",
  "parallel",
  "subflow",
  "wait",
  "loop",
  "end",
];

/**
 * Outcomes each stage type resolves with (the `on` of its transitions).
 * parallel → `joined` when its join rule is met; subflow → `completed` when
 * every child completed (or at once when it does not wait), `rejected` when a
 * child was rejected, cancelled or failed; wait → `elapsed`; loop →
 * `continue` (another lap) or `done` (condition false or limit reached).
 */
export const STAGE_OUTCOMES: Record<WorkflowStageType, readonly string[]> = {
  form: ["submit"],
  approval: ["approve", "reject"],
  review: ["approve", "reject", "return"],
  automatic: ["auto"],
  // P6.1: without `review` only `auto`; with `review` only approve / reject
  // (see `stageOutcomes` in workflow-runtime.ts for the per-stage list).
  ai: ["auto", "approve", "reject"],
  // QUI-1215: «Responder con IA» in a WhatsApp chat (see WORKFLOW_AGENT_OUTCOMES).
  ai_agent: [
    "replied",
    "no_reply",
    "handoff",
    "ended",
    "limit",
    "window_closed",
    "error",
  ],
  parallel: ["joined"],
  subflow: ["completed", "rejected"],
  wait: ["elapsed"],
  loop: ["continue", "done"],
  end: [],
};

/**
 * Stages the engine resolves by itself (no task of their own). An `ai` stage
 * is system-resolved only without `review`; see `isSystemResolvedStage`.
 */
export const SYSTEM_STAGE_TYPES: readonly WorkflowStageType[] = [
  "automatic",
  "subflow",
  "wait",
  "loop",
];

export const HUMAN_STAGE_TYPES: readonly WorkflowStageType[] = [
  "form",
  "approval",
  "review",
];

export type WorkflowEndOutcome = "completed" | "rejected" | "cancelled";

export const WORKFLOW_END_OUTCOMES: readonly WorkflowEndOutcome[] = [
  "completed",
  "rejected",
  "cancelled",
];

export type WorkflowAssigneeDef =
  | { kind: "initiator" }
  | { kind: "role"; role_key: string }
  | {
      kind: "group";
      group_key: string;
      /** Default 'any': any member may claim the task. */
      strategy?: "any" | "round_robin" | "least_load";
    }
  | { kind: "user"; user_id: number }
  /** `field` must be declared with type 'user'. */
  | { kind: "field"; field: string };

/** Approval stages only: N approvals from distinct people; one reject rejects. */
export interface WorkflowQuorumDef {
  required: number;
}

export interface WorkflowDueDef {
  /** 1..8760 */
  hours: number;
  on_overdue?: {
    /** 1..720 */
    remind_every_hours?: number;
    escalate_to?: WorkflowAssigneeDef;
  };
}

/** P2.1: one branch of a parallel stage = one human task, all at once. */
export interface WorkflowBranchDef {
  key: string;
  name: string;
  assignee: WorkflowAssigneeDef;
  /** Fields the branch fills when it submits (declared fields). */
  form?: { fields: string[] };
}

export type WorkflowJoinRule = "all" | "any" | "n_of_m";

export interface WorkflowParallelDef {
  /** 2..maxBranches */
  branches: WorkflowBranchDef[];
  /** all: every branch; any: the first; n_of_m: `required` branches. */
  join: WorkflowJoinRule;
  /** n_of_m only: 1..branches.length. */
  required?: number;
}

/** P2.2: a child request of another published flow of the store. */
export interface WorkflowSubflowChildDef {
  /** Key of the child flow definition. */
  flow_key: string;
  /** Child field ← template with `{{fields.*}}` / `{{instance.*}}` of the parent. */
  map?: Record<string, string>;
}

export interface WorkflowSubflowDef {
  /** 1..maxSubflows children started together. */
  flows: WorkflowSubflowChildDef[];
  /** Default true: the stage waits until every child closes. */
  wait?: boolean;
  /**
   * Waiting only: parent field ← `"<flow_key>.<child field>"`, copied when the
   * children complete.
   */
  output?: Record<string, string>;
}

/** P2.3: when a wait stage resumes. Times are HH:mm in the store's time zone. */
export type WorkflowWaitDef =
  | { kind: "duration"; days?: number; hours?: number; minutes?: number }
  | { kind: "date"; date: string; time?: string }
  /** A date field of the request, plus `offset_days` (may be negative). */
  | { kind: "field"; field: string; offset_days?: number; time?: string }
  /** N business days (Mon–Fri, Colombian holidays excluded). */
  | { kind: "business_days"; days: number; time?: string }
  /** Next occurrence of day `day` (1..28) of a month. */
  | { kind: "day_of_month"; day: number; time?: string };

export const WORKFLOW_WAIT_KINDS = [
  "duration",
  "date",
  "field",
  "business_days",
  "day_of_month",
] as const;

/** P2.4: repeats while `while` holds, never more than `max_iterations` laps. */
export interface WorkflowLoopDef {
  while: WorkflowConditionGroup;
  /** Required hard limit: 1..maxLoopIterations. */
  max_iterations: number;
}

/**
 * P2.5: checked before the stage resolves with a forward outcome. When `when`
 * holds the guard fires: it blocks with `message` or, with `redirect_to`,
 * sends the request to that stage instead.
 */
export interface WorkflowGuardDef {
  when: WorkflowConditionGroup;
  message: string;
  redirect_to?: string;
}

/** P6.1: what an AI step does with the fields of the request. */
export type WorkflowAiTask =
  | "classify"
  | "extract"
  | "summarize"
  | "draft"
  | "decide"
  | "transcribe"
  | "speak";

export const WORKFLOW_AI_TASKS: readonly WorkflowAiTask[] = [
  "classify",
  "extract",
  "summarize",
  "draft",
  "decide",
  "transcribe",
  "speak",
];

/**
 * QUI-1094: audio tasks. `transcribe` reads exactly one `file` field (audio)
 * and writes its text; `speak` reads exactly one text field and writes the
 * generated audio into one `file` field. Their instructions are optional.
 */
export const WORKFLOW_AI_MEDIA_TASKS: readonly WorkflowAiTask[] = ["transcribe", "speak"];

/** Field types each audio task reads (its single input). */
export const WORKFLOW_AI_MEDIA_INPUT_TYPES: Partial<
  Record<WorkflowAiTask, readonly WorkflowFieldType[]>
> = {
  transcribe: ["file"],
  speak: ["text", "textarea"],
};

/** Field types each AI task may write (its `outputs`). */
export const WORKFLOW_AI_OUTPUT_TYPES: Record<
  WorkflowAiTask,
  readonly WorkflowFieldType[]
> = {
  classify: ["select"],
  decide: ["select"],
  extract: [
    "text",
    "textarea",
    "number",
    "money",
    "date",
    "boolean",
    "select",
    "email",
    "phone",
  ],
  summarize: ["text", "textarea"],
  draft: ["text", "textarea"],
  transcribe: ["text", "textarea"],
  speak: ["file"],
};

/** Field types an AI step must not read (it only sees plain values). */
export const WORKFLOW_AI_FORBIDDEN_INPUT_TYPES: readonly WorkflowFieldType[] = [
  "file",
  "user",
];

/**
 * P6.1: `ai` stages only (required there). The engine asks the AI (through the
 * plan-metered gateway) for the `outputs`, validates the answer against the
 * declared fields and writes them. With `review` a person checks and may edit
 * the outputs before the request moves on.
 */
export interface WorkflowAiDef {
  task: WorkflowAiTask;
  /** What the business wants this step to do (1..2000 characters). */
  instructions: string;
  /** 1..maxAiInputs declared fields the AI reads (never file or user). */
  inputs: string[];
  /** classify / decide / summarize / draft: exactly 1; extract: 1..maxAiOutputs. */
  outputs: string[];
  /** Declared `number` field that receives the confidence (0..1). */
  confidence_field?: string;
  /** A person reviews (and may edit) the outputs; needs `assignee`. */
  review?: boolean;
  /** Retries and what happens when the AI cannot answer (default continue). */
  on_error?: WorkflowActionErrorPolicy;
  /**
   * QUI-1225: catalog capabilities the AI may call while it works (text tasks
   * only), each with the mode the flow designer chose. Calls run as the
   * publisher, who must hold the capability permission (checked again on
   * every call); every call is recorded in the request history.
   */
  tools?: WorkflowAiToolDef[];
  /** Most tool calls of one run: 1..maxAiToolCalls (default defaultAiToolCalls). */
  max_tool_calls?: number;
}

/**
 * QUI-1225 (Rafael P5 B): what the AI may do with one tool. `ask` (default
 * when added) leaves the call pending until a person approves it; `auto`
 * runs it directly (never blocked, no cap by role beyond the capability
 * permission); `off` keeps it configured but never offered.
 */
export const WORKFLOW_AI_TOOL_MODES = ["ask", "auto", "off"] as const;
export type WorkflowAiToolMode = (typeof WORKFLOW_AI_TOOL_MODES)[number];
export const WORKFLOW_AI_TOOL_DEFAULT_MODE: WorkflowAiToolMode = "ask";

export interface WorkflowAiToolDef {
  /** Key of a `WORKFLOW_ACTION_CATALOG` entry whose `ai` is enabled. */
  capability: string;
  mode: WorkflowAiToolMode;
  /**
   * QUI-1215: inputs the designer fixes for every call (the AI neither sees
   * nor changes them), e.g. to whom «Pasar el chat a una persona» assigns.
   * Scalars for scalar inputs; an assignee for an `assignee` input.
   */
  fixed?: Record<string, string | number | boolean | WorkflowAssigneeDef>;
}

/**
 * QUI-1215 · How an `ai_agent` stage («Responder con IA») resolves; each is
 * a branch the designer may connect. `replied` is the main path and is
 * required; any other outcome without its own transition follows it.
 * - replied: a reply went to the customer (or the AI asked permission and
 *   told the customer a person confirms it).
 * - no_reply: the AI had nothing to say, or a person paused or took the chat
 *   while it was thinking (the answer is discarded).
 * - handoff: the AI passed the chat to a person (tool «Pasar el chat a una
 *   persona»).
 * - ended: the AI ended its turn (tool «Terminar el turno de la IA»).
 * - limit: the reply cap of the conversation was reached or the store has
 *   no AI tokens left (plan or purchased).
 * - window_closed: the 24-hour window is closed: free text is never sent;
 *   connect a template node here.
 * - error: the AI could not answer.
 */
export const WORKFLOW_AGENT_OUTCOMES = [
  "replied",
  "no_reply",
  "handoff",
  "ended",
  "limit",
  "window_closed",
  "error",
] as const;
export type WorkflowAgentOutcome = (typeof WORKFLOW_AGENT_OUTCOMES)[number];

/** QUI-1215: limits of the «Responder con IA» node. */
export const WORKFLOW_AGENT_LIMITS = {
  max_rules: 4000,
  max_resources: 8000,
  max_history: 50,
  default_history: 20,
  /** Same bound as the inbox counter (`CRM_AGENT_MAX_REPLIES_CAP`). */
  max_replies_cap: 500,
  default_replies_cap: 10,
} as const;

/**
 * QUI-1547: how «Responder con IA» closes the conversation once it has the
 * customer's data, and the tool each way needs. Nothing that writes is
 * mandatory: `handoff` only leaves the data ready for a person.
 */
export const WORKFLOW_AGENT_CLOSE_TOOLS = {
  order: "vendix.order.create",
  booking: "vendix.booking.create",
  quotation: "vendix.quotation.create",
  handoff: "vendix.whatsapp.handoff",
} as const;
export type WorkflowAgentClose = keyof typeof WORKFLOW_AGENT_CLOSE_TOOLS;
export const WORKFLOW_AGENT_CLOSES = Object.keys(
  WORKFLOW_AGENT_CLOSE_TOOLS,
) as readonly WorkflowAgentClose[];

/** What creates an order, booking or quotation, and the close it belongs to. */
const CLOSE_OF_WRITE: Readonly<Record<string, WorkflowAgentClose>> = {
  "vendix.order.create": "order",
  "vendix.quotation.convert_to_order": "order",
  "vendix.booking.create": "booking",
  "vendix.quotation.create": "quotation",
};

/**
 * QUI-1547: the way chosen in «Al terminar» leaves this tool out: it creates
 * something else («pasar a una persona» creates nothing). Without a way
 * chosen, the tools are the ones the person turned on.
 */
export function closeLeavesOut(
  close: WorkflowAgentClose | undefined,
  capability: string,
): boolean {
  const of = CLOSE_OF_WRITE[capability];
  return close !== undefined && of !== undefined && of !== close;
}

/**
 * QUI-1215 · `ai_agent` stages only (required there): «Responder con IA»
 * answers the customer inside the WhatsApp chat that started the request,
 * with the owner's rules, resources and tools. Nothing is fixed: no goal or
 * tone of its own (Rafael R2); the tokens are the store's (plan or
 * purchased, P2 A) and `replies_cap` bounds each conversation (R6, P3 A).
 */
export interface WorkflowAgentDef {
  /** What the AI must do and must not do, written by the owner (1..max_rules). */
  rules: string;
  /** Text the AI may consult: FAQ, policies, hours… (0..max_resources). */
  resources?: string;
  /** Catalog tools with their mode (P5 B): `ask` (default), `auto` or `off`. */
  tools?: WorkflowAiToolDef[];
  /** Most tool calls of one turn: 1..maxAiToolCalls (default defaultAiToolCalls). */
  max_tool_calls?: number;
  /** Last chat messages the AI reads: 1..max_history (default default_history). */
  history_messages?: number;
  /** Replies the AI may send in one conversation: 1..max_replies_cap. */
  replies_cap: number;
  /** QUI-1547: how it closes the conversation. Absent = only what the rules say. */
  on_close?: WorkflowAgentClose;
}

/** P2.7: what happens when a `vendix.*` action fails. */
export interface WorkflowActionErrorPolicy {
  /** Retries with exponential backoff before giving up: 0..maxActionRetries. Default maxActionRetries. */
  retries?: number;
  /**
   * After the last retry: `continue` (record and alert, default), `route` (go
   * to `route_to`) or `fail` (the request ends as failed). Always alerts the
   * flow owner and can be retried by hand.
   */
  then?: "continue" | "route" | "fail";
  route_to?: string;
}

export const WORKFLOW_ERROR_THEN = ["continue", "route", "fail"] as const;

export interface WorkflowTransitionDef {
  to: string;
  on: string;
  /** Absent = default branch. */
  when?: WorkflowConditionGroup;
  require_comment?: boolean;
  label?: string;
}

export type WorkflowRequirementDef =
  | {
      kind: "upload";
      key: string;
      label: string;
      accept?: string[];
      max_size_mb?: number;
      /** Default true. */
      blocks_exit?: boolean;
      /**
       * P3.5: the external requester sees it as "Falta: <label>" on the
       * tracking link and may upload it there.
       */
      external?: boolean;
    }
  | { kind: "file_field"; key: string; label: string; field: string }
  | {
      kind: "issued_document";
      key: string;
      label: string;
      template_key: string;
      auto_issue_on_enter?: boolean;
    }
  | {
      kind: "signature";
      key: string;
      label: string;
      /** Key of an issued_document requirement in the same stage. */
      of: string;
      accept?: string[];
      /** Default true. */
      blocks_exit?: boolean;
    };

export const WORKFLOW_REQUIREMENT_KINDS = [
  "upload",
  "file_field",
  "issued_document",
  "signature",
] as const;

/**
 * Type of a catalog token or action input. `id` is a positive integer that
 * names a Vendix record; `money` and `number` are decimals; `date` is
 * YYYY-MM-DD; `enum` takes one of `values`; `assignee` is an assignee def.
 */
export type WorkflowValueType =
  | "id"
  | "int"
  | "number"
  | "money"
  | "text"
  | "date"
  | "boolean"
  | "enum"
  | "assignee";

/** One `{{event.<key>}}` variable of a business event (or a gated operation). */
export interface WorkflowCatalogToken {
  key: string;
  label: string;
  type: WorkflowValueType;
}

/**
 * QUI-1258: modules that group the triggers in the event list of the editor
 * (this order), with the registered Lucide icon of the frontend.
 */
export const WORKFLOW_EVENT_MODULES = [
  { label: "Generales", icon: "zap" },
  { label: "WhatsApp", icon: "message-circle" },
  { label: "Ventas", icon: "shopping-cart" },
  { label: "Clientes", icon: "users" },
  { label: "Inventario", icon: "package" },
  { label: "Reservas", icon: "calendar-days" },
  { label: "Facturación", icon: "receipt" },
  { label: "Compras y proveedores", icon: "truck" },
  { label: "Caja", icon: "wallet" },
  { label: "Gastos", icon: "banknote" },
  { label: "Contabilidad", icon: "calculator" },
  { label: "Personas y nómina", icon: "briefcase" },
  { label: "Documentos", icon: "file-stack" },
] as const;

export type WorkflowEventModule = (typeof WORKFLOW_EVENT_MODULES)[number]["label"];

/**
 * QUI-1258: who or what may not enter the same flow twice inside its window
 * (`entry.no_repeat_hours`). The same `entity` in two events is the same
 * record: a customer just created who then writes by WhatsApp enters once.
 */
export interface WorkflowOncePerSpec {
  entity: string;
  /** Tokens of the event that identify it (the first one is required). */
  keys: readonly string[];
  /** For the editor: «la misma venta», «el mismo cliente». */
  label: string;
}

/**
 * Declarative entry of the trigger registry (P1.1, QUI-1258). It is the only
 * place that describes a trigger: name, module, description and icon (editor),
 * data it brings, record it is about, idempotency and anti-duplicates.
 */
export interface WorkflowEventSpec {
  label: string;
  /** Vendix module that emits it (groups the editor list). */
  module: WorkflowEventModule;
  /** One line for the event list. */
  description: string;
  /** Registered Lucide icon; absent = the icon of its module. */
  icon?: string;
  /**
   * Trigger kind that is not a business event (manual start, schedule…).
   * Absent = business event, saved as `{ kind: "event", event: <key> }`.
   */
  kind?: "manual" | "public_form" | "schedule" | "webhook" | "email" | "record_date";
  /** Record the instance is about when the definition's subject matches. */
  subject?: { type: WorkflowSubjectType; key: string };
  /** Data it brings: `{{event.<key>}}`, `{{email.<key>}}` or `{{record.<key>}}`. */
  tokens: readonly WorkflowCatalogToken[];
  /**
   * Business events only (a spec enforces it): payload keys that identify the
   * fact, part of the idempotency key (the same fact never starts twice).
   */
  business_id?: readonly string[];
  /**
   * Anti-duplicates: any of them already inside the window keeps the new one
   * out. Absent = the rule does not apply (a person starts it on purpose, or
   * it does not say whom it is about).
   */
  once_per?: readonly WorkflowOncePerSpec[];
}

const tok = (
  key: string,
  label: string,
  type: WorkflowValueType = "text",
): WorkflowCatalogToken => ({ key, label, type });

/**
 * Trigger registry (P1.1, QUI-1258): every way a flow may start. Adding an
 * event is declaring it here and emitting it with
 * `recordTriggerEvent(tx, '<name>', payload)` inside the domain transaction;
 * the editor lists it with its icon and variables, and the engine applies its
 * idempotency and anti-duplicates on its own. Every event carries a store id;
 * the payload is read through `tokens` only.
 */
export const WORKFLOW_EVENT_CATALOG = {
  manual: {
    kind: "manual",
    label: "Inicio manual",
    module: "Generales",
    description: "Una persona inicia la solicitud desde Flujos.",
    icon: "mouse-pointer-click",
    tokens: [],
  },
  public_form: {
    kind: "public_form",
    label: "Formulario público",
    module: "Generales",
    description: "Quien tenga el enlace llena el formulario de inicio, sin entrar a Vendix.",
    icon: "globe",
    tokens: [],
  },
  schedule: {
    kind: "schedule",
    label: "Horario programado",
    module: "Generales",
    description: "La solicitud se crea sola en los días y horas que elijas.",
    icon: "clock",
    tokens: [],
  },
  webhook: {
    kind: "webhook",
    label: "Webhook de entrada",
    module: "Generales",
    description: "Otro sistema (tu web, un CRM) inicia la solicitud con una llamada firmada.",
    icon: "webhook",
    tokens: [],
  },
  email: {
    kind: "email",
    label: "Correo entrante",
    module: "Generales",
    description: "Un correo al buzón del flujo inicia la solicitud; los adjuntos van al expediente.",
    icon: "mail",
    tokens: [
      tok("subject", "Asunto"),
      tok("from", "Correo del remitente"),
      tok("from_name", "Nombre del remitente"),
      tok("text", "Texto del mensaje"),
    ],
    once_per: [
      { entity: "email", keys: ["from", "subject"], label: "el mismo remitente con el mismo asunto" },
    ],
  },
  record_date: {
    kind: "record_date",
    label: "Fecha de un registro",
    module: "Generales",
    description: "Unos días antes de una fecha de un registro personalizado.",
    icon: "calendar-clock",
    tokens: [
      tok("title", "Nombre del registro"),
      tok("reference", "Referencia del registro"),
    ],
    once_per: [{ entity: "custom_record", keys: ["record_id"], label: "el mismo registro" }],
  },
  "order.created": {
    label: "Venta creada",
    module: "Ventas",
    description: "Se registra una venta: POS, tienda en línea o pedido del panel.",
    subject: { type: "order", key: "order_id" },
    tokens: [
      tok("order_id", "Id de la venta", "id"),
      tok("order_number", "Número de la venta"),
      tok("grand_total", "Total", "money"),
      tok("currency", "Moneda"),
      tok("channel", "Canal"),
    ],
    business_id: ["order_id"],
    once_per: [{ entity: "order", keys: ["order_id"], label: "la misma venta" }],
  },
  "order.paid": {
    label: "Venta pagada",
    module: "Ventas",
    // Only `processPosPayment` emits it: the description says so.
    description: "Una venta se cobra completa en el POS.",
    icon: "hand-coins",
    subject: { type: "order", key: "order_id" },
    tokens: [
      tok("order_id", "Id de la venta", "id"),
      tok("payment_id", "Id del pago", "id"),
      tok("grand_total", "Total", "money"),
      tok("currency", "Moneda"),
    ],
    business_id: ["order_id"],
    once_per: [{ entity: "order", keys: ["order_id"], label: "la misma venta" }],
  },
  "order.status_changed": {
    label: "Venta cambió de estado",
    module: "Ventas",
    description: "Una venta pasa a otro estado (en proceso, enviada, entregada…).",
    subject: { type: "order", key: "order_id" },
    tokens: [
      tok("order_id", "Id de la venta", "id"),
      tok("order_number", "Número de la venta"),
      tok("from_state", "Estado anterior"),
      tok("to_state", "Estado nuevo"),
      tok("grand_total", "Total", "money"),
    ],
    business_id: ["order_id", "to_state", "transition_id"],
    once_per: [{ entity: "order_state", keys: ["order_id", "to_state"], label: "la misma venta en el mismo estado" }],
  },
  "invoice.created": {
    label: "Factura creada",
    module: "Facturación",
    description: "Se crea una factura.",
    subject: { type: "invoice", key: "invoice_id" },
    tokens: [
      tok("invoice_id", "Id de la factura", "id"),
      tok("invoice_number", "Número de la factura"),
      tok("invoice_type", "Tipo de documento"),
      tok("customer_name", "Cliente"),
      tok("total_amount", "Total", "money"),
    ],
    business_id: ["invoice_id"],
    once_per: [{ entity: "invoice", keys: ["invoice_id"], label: "la misma factura" }],
  },
  "invoice.voided": {
    label: "Factura anulada",
    module: "Facturación",
    description: "Se anula una factura.",
    subject: { type: "invoice", key: "invoice_id" },
    tokens: [
      tok("invoice_id", "Id de la factura", "id"),
      tok("invoice_number", "Número de la factura"),
      tok("total_amount", "Total", "money"),
      tok("reason", "Motivo"),
    ],
    business_id: ["invoice_id"],
    once_per: [{ entity: "invoice", keys: ["invoice_id"], label: "la misma factura" }],
  },
  "credit_note.created": {
    label: "Nota crédito creada",
    module: "Facturación",
    description: "Se crea una nota crédito.",
    subject: { type: "invoice", key: "credit_note_id" },
    tokens: [
      tok("credit_note_id", "Id de la nota crédito", "id"),
      tok("invoice_number", "Número de la nota"),
      tok("related_invoice_id", "Id de la factura origen", "id"),
      tok("total_amount", "Total", "money"),
      tok("reason", "Motivo"),
    ],
    business_id: ["credit_note_id"],
    once_per: [{ entity: "credit_note", keys: ["credit_note_id"], label: "la misma nota crédito" }],
  },
  "supplier_payment.registered": {
    label: "Pago a proveedor registrado",
    module: "Compras y proveedores",
    description: "Se registra un pago a un proveedor.",
    subject: { type: "purchase_order", key: "purchase_order_id" },
    tokens: [
      tok("payment_id", "Id del pago", "id"),
      tok("purchase_order_id", "Id de la orden de compra", "id"),
      tok("supplier_id", "Id del proveedor", "id"),
      tok("amount", "Monto", "money"),
      tok("payment_method", "Medio de pago"),
    ],
    business_id: ["payment_id"],
    once_per: [{ entity: "supplier_payment", keys: ["payment_id"], label: "el mismo pago" }],
  },
  "payable.payment_registered": {
    label: "Abono a cuenta por pagar",
    module: "Compras y proveedores",
    description: "Se abona a una cuenta por pagar.",
    tokens: [
      tok("payable_id", "Id de la cuenta por pagar", "id"),
      tok("payment_id", "Id del abono", "id"),
      tok("supplier_id", "Id del proveedor", "id"),
      tok("amount", "Monto", "money"),
      tok("status", "Estado de la cuenta"),
    ],
    business_id: ["payment_id"],
    once_per: [{ entity: "payable_payment", keys: ["payment_id"], label: "el mismo abono" }],
  },
  "purchase_order.created": {
    label: "Orden de compra creada",
    module: "Compras y proveedores",
    description: "Se crea una orden de compra.",
    subject: { type: "purchase_order", key: "purchase_order_id" },
    tokens: [
      tok("purchase_order_id", "Id de la orden de compra", "id"),
      tok("order_number", "Número de la orden"),
      tok("supplier_id", "Id del proveedor", "id"),
      tok("total_amount", "Total", "money"),
    ],
    business_id: ["purchase_order_id"],
    once_per: [{ entity: "purchase_order", keys: ["purchase_order_id"], label: "la misma orden de compra" }],
  },
  "purchase_order.approved": {
    label: "Orden de compra aprobada",
    module: "Compras y proveedores",
    description: "Se aprueba una orden de compra.",
    subject: { type: "purchase_order", key: "purchase_order_id" },
    tokens: [
      tok("purchase_order_id", "Id de la orden de compra", "id"),
      tok("order_number", "Número de la orden"),
      tok("supplier_id", "Id del proveedor", "id"),
      tok("total_amount", "Total", "money"),
    ],
    business_id: ["purchase_order_id"],
    once_per: [{ entity: "purchase_order", keys: ["purchase_order_id"], label: "la misma orden de compra" }],
  },
  "purchase_order.received": {
    label: "Orden de compra recibida",
    module: "Compras y proveedores",
    description: "Se recibe mercancía de una orden de compra.",
    subject: { type: "purchase_order", key: "purchase_order_id" },
    tokens: [
      tok("purchase_order_id", "Id de la orden de compra", "id"),
      tok("reception_id", "Id de la recepción", "id"),
      tok("supplier_id", "Id del proveedor", "id"),
      tok("total_amount", "Valor recibido", "money"),
    ],
    business_id: ["purchase_order_id", "reception_id"],
    once_per: [{ entity: "purchase_reception", keys: ["reception_id"], label: "la misma recepción" }],
  },
  "expense.created": {
    label: "Gasto registrado",
    module: "Gastos",
    description: "Se registra un gasto.",
    subject: { type: "expense", key: "expense_id" },
    tokens: [
      tok("expense_id", "Id del gasto", "id"),
      tok("amount", "Monto", "money"),
      tok("category_id", "Id de la categoría", "id"),
      tok("description", "Descripción"),
    ],
    business_id: ["expense_id"],
    once_per: [{ entity: "expense", keys: ["expense_id"], label: "el mismo gasto" }],
  },
  "expense.approved": {
    label: "Gasto aprobado",
    module: "Gastos",
    description: "Se aprueba un gasto.",
    subject: { type: "expense", key: "expense_id" },
    tokens: [
      tok("expense_id", "Id del gasto", "id"),
      tok("amount", "Monto", "money"),
      tok("category_id", "Id de la categoría", "id"),
    ],
    business_id: ["expense_id"],
    once_per: [{ entity: "expense", keys: ["expense_id"], label: "el mismo gasto" }],
  },
  "expense.paid": {
    label: "Gasto pagado",
    module: "Gastos",
    description: "Se paga un gasto.",
    subject: { type: "expense", key: "expense_id" },
    tokens: [
      tok("expense_id", "Id del gasto", "id"),
      tok("amount", "Monto", "money"),
      tok("category_id", "Id de la categoría", "id"),
    ],
    business_id: ["expense_id"],
    once_per: [{ entity: "expense", keys: ["expense_id"], label: "el mismo gasto" }],
  },
  "payroll_run.approved": {
    label: "Nómina aprobada",
    module: "Personas y nómina",
    description: "Se aprueba una nómina.",
    subject: { type: "payroll_run", key: "payroll_run_id" },
    tokens: [
      tok("payroll_run_id", "Id de la nómina", "id"),
      tok("payroll_number", "Número de la nómina"),
      tok("total_net", "Neto a pagar", "money"),
      tok("period_start", "Inicio del periodo", "date"),
      tok("period_end", "Fin del periodo", "date"),
    ],
    business_id: ["payroll_run_id"],
    once_per: [{ entity: "payroll_run", keys: ["payroll_run_id"], label: "la misma nómina" }],
  },
  "payroll_run.paid": {
    label: "Nómina pagada",
    module: "Personas y nómina",
    description: "Se paga una nómina.",
    subject: { type: "payroll_run", key: "payroll_run_id" },
    tokens: [
      tok("payroll_run_id", "Id de la nómina", "id"),
      tok("payroll_number", "Número de la nómina"),
      tok("total_net", "Neto pagado", "money"),
    ],
    business_id: ["payroll_run_id"],
    once_per: [{ entity: "payroll_run", keys: ["payroll_run_id"], label: "la misma nómina" }],
  },
  "inventory.adjusted": {
    label: "Ajuste de inventario",
    module: "Inventario",
    description: "Se registra un ajuste de inventario.",
    tokens: [
      tok("adjustment_id", "Id del ajuste", "id"),
      tok("product_id", "Id del producto", "id"),
      tok("location_id", "Id de la bodega", "id"),
      tok("quantity_change", "Cambio de cantidad", "number"),
      tok("adjustment_type", "Tipo de ajuste"),
      tok("reason_code", "Código de motivo"),
    ],
    business_id: ["adjustment_id"],
    once_per: [{ entity: "inventory_adjustment", keys: ["adjustment_id"], label: "el mismo ajuste" }],
  },
  "inventory.transferred": {
    label: "Traslado de inventario completado",
    module: "Inventario",
    description: "Se completa un traslado de inventario entre bodegas.",
    tokens: [
      tok("transfer_id", "Id del traslado", "id"),
      tok("transfer_number", "Número del traslado"),
      tok("from_location_id", "Id de la bodega origen", "id"),
      tok("to_location_id", "Id de la bodega destino", "id"),
    ],
    business_id: ["transfer_id"],
    once_per: [{ entity: "inventory_transfer", keys: ["transfer_id"], label: "el mismo traslado" }],
  },
  "stock.low": {
    label: "Stock bajo",
    module: "Inventario",
    description: "Un producto llega a su punto de reorden o queda por debajo.",
    tokens: [
      tok("product_id", "Id del producto", "id"),
      tok("product_name", "Producto"),
      tok("location_id", "Id de la bodega", "id"),
      tok("quantity_available", "Disponible", "number"),
      tok("reorder_point", "Punto de reorden", "number"),
    ],
    business_id: ["product_id", "location_id", "occurred_on"],
    once_per: [{ entity: "stock", keys: ["product_id", "location_id"], label: "el mismo producto en la misma bodega" }],
  },
  "journal_entry.posted": {
    label: "Asiento contable contabilizado",
    module: "Contabilidad",
    description: "Se contabiliza un asiento contable.",
    tokens: [
      tok("journal_entry_id", "Id del asiento", "id"),
      tok("entry_number", "Número del asiento"),
      tok("entry_type", "Tipo de asiento"),
      tok("total_debit", "Total débito", "money"),
    ],
    business_id: ["journal_entry_id"],
    once_per: [{ entity: "journal_entry", keys: ["journal_entry_id"], label: "el mismo asiento" }],
  },
  "fiscal_period.closed": {
    label: "Periodo contable cerrado",
    module: "Contabilidad",
    description: "Se cierra un periodo contable.",
    tokens: [
      tok("fiscal_period_id", "Id del periodo", "id"),
      tok("name", "Periodo"),
      tok("end_date", "Fecha de cierre", "date"),
    ],
    business_id: ["fiscal_period_id"],
    once_per: [{ entity: "fiscal_period", keys: ["fiscal_period_id"], label: "el mismo periodo" }],
  },
  "cash_session.opened": {
    label: "Caja abierta",
    module: "Caja",
    description: "Se abre una caja.",
    tokens: [
      tok("session_id", "Id de la sesión", "id"),
      tok("register_id", "Id de la caja", "id"),
      tok("user_id", "Id del cajero", "id"),
      tok("opening_amount", "Base de apertura", "money"),
    ],
    business_id: ["session_id"],
    once_per: [{ entity: "cash_session", keys: ["session_id"], label: "la misma sesión de caja" }],
  },
  "cash_session.closed": {
    label: "Caja cerrada",
    module: "Caja",
    description: "Se cierra una caja.",
    tokens: [
      tok("session_id", "Id de la sesión", "id"),
      tok("register_id", "Id de la caja", "id"),
      tok("user_id", "Id del cajero", "id"),
      tok("closing_amount", "Monto contado", "money"),
      tok("difference", "Diferencia", "money"),
    ],
    business_id: ["session_id"],
    once_per: [{ entity: "cash_session", keys: ["session_id"], label: "la misma sesión de caja" }],
  },
  "customer.created": {
    label: "Cliente creado",
    module: "Clientes",
    description: "Se registra un cliente nuevo.",
    icon: "user-plus",
    subject: { type: "customer", key: "customer_id" },
    tokens: [
      tok("customer_id", "Id del cliente", "id"),
      tok("first_name", "Nombre"),
      tok("last_name", "Apellido"),
      tok("email", "Correo"),
    ],
    business_id: ["customer_id"],
    once_per: [{ entity: "customer", keys: ["customer_id"], label: "el mismo cliente" }],
  },
  "supplier.created": {
    label: "Proveedor creado",
    module: "Compras y proveedores",
    description: "Se registra un proveedor nuevo.",
    subject: { type: "supplier", key: "supplier_id" },
    tokens: [
      tok("supplier_id", "Id del proveedor", "id"),
      tok("name", "Nombre"),
      tok("tax_id", "NIT"),
      tok("email", "Correo"),
    ],
    business_id: ["supplier_id"],
    once_per: [{ entity: "supplier", keys: ["supplier_id"], label: "el mismo proveedor" }],
  },
  "employee.created": {
    label: "Empleado creado",
    module: "Personas y nómina",
    description: "Se registra un empleado.",
    subject: { type: "employee", key: "employee_id" },
    tokens: [
      tok("employee_id", "Id del empleado", "id"),
      tok("first_name", "Nombre"),
      tok("last_name", "Apellido"),
      tok("document_number", "Documento"),
      tok("position", "Cargo"),
    ],
    business_id: ["employee_id"],
    once_per: [{ entity: "employee", keys: ["employee_id"], label: "el mismo empleado" }],
  },
  "booking.created": {
    label: "Reserva creada",
    module: "Reservas",
    description: "Se crea una reserva.",
    tokens: [
      tok("booking_id", "Id de la reserva", "id"),
      tok("booking_number", "Número de la reserva"),
      tok("customer_id", "Id del cliente", "id"),
      tok("date", "Fecha", "date"),
      tok("start_time", "Hora de inicio"),
    ],
    business_id: ["booking_id"],
    once_per: [{ entity: "booking", keys: ["booking_id"], label: "la misma reserva" }],
  },
  "pqr.created": {
    label: "PQR recibida",
    module: "Clientes",
    description: "Llega una petición, queja o reclamo de un cliente.",
    icon: "inbox",
    tokens: [
      tok("ticket_id", "Id del ticket", "id"),
      tok("ticket_number", "Número del ticket"),
      tok("title", "Asunto"),
      tok("description", "Descripción"),
      tok("category", "Categoría"),
      tok("contact_name", "Nombre del contacto"),
      tok("contact_email", "Correo del contacto"),
    ],
    business_id: ["ticket_id"],
    once_per: [{ entity: "ticket", keys: ["ticket_id"], label: "el mismo caso" }],
  },
  /**
   * P4.6: a dossier file reaches its expiry window (30 days before
   * `valid_until`), once per file and expiry date. Starts renewal flows.
   */
  "document.expiring": {
    label: "Documento por vencer",
    module: "Documentos",
    description: "Un documento del expediente está por vencer.",
    tokens: [
      tok("file_id", "Id del archivo", "id"),
      tok("file_name", "Nombre del archivo"),
      tok("doc_type", "Tipo de documento"),
      tok("valid_until", "Vence el", "date"),
      tok("days_left", "Días restantes", "int"),
      tok("dossier_reference", "Expediente"),
      tok("subject_type", "Tipo de sujeto"),
      tok("subject_id", "Id del sujeto", "id"),
    ],
    // Once per file and expiry date (a renewed date alerts again).
    business_id: ["file_id", "valid_until"],
    once_per: [{ entity: "document_file", keys: ["file_id"], label: "el mismo archivo" }],
  },
  /**
   * QUI-1225 (for QUI-1215): a customer message reaches the store's WhatsApp
   * inbox, once per stored message (its id is the business id). Filters and
   * the conversation agent belong to QUI-1215.
   */
  "whatsapp.message_received": {
    label: "Mensaje de WhatsApp recibido",
    module: "WhatsApp",
    description: "Un cliente escribe al WhatsApp de la tienda.",
    subject: { type: "customer", key: "customer_id" },
    tokens: [
      tok("message_id", "Id del mensaje", "id"),
      tok("conversation_id", "Id de la conversación", "id"),
      tok("customer_id", "Id del cliente", "id"),
      tok("text", "Texto del mensaje"),
      tok("contact_phone", "Teléfono del contacto"),
      tok("is_first_message", "Primer mensaje de la conversación", "boolean"),
      tok("is_opt_out", "Pide darse de baja (STOP)", "boolean"),
      tok("received_at", "Recibido el"),
    ],
    business_id: ["message_id"],
    once_per: [
      { entity: "customer", keys: ["customer_id"], label: "el mismo cliente" },
      { entity: "conversation", keys: ["conversation_id"], label: "el mismo chat" },
    ],
  },
} as const satisfies Record<string, WorkflowEventSpec>;

type WorkflowEventCatalog = typeof WORKFLOW_EVENT_CATALOG;

/** Key of any registered trigger (business events and the other kinds). */
export type WorkflowTriggerKey = keyof WorkflowEventCatalog;

/** A registered business event (the entries without `kind`). */
export type WorkflowTriggerEvent = {
  [K in WorkflowTriggerKey]: WorkflowEventCatalog[K] extends { kind: string } ? never : K;
}[WorkflowTriggerKey];

/** Every registered trigger (order of the registry). */
export const WORKFLOW_TRIGGER_KEYS = Object.keys(
  WORKFLOW_EVENT_CATALOG,
) as readonly WorkflowTriggerKey[];

/** Every registered business event (order of the registry). */
export const WORKFLOW_TRIGGER_EVENTS = WORKFLOW_TRIGGER_KEYS.filter(
  (k) => !("kind" in WORKFLOW_EVENT_CATALOG[k]),
) as readonly WorkflowTriggerEvent[];

/**
 * Closed catalog of `{{event.<key>}}` tokens per event. The producer builds a
 * flat context with exactly these keys, so nothing else of the payload is ever
 * reachable from a definition.
 */
export const WORKFLOW_EVENT_TOKENS = Object.fromEntries(
  WORKFLOW_TRIGGER_EVENTS.map((e) => [
    e,
    (WORKFLOW_EVENT_CATALOG[e].tokens as readonly WorkflowCatalogToken[]).map(
      (t) => t.key,
    ),
  ]),
) as unknown as Record<WorkflowTriggerEvent, readonly string[]>;

/** One input of a Vendix action. */
export interface WorkflowActionInputSpec {
  label: string;
  type: WorkflowValueType;
  required?: boolean;
  /** `int` / `number` / `money`: minimum literal value. */
  min?: number;
  /** `enum`; in a `text`, the only fixed texts allowed (any case or accents). */
  values?: readonly string[];
  /** `int` / `number` / `money`: maximum literal value. */
  max?: number;
}

/**
 * QUI-1547: an input only the AI of a chat fills (never a node nor a form).
 * `lines`: list of products with their quantity and note. `values`: object
 * with one text per variable of a template. Without `shape`, a plain value.
 */
export interface WorkflowChatInputSpec extends WorkflowActionInputSpec {
  shape?: "lines" | "values";
}

/**
 * QUI-1547: inputs of one product that a `lines` chat input replaces. The
 * price is never the AI's to say: each line takes the one of the catalog.
 */
export const WORKFLOW_CHAT_LINE_REPLACES = [
  "product_id",
  "product_variant_id",
  "quantity",
  "unit_price",
] as const;

/** Declarative entry of the Vendix action registry (P1.2). */
export interface WorkflowActionSpec {
  label: string;
  module: string;
  /** Store permission the publisher must hold (the same as the UI route). */
  permission: string;
  /**
   * What a retry may do (P1.2). `replay_safe`: running it again leaves the
   * same result (field updates, tags). `at_most_once`: it creates a record,
   * moves money or stock, sends something or changes a state; the executor
   * marks it started before the effect, and a run interrupted after that mark
   * fails on the timeline instead of repeating the effect.
   */
  idempotency: WorkflowActionIdempotency;
  inputs: Record<string, WorkflowActionInputSpec>;
  /** QUI-1547: more inputs when the AI of a chat uses it as a tool. */
  chat_inputs?: Record<string, WorkflowChatInputSpec>;
  /**
   * QUI-1547: it also runs in a chat without a linked customer (an order with
   * only the name and phone they gave), then without `scope_input`.
   */
  scope_optional?: boolean;
  // ---- QUI-1225: unique capability catalog (node + AI tool), all optional ----
  /** Library category; absent = derived from `module` (`workflowCapability`). */
  category?: WorkflowCapabilityCategory;
  /** Short description shown in the library and given to the AI. */
  description?: string;
  /** Registered Lucide icon name of the frontend. */
  icon?: string;
  /** `read` only looks data up; `write` changes something (default). */
  kind?: WorkflowCapabilityKind;
  /**
   * Whom the capability narrows to when an AI uses it from a conversation:
   * the whole store (default) or only the conversation's customer. Only a
   * mark for now: QUI-1215 (the WhatsApp inbox) will put the conversation's
   * customer id in `scope_input` (never the customer's text); until then
   * nothing narrows the capability by this mark.
   */
  scope?: WorkflowCapabilityScope;
  /** Input that receives the conversation's customer id (default `customer_id`). */
  scope_input?: string;
  /** Plan feature the store needs to use it (library shows it disabled). */
  plan_feature?: string;
  /** As a tool of the AI step; absent = enabled with `description`. */
  ai?: WorkflowCapabilityAiSpec;
  /**
   * QUI-1215: false keeps it an AI tool only (out of the canvas library and
   * never a node action), e.g. the read tools of «Responder con IA».
   */
  node?: boolean;
  /**
   * QUI-1225 (F3): the action's `output` may save what it produced into
   * declared fields, with the paths of this kind (WORKFLOW_ACTION_OUTPUT_PATHS).
   */
  output?: WorkflowActionOutputKind;
}

/**
 * QUI-1225 (F3): what an action can hand to declared fields. `http`: the
 * response (P3.2). `records`: a search (`count`, `ids`, `items` as JSON text,
 * `first.<column>` of the first row). `stock`: units of a product.
 * `payment_link`: the link created (`url`, `id`).
 */
export type WorkflowActionOutputKind =
  | "http"
  | "records"
  | "stock"
  | "payment_link"
  /** QUI-1225 (F6): a Wompi payment (`status`, `paid`, `amount`, `transaction_id`). */
  | "payment_status"
  /** QUI-1225 (F6, batch 2): a record created in an external system (`id`, `number`, `total`). */
  | "external_record"
  /** QUI-1225 (F6, batch 2): the cheapest shipping rate (`price`, `carrier`, `service`, `days`). */
  | "shipping_quote"
  /** QUI-1225 (F6, batch 2): a shipping label created (`tracking_number`, `tracking_url`, `label_url`, `price`, `carrier`). */
  | "shipping_guide";

export type WorkflowActionIdempotency = "replay_safe" | "at_most_once";

/**
 * QUI-1225: categories of the node library (R4 of the ticket, without the
 * cash register: Rafael's decision 25). Every capability belongs to one.
 */
export const WORKFLOW_CAPABILITY_CATEGORIES = [
  { key: "triggers", label: "Disparadores" },
  { key: "sales", label: "Ventas y POS" },
  { key: "inventory", label: "Inventario" },
  { key: "purchasing", label: "Compras y proveedores" },
  { key: "invoicing", label: "Facturación y DIAN" },
  { key: "accounting", label: "Contabilidad" },
  { key: "receivables", label: "Cartera" },
  { key: "crm", label: "Clientes y CRM" },
  { key: "communication", label: "Comunicación" },
  { key: "bookings", label: "Reservas y servicios" },
  { key: "restaurant", label: "Restaurante" },
  { key: "people", label: "Personas y nómina" },
  { key: "documents", label: "Documentos" },
  { key: "ai", label: "IA" },
  { key: "logic", label: "Lógica" },
  { key: "integrations", label: "Integraciones externas" },
] as const;

export type WorkflowCapabilityCategory =
  (typeof WORKFLOW_CAPABILITY_CATEGORIES)[number]["key"];

export type WorkflowCapabilityKind = "read" | "write";

export const WORKFLOW_CAPABILITY_SCOPES = ["store", "conversation_customer"] as const;
export type WorkflowCapabilityScope = (typeof WORKFLOW_CAPABILITY_SCOPES)[number];

export interface WorkflowCapabilityAiSpec {
  /** Default true. False keeps it a canvas node only (never an AI tool). */
  enabled?: boolean;
  /**
   * Default true. False keeps it out of «Responder con IA»: whoever writes in
   * the chat could read or change data that is not theirs through it. An
   * action whose inputs are not all in WORKFLOW_CHAT_INPUT_GUARDS is kept out
   * too, whatever this says.
   */
  conversation?: boolean;
  /** Default false. True restricts the tool exclusively to «Responder con IA» (`ai_agent`). */
  conversation_only?: boolean;
  /** What the AI reads about the tool; default the capability description. */
  description?: string;
}

const inId = (label: string, required = true): WorkflowActionInputSpec => ({
  label,
  type: "id",
  required,
});
const inText = (label: string, required = false): WorkflowActionInputSpec => ({
  label,
  type: "text",
  required,
});
/**
 * QUI-1495: an email of a flow may be a notice (default) or advertising, which
 * by law only goes out in certain hours; outside them it waits for the next.
 */
export const WORKFLOW_ADVERTISING_YES = "Sí";
const IN_ADVERTISING: WorkflowActionInputSpec = {
  label: "¿Es publicidad? (Sí: solo sale en el horario que permite la ley)",
  type: "enum",
  values: [WORKFLOW_ADVERTISING_YES, "No"],
};
/** QUI-1547: the products the customer of a chat asked for, in one call. */
const CHAT_LINES: WorkflowChatInputSpec = {
  label: "Productos del catálogo con su cantidad (usa los id que devolvió la búsqueda)",
  type: "text",
  shape: "lines",
  required: true,
};
const CHAT_CONTACT = {
  contact_name: inText("Nombre que dio el cliente"),
  contact_phone: inText("Teléfono que dio el cliente"),
} as const;
const inMoney = (label: string, required = true): WorkflowActionInputSpec => ({
  label,
  type: "money",
  required,
  min: 0,
});

/**
 * QUI-1225 (F6, batch 2): the shipment of an Envía quote or guide. Addresses
 * follow Envía (state = its state code, e.g. DC, AN, VA in Colombia).
 */
const ENVIA_INPUTS = {
  carrier: inText("Transportadora (p. ej. coordinadora, servientrega, interrapidisimo)", true),
  service: inText("Servicio (vacío: el más barato)"),
  origin_name: inText("Remitente: nombre", true),
  origin_phone: inText("Remitente: teléfono", true),
  origin_street: inText("Remitente: dirección", true),
  origin_city: inText("Remitente: ciudad", true),
  origin_state: inText("Remitente: departamento (código de Envía)", true),
  origin_postal_code: inText("Remitente: código postal", true),
  destination_name: inText("Destinatario: nombre", true),
  destination_phone: inText("Destinatario: teléfono", true),
  destination_email: inText("Destinatario: correo"),
  destination_street: inText("Destinatario: dirección", true),
  destination_city: inText("Destinatario: ciudad", true),
  destination_state: inText("Destinatario: departamento (código de Envía)", true),
  destination_postal_code: inText("Destinatario: código postal", true),
  weight_kg: { label: "Peso (kg)", type: "number", required: true, min: 0.1, max: 1000 },
  length_cm: { label: "Largo (cm)", type: "int", min: 1, max: 300 },
  width_cm: { label: "Ancho (cm)", type: "int", min: 1, max: 300 },
  height_cm: { label: "Alto (cm)", type: "int", min: 1, max: 300 },
  declared_value: inMoney("Valor declarado", false),
  content: inText("Contenido"),
  environment: { label: "Ambiente", type: "enum", values: ["production", "sandbox"] },
  credential: inText("Credencial (API key de envia.com)"),
} as const satisfies Record<string, WorkflowActionInputSpec>;

/**
 * Vendix action registry (P1.2). Each action runs through the SAME domain
 * service the UI uses, acting as the publisher of the flow version, who must
 * hold `permission`. The engine writes it to the outbox; the executor stores
 * the result so a retry never repeats the effect. An action declared here
 * without an executor fails the registry spec (R1).
 */
export const WORKFLOW_ACTION_CATALOG = {
  "vendix.customer.create": {
    label: "Crear cliente",
    module: "Clientes",
    permission: "store:customers:create",
    idempotency: "at_most_once",
    category: "crm",
    description: "Registra un cliente nuevo con nombre, correo y datos de contacto.",
    icon: "user-plus",
    kind: "write",
    inputs: {
      first_name: inText("Nombre", true),
      last_name: inText("Apellido", true),
      email: inText("Correo", true),
      phone: inText("Teléfono"),
      document_type: inText("Tipo de documento"),
      document_number: inText("Número de documento"),
    },
  },
  "vendix.customer.update": {
    label: "Actualizar cliente",
    module: "Clientes",
    permission: "store:customers:update",
    idempotency: "replay_safe",
    category: "crm",
    description: "Actualiza el nombre o el teléfono de un cliente.",
    icon: "user-check",
    kind: "write",
    scope: "conversation_customer",
    inputs: {
      customer_id: inId("Cliente"),
      first_name: inText("Nombre"),
      last_name: inText("Apellido"),
      phone: inText("Teléfono"),
    },
  },
  "vendix.customer.add_tag": {
    label: "Asignar etiqueta al cliente",
    module: "Clientes",
    permission: "store:customers:update",
    idempotency: "replay_safe",
    category: "crm",
    description: "Agrega una etiqueta a un cliente para segmentarlo.",
    icon: "tag",
    kind: "write",
    scope: "conversation_customer",
    inputs: {
      customer_id: inId("Cliente"),
      tag_id: inId("Etiqueta"),
    },
  },
  "vendix.supplier.create": {
    label: "Crear proveedor",
    module: "Proveedores",
    permission: "store:inventory:suppliers:create",
    idempotency: "at_most_once",
    category: "purchasing",
    description: "Registra un proveedor nuevo.",
    icon: "building-2",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      name: inText("Nombre", true),
      tax_id: inText("NIT"),
      email: inText("Correo"),
      phone: inText("Teléfono"),
      contact_person: inText("Persona de contacto"),
    },
  },
  "vendix.supplier.update": {
    label: "Actualizar proveedor",
    module: "Proveedores",
    permission: "store:inventory:suppliers:update",
    idempotency: "replay_safe",
    category: "purchasing",
    description: "Actualiza los datos de contacto de un proveedor.",
    icon: "building-2",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      supplier_id: inId("Proveedor"),
      name: inText("Nombre"),
      email: inText("Correo"),
      phone: inText("Teléfono"),
      contact_person: inText("Persona de contacto"),
    },
  },
  "vendix.employee.create": {
    label: "Crear empleado",
    module: "Empleados",
    permission: "store:payroll:employees:create",
    idempotency: "at_most_once",
    category: "people",
    description: "Registra un empleado nuevo en nómina.",
    icon: "user-plus",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      first_name: inText("Nombre", true),
      last_name: inText("Apellido", true),
      document_type: inText("Tipo de documento", true),
      document_number: inText("Número de documento", true),
      hire_date: { label: "Fecha de ingreso", type: "date", required: true },
      base_salary: inMoney("Salario base"),
      position: inText("Cargo"),
      email: inText("Correo"),
    },
  },
  "vendix.employee.update": {
    label: "Actualizar empleado",
    module: "Empleados",
    permission: "store:payroll:employees:update",
    idempotency: "replay_safe",
    category: "people",
    description: "Actualiza los datos de un empleado.",
    icon: "user-cog",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      employee_id: inId("Empleado"),
      position: inText("Cargo"),
      base_salary: inMoney("Salario base", false),
      email: inText("Correo"),
      phone: inText("Teléfono"),
    },
  },
  "vendix.expense.create": {
    label: "Crear gasto",
    module: "Gastos",
    permission: "store:expenses:create",
    idempotency: "at_most_once",
    category: "accounting",
    description: "Registra un gasto pendiente de aprobación.",
    icon: "receipt",
    kind: "write",
    inputs: {
      amount: inMoney("Monto"),
      category_id: inId("Categoría", false),
      description: inText("Descripción", true),
      expense_date: { label: "Fecha del gasto", type: "date" },
    },
  },
  "vendix.expense.approve": {
    label: "Aprobar gasto",
    module: "Gastos",
    permission: "store:expenses:approve",
    idempotency: "at_most_once",
    category: "accounting",
    description: "Aprueba un gasto pendiente.",
    icon: "check-circle",
    kind: "write",
    ai: { conversation: false },
    inputs: { expense_id: inId("Gasto") },
  },
  "vendix.expense.pay": {
    label: "Marcar gasto como pagado",
    module: "Gastos",
    permission: "store:expenses:pay",
    idempotency: "at_most_once",
    category: "accounting",
    description: "Marca un gasto aprobado como pagado.",
    icon: "wallet",
    kind: "write",
    ai: { conversation: false },
    inputs: { expense_id: inId("Gasto") },
  },
  "vendix.purchase_order.create_draft": {
    label: "Crear orden de compra (borrador)",
    module: "Compras",
    permission: "store:orders:purchase_orders:create",
    idempotency: "at_most_once",
    category: "purchasing",
    description: "Crea una orden de compra en borrador para un proveedor.",
    icon: "shopping-cart",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      supplier_id: inId("Proveedor"),
      location_id: inId("Bodega"),
      product_id: inId("Producto"),
      quantity: { label: "Cantidad", type: "int", required: true, min: 1 },
      unit_price: inMoney("Precio unitario"),
      notes: inText("Notas"),
      expected_date: { label: "Fecha esperada", type: "date" },
    },
  },
  "vendix.purchase_order.approve": {
    label: "Aprobar orden de compra",
    module: "Compras",
    permission: "store:orders:purchase_orders:approve",
    idempotency: "at_most_once",
    category: "purchasing",
    description: "Aprueba una orden de compra en borrador.",
    icon: "check-circle",
    kind: "write",
    ai: { conversation: false },
    inputs: { purchase_order_id: inId("Orden de compra") },
  },
  "vendix.purchase_order.cancel": {
    label: "Anular orden de compra",
    module: "Compras",
    permission: "store:orders:purchase_orders:cancel",
    idempotency: "at_most_once",
    category: "purchasing",
    description: "Anula una orden de compra.",
    icon: "x-circle",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      purchase_order_id: inId("Orden de compra"),
      reason: inText("Motivo"),
    },
  },
  /**
   * QUI-1225 (F1): receives every pending unit of an approved (or partial)
   * purchase order through the same service as the reception screen: moves
   * stock and costs. A pending line of a serialized product is rejected by
   * the handler (the flow has no serials and the service would create
   * placeholder serials): those receptions stay on the reception screen.
   */
  "vendix.purchase_order.receive": {
    label: "Recibir orden de compra",
    module: "Compras",
    permission: "store:orders:purchase_orders:receive",
    idempotency: "at_most_once",
    category: "purchasing",
    description:
      "Recibe en bodega todo lo pendiente de una orden de compra aprobada: suma el stock y actualiza costos. Los productos con número de serie se reciben en la pantalla de recepción.",
    icon: "package-check",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      purchase_order_id: inId("Orden de compra"),
      supplier_invoice_number: inText("Número de factura del proveedor"),
      supplier_invoice_date: { label: "Fecha de la factura del proveedor", type: "date" },
      notes: inText("Notas"),
    },
  },
  "vendix.purchase_order.register_payment": {
    label: "Registrar pago a proveedor",
    module: "Pagos",
    permission: "store:orders:purchase_orders:pay",
    idempotency: "at_most_once",
    category: "purchasing",
    description: "Registra un pago a una orden de compra.",
    icon: "credit-card",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      purchase_order_id: inId("Orden de compra"),
      amount: inMoney("Monto"),
      payment_method: inText("Medio de pago", true),
      reference: inText("Referencia"),
    },
  },
  "vendix.payable.register_payment": {
    label: "Abonar a cuenta por pagar",
    module: "Pagos",
    permission: "store:accounts_payable:payment",
    idempotency: "at_most_once",
    category: "purchasing",
    description: "Abona a una cuenta por pagar a un proveedor.",
    icon: "hand-coins",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      payable_id: inId("Cuenta por pagar"),
      amount: inMoney("Monto"),
      payment_method: inText("Medio de pago", true),
      reference: inText("Referencia"),
    },
  },
  "vendix.inventory.adjust": {
    label: "Ajuste de inventario",
    module: "Inventario",
    permission: "store:inventory:adjustments:create",
    idempotency: "at_most_once",
    category: "inventory",
    description: "Ajusta la cantidad en stock de un producto en una bodega.",
    icon: "package",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      product_id: inId("Producto"),
      location_id: inId("Bodega"),
      quantity_after: {
        label: "Cantidad final",
        type: "int",
        required: true,
        min: 0,
      },
      adjustment_type: {
        label: "Tipo de ajuste",
        type: "enum",
        required: true,
        values: [
          "damage",
          "loss",
          "theft",
          "expiration",
          "count_variance",
          "manual_correction",
        ],
      },
      reason: inText("Motivo"),
    },
  },
  "vendix.inventory.transfer": {
    label: "Traslado de inventario (borrador)",
    module: "Inventario",
    permission: "store:stock-transfers:create",
    idempotency: "at_most_once",
    category: "inventory",
    description: "Traslada stock de un producto entre bodegas.",
    icon: "arrow-left-right",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      from_location_id: inId("Bodega origen"),
      to_location_id: inId("Bodega destino"),
      product_id: inId("Producto"),
      quantity: { label: "Cantidad", type: "int", required: true, min: 1 },
      notes: inText("Notas"),
    },
  },
  "vendix.invoice.create_from_order": {
    label: "Crear factura desde una venta",
    module: "Facturación",
    permission: "invoicing:write",
    idempotency: "at_most_once",
    category: "invoicing",
    description: "Crea la factura de una venta.",
    icon: "file-text",
    kind: "write",
    inputs: { order_id: inId("Venta") },
  },
  "vendix.credit_note.create": {
    label: "Crear nota crédito (total)",
    module: "Facturación",
    permission: "invoicing:write",
    idempotency: "at_most_once",
    category: "invoicing",
    description: "Crea una nota crédito total sobre una factura.",
    icon: "file-minus",
    kind: "write",
    inputs: {
      invoice_id: inId("Factura"),
      reason: inText("Motivo", true),
    },
  },
  "vendix.invoice.send_email": {
    label: "Enviar factura por correo",
    module: "Facturación",
    permission: "invoicing:write",
    idempotency: "at_most_once",
    category: "invoicing",
    description: "Envía una factura por correo al cliente u otro destinatario.",
    icon: "mail",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      invoice_id: inId("Factura"),
      email: inText("Correo (opcional: el del cliente)"),
    },
  },
  "vendix.order.register_payment": {
    label: "Registrar pago de una venta",
    module: "Pagos",
    permission: "store:orders:order_flow:create",
    idempotency: "at_most_once",
    category: "sales",
    description: "Registra un pago a una venta con un medio de pago de la tienda.",
    icon: "credit-card",
    kind: "write",
    inputs: {
      order_id: inId("Venta"),
      store_payment_method_id: inId("Medio de pago de la tienda"),
      amount: inMoney("Monto"),
      reference: inText("Referencia"),
    },
  },
  "vendix.order.change_status": {
    label: "Cambiar estado de una venta",
    module: "Ventas",
    permission: "store:orders:order_flow:create",
    idempotency: "at_most_once",
    category: "sales",
    description: "Cambia el estado de una venta (enviada, entregada o anulada).",
    icon: "refresh-cw",
    kind: "write",
    inputs: {
      order_id: inId("Venta"),
      to_state: {
        label: "Estado nuevo",
        type: "enum",
        required: true,
        values: ["shipped", "delivered", "cancelled"],
      },
      reason: inText("Motivo (anulación)"),
    },
  },
  "vendix.booking.confirm": {
    label: "Confirmar reserva",
    module: "Reservas",
    permission: "store:reservations:update",
    idempotency: "at_most_once",
    category: "bookings",
    description: "Confirma una reserva pendiente.",
    icon: "calendar-check",
    kind: "write",
    inputs: { booking_id: inId("Reserva") },
  },
  /**
   * QUI-1225 (F1): books a service through the same service as the agenda
   * (availability, provider and the booking's order follow its rules).
   */
  "vendix.booking.create": {
    label: "Crear reserva",
    module: "Reservas",
    permission: "store:reservations:create",
    idempotency: "at_most_once",
    category: "bookings",
    description:
      "Agenda un servicio para un cliente en una fecha y hora, si el horario está disponible.",
    icon: "calendar-plus",
    kind: "write",
    scope: "conversation_customer",
    inputs: {
      product_id: inId("Servicio"),
      date: { label: "Fecha", type: "date", required: true },
      start_time: inText("Hora de inicio (HH:mm)", true),
      end_time: inText("Hora de fin (HH:mm)", true),
      customer_id: inId("Cliente", false),
      provider_id: inId("Profesional", false),
      product_variant_id: inId("Variante", false),
      notes: inText("Notas"),
    },
  },
  /**
   * QUI-1225 (F1): one-line sale through the same service as the POS and
   * Vex's create_order (stock reserved, oversell rule of the store). Without
   * a unit price it uses the product's shelf price (sale, variant override
   * or base price).
   */
  "vendix.order.create": {
    label: "Vender",
    module: "Ventas",
    permission: "store:orders:create",
    idempotency: "at_most_once",
    category: "sales",
    description:
      "Crea una venta de un producto con su cantidad, para un cliente o de mostrador, y reserva el stock.",
    icon: "shopping-bag",
    kind: "write",
    scope: "conversation_customer",
    scope_optional: true,
    ai: {
      description:
        "Crea el pedido con todos los productos que pidió el cliente, en una sola llamada. Úsala cuando ya tengas los productos y los datos que piden las reglas. Busca antes cada producto para tener su id. El precio siempre es el del catálogo y el envío no se cobra aquí. Devuelve el número del pedido, sus productos y el total: confirma con esos datos.",
    },
    chat_inputs: {
      items: CHAT_LINES,
      ...CHAT_CONTACT,
      delivery_type: {
        label: "Entrega (pickup = recoge en la tienda, home_delivery = domicilio)",
        type: "enum",
        values: ["pickup", "home_delivery"],
      },
      delivery_address: inText("Dirección, barrio y ciudad de entrega"),
      payment_method: inText("Medio de pago que eligió el cliente"),
    },
    inputs: {
      product_id: inId("Producto"),
      quantity: { label: "Cantidad", type: "int", required: true, min: 1 },
      product_variant_id: inId("Variante", false),
      unit_price: inMoney("Precio unitario (vacío: el de la tienda)", false),
      customer_id: inId("Cliente", false),
      notes: inText("Notas"),
    },
  },
  /** QUI-1225 (F1): payment of a customer's receivable (cash-session rule of the store applies). */
  "vendix.receivable.register_payment": {
    label: "Cobrar cartera",
    module: "Cartera",
    permission: "store:accounts_receivable:payment",
    idempotency: "at_most_once",
    category: "receivables",
    description:
      "Registra un abono o el pago total de una cuenta por cobrar de un cliente, sin exceder el saldo.",
    icon: "hand-coins",
    kind: "write",
    inputs: {
      receivable_id: inId("Cuenta por cobrar"),
      amount: inMoney("Monto"),
      payment_method: {
        ...inText("Medio de pago (efectivo, transferencia o cheque)", true),
        values: ["efectivo", "transferencia", "cheque", "cash", "bank_transfer", "check"],
      },
      reference: inText("Referencia"),
    },
  },
  "vendix.crm_task.create": {
    label: "Crear tarea CRM",
    module: "CRM",
    permission: "store:crm_tasks:manage",
    idempotency: "at_most_once",
    category: "crm",
    description: "Crea una tarea de seguimiento en el CRM.",
    icon: "clipboard-list",
    kind: "write",
    inputs: {
      title: inText("Título", true),
      description: inText("Descripción"),
      due_in_days: { label: "Vence en (días)", type: "int", min: 0 },
      assignee: { label: "Responsable", type: "assignee" },
    },
  },
  // ---- QUI-1225 (F3): search records. One capability per entity, so each one
  // carries the read permission of its own module (node and AI tool alike).
  // Read only: the rows go to the AI as the tool result and, through
  // `output`, to declared fields; nothing is written. Own collections
  // (ODD S5) are out of this stage: decision noted for Rafael (review r1 H5).
  // `customer.find` and `supplier.find` return contact data of anyone in the
  // store, so «Responder con IA» never offers them (`ai.conversation: false`):
  // the person writing in the chat could ask for another one's data. ----
  "vendix.customer.find": {
    label: "Buscar clientes",
    module: "Clientes",
    permission: "store:customers:read",
    idempotency: "replay_safe",
    category: "crm",
    description:
      "Busca clientes por nombre, documento, correo o teléfono y devuelve sus datos para los pasos siguientes.",
    icon: "search",
    kind: "read",
    ai: { conversation: false },
    output: "records",
    inputs: {
      search: inText("Buscar (nombre, documento, correo o teléfono)"),
      tag_id: inId("Con la etiqueta", false),
      limit: { label: "Máximo de resultados", type: "int", min: 1, max: 20 },
    },
  },
  "vendix.product.find": {
    label: "Buscar productos",
    module: "Ventas",
    permission: "store:products:read",
    idempotency: "replay_safe",
    category: "sales",
    description:
      "Busca productos o servicios activos por nombre, SKU o código de barras y devuelve precio y stock.",
    icon: "search",
    kind: "read",
    output: "records",
    inputs: {
      search: inText("Buscar (nombre, SKU o código)"),
      category_id: inId("Categoría", false),
      limit: { label: "Máximo de resultados", type: "int", min: 1, max: 20 },
    },
  },
  "vendix.order.find": {
    label: "Buscar ventas",
    module: "Ventas",
    permission: "store:orders:read",
    idempotency: "replay_safe",
    category: "sales",
    description:
      "Busca ventas por número, cliente, estado o fechas y devuelve su total y estado de pago.",
    icon: "search",
    kind: "read",
    scope: "conversation_customer",
    output: "records",
    inputs: {
      search: inText("Buscar (número de venta)"),
      customer_id: inId("Cliente", false),
      status: {
        label: "Estado",
        type: "enum",
        values: [
          "draft",
          "created",
          "pending_payment",
          "processing",
          "shipped",
          "delivered",
          "pending_delivery",
          "finished",
          "cancelled",
          "refunded",
        ],
      },
      date_from: { label: "Desde", type: "date" },
      date_to: { label: "Hasta", type: "date" },
      limit: { label: "Máximo de resultados", type: "int", min: 1, max: 20 },
    },
  },
  "vendix.supplier.find": {
    label: "Buscar proveedores",
    module: "Proveedores",
    permission: "store:inventory:suppliers:read",
    idempotency: "replay_safe",
    category: "purchasing",
    description: "Busca proveedores por nombre, NIT, correo o teléfono.",
    icon: "search",
    kind: "read",
    ai: { conversation: false },
    output: "records",
    inputs: {
      search: inText("Buscar (nombre, NIT, correo o teléfono)"),
      limit: { label: "Máximo de resultados", type: "int", min: 1, max: 20 },
    },
  },
  /**
   * QUI-1225 (F3): units of a product, as the stock screen reads them.
   * There is no "reserve stock" capability on purpose (review r1 H2): a
   * reservation always belongs to a document (`reservation_type_enum`: order,
   * transfer, adjustment, layaway, dispatch_note) and no screen reserves units
   * by themselves; "Vender" and the quotation already hold the units. Decision
   * noted for Rafael.
   */
  "vendix.inventory.get_stock": {
    label: "Consultar stock",
    module: "Inventario",
    permission: "store:inventory:stock_levels:read",
    idempotency: "replay_safe",
    category: "inventory",
    description:
      "Consulta las unidades disponibles, en bodega y reservadas de un producto, en total o en una bodega.",
    icon: "package-search",
    kind: "read",
    output: "stock",
    inputs: {
      product_id: inId("Producto"),
      product_variant_id: inId("Variante", false),
      location_id: inId("Bodega", false),
    },
  },
  // ---- QUI-1225 (F3): CRM ----
  "vendix.customer.add_note": {
    label: "Registrar nota o actividad",
    module: "Clientes",
    permission: "store:customers:update",
    idempotency: "at_most_once",
    category: "crm",
    description:
      "Registra una nota, llamada, reunión o visita en la línea de tiempo de un cliente.",
    icon: "notebook-pen",
    kind: "write",
    scope: "conversation_customer",
    inputs: {
      customer_id: inId("Cliente"),
      body: inText("Nota", true),
      kind: {
        label: "Tipo",
        type: "enum",
        values: ["note", "call", "meeting", "visit", "other"],
      },
    },
  },
  "vendix.customer.assign_owner": {
    label: "Asignar responsable del cliente",
    module: "Clientes",
    permission: "store:customers:update",
    idempotency: "replay_safe",
    category: "crm",
    description: "Asigna la persona del equipo que atiende a un cliente.",
    icon: "user-check",
    kind: "write",
    scope: "conversation_customer",
    inputs: {
      customer_id: inId("Cliente"),
      owner_user_id: inId("Responsable (usuario)"),
    },
  },
  "vendix.crm_opportunity.create": {
    label: "Crear oportunidad",
    module: "CRM",
    permission: "store:crm_pipeline:manage",
    idempotency: "at_most_once",
    category: "crm",
    description:
      "Crea una oportunidad de venta para un cliente en el embudo del CRM, con valor y fecha esperada.",
    icon: "target",
    kind: "write",
    scope: "conversation_customer",
    inputs: {
      customer_id: inId("Cliente"),
      title: inText("Título", true),
      amount: inMoney("Valor", false),
      pipeline_id: inId("Embudo", false),
      stage_id: inId("Etapa", false),
      owner_user_id: inId("Responsable (usuario)", false),
      expected_close_date: { label: "Cierre esperado", type: "date" },
    },
  },
  "vendix.crm_opportunity.move": {
    label: "Mover oportunidad de etapa",
    module: "CRM",
    permission: "store:crm_pipeline:manage",
    idempotency: "at_most_once",
    category: "crm",
    description:
      "Mueve una oportunidad a otra etapa de su embudo (ganada, perdida con motivo, etc.).",
    icon: "move-right",
    kind: "write",
    inputs: {
      opportunity_id: inId("Oportunidad"),
      stage_id: inId("Etapa destino"),
      lost_reason: inText("Motivo (si la etapa es de perdida)"),
    },
  },
  "vendix.segment.add_member": {
    label: "Agregar cliente a segmento",
    module: "CRM",
    permission: "store:crm_segments:manage",
    idempotency: "replay_safe",
    category: "crm",
    description: "Agrega un cliente a un segmento del CRM (si ya está, no cambia nada).",
    icon: "users",
    kind: "write",
    scope: "conversation_customer",
    inputs: {
      segment_id: inId("Segmento"),
      customer_id: inId("Cliente"),
    },
  },
  // ---- QUI-1225 (F3): sales ----
  /** One-line quotation, built like «Vender» (shelf price when none is given). */
  "vendix.quotation.create": {
    label: "Crear cotización",
    module: "Ventas",
    permission: "store:quotations:create",
    idempotency: "at_most_once",
    category: "sales",
    description:
      "Crea una cotización de un producto con su cantidad para un cliente, con el precio de la tienda o uno indicado.",
    icon: "file-text",
    kind: "write",
    scope: "conversation_customer",
    scope_optional: true,
    ai: {
      description:
        "Crea la cotización con todos los productos que pidió el cliente, en una sola llamada. Busca antes cada producto para tener su id. El precio siempre es el del catálogo. Devuelve el número de la cotización, sus productos y el total.",
    },
    chat_inputs: { items: CHAT_LINES, ...CHAT_CONTACT },
    inputs: {
      product_id: inId("Producto"),
      quantity: { label: "Cantidad", type: "int", required: true, min: 1 },
      product_variant_id: inId("Variante", false),
      unit_price: inMoney("Precio unitario (vacío: el de la tienda)", false),
      customer_id: inId("Cliente", false),
      valid_until: { label: "Válida hasta", type: "date" },
      notes: inText("Notas"),
    },
  },
  /** `record_id` is the sale created from the accepted quotation. */
  "vendix.quotation.convert_to_order": {
    label: "Convertir cotización en venta",
    module: "Ventas",
    permission: "store:quotations:convert",
    idempotency: "at_most_once",
    category: "sales",
    description: "Convierte una cotización aceptada en una venta.",
    icon: "file-output",
    kind: "write",
    inputs: { quotation_id: inId("Cotización") },
  },
  "vendix.order.apply_coupon": {
    label: "Aplicar cupón a una venta",
    module: "Ventas",
    permission: "store:orders:update",
    idempotency: "at_most_once",
    category: "sales",
    description: "Aplica un código de cupón a una venta que aún no está pagada.",
    icon: "ticket-percent",
    kind: "write",
    inputs: {
      order_id: inId("Venta"),
      coupon_code: inText("Código del cupón", true),
    },
  },
  /**
   * Wompi link of the store (needs its Wompi payment method configured). The
   * `output` hands `url` and `id` to fields, e.g. to send it by WhatsApp.
   */
  "vendix.payment_link.create": {
    label: "Generar link de pago",
    module: "Ventas",
    permission: "store:payments:process",
    idempotency: "at_most_once",
    category: "sales",
    description:
      "Genera un link de pago de Wompi por un valor, opcionalmente atado a una venta (con venta: por defecto su saldo pendiente y nunca más que él), para enviarlo al cliente.",
    icon: "link",
    kind: "write",
    output: "payment_link",
    inputs: {
      name: inText("Concepto", true),
      amount: inMoney("Valor (vacío: lo escribe el cliente)", false),
      description: inText("Descripción"),
      order_id: inId("Venta", false),
      expires_at: { label: "Vence el", type: "date" },
    },
  },
  // ---- QUI-1225 (F3): bookings ----
  "vendix.booking.cancel": {
    label: "Cancelar reserva",
    module: "Reservas",
    permission: "store:reservations:update",
    idempotency: "at_most_once",
    category: "bookings",
    description:
      "Cancela una reserva; si tenía anticipo, decide si se devuelve, queda como saldo a favor o se retiene.",
    icon: "calendar-x",
    kind: "write",
    inputs: {
      booking_id: inId("Reserva"),
      leftover_action: {
        label: "Anticipo pagado",
        type: "enum",
        values: ["credit", "retain", "refund"],
      },
      refund_method: {
        label: "Devolver por",
        type: "enum",
        values: ["cash", "bank_transfer", "card", "wompi"],
      },
    },
  },
  "vendix.booking.reschedule": {
    label: "Reprogramar reserva",
    module: "Reservas",
    permission: "store:reservations:update",
    idempotency: "at_most_once",
    category: "bookings",
    description:
      "Mueve una reserva pendiente o confirmada a otra fecha y hora disponibles. Si la tienda exige aprobar los cambios de horario, deja una solicitud pendiente y la reserva no se mueve.",
    icon: "calendar-clock",
    kind: "write",
    inputs: {
      booking_id: inId("Reserva"),
      date: { label: "Nueva fecha", type: "date", required: true },
      start_time: inText("Hora de inicio (HH:mm)", true),
      end_time: inText("Hora de fin (HH:mm)", true),
      provider_id: inId("Profesional", false),
    },
  },
  // ---- P3: external systems (connectors, see WORKFLOW_CONNECTOR_CATALOG) ----
  /**
   * P3.2: generic HTTP call. `url`, `headers` (one "Name: value" per line) and
   * `body` accept `{{secrets.<NAME>}}`, resolved only when the call runs (never
   * stored in the outbox). The URL passes the SSRF policy (no private, loopback
   * or metadata addresses). The action's `output` maps response paths to
   * declared fields.
   */
  "vendix.http.request": {
    label: "Llamada HTTP",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "integrations",
    description: "Llama a un servicio externo por HTTP, con credenciales guardadas de la tienda.",
    icon: "globe",
    kind: "write",
    ai: { enabled: false },
    output: "http",
    inputs: {
      method: {
        label: "Método",
        type: "enum",
        required: true,
        values: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      },
      url: inText("URL", true),
      headers: inText("Encabezados (uno por línea: Nombre: valor)"),
      body: inText("Cuerpo"),
      timeout_seconds: {
        label: "Tiempo máximo (segundos)",
        type: "int",
        min: 1,
        max: 30,
      },
      // QUI-1225 (F4): API key credential of the store (name). The engine adds
      // it where the credential says (header, Bearer or query) and only
      // toward its allowed host; its value never appears in the flow.
      credential: inText("Credencial (API key guardada)"),
    },
  },
  /**
   * QUI-1225 (F4, Rafael P1 A): signed outbound webhook. POSTs a JSON body to
   * `url` with the same HMAC signature as the store's webhooks
   * (`X-Vendix-Signature`, key = the secret named in `signing_secret`), so the
   * receiver can verify it comes from the store. Empty `body`: the request's
   * fields. Same URL policy as the HTTP node (no private addresses).
   */
  "vendix.webhook.send": {
    label: "Enviar webhook",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "integrations",
    description:
      "Envía los datos de la solicitud a otro sistema por POST, firmado para que pueda verificar que viene de tu tienda.",
    icon: "send",
    kind: "write",
    ai: { enabled: false },
    inputs: {
      url: inText("URL de destino", true),
      signing_secret: inText("Secreto de firma (nombre guardado)", true),
      event: inText("Nombre del evento (por defecto workflow.webhook)"),
      body: inText("Cuerpo JSON (vacío: los campos de la solicitud)"),
    },
  },
  // ---- QUI-1225 (F6): external connectors of the first batch ----
  /**
   * Status of a Wompi payment of the store: a payment link of Vendix (by its
   * id, e.g. the `id` saved by «Generar link de pago») or a Wompi transaction
   * (by its id), read with the store's Wompi keys (Conectores → Pagos). The
   * `output` hands `status`, `paid`, `amount` and `transaction_id` to fields.
   */
  "vendix.wompi.payment_status": {
    label: "Consultar pago de Wompi",
    module: "Integraciones",
    permission: "store:payments:view",
    idempotency: "replay_safe",
    category: "integrations",
    description:
      "Consulta si un link de pago o una transacción de Wompi de la tienda ya se pagó, con su estado y valor.",
    icon: "credit-card",
    kind: "read",
    output: "payment_status",
    ai: { conversation: false },
    inputs: {
      payment_link_id: inId("Link de pago (Vendix)", false),
      transaction_id: inText("Transacción de Wompi (id)"),
    },
  },
  /**
   * Telegram bot message. `credential` is an API key whose allowed host is
   * api.telegram.org (its value = the bot token of BotFather); empty = the
   * store's only API key for that host.
   */
  "vendix.telegram.send_message": {
    label: "Enviar mensaje por Telegram",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "communication",
    description:
      "Envía un mensaje de texto con el bot de Telegram de la tienda a un chat, grupo o canal.",
    icon: "send",
    kind: "write",
    ai: { conversation: false },
    inputs: {
      chat_id: inText("Chat de Telegram (id o @canal)", true),
      text: inText("Mensaje", true),
      credential: inText("Credencial (API key de api.telegram.org)"),
    },
  },
  /**
   * Google Sheets through an Apps Script web app published by the owner: the
   * API key's value is the web app URL (allowed host script.google.com). One
   * value per line of `values` becomes one cell of the new row.
   */
  "vendix.google_sheets.append_row": {
    label: "Agregar fila a Google Sheets",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "integrations",
    description:
      "Agrega una fila al final de una hoja de Google Sheets de la tienda (un valor por línea, una celda por valor).",
    icon: "file-spreadsheet",
    kind: "write",
    inputs: {
      values: inText("Valores de la fila (uno por línea)", true),
      sheet: inText("Pestaña (vacío: la primera)"),
      credential: inText("Credencial (API key de script.google.com)"),
    },
  },
  /**
   * Email sent with the store's own Resend or SendGrid account (its domain),
   * not the platform's. `credential`: API key of api.resend.com or
   * api.sendgrid.com; empty = the store's only one for the provider.
   */
  "vendix.email_api.send": {
    label: "Enviar correo con Resend o SendGrid",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "communication",
    description:
      "Envía un correo desde el dominio de la tienda con su propia cuenta de Resend o SendGrid.",
    icon: "mail",
    kind: "write",
    inputs: {
      provider: {
        label: "Proveedor",
        type: "enum",
        required: true,
        values: ["resend", "sendgrid"],
      },
      from: inText("De (correo verificado en el proveedor)", true),
      to: inText("Para (correo)", true),
      subject: inText("Asunto", true),
      body: inText("Mensaje", true),
      credential: inText("Credencial (API key del proveedor)"),
      advertising: IN_ADVERTISING,
    },
  },
  /**
   * Email through the store's own SMTP server. The server is the allowed host
   * of the `credential` API key and its value is the password, so the
   * password only ever goes to that server.
   */
  "vendix.smtp.send": {
    label: "Enviar correo por SMTP",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "communication",
    description:
      "Envía un correo desde el buzón de la tienda con su propio servidor SMTP.",
    icon: "server",
    kind: "write",
    inputs: {
      credential: inText("Credencial (API key: dominio = servidor SMTP, valor = contraseña)", true),
      smtp_user: inText("Usuario SMTP", true),
      from: inText("De (correo; vacío: el usuario SMTP)"),
      to: inText("Para (correo)", true),
      subject: inText("Asunto", true),
      body: inText("Mensaje", true),
      smtp_port: { label: "Puerto (465, 587, 25 o 2525; por defecto 587)", type: "int", min: 25, max: 2525 },
      advertising: IN_ADVERTISING,
    },
  },
  // ---- QUI-1225 (F6): external connectors, second batch (Alegra, Envía, Mercado Pago) ----
  /**
   * Alegra contact (tercero) in the owner's accounting. `credential`: API key
   * whose allowed host is api.alegra.com and whose value is `correo:token`
   * (Alegra → Configuración → Integraciones → API).
   */
  "vendix.alegra.create_contact": {
    label: "Crear tercero en Alegra",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "accounting",
    description:
      "Crea un cliente o proveedor (tercero) en la contabilidad de Alegra de la tienda.",
    icon: "user-plus",
    kind: "write",
    output: "external_record",
    inputs: {
      name: inText("Nombre o razón social", true),
      identification_type: {
        label: "Tipo de documento",
        type: "enum",
        required: true,
        values: ["CC", "NIT", "CE", "PP", "TI", "DIE"],
      },
      identification: inText("Número de documento (sin dígito de verificación)", true),
      contact_type: { label: "Tipo de tercero", type: "enum", values: ["client", "provider"] },
      email: inText("Correo"),
      phone: inText("Teléfono"),
      address: inText("Dirección"),
      city: inText("Ciudad"),
      credential: inText("Credencial (API key de api.alegra.com)"),
    },
  },
  /**
   * Alegra sales invoice (not stamped before the DIAN: Vendix keeps issuing
   * its own electronic invoices). Client by Alegra id or by its document
   * number; one item per line `id del ítem en Alegra | cantidad | precio`
   * and optionally `| id del impuesto` (Alegra adds that tax to the price).
   */
  "vendix.alegra.create_invoice": {
    label: "Crear factura en Alegra",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "accounting",
    description:
      "Registra una factura de venta en la contabilidad de Alegra de la tienda (borrador por defecto, sin emitirla ante la DIAN).",
    icon: "file-text",
    kind: "write",
    output: "external_record",
    ai: { conversation: false },
    inputs: {
      client_id: inText("Cliente en Alegra (id)"),
      client_identification: inText("Cliente en Alegra (número de documento)"),
      items: inText(
        "Ítems (uno por línea: id del ítem en Alegra | cantidad | precio sin impuestos | id del impuesto, opcional)",
        true,
      ),
      status: { label: "Estado", type: "enum", values: ["draft", "open"] },
      due_days: { label: "Días de plazo (0: contado)", type: "int", min: 0, max: 365 },
      observations: inText("Observaciones"),
      credential: inText("Credencial (API key de api.alegra.com)"),
    },
  },
  /**
   * Envía (envia.com) rates of one carrier for a package; hands the cheapest
   * service to fields. `credential`: API key of envia.com (its token).
   */
  "vendix.envia.quote": {
    label: "Cotizar envío con Envía",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "replay_safe",
    category: "integrations",
    description:
      "Cotiza un envío con una transportadora en Envía (envia.com) y devuelve el servicio más barato con su precio y días.",
    icon: "truck",
    kind: "read",
    output: "shipping_quote",
    inputs: ENVIA_INPUTS,
  },
  /**
   * Envía shipping label: the carrier's guide, its tracking link and the
   * label PDF. It is charged to the owner's Envía balance.
   */
  "vendix.envia.create_guide": {
    label: "Crear guía con Envía",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "integrations",
    description:
      "Crea la guía de un envío en Envía (envia.com) con la transportadora elegida; se cobra del saldo de la cuenta de Envía. Sin servicio, primero cotiza y usa el más barato (dos llamadas a Envía).",
    icon: "package",
    kind: "write",
    output: "shipping_guide",
    inputs: ENVIA_INPUTS,
  },
  /**
   * Mercado Pago payment link (Checkout Pro preference) with the store's own
   * access token. `reference` goes as external reference, to look the payment
   * up later; empty = the request's reference (`{{instance.reference}}`).
   */
  "vendix.mercadopago.payment_link": {
    label: "Generar link de pago de Mercado Pago",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "sales",
    description:
      "Crea un link de pago de Mercado Pago con la cuenta de la tienda, por un valor y concepto. Su id es el de la preferencia en Mercado Pago; para consultar el pago usa la referencia.",
    icon: "link",
    kind: "write",
    output: "payment_link",
    inputs: {
      title: inText("Concepto", true),
      amount: inMoney("Valor"),
      reference: inText("Referencia (vacío: la de la solicitud, {{instance.reference}})"),
      payer_email: inText("Correo del pagador"),
      credential: inText("Credencial (API key de api.mercadopago.com)"),
    },
  },
  /** Status of a Mercado Pago payment of the store's account, by reference or payment id. */
  "vendix.mercadopago.payment_status": {
    label: "Consultar pago de Mercado Pago",
    module: "Integraciones",
    permission: "store:workflows:manage",
    idempotency: "replay_safe",
    category: "integrations",
    description:
      "Consulta si un pago de Mercado Pago de la tienda ya entró, por su referencia o su número de pago.",
    icon: "credit-card",
    kind: "read",
    output: "payment_status",
    ai: { conversation: false },
    inputs: {
      reference: inText("Referencia del link"),
      payment_id: inText("Pago de Mercado Pago (número)"),
      credential: inText("Credencial (API key de api.mercadopago.com)"),
    },
  },
  /** P3.3: outbound email with the store's layout; `body` is the template. */
  "vendix.email.send": {
    label: "Enviar correo",
    module: "Conectores",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "communication",
    description: "Envía un correo con el diseño de la tienda.",
    icon: "mail",
    kind: "write",
    inputs: {
      to: inText("Para (correo)", true),
      subject: inText("Asunto", true),
      body: inText("Mensaje (plantilla con variables)", true),
      advertising: IN_ADVERTISING,
    },
  },
  /**
   * QUI-1131: sends a library email template of the store (designed in
   * Marketing > Plantillas) with the recipient's real data. Per the shared
   * templates contract, the template and its «Enviar este correo» switch are a
   * `template_assignments` row (scope `workflow_node`, scope_ref
   * `<definition_id>:<node_key>`); the node only keeps its stable `node_key`,
   * generated by the editor. Switch off or no template → nothing is sent.
   * `order_id` / `booking_id` (from the trigger) fill `order.*` / `booking.*`.
   */
  "vendix.email.send_template": {
    label: "Enviar correo con plantilla",
    module: "Conectores",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "communication",
    description: "Envía una plantilla de correo de la tienda con los datos del destinatario.",
    icon: "mail",
    kind: "write",
    // Bound to a canvas node (`node_key`), which the AI cannot know: not an
    // AI tool until it has its own template choice (review r1, H3).
    ai: { enabled: false },
    inputs: {
      node_key: inText("Nodo (identificador interno)", false),
      to: inText("Para (correo)", true),
      customer_id: inId("Cliente (para los datos)", false),
      order_id: inId("Venta (para los datos)", false),
      booking_id: inId("Reserva (para los datos)", false),
      // QUI-1225 (F3): the PDF of this invoice of the store goes attached.
      attach_invoice_id: inId("Factura a adjuntar (PDF)", false),
      advertising: IN_ADVERTISING,
    },
  },
  /**
   * P3.3: WhatsApp through the store's own connected channel. Outside the
   * 24-hour window Meta only accepts approved templates, so it sends one.
   */
  "vendix.whatsapp.send": {
    label: "Enviar WhatsApp (plantilla)",
    module: "Conectores",
    permission: "store:crm_campaigns:send",
    idempotency: "at_most_once",
    category: "communication",
    description: "Envía un mensaje de WhatsApp dentro de la ventana de conversación.",
    icon: "message-circle",
    kind: "write",
    inputs: {
      to: inText("Teléfono (con indicativo)", true),
      template: inText("Plantilla aprobada", true),
      language: inText("Idioma de la plantilla (es, es_CO…)"),
      params: inText("Parámetros (separados por |)"),
    },
  },
  /**
   * QUI-1132: WhatsApp with the template chosen in the node. Same identity as
   * the QUI-1131 email node: a `template_assignments` row (scope
   * `workflow_node`, scope_ref `<definition_id>:<node_key>`, switch off by
   * default); the node only keeps its stable `node_key`, generated by the
   * editor. The recipient comes from `to` or from the customer. `order_id`,
   * `booking_id`, `lodging_reservation_id` and `product_id` (from the
   * trigger) fill `order.*`, `booking.*`, `stay.*` and `product.*`.
   */
  "vendix.whatsapp.send_template": {
    label: "Enviar WhatsApp con plantilla",
    module: "Conectores",
    permission: "store:crm_campaigns:send",
    idempotency: "at_most_once",
    category: "communication",
    description: "Envía una plantilla aprobada de WhatsApp.",
    icon: "message-square",
    kind: "write",
    // Bound to a canvas node (`node_key`), which the AI cannot know: not an
    // AI tool until it has its own template choice (review r1, H3).
    ai: { enabled: false },
    inputs: {
      node_key: inText("Nodo (identificador interno)", false),
      to: inText("Teléfono (con indicativo, opcional)"),
      customer_id: inId("Cliente (para los datos)", false),
      order_id: inId("Venta (para los datos)", false),
      booking_id: inId("Reserva (para los datos)", false),
      lodging_reservation_id: inId("Reserva de hotel (para los datos)", false),
      product_id: inId("Producto (para los datos)", false),
    },
  },
  /**
   * QUI-1547: the answer of «Responder con IA» is one approved template of the
   * store, with its variables filled from the chat. Only for that stage: the
   * chat comes from the request and it counts as the reply of the turn.
   */
  "vendix.whatsapp.reply_template": {
    label: "Responder con una plantilla aprobada",
    module: "Comunicación",
    permission: "store:crm_campaigns:send",
    idempotency: "at_most_once",
    category: "communication",
    description:
      "La IA responde en el chat con una plantilla de WhatsApp aprobada de la tienda y llena sus variables con los datos de la conversación. También sirve con la ventana de 24 h cerrada.",
    icon: "message-square",
    kind: "write",
    node: false,
    ai: {
      conversation_only: true,
      description:
        "Responde al cliente con una de las plantillas aprobadas de la lista. Escribe en values el texto de cada variable, con las claves que muestra la lista. Es tu respuesta de este turno: no escribas nada más.",
    },
    inputs: {
      template: inText("Plantilla aprobada (su nombre en la lista)", true),
      language: inText("Idioma de la plantilla (el de la lista)"),
    },
    chat_inputs: {
      values: { label: "Texto de cada variable, por su clave", type: "text", shape: "values" },
    },
  },
  /**
   * QUI-1215: hands the WhatsApp chat that started the request to a person
   * (user, role or group; empty = stays unassigned for the team), leaves the
   * summary as an internal note and stops the AI in that chat until a person
   * resumes it. The conversation always comes from the request, never from
   * an input. As an AI tool, the AI writes the summary.
   */
  "vendix.whatsapp.handoff": {
    label: "Pasar el chat a una persona",
    module: "Comunicación",
    permission: "store:crm_inbox:assign",
    idempotency: "at_most_once",
    category: "communication",
    description:
      "Pasa el chat de WhatsApp a una persona del equipo con un resumen de lo hablado y la IA deja de responder en ese chat.",
    icon: "user-check",
    kind: "write",
    ai: {
      description:
        "Pasa el chat a una persona del equipo cuando no sabes la respuesta, el cliente lo pide o está molesto. Escribe en summary un resumen breve de lo hablado y lo que necesita el cliente.",
    },
    inputs: {
      to: { label: "Asignar a", type: "assignee" },
      summary: inText("Resumen para el asesor"),
      summary_mode: {
        label: "Resumen",
        type: "enum",
        values: ["auto", "none"],
      },
      customer_message: inText("Aviso al cliente (solo con la ventana de 24 h abierta)"),
    },
  },
  /**
   * QUI-1215: ends the AI turn in the chat that started the request: waits
   * for the next customer message, keeps quiet some minutes, or keeps quiet
   * until a person resumes it.
   */
  "vendix.whatsapp.end_turn": {
    label: "Terminar el turno de la IA",
    module: "Comunicación",
    permission: "store:crm_inbox:manage",
    idempotency: "replay_safe",
    category: "communication",
    description: "Termina el turno de la IA en el chat de WhatsApp sin responder más.",
    icon: "x-octagon",
    kind: "write",
    ai: {
      description:
        "Termina tu turno en el chat cuando la conversación ya quedó resuelta o no debes responder más.",
    },
    inputs: {
      mode: {
        label: "Después",
        type: "enum",
        values: ["wait_next", "silence_minutes", "until_resumed"],
      },
      minutes: { label: "Minutos de silencio", type: "int", min: 1, max: 10080 },
    },
  },
  /**
   * QUI-1215 (P6 A, R13) · read tools of «Responder con IA»: the store's
   * real data. AI tools only (`node: false`); they never change anything.
   * The customer ones narrow to the chat's customer, whose id the server
   * puts in `customer_id` (never the customer's text).
   */
  "vendix.catalog.search_products": {
    label: "Buscar productos, precios y disponibilidad",
    module: "Ventas",
    permission: "store:products:read",
    idempotency: "replay_safe",
    category: "sales",
    description:
      "Busca en todos los productos y servicios activos que la tienda vende, estén o no publicados en la tienda online, y devuelve nombre, precio, disponibilidad y variantes.",
    icon: "search",
    kind: "read",
    node: false,
    ai: {
      description:
        "Busca productos y servicios activos de la tienda por el nombre completo o una parte (no importan tildes, plurales ni el orden). Busca un producto por llamada, con pocas palabras; si no aparece, prueba con otra palabra antes de decir que no hay. Devuelve todos los que coinciden con id, nombre, precio final, si hay disponibilidad y sus variantes; \"more\" dice cuántos faltaron. Ofrece los que coinciden y usa solo estos datos para hablar de precios y stock.",
    },
    inputs: {
      query: inText("Qué busca el cliente", true),
      limit: { label: "Máximo de resultados", type: "int", min: 1, max: 30 },
    },
  },
  "vendix.customer.orders_status": {
    label: "Consultar pedidos del cliente del chat",
    module: "Ventas",
    permission: "store:orders:read",
    idempotency: "replay_safe",
    category: "sales",
    description: "Lista los pedidos recientes del cliente del chat con su estado, total y lo que falta por pagar.",
    icon: "package-search",
    kind: "read",
    scope: "conversation_customer",
    node: false,
    ai: {
      description:
        "Consulta los pedidos recientes del cliente de esta conversación (número, fecha, estado, total y saldo pendiente). Opcionalmente filtra por número de pedido.",
    },
    inputs: {
      customer_id: inId("Cliente"),
      order_number: inText("Número de pedido"),
    },
  },
  "vendix.customer.bookings_status": {
    label: "Consultar reservas del cliente del chat",
    module: "Reservas",
    permission: "store:reservations:read",
    idempotency: "replay_safe",
    category: "bookings",
    description: "Lista las reservas próximas y recientes del cliente del chat con su fecha, servicio y estado.",
    icon: "calendar-search",
    kind: "read",
    scope: "conversation_customer",
    node: false,
    ai: {
      description:
        "Consulta las reservas próximas y recientes del cliente de esta conversación (fecha, hora, servicio y estado).",
    },
    inputs: { customer_id: inId("Cliente") },
  },
  "vendix.customer.balance": {
    label: "Consultar saldo pendiente del cliente del chat",
    module: "Cartera",
    permission: "store:accounts_receivable:read",
    idempotency: "replay_safe",
    category: "receivables",
    description: "Devuelve cuánto debe el cliente del chat y sus cuentas por cobrar abiertas.",
    icon: "wallet",
    kind: "read",
    scope: "conversation_customer",
    node: false,
    ai: {
      description:
        "Consulta cuánto debe el cliente de esta conversación: total pendiente y cuentas por cobrar abiertas con su vencimiento.",
    },
    inputs: { customer_id: inId("Cliente") },
  },
  /** P3.3: issues the electronic invoice of a sale to the DIAN (Vendix module). */
  "vendix.invoice.emit_order": {
    label: "Emitir factura electrónica DIAN de una venta",
    module: "Facturación",
    permission: "invoicing:write",
    idempotency: "at_most_once",
    category: "invoicing",
    description: "Factura una venta y la emite a la DIAN.",
    icon: "file-check",
    kind: "write",
    inputs: { order_id: inId("Venta") },
  },
  /**
   * P4.1: issues a document from a published template with the request data
   * (rendered in the queue) and files it in the dossier. `requirement_key`
   * ties it to an `issued_document` requirement of the current stage.
   */
  "vendix.document.issue": {
    label: "Emitir documento desde plantilla",
    module: "Documentos",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "documents",
    description: "Genera un documento desde una plantilla de la tienda.",
    icon: "file-plus",
    kind: "write",
    inputs: {
      template_key: inText("Plantilla (clave)", true),
      title: inText("Título del documento"),
      requirement_key: inText("Requisito que cumple (clave)"),
    },
  },
  /**
   * P4.2: sends the latest issued document of `document_key` (an
   * `issued_document` requirement of the request) to sign with a link and an
   * OTP by email or WhatsApp.
   */
  "vendix.document.request_signature": {
    label: "Enviar documento a firmar",
    module: "Documentos",
    permission: "store:workflows:manage",
    idempotency: "at_most_once",
    category: "documents",
    description: "Pide la firma de un documento.",
    icon: "file-signature",
    kind: "write",
    inputs: {
      document_key: inText("Documento (clave del requisito)", true),
      signer_name: inText("Nombre del firmante", true),
      signer_document: inText("Documento del firmante"),
      signer_email: inText("Correo del firmante"),
      signer_phone: inText("Celular del firmante (con indicativo)"),
      role_label: inText("Rol del firmante"),
      method: {
        label: "Código por",
        type: "enum",
        required: true,
        values: ["email", "whatsapp"],
      },
    },
  },
} as const satisfies Record<string, WorkflowActionSpec>;

/** Actions the engine writes to the outbox instead of running inline. */
export type WorkflowVendixActionName = keyof typeof WORKFLOW_ACTION_CATALOG;

export const WORKFLOW_VENDIX_ACTIONS = Object.keys(
  WORKFLOW_ACTION_CATALOG,
) as readonly WorkflowVendixActionName[];

export const WORKFLOW_ACTIONS = [
  "notify",
  "set_field",
  ...WORKFLOW_VENDIX_ACTIONS,
] as const;

/** Required and optional `map` keys of each Vendix action (from the registry). */
export const WORKFLOW_VENDIX_ACTION_MAP_KEYS = Object.fromEntries(
  WORKFLOW_VENDIX_ACTIONS.map((name) => {
    const inputs = WORKFLOW_ACTION_CATALOG[name].inputs as Record<
      string,
      WorkflowActionInputSpec
    >;
    const keys = Object.keys(inputs);
    return [
      name,
      {
        required: keys.filter((k) => inputs[k].required === true),
        optional: keys.filter((k) => inputs[k].required !== true),
      },
    ];
  }),
) as unknown as Record<
  WorkflowVendixActionName,
  { required: readonly string[]; optional: readonly string[] }
>;

/**
 * Release #1900 · how each input the AI may fill in «Responder con IA» is kept
 * to the customer of THAT chat. The server enforces it on every call, on a
 * retry and when a person approves (`chat-customer.guard.ts`).
 *
 * - `booking` … `opportunity`: a record that must belong to the chat customer.
 * - `customer_email` / `customer_phone`: a recipient; only the chat customer's.
 * - `own_data`: filters a search already limited to the chat customer.
 * - `request`: names something of this same request.
 * - `store`: the store's catalog or settings, nobody's personal data.
 * - `new_value`: identifying data being saved, never used to look anyone up;
 *   the AI is not told why it failed (it would reveal who already exists).
 * - `server`: never offered to the AI nor taken from it.
 * - `free`: plain text or amounts; never identifies a stored record.
 */
export const WORKFLOW_CHAT_GUARDS = [
  "booking",
  "order",
  "invoice",
  "quotation",
  "receivable",
  "opportunity",
  "customer_email",
  "customer_phone",
  "own_data",
  "request",
  "store",
  "new_value",
  "server",
  "free",
] as const;
export type WorkflowChatGuard = (typeof WORKFLOW_CHAT_GUARDS)[number];

/** Input types that can carry an identifier: each one needs its guard. */
const CHAT_GUARDED_TYPES: readonly WorkflowValueType[] = ["id", "text", "int", "number"];

const ENVIA_CHAT_GUARDS: Readonly<Record<keyof typeof ENVIA_INPUTS, WorkflowChatGuard>> = {
  carrier: "store",
  service: "store",
  origin_name: "free",
  origin_phone: "free",
  origin_street: "free",
  origin_city: "free",
  origin_state: "free",
  origin_postal_code: "free",
  destination_name: "free",
  destination_phone: "free",
  destination_email: "free",
  destination_street: "free",
  destination_city: "free",
  destination_state: "free",
  destination_postal_code: "free",
  weight_kg: "free",
  length_cm: "free",
  width_cm: "free",
  height_cm: "free",
  declared_value: "free",
  content: "free",
  environment: "store",
  credential: "store",
};

/**
 * Guard of every input of the actions offered in «Responder con IA», except
 * `scope_input` (the server fills it with the chat customer). A new action
 * without its guards here is not offered in the chat and fails
 * `workflow-chat-guards.spec.ts`.
 */
export const WORKFLOW_CHAT_INPUT_GUARDS: Partial<
  Record<WorkflowVendixActionName, Readonly<Record<string, WorkflowChatGuard>>>
> = {
  "vendix.customer.create": {
    first_name: "free",
    last_name: "free",
    email: "new_value",
    phone: "new_value",
    document_type: "free",
    document_number: "new_value",
  },
  "vendix.customer.update": { first_name: "free", last_name: "free", phone: "new_value" },
  "vendix.customer.add_tag": { tag_id: "store" },
  "vendix.expense.create": { category_id: "store", description: "free" },
  "vendix.invoice.create_from_order": { order_id: "order" },
  "vendix.invoice.emit_order": { order_id: "order" },
  "vendix.credit_note.create": { invoice_id: "invoice", reason: "free" },
  "vendix.order.register_payment": {
    order_id: "order",
    store_payment_method_id: "store",
    reference: "free",
  },
  "vendix.order.change_status": { order_id: "order", reason: "free" },
  "vendix.booking.confirm": { booking_id: "booking" },
  "vendix.booking.create": {
    product_id: "store",
    start_time: "free",
    end_time: "free",
    provider_id: "store",
    product_variant_id: "store",
    notes: "free",
  },
  "vendix.order.create": {
    product_id: "store",
    quantity: "free",
    product_variant_id: "store",
    notes: "free",
    items: "store",
    contact_name: "free",
    contact_phone: "free",
    delivery_address: "free",
    payment_method: "free",
  },
  "vendix.receivable.register_payment": {
    receivable_id: "receivable",
    payment_method: "free",
    reference: "free",
  },
  "vendix.crm_task.create": { title: "free", description: "free", due_in_days: "free" },
  "vendix.product.find": { search: "store", category_id: "store", limit: "free" },
  "vendix.order.find": { search: "own_data", limit: "free" },
  "vendix.inventory.get_stock": {
    product_id: "store",
    product_variant_id: "store",
    location_id: "store",
  },
  "vendix.customer.add_note": { body: "free" },
  "vendix.customer.assign_owner": { owner_user_id: "store" },
  "vendix.crm_opportunity.create": {
    title: "free",
    pipeline_id: "store",
    stage_id: "store",
    owner_user_id: "store",
  },
  "vendix.crm_opportunity.move": {
    opportunity_id: "opportunity",
    stage_id: "store",
    lost_reason: "free",
  },
  "vendix.segment.add_member": { segment_id: "store" },
  "vendix.quotation.create": {
    product_id: "store",
    quantity: "free",
    product_variant_id: "store",
    notes: "free",
    items: "store",
    contact_name: "free",
    contact_phone: "free",
  },
  "vendix.quotation.convert_to_order": { quotation_id: "quotation" },
  "vendix.order.apply_coupon": { order_id: "order", coupon_code: "store" },
  "vendix.payment_link.create": { name: "free", description: "free", order_id: "order" },
  "vendix.booking.cancel": { booking_id: "booking" },
  "vendix.booking.reschedule": {
    booking_id: "booking",
    start_time: "free",
    end_time: "free",
    provider_id: "store",
  },
  "vendix.google_sheets.append_row": { values: "free", sheet: "store", credential: "store" },
  "vendix.email_api.send": {
    from: "store",
    to: "customer_email",
    subject: "free",
    body: "free",
    credential: "store",
  },
  "vendix.smtp.send": {
    credential: "store",
    smtp_user: "store",
    from: "store",
    to: "customer_email",
    subject: "free",
    body: "free",
    smtp_port: "store",
  },
  "vendix.alegra.create_contact": {
    name: "free",
    identification: "new_value",
    email: "new_value",
    phone: "new_value",
    address: "free",
    city: "free",
    credential: "store",
  },
  "vendix.envia.quote": ENVIA_CHAT_GUARDS,
  "vendix.envia.create_guide": ENVIA_CHAT_GUARDS,
  "vendix.mercadopago.payment_link": {
    title: "free",
    reference: "server",
    payer_email: "server",
    credential: "store",
  },
  "vendix.email.send": { to: "customer_email", subject: "free", body: "free" },
  "vendix.whatsapp.send": {
    to: "customer_phone",
    template: "store",
    language: "store",
    params: "free",
  },
  "vendix.whatsapp.reply_template": { template: "store", language: "store", values: "free" },
  "vendix.whatsapp.handoff": { summary: "free", customer_message: "free" },
  "vendix.whatsapp.end_turn": { minutes: "free" },
  "vendix.catalog.search_products": { query: "store", limit: "free" },
  "vendix.customer.orders_status": { order_number: "own_data" },
  "vendix.document.issue": { template_key: "store", title: "free", requirement_key: "request" },
  "vendix.document.request_signature": {
    document_key: "request",
    signer_name: "free",
    signer_document: "free",
    signer_email: "customer_email",
    signer_phone: "customer_phone",
    role_label: "free",
  },
};

/**
 * Inputs of an action that could carry an identifier and declare no guard
 * for the chat (`id` inputs cannot be declared `free` nor `new_value`).
 */
export function inputsWithoutChatGuard(
  inputs: Record<string, WorkflowActionInputSpec>,
  guards: Readonly<Record<string, WorkflowChatGuard>>,
  scopeInput: string | null,
): string[] {
  return Object.entries(inputs)
    .filter(([key, input]) => {
      if (key === scopeInput || !CHAT_GUARDED_TYPES.includes(input.type)) return false;
      const guard = guards[key];
      return !guard || (input.type === "id" && (guard === "free" || guard === "new_value"));
    })
    .map(([key]) => key);
}

/** Category of an entry that declares none, from its module (new entries). */
const CAPABILITY_CATEGORY_BY_MODULE: Record<string, WorkflowCapabilityCategory> = {
  Clientes: "crm",
  CRM: "crm",
  Proveedores: "purchasing",
  Compras: "purchasing",
  Empleados: "people",
  Nómina: "people",
  Gastos: "accounting",
  Contabilidad: "accounting",
  Cartera: "receivables",
  Pagos: "sales",
  Ventas: "sales",
  Inventario: "inventory",
  Facturación: "invoicing",
  Reservas: "bookings",
  Restaurante: "restaurant",
  Conectores: "communication",
  Comunicación: "communication",
  Documentos: "documents",
  Integraciones: "integrations",
};

/**
 * QUI-1225: one capability of the unique catalog, resolved with its defaults.
 * The SAME entry is a canvas node (a step action) and, when `ai.enabled`, a
 * tool of the AI step, with the same permission, inputs and idempotency.
 */
export interface WorkflowCapability {
  key: WorkflowVendixActionName;
  label: string;
  description: string;
  module: string;
  category: WorkflowCapabilityCategory;
  icon: string;
  kind: WorkflowCapabilityKind;
  scope: WorkflowCapabilityScope;
  /** Input that receives the conversation's customer id (scope `conversation_customer`). */
  scope_input: string | null;
  permission: string;
  idempotency: WorkflowActionIdempotency;
  plan_feature: string | null;
  inputs: Record<string, WorkflowActionInputSpec>;
  /** QUI-1547: inputs only the AI of a chat fills. */
  chat_inputs: Record<string, WorkflowChatInputSpec>;
  /** QUI-1547: it also runs in a chat without a linked customer. */
  scope_optional: boolean;
  /** `conversation`: also offered in «Responder con IA» (a chat with a customer). */
  ai: {
    enabled: boolean;
    conversation: boolean;
    /** True when the tool is only valid in «Responder con IA» (`ai_agent`). */
    conversation_only: boolean;
    /** How each input is kept to the chat customer (WORKFLOW_CHAT_INPUT_GUARDS). */
    chat_guards: Readonly<Record<string, WorkflowChatGuard>>;
    tool_name: string;
    description: string;
  };
  /** QUI-1215: usable as a canvas node (false = AI tool only). */
  node: boolean;
}

/**
 * Stable tool name of a capability (`vendix.expense.create` →
 * `expense__create`): letters, digits and "_" only, as providers require.
 */
export function capabilityToolName(key: string): string {
  return key.replace(/^vendix\./, "").replace(/\./g, "__").replace(/[^a-zA-Z0-9_]/g, "_");
}

/**
 * Resolved capability of a registry entry, or null for an unknown key. An
 * entry without the QUI-1225 fields still appears in the library and as an
 * AI tool (category from its module, kind `write`), so a new action needs no
 * extra work to be both a node and a tool. An input of type `assignee` that
 * is required keeps it a node only (the AI cannot build an assignee).
 */
export function workflowCapability(key: string): WorkflowCapability | null {
  if (!Object.prototype.hasOwnProperty.call(WORKFLOW_ACTION_CATALOG, key)) return null;
  const name = key as WorkflowVendixActionName;
  const spec = WORKFLOW_ACTION_CATALOG[name] as WorkflowActionSpec;
  const inputs = spec.inputs as Record<string, WorkflowActionInputSpec>;
  const chatInputs = spec.chat_inputs ?? {};
  const description = spec.description ?? spec.label;
  const scope = spec.scope ?? "store";
  const scopeInput = scope === "conversation_customer" ? spec.scope_input ?? "customer_id" : null;
  const chatGuards = WORKFLOW_CHAT_INPUT_GUARDS[name] ?? {};
  const needsAssignee = Object.values(inputs).some(
    (i) => i.type === "assignee" && i.required === true,
  );
  return {
    key: name,
    label: spec.label,
    description,
    module: spec.module,
    category: spec.category ?? CAPABILITY_CATEGORY_BY_MODULE[spec.module] ?? "integrations",
    icon: spec.icon ?? "zap",
    kind: spec.kind ?? "write",
    scope,
    scope_input: scopeInput,
    permission: spec.permission,
    idempotency: spec.idempotency,
    plan_feature: spec.plan_feature ?? null,
    inputs,
    chat_inputs: chatInputs,
    scope_optional: spec.scope_optional === true,
    ai: {
      enabled: spec.ai?.enabled !== false && !needsAssignee,
      conversation:
        spec.ai?.conversation !== false &&
        inputsWithoutChatGuard({ ...inputs, ...chatInputs }, chatGuards, scopeInput).length === 0,
      conversation_only: spec.ai?.conversation_only === true,
      chat_guards: chatGuards,
      tool_name: capabilityToolName(name),
      description: spec.ai?.description ?? description,
    },
    node: spec.node !== false,
  };
}

/** Every capability of the registry, resolved (library and AI tools). */
export const WORKFLOW_CAPABILITIES: readonly WorkflowCapability[] =
  WORKFLOW_VENDIX_ACTIONS.map((k) => workflowCapability(k) as WorkflowCapability);

/** Capabilities the AI step may offer as tools. */
export const WORKFLOW_AI_TOOL_CAPABILITIES: readonly WorkflowCapability[] =
  WORKFLOW_CAPABILITIES.filter((c) => c.ai.enabled);

/** Capability behind a tool name, when it is an AI tool. */
export function capabilityOfToolName(toolName: string): WorkflowCapability | null {
  return WORKFLOW_AI_TOOL_CAPABILITIES.find((c) => c.ai.tool_name === toolName) ?? null;
}

/** QUI-1225 (P4 A): form field type that captures each input type. */
const CAPABILITY_FIELD_TYPE: Partial<Record<WorkflowValueType, WorkflowFieldType>> = {
  id: "number",
  int: "number",
  number: "number",
  money: "money",
  text: "text",
  date: "date",
  boolean: "boolean",
  enum: "select",
};

/**
 * QUI-1225 (Rafael P4 A): the step form fields generated from a capability's
 * inputs (one per input, same key, label and required mark), so a library
 * node is a form that feeds its action. `assignee` inputs are configured on
 * the action itself and get no field. Empty for an unknown key.
 */
export function capabilityFormFields(key: string): WorkflowFieldDef[] {
  const capability = workflowCapability(key);
  if (!capability) return [];
  const fields: WorkflowFieldDef[] = [];
  for (const [inputKey, input] of Object.entries(capability.inputs)) {
    const type = CAPABILITY_FIELD_TYPE[input.type];
    if (!type) continue;
    fields.push({
      key: inputKey,
      type,
      label: input.label,
      ...(input.required === true && { required: true }),
      ...(input.type === "id" && { help: "Número (id) del registro en Vendix." }),
      ...(type === "select" && {
        options: (input.values ?? []).map((value) => ({ value, label: value })),
      }),
    });
  }
  return fields;
}

/**
 * `map` of a Vendix action: a literal (string, number, boolean) or a string
 * with `{{tokens}}` of the closed catalog (`{{fields.<field>}}` and
 * WORKFLOW_INSTANCE_TOKENS); an `assignee` input is an assignee definition.
 */
export type WorkflowActionMapValue =
  | string
  | number
  | boolean
  | WorkflowAssigneeDef;

export type WorkflowActionDef =
  | { action: "notify"; to: WorkflowAssigneeDef; message: string }
  | {
      action: "set_field";
      field: string;
      value: string | number | boolean | null;
    }
  | {
      action: WorkflowVendixActionName;
      map: Record<string, WorkflowActionMapValue>;
      on_error?: WorkflowActionErrorPolicy;
      /**
       * P3.2 / QUI-1225 (F3): actions with an output kind only. Declared
       * field ← path of what the action produced (WORKFLOW_ACTION_OUTPUT_PATHS).
       */
      output?: Record<string, string>;
    };

/** P3.2: response paths an HTTP node may map to fields. */
export const WORKFLOW_HTTP_OUTPUT_PATH =
  /^(status|body|body(\.[A-Za-z0-9_-]{1,60}){1,8}|headers\.[a-z0-9-]{1,60})$/;

/** P3.2: `{{secrets.<NAME>}}`; names are upper snake case. */
export const WORKFLOW_SECRET_NAME_PATTERN = /^[A-Z][A-Z0-9_]{0,59}$/;

/** P3.2: inputs of the HTTP node that may carry `{{secrets.<NAME>}}`. */
export const WORKFLOW_SECRET_INPUTS: Partial<
  Record<WorkflowVendixActionName, readonly string[]>
> = {
  "vendix.http.request": ["url", "headers", "body"],
  "vendix.webhook.send": ["url", "body"],
};

/**
 * QUI-1225 (F3): response paths per output kind (`http` keeps P3.2). A
 * `records` row column is lower snake case.
 */
export const WORKFLOW_ACTION_OUTPUT_PATHS: Record<WorkflowActionOutputKind, RegExp> = {
  http: WORKFLOW_HTTP_OUTPUT_PATH,
  records: /^(count|ids|items|first\.[a-z][a-z0-9_]{0,59})$/,
  stock: /^(available|on_hand|reserved)$/,
  payment_link: /^(url|id)$/,
  payment_status: /^(status|paid|amount|transaction_id)$/,
  external_record: /^(id|number|total)$/,
  shipping_quote: /^(price|carrier|service|days)$/,
  shipping_guide: /^(tracking_number|tracking_url|label_url|price|carrier)$/,
};

/** Output kind of an action, or null when it saves nothing into fields. */
export function workflowActionOutputKind(name: string): WorkflowActionOutputKind | null {
  if (!Object.prototype.hasOwnProperty.call(WORKFLOW_ACTION_CATALOG, name)) return null;
  return (WORKFLOW_ACTION_CATALOG[name as WorkflowVendixActionName] as WorkflowActionSpec).output ?? null;
}

/**
 * QUI-1225 (F4, Rafael 24A): kinds of a stored store credential. `secret` is
 * the P3.2 value used as `{{secrets.NAME}}`; `api_key` is also placed by the
 * engine itself (header, Bearer or query) and only toward `allowed_host`.
 */
export const WORKFLOW_SECRET_KINDS = ["secret", "api_key"] as const;
export type WorkflowSecretKind = (typeof WORKFLOW_SECRET_KINDS)[number];

export const WORKFLOW_API_KEY_PLACEMENTS = ["header", "bearer", "query"] as const;
export type WorkflowApiKeyPlacement = (typeof WORKFLOW_API_KEY_PLACEMENTS)[number];

/** `meta` of an `api_key` credential (never the value). */
export interface WorkflowApiKeyMeta {
  placement: WorkflowApiKeyPlacement;
  /** Header name (`header`) or query parameter (`query`); `bearer` uses Authorization. */
  param_name?: string;
  /** Host the key may be sent to (exact, or a subdomain of it). */
  allowed_host: string;
}

/** Header or query parameter name of an API key. */
export const WORKFLOW_API_KEY_PARAM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** Allowed host of an API key: a public DNS name (no scheme, port or path). */
export const WORKFLOW_ALLOWED_HOST_PATTERN =
  /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Shortest API key accepted: shorter values could not be masked reliably. */
export const WORKFLOW_API_KEY_MIN_LENGTH = 8;

/**
 * Shared domains where anyone gets a subdomain (public suffixes and hosting
 * platforms): as allowed host, the "or a subdomain" rule would send the key
 * to any tenant of them. Not exhaustive; the editor also explains the rule.
 */
export const WORKFLOW_SHARED_HOST_SUFFIXES: readonly string[] = [
  "com.co", "net.co", "org.co", "edu.co", "gov.co", "co.uk", "com.mx", "com.ar",
  "com.br", "com.pe", "com.ec", "com.ve", "github.io", "gitlab.io", "pages.dev",
  "workers.dev", "vercel.app", "netlify.app", "herokuapp.com", "web.app",
  "firebaseapp.com", "appspot.com", "azurewebsites.net", "cloudfront.net",
  "amazonaws.com", "onrender.com", "fly.dev", "ngrok.io", "ngrok-free.app",
  "blogspot.com", "wordpress.com", "glitch.me", "repl.co",
];

/** True when `host` is one of the shared domains (only an exact match). */
export function isSharedHostSuffix(host: string): boolean {
  return WORKFLOW_SHARED_HOST_SUFFIXES.includes(host.trim().toLowerCase());
}

/** How a connector reaches the outside (what its connection page shows). */
export type WorkflowConnectionKind =
  | "none"
  | "secrets"
  | "inbound_webhook"
  | "mailbox"
  | "whatsapp_channel"
  | "dian"
  /** QUI-1225 (F6): an API key of Integraciones → Secretos for the service's domain. */
  | "api_key"
  /** QUI-1225 (F6): a payment method configured in Conectores → Pagos (Wompi). */
  | "payment_method";

/** Pluggable connector (P3.3, R6): schema = its actions and triggers. */
export interface WorkflowConnectorSpec {
  label: string;
  description: string;
  connection: WorkflowConnectionKind;
  actions: readonly WorkflowVendixActionName[];
  triggers: readonly string[];
}

/**
 * Connector registry (P3.3, R6). A connector groups actions of the registry
 * (same outbox, permission, idempotency and error policy) and trigger kinds;
 * each has its connection page and its test. Declaring an action or trigger
 * here without an executor fails the connector spec (R1).
 */
export const WORKFLOW_CONNECTOR_CATALOG = {
  http: {
    label: "HTTP genérico",
    description:
      "Consulta o envía datos a cualquier servicio con una URL pública, con secretos guardados por tienda.",
    connection: "secrets",
    actions: ["vendix.http.request"],
    triggers: [],
  },
  outbound_webhook: {
    label: "Webhook de salida",
    description:
      "Avisa a otro sistema con un POST firmado (HMAC) cuando el flujo llega a este paso.",
    connection: "secrets",
    actions: ["vendix.webhook.send"],
    triggers: [],
  },
  inbound_webhook: {
    label: "Webhook de entrada",
    description:
      "Otro sistema inicia una solicitud con una llamada firmada (HMAC) a la URL del flujo.",
    connection: "inbound_webhook",
    actions: [],
    triggers: ["webhook"],
  },
  email_out: {
    label: "Correo saliente",
    description: "Envía correos con plantilla y variables de la solicitud.",
    connection: "none",
    actions: ["vendix.email.send", "vendix.email.send_template"],
    triggers: [],
  },
  email_in: {
    label: "Correo entrante",
    description:
      "Un correo al buzón del flujo crea una solicitud y guarda sus adjuntos en el expediente.",
    connection: "mailbox",
    actions: [],
    triggers: ["email"],
  },
  whatsapp: {
    label: "WhatsApp",
    description: "Envía plantillas aprobadas por el canal de WhatsApp conectado de la tienda.",
    connection: "whatsapp_channel",
    actions: ["vendix.whatsapp.send", "vendix.whatsapp.send_template"],
    triggers: [],
  },
  dian: {
    label: "Facturación DIAN",
    description: "Emite la factura electrónica de una venta con el módulo de facturación de Vendix.",
    connection: "dian",
    actions: ["vendix.invoice.emit_order"],
    triggers: [],
  },
  // ---- QUI-1225 (F6): first batch of external connectors (Rafael 13-dic) ----
  wompi: {
    label: "Wompi",
    description:
      "Genera links de pago y consulta si un pago ya entró, con la cuenta de Wompi configurada en Conectores → Pagos.",
    connection: "payment_method",
    actions: ["vendix.payment_link.create", "vendix.wompi.payment_status"],
    triggers: [],
  },
  telegram: {
    label: "Telegram",
    description:
      "Avisa al dueño o al equipo con el bot de Telegram de la tienda (token de BotFather guardado como API key).",
    connection: "api_key",
    actions: ["vendix.telegram.send_message"],
    triggers: [],
  },
  google_sheets: {
    label: "Google Sheets",
    description:
      "Agrega filas a una hoja de cálculo de la tienda mediante un Apps Script publicado por el dueño.",
    connection: "api_key",
    actions: ["vendix.google_sheets.append_row"],
    triggers: [],
  },
  email_api: {
    label: "Resend / SendGrid",
    description:
      "Envía correos desde el dominio de la tienda con su propia cuenta de Resend o SendGrid.",
    connection: "api_key",
    actions: ["vendix.email_api.send"],
    triggers: [],
  },
  smtp: {
    label: "SMTP",
    description: "Envía correos desde el buzón de la tienda con su propio servidor SMTP.",
    connection: "api_key",
    actions: ["vendix.smtp.send"],
    triggers: [],
  },
  // ---- QUI-1225 (F6): second batch (Rafael 13-dic: Alegra, Envía, Mercado Pago) ----
  alegra: {
    label: "Alegra",
    description:
      "Crea terceros y facturas en la contabilidad de Alegra de la tienda (correo y token de su API).",
    connection: "api_key",
    actions: ["vendix.alegra.create_contact", "vendix.alegra.create_invoice"],
    triggers: [],
  },
  envia: {
    label: "Envía",
    description:
      "Cotiza envíos y crea guías con varias transportadoras desde la cuenta de Envía (envia.com) de la tienda.",
    connection: "api_key",
    actions: ["vendix.envia.quote", "vendix.envia.create_guide"],
    triggers: [],
  },
  mercadopago: {
    label: "Mercado Pago",
    description:
      "Genera links de pago y consulta si un pago ya entró, con el access token de la cuenta de Mercado Pago de la tienda.",
    connection: "api_key",
    actions: ["vendix.mercadopago.payment_link", "vendix.mercadopago.payment_status"],
    triggers: [],
  },
} as const satisfies Record<string, WorkflowConnectorSpec>;

export type WorkflowConnectorKey = keyof typeof WORKFLOW_CONNECTOR_CATALOG;

/** P2.6: every hook point of a stage, in the order they run. */
export const WORKFLOW_HOOK_POINTS = [
  "on_submit",
  "on_complete",
  "on_exit",
  "on_enter",
] as const;
export type WorkflowHookPoint = (typeof WORKFLOW_HOOK_POINTS)[number];

/**
 * Tokens usable in action maps: `{{fields.<declared field>}}` plus these.
 * `instance.subject_id` is the id of the record the request is about (the
 * gated purchase order, the customer of the event…), empty when there is none.
 */
export const WORKFLOW_INSTANCE_TOKENS: readonly string[] = [
  "instance.reference",
  "instance.title",
  "instance.subject_id",
];

/** Declarative entry of the governable operations (approval gate, P1.3). */
export interface WorkflowGateOperationSpec {
  label: string;
  module: string;
  /** What `min_amount` is compared with. */
  amount_label: string;
  /**
   * `hold`: the record exists and the operation waits (approve a purchase
   * order); a rejection voids the record. `defer`: nothing is created until
   * the request is approved, then the operation runs as the requester.
   */
  mode: "hold" | "defer";
  subject: WorkflowSubjectType;
  tokens: readonly WorkflowCatalogToken[];
}

/**
 * Governable operations (P1.3). A definition with `governs` holds the
 * operation while its request is open; the domain service enforces it, so no
 * route (UI, API, AI, another flow) can run a pending operation.
 */
export const WORKFLOW_GATE_OPERATIONS = {
  "purchase_order.approve": {
    label: "Compras: aprobar orden de compra",
    module: "Compras",
    amount_label: "Total de la orden",
    mode: "hold",
    subject: "purchase_order",
    tokens: [
      tok("purchase_order_id", "Id de la orden de compra", "id"),
      tok("order_number", "Número de la orden"),
      tok("supplier_id", "Id del proveedor", "id"),
      tok("supplier_name", "Proveedor"),
      tok("total_amount", "Total", "money"),
      tok("products", "Productos"),
      tok("requested_by", "Solicitado por"),
    ],
  },
  "expense.approve": {
    label: "Gastos: aprobar gasto",
    module: "Gastos",
    amount_label: "Monto del gasto",
    mode: "hold",
    subject: "expense",
    tokens: [
      tok("expense_id", "Id del gasto", "id"),
      tok("amount", "Monto", "money"),
      tok("category_name", "Categoría"),
      tok("description", "Descripción"),
      tok("requested_by", "Solicitado por"),
    ],
  },
  "inventory_adjustment.create": {
    label: "Inventario: ajuste de inventario",
    module: "Inventario",
    amount_label: "Unidades ajustadas (valor absoluto)",
    mode: "defer",
    subject: "none",
    tokens: [
      tok("product_id", "Id del producto", "id"),
      tok("product_name", "Producto"),
      tok("location_id", "Id de la bodega", "id"),
      tok("quantity_change", "Cambio de cantidad", "number"),
      tok("quantity_after", "Cantidad final", "number"),
      tok("adjustment_type", "Tipo de ajuste"),
      tok("reason", "Motivo"),
      tok("requested_by", "Solicitado por"),
    ],
  },
  "credit_note.create": {
    label: "Facturación: nota crédito",
    module: "Facturación",
    amount_label: "Total de la nota",
    mode: "defer",
    subject: "invoice",
    tokens: [
      tok("invoice_id", "Id de la factura", "id"),
      tok("invoice_number", "Número de la factura"),
      tok("total_amount", "Total de la nota", "money"),
      tok("reason", "Motivo"),
      tok("requested_by", "Solicitado por"),
    ],
  },
  "invoice.void": {
    label: "Facturación: anular factura",
    module: "Facturación",
    amount_label: "Total de la factura",
    mode: "defer",
    subject: "invoice",
    tokens: [
      tok("invoice_id", "Id de la factura", "id"),
      tok("invoice_number", "Número de la factura"),
      tok("total_amount", "Total", "money"),
      tok("reason", "Motivo"),
      tok("requested_by", "Solicitado por"),
    ],
  },
  "order.discount": {
    label: "Ventas: descuento sobre el umbral",
    module: "Ventas",
    amount_label: "Valor del descuento",
    mode: "defer",
    subject: "order",
    tokens: [
      tok("order_id", "Id de la venta", "id"),
      tok("order_number", "Número de la venta"),
      tok("discount_amount", "Descuento", "money"),
      tok("grand_total", "Total", "money"),
      tok("requested_by", "Solicitado por"),
    ],
  },
  "supplier_payment.register": {
    label: "Pagos: pago a proveedor",
    module: "Pagos",
    amount_label: "Monto del pago",
    mode: "defer",
    subject: "purchase_order",
    tokens: [
      tok("purchase_order_id", "Id de la orden de compra", "id"),
      tok("payable_id", "Id de la cuenta por pagar", "id"),
      tok("supplier_id", "Id del proveedor", "id"),
      tok("amount", "Monto", "money"),
      tok("payment_method", "Medio de pago"),
      tok("requested_by", "Solicitado por"),
    ],
  },
  "payroll_run.approve": {
    label: "Nómina: aprobar liquidación de nómina",
    module: "Nómina",
    amount_label: "Neto de la nómina",
    mode: "hold",
    subject: "payroll_run",
    tokens: [
      tok("payroll_run_id", "Id de la nómina", "id"),
      tok("payroll_number", "Número de la nómina"),
      tok("total_net", "Neto a pagar", "money"),
      tok("period_start", "Inicio del periodo", "date"),
      tok("period_end", "Fin del periodo", "date"),
      tok("requested_by", "Solicitado por"),
    ],
  },
} as const satisfies Record<string, WorkflowGateOperationSpec>;

export type WorkflowGateOperation = keyof typeof WORKFLOW_GATE_OPERATIONS;

export const WORKFLOW_GATE_OPERATION_KEYS = Object.keys(
  WORKFLOW_GATE_OPERATIONS,
) as readonly WorkflowGateOperation[];

/** `{{event.<key>}}` tokens of a governed operation. */
export function gateOperationTokens(op: WorkflowGateOperation): string[] {
  return (
    WORKFLOW_GATE_OPERATIONS[op].tokens as readonly WorkflowCatalogToken[]
  ).map((t) => t.key);
}

/**
 * "This flow governs: <operation> from <min_amount>". The request starts as
 * actor `system` with `map` filling declared fields from `{{event.<key>}}`
 * tokens of the operation; an end stage `completed` releases the operation,
 * `rejected` voids it (hold) or drops it (defer).
 */
export interface WorkflowGovernsDef {
  operation: WorkflowGateOperation;
  /** Operations with an amount below this are not held. Default 0. */
  min_amount?: number;
  map?: Record<string, string>;
}

/** P3.4: one page of a multi-step form. */
export interface WorkflowFormStepDef {
  title: string;
  fields: string[];
}

export interface WorkflowStageDef {
  key: string;
  name: string;
  type: WorkflowStageType;
  description?: string;
  start?: boolean;
  /**
   * P5.1: position of the stage on the editor canvas (pixels, 0..20000).
   * Presentation only: the engine ignores it.
   */
  ui?: { x: number; y: number };
  /** End stages only (required there). */
  outcome?: WorkflowEndOutcome;
  assignee?: WorkflowAssigneeDef;
  quorum?: WorkflowQuorumDef;
  /**
   * `steps` (P3.4, start stage of a public form): the form split in pages;
   * together they list exactly `fields`, each field once, in order.
   */
  form?: { fields: string[]; steps?: WorkflowFormStepDef[] };
  requirements?: WorkflowRequirementDef[];
  transitions?: WorkflowTransitionDef[];
  due?: WorkflowDueDef;
  /** Runs when the request enters the stage. */
  on_enter?: WorkflowActionDef[];
  /** P2.6: runs when a person submits the stage (outcome submit / approve). */
  on_submit?: WorkflowActionDef[];
  /** P2.6: runs when the stage resolves, whatever the outcome. */
  on_complete?: WorkflowActionDef[];
  /** Runs when the request leaves the stage (not on a forced move). */
  on_exit?: WorkflowActionDef[];
  /** P2.5 */
  guards?: WorkflowGuardDef[];
  /** P2.1: `parallel` stages only (required there). */
  parallel?: WorkflowParallelDef;
  /** P2.2: `subflow` stages only (required there). */
  subflow?: WorkflowSubflowDef;
  /** P2.3: `wait` stages only (required there). */
  wait?: WorkflowWaitDef;
  /** P2.4: `loop` stages only (required there). */
  loop?: WorkflowLoopDef;
  /** P6.1: `ai` stages only (required there). */
  ai?: WorkflowAiDef;
  /** QUI-1215: `ai_agent` stages only (required there). */
  agent?: WorkflowAgentDef;
}

/**
 * QUI-1258: what every trigger has as a node of the canvas. All optional: a
 * flow saved before them reads the same (`to` absent = the start stage).
 */
export interface WorkflowTriggerNodeDef {
  /** Identity of the node in the editor, unique in the flow. */
  id?: string;
  /** Position on the canvas (pixels, 0..20000). The engine ignores it. */
  ui?: { x: number; y: number };
  /**
   * Stage where the requests of this trigger enter; absent = the start stage.
   * Never on `public_form` (its form is the one of the start stage).
   */
  to?: string;
}

/** QUI-1258: default window of the anti-duplicates rule in a new flow. */
export const WORKFLOW_DEFAULT_NO_REPEAT_HOURS = 24;

/**
 * QUI-1258: how requests enter the flow. Its presence also says that
 * `triggers` is the complete list of ways in: a person can only start the
 * flow when it has the `manual` trigger. A flow saved before it has no
 * `entry`: it keeps its manual start and no anti-duplicates rule.
 */
export interface WorkflowEntryDef {
  /**
   * The same customer or record (`once_per` of each trigger) does not enter
   * again within these hours, whatever the trigger. 0 = off.
   */
  no_repeat_hours: number;
}

export type WorkflowTriggerDef = WorkflowTriggerNodeDef & WorkflowTriggerKindDef;

export type WorkflowTriggerKindDef =
  | { kind: "manual" }
  /** Public form by link: `stage`, when present, must be the start stage. */
  | { kind: "public_form"; stage?: string }
  /**
   * A business event starts the flow as actor `system`. `map` fills declared
   * fields from `{{event.<path>}}` tokens (or literals). The start form is not
   * auto-submitted, so the start stage cannot be assigned to the `initiator`.
   */
  | {
      kind: "event";
      event: WorkflowTriggerEvent;
      map?: Record<string, string>;
      /** QUI-1215: `whatsapp.message_received` only (chat filters and silence). */
      whatsapp?: WorkflowWhatsappTriggerDef;
    }
  /**
   * P2.10: starts the flow as actor `system` on a 5-field cron expression
   * (minute hour day-of-month month day-of-week) in the store's time zone.
   */
  | { kind: "schedule"; cron: string }
  /**
   * P3.1: another system starts the flow (actor `system`) with a signed call
   * to the flow's inbound webhook. The body `values` are checked against the
   * declared fields (same rules as a form).
   */
  | { kind: "webhook" }
  /**
   * P3.3: an email to the flow's mailbox starts it (actor `system`). `map`
   * fills declared fields from `{{email.<token>}}` (WORKFLOW_EMAIL_TOKENS) or
   * literals; attachments go to the dossier.
   */
  | { kind: "email"; map?: Record<string, string> }
  /**
   * P3.6: starts `days_before` days before the date `field` of each record of
   * the flow's collection (`subject.collection`), once per record and date.
   * `map` fills declared fields from `{{record.<field>}}`, `{{record.title}}`
   * and `{{record.reference}}`.
   */
  | {
      kind: "record_date";
      field: string;
      days_before: number;
      map?: Record<string, string>;
    };

/**
 * QUI-1215: when the AI of a flow keeps quiet after a person of the store
 * writes in the chat: never, for some minutes, or until a person resumes it.
 */
export const WORKFLOW_WHATSAPP_HUMAN_SILENCE = ["off", "minutes", "until_resumed"] as const;
export type WorkflowWhatsappHumanSilence = (typeof WORKFLOW_WHATSAPP_HUMAN_SILENCE)[number];

/** QUI-1215: limits of the WhatsApp trigger settings. */
export const WORKFLOW_WHATSAPP_LIMITS = {
  max_ids: 50,
  max_keywords: 30,
  max_keyword_length: 60,
  max_debounce_seconds: 120,
  max_silence_minutes: 10080,
  /** Default silence after a person writes (Rafael's example: «callar 2 h»). */
  default_human_silence_minutes: 120,
} as const;

/** Hours of a WhatsApp trigger, in the store's time zone. */
export interface WorkflowWhatsappHoursDef {
  /** `inside`: acts only inside the hours; `outside`: only outside them. */
  mode: "inside" | "outside";
  /** Days of the week the hours apply to (0 = Sunday … 6 = Saturday). */
  days: number[];
  /** `HH:MM` (24 h). `to` earlier than `from` crosses midnight. */
  from: string;
  to: string;
}

/**
 * QUI-1215: in which chats the flow acts and when its AI keeps quiet. Every
 * filter is optional and all the given ones must hold. A chat without a
 * linked customer never matches a tag or segment filter.
 */
export interface WorkflowWhatsappTriggerDef {
  /** Only chats nobody of the store is assigned to. */
  only_unassigned?: boolean;
  /** Only chats assigned to one of these users. */
  assigned_to_user_ids?: number[];
  /** The customer has at least one of these CRM tags (ids). */
  tags_any?: number[];
  /** The customer has every one of these CRM tags (ids). */
  tags_all?: number[];
  /** The customer is a member of at least one of these CRM segments (ids). */
  segments_any?: number[];
  /** The message contains one of these words (case and accents ignored). */
  keywords?: string[];
  /** Only the customer's first message in the chat. */
  first_message_only?: boolean;
  /** Business hours filter (inside / outside). */
  hours?: WorkflowWhatsappHoursDef;
  /** Also act when the customer asks to stop (STOP / baja). Default false. */
  include_opt_out?: boolean;
  /** Waits this many seconds and answers the last of several quick messages. */
  debounce_seconds?: number;
  silence?: {
    /** After a person writes in the chat. Default `minutes` (120). */
    after_human_reply?: WorkflowWhatsappHumanSilence;
    after_human_minutes?: number;
    /** Keep quiet while the chat is assigned to someone. */
    when_assigned?: boolean;
    /** A message with one of these words pauses the AI in the chat until a person resumes it. */
    keywords?: string[];
  };
}

/** P3.3: variables of an inbound email (`{{email.<key>}}`). */
export const WORKFLOW_EMAIL_TOKENS: readonly WorkflowCatalogToken[] =
  WORKFLOW_EVENT_CATALOG.email.tokens;

/** P3.6: fixed variables of a record besides `{{record.<field>}}`. */
export const WORKFLOW_RECORD_TOKENS: readonly string[] =
  WORKFLOW_EVENT_CATALOG.record_date.tokens.map((t) => `record.${t.key}`);

/** P3.6: field types a custom collection may declare. */
export const WORKFLOW_RECORD_FIELD_TYPES = [
  "text",
  "textarea",
  "number",
  "money",
  "date",
  "boolean",
  "select",
  "email",
  "phone",
] as const;
export type WorkflowRecordFieldType = (typeof WORKFLOW_RECORD_FIELD_TYPES)[number];

/** P3.6: one field of a custom collection. */
export interface WorkflowRecordFieldDef {
  key: string;
  label: string;
  type: WorkflowRecordFieldType;
  required?: boolean;
  /** select only. */
  options?: { value: string; label: string }[];
}

export type WorkflowSubjectType =
  | "none"
  | "customer"
  | "supplier"
  | "employee"
  | "order"
  | "purchase_order"
  | "expense"
  | "invoice"
  | "payroll_run"
  /** P3.6: a record of a custom collection (`subject.collection`). */
  | "custom_record";

export const WORKFLOW_SUBJECT_TYPES: readonly WorkflowSubjectType[] = [
  "none",
  "customer",
  "supplier",
  "employee",
  "order",
  "purchase_order",
  "expense",
  "invoice",
  "payroll_run",
  "custom_record",
];

export interface WorkflowDefinitionV1 {
  schema: typeof WORKFLOW_SCHEMA_V1;
  key: string;
  name: string;
  description?: string;
  /** `collection`: key of the custom collection (subject `custom_record` only). */
  subject?: { type: WorkflowSubjectType; collection?: string };
  fields: WorkflowFieldDef[];
  stages: WorkflowStageDef[];
  triggers?: WorkflowTriggerDef[];
  /** QUI-1258: entry rules; absent in flows saved before them. */
  entry?: WorkflowEntryDef;
  /** Approval gate (P1.3): the operation this flow governs. */
  governs?: WorkflowGovernsDef;
  start_roles?: string[];
}

const CANVAS_POSITION_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["x", "y"],
  properties: {
    x: { type: "number", minimum: 0, maximum: 20000 },
    y: { type: "number", minimum: 0, maximum: 20000 },
  },
} as const;

/** QUI-1258: node properties every trigger kind accepts. */
const TRIGGER_NODE_SCHEMA = {
  id: { $ref: "#/$defs/key" },
  ui: CANVAS_POSITION_SCHEMA,
} as const;
const TRIGGER_TO_SCHEMA = { to: { $ref: "#/$defs/key" } } as const;

/** JSON Schema (draft 2020-12). Documents the structure; the validator is the authority. */
export const WORKFLOW_V1_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://vendix.com/schemas/vendix.workflow/v1.json",
  title: "vendix.workflow/v1",
  type: "object",
  additionalProperties: false,
  required: ["schema", "key", "name", "fields", "stages"],
  properties: {
    schema: { const: WORKFLOW_SCHEMA_V1 },
    key: { $ref: "#/$defs/key" },
    name: { type: "string", minLength: 1, maxLength: 200 },
    description: { type: "string", maxLength: 2000 },
    subject: {
      type: "object",
      additionalProperties: false,
      required: ["type"],
      properties: {
        type: { enum: [...WORKFLOW_SUBJECT_TYPES] },
        collection: { $ref: "#/$defs/key" },
      },
    },
    fields: {
      type: "array",
      maxItems: WORKFLOW_LIMITS.maxFields,
      items: { $ref: "#/$defs/field" },
    },
    stages: {
      type: "array",
      minItems: 2,
      maxItems: WORKFLOW_LIMITS.maxStages,
      items: { $ref: "#/$defs/stage" },
    },
    triggers: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["kind"],
        oneOf: [
          {
            additionalProperties: false,
            required: ["kind"],
            properties: {
              kind: { const: "manual" },
              ...TRIGGER_NODE_SCHEMA,
              ...TRIGGER_TO_SCHEMA,
            },
          },
          {
            additionalProperties: false,
            required: ["kind"],
            properties: {
              kind: { const: "public_form" },
              ...TRIGGER_NODE_SCHEMA,
              stage: { $ref: "#/$defs/key" },
            },
          },
          {
            additionalProperties: false,
            required: ["kind", "event"],
            properties: {
              kind: { const: "event" },
              ...TRIGGER_NODE_SCHEMA,
              ...TRIGGER_TO_SCHEMA,
              event: { enum: [...WORKFLOW_TRIGGER_EVENTS] },
              map: {
                type: "object",
                additionalProperties: { type: "string", maxLength: 500 },
              },
              whatsapp: {
                description: "QUI-1215: only with event whatsapp.message_received.",
                type: "object",
                additionalProperties: false,
                properties: {
                  only_unassigned: { type: "boolean" },
                  assigned_to_user_ids: { type: "array", items: { type: "integer", minimum: 1 } },
                  tags_any: { type: "array", items: { type: "integer", minimum: 1 } },
                  tags_all: { type: "array", items: { type: "integer", minimum: 1 } },
                  segments_any: { type: "array", items: { type: "integer", minimum: 1 } },
                  keywords: { type: "array", items: { type: "string", minLength: 1, maxLength: 60 } },
                  first_message_only: { type: "boolean" },
                  hours: {
                    type: "object",
                    additionalProperties: false,
                    required: ["mode", "days", "from", "to"],
                    properties: {
                      mode: { enum: ["inside", "outside"] },
                      days: { type: "array", items: { type: "integer", minimum: 0, maximum: 6 } },
                      from: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" },
                      to: { type: "string", pattern: "^([01]\\d|2[0-3]):[0-5]\\d$" },
                    },
                  },
                  include_opt_out: { type: "boolean" },
                  debounce_seconds: { type: "integer", minimum: 0, maximum: 120 },
                  silence: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      after_human_reply: { enum: [...WORKFLOW_WHATSAPP_HUMAN_SILENCE] },
                      after_human_minutes: { type: "integer", minimum: 1, maximum: 10080 },
                      when_assigned: { type: "boolean" },
                      keywords: { type: "array", items: { type: "string", minLength: 1, maxLength: 60 } },
                    },
                  },
                },
              },
            },
          },
          {
            additionalProperties: false,
            required: ["kind", "cron"],
            properties: {
              kind: { const: "schedule" },
              ...TRIGGER_NODE_SCHEMA,
              ...TRIGGER_TO_SCHEMA,
              cron: { type: "string", minLength: 9, maxLength: 120 },
            },
          },
          {
            additionalProperties: false,
            required: ["kind"],
            properties: {
              kind: { const: "webhook" },
              ...TRIGGER_NODE_SCHEMA,
              ...TRIGGER_TO_SCHEMA,
            },
          },
          {
            additionalProperties: false,
            required: ["kind"],
            properties: {
              kind: { const: "email" },
              ...TRIGGER_NODE_SCHEMA,
              ...TRIGGER_TO_SCHEMA,
              map: {
                type: "object",
                additionalProperties: { type: "string", maxLength: 500 },
              },
            },
          },
          {
            additionalProperties: false,
            required: ["kind", "field", "days_before"],
            properties: {
              kind: { const: "record_date" },
              ...TRIGGER_NODE_SCHEMA,
              ...TRIGGER_TO_SCHEMA,
              field: { $ref: "#/$defs/key" },
              days_before: {
                type: "integer",
                minimum: 0,
                maximum: WORKFLOW_LIMITS.maxRecordDateDaysBefore,
              },
              map: {
                type: "object",
                additionalProperties: { type: "string", maxLength: 500 },
              },
            },
          },
        ],
      },
    },
    entry: {
      type: "object",
      additionalProperties: false,
      required: ["no_repeat_hours"],
      properties: {
        no_repeat_hours: {
          type: "integer",
          minimum: 0,
          maximum: WORKFLOW_LIMITS.maxNoRepeatHours,
        },
      },
    },
    governs: {
      type: "object",
      additionalProperties: false,
      required: ["operation"],
      properties: {
        operation: { enum: [...WORKFLOW_GATE_OPERATION_KEYS] },
        min_amount: { type: "number", minimum: 0 },
        map: {
          type: "object",
          additionalProperties: { type: "string", maxLength: 500 },
        },
      },
    },
    start_roles: { type: "array", items: { $ref: "#/$defs/key" } },
  },
  $defs: {
    key: { type: "string", pattern: WORKFLOW_KEY_PATTERN.source },
    scalar: { type: ["string", "number", "boolean"] },
    field: {
      type: "object",
      additionalProperties: false,
      required: ["key", "type", "label"],
      properties: {
        key: { $ref: "#/$defs/key" },
        type: { enum: [...WORKFLOW_FIELD_TYPES] },
        label: { type: "string", minLength: 1, maxLength: 200 },
        required: { type: "boolean" },
        help: { type: "string", maxLength: 500 },
        options: {
          type: "array",
          minItems: 1,
          maxItems: WORKFLOW_LIMITS.maxSelectOptions,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["value", "label"],
            properties: {
              value: { type: "string", minLength: 1 },
              label: { type: "string", minLength: 1 },
            },
          },
        },
        accept: { type: "array", items: { type: "string" } },
        max_size_mb: {
              type: "number",
              minimum: 1,
              maximum: WORKFLOW_LIMITS.maxFileSizeMb,
            },
        visible_when: { $ref: "#/$defs/conditionGroup" },
        compute: {
          type: "string",
          minLength: 1,
          maxLength: WORKFLOW_LIMITS.maxExpressionLength,
        },
      },
    },
    conditionRule: {
      type: "object",
      additionalProperties: false,
      required: ["field", "op"],
      properties: {
        field: { $ref: "#/$defs/key" },
        op: { enum: [...WORKFLOW_CONDITION_OPS] },
        value: {
          oneOf: [
            { $ref: "#/$defs/scalar" },
            {
              type: "array",
              items: { type: ["string", "number"] },
            },
          ],
        },
      },
    },
    conditionNode: {
      oneOf: [
        { $ref: "#/$defs/conditionRule" },
        { $ref: "#/$defs/conditionGroup" },
      ],
    },
    conditionGroup: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["all"],
          properties: {
            all: {
              type: "array",
              minItems: 1,
              items: { $ref: "#/$defs/conditionNode" },
            },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["any"],
          properties: {
            any: {
              type: "array",
              minItems: 1,
              items: { $ref: "#/$defs/conditionNode" },
            },
          },
        },
      ],
    },
    assignee: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["kind"],
          properties: { kind: { const: "initiator" } },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "role_key"],
          properties: {
            kind: { const: "role" },
            role_key: { type: "string", minLength: 1 },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "group_key"],
          properties: {
            kind: { const: "group" },
            group_key: { type: "string", minLength: 1 },
            strategy: { enum: ["any", "round_robin", "least_load"] },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "user_id"],
          properties: {
            kind: { const: "user" },
            user_id: { type: "integer", minimum: 1 },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "field"],
          properties: {
            kind: { const: "field" },
            field: { $ref: "#/$defs/key" },
          },
        },
      ],
    },
    transition: {
      type: "object",
      additionalProperties: false,
      required: ["to", "on"],
      properties: {
        to: { $ref: "#/$defs/key" },
        on: {
          enum: [
            "submit",
            "approve",
            "reject",
            "return",
            "auto",
            "joined",
            "completed",
            "rejected",
            "elapsed",
            "continue",
            "done",
          ],
        },
        when: { $ref: "#/$defs/conditionGroup" },
        require_comment: { type: "boolean" },
        label: { type: "string", maxLength: 200 },
      },
    },
    requirement: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "key", "label"],
          properties: {
            kind: { const: "upload" },
            key: { $ref: "#/$defs/key" },
            label: { type: "string", minLength: 1 },
            accept: { type: "array", items: { type: "string" } },
            max_size_mb: {
              type: "number",
              minimum: 1,
              maximum: WORKFLOW_LIMITS.maxFileSizeMb,
            },
            blocks_exit: { type: "boolean" },
            external: { type: "boolean" },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "key", "label", "field"],
          properties: {
            kind: { const: "file_field" },
            key: { $ref: "#/$defs/key" },
            label: { type: "string", minLength: 1 },
            field: { $ref: "#/$defs/key" },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "key", "label", "template_key"],
          properties: {
            kind: { const: "issued_document" },
            key: { $ref: "#/$defs/key" },
            label: { type: "string", minLength: 1 },
            template_key: { type: "string", minLength: 1 },
            auto_issue_on_enter: { type: "boolean" },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["kind", "key", "label", "of"],
          properties: {
            kind: { const: "signature" },
            key: { $ref: "#/$defs/key" },
            label: { type: "string", minLength: 1 },
            of: { $ref: "#/$defs/key" },
            accept: { type: "array", items: { type: "string" } },
            blocks_exit: { type: "boolean" },
          },
        },
      ],
    },
    action: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: ["action", "to", "message"],
          properties: {
            action: { const: "notify" },
            to: { $ref: "#/$defs/assignee" },
            message: { type: "string", minLength: 1, maxLength: 500 },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["action", "field", "value"],
          properties: {
            action: { const: "set_field" },
            field: { $ref: "#/$defs/key" },
            value: { type: ["string", "number", "boolean", "null"] },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["action", "map"],
          properties: {
            action: { enum: [...WORKFLOW_VENDIX_ACTIONS] },
            map: {
              type: "object",
              additionalProperties: {
                oneOf: [
                  { type: ["string", "number", "boolean"] },
                  { $ref: "#/$defs/assignee" },
                ],
              },
            },
            on_error: {
              type: "object",
              additionalProperties: false,
              properties: {
                retries: {
                  type: "integer",
                  minimum: 0,
                  maximum: WORKFLOW_LIMITS.maxActionRetries,
                },
                then: { enum: [...WORKFLOW_ERROR_THEN] },
                route_to: { $ref: "#/$defs/key" },
              },
            },
            output: {
              type: "object",
              maxProperties: WORKFLOW_LIMITS.maxHttpOutputs,
              additionalProperties: { type: "string", maxLength: 200 },
            },
          },
        },
      ],
    },
    stage: {
      type: "object",
      additionalProperties: false,
      required: ["key", "name", "type"],
      properties: {
        key: { $ref: "#/$defs/key" },
        name: { type: "string", minLength: 1, maxLength: 200 },
        type: { enum: [...WORKFLOW_STAGE_TYPES] },
        description: { type: "string", maxLength: 2000 },
        start: { type: "boolean" },
        ui: CANVAS_POSITION_SCHEMA,
        outcome: { enum: [...WORKFLOW_END_OUTCOMES] },
        assignee: { $ref: "#/$defs/assignee" },
        quorum: {
          type: "object",
          additionalProperties: false,
          required: ["required"],
          properties: { required: { type: "integer", minimum: 1 } },
        },
        form: {
          type: "object",
          additionalProperties: false,
          required: ["fields"],
          properties: {
            fields: { type: "array", items: { $ref: "#/$defs/key" } },
            steps: {
              type: "array",
              maxItems: WORKFLOW_LIMITS.maxFormSteps,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["title", "fields"],
                properties: {
                  title: { type: "string", minLength: 1, maxLength: 80 },
                  fields: { type: "array", items: { $ref: "#/$defs/key" } },
                },
              },
            },
          },
        },
        requirements: {
          type: "array",
          maxItems: WORKFLOW_LIMITS.maxRequirementsPerStage,
          items: { $ref: "#/$defs/requirement" },
        },
        transitions: {
          type: "array",
          maxItems: WORKFLOW_LIMITS.maxTransitionsPerStage,
          items: { $ref: "#/$defs/transition" },
        },
        due: {
          type: "object",
          additionalProperties: false,
          required: ["hours"],
          properties: {
            hours: { type: "integer", minimum: 1, maximum: 8760 },
            on_overdue: {
              type: "object",
              additionalProperties: false,
              properties: {
                remind_every_hours: {
                  type: "integer",
                  minimum: 1,
                  maximum: 720,
                },
                escalate_to: { $ref: "#/$defs/assignee" },
              },
            },
          },
        },
        on_enter: {
          type: "array",
          maxItems: WORKFLOW_LIMITS.maxActionsPerHook,
          items: { $ref: "#/$defs/action" },
        },
        on_submit: {
          type: "array",
          maxItems: WORKFLOW_LIMITS.maxActionsPerHook,
          items: { $ref: "#/$defs/action" },
        },
        on_complete: {
          type: "array",
          maxItems: WORKFLOW_LIMITS.maxActionsPerHook,
          items: { $ref: "#/$defs/action" },
        },
        on_exit: {
          type: "array",
          maxItems: WORKFLOW_LIMITS.maxActionsPerHook,
          items: { $ref: "#/$defs/action" },
        },
        guards: {
          type: "array",
          maxItems: WORKFLOW_LIMITS.maxGuards,
          items: {
            type: "object",
            additionalProperties: false,
            required: ["when", "message"],
            properties: {
              when: { $ref: "#/$defs/conditionGroup" },
              message: { type: "string", minLength: 1, maxLength: 300 },
              redirect_to: { $ref: "#/$defs/key" },
            },
          },
        },
        parallel: {
          type: "object",
          additionalProperties: false,
          required: ["branches", "join"],
          properties: {
            branches: {
              type: "array",
              minItems: 2,
              maxItems: WORKFLOW_LIMITS.maxBranches,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["key", "name", "assignee"],
                properties: {
                  key: { $ref: "#/$defs/key" },
                  name: { type: "string", minLength: 1, maxLength: 200 },
                  assignee: { $ref: "#/$defs/assignee" },
                  form: {
                    type: "object",
                    additionalProperties: false,
                    required: ["fields"],
                    properties: {
                      fields: { type: "array", items: { $ref: "#/$defs/key" } },
                    },
                  },
                },
              },
            },
            join: { enum: ["all", "any", "n_of_m"] },
            required: { type: "integer", minimum: 1 },
          },
        },
        subflow: {
          type: "object",
          additionalProperties: false,
          required: ["flows"],
          properties: {
            flows: {
              type: "array",
              minItems: 1,
              maxItems: WORKFLOW_LIMITS.maxSubflows,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["flow_key"],
                properties: {
                  flow_key: { $ref: "#/$defs/key" },
                  map: {
                    type: "object",
                    additionalProperties: { type: "string", maxLength: 500 },
                  },
                },
              },
            },
            wait: { type: "boolean" },
            output: {
              type: "object",
              additionalProperties: { type: "string", maxLength: 170 },
            },
          },
        },
        wait: {
          type: "object",
          required: ["kind"],
          properties: { kind: { enum: [...WORKFLOW_WAIT_KINDS] } },
        },
        loop: {
          type: "object",
          additionalProperties: false,
          required: ["while", "max_iterations"],
          properties: {
            while: { $ref: "#/$defs/conditionGroup" },
            max_iterations: {
              type: "integer",
              minimum: 1,
              maximum: WORKFLOW_LIMITS.maxLoopIterations,
            },
          },
        },
        ai: {
          type: "object",
          additionalProperties: false,
          required: ["task", "instructions", "inputs", "outputs"],
          properties: {
            task: { enum: [...WORKFLOW_AI_TASKS] },
            instructions: {
              type: "string",
              minLength: 1,
              maxLength: WORKFLOW_LIMITS.maxAiInstructions,
            },
            inputs: {
              type: "array",
              minItems: 1,
              maxItems: WORKFLOW_LIMITS.maxAiInputs,
              items: { $ref: "#/$defs/key" },
            },
            outputs: {
              type: "array",
              minItems: 1,
              maxItems: WORKFLOW_LIMITS.maxAiOutputs,
              items: { $ref: "#/$defs/key" },
            },
            confidence_field: { $ref: "#/$defs/key" },
            review: { type: "boolean" },
            on_error: {
              type: "object",
              additionalProperties: false,
              properties: {
                retries: {
                  type: "integer",
                  minimum: 0,
                  maximum: WORKFLOW_LIMITS.maxActionRetries,
                },
                then: { enum: [...WORKFLOW_ERROR_THEN] },
                route_to: { $ref: "#/$defs/key" },
              },
            },
            tools: {
              type: "array",
              maxItems: WORKFLOW_LIMITS.maxAiTools,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["capability", "mode"],
                properties: {
                  capability: { type: "string", minLength: 1 },
                  mode: { enum: [...WORKFLOW_AI_TOOL_MODES] },
                  fixed: { $ref: "#/$defs/toolFixed" },
                },
              },
            },
            max_tool_calls: {
              type: "integer",
              minimum: 1,
              maximum: WORKFLOW_LIMITS.maxAiToolCalls,
            },
          },
        },
        agent: {
          description: "QUI-1215: ai_agent stages only («Responder con IA»).",
          type: "object",
          additionalProperties: false,
          required: ["rules", "replies_cap"],
          properties: {
            rules: {
              type: "string",
              minLength: 1,
              maxLength: WORKFLOW_AGENT_LIMITS.max_rules,
            },
            resources: {
              type: "string",
              maxLength: WORKFLOW_AGENT_LIMITS.max_resources,
            },
            tools: {
              type: "array",
              maxItems: WORKFLOW_LIMITS.maxAiTools,
              items: {
                type: "object",
                additionalProperties: false,
                required: ["capability", "mode"],
                properties: {
                  capability: { type: "string", minLength: 1 },
                  mode: { enum: [...WORKFLOW_AI_TOOL_MODES] },
                  fixed: { $ref: "#/$defs/toolFixed" },
                },
              },
            },
            max_tool_calls: {
              type: "integer",
              minimum: 1,
              maximum: WORKFLOW_LIMITS.maxAiToolCalls,
            },
            history_messages: {
              type: "integer",
              minimum: 1,
              maximum: WORKFLOW_AGENT_LIMITS.max_history,
            },
            replies_cap: {
              type: "integer",
              minimum: 1,
              maximum: WORKFLOW_AGENT_LIMITS.max_replies_cap,
            },
            on_close: {
              description: "QUI-1547: how the AI closes the conversation.",
              enum: [...WORKFLOW_AGENT_CLOSES],
            },
          },
        },
      },
    },
    toolFixed: {
      description: "QUI-1215: inputs fixed by the designer for every call of a tool.",
      type: "object",
      additionalProperties: {
        anyOf: [
          { type: "string", maxLength: 2000 },
          { type: "number" },
          { type: "boolean" },
          { $ref: "#/$defs/assignee" },
        ],
      },
    },
  },
} as const;

export const WORKFLOW_EXAMPLE_PURCHASE_APPROVAL: WorkflowDefinitionV1 = {
  schema: WORKFLOW_SCHEMA_V1,
  key: "aprobacion-compras",
  name: "Aprobación de compras",
  description: "Solicitud de compra con aprobación del jefe y de gerencia.",
  subject: { type: "purchase_order" },
  fields: [
    {
      key: "monto",
      type: "money",
      label: "Monto estimado",
      required: true,
    },
    { key: "proveedor", type: "text", label: "Proveedor" },
    {
      key: "cotizacion",
      type: "file",
      label: "Cotización",
      accept: ["application/pdf", "image/*"],
      max_size_mb: 10,
    },
  ],
  stages: [
    {
      key: "solicitud",
      name: "Solicitud",
      type: "form",
      start: true,
      assignee: { kind: "initiator" },
      form: { fields: ["monto", "proveedor", "cotizacion"] },
      transitions: [{ to: "jefe", on: "submit" }],
    },
    {
      key: "jefe",
      name: "Aprobación jefe de tienda",
      type: "approval",
      assignee: { kind: "role", role_key: "store_manager" },
      due: { hours: 24, on_overdue: { remind_every_hours: 8 } },
      transitions: [
        {
          to: "gerente",
          on: "approve",
          when: { all: [{ field: "monto", op: "gt", value: 2000000 }] },
        },
        { to: "aprobada", on: "approve" },
        { to: "rechazada", on: "reject", require_comment: true },
      ],
    },
    {
      key: "gerente",
      name: "Aprobación gerencia",
      type: "approval",
      assignee: { kind: "group", group_key: "gerencia" },
      quorum: { required: 1 },
      requirements: [
        {
          kind: "file_field",
          key: "cotizacion_adjunta",
          label: "Cotización adjunta",
          field: "cotizacion",
        },
      ],
      transitions: [
        { to: "aprobada", on: "approve" },
        { to: "rechazada", on: "reject" },
      ],
    },
    { key: "aprobada", name: "Aprobada", type: "end", outcome: "completed" },
    {
      key: "rechazada",
      name: "Rechazada",
      type: "end",
      outcome: "rejected",
      on_enter: [
        {
          action: "notify",
          to: { kind: "initiator" },
          message: "Tu solicitud de compra fue rechazada.",
        },
      ],
    },
  ],
  triggers: [{ kind: "manual" }],
};

/**
 * Outgoing webhook event types a store endpoint can subscribe to (design
 * §5.7). Shared so the backend emitter and the frontend panel never drift.
 */
export const WORKFLOW_WEBHOOK_EVENTS = [
  'workflow.instance.started',
  'workflow.instance.transitioned',
  'workflow.instance.completed',
  'workflow.instance.rejected',
  'workflow.task.created',
  'workflow.task.completed',
  'workflow.task.overdue',
] as const;

export type WorkflowWebhookEvent = (typeof WORKFLOW_WEBHOOK_EVENTS)[number];
