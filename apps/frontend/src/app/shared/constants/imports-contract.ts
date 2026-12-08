/**
 * IMPORTS_CONTRACT — the shared vocabulary of the universal importer (the data
 * gateway): run statuses, target keys, movement kinds, deciders, the shapes the
 * API and the SSE stream exchange with the panel, and the unique names (queue,
 * job type, permissions, panel_ui key, S3 prefix, Redis keys).
 *
 * Plan: odd/tasks/importador-universal.md §2.2 (contracts), §3.1 (movements),
 * §5 (progress), §7 (security), §9 (undo and audit). Specs S4, S7, S12.
 *
 * Canonical source. Same pattern as `ai-attachments.ts`: it lives in
 * `libs/shared-types` and is copied BYTE FOR BYTE to the two runtimes, because
 * no executable package is shared between Nest and Angular:
 *
 *   - apps/backend/src/domains/store/imports/contracts/imports-contract.ts
 *   - apps/frontend/src/app/shared/constants/imports-contract.ts
 *
 * `apps/backend/src/domains/store/imports/contracts/imports-contract.spec.ts`
 * fails if any copy drifts. Edit this file, then copy it over both mirrors.
 *
 * Pure data + pure functions: no imports, no runtime dependencies. Backend-only
 * contracts (ImportTargetHandler, Extractor, ImportJobSnapshot) live in
 * `apps/backend/src/domains/store/imports/contracts/import-target-handler.types.ts`.
 * Provisional business decisions and limits live in `import-decisions.ts`.
 *
 * Only `public_id` (UUID) leaves the backend: no numeric run id travels in
 * URLs, SSE events, S3 keys or Vex.
 */

// ─── Run lifecycle ──────────────────────────────────────────────────────────

export const IMPORT_RUN_STATUSES = [
  'uploaded',
  'analyzing',
  'needs_input',
  'ready',
  'applying',
  'completed',
  'partial',
  'failed',
  'cancelled',
  'reverting',
  'reverted',
  'expired',
] as const;

export type ImportRunStatus = (typeof IMPORT_RUN_STATUSES)[number];

/** A run in one of these statuses still has work or a decision ahead. */
export const IMPORT_RUN_ACTIVE_STATUSES: readonly ImportRunStatus[] = [
  'uploaded',
  'analyzing',
  'needs_input',
  'ready',
  'applying',
  'reverting',
];

/**
 * Nothing runs on its own from these statuses. `partial` can still be undone
 * or continued by the user (§5 Cancelación); `completed` can be undone inside
 * the undo window.
 */
export const IMPORT_RUN_TERMINAL_STATUSES: readonly ImportRunStatus[] = [
  'completed',
  'partial',
  'failed',
  'cancelled',
  'reverted',
  'expired',
];

export const isImportRunStatus = (value: unknown): value is ImportRunStatus =>
  typeof value === 'string' &&
  (IMPORT_RUN_STATUSES as readonly string[]).includes(value);

/** Who started the run. */
export type ImportRunOrigin = 'ui' | 'vex' | 'api';

// ─── Targets and movements ──────────────────────────────────────────────────

/**
 * Modules the gateway can write to. Every legacy `BulkImportEntity`
 * (`bulk-import.types.ts`) is also a target key, so a legacy handler wrapped by
 * an adapter keeps its `entity`. Later phases (F2/F3) add their keys here.
 */
export const IMPORT_TARGET_KEYS = [
  'products',
  'customers',
  'suppliers',
  'menu_items',
  'recipes',
  'services',
  'service_stations',
  'employees',
  'memberships',
  'inventory_adjustments',
  'journal_entries',
] as const;

export type ImportTargetKey = (typeof IMPORT_TARGET_KEYS)[number];

export const isImportTargetKey = (value: unknown): value is ImportTargetKey =>
  typeof value === 'string' &&
  (IMPORT_TARGET_KEYS as readonly string[]).includes(value);

/**
 * Entities a relation can point to without being an importable target
 * themselves (they are resolved against the store, or created after an
 * explicit decision card, §4.3).
 */
export const IMPORT_LOOKUP_ENTITIES = [
  'categories',
  'brands',
  'locations',
  'tax_categories',
  'menus',
  'menu_sections',
  'roles',
  'membership_plans',
  'chart_of_accounts',
] as const;

export type ImportLookupEntity = (typeof IMPORT_LOOKUP_ENTITIES)[number];

export type ImportRelationTarget = ImportTargetKey | ImportLookupEntity;

/** Movement catalogue (§3.1). */
export const IMPORT_MOVEMENT_KINDS = [
  'create',
  'update',
  'upsert',
  'initial_stock',
  'stock_count',
  'stock_adjustment',
  'price_update',
  'purchase',
  'document_lines',
  'opening_balance',
  'bank_statement',
] as const;

export type MovementKind = (typeof IMPORT_MOVEMENT_KINDS)[number];

export const isImportMovementKind = (value: unknown): value is MovementKind =>
  typeof value === 'string' &&
  (IMPORT_MOVEMENT_KINDS as readonly string[]).includes(value);

/**
 * High-impact movements (§3.2): they touch valued inventory, accounting or
 * prices in bulk, so the gateway ALWAYS asks unless a rule decided them.
 */
export const IMPORT_HIGH_IMPACT_MOVEMENTS: readonly MovementKind[] = [
  'initial_stock',
  'stock_count',
  'stock_adjustment',
  'price_update',
  'opening_balance',
  'bank_statement',
];

/** Who took a decision (shown as «Detectado por regla», «Recordado», …). */
export const IMPORT_DECIDERS = [
  'rule',
  'cache',
  'classifier',
  'llm',
  'user',
  'context',
] as const;

export type Decider = (typeof IMPORT_DECIDERS)[number];

/** Format classes the detector assigns to each source (§2.1 etapa 1). */
export const IMPORT_FORMAT_CLASSES = [
  'sheet',
  'pdf',
  'image',
  'json',
  'text',
  'xml',
  'zip',
  'bank',
] as const;

export type ImportFormatClass = (typeof IMPORT_FORMAT_CLASSES)[number];

// ─── Tables, fields and relations ───────────────────────────────────────────

/** Any extracted table, before classification (§2.2). */
export interface RawTable {
  /** Stable id inside the run: `<source_id>:<n>`. */
  table_id: string;
  source_id: string;
  /** Human locator: sheet name, «página 3», «tabla 2 de Hoja1». */
  locator: string;
  headers: string[];
  rows: unknown[][];
  /** Extraction confidence, 0..1 (1 for deterministic parsers). */
  confidence: number;
}

export interface ImportColumnDecision {
  column: string;
  /** `null` = ignored column. */
  field: string | null;
  /** `null` when the decider does not report one (§2.3 contract). */
  confidence: number | null;
  decided_by: Decider;
}

export interface ClassifiedTable {
  table_id: string;
  target: {
    key: ImportTargetKey;
    confidence: number | null;
    decided_by: Decider;
  };
  movement: {
    kind: MovementKind;
    confidence: number | null;
    decided_by: Decider;
    alternatives: MovementKind[];
  };
  /** Known source system (Siigo, Alegra, plantilla Vendix…), if detected. */
  source_system?: string;
  column_map: ImportColumnDecision[];
}

export type FieldSpecType =
  | 'string'
  | 'text'
  | 'number'
  | 'integer'
  | 'money'
  | 'percent'
  | 'boolean'
  | 'date'
  | 'email'
  | 'phone'
  | 'document'
  | 'enum'
  | 'reference';

/** Destination schema of one field of a target (§2.2, §2.4). */
export interface FieldSpec {
  key: string;
  /** Spanish label shown in the panel. */
  label: string;
  type: FieldSpecType;
  required: boolean;
  /** Header synonyms used by the rule level and the mapper. */
  synonyms: string[];
  examples?: string[];
  /** Allowed values when `type === 'enum'`. */
  enum_values?: string[];
  max_length?: number;
  description?: string;
}

/** A field that points to another entity (§2.2, §4.3). */
export interface RelationSpec {
  /** Field of this target that holds the reference (e.g. `category`). */
  field: string;
  target: ImportRelationTarget;
  /** Field of the target matched by value (e.g. `name`, `sku`, `document`). */
  target_field: string;
  cardinality: 'many_to_one' | 'many_to_many';
  /**
   * What to do when the referenced record does not exist:
   * - `ask_create`: mandatory decision card before creating it (§4.3).
   * - `error`: the row fails.
   * - `leave_empty`: the reference stays empty.
   */
  on_missing: 'ask_create' | 'error' | 'leave_empty';
  required?: boolean;
}

// ─── Staging ────────────────────────────────────────────────────────────────

export type ImportRowAction = 'create' | 'update' | 'skip' | 'error';

export type ImportRowStatus = 'valid' | 'warning' | 'error' | 'excluded';

export interface ImportRowIssue {
  field?: string;
  code: string;
  message: string;
  severity: 'error' | 'warning';
  suggestion?: string;
}

/** One editable staging row (table `import_staging_rows`). */
export interface ImportStagingRow {
  id: number;
  table_id: string;
  /** Origin locator, e.g. «Hoja1!14». */
  row_ref: string;
  row_number: number;
  data: Record<string, unknown>;
  action: ImportRowAction;
  status: ImportRowStatus;
  existing_id?: number | null;
  issues: ImportRowIssue[];
}

/** Result of `ImportTargetHandler.validateRows` for one row. */
export interface ImportRowValidation {
  row_id: number;
  status: Exclude<ImportRowStatus, 'excluded'>;
  action: ImportRowAction;
  existing_id?: number | null;
  /** Normalized payload, when the validator rewrites values. */
  data?: Record<string, unknown>;
  issues: ImportRowIssue[];
}

// ─── Progress (§5) ──────────────────────────────────────────────────────────

export const IMPORT_STAGE_KEYS = [
  'reading',
  'detecting',
  'classifying',
  'relating',
  'validating',
  'preview',
  'apply',
  'revert',
] as const;

export type ImportStageKey = (typeof IMPORT_STAGE_KEYS)[number];

export type ImportProgressPhase = 'analysis' | 'preload' | 'apply' | 'revert';

export type ImportStageUnit = 'bytes' | 'pages' | 'tables' | 'rows';

export interface ImportRowCounts {
  total: number;
  processed: number;
  created: number;
  updated: number;
  failed: number;
  skipped: number;
}

export interface StageProgress {
  stage: ImportStageKey;
  phase: ImportProgressPhase;
  status: 'pending' | 'running' | 'done' | 'failed' | 'skipped';
  unit: ImportStageUnit;
  done: number;
  /** `null` while the total is unknown. */
  total: number | null;
  /** Apply/revert phases: one bar per module, in dependency order. */
  target?: ImportTargetKey;
  counts?: ImportRowCounts;
  /** Rounded estimate in seconds; `null` until the first measurement. */
  eta_seconds?: number | null;
  /** True once the stage takes twice its estimate («Está tardando más…»). */
  slow?: boolean;
  /** Spanish text of what is happening («Leyendo la página 4 de 12»). */
  message?: string;
  started_at?: string | null;
  finished_at?: string | null;
}

/** SSE event name published on the starting user's own subject only. */
export const IMPORT_PROGRESS_EVENT = 'import.progress';

/**
 * Payload of `import.progress`. Deliberately minimal (§5 Transporte): no file
 * names, no row data — only `public_id`, stage, percentage and counts.
 */
export interface ImportProgressEvent {
  type: typeof IMPORT_PROGRESS_EVENT;
  public_id: string;
  status: ImportRunStatus;
  stage: ImportStageKey;
  /** 0..100, integer. */
  percent: number;
  counts: ImportRowCounts;
  target?: ImportTargetKey;
  eta_seconds?: number | null;
  slow?: boolean;
}

// ─── Undo and audit (§9) ────────────────────────────────────────────────────

export type ImportRunItemAction =
  | 'created'
  | 'updated'
  | 'stock_moved'
  | 'posted'
  | 'provisioned';

/** Employees only: what the run created, so undo touches nothing else (§9.1). */
export interface ImportProvisioningReceipt {
  employee_id: number;
  user_id: number | null;
  user_created: boolean;
  store_user_created: boolean;
  role_ids_added: number[];
}

/** One affected record (table `import_run_items`). Dates are ISO strings. */
export interface ImportRunItem {
  id?: number;
  run_id: number;
  store_id: number;
  entity: ImportTargetKey | ImportLookupEntity;
  entity_id: number;
  action: ImportRunItemAction;
  /** Only for `updated`: the changed fields before the import. */
  before: Record<string, unknown> | null;
  after_hash: string | null;
  /** Only for `provisioned`. */
  receipt: ImportProvisioningReceipt | null;
  reverted_at: string | null;
}

export type RevertBlockReason =
  | 'used_downstream'
  | 'changed_after_import'
  | 'window_expired'
  | 'period_closed'
  | 'payroll_settled'
  | 'user_logged_in_after_import'
  | 'not_found'
  | 'already_reverted';

export interface RevertOutcome {
  status: 'reverted' | 'skipped' | 'blocked' | 'failed';
  reason?: RevertBlockReason;
  /** Spanish explanation for the history screen. */
  message?: string;
  /** Compensating record created instead of deleting (stock, accounting). */
  compensation?: { entity: string; entity_id: number };
}

// ─── API DTOs (store/imports) ───────────────────────────────────────────────

export interface ImportRunContext {
  module: ImportTargetKey;
  movement?: MovementKind;
}

/** A file announced at creation; > presign threshold goes by presigned PUT. */
export interface ImportSourceDeclaration {
  file_name: string;
  size_bytes: number;
  mime: string;
}

/** `POST store/imports` (small files travel as multipart next to this body). */
export interface ImportCreateRunRequest {
  context?: ImportRunContext;
  /** Files to upload by presigned PUT (`POST :public_id/upload-url`). */
  files?: ImportSourceDeclaration[];
  /** Vex chat attachments, copied to `imports/` (§2.1 etapa 0). */
  attachment_ids?: string[];
  pasted_text?: string;
}

/** `POST store/imports/:public_id/upload-url` */
export interface ImportUploadUrlRequest {
  file_name: string;
  size_bytes: number;
  mime: string;
  sha256: string;
}

export interface ImportUploadUrlResponse {
  source_id: string;
  upload_url: string;
  /** Headers the client must send with the PUT (encryption, length, type). */
  headers: Record<string, string>;
  expires_at: string;
}

export interface ImportSourceView {
  source_id: string;
  file_name: string;
  size_bytes: number;
  format: ImportFormatClass | null;
  sha256: string | null;
  /** The original was deleted after the retention window. */
  deleted: boolean;
}

export interface ImportTableSummary {
  table_id: string;
  source_id: string;
  locator: string;
  target: ImportTargetKey | null;
  movement: MovementKind | null;
  will_create: number;
  will_update: number;
  will_skip: number;
  errors: number;
  warnings: number;
  /** The user lacks the handler's write permission (§7 Permisos). */
  blocked_by_permission: boolean;
}

export interface ImportAiUsage {
  classifier_calls: number;
  llm_tokens: number;
  units_charged: number;
}

/** `GET store/imports/:public_id` (also the polling fallback of SSE). */
export interface ImportRunView {
  public_id: string;
  status: ImportRunStatus;
  revision: number;
  origin: ImportRunOrigin;
  context: ImportRunContext | null;
  stage_progress: StageProgress[];
  sources: ImportSourceView[];
  tables: ImportTableSummary[];
  pending_decisions: number;
  ai_usage: ImportAiUsage;
  /** «En cola»: position behind another load of the store, if any. */
  queue_position: number | null;
  created_at: string;
  updated_at: string;
  expires_at: string | null;
  /** Last moment undo is allowed; `null` when not applicable. */
  undo_until: string | null;
}

/** `GET store/imports/:public_id/rows` */
export interface ImportStagingRowsQuery {
  table_id: string;
  page?: number;
  /** Capped at `IMPORT_LIMITS.stagingPageSize`. */
  page_size?: number;
  status?: ImportRowStatus;
  action?: ImportRowAction;
  search?: string;
}

export interface ImportStagingRowsPage {
  table_id: string;
  revision: number;
  page: number;
  page_size: number;
  total: number;
  rows: ImportStagingRow[];
}

export type ImportDecisionKind =
  | 'target'
  | 'movement'
  | 'column'
  | 'relation'
  | 'missing_reference'
  | 'uniqueness'
  | 'orphan_variants'
  | 'source_system';

export interface ImportDecisionOption {
  value: string;
  label: string;
  description?: string;
}

/** A decision card (§3.3, §4.3). */
export interface ImportDecision {
  id: string;
  kind: ImportDecisionKind;
  table_id: string | null;
  /** Spanish question shown on the card. */
  question: string;
  options: ImportDecisionOption[];
  /** Preselected option, if any. */
  suggested: string | null;
  suggested_by: Decider | null;
  confidence: number | null;
  /** High-impact decisions are never auto-resolved (§3.2). */
  high_impact: boolean;
  resolved_value: string | null;
  resolved_by: Decider | null;
}

/** `GET store/imports/:public_id/decisions` */
export interface ImportDecisionsResponse {
  revision: number;
  decisions: ImportDecision[];
}

/** `POST store/imports/:public_id/decisions` */
export interface ImportResolveDecisionsRequest {
  /** Must equal the current revision; every accepted change bumps it. */
  revision: number;
  answers: { decision_id: string; value: string }[];
}

/** `POST store/imports/:public_id/confirm` — only the current revision loads. */
export interface ImportConfirmRequest {
  revision: number;
  /** Load the valid rows and leave the rows with errors out (§4.3 Regla). */
  skip_invalid: boolean;
}

export interface ImportConfirmResponse {
  public_id: string;
  status: ImportRunStatus;
  revision: number;
}

// ─── Unique names ───────────────────────────────────────────────────────────

/** BullMQ queue of the analysis executor (stages 1–6). */
export const IMPORT_ANALYZE_QUEUE = 'import-analyze';

/** Job type added to `bulk-upload-jobs` for the load executor (stages 8–9, undo). */
export const IMPORT_JOB_TYPE = 'import';

export const IMPORT_PERMISSIONS = {
  /** Open the importer and analyze. */
  use: 'store:imports:use',
  /** History. */
  read: 'store:imports:read',
  /** Undo. */
  revert: 'store:imports:revert',
} as const;

export type ImportPermission =
  (typeof IMPORT_PERMISSIONS)[keyof typeof IMPORT_PERMISSIONS];

/** panel_ui visibility key (separate from permissions). */
export const IMPORTS_PANEL_UI_KEY = 'settings_imports';

/** Fallback chain for stores whose panel_ui predates the key (§10.1). */
export const IMPORTS_PANEL_UI_FALLBACK: readonly string[] = [
  'settings_imports',
  'settings_general',
  'settings',
];

export const IMPORTS_S3_PREFIX = 'imports/';

/** `imports/<org>/<store>/<public_id>/<sha256>` (§7 Archivos). */
export const importSourceS3Key = (
  organizationId: number,
  storeId: number,
  publicId: string,
  sha256: string,
): string =>
  `${IMPORTS_S3_PREFIX}${organizationId}/${storeId}/${publicId}/${sha256}`;

/** Redis counter of running analyses of a store (TTL-bound, §2.1). */
export const importAnalyzeActiveKey = (storeId: number): string =>
  `import:analyze:active:${storeId}`;

/** Load lock; same shape as `bulkJobLockKey(store, 'import')`. */
export const importApplyLockKey = (storeId: number): string =>
  `bulk-upload:active:${storeId}:${IMPORT_JOB_TYPE}`;

/** Daily classifier calls of a store (UTC day, §6.2). */
export const importClassifierDailyKey = (storeId: number, at: Date): string =>
  `import:classifier:${storeId}:${at.toISOString().slice(0, 10)}`;

/** Monthly platform-wide classifier calls (UTC month, §6.2). */
export const importClassifierGlobalKey = (at: Date): string =>
  `import:classifier:global:${at.toISOString().slice(0, 7)}`;

/** New runs of a store in one UTC hour (abuse rate limit, §7). */
export const importRunsHourlyKey = (storeId: number, at: Date): string =>
  `import:runs:hourly:${storeId}:${at.toISOString().slice(0, 13)}`;

/** `quotaKey` passed to the AI extraction of a run (§6.2). */
export const importQuotaKey = (publicId: string): string =>
  `import:${publicId}`;

/** Fixed `request_id` of a run: base of the AI quota dedup (§2.2, §6.2). */
export const importRunRequestId = (publicId: string): string =>
  `import-run-${publicId}`;
