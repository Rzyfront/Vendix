import type {
  ApplyCtx,
  ApplyRowEffect,
  ApplyRowResult,
  DerivedTargetRow,
  ImportJobSnapshot,
  ImportTargetHandler,
  ImportValidateScope,
} from '../contracts/import-target-handler.types';
import type {
  EffectRefStatus,
  ImportRowIssue,
  ImportRunItemAction,
  ImportStagingRow,
  ImportTargetKey,
  MovementKind,
} from '../contracts/imports-contract';
import type { ImportApplyDb } from './import-apply.repository';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { isChosenRow, shownChanges } from '../match/import-existing-choice';
import type { ImportExistingVerdict } from '../match/import-existing.types';
import type { ImportOriginals } from '../match/import-interrupted';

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
  /** Something the load found that the row did not say in «Revisar»: it stays in the row. */
  notices?: ImportRowIssue[];
  /** Movement really applied. */
  movement?: MovementKind;
  warnings?: string[];
  /**
   * `skipped` over a record of the store (§18.4.2): the row stays in its table
   * as «Ya existe», with the reason, as the preview would have left it.
   */
  existing?: Omit<Extract<ImportExistingVerdict, { kind: 'skip' }>, 'kind'>;
  /**
   * Every record the row wrote, already captured (`before`, `after`,
   * `after_hash`): the runner stores them as they come and builds no item of
   * its own for the row. Empty = the row wrote over a record that already has
   * its item in this run.
   */
  items?: ImportApplyRowItem[];
  /** The import brought back the record an undo archived: its stock is loaded as the one of a new record. */
  reactivated?: true;
  /** Group of its items when it is not the one of the row (`row.group_key`). */
  group_key?: string;
}

/** A row for the stock target; `movement` when it is not the one of the «Cantidad» column. */
export type ImportDerivedRow = DerivedTargetRow & { movement?: MovementKind };

/** One `import_run_items` row the handler already captured. */
export interface ImportApplyRowItem {
  entity: string;
  entity_id: number;
  action: 'created' | 'updated' | 'linked';
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  after_hash: string | null;
}

/**
 * Optional hooks a handler may expose besides the contract (the stock
 * adapter of u3-05 does): approvals requested BEFORE the page transaction
 * (SP21) and the emission of the after-commit events (`emit_pending`).
 */
export interface ImportApplyHandlerHooks {
  /**
   * Permissions loading this target in this store asks for besides
   * `requiredPermission` (§5.5: accounting of the whole organization). The
   * preview, «Confirmar», «Continuar» and the job ask it; read-only.
   */
  loadPermissions?(tenant: { organization_id: number; store_id: number }): Promise<readonly string[]>;
  /**
   * Committed step before the first page of a table (§6.1: the seed of the
   * PUC), for a writer that takes no transaction. Idempotent: a load that
   * resumes runs it again. The undo does not reach it.
   */
  prepareTable?(
    snapshot: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id' | 'run_id' | 'public_id'>,
    decisions: Partial<Record<string, string>>,
    /** Permissions of the person who loads, read again when the job starts. */
    granted?: readonly string[] | 'all',
    /** The load it belongs to, for a step long enough to go by committed pages. */
    control?: ImportPrepareControl,
  ): Promise<void | 'stopped'>;
  requestApprovals?(
    rows: ImportStagingRow[],
    scope: Pick<ImportValidateScope, 'movement' | 'decisions'>,
  ): Promise<unknown>;
  /**
   * Closes what {@link requestApprovals} asked for a table that will not load
   * it and nobody answered (idempotent), from the request after `after`;
   * `next` continues, `null` = the end. `limited`: whoever insists later (the
   * reconciler) counts each try and stops at `IMPORT_WITHDRAW_RETRIES`.
   */
  withdrawApprovals?(tableId: string, after: number, options?: { limited?: boolean }): Promise<{ closed: number; failed: number; next: number | null }>;
  /**
   * The records `rows` change, as they are before the writer runs, by entity
   * and id. Only for a writer that commits on its own; by default,
   * `snapshotBefore` of the target.
   */
  originalsOf?(rows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportOriginals>;
  afterCommit?(
    runPublicId: string,
    snapshot: Pick<ImportJobSnapshot, 'store_id' | 'organization_id' | 'user_id'>,
  ): Promise<unknown>;
  /**
   * All-or-nothing tables: last step of their transaction, right before its
   * commit (§6.1: the final number of the entries, whose lock must be held as
   * little as possible).
   */
  finishTable?(ctx: ApplyCtx): Promise<void>;
  /**
   * The load or the undo of a run ended: what {@link prepareTable} committed
   * for a table that did not load, or what the undo leaves for the end, is put
   * in its place (§6.5.1). Idempotent; the reconciler calls it again after a cut.
   * `goOn` is asked between its pages: `false` leaves the rest to the reconciler.
   */
  settle?(run: { id: number; store_id: number }, goOn?: () => Promise<boolean>): Promise<{ restored: number; waiting: number }>;
}

/** What a long {@link ImportApplyHandlerHooks.prepareTable} needs of the load. */
export interface ImportPrepareControl {
  table_id: bigint;
  /** Throws inside `tx` when the job no longer owns the run. */
  assertOwner(tx: ImportApplyDb): Promise<void>;
  /** Between pages: heartbeat, locks, «Descartar» and the time of the job. `true` = return `'stopped'`. */
  shouldStop(): Promise<boolean>;
  /** What the bar of the run says meanwhile. */
  report(message: string): Promise<void>;
}

/**
 * Why an all-or-nothing table cannot load, told to the person on its rows.
 * With `retries`, the runner first loads the table that many more times, each
 * one in a new transaction (another writer won a unique value).
 */
export class ImportTableError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly options: { retries?: number; http_status?: number } = {},
  ) {
    super(message);
    this.name = 'ImportTableError';
  }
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
    /**
     * Movement of the table (`null` = by row action). On the stock rows a
     * Products table derives, the movement of its «Cantidad» column.
     */
    movement: MovementKind | null;
    /** Resolved decision cards of the table, by kind. */
    decisions: Partial<Record<string, string>>;
    /** What the records of the page said before its first attempt (`originalsOf`). */
    originals?: ImportOriginals;
    /** `Date.now()` after which no other repeated record is changed: the page has to close. */
    deadline?: number;
    /**
     * Stores whose locks and permissions the run holds for this table: its
     * own and, in an organization run, the ones of `affectedStoreIds`.
     */
    store_ids?: readonly number[];
    /** Permissions of the person who loads, read again when the job starts (never the ones the job was queued with). */
    granted?: readonly string[] | 'all';
  };
}

/** Targets whose items record stock: the entity is the adjustment, or the batch it fills (§4.2 rule 4). */
const STOCK_TARGETS: ReadonlySet<string> = new Set([
  'inventory_adjustments',
  'org_inventory_adjustments',
  'inventory_batches',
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
  /** Of `required`, already answered with a «no»: nobody waits for them. */
  rejected?: number;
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

/** Staging field whose value a Products table hands to the stock target. */
export const STOCK_QUANTITY_FIELD = 'stock_quantity';

const COLUMN_STOCK_MOVEMENTS: readonly MovementKind[] = ['initial_stock', 'stock_count', 'stock_adjustment'];

/**
 * Movement of the quantity column (`column_map[].movement`, card
 * `column_movement`, §5.3.2 b); `null` when nobody chose it, or when two
 * columns disagree: the stock target then writes nothing.
 */
export function stockColumnMovement(columnMap: unknown): MovementKind | null {
  if (!Array.isArray(columnMap)) return null;
  const found = new Set<MovementKind>();
  for (const entry of columnMap as { field?: unknown; movement?: MovementKind }[]) {
    if (entry?.field !== STOCK_QUANTITY_FIELD) continue;
    if (entry.movement && COLUMN_STOCK_MOVEMENTS.includes(entry.movement)) found.add(entry.movement);
  }
  return found.size === 1 ? [...found][0] : null;
}

/** Code of the notice of a row whose record was saved without its stock (§18.1). */
export const IMPORT_STOCK_NOT_LOADED = 'stock_not_loaded';

/** The count of a product the store already had, left out by the person: `reason` of its notice. */
export const IMPORT_COUNT_EXCLUDED = {
  reason: 'count_excluded',
  message: 'Elegiste no cargar los conteos: su inventario no cambia.',
} as const;

/** Why the stock of a saved row was not loaded. */
export interface ImportStockNotLoaded {
  row_id: number;
  /** `multi_variant_cell`, `variants_without_quantity` or the code of the stock target. */
  reason: string;
  message: string;
  /** The row only brought its quantity: its product stays as it was. */
  nothing_saved?: boolean;
}

/** Entity of the variant items of a product row. */
const IMPORT_VARIANT_ENTITY = 'product_variants';

const quantityOf = (row: ImportStagingRow): number | null => {
  const value = row.data[STOCK_QUANTITY_FIELD];
  if (value === null || value === undefined || String(value).trim() === '') return null;
  const quantity = Number(value);
  return Number.isFinite(quantity) ? quantity : null;
};

/**
 * Rows that created a record and carry a quantity the handler could not give
 * to anyone: one cell with several variants («S;M;L»), or a product whose
 * variants bring no quantity. The parent of variants with their own quantity
 * is not one of them: its stock is theirs.
 */
export function rowsWithoutStockOwner(
  rows: readonly ImportStagingRow[],
  results: readonly ImportApplyRowResult[],
  derived: readonly DerivedTargetRow[],
): ImportStockNotLoaded[] {
  const byRow = new Map(results.map((r) => [Number(r.row_id), r]));
  const emitted = new Set(derived.map((d) => d.row_id));
  const groupOf = (row: ImportStagingRow) => row.group_key ?? row.row_ref;
  const out: ImportStockNotLoaded[] = [];
  for (const row of rows) {
    const result = byRow.get(row.id);
    // A repeated row says in the preview why its quantity moves no stock (§18.4.3).
    if (result && isChosenRow(row)) {
      const note = shownChanges(row.raw)?.stock_note;
      if (note && result.status !== 'error' && !emitted.has(row.id)) out.push({ row_id: row.id, reason: note.code, message: note.message });
      if (!result.reactivated || note) continue;
    }
    const loads = result?.status === 'created' || (result?.status === 'updated' && result.reactivated);
    if (!loads || emitted.has(row.id) || !((quantityOf(row) ?? 0) > 0)) continue;
    const variants = (result.items ?? []).filter((item) => item.entity === IMPORT_VARIANT_ENTITY).length;
    if (variants > 1) {
      out.push({
        row_id: row.id,
        reason: 'multi_variant_cell',
        message: 'la fila trae varias variantes en una celda y no se sabe de cuál es la cantidad',
      });
      continue;
    }
    const variantsBringTheirs = rows.some(
      (other) => other.id !== row.id && groupOf(other) === groupOf(row) && quantityOf(other) !== null,
    );
    if (variantsBringTheirs) continue;
    out.push({
      row_id: row.id,
      reason: 'variants_without_quantity',
      message: 'el producto tiene variantes y la cantidad no dice de cuál es',
    });
  }
  return out;
}

/** `import_tables.apply_cursor` (§4.6). */
export interface ImportApplyCursor {
  /**
   * First row of the last group applied: groups are walked by the id of their
   * first row, so a row further down the sheet that belongs to an applied
   * group is applied too.
   */
  last_row_id: string | null;
  /**
   * Pages committed with at least one written record: the guard's
   * `pages_done` (§13.2) — a run whose pages only had errors applied nothing.
   */
  pages_done: number;
  /** Every page committed (progress and resume). */
  pages_seen: number;
  /**
   * Records created or updated and rows with an error, committed with their
   * page: what «Cargando» says of the table. Absent in one that was started
   * before they were counted.
   */
  written?: number;
  errors?: number;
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

/**
 * Rows of an interrupted page whose record is not whole, changed or cannot be
 * told apart (§13.4): it may be a new one or one the store already had.
 */
export const IMPORT_APPLY_INTERRUPTED: ImportApplyRowError = {
  code: 'IMPORT_ROW_INTERRUPTED',
  message: 'Revisa este registro: la carga se interrumpió mientras se guardaba',
};

/** Rows of an all-or-nothing table whose writer rejected the whole table. */
export const IMPORT_APPLY_TABLE_FAILED: ImportApplyRowError = {
  code: 'IMPORT_ROW_INVALID',
  message: 'No se pudo cargar esta tabla.',
};

/** `code` of what an all-or-nothing writer throws when someone else created one of its codes at the same time. */
export const IMPORT_TABLE_CODE_CONFLICT = 'IMPORT_TABLE_CODE_CONFLICT';

/** Rows the module gave no answer for: they were not written (`IMPORT_OUTCOME_CODES.notWritten`). */
export const IMPORT_APPLY_NOT_WRITTEN: ImportApplyRowError = {
  code: 'not_written',
  message: 'La fila no se cargó. Vuelve a intentarlo.',
};

/** Rows whose own product row has an error: without it they have no parent. */
export const IMPORT_APPLY_HEAD_REJECTED: ImportApplyRowError = {
  code: 'IMPORT_ROW_INVALID',
  message: 'No se cargó: la fila de su producto tiene un error. Corrígela y vuelve a intentar las dos.',
};

/** The 403 a table gets when the person lost its «Cargar» permission. */
export const IMPORT_APPLY_FORBIDDEN: ImportApplyRowError = {
  code: 'SYS_FORBIDDEN_001',
  message: 'No tienes permiso para cargar esta tabla.',
  http_status: 403,
};

/**
 * A row the handler left out (`skipped`) but whose content is in a record of
 * this load: a line of an invoice is in its order. It is of that record, and
 * undoing the record undoes it. Without an id nothing took it.
 */
export function importFoldedRecord(
  result: Pick<ImportApplyRowResult, 'entity' | 'entity_id'>,
  target: string | null,
): { entity: string | null; entity_id: number } | null {
  return typeof result.entity_id === 'number' ? { entity: result.entity ?? target, entity_id: result.entity_id } : null;
}

/**
 * The record a written row is, for its result (`import_row_outcomes`): the one
 * its item names. A size of a product is a `product_variants`: its id under
 * `products` would be another product.
 */
export function importResultRecord(
  result: Pick<ImportApplyRowResult, 'entity' | 'entity_id' | 'items'>,
  target: string | null,
): { entity: string | null; entity_id: number | null } {
  const items = result.items ?? [];
  const id = typeof result.entity_id === 'number' ? result.entity_id : null;
  if (result.entity) return { entity: result.entity, entity_id: id ?? items[0]?.entity_id ?? null };
  const same = id === null ? items.slice(0, 1) : items.filter((item) => item.entity_id === id);
  const item = same.find((i) => i.entity === target) ?? same[0];
  return { entity: item?.entity ?? target, entity_id: id ?? item?.entity_id ?? null };
}
