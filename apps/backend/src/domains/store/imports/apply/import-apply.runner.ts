import { Injectable, Logger, Optional } from '@nestjs/common';
import {
  IMPORT_FORMAT_CLASSES,
  importCanLoad,
  importPermissionsSatisfied,
  importSourceModule,
  type ImportFormatClass,
  type ImportRunStatus,
  type ImportStagingRow,
  type ImportTargetKey,
  type MovementKind,
  type NeedsInputReason,
  type StageProgress,
} from '../contracts/imports-contract';
import {
  IMPORT_ALL_OR_NOTHING_TARGETS,
  IMPORT_LIMITS,
  IMPORT_RETRY_BACKOFF_MS,
} from '../contracts/import-decisions';
import type { ImportJobSnapshot } from '../contracts/import-target-handler.types';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { computeImportAfterHash } from '../adapters/bulk-import-target.adapter';
import { ImportCascadeService } from '../classify/cascade/import-cascade.service';
import { ImportApplyLockService, type ImportStoreLockPlan } from './import-apply-lock.service';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { ImportProgressCadence } from '../progress/import-progress.cadence';
import {
  ImportApplyRepository,
  type ImportApplyCountersDelta,
  type ImportApplyDb,
  type ImportApplyRunRow,
  type ImportApplyTableRow,
} from './import-apply.repository';
import {
  ImportApplyClock,
  ImportApplyPermissionsReader,
  ImportApplySignals,
  ImportApplyTransactions,
} from './import-apply.ports';
import {
  IMPORT_APPLY_APPROVAL_REJECTED,
  IMPORT_APPLY_TABLE_FAILED,
  IMPORT_APPLY_TABLE_ROLLED_BACK,
  IMPORT_APPLY_FORBIDDEN,
  IMPORT_APPLY_JOB_DEADLINE_CODE,
  importAfterColumns,
  importApplyJobExpired,
  importItemActionOf,
  isApplyCapableHandler,
  isImportApprovalRequiredError,
  type ImportApplyCursor,
  type ImportApplyHandler,
  type ImportApplyJobData,
  type ImportApplyOutcome,
  type ImportApplyPageCtx,
  type ImportApplyRowError,
  type ImportApplyRowResult,
} from './import-apply.types';

/** A table of the run with everything the load needs to write it. */
export interface ImportApplyTablePlan {
  table: ImportApplyTableRow;
  target: ImportTargetKey;
  handler: ImportApplyHandler | null;
  atomicity: 'page' | 'table';
  apply_order: number;
  /**
   * The person no longer holds the «Cargar» permission of a movement (in the
   * run's store or in a store an organization run writes), or the handler
   * declared a store outside the run's organization.
   */
  forbidden: boolean;
  /** Organization run (u3-19): other stores the table writes (`affectedStoreIds`). */
  affected_store_ids: number[];
}

/** Bound of the per-process cache of `affectedStoreIds` between queued retries. */
const AFFECTED_STORES_CACHE_MAX = 256;

/** Rows of `needs_input(approval)` kept in `error_detail` (the rest is counted). */
const APPROVAL_ROW_IDS_CAP = 1000;

/** Approval wait of a table (SP21) and the staging rows it holds back. */
interface ApprovalStop {
  kind: 'approval';
  table_id: bigint;
  required: number;
  approved: number;
  pending: number;
  row_ids: string[];
}

/** Stops of the table loop; each maps to one exit of `applying` (§13.2). */
type LoopStop =
  | { kind: 'chain' }
  | { kind: 'cancel' }
  | { kind: 'infra'; code: string }
  /** Another job owns the run now: write nothing more, release nothing. */
  | { kind: 'lost' }
  | ApprovalStop;

/** Rows of an all-or-nothing table that failed: the table rolls back whole. */
class ImportTableRejectedError extends Error {
  constructor(readonly errors: { row_id: bigint; error: ImportApplyRowError }[]) {
    super(`import table rejected: ${errors.length} row(s) with errors`);
    this.name = 'ImportTableRejectedError';
  }
}

/**
 * A handler (`snapshotBefore` / `applyPage` / `captureAfter`) threw: the
 * writer rejected the page. Anything else thrown inside a page transaction
 * (the runner's own SQL, the database) is infrastructure, never row data.
 */
class ImportHandlerPageError extends Error {
  constructor(readonly original: unknown) {
    super((original as Error)?.message ?? String(original));
    this.name = 'ImportHandlerPageError';
  }
}

/** A table still to load (not `applied` nor `failed`). */
function isPending(p: ImportApplyTablePlan): boolean {
  return p.table.status !== 'applied' && p.table.status !== 'failed';
}

/** Runs a handler call, tagging what it throws as the handler's (see above). */
async function handlerCall<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    // Transient errors keep their shape for `withRetry`; approvals are stops.
    if (isTransientApplyError(error) || isImportApprovalRequiredError(error)) throw error;
    throw new ImportHandlerPageError(error);
  }
}

/** The run changed owner while this job was writing: its page rolls back. */
class ImportApplyOwnershipLostError extends Error {
  constructor() {
    super('import run is no longer owned by this job');
    this.name = 'ImportApplyOwnershipLostError';
  }
}

const approvalStop = (
  table_id: bigint,
  error: { required: number; approved: number },
  rows: readonly ImportStagingRow[],
): ApprovalStop => ({
  kind: 'approval',
  table_id,
  required: error.required,
  approved: error.approved,
  pending: Math.max(0, error.required - error.approved),
  row_ids: rows.slice(0, APPROVAL_ROW_IDS_CAP).map((r) => String(r.id)),
});

/** Prisma / driver errors worth a retry of the same page (§13.4). */
const TRANSIENT_PRISMA_CODES = new Set(['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2028', 'P2034']);
const TRANSIENT_MESSAGE = /(ECONNRESET|ETIMEDOUT|ECONNREFUSED|Connection terminated|could not serialize|deadlock detected)/i;

export function isTransientApplyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && (TRANSIENT_PRISMA_CODES.has(code) || code === '40001' || code === '40P01')) {
    return true;
  }
  return TRANSIENT_MESSAGE.test(String((error as { message?: unknown }).message ?? ''));
}

const STOCK_MOVEMENTS: ReadonlySet<MovementKind> = new Set([
  'initial_stock',
  'stock_count',
  'stock_adjustment',
]);

const isFormatClass = (value: unknown): value is ImportFormatClass =>
  typeof value === 'string' && (IMPORT_FORMAT_CLASSES as readonly string[]).includes(value);

const emptyDelta = (): ImportApplyCountersDelta => ({ created: 0, updated: 0, skipped: 0, errors: 0 });

const addDelta = (a: ImportApplyCountersDelta, b: ImportApplyCountersDelta): ImportApplyCountersDelta => ({
  created: a.created + b.created,
  updated: a.updated + b.updated,
  skipped: a.skipped + b.skipped,
  errors: a.errors + b.errors,
});

/** `error_detail.approval.table_id` of a run that waited for approval. */
const approvalTableOf = (detail: Record<string, unknown> | null | undefined): string | null => {
  const approval = detail?.approval;
  if (!approval || typeof approval !== 'object') return null;
  const tableId = (approval as { table_id?: unknown }).table_id;
  return typeof tableId === 'string' || typeof tableId === 'number' ? String(tableId) : null;
};

const maxId = (rows: readonly ImportStagingRow[]): string =>
  rows.reduce((max, r) => (BigInt(r.id) > max ? BigInt(r.id) : max), 0n).toString();

const rowMovement = (action: string): MovementKind | null =>
  action === 'create' ? 'create' : action === 'update' ? 'update' : null;

/** Run state the loop carries between tables and pages. */
interface LoadState {
  run: ImportApplyRunRow;
  data: ImportApplyJobData;
  jobId: string;
  keys: string[];
  started: number;
  /** Table whose rows waited for approval (SP21): only they retry with `options.approval`. */
  approvalTableId: string | null;
  stage: StageProgress[];
  /** ETA and the 5-second persistence of `stage_progress` (§13.1, u2-09). */
  cadence: ImportProgressCadence;
  /** `stage` holds a report not written yet (flushed before the job ends). */
  stageDirty: boolean;
  processed: number;
  total: number;
  delta: ImportApplyCountersDelta;
}

/**
 * The load of a confirmed run (odd/tasks/importador-universal.md §3.1 etapa
 * 9, §3.2, §5.4, C5 in §2.2, §13.2–§13.4; unit u2-05).
 *
 * Como dueño de una tienda que confirmó una importación, quiero que Vendix
 * cargue todas las tablas en el orden correcto, sin pisarse con las cargas
 * con plantilla ni dejar asientos a medias, para que lo importado quede
 * completo y se pueda deshacer.
 *
 * - **Order** (§5.4): `registry.loadOrder` over the targets of the run
 *   (`dependsOn` + catalogue order), then tables by id; `apply_order` and
 *   `atomicity` are fixed on the first start.
 * - **Atomicity** (D9, §5.3.4): pages of 100 in one transaction each, with
 *   the business write, `import_run_items`, `import_run_effects`, the cursor
 *   and the counters inside; accounting targets (`IMPORT_ALL_OR_NOTHING_TARGETS`)
 *   are ONE transaction per table: a row error rolls the whole table back.
 * - **Locks** (C5): every key of every store the run writes, at start, all
 *   or nothing; renewed each page; released by compare-and-delete when the
 *   run leaves `applying`. A chained job keeps them.
 * - **Permissions** (§5.5): re-read at start; a table whose movement lost
 *   its `requiredPermission` fails with 403 and the rest of the run goes on.
 * - **Items** (§4.2 rule 4): merged through the partial unique index; the
 *   `after_hash` covers only the imported columns.
 * - **Approval** (SP21): `ImportApprovalRequiredError` → `needs_input(approval)`
 *   with the cursor kept, the rows held back and the locks released.
 * - **Chain** (§3.2, §13.4): at 55 min or on SIGTERM the page ends, the
 *   cursor is saved, locks renewed and kept, and the SAME job is moved back
 *   to the queue (`moveToDelayed` in the processor): it never depends on the
 *   `Queue` connection, which Nest may close before the worker on SIGTERM.
 *   A table with `atomicity: 'table'` is ONE transaction and is never cut:
 *   a SIGTERM in the middle of it (deploy, `--stop-timeout 60`) kills the
 *   process, the transaction rolls back whole and the reconciler (u2-07)
 *   leaves the run `partial`; «Continuar» loads that table again from its
 *   cursor (nothing of it was written).
 * - **Errors**: only what a handler throws is row data (its page's rows get
 *   the error); the runner's SQL or the database failing is `apply_infra`.
 * - **Organization runs** (u3-19): `affectedStoreIds` must stay inside the
 *   run's organization, and «Cargar» is re-read in each affected store.
 * - **Owner**: every page transaction re-checks `apply_job_id`; a job that
 *   lost the run rolls back its page and releases nothing.
 *
 * Tenancy: the caller (processor) already runs inside `runIsolated` with the
 * run's snapshot; every query here carries `store_id` explicitly.
 */
@Injectable()
export class ImportApplyRunner {
  private readonly logger = new Logger(ImportApplyRunner.name);
  /** `affectedStoreIds` per run, table and cursor (see `affectedStores`). */
  private readonly affectedCache = new Map<string, number[]>();

  constructor(
    private readonly repo: ImportApplyRepository,
    private readonly locks: ImportApplyLockService,
    private readonly registry: ImportTargetRegistry,
    private readonly tx: ImportApplyTransactions,
    private readonly permissions: ImportApplyPermissionsReader,
    private readonly signals: ImportApplySignals,
    private readonly clock: ImportApplyClock,
    @Optional() private readonly cascade?: ImportCascadeService,
    /** u2-09: `import.progress` to the author (absent in unit specs). */
    @Optional() private readonly progressPublisher?: ImportProgressPublisher,
  ) {}

  /**
   * One execution of a job of `import-apply`. When the job leaves (finished,
   * chained, queued again, stopped or failed) the author receives the run as
   * persisted, so the screen leaves «Cargando» without waiting for polling.
   * A job that does not own the run (`skipped`) says nothing. When the job
   * throws (`outcome` stays `undefined`) the persisted run is published too:
   * it goes only to its author and shows whatever the failure left saved.
   */
  async execute(data: ImportApplyJobData, jobId: string): Promise<ImportApplyOutcome> {
    let outcome: ImportApplyOutcome | undefined;
    try {
      outcome = await this.executeJob(data, jobId);
      return outcome;
    } finally {
      if (outcome !== 'skipped') {
        await this.progressPublisher?.publishPersisted({ public_id: data.public_id, store_id: data.store_id });
      }
    }
  }

  private async executeJob(data: ImportApplyJobData, jobId: string): Promise<ImportApplyOutcome> {
    const started = this.clock.now();
    const db = this.tx.base();
    const run = await this.repo.loadRun(db, data.store_id, data.run_id);
    // Barrier (§3.2): a job that does not own the run never writes.
    if (
      !run ||
      run.public_id !== data.public_id ||
      run.organization_id !== data.organization_id ||
      run.apply_job_id !== jobId ||
      (run.status !== 'queued' && run.status !== 'applying')
    ) {
      return 'skipped';
    }
    // Deadline of the job (§3.2): a stale delivery writes nothing. A chained
    // run stays `applying` for the reconciler (the job is no longer alive);
    // a `queued` run goes back to where it came from, never stuck in the queue.
    if (importApplyJobExpired(data, started)) {
      this.logger.warn(`[ImportApply] run=${run.public_id} job=${jobId} past its deadline_at ${data.deadline_at}`);
      return run.status === 'queued' ? this.stopQueued(run, jobId, [], 'deadline') : 'skipped';
    }

    const granted = await this.permissions.current(data);
    const plans = await this.plan(db, run, granted);
    // Affected stores first, then «Cargar» in each of them, and only then the
    // keys: a table that ends denied (403) or without a handler never writes,
    // so it neither takes nor waits for the keys of its stores.
    await this.resolveAffectedStores(db, run, plans);
    await this.recheckAffectedStores(db, run, data, plans);
    const computed = this.locks.keysFor(
      this.lockPlans(run, plans),
      run.context?.scope === 'organization' ? run.organization_id : undefined,
    );
    // A chained job keeps every key the run took, also those of the tables
    // already applied (they are released together when the run ends).
    const keys =
      run.status === 'applying'
        ? [...new Set([...computed, ...(await this.locks.heldKeys(run.public_id))])]
        : computed;

    if (run.status === 'queued') {
      if (run.cancel_requested_at || (await this.signals.cancelRequested(run.public_id))) {
        return this.stopQueued(run, jobId, keys, 'cancel');
      }
      const got = await this.locks.acquireAll(run.public_id, keys);
      if (!got.acquired) return this.waitInQueue(run, data, jobId);
      const now = new Date(this.clock.now());
      let claimed: boolean;
      try {
        claimed = await this.repo.claimApplying(db, run.store_id, run.id, jobId, now);
      } catch (error) {
        // The database failed between the locks and the claim: never leave
        // the keys taken for 70 min with the run still `queued` (they would
        // block the legacy uploads of the store). Same rule as a lost race.
        const after = await this.repo.loadRun(db, run.store_id, run.id).catch(() => null);
        if (after?.status !== 'applying') await this.locks.release(run.public_id, keys);
        throw error;
      }
      if (!claimed) {
        // Lost the race for the run: free the keys unless another job of
        // this run is loading with them now (same value import:<public_id>).
        const now2 = await this.repo.loadRun(db, run.store_id, run.id);
        if (now2?.status !== 'applying') await this.locks.release(run.public_id, keys);
        return 'skipped';
      }
    } else {
      // A chained job: same owner, same locks (compare-and-expire).
      const now = new Date(this.clock.now());
      if (!(await this.repo.touch(db, run.store_id, run.id, jobId, now))) return 'skipped';
      if ((await this.locks.renewAll(run.public_id, keys)) > 0) {
        return this.exit(run, jobId, keys, { kind: 'infra', code: 'lock_lost' });
      }
    }

    // Own timer and connection, outside every business transaction (§13.4):
    // an accounting table of 10 min keeps beating. A beat still in flight
    // skips the next tick, so a slow database never piles up connections.
    let beating = false;
    const heartbeat = setInterval(() => {
      if (beating) return;
      beating = true;
      this.repo
        .touch(db, run.store_id, run.id, jobId, new Date(this.clock.now()))
        .catch((error) => this.logger.warn(`[ImportApply] heartbeat run=${run.public_id}: ${(error as Error)?.message}`))
        .finally(() => {
          beating = false;
        });
    }, IMPORT_LIMITS.heartbeatIntervalMs);
    heartbeat.unref?.();

    try {
      const loaded = await this.repo.loadRun(db, run.store_id, run.id);
      const current = loaded ?? run;
      const pending = plans.filter((p) => p.table.status !== 'applied' && p.table.status !== 'failed');
      const state: LoadState = {
        run: current,
        data,
        jobId,
        keys,
        started,
        approvalTableId: approvalTableOf(current.error_detail),
        stage: current.stage_progress,
        cadence: new ImportProgressCadence(() => this.clock.now()),
        stageDirty: false,
        // Rows an earlier job already passed count as processed, so a
        // resumed or chained load shows its progress over the whole run.
        processed: await this.repo.countPassed(db, run.store_id, run.id, pending.map((p) => ({ id: p.table.id, last_row_id: p.table.cursor.last_row_id }))),
        total: await this.repo.countLoadable(db, run.store_id, run.id, pending.map((p) => p.table.id)),
        delta: emptyDelta(),
      };
      await this.reemitPending(plans, state);
      // «Descartar» that arrived before the first page of this job (u2-07,
      // §13.3): nothing written yet → `cancelled` (or `partial` for a
      // continuation); otherwise the check runs between pages.
      const early = (await this.signals.cancelRequested(run.public_id)) ? ({ kind: 'cancel' } as const) : null;
      let stop: LoopStop | null;
      try {
        stop = early ?? (await this.loadTables(plans, state));
      } finally {
        // Also when a page throws: the persisted bar is never left behind.
        await this.flushProgress(state);
      }
      if (stop) return await this.exit(state.run, jobId, keys, stop);
      return await this.finish(state, plans);
    } finally {
      clearInterval(heartbeat);
    }
  }

  // ─── Plan ───────────────────────────────────────────────────────────────

  /**
   * Tables in load order (§5.4) with their handler, atomicity and the
   * permission re-check (§5.5). Persists `apply_order` / `atomicity` once.
   */
  async plan(
    db: ImportApplyDb,
    run: ImportApplyRunRow,
    granted: readonly string[] | 'all',
  ): Promise<ImportApplyTablePlan[]> {
    const tables = (await this.repo.loadTables(db, run.store_id, run.id)).filter(
      (t): t is ImportApplyTableRow & { target_key: ImportTargetKey } => t.target_key !== null,
    );
    const registered = [...new Set(tables.map((t) => t.target_key))].filter((k) => this.registry.has(k));
    const order = this.registry.loadOrder(registered);
    const rank = (key: ImportTargetKey): number => {
      const i = order.indexOf(key);
      return i === -1 ? order.length : i;
    };
    // Total order: the persisted `apply_order` first (tables without it, e.g.
    // added after the first plan, go after them), then the topological rank,
    // then the id. Mixing the criteria pairwise would not be transitive.
    const order0 = (t: ImportApplyTableRow): number => t.apply_order ?? Number.MAX_SAFE_INTEGER;
    const sorted = [...tables].sort(
      (a, b) =>
        order0(a) - order0(b) ||
        rank(a.target_key) - rank(b.target_key) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const maxOrder = Math.max(0, ...tables.map((t) => t.apply_order ?? 0));
    const ordered = tables.filter((t) => t.apply_order !== null).length;

    const plans: ImportApplyTablePlan[] = [];
    for (const [index, table] of sorted.entries()) {
      const registeredHandler = this.registry.get(table.target_key);
      const handler = isApplyCapableHandler(registeredHandler) ? registeredHandler : null;
      const atomicity: 'page' | 'table' = IMPORT_ALL_OR_NOTHING_TARGETS.includes(table.target_key)
        ? 'table'
        : (handler?.atomicity ?? table.atomicity ?? 'page');
      const forbidden = handler
        ? !(await this.canLoad(db, run, table, handler, granted))
        : false;
      plans.push({
        table,
        target: table.target_key,
        handler,
        atomicity,
        // Unordered tables sort after the ordered ones: number them after the max.
        apply_order: table.apply_order ?? maxOrder + index - ordered + 1,
        forbidden,
        affected_store_ids: [],
      });
    }
    if (plans.some((p) => p.table.apply_order === null || p.table.atomicity !== p.atomicity)) {
      await this.repo.saveTablePlan(
        db,
        run.store_id,
        run.id,
        plans.map((p) => ({ table_id: p.table.id, apply_order: p.apply_order, atomicity: p.atomicity })),
      );
    }
    return plans;
  }

  /** «Cargar» of every movement of the table and of its column movements. */
  private async canLoad(
    db: ImportApplyDb,
    run: ImportApplyRunRow,
    table: ImportApplyTableRow & { target_key: ImportTargetKey },
    handler: ImportApplyHandler,
    granted: readonly string[] | 'all',
  ): Promise<boolean> {
    if (granted === 'all') return true;
    const movements: MovementKind[] = table.movement
      ? [table.movement]
      : (await this.repo.rowActions(db, run.store_id, run.id, table.id))
          .map(rowMovement)
          .filter((m): m is MovementKind => m !== null);
    for (const movement of movements) {
      // Fail closed: a movement the handler does not declare is denied.
      if (!importPermissionsSatisfied(granted, handler.requiredPermission[movement])) return false;
    }
    for (const movement of table.column_movements) {
      if (STOCK_MOVEMENTS.has(movement) && !importCanLoad('inventory_adjustments', movement, granted)) {
        return false;
      }
    }
    return true;
  }

  /**
   * Organization run (u3-19): the stores each table writes, as its handler
   * declares through `affectedStoreIds` (without the run's own store). A
   * store outside the run's organization is never locked nor written: its
   * table is denied (403) like a missing permission.
   */
  private async resolveAffectedStores(
    db: ImportApplyDb,
    run: ImportApplyRunRow,
    plans: readonly ImportApplyTablePlan[],
  ): Promise<void> {
    if (run.context?.scope !== 'organization') return;
    const declared = new Map<ImportApplyTablePlan, number[]>();
    for (const p of plans) {
      if (!p.handler?.affectedStoreIds || p.forbidden || !isPending(p)) continue;
      declared.set(p, (await this.affectedStores(db, run, p)).filter((id) => id !== run.store_id));
    }
    const all = [...new Set([...declared.values()].flat())];
    const orgStores = await this.repo.storesOfOrganization(db, run.organization_id, all);
    for (const [p, stores] of declared) {
      if (stores.some((id) => !orgStores.has(id))) {
        this.logger.warn(`[ImportApply] run=${run.public_id} table=${p.table.id} declares a store outside organization ${run.organization_id}`);
        p.forbidden = true;
        continue;
      }
      p.affected_store_ids = stores;
    }
  }

  /**
   * Stores and targets the run writes (C5 points 2 and 4): the run's store
   * with every target of the tables it will really write (pending, with a
   * handler, not denied; a quantity column of products also writes stock),
   * plus each affected store of an organization run with the same types.
   * The central warehouse has no store: `affectedStoreIds` never returns it,
   * and the organization key of `keysFor(…, organization_id)` guards it
   * (§5.3.2 «la central con clave de organización»).
   */
  private lockPlans(run: ImportApplyRunRow, plans: readonly ImportApplyTablePlan[]): ImportStoreLockPlan[] {
    // Targets of a table: its own, plus the stock types when it writes stock.
    const targetsOf = (p: ImportApplyTablePlan): ImportTargetKey[] =>
      p.table.column_movements.some((m) => STOCK_MOVEMENTS.has(m)) ||
      (p.table.movement && STOCK_MOVEMENTS.has(p.table.movement))
        ? [p.target, 'inventory_adjustments']
        : [p.target];
    const writes = plans.filter((p) => p.handler && !p.forbidden && isPending(p));
    const own = new Set<ImportTargetKey>();
    for (const p of writes) for (const target of targetsOf(p)) own.add(target);
    const out: ImportStoreLockPlan[] = [{ store_id: run.store_id, targets: [...own] }];
    for (const p of writes) {
      for (const storeId of p.affected_store_ids) out.push({ store_id: storeId, targets: targetsOf(p) });
    }
    return out;
  }

  /**
   * `affectedStoreIds` over the rows still ahead of the table. A queued run
   * retries every 30 s with the same confirmed rows, so the answer is cached
   * per run, table and cursor (bounded, per process).
   */
  private async affectedStores(db: ImportApplyDb, run: ImportApplyRunRow, p: ImportApplyTablePlan): Promise<number[]> {
    const key = `${run.public_id}:${p.table.id}:${p.table.cursor.last_row_id ?? ''}`;
    const cached = this.affectedCache.get(key);
    if (cached) return cached;
    const stores = new Set<number>();
    let after = p.table.cursor.last_row_id;
    for (;;) {
      const rows = await this.repo.pageRows(db, run.store_id, run.id, p.table.id, after, IMPORT_LIMITS.validatePageSize);
      if (rows.length === 0) break;
      for (const id of await (p.handler as ImportApplyHandler).affectedStoreIds!(rows)) stores.add(id);
      after = maxId(rows);
      if (rows.length < IMPORT_LIMITS.validatePageSize) break;
    }
    const out = [...stores].sort((a, b) => a - b);
    if (this.affectedCache.size >= AFFECTED_STORES_CACHE_MAX) {
      const oldest = this.affectedCache.keys().next().value;
      if (oldest !== undefined) this.affectedCache.delete(oldest);
    }
    this.affectedCache.set(key, out);
    return out;
  }

  /**
   * Organization run (u3-19): «Cargar» is re-read in EVERY store a table
   * writes, not only in the store the run was opened from (§5.5). A store
   * where the person lacks it denies the table (403); the rest goes on.
   */
  private async recheckAffectedStores(
    db: ImportApplyDb,
    run: ImportApplyRunRow,
    data: ImportApplyJobData,
    plans: readonly ImportApplyTablePlan[],
  ): Promise<void> {
    const byStore = new Map<number, readonly string[] | 'all'>();
    for (const p of plans) {
      if (!p.handler || p.forbidden || p.affected_store_ids.length === 0) continue;
      if (p.table.target_key === null) continue;
      for (const storeId of p.affected_store_ids) {
        let granted = byStore.get(storeId);
        if (granted === undefined) {
          granted = await this.permissions.current(data, storeId);
          byStore.set(storeId, granted);
        }
        const table = p.table as ImportApplyTableRow & { target_key: ImportTargetKey };
        if (!(await this.canLoad(db, run, table, p.handler, granted))) {
          p.forbidden = true;
          break;
        }
      }
    }
  }

  // ─── Queue ──────────────────────────────────────────────────────────────

  /**
   * `queued` while a lock is taken (C5 point 2): the processor retries with
   * `moveToDelayed` every 30 s; after `queuedMaxAttempts` the run goes back
   * to `ready` («Otra carga sigue activa») or, being a continuation, to
   * `partial`. The attempt is visible in the `apply` stage.
   */
  private async waitInQueue(
    run: ImportApplyRunRow,
    data: ImportApplyJobData,
    jobId: string,
  ): Promise<ImportApplyOutcome> {
    const attempt = data.queued_attempts + 1;
    if (attempt >= IMPORT_LIMITS.queuedMaxAttempts) {
      return this.stopQueued(run, jobId, [], 'queue_exhausted');
    }
    await this.repo.saveProgress(this.tx.base(), run.store_id, run.id, 'queued', run.stage_progress, {
      stage: 'apply',
      phase: 'apply',
      status: 'pending',
      unit: 'rows',
      done: 0,
      total: null,
      message: `En cola · intento ${attempt} de ${IMPORT_LIMITS.queuedMaxAttempts}`,
    });
    return 'queued';
  }

  private async stopQueued(
    run: ImportApplyRunRow,
    jobId: string,
    keys: string[],
    reason: 'cancel' | 'queue_exhausted' | 'deadline',
  ): Promise<ImportApplyOutcome> {
    const db = this.tx.base();
    const now = new Date(this.clock.now());
    const from = { status: 'queued' as const, job_id: jobId };
    const first: ImportRunStatus = reason === 'cancel' ? 'cancelled' : 'ready';
    const detail =
      reason === 'queue_exhausted'
        ? { code: 'lock_wait_exhausted', message: 'Otra carga sigue activa' }
        : reason === 'deadline'
          ? { code: IMPORT_APPLY_JOB_DEADLINE_CODE, message: 'La carga esperó demasiado en la cola' }
          : undefined;
    let outcome: ImportApplyOutcome = 'skipped';
    if (await this.repo.moveRun(db, run, from, { status: first, error_detail: detail }, now)) {
      outcome = first as ImportApplyOutcome;
    } else if (
      await this.repo.moveRun(
        db,
        run,
        from,
        // A continuation keeps what its detail already said (e.g. `approval`).
        { status: 'partial', error_detail: detail ? { ...(run.error_detail ?? {}), ...detail } : undefined },
        now,
      )
    ) {
      // A continuation never ends in ready / cancelled (§13.2).
      outcome = 'partial';
    }
    // Only the owner releases: a «Continuar» may still hold its own keys.
    if (outcome !== 'skipped') await this.locks.releaseRun(run.public_id, keys);
    return outcome;
  }

  // ─── Load ───────────────────────────────────────────────────────────────

  /** Emits the `emit_pending` events of a resumed run (u3-05 hook, idempotent). */
  private async reemitPending(plans: readonly ImportApplyTablePlan[], state: LoadState): Promise<void> {
    const seen = new Set<ImportApplyHandler>();
    for (const p of plans) {
      if (!p.handler?.afterCommit || seen.has(p.handler)) continue;
      seen.add(p.handler);
      await this.afterCommit(p.handler, state);
    }
  }

  private async afterCommit(handler: ImportApplyHandler, state: LoadState): Promise<void> {
    if (!handler.afterCommit) return;
    try {
      await handler.afterCommit(state.run.public_id, state.data);
    } catch (error) {
      // The reconciler re-emits `emit_pending` effects (§13.4): never fatal.
      this.logger.warn(`[ImportApply] afterCommit ${handler.key} run=${state.run.public_id}: ${(error as Error)?.message}`);
    }
  }

  private async loadTables(plans: readonly ImportApplyTablePlan[], state: LoadState): Promise<LoopStop | null> {
    const db = this.tx.base();
    const { run } = state;
    for (const [index, plan] of plans.entries()) {
      if (plan.table.status === 'applied' || plan.table.status === 'failed') continue;
      if (!plan.handler || plan.forbidden) {
        const error: ImportApplyRowError = plan.forbidden
          ? IMPORT_APPLY_FORBIDDEN
          : { code: 'IMPORT_ROW_INVALID', message: 'Este destino todavía no se puede cargar.' };
        // One transaction: a crash in between never counts the errors twice.
        let marked: number;
        try {
          marked = await this.tx.run(async (tx) => {
            await this.assertOwner(tx, state);
            const n = await this.repo.markTableRowsError(tx, run.store_id, run.id, plan.table.id, error);
            await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { status: 'failed' });
            await this.repo.addCounters(tx, run.store_id, run.id, { ...emptyDelta(), errors: n });
            return n;
          }, IMPORT_LIMITS.tx.applyPage);
        } catch (failure) {
          if (failure instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
          throw failure;
        }
        plan.table.status = 'failed';
        state.delta.errors += marked;
        this.logger.warn(`[ImportApply] run=${run.public_id} table=${plan.table.id} ${plan.forbidden ? '403' : 'no handler'}`);
        continue;
      }
      const decisions = await this.repo.tableDecisions(db, run.store_id, run.id, plan.table.id);
      const approval = await this.requestApprovals(plan, decisions, state);
      if (approval) return approval;
      if (plan.table.status !== 'applying') {
        await this.repo.saveTable(db, run.store_id, run.id, plan.table.id, { status: 'applying' });
      }
      const stop =
        plan.atomicity === 'table'
          ? await this.applyTable(plan, decisions, state)
          : await this.applyPages(plan, decisions, state);
      if (stop) return stop;
      const more = plans.slice(index + 1).some((p) => p.table.status !== 'applied' && p.table.status !== 'failed');
      if (more) {
        const yielded = await this.yieldPoint(state);
        if (yielded) return yielded;
      }
    }
    return null;
  }

  /**
   * SP21: before the first transaction of a table, a handler with
   * `requestApprovals` opens the approval requests of the rows still ahead
   * (pages of 500, idempotent). Any pending one → `needs_input(approval)`.
   */
  private async requestApprovals(
    plan: ImportApplyTablePlan,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<LoopStop | null> {
    const handler = plan.handler;
    if (!handler?.requestApprovals) return null;
    const db = this.tx.base();
    const { run } = state;
    let after = plan.table.cursor.last_row_id;
    let required = 0;
    let approved = 0;
    let waiting = false;
    const held: ImportStagingRow[] = [];
    for (;;) {
      const rows = await this.repo.pageRows(db, run.store_id, run.id, plan.table.id, after, IMPORT_LIMITS.validatePageSize);
      if (rows.length === 0) break;
      try {
        await handler.requestApprovals(rows, { movement: plan.table.movement ?? undefined, decisions });
      } catch (error) {
        if (!isImportApprovalRequiredError(error)) throw error;
        if (error.status === 'pending') {
          waiting = true;
          required += error.required;
          approved += error.approved;
          if (held.length < APPROVAL_ROW_IDS_CAP) held.push(...rows);
        }
      }
      after = maxId(rows);
      if (rows.length < IMPORT_LIMITS.validatePageSize) break;
    }
    return waiting ? approvalStop(plan.table.id, { required, approved }, held) : null;
  }

  /** Pages of 100, one transaction each (§3.5 `atomicity: 'page'`). */
  private async applyPages(
    plan: ImportApplyTablePlan,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<LoopStop | null> {
    const db = this.tx.base();
    const { run } = state;
    const handler = plan.handler as ImportApplyHandler;
    let cursor = plan.table.cursor;
    for (;;) {
      const rows = await this.repo.pageRows(db, run.store_id, run.id, plan.table.id, cursor.last_row_id, IMPORT_LIMITS.applyPageSize);
      if (rows.length === 0) {
        await this.repo.saveTable(db, run.store_id, run.id, plan.table.id, { status: 'applied', cursor });
        plan.table.status = 'applied';
        return null;
      }
      let page: { cursor: ImportApplyCursor; delta: ImportApplyCountersDelta };
      try {
        page = await this.withRetry(handler, () =>
          this.tx.run(
            (tx) => this.writePage(tx, plan, rows, cursor, decisions, state, true),
            IMPORT_LIMITS.tx.applyPage,
          ),
        );
      } catch (error) {
        if (error instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
        if (isImportApprovalRequiredError(error) && error.status === 'pending') {
          return approvalStop(plan.table.id, error, rows);
        }
        const rejected = isImportApprovalRequiredError(error) && error.status === 'rejected';
        // Only a page the writer itself rejected (or whose approval was
        // rejected) is row data; the runner's SQL or the database failing is
        // infrastructure, and a best-effort writer may have half-written.
        if (!rejected && (!(error instanceof ImportHandlerPageError) || handler.undo !== 'exact')) {
          const cause = error instanceof ImportHandlerPageError ? error.original : error;
          this.logger.error(`[ImportApply] run=${run.public_id} table=${plan.table.id} infra: ${(cause as Error)?.message}`, (cause as Error)?.stack);
          return { kind: 'infra', code: 'apply_infra' };
        }
        // A deterministic failure of the page: its rows get the error and
        // the load goes on.
        this.logger.warn(`[ImportApply] run=${run.public_id} table=${plan.table.id} page failed: ${(error as Error)?.message}`);
        const rowError: ImportApplyRowError = rejected
          ? IMPORT_APPLY_APPROVAL_REJECTED
          : { code: 'IMPORT_ROW_INVALID', message: 'No se pudo cargar esta fila.' };
        try {
          page = await this.tx.run(async (tx) => {
            await this.assertOwner(tx, state);
            const next: ImportApplyCursor = { ...cursor, last_row_id: maxId(rows), pages_seen: cursor.pages_seen + 1 };
            await this.repo.markRowErrors(tx, run.store_id, run.id, rows.map((r) => ({ row_id: BigInt(r.id), error: rowError })));
            const delta = { ...emptyDelta(), errors: rows.length };
            await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { cursor: next });
            await this.repo.addCounters(tx, run.store_id, run.id, delta);
            return { cursor: next, delta };
          }, IMPORT_LIMITS.tx.applyPage);
        } catch (failure) {
          if (failure instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
          throw failure;
        }
      }
      cursor = page.cursor;
      plan.table.cursor = cursor;
      state.delta = addDelta(state.delta, page.delta);
      state.processed += rows.length;
      await this.afterCommit(handler, state);
      await this.progress(state, plan.target);
      const renewed = await this.renewAfterCommit(state);
      if (renewed) return renewed;
      if (rows.length === IMPORT_LIMITS.applyPageSize) {
        const yielded = await this.yieldPoint(state);
        if (yielded) return yielded;
      }
    }
  }

  /**
   * All or nothing (D9): every page of the table in ONE transaction; a row
   * error throws inside so nothing of the table remains, then the rows get
   * their errors and the table is `failed`; the rest of the run goes on.
   */
  private async applyTable(
    plan: ImportApplyTablePlan,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<LoopStop | null> {
    const { run } = state;
    const handler = plan.handler as ImportApplyHandler;
    let current: ImportStagingRow[] = [];
    try {
      const done = await this.withRetry(handler, () =>
        this.tx.run(async (tx) => {
          let cursor: ImportApplyCursor = plan.table.cursor;
          let delta = emptyDelta();
          let processed = 0;
          const errors: { row_id: bigint; error: ImportApplyRowError }[] = [];
          for (;;) {
            const rows = await this.repo.pageRows(tx, run.store_id, run.id, plan.table.id, cursor.last_row_id, IMPORT_LIMITS.applyPageSize);
            if (rows.length === 0) break;
            current = rows;
            const page = await this.writePage(tx, plan, rows, cursor, decisions, state, false);
            errors.push(...page.errors);
            cursor = page.cursor;
            delta = addDelta(delta, page.delta);
            processed += rows.length;
          }
          if (errors.length > 0) throw new ImportTableRejectedError(errors);
          // Last barrier right before the commit of the whole table.
          await this.assertOwner(tx, state);
          await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { status: 'applied', cursor });
          await this.repo.addCounters(tx, run.store_id, run.id, delta);
          return { cursor, delta, processed };
        }, IMPORT_LIMITS.tx.accountingTable),
      );
      plan.table.cursor = done.cursor;
      plan.table.status = 'applied';
      state.delta = addDelta(state.delta, done.delta);
      state.processed += done.processed;
      await this.afterCommit(handler, state);
      await this.progress(state, plan.target);
      return await this.renewAfterCommit(state);
    } catch (error) {
      if (error instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
      // Nothing of the table remains, so EVERY row of it gets an error: the
      // rows the writer rejected keep theirs, the rest say why they were not
      // loaded (all or nothing). A rejected approval or a deterministic throw
      // of an exact writer (same rule as a page, §3.5) fail the table as data.
      const approvalRejected = isImportApprovalRequiredError(error) && error.status === 'rejected';
      const thrown = error instanceof ImportHandlerPageError && handler.undo === 'exact';
      if (error instanceof ImportTableRejectedError || approvalRejected || thrown) {
        if (thrown) {
          this.logger.warn(`[ImportApply] run=${run.public_id} table=${plan.table.id} (all or nothing) writer failed: ${(error as Error)?.message}`);
        }
        const rest: ImportApplyRowError = approvalRejected
          ? IMPORT_APPLY_APPROVAL_REJECTED
          : thrown
            ? IMPORT_APPLY_TABLE_FAILED
            : IMPORT_APPLY_TABLE_ROLLED_BACK;
        const specific = error instanceof ImportTableRejectedError ? error.errors : [];
        let marked: number;
        try {
          marked = await this.tx.run(async (tx) => {
            await this.assertOwner(tx, state);
            await this.repo.markRowErrors(tx, run.store_id, run.id, specific);
            const others = await this.repo.markTableRowsError(tx, run.store_id, run.id, plan.table.id, rest);
            const n = specific.length + others;
            await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { status: 'failed' });
            await this.repo.addCounters(tx, run.store_id, run.id, { ...emptyDelta(), errors: n });
            return n;
          }, IMPORT_LIMITS.tx.applyPage);
        } catch (failure) {
          if (failure instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
          throw failure;
        }
        state.delta.errors += marked;
        plan.table.status = 'failed';
        return null;
      }
      if (isImportApprovalRequiredError(error) && error.status === 'pending') {
        return approvalStop(plan.table.id, error, current);
      }
      const cause = error instanceof ImportHandlerPageError ? error.original : error;
      this.logger.error(`[ImportApply] run=${run.public_id} table=${plan.table.id} (all or nothing): ${(cause as Error)?.message}`, (cause as Error)?.stack);
      return { kind: 'infra', code: 'apply_infra' };
    }
  }

  /**
   * One page inside `tx`: `snapshotBefore` → `applyPage` → `captureAfter`,
   * then the items (merged), their effects, the row errors and — when
   * `persist` — the cursor and the counters, all in the same transaction.
   */
  private async writePage(
    tx: ImportApplyDb,
    plan: ImportApplyTablePlan,
    rows: ImportStagingRow[],
    cursor: ImportApplyCursor,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
    persist: boolean,
  ): Promise<{ cursor: ImportApplyCursor; delta: ImportApplyCountersDelta; errors: { row_id: bigint; error: ImportApplyRowError }[] }> {
    const handler = plan.handler as ImportApplyHandler;
    const { run } = state;
    // Owner barrier inside the page transaction (§3.2): a job that lost the
    // run (reconciler + «Continuar») rolls its page back.
    await this.assertOwner(tx, state);
    const ctx: ImportApplyPageCtx = {
      tx,
      snapshot: state.data,
      run_public_id: run.public_id,
      source_module: importSourceModule(run.public_id),
      options: {
        // Only the rows of the table that waited for approval retry with it.
        approval: state.approvalTableId !== null && state.approvalTableId === String(plan.table.id),
        movement: plan.table.movement,
        decisions,
      },
    };
    const fields = handler.fields.map((f) => f.key);
    const updateIds = [...new Set(rows.filter((r) => r.action === 'update' && r.existing_id).map((r) => Number(r.existing_id)))];
    const before = updateIds.length > 0 ? await handlerCall(() => handler.snapshotBefore(updateIds, fields, ctx)) : {};
    const results = (await handlerCall(() => handler.applyPage(rows, ctx))) as ImportApplyRowResult[];
    // `after` of every written entity, read by the handler of ITS target: a
    // price change that a table of another target makes on a product merges
    // into the product's item with the product's columns (§4.2 rule 4).
    const entityOf = (r: ImportApplyRowResult): string => r.entity ?? plan.target;
    const readers = new Map<string, ImportApplyHandler>([[plan.target, handler]]);
    const byEntity = new Map<string, Set<number>>();
    for (const r of results) {
      if ((r.status !== 'created' && r.status !== 'updated') || typeof r.entity_id !== 'number') continue;
      const entity = entityOf(r);
      if (!readers.has(entity)) {
        const other = this.registry.has(entity as ImportTargetKey) ? this.registry.get(entity as ImportTargetKey) : null;
        if (!isApplyCapableHandler(other)) continue;
        readers.set(entity, other);
      }
      const ids = byEntity.get(entity) ?? new Set<number>();
      ids.add(r.entity_id);
      byEntity.set(entity, ids);
    }
    const after = new Map<string, Record<number, object>>();
    for (const [entity, ids] of byEntity) {
      const reader = readers.get(entity) as ImportApplyHandler;
      const columns = reader === handler ? fields : reader.fields.map((f) => f.key);
      after.set(entity, ((await handlerCall(() => reader.captureAfter([...ids], columns, ctx))) ?? {}) as Record<number, object>);
    }

    const byId = new Map(rows.map((r) => [String(r.id), r]));
    const delta = emptyDelta();
    const errors: { row_id: bigint; error: ImportApplyRowError }[] = [];
    const answered = new Set<string>();
    const now = new Date(this.clock.now());
    let written = 0;
    for (const result of results) {
      const row = byId.get(String(result.row_id));
      if (!row) continue;
      answered.add(String(row.id));
      if (result.status === 'error') {
        delta.errors += 1;
        errors.push({
          row_id: BigInt(row.id),
          error: {
            code: result.error?.code ?? 'IMPORT_ROW_INVALID',
            message: result.error?.message ?? 'Fila inválida',
            ...(result.error?.field ? { field: result.error.field } : {}),
          },
        });
        continue;
      }
      if (result.status === 'skipped') {
        delta.skipped += 1;
        continue;
      }
      const action = importItemActionOf(plan.target, result);
      if (!action) continue;
      if (result.status === 'created') delta.created += 1;
      else delta.updated += 1;
      written += 1;
      const entityId = typeof result.entity_id === 'number' ? result.entity_id : null;
      const afterColumns = entityId !== null ? importAfterColumns(after.get(entityOf(result))?.[entityId]) : null;
      // `before` keeps the same columns as `after`: the undo of the adapters
      // recomputes `after_hash` over `Object.keys(before)` (posterior change
      // check, bulk-import-target.adapter.ts), so a narrower `before` would
      // read as «changed after import». The 7-day purge (D15) clears it.
      const beforeColumns =
        result.status === 'updated' && entityId !== null ? importAfterColumns((before as Record<number, object>)[entityId]) : null;
      const itemId = await this.repo.upsertItem(tx, run, {
        table_id: plan.table.id,
        row_ref: row.row_ref,
        entity: result.entity ?? plan.target,
        entity_id: entityId,
        action,
        movement: result.movement ?? plan.table.movement ?? rowMovement(row.action),
        group_key: row.group_key ?? null,
        undo_mode: handler.undo,
        normalized_row: { row_ref: row.row_ref, data: row.data },
        before: beforeColumns,
        after: afterColumns,
        after_hash: afterColumns ? computeImportAfterHash(afterColumns, Object.keys(afterColumns)) : null,
        receipt: result.receipt ?? null,
        applied_at: now,
      });
      if (result.effects?.length) await this.repo.insertEffects(tx, run, itemId, result.effects);
    }
    // A row the handler did not answer was not written.
    for (const row of rows) {
      if (!answered.has(String(row.id))) delta.skipped += 1;
    }
    if (persist && errors.length > 0) await this.repo.markRowErrors(tx, run.store_id, run.id, errors);
    const next: ImportApplyCursor = {
      last_row_id: maxId(rows),
      pages_done: cursor.pages_done + (written > 0 ? 1 : 0),
      pages_seen: cursor.pages_seen + 1,
    };
    if (persist) {
      await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { cursor: next });
      await this.repo.addCounters(tx, run.store_id, run.id, delta);
    }
    return { cursor: next, delta, errors };
  }

  /**
   * Throws `ImportApplyOwnershipLostError` when `jobId` no longer owns the
   * run. Inside a business transaction it only READS (`isOwner`): a write
   * here would hold the row lock of `import_runs` for the whole transaction
   * (10 min in an accounting table) and freeze the heartbeat (§13.4).
   */
  private async assertOwner(tx: ImportApplyDb, state: LoadState): Promise<void> {
    const { run, jobId } = state;
    if (!(await this.repo.isOwner(tx, run.store_id, run.id, jobId))) {
      throw new ImportApplyOwnershipLostError();
    }
  }

  /**
   * After a committed page or table: heartbeat + owner check OUTSIDE the
   * transaction, THEN the renewal of the keys. A job that lost the run
   * (reconciler, «Continuar») never re-takes keys the reconciler released.
   */
  private async renewAfterCommit(state: LoadState): Promise<LoopStop | null> {
    const { run, jobId } = state;
    if (!(await this.repo.touch(this.tx.base(), run.store_id, run.id, jobId, new Date(this.clock.now())))) {
      return { kind: 'lost' };
    }
    if ((await this.locks.renewAll(run.public_id, state.keys)) > 0) return { kind: 'infra', code: 'lock_lost' };
    return null;
  }

  /** Retries a page on transient errors with `IMPORT_RETRY_BACKOFF_MS` (§13.4). */
  private async withRetry<T>(handler: ImportApplyHandler, fn: () => Promise<T>): Promise<T> {
    // Only `undo: 'exact'` handlers retry blindly: a best-effort page may have
    // half-written outside the transaction and needs reconciliation first.
    const retries = handler.undo === 'exact' ? IMPORT_RETRY_BACKOFF_MS : [];
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await fn();
      } catch (error) {
        if (attempt >= retries.length || !isTransientApplyError(error)) throw error;
        await this.clock.sleep(retries[attempt]);
      }
    }
  }

  /** Between pages: «Descartar», then the 55-minute plan and SIGTERM. */
  private async yieldPoint(state: LoadState): Promise<LoopStop | null> {
    if (await this.signals.cancelRequested(state.run.public_id)) return { kind: 'cancel' };
    if (this.signals.shutdownRequested()) return { kind: 'chain' };
    if (this.clock.now() - state.started >= IMPORT_LIMITS.applyChainAfterMs) return { kind: 'chain' };
    return null;
  }

  /**
   * The load's bar (§13.1 «Carga»): ETA from the measured speed, written at
   * most every 5 s (at once on a new table) and sent to the author on every
   * page (the publisher throttles to 1 event/s).
   */
  private async progress(state: LoadState, target: ImportTargetKey): Promise<void> {
    const { run } = state;
    try {
      const apply: StageProgress = {
        stage: 'apply',
        phase: 'apply',
        status: 'running',
        unit: 'rows',
        done: state.processed,
        total: state.total,
        target,
        counts: {
          total: state.total,
          processed: state.processed,
          created: state.delta.created,
          updated: state.delta.updated,
          failed: state.delta.errors,
          skipped: state.delta.skipped,
        },
        message: 'Cargando',
      };
      const step = state.cadence.step([...state.stage.filter((s) => s.stage !== 'apply'), apply]);
      if (step.persist) {
        state.stage = await this.repo.saveProgress(this.tx.base(), run.store_id, run.id, 'applying', state.stage, step.progress[step.progress.length - 1]);
        state.stageDirty = false;
      } else {
        state.stage = step.progress;
        state.stageDirty = true;
      }
      await this.progressPublisher?.publish(run, 'applying', state.stage);
    } catch (error) {
      this.logger.warn(`[ImportApply] progress run=${run.public_id}: ${(error as Error)?.message}`);
    }
  }

  /** Writes the last report the 5-second cadence held back (end of the job). */
  private async flushProgress(state: LoadState): Promise<void> {
    if (!state.stageDirty) return;
    const { run } = state;
    const apply = state.stage.find((s) => s.stage === 'apply');
    if (!apply) return;
    try {
      state.stage = await this.repo.saveProgress(this.tx.base(), run.store_id, run.id, 'applying', state.stage, apply);
      state.stageDirty = false;
    } catch (error) {
      this.logger.warn(`[ImportApply] progress run=${run.public_id}: ${(error as Error)?.message}`);
    }
  }

  // ─── Exits ──────────────────────────────────────────────────────────────

  /**
   * Leaves the job early (§13.2): chain (stays `applying`), approval, cancel
   * or an infrastructure stop. Every exit of `applying` releases the locks.
   */
  private async exit(
    run: ImportApplyRunRow,
    jobId: string,
    keys: string[],
    stop: LoopStop,
  ): Promise<ImportApplyOutcome> {
    const db = this.tx.base();
    const now = new Date(this.clock.now());
    const from = { status: 'applying' as const, job_id: jobId };

    // Another job owns the run: it also owns the locks (same value).
    if (stop.kind === 'lost') return 'skipped';

    if (stop.kind === 'chain') {
      // §3.2: keep every lock (renewed) and the owner; the processor moves
      // this same job back to the queue, so the run never leaves `applying`,
      // never goes through `queued` and needs no `Queue` connection (closed
      // early by Nest on SIGTERM). A lost lock stops the run instead.
      if (!(await this.repo.touch(db, run.store_id, run.id, jobId, now))) return 'skipped';
      if ((await this.locks.renewAll(run.public_id, keys)) > 0) {
        return this.exit(run, jobId, keys, { kind: 'infra', code: 'lock_lost' });
      }
      return 'chained';
    }

    let outcome: ImportApplyOutcome = 'skipped';
    if (stop.kind === 'approval') {
      const moved = await this.repo.moveRun(
        db,
        run,
        from,
        {
          status: 'needs_input',
          needs_input_reason: 'approval' as NeedsInputReason,
          error_detail: {
            ...(run.error_detail ?? {}),
            approval: {
              table_id: stop.table_id.toString(),
              required: stop.required,
              approved: stop.approved,
              pending: stop.pending,
              row_ids: stop.row_ids,
            },
          },
        },
        now,
      );
      outcome = moved ? 'needs_input' : 'skipped';
    } else {
      const first: ImportRunStatus = stop.kind === 'cancel' ? 'cancelled' : 'ready';
      const detail = stop.kind === 'infra' ? { code: stop.code } : undefined;
      if (await this.repo.moveRun(db, run, from, { status: first, error_detail: detail }, now)) {
        outcome = first as ImportApplyOutcome;
      } else if (await this.repo.moveRun(db, run, from, { status: 'partial', error_detail: detail }, now)) {
        outcome = 'partial';
      }
    }
    // Only the owner that moved the run releases (every key of the run).
    if (outcome !== 'skipped') await this.locks.releaseRun(run.public_id, keys);
    return outcome;
  }

  /**
   * End of the load: `completed` when something was written (or it is a
   * continuation), otherwise `failed` (`apply_nothing_applied`: data or
   * permissions, §13.2). The first exit fixes `completed_at` / `undo_until`.
   */
  private async finish(state: LoadState, plans: readonly ImportApplyTablePlan[]): Promise<ImportApplyOutcome> {
    const db = this.tx.base();
    const { run, jobId, keys } = state;
    const now = new Date(this.clock.now());
    const from = { status: 'applying' as const, job_id: jobId };
    const applied = (await this.repo.pagesDone(db, run.store_id, run.id)) > 0 || run.completed_at !== null;
    let detail: Record<string, unknown> | undefined;
    if (run.error_detail?.approval) {
      // The approval wait is over: the run no longer shows it.
      const { approval: _done, ...rest } = run.error_detail;
      void _done;
      detail = rest;
    }
    const moved = applied
      ? await this.repo.moveRun(db, run, from, { status: 'completed', ...(detail ? { error_detail: detail } : {}) }, now)
      : await this.repo.moveRun(db, run, from, { status: 'failed', failure_code: 'apply_nothing_applied' }, now);
    if (!moved) return 'skipped';
    // Every key of the run, also those of tables applied by an earlier job.
    await this.locks.releaseRun(run.public_id, keys);
    if (applied) await this.remember(run, plans);
    return applied ? 'completed' : 'failed';
  }

  /**
   * Stage 10 (§3.3 «Cuándo aprende C»): the mapping cache learns from the
   * confirmed and applied run. Best effort: never throws nor changes the run.
   */
  private async remember(run: ImportApplyRunRow, plans: readonly ImportApplyTablePlan[]): Promise<void> {
    if (!this.cascade) return;
    try {
      const sources = await this.tx.base().import_sources.findMany({
        where: { run_id: run.id, store_id: run.store_id },
        select: { id: true, format_class: true },
      });
      const formats = new Map(sources.map((s) => [s.id, s.format_class]));
      const tables = plans
        .filter((p) => p.table.status === 'applied')
        .flatMap((p) => {
          const format = formats.get(p.table.source_id);
          if (!isFormatClass(format) || !Array.isArray(p.table.column_map)) return [];
          const columns = (p.table.column_map as Record<string, unknown>[]).filter(
            (c) => typeof c?.column_index === 'number' && Number.isSafeInteger(c.column_index) && Number(c.column_index) >= 0,
          );
          // Headers by column index (the cache pairs `column_index` with them).
          const headers: string[] = [];
          for (const c of columns) headers[Number(c.column_index)] = String(c.header ?? '');
          return [
            {
              headers: Array.from(headers, (h) => h ?? ''),
              format,
              target_key: p.target,
              movement: p.table.movement,
              column_map: columns.map((c) => ({
                column_index: Number(c.column_index),
                field: typeof c.field === 'string' ? c.field : null,
              })),
            },
          ];
        });
      if (tables.length > 0) {
        await this.cascade.rememberConfirmed({ store_id: run.store_id, organization_id: run.organization_id, tables });
      }
    } catch (error) {
      this.logger.warn(`[ImportApply] mapping cache run=${run.public_id}: ${(error as Error)?.message}`);
    }
  }
}

export type { ImportJobSnapshot };
