import type {
  ApplyCtx,
  ApplyRowEffect,
  ApplyRowResult,
  ImportJobSnapshot,
  ImportTargetHandler,
  ImportValidateScope,
} from '../contracts/import-target-handler.types';
import type {
  EffectRefStatus,
  ImportRunItemAction,
  ImportStagingRow,
  ImportTargetKey,
  MovementKind,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';

/**
 * Load job of the universal importer (odd/tasks/importador-universal.md §3.1
 * etapa 9, §3.2, C5 en §2.2; unit u2-05). Types and constants shared by the
 * lock service, the repository, the runner and the BullMQ processor.
 */

/** BullMQ job name inside the `import-apply` queue. */
export const IMPORT_APPLY_JOB_NAME = 'import-apply';

/** Retention of finished jobs (the run row is the source of truth). */
export const IMPORT_APPLY_JOB_RETENTION_SECONDS = 24 * 60 * 60;

/** Global concurrency of the load queue (§3.2, assumption calibrated by u5-15). */
export const IMPORT_APPLY_QUEUE_CONCURRENCY = 4;

/**
 * Lock duration of an `import-apply` job: above the longest accounting table
 * transaction (`IMPORT_LIMITS.tx.accountingTable`), so a job inside it is
 * never seen as stalled. Stalled jobs are never redelivered
 * (`maxStalledCount: 0`): the reconciler of u2-07 handles a dead worker.
 */
export const IMPORT_APPLY_LOCK_DURATION_MS =
  IMPORT_LIMITS.tx.accountingTable.timeout + 60_000;

/**
 * Delay before a chained job (the same job, `moveToDelayed`) runs again: lets
 * a deploy's new worker take it; the locks (TTL 70 min) cover the gap.
 */
export const IMPORT_APPLY_CHAIN_DELAY_MS = 1_000;

/**
 * `deadline_at` of a job that waits for a `queued` run (§3.2: «1 h por
 * job»): a delivery that starts later never takes the run; it goes back to
 * «Listo para cargar» (or `partial` for a continuation). Renewed each time
 * the job goes back to the queue while it waits for the locks.
 */
export const IMPORT_APPLY_JOB_DEADLINE_MS = 60 * 60_000;

/**
 * `deadline_at` of a chained job (run still `applying`): the reconciler
 * keeps a job that waits in the queue alive until this deadline (u2-07), and
 * a later delivery never writes. The same hour as a queued job (§3.2), so a
 * busy queue or a long deploy does not interrupt a live load; the locks
 * (TTL 70 min) outlive it.
 */
export const IMPORT_APPLY_CHAIN_DEADLINE_MS = IMPORT_APPLY_JOB_DEADLINE_MS;

/** `error_detail.code` of a `queued` run whose job started past its deadline. */
export const IMPORT_APPLY_JOB_DEADLINE_CODE = 'job_deadline';

/** ISO instant after which a delivery of a job starting at `now` writes nothing. */
export function importApplyDeadline(now: number, budgetMs: number): string {
  return new Date(now + budgetMs).toISOString();
}

/** `true` when the delivery started past the job's `deadline_at` (absent: no deadline, old jobs). */
export function importApplyJobExpired(data: Pick<ImportApplyJobData, 'deadline_at'>, now: number): boolean {
  if (!data.deadline_at) return false;
  const at = Date.parse(data.deadline_at);
  return Number.isFinite(at) && now > at;
}

/** Why a job of the load queue exists. */
export type ImportApplyJobKind =
  /** «Importar»: `ready → queued`. */
  | 'confirm'
  /** «Continuar» of a `partial`, or an approved `needs_input(approval)`. */
  | 'continue'
  /** The same job moved back to the queue at 55 min or on SIGTERM (run stays `applying`). */
  | 'chain';

/** Data of a job of `import-apply`: the tenant snapshot plus the chain state. */
export interface ImportApplyJobData extends ImportJobSnapshot {
  kind: ImportApplyJobKind;
  /** Lock attempts while `queued` (`moveToDelayed` every 30 s, cap 120). */
  queued_attempts: number;
  enqueued_at: string;
  /**
   * Latest instant a delivery of this job may START (§3.2). Past it the
   * runner writes nothing: a stale delivery never takes nor touches the run.
   * Optional only for jobs enqueued before the field existed.
   */
  deadline_at?: string;
}

const JOB_ID_PREFIX = 'import-apply-';

/**
 * BullMQ id of a load job: `import-apply-<public_id>-<kind letter><base36>`.
 * ≤ 64 characters (`import_runs.apply_job_id`) and without `:` (BullMQ
 * rejects it in custom ids).
 */
export function importApplyJobId(
  publicId: string,
  kind: ImportApplyJobKind,
  at: number = Date.now(),
): string {
  const letter = kind === 'chain' ? 'c' : kind === 'continue' ? 'r' : 'l';
  return `${JOB_ID_PREFIX}${publicId}-${letter}${at.toString(36)}`;
}

/**
 * Extensions a handler may add to `ApplyRowResult` beyond the frozen contract
 * (§3.5): the runner reads them when present and falls back to the defaults
 * otherwise. They never change what an existing handler returns.
 */
export interface ImportApplyRowEffect extends ApplyRowEffect {
  product_id?: number | null;
  variant_id?: number | null;
  ref_status?: EffectRefStatus;
}

export interface ImportApplyRowResult extends ApplyRowResult {
  effects?: ImportApplyRowEffect[];
  /** Entity of the item; default the handler key (§4.2 rule 4). */
  entity?: string;
  /** Item action; default from `status` (see `importItemActionOf`). */
  item_action?: ImportRunItemAction;
  /** Movement really applied (`initial_stock` over stock → `stock_count`). */
  movement?: MovementKind;
  warnings?: string[];
}

/**
 * Optional hooks a handler may expose besides the contract (the stock
 * adapter of u3-05 does): approvals requested BEFORE the page transaction
 * (SP21) and the emission of the after-commit events (`emit_pending`).
 */
export interface ImportApplyHandlerHooks {
  requestApprovals?(
    rows: ImportStagingRow[],
    scope: Pick<ImportValidateScope, 'movement' | 'decisions'>,
  ): Promise<unknown>;
  afterCommit?(
    runPublicId: string,
    snapshot: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id'>,
  ): Promise<unknown>;
}

export type ImportApplyHandler = ImportTargetHandler & ImportApplyHandlerHooks;

/**
 * Context the runner hands to `applyPage`: the contract `ApplyCtx` plus the
 * approval retry flag. After `needs_input(approval) → queued` the rows that
 * waited are applied again inside their transaction with `options.approval`
 * (§5.3.2): the handler resolves each row's approved request there.
 */
export interface ImportApplyPageCtx extends ApplyCtx {
  /**
   * `source_module` every movement of this run carries
   * (`importSourceModule(run_public_id)`, u0-03): the one source handlers use
   * for the mark the undo and the posterior-activity probe look for.
   */
  source_module: string;
  options: {
    /** `true` when the run resumes after an approval wait. */
    approval: boolean;
    /** Movement of the table (`null` = by row action). */
    movement: MovementKind | null;
    /** Resolved decision cards of the table, by kind. */
    decisions: Partial<Record<string, string>>;
  };
}

/** Targets whose items record stock: the entity is the adjustment (§4.2 rule 4). */
const STOCK_TARGETS: ReadonlySet<string> = new Set([
  'inventory_adjustments',
  'org_inventory_adjustments',
]);

/**
 * Item action of a written row (§4.2 rule 4, §4.6): an explicit
 * `item_action` wins; a provisioning receipt is `provisioned` (employees);
 * stock targets are `stock_set`; a price change on the entity itself is an
 * `updated` (so it merges into the `created` item of the same run).
 */
export function importItemActionOf(
  target: ImportTargetKey,
  result: ImportApplyRowResult,
): ImportRunItemAction | null {
  if (result.status !== 'created' && result.status !== 'updated') return null;
  if (result.item_action) return result.item_action;
  if (result.receipt && result.status === 'created') return 'provisioned';
  if (STOCK_TARGETS.has(target)) return 'stock_set';
  return result.status;
}

/**
 * Columns never part of `after` / `after_hash` (§4.2 rule 4): other flows
 * move them (sales, the average cost, timestamps, counters). The cost the
 * stock load rewrites is followed as a `cost_price_change` effect instead.
 */
export const IMPORT_AFTER_EXCLUDED_COLUMNS: ReadonlySet<string> = new Set([
  'stock_quantity',
  'quantity_on_hand',
  'quantity_available',
  'quantity_reserved',
  'average_cost',
  'avg_cost',
  'cost_per_unit',
  'updated_at',
  'created_at',
  'last_sold_at',
  'sales_count',
  'view_count',
]);

/** `after` without the excluded columns (and without `id`). */
export function importAfterColumns(
  captured: object | undefined,
): Record<string, unknown> | null {
  if (!captured || typeof captured !== 'object') return null;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(captured)) {
    if (key === 'id' || IMPORT_AFTER_EXCLUDED_COLUMNS.has(key)) continue;
    out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Duck-typed check for the approval gate error (SP21). The stock adapter
 * (u3-05) throws `ImportApprovalRequiredError`; matching by name keeps the
 * runner free of the adapter's dependencies.
 */
export interface ImportApprovalRequired {
  name: 'ImportApprovalRequiredError';
  status: 'pending' | 'rejected';
  required: number;
  approved: number;
  gate_id: number | null;
}

export function isImportApprovalRequiredError(
  error: unknown,
): error is ImportApprovalRequired & Error {
  return (
    error instanceof Error &&
    error.name === 'ImportApprovalRequiredError' &&
    typeof (error as unknown as ImportApprovalRequired).required === 'number'
  );
}

/** A handler of the v2 contract (the F0 adapters cannot be loaded by this job). */
export function isApplyCapableHandler(handler: unknown): handler is ImportApplyHandler {
  if (!handler || typeof handler !== 'object') return false;
  const h = handler as Record<string, unknown>;
  return (
    typeof h.applyPage === 'function' &&
    typeof h.captureAfter === 'function' &&
    typeof h.snapshotBefore === 'function' &&
    (h.atomicity === 'page' || h.atomicity === 'table') &&
    typeof h.requiredPermission === 'object' &&
    h.requiredPermission !== null
  );
}

/** Errors of one row as the runner records them on the staging row. */
export interface ImportApplyRowError {
  code: string;
  message: string;
  field?: string;
  /** HTTP status of the cause: a permission (403) or a rejected approval (409). */
  http_status?: number;
}

/** `import_tables.apply_cursor` (§4.6). */
export interface ImportApplyCursor {
  /** Last staging row id applied (rows are walked by ascending id). */
  last_row_id: string | null;
  /**
   * Pages committed with at least one written record: the guard's
   * `pages_done` (§13.2) — a run whose pages only had errors applied nothing.
   */
  pages_done: number;
  /** Every page committed (progress and resume). */
  pages_seen: number;
}

/** Outcome of one execution of a load job. */
export type ImportApplyOutcome =
  | 'skipped'
  | 'queued'
  | 'chained'
  | 'needs_input'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'ready'
  | 'cancelled';

/** Rows whose approval request was rejected (SP21): the gate said no. */
export const IMPORT_APPLY_APPROVAL_REJECTED: ImportApplyRowError = {
  code: 'WORKFLOW_APPROVAL_REJECTED',
  message: 'La aprobación de estas filas fue rechazada.',
  http_status: 409,
};

/**
 * Rows of an all-or-nothing table (§5.3.4) that were valid but not loaded
 * because another row of the table failed: nothing of the table remains.
 */
export const IMPORT_APPLY_TABLE_ROLLED_BACK: ImportApplyRowError = {
  code: 'IMPORT_TABLE_ROLLED_BACK',
  message: 'No se cargó: esta tabla se carga completa o nada, y otra fila tuvo error.',
};

/** Rows of an all-or-nothing table whose writer rejected the whole table. */
export const IMPORT_APPLY_TABLE_FAILED: ImportApplyRowError = {
  code: 'IMPORT_ROW_INVALID',
  message: 'No se pudo cargar esta tabla.',
};

/** The 403 a table gets when the person lost its «Cargar» permission. */
export const IMPORT_APPLY_FORBIDDEN: ImportApplyRowError = {
  code: 'SYS_FORBIDDEN_001',
  message: 'No tienes permiso para cargar esta tabla.',
  http_status: 403,
};
