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
import {
  hasAdoptionHook,
  isMarked,
  markedIds,
  nextPageMark,
  reconcileInterrupted,
  remainingMark,
  type ImportOriginals,
  type ImportPageMark,
} from '../match/import-interrupted';
import { hasExistingHooks, importKeepsExisting, type ImportExistingVerdict, type ImportExistingVerdicts, type ImportMatchRow } from '../match/import-existing.types';
import type {
  DerivedTargetRow,
  ImportJobSnapshot,
  RowGroup,
} from '../contracts/import-target-handler.types';
import {
  IMPORT_CHOICE_TARGETS,
  IMPORT_CHOSEN_MOVEMENT,
  IMPORT_CHOSEN_STOCK_MOVEMENT,
  hasChoiceHooks,
  isChangingChoice,
  isChosenRow,
  mappedFields,
  shownChanges,
  type ImportChosenRow,
} from '../match/import-existing-choice';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { computeImportAfterHash } from '../adapters/bulk-import-target.adapter';
import { ImportCascadeService } from '../classify/cascade/import-cascade.service';
import { saveLoadedRows, saveStagedRows } from '../outcomes/import-row-outcomes.store';
import type { ImportLoadedRow } from '../outcomes/import-row-outcomes.types';
import { recheckLateCounts, type LateCounts } from './import-chosen-rows';
import { ImportApplyLockService, type ImportStoreLockPlan } from './import-apply-lock.service';
import { balanceBeforeItsStock } from './import-apply-order';
import { ImportStockTimeOverError, ImportStockWriteLostError, isDeadlock, isLockTimeout } from './import-apply-db-failure';
import { countInCursor, importLoadModules } from './import-apply-pages';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { ImportProgressCadence } from '../progress/import-progress.cadence';
import {
  ImportApplyRepository,
  type ImportApplyCountersDelta,
  type ImportApplyDb,
  type ImportApplyGroupPage,
  type ImportApplyRunRow,
  type ImportApplyTableRow,
  IMPORT_LATE_STOCK_REASONS,
  stockNoticeOf,
} from './import-apply.repository';
import {
  STOCK_MOVEMENTS,
  STOCK_TARGET,
  askImportApprovals,
  importAdjustmentsExcluded,
  importApprovalRequest,
  importApprovalWithdrawal,
  importStockHandler,
  importWaitingTable,
  writesColumnStock,
} from './import-apply-approvals';
import {
  ImportApplyClock,
  ImportApplyPermissionsReader,
  ImportApplySignals,
  ImportApplyTransactions,
} from './import-apply.ports';
import {
  IMPORT_APPLY_APPROVAL_REJECTED,
  IMPORT_APPLY_TABLE_FAILED,
  IMPORT_TABLE_CODE_CONFLICT,
  ImportTableError,
  IMPORT_APPLY_TABLE_ROLLED_BACK,
  IMPORT_APPLY_FORBIDDEN,
  IMPORT_APPLY_HEAD_REJECTED,
  IMPORT_APPLY_NOT_WRITTEN,
  IMPORT_APPLY_INTERRUPTED,
  IMPORT_STOCK_NOT_LOADED,
  IMPORT_APPLY_JOB_DEADLINE_CODE,
  importAfterColumns,
  importApplyJobExpired,
  importItemActionOf,
  isApplyCapableHandler,
  IMPORT_COUNT_EXCLUDED,
  importFoldedRecord,
  importResultRecord,
  isImportApprovalRequiredError,
  rowsWithoutStockOwner,
  type ImportDerivedRow,
  stockColumnMovement,
  type ImportApplyCursor,
  type ImportApplyHandler,
  type ImportApplyJobData,
  type ImportApplyOutcome,
  type ImportApplyPageCtx,
  type ImportApplyRowError,
  type ImportApplyRowResult,
  type ImportPrepareControl,
  type ImportStockNotLoaded,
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
  /** Already loaded, with rows whose stock may still go in ({@link ImportApplyRunner.resumeLateStock}). */
  late_stock?: boolean;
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

/** The writer met a code someone else created at the same time (`IMPORT_TABLE_CODE_CONFLICT`). */
function isCodeConflict(error: unknown): error is ImportHandlerPageError {
  return error instanceof ImportHandlerPageError && (error.original as { code?: unknown } | null)?.code === IMPORT_TABLE_CODE_CONFLICT;
}

/** What an all-or-nothing handler says about its whole table. */
function tableErrorOf(error: unknown): ImportTableError | null {
  return error instanceof ImportHandlerPageError && error.original instanceof ImportTableError ? error.original : null;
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
  error: { required: number; approved: number; rejected?: number; pending?: number },
  rows: readonly ImportStagingRow[],
): ApprovalStop => ({
  kind: 'approval',
  table_id,
  required: error.required,
  approved: error.approved,
  // Nobody waits for a rejected one.
  pending: error.pending ?? Math.max(0, error.required - error.approved - (error.rejected ?? 0)),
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

/**
 * Targets whose key has no unique index: a record created between the check
 * of the repeated rows and the writer would be repeated. They are checked once
 * more inside the page, right before the writer.
 */
const TARGETS_WITHOUT_UNIQUE_KEY: ReadonlySet<ImportTargetKey> = new Set<ImportTargetKey>(['suppliers']);

/** Savepoint of each part of the derived stock, inside the page transaction. */
const STOCK_SAVEPOINT = 'import_apply_stock';

/**
 * Rows of a page that also writes the stock of its «Cantidad» (u6-33).
 * Measured with 100 (u6-qa1, D5): on a loaded machine saving the products
 * took up to 8.2 s and their stock up to 4.8 s in the pages that did fit;
 * together, the 13 s of `STOCK_BUDGET_MS`. Half the rows leave half of the
 * page for a server twice as slow.
 */
const STOCK_PAGE_ROWS = 50;

/** Retries, for the whole page, of rows whose stock met a deadlock (Postgres takes 1 s to see each one). */
const STOCK_DEADLOCK_RETRIES = 2;

/** Longest wait for a product another operation holds; above the 1 s Postgres takes to see a deadlock. */
const STOCK_LOCK_WAIT_MS = 2_000;

/** The same while looking for which product is busy: that one waits the whole time later, alone. */
const STOCK_LOCK_PROBE_MS = 250;

/** The same for the repeated records the person chose to change: what is left goes to their stock. */
const CHOSEN_ROWS_BUDGET_MS = IMPORT_LIMITS.tx.applyPage.timeout - 5_000;

/**
 * Time from the start of the page after which no more stock is tried: the
 * rest of the transaction (`IMPORT_LIMITS.tx.applyPage`, 15 s) saves what was
 * written. Past it the page would roll back whole over a busy product.
 */
const STOCK_BUDGET_MS = IMPORT_LIMITS.tx.applyPage.timeout - 2_000;

/**
 * Transactions of its own that a page gives, after its commit, to the stock
 * that did not fit in it (u5-37). With other loads on the server, saving the
 * products alone may take the 13 s: 747 of 12,000 products stayed without
 * their stock (u5-15).
 *
 * It bounds the rounds, not the time of the page: each one is a transaction
 * of up to 15 s, and one the database cuts is repeated after 2, 4 and 8 s
 * (`IMPORT_RETRY_BACKOFF_MS`): a minute for a page when nothing fails, about
 * five if every try of every round ran out its time. The
 * heartbeat keeps beating, the keys are renewed after each round, and
 * «Descartar» and a shutdown are read before each one.
 */
const LATE_STOCK_ROUNDS = 4;

/** Time a load that ended gives to putting the initial stock back; what is left goes to the reconciler. */
const SETTLE_MAX_MS = 10 * 60_000;

/** What a row of the file says when its stock failed without a reason of its own. */
const STOCK_FAILED: Pick<ImportStockNotLoaded, 'reason' | 'message'> = {
  reason: 'write_failed',
  message: 'no se pudo registrar la existencia',
};

/** And when another operation kept the product busy. */
const STOCK_BUSY: Pick<ImportStockNotLoaded, 'reason' | 'message'> = {
  reason: 'stock_busy',
  message: 'otra operación estaba usando el producto en ese momento',
};

/** And when the page had no time left for it, tried or not. */
const STOCK_NO_TIME: Pick<ImportStockNotLoaded, 'reason' | 'message'> = {
  reason: 'stock_no_time',
  message: 'no alcanzó el tiempo para cargar su cantidad',
};

/** And when a count left for after its page found another stock than the approved one (u5-40). */
const STOCK_MOVED: Pick<ImportStockNotLoaded, 'reason' | 'message'> = {
  reason: 'stock_moved',
  message: 'hubo movimientos de este producto durante la carga; vuelve a contarlo',
};

/** Reasons that say nothing of the row: its stock may go in as soon as there is time for it. */
const LATE_STOCK_REASONS: ReadonlySet<string> = new Set(IMPORT_LATE_STOCK_REASONS);

/** A row already committed whose stock is tried again on its own ({@link LATE_STOCK_ROUNDS}). */
interface LateStockRow {
  row: ImportStagingRow;
  derived: ImportDerivedRow;
  /** Result of the row once its stock is in. */
  loaded: ImportLoadedRow;
  /** Its page left it as «sin cambios» because it only brings the count. */
  count_only: boolean;
  /** Read from the database after a cut: anything may have happened to its product since that instant. */
  resumed?: Date;
}

/** What the notice of a row keeps to load its stock after a cut (`late`); the rest is in the row. */
type KeptLateStock = Pick<LateStockRow, 'count_only'> & {
  /** When its page was written, by the clock of the database: what moved before does not say someone loaded it by hand. */
  since: string;
  derived: Pick<ImportDerivedRow, 'data' | 'group_key' | 'movement'>;
  loaded: Omit<ImportLoadedRow, 'row_id'>;
};

const keptOf = ({ derived, loaded: { row_id: _row, ...loaded }, count_only }: LateStockRow, since: Date): KeptLateStock => ({
  count_only,
  since: since.toISOString(),
  derived: { data: derived.data, group_key: derived.group_key, movement: derived.movement },
  loaded,
});

/** How the try of a part of the stock ended; `rejected` = the target threw over its data. */
type StockAttempt = 'written' | 'busy' | 'deadlock' | 'no_time' | 'rejected';

const isFormatClass = (value: unknown): value is ImportFormatClass =>
  typeof value === 'string' && (IMPORT_FORMAT_CLASSES as readonly string[]).includes(value);

const emptyDelta = (): ImportApplyCountersDelta => ({ created: 0, updated: 0, skipped: 0, errors: 0 });

const addDelta = (a: ImportApplyCountersDelta, b: ImportApplyCountersDelta): ImportApplyCountersDelta => ({
  created: a.created + b.created,
  updated: a.updated + b.updated,
  skipped: a.skipped + b.skipped,
  errors: a.errors + b.errors,
});

const lateRowsOf = (notices: readonly ImportStockNotLoaded[]): Set<number> =>
  new Set(notices.filter((notice) => LATE_STOCK_REASONS.has(notice.reason)).map((notice) => notice.row_id));

/** Result of an adjustment the person left out (card `approval`): neither loaded nor an error. */
const leftOut = (row_id: number): ImportLoadedRow => ({ row_id, outcome: 'excluded', failure_code: 'excluded_by_decision' });

/** Some of `rows` was marked by an interrupted attempt. */
const isMarkedAny = (mark: ImportPageMark | null, rows: readonly ImportMatchRow[]): boolean => rows.some((row) => isMarked(mark, row.id));

const rowErrorOf = ({ code, message, field }: { code: string; message: string; field?: string }): ImportApplyRowError => ({
  code,
  message,
  ...(field ? { field } : {}),
});

const maxId = (rows: readonly ImportStagingRow[]): string =>
  rows.reduce((max, r) => (BigInt(r.id) > max ? BigInt(r.id) : max), 0n).toString();

const rowMovement = (action: string): MovementKind | null =>
  action === 'create' ? 'create' : action === 'update' ? 'update' : null;

/** What was decided of the rows of a page before writing it. */
interface OpenedPage {
  /** Rows that do not reach the writer, with their error. */
  rejected: Map<number, ImportApplyRowError>;
  /** Rows an interrupted attempt already wrote, with the answer of the handler. */
  adopted: Map<number, ImportApplyRowResult>;
  /** Mark an earlier attempt of the page left. */
  pending: ImportPageMark | null;
  /** What the records the page changes said before its first attempt. */
  originals?: ImportOriginals;
}

/** The records `rows` change, as they are now. */
const originalsOf = async (handler: ImportApplyHandler, rows: ImportMatchRow[], ctx: ImportApplyPageCtx): Promise<ImportOriginals> =>
  handler.originalsOf
    ? handler.originalsOf(rows, ctx)
    : {
        [handler.key]: (await handler.snapshotBefore(
          [...new Set(rows.map((row) => Number(row.existing_id)))],
          handler.fields.map((field) => field.key),
          ctx,
        )) as Record<number, Record<string, unknown>>,
      };

const newPage = (): OpenedPage => ({ rejected: new Map(), adopted: new Map(), pending: null });

/** Confirmed with «Guardar archivo»: nothing of it loads (§18.2). */
const isSaveOnly = (run: ImportApplyRunRow): boolean =>
  (run.context?.confirm as { mode?: unknown } | undefined)?.mode === 'save_only';

/** Run state the loop carries between tables and pages. */
interface LoadState {
  run: ImportApplyRunRow;
  /** Every table of the run, in load order. */
  plans: readonly ImportApplyTablePlan[];
  data: ImportApplyJobData;
  /** Permissions of the person, read again when this job started. */
  granted: readonly string[] | 'all';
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
  /** Events of the last page, sent while the next one is written; never rejects. */
  emitting?: Promise<void>;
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
 *   `atomicity` are fixed on the first start. The balance goes before the
 *   stock it already includes (`balanceBeforeItsStock`).
 * - **Atomicity** (D9, §5.3.4): pages of up to 100 rows (50 when the table
 *   also writes the stock of its «Cantidad»; fewer when the target declares
 *   `maxRowsPerPage`), always whole groups (`group_key`), in
 *   one transaction each, with
 *   the business write, `import_run_items`, `import_run_effects`, the cursor
 *   and the counters inside; accounting targets (`IMPORT_ALL_OR_NOTHING_TARGETS`)
 *   are ONE transaction per table: a row error rolls the whole table back.
 * - **Catalogue and stock of a Products table** (§5.4, u6-25): the
 *   categories and brands of a page are created and committed before it
 *   (`prepareReferences`); its «Cantidad» is loaded inside the page
 *   transaction by the stock target (`stockRows`), in savepoints: a stock
 *   that cannot be loaded leaves the product and a notice on its row.
 * - **Locks** (C5): every key of every store the run writes, at start, all
 *   or nothing; renewed each page; released by compare-and-delete when the
 *   run leaves `applying`. A chained job keeps them.
 * - **Interrupted page** (§13.4, u6-26): a writer that commits on its own
 *   (`undo` other than `exact`) leaves `import_tables.page_mark` before its
 *   page and the commit of the page removes it. With the mark still there,
 *   the page first adopts what the interrupted attempt created
 *   (`reconcileInterrupted`) and only the rest reaches the writer.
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

    if (isSaveOnly(run)) return this.saveOnly(run, jobId);

    const granted = await this.permissions.current(data);
    const plans = await this.plan(db, run, granted);
    // Affected stores first, then «Cargar» in each of them, and only then the
    // keys: a table that ends denied (403) or without a handler never writes,
    // so it neither takes nor waits for the keys of its stores.
    await this.resolveAffectedStores(db, run, plans);
    await this.recheckAffectedStores(db, run, data, plans);
    await this.findLateStock(db, run, plans);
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
      if (run.cancel_requested_at || (await this.signals.cancelRequested(run.public_id, jobId))) {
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
        plans,
        data,
        granted,
        jobId,
        keys,
        started,
        approvalTableId: importWaitingTable(current.error_detail),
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
      const early = (await this.signals.cancelRequested(run.public_id, jobId)) ? ({ kind: 'cancel' } as const) : null;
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

  /**
   * «Guardar archivo» (§18.2): the file was kept when the person confirmed and
   * there is nothing to load. No table is planned, no adapter is called and no
   * lock is taken: the run ends `completed` with 0 created and its count.
   */
  private async saveOnly(run: ImportApplyRunRow, jobId: string): Promise<ImportApplyOutcome> {
    const db = this.tx.base();
    if (run.status === 'queued') {
      if (run.cancel_requested_at || (await this.signals.cancelRequested(run.public_id, jobId))) {
        return this.stopQueued(run, jobId, [], 'cancel');
      }
      if (!(await this.repo.claimApplying(db, run.store_id, run.id, jobId, new Date(this.clock.now())))) return 'skipped';
    }
    const from = { status: 'applying' as const, job_id: jobId };
    return (await this.repo.moveRun(db, run, from, { status: 'completed' }, new Date(this.clock.now()))) ? 'completed' : 'skipped';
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
    const usual = [...tables].sort(
      (a, b) =>
        order0(a) - order0(b) ||
        rank(a.target_key) - rank(b.target_key) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    const sorted = await balanceBeforeItsStock(usual, (t) => this.repo.tableDecisions(db, run.store_id, run.id, t.id));
    // A retry keeps the order of its original, where the answer may have been another one.
    const moved = sorted !== usual;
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
        apply_order: moved ? index + 1 : (table.apply_order ?? maxOrder + index - ordered + 1),
        forbidden,
        affected_store_ids: [],
      });
    }
    if (moved || plans.some((p) => p.table.apply_order === null || p.table.atomicity !== p.atomicity)) {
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
    // Rows of a table that only creates whose record the person chose to change (§18.4.3).
    const chosen =
      table.movement === 'create' &&
      IMPORT_CHOICE_TARGETS.includes(table.target_key) &&
      (await this.repo.rowActions(db, run.store_id, run.id, table.id, table.cursor.last_row_id)).includes('update');
    const movements: MovementKind[] = table.movement
      ? [table.movement, ...(chosen ? [IMPORT_CHOSEN_MOVEMENT] : [])]
      : (await this.repo.rowActions(db, run.store_id, run.id, table.id, table.cursor.last_row_id))
          .map(rowMovement)
          .filter((m): m is MovementKind => m !== null);
    for (const movement of movements) {
      // Fail closed: a movement the handler does not declare is denied.
      if (!importPermissionsSatisfied(granted, handler.requiredPermission[movement])) return false;
    }
    const besides = (await handler.loadPermissions?.({ organization_id: run.organization_id, store_id: run.store_id })) ?? [];
    if (!besides.every((permission) => granted.includes(permission))) return false;
    const counts = chosen && table.column_movements.some((movement) => STOCK_MOVEMENTS.has(movement));
    for (const movement of [...table.column_movements, ...(counts ? [IMPORT_CHOSEN_STOCK_MOVEMENT] : [])]) {
      if (STOCK_MOVEMENTS.has(movement) && !importCanLoad(STOCK_TARGET, movement, granted)) {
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
      writesColumnStock(p.table) || (p.table.movement && STOCK_MOVEMENTS.has(p.table.movement))
        ? [p.target, STOCK_TARGET]
        : [p.target];
    const writes = plans.filter((p) => p.handler && !p.forbidden && (isPending(p) || p.late_stock));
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
      // A Products table with a quantity column also left stock events.
      const stock = p.handler?.stockRows && writesColumnStock(p.table) ? this.stockHandler() : null;
      for (const handler of [p.handler, stock]) {
        if (!handler?.afterCommit || seen.has(handler)) continue;
        seen.add(handler);
        await this.afterCommit(handler, state);
      }
    }
  }

  /** Handler of the rows a page derives; `null` when it is not registered. */
  private stockHandler(): ImportApplyHandler | null {
    return importStockHandler(this.registry);
  }

  /**
   * One emission at a time: it reads the `emit_pending` effects of the whole
   * run, so two at once would send the same event twice.
   */
  private async afterCommit(handler: ImportApplyHandler, state: LoadState): Promise<void> {
    if (!handler.afterCommit) return;
    await state.emitting;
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
      if (plan.table.status === 'applied' && plan.late_stock) {
        const stop = await this.resumeLateStock(plan, await this.repo.tableDecisions(db, run.store_id, run.id, plan.table.id), state);
        if (stop) return stop;
      }
      if (plan.table.status === 'applied' || plan.table.status === 'failed') continue;
      if (!plan.handler || plan.forbidden) {
        const error: ImportApplyRowError = plan.forbidden
          ? IMPORT_APPLY_FORBIDDEN
          : { code: 'IMPORT_ROW_INVALID', message: 'Este destino todavía no se puede cargar.' };
        // One transaction: a crash in between never counts the errors twice.
        let marked: { errors: number; cursor: ImportApplyCursor };
        try {
          marked = await this.tx.run(async (tx) => {
            await this.assertOwner(tx, state);
            // A page cut in the middle may have left its records, or changed
            // the ones of the store: those rows say so, like when nothing in
            // the store can be told apart.
            const cut = plan.table.page_mark ? markedIds(plan.table.page_mark) : [];
            await this.repo.markRowErrors(tx, run.store_id, run.id, cut.map((id) => ({ row_id: BigInt(id), error: IMPORT_APPLY_INTERRUPTED })));
            const rest = await this.repo.markTableRowsError(
              tx,
              run.store_id,
              run.id,
              { id: plan.table.id, last_row_id: plan.table.cursor.last_row_id },
              error,
            );
            const errors = cut.length + rest;
            const cursor = countInCursor(plan.table.cursor, { errors });
            await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { status: 'failed', cursor });
            await this.repo.addCounters(tx, run.store_id, run.id, { ...emptyDelta(), errors });
            await saveStagedRows(tx, run, { table_id: plan.table.id });
            return { errors, cursor };
          }, IMPORT_LIMITS.tx.applyPage);
        } catch (failure) {
          if (failure instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
          throw failure;
        }
        plan.table.status = 'failed';
        plan.table.cursor = marked.cursor;
        state.delta.errors += marked.errors;
        this.logger.warn(`[ImportApply] run=${run.public_id} table=${plan.table.id} ${plan.forbidden ? '403' : 'no handler'}`);
        continue;
      }
      const decisions = await this.repo.tableDecisions(db, run.store_id, run.id, plan.table.id);
      const unprepared = await this.prepareTable(plan, decisions, state);
      if (unprepared) return unprepared;
      const ungrouped = await this.fixGroups(plan, state);
      if (ungrouped) return ungrouped;
      const withdrawn = await this.withdrawApprovals(plan, decisions, state);
      if (withdrawn) return withdrawn;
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
   * Committed step of the handler before its table (`prepareTable`). A failure
   * leaves the table as it was, to be tried again: it says nothing of its rows.
   */
  private async prepareTable(
    plan: ImportApplyTablePlan,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<LoopStop | null> {
    const handler = plan.handler;
    if (!handler?.prepareTable) return null;
    const { run, jobId } = state;
    if (!(await this.repo.isOwner(this.tx.base(), run.store_id, run.id, jobId))) return { kind: 'lost' };
    let stop: LoopStop | null = null;
    const control: ImportPrepareControl = {
      table_id: plan.table.id,
      assertOwner: (tx) => this.assertOwner(tx, state),
      shouldStop: async () => {
        stop = (await this.renewAfterCommit(state)) ?? (await this.yieldPoint(state));
        return stop !== null;
      },
      report: (message) => this.progress(state, plan.target, message),
    };
    try {
      const ended = await this.retryTransient(IMPORT_RETRY_BACKOFF_MS, () => handler.prepareTable!(state.data, decisions, state.granted, control));
      return ended === 'stopped' ? stop : null;
    } catch (error) {
      if (error instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
      this.logger.error(`[ImportApply] run=${run.public_id} table=${plan.table.id} prepare: ${(error as Error)?.message}`, (error as Error)?.stack);
      return { kind: 'infra', code: 'apply_infra' };
    }
  }

  /**
   * SP21: before the first transaction of a table, opens the approval requests
   * of the rows still ahead (idempotent). Any pending one →
   * `needs_input(approval)`; the reconciler asks for the same ones.
   */
  private async requestApprovals(
    plan: ImportApplyTablePlan,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<LoopStop | null> {
    const request = importApprovalRequest(this.registry, plan.handler, plan.table, decisions);
    if (!request) return null;
    const asked = await askImportApprovals(this.repo, this.tx.base(), state.run, plan.table, request, APPROVAL_ROW_IDS_CAP);
    return asked.waiting ? approvalStop(plan.table.id, asked, asked.held) : null;
  }

  /**
   * «Excluir ajustes y seguir»: the table is not going to load its
   * adjustments, so the requests it opened and nobody answered are closed.
   * Idempotent: a load cut here does it again. One that could not be closed
   * never stops the load: with the adjustments left out, approving it writes
   * nothing.
   */
  private async withdrawApprovals(
    plan: ImportApplyTablePlan,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<LoopStop | null> {
    const withdraw = importApprovalWithdrawal(this.registry, plan.handler, plan.table, decisions);
    if (!withdraw) return null;
    const { run } = state;
    let left = 0;
    for (let after: number | null = 0; after !== null; ) {
      const from: number = after;
      try {
        let part = await this.retryTransient(IMPORT_RETRY_BACKOFF_MS, () => withdraw(from));
        if (part.failed > 0) part = await withdraw(from);
        left += part.failed;
        after = part.next;
      } catch (error) {
        this.logger.error(`[ImportApply] run=${run.public_id} table=${plan.table.id} approval requests: ${(error as Error)?.message}`, (error as Error)?.stack);
        return null;
      }
      const stop = (await this.renewAfterCommit(state)) ?? (await this.yieldPoint(state));
      if (stop) return stop;
    }
    if (left > 0) this.logger.warn(`[ImportApply] run=${run.public_id} table=${plan.table.id}: ${left} approval request(s) stay open`);
    return null;
  }

  /**
   * Before the first page of a table whose rows make groups (`previewTree`):
   * stores the `group_key` of every row, so each page carries whole groups
   * and the load builds the same products the preview showed. The rows of a
   * product whose own row has an error get one too: loading them would
   * create the product without its data. Written in batches, each in its own
   * transaction: a cut in between leaves the cursor at the start, so the
   * next job repeats it and only writes what is missing. A table that already
   * loaded a page keeps the groups it started with.
   */
  private async fixGroups(plan: ImportApplyTablePlan, state: LoadState): Promise<LoopStop | null> {
    const handler = plan.handler as ImportApplyHandler;
    if (!handler.previewTree || plan.table.cursor.last_row_id !== null) return null;
    const { run } = state;
    let rows: ImportStagingRow[];
    let groups: readonly RowGroup[];
    try {
      // Only reads: a short cut of the database is worth another try.
      [rows, groups] = await this.retryTransient(IMPORT_RETRY_BACKOFF_MS, async () => {
        const table = await this.repo.tableRows(this.tx.base(), run.store_id, run.id, plan.table.id, IMPORT_LIMITS.validatePageSize);
        return [table, await handler.previewTree!(table)] as const;
      });
    } catch (error) {
      this.logger.error(`[ImportApply] run=${run.public_id} table=${plan.table.id} groups: ${(error as Error)?.message}`, (error as Error)?.stack);
      return { kind: 'infra', code: 'apply_infra' };
    }
    const byId = new Map(rows.map((row) => [row.id, row]));
    const keys: { row_id: number; group_key: string }[] = [];
    const orphans: ImportStagingRow[] = [];
    for (const group of groups) {
      const headless = !group.node?.store_parent_id && byId.get(group.head_row_id)?.status === 'error';
      for (const id of group.row_ids) {
        const row = byId.get(id);
        if (!row) continue;
        if (row.group_key !== group.group_key) keys.push({ row_id: id, group_key: group.group_key });
        // A repeated row is not loaded anyway: it keeps saying what it repeats.
        if (headless && row.status !== 'error' && row.action !== 'skip' && !isChosenRow(row)) orphans.push(row);
      }
    }
    if (keys.length === 0 && orphans.length === 0) return null;
    const size = IMPORT_LIMITS.validatePageSize;
    const inBatch = (fn: (tx: ImportApplyDb) => Promise<void>): Promise<void> =>
      this.retryTransient(IMPORT_RETRY_BACKOFF_MS, () =>
        this.tx.run(async (tx) => {
          await this.assertOwner(tx, state);
          await fn(tx);
        }, IMPORT_LIMITS.tx.applyPage),
      );
    try {
      for (let i = 0; i < keys.length; i += size) {
        await inBatch((tx) => this.repo.saveGroupKeys(tx, run.store_id, run.id, plan.table.id, keys.slice(i, i + size)));
      }
      for (let i = 0; i < orphans.length; i += size) {
        const part = orphans.slice(i, i + size);
        const cursor = countInCursor(plan.table.cursor, { errors: part.length });
        await inBatch(async (tx) => {
          await this.repo.markRowErrors(tx, run.store_id, run.id, part.map((row) => ({ row_id: BigInt(row.id), error: IMPORT_APPLY_HEAD_REJECTED })));
          await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { cursor });
          await this.repo.addCounters(tx, run.store_id, run.id, { ...emptyDelta(), errors: part.length });
          await saveStagedRows(tx, run, { table_id: plan.table.id, row_ids: part.map((row) => row.id) });
        });
        plan.table.cursor = cursor;
        state.delta.errors += part.length;
        state.processed += part.length;
      }
    } catch (failure) {
      if (failure instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
      this.logger.error(`[ImportApply] run=${run.public_id} table=${plan.table.id} groups: ${(failure as Error)?.message}`, (failure as Error)?.stack);
      return { kind: 'infra', code: 'apply_infra' };
    }
    return null;
  }

  /** Next page of whole groups, as big as the target and the limits allow. */
  private async nextPage(
    db: ImportApplyDb,
    plan: ImportApplyTablePlan,
    cursor: ImportApplyCursor,
    state: LoadState,
    /** Rows that do not go in a page: their stock loads at the end of the table. */
    held: ReadonlySet<number> = new Set(),
  ): Promise<(ImportApplyGroupPage & { held?: number }) | null> {
    const own = plan.handler?.maxRowsPerPage ?? IMPORT_LIMITS.applyPageSize;
    const most = plan.handler?.stockRows && writesColumnStock(plan.table) ? STOCK_PAGE_ROWS : IMPORT_LIMITS.applyPageSize;
    const size = Math.max(1, Math.min(own, most));
    const page = await this.repo.pageGroups(db, state.run.store_id, state.run.id, plan.table.id, cursor.last_row_id, size);
    if (!page || held.size === 0) return page;
    const rows = page.rows.filter((row) => !held.has(row.id));
    return { ...page, rows, held: page.rows.length - rows.length };
  }

  /** What a handler gets inside a transaction of its table. */
  private pageCtx(
    tx: ImportApplyDb,
    plan: ImportApplyTablePlan,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): ImportApplyPageCtx {
    return {
      tx,
      snapshot: state.data,
      run_public_id: state.run.public_id,
      source_module: importSourceModule(state.run.public_id),
      options: {
        // Only the rows of the table that waited for approval retry with it.
        approval: state.approvalTableId !== null && state.approvalTableId === String(plan.table.id),
        movement: plan.table.movement,
        decisions,
        store_ids: [state.run.store_id, ...plan.affected_store_ids],
        granted: state.granted,
      },
    };
  }

  /**
   * Catalogue phase of a page (`prepareReferences`): categories, brands and
   * reactivated products with their items, committed BEFORE the page opens
   * because its writer only sees committed rows. A retry finds them there and
   * writes neither them nor their items again. Data one product cannot use
   * does not stop the others: the page is prepared again group by group, and
   * the handler rejects the rows whose references are missing.
   */
  private async prepareReferences(
    plan: ImportApplyTablePlan,
    rows: ImportStagingRow[],
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<void> {
    const handler = plan.handler as ImportApplyHandler;
    if (!handler.prepareReferences) return;
    const { run } = state;
    const byId = new Map(rows.map((row) => [row.id, row]));
    // All of it lives in this transaction (also for a best-effort writer), so
    // a transient failure is safe to repeat.
    const prepare = (part: ImportStagingRow[]): Promise<void> =>
      this.retryTransient(IMPORT_RETRY_BACKOFF_MS, () =>
        this.tx.run(async (tx) => {
          await this.assertOwner(tx, state);
          const items = await handlerCall(() => handler.prepareReferences!(part, this.pageCtx(tx, plan, decisions, state), decisions));
          for (const item of items) {
            const used = item.row_ids.flatMap((id) => byId.get(id) ?? []);
            await this.repo.upsertItem(tx, run, {
              table_id: plan.table.id,
              row_ref: (used[0] ?? part[0]).row_ref,
              entity: item.entity,
              entity_id: item.entity_id,
              action: item.action,
              movement: plan.table.movement ?? rowMovement(used[0]?.action ?? ''),
              group_key: item.group_key,
              undo_mode: 'exact',
              // A category belongs to no row: only the record of the target
              // itself shows the columns of its row in «lo importado».
              normalized_row: used.map((row) => ({ row_ref: row.row_ref, data: item.entity === plan.target ? row.data : {} })),
              before: item.before,
              after: item.after,
              after_hash: item.after_hash,
              receipt: null,
              applied_at: new Date(this.clock.now()),
            });
          }
        }, IMPORT_LIMITS.tx.applyPage),
      );
    try {
      await prepare(rows);
    } catch (error) {
      if (!(error instanceof ImportHandlerPageError)) throw error;
      const groups = new Map<string, ImportStagingRow[]>();
      for (const row of rows) {
        const key = row.group_key ?? row.row_ref;
        groups.set(key, [...(groups.get(key) ?? []), row]);
      }
      for (const [key, part] of groups) {
        try {
          if (groups.size === 1) throw error;
          await prepare(part);
        } catch (failure) {
          if (!(failure instanceof ImportHandlerPageError)) throw failure;
          this.logger.warn(`[ImportApply] run=${run.public_id} table=${plan.table.id} references of ${key}: ${failure.message}`);
        }
      }
    }
  }

  /**
   * Decides the rows of a page before anything of it is written, in one
   * transaction of its own:
   *
   * 1. Rows an interrupted attempt marked: adopted, rejected or still to write.
   * 2. The rule of the repeated rows again (§18.4.1): a record that appeared
   *    after the preview leaves its row out as `existing`. What this run
   *    created does not count, so the page a row falls in changes nothing.
   *    Homonyms inside the file are not decided here. A row with two keys of
   *    two records is an error of the page.
   * 3. The mark of this attempt, when the writer commits on its own.
   */
  private async openPage(
    plan: ImportApplyTablePlan,
    rows: ImportMatchRow[],
    cursor: ImportApplyCursor,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<OpenedPage> {
    const handler = plan.handler as ImportApplyHandler;
    const keeps = hasExistingHooks(handler) && importKeepsExisting(plan.table.movement);
    const marks = handler.undo !== 'exact';
    // What the person chose to change is written inside the page: nothing to mark nor to decide here.
    const loadable = rows.filter((row) => row.action !== 'skip' && !(keeps && isChosenRow(row)));
    const pending = plan.table.page_mark;
    if (loadable.length === 0 || (!keeps && !marks)) return { ...newPage(), pending };
    const { run } = state;
    const unmarked = loadable.filter((row) => !isMarked(pending, row.id));
    const opened = await this.retryTransient(IMPORT_RETRY_BACKOFF_MS, () =>
      this.tx.run(async (tx) => {
        await this.assertOwner(tx, state);
        const ctx = this.pageCtx(tx, plan, decisions, state);
        const left = pending ? await reconcileInterrupted(handler, loadable, pending, ctx) : null;
        const verdicts: ImportExistingVerdicts =
          hasExistingHooks(handler) && unmarked.length > 0 ? await handler.recheckExisting(unmarked, ctx) : new Map();
        if (keeps) {
          await this.repo.markExistingRows(
            tx,
            run.store_id,
            run.id,
            unmarked.flatMap((row) => {
              const verdict = verdicts.get(row.id);
              return verdict?.kind === 'skip' ? [{ row, verdict }] : [];
            }),
          );
        }
        const isNew = (row: ImportMatchRow) => {
          const kind = verdicts.get(row.id)?.kind;
          return kind !== 'skip' && kind !== 'error' && (keeps || row.action === 'create');
        };
        const writes = loadable.length > (left?.rejected.size ?? 0) && (!keeps || isMarkedAny(pending, loadable) || unmarked.some(isNew));
        const updates = keeps || !marks ? [] : loadable.filter((row) => row.action === 'update' && row.existing_id);
        // What an earlier attempt marked is not read again: a variant it added is not one of the originals.
        const unread = updates.filter((row) => !pending?.updates?.includes(row.id));
        const changed = { updates: updates.map((row) => row.id), originals: unread.length > 0 ? await originalsOf(handler, unread, ctx) : {} };
        const mark = marks && writes ? nextPageMark(pending, unmarked.filter(isNew), handler, cursor.last_row_id, new Date(this.clock.now()), changed) : pending;
        if (mark !== pending) await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { page_mark: mark });
        return { left, verdicts, mark };
      }, IMPORT_LIMITS.tx.applyPage),
    );
    plan.table.page_mark = opened.mark;
    const page: OpenedPage = { ...newPage(), pending, originals: opened.mark?.originals };
    for (const [id, result] of opened.left?.adopted ?? []) page.adopted.set(id, result as ImportApplyRowResult);
    for (const id of opened.left?.rejected ?? []) page.rejected.set(id, IMPORT_APPLY_INTERRUPTED);
    if (!keeps) return page;
    for (const row of loadable) {
      const verdict = opened.verdicts.get(row.id);
      if (verdict?.kind === 'skip') {
        Object.assign(row, { action: 'skip', status: 'warning', matched_by: verdict.matched_by, existing_id: verdict.existing_id });
      } else if (verdict?.kind === 'error') {
        page.rejected.set(row.id, rowErrorOf(verdict.issue));
      } else if (row.action === 'update') {
        // The table only creates: its handler never gets an `update`.
        Object.assign(row, { action: 'create', existing_id: null });
      }
    }
    return page;
  }

  /**
   * The repeated rows once more inside the page, right before a writer whose
   * table has no unique index for the key. It narrows the window in which
   * someone else creates the same record to the writer's own time; it takes no
   * lock. A row an interrupted attempt marked is never left as `existing`, and
   * a record adopted for another row of the page does not count: a load nobody
   * cut would create both.
   */
  private async recheckBeforeWriter(
    plan: ImportApplyTablePlan,
    rows: ImportMatchRow[],
    ctx: ImportApplyPageCtx,
    { pending, adopted }: OpenedPage,
    state: LoadState,
  ): Promise<{ rows: ImportMatchRow[]; rejected: Map<number, ImportApplyRowError> }> {
    const handler = plan.handler;
    const rejected = new Map<number, ImportApplyRowError>();
    const open = rows.filter((row) => row.action !== 'skip' && !(importKeepsExisting(plan.table.movement) && isChosenRow(row)));
    if (
      !TARGETS_WITHOUT_UNIQUE_KEY.has(plan.target) ||
      !hasExistingHooks(handler) ||
      !importKeepsExisting(plan.table.movement) ||
      open.length === 0
    ) {
      return { rows, rejected };
    }
    const verdicts = await handlerCall(() => handler.recheckExisting(open, ctx));
    const own = new Set([...adopted.values()].map((result) => result.entity_id));
    const repeated: { row: ImportMatchRow; verdict: Extract<ImportExistingVerdict, { kind: 'skip' }> }[] = [];
    // Copies: this transaction may roll back and the page be tried again.
    const out = rows.flatMap((row) => {
      const verdict = verdicts.get(row.id);
      if (!verdict || verdict.kind === 'warning') return [row];
      if (verdict.kind === 'skip' && verdict.existing_id !== null && own.has(verdict.existing_id)) return [row];
      if (verdict.kind === 'error' || isMarked(pending, row.id)) {
        rejected.set(row.id, verdict.kind === 'error' ? rowErrorOf(verdict.issue) : IMPORT_APPLY_INTERRUPTED);
        return [];
      }
      repeated.push({ row, verdict });
      return [{ ...row, action: 'skip' as const, status: 'warning' as const, matched_by: verdict.matched_by, existing_id: verdict.existing_id }];
    });
    await this.repo.markExistingRows(ctx.tx, state.run.store_id, state.run.id, repeated);
    return { rows: out, rejected };
  }

  /** Pages of whole groups, one transaction each (§3.5 `atomicity: 'page'`). However it ends, the events of its pages are out. */
  private async applyPages(
    plan: ImportApplyTablePlan,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<LoopStop | null> {
    try {
      return await this.writePages(plan, decisions, state);
    } finally {
      await state.emitting;
    }
  }

  private async writePages(
    plan: ImportApplyTablePlan,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<LoopStop | null> {
    const db = this.tx.base();
    const { run } = state;
    const handler = plan.handler as ImportApplyHandler;
    let cursor = plan.table.cursor;
    /** Tries of the current page after a transient failure. */
    let retries = 0;
    // The load before went back to «Lista»: this stock is compared with what
    // the person approved, like any late one, and not as a page (u5-32).
    const held = handler.stockRows ? await this.repo.lateRowsAhead(db, run.store_id, run.id, plan.table.id, cursor.last_row_id) : new Set<number>();
    if (cursor.last_row_id !== null) {
      const stop = await this.resumeLateStock(plan, decisions, state, { except: held });
      if (stop) return stop;
      cursor = plan.table.cursor;
    }
    for (;;) {
      const next = await this.nextPage(db, plan, cursor, state, held);
      if (!next) {
        if (held.size > 0) {
          const stop = await this.resumeLateStock(plan, decisions, state, { only: [...held] });
          if (stop) return stop;
          cursor = plan.table.cursor;
        }
        await this.repo.saveTable(db, run.store_id, run.id, plan.table.id, { status: 'applied', cursor, page_mark: null });
        plan.table.page_mark = null;
        plan.table.status = 'applied';
        return null;
      }
      const { rows } = next;
      let page: { cursor: ImportApplyCursor; delta: ImportApplyCountersDelta; stock?: boolean; late?: LateStockRow[] };
      /** Rows with an error of their own (two keys of two records) keep it. */
      let opened = newPage();
      try {
        opened = await this.openPage(plan, rows, cursor, decisions, state);
        const { rejected, adopted } = opened;
        await this.prepareReferences(plan, rows.filter((row) => !rejected.has(row.id) && !adopted.has(row.id)), decisions, state);
        page = await this.withRetry(handler, () =>
          this.tx.run(
            (tx) => this.writePage(tx, plan, next, cursor, decisions, state, true, opened),
            IMPORT_LIMITS.tx.applyPage,
          ),
        );
      } catch (error) {
        if (error instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
        if (isImportApprovalRequiredError(error) && error.status === 'pending') {
          return approvalStop(plan.table.id, error, rows);
        }
        // A best-effort page is tried again only when what its writer left can
        // be recognised, and from what the database says: the failure may have
        // come after the commit.
        if (hasAdoptionHook(handler) && isTransientApplyError(error) && retries < IMPORT_RETRY_BACKOFF_MS.length) {
          await this.clock.sleep(IMPORT_RETRY_BACKOFF_MS[retries]);
          retries += 1;
          const table = await this.repo
            .loadTables(db, run.store_id, run.id)
            .then((tables) => tables.find((t) => t.id === plan.table.id))
            .catch(() => undefined);
          if (table) {
            const committed = table.cursor.last_row_id !== cursor.last_row_id;
            plan.table.page_mark = table.page_mark;
            plan.table.cursor = table.cursor;
            // The page did commit and only its answer was lost: its stock still waits.
            const stop = committed ? await this.resumeLateStock(plan, decisions, state, { only: rows.map((row) => row.id) }) : null;
            if (stop) return stop;
            cursor = plan.table.cursor;
            continue;
          }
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
        // A deterministic failure of the page: the rows it was going to write
        // get the error (a repeated one keeps saying what it repeats) and the
        // load goes on.
        this.logger.warn(`[ImportApply] run=${run.public_id} table=${plan.table.id} page failed: ${(error as Error)?.message}`);
        const rowError: ImportApplyRowError = rejected
          ? IMPORT_APPLY_APPROVAL_REJECTED
          : { code: 'IMPORT_ROW_INVALID', message: 'No se pudo cargar esta fila.' };
        const failed = rows.filter((row) => row.action !== 'skip');
        try {
          page = await this.tx.run(async (tx) => {
            await this.assertOwner(tx, state);
            const after: ImportApplyCursor = { ...countInCursor(cursor, { errors: failed.length }), last_row_id: next.last_row_id, pages_seen: cursor.pages_seen + 1 };
            await this.repo.markRowErrors(tx, run.store_id, run.id, failed.map((r) => ({ row_id: BigInt(r.id), error: opened.rejected.get(r.id) ?? rowError })));
            const delta = { ...emptyDelta(), errors: failed.length, skipped: rows.length - failed.length + (next.held ?? 0) };
            await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { cursor: after, page_mark: remainingMark(plan.table.page_mark, rows) });
            await this.repo.addCounters(tx, run.store_id, run.id, delta);
            await saveStagedRows(tx, run, { table_id: plan.table.id, row_ids: rows.map((row) => row.id) });
            return { cursor: after, delta };
          }, IMPORT_LIMITS.tx.applyPage);
        } catch (failure) {
          if (failure instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
          throw failure;
        }
      }
      retries = 0;
      cursor = page.cursor;
      plan.table.cursor = cursor;
      plan.table.page_mark = remainingMark(plan.table.page_mark, rows);
      state.delta = addDelta(state.delta, page.delta);
      state.processed += rows.length + (next.held ?? 0);
      await this.emitWhileWriting(handler, !!page.stock, state);
      await this.progress(state, plan.target);
      const renewed = (await this.renewAfterCommit(state)) ?? (await this.loadLateStock(plan, page.late ?? [], decisions, state));
      if (renewed) return renewed;
      cursor = plan.table.cursor;
      if (!next.last) {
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
      const attempt = () => this.withRetry(handler, () =>
        this.tx.run(async (tx) => {
          let cursor: ImportApplyCursor = plan.table.cursor;
          let delta = emptyDelta();
          let processed = 0;
          let stock = false;
          const errors: { row_id: bigint; error: ImportApplyRowError }[] = [];
          for (;;) {
            const next = await this.nextPage(tx, plan, cursor, state);
            if (!next) break;
            current = next.rows;
            const page = await this.writePage(tx, plan, next, cursor, decisions, state, false);
            errors.push(...page.errors);
            cursor = page.cursor;
            delta = addDelta(delta, page.delta);
            processed += next.rows.length;
            stock ||= page.stock;
            // Asking again would walk the whole table to find nothing, with its locks taken.
            if (next.last) break;
          }
          if (errors.length > 0) throw new ImportTableRejectedError(errors);
          // Last barrier right before the commit of the whole table.
          await this.assertOwner(tx, state);
          await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { status: 'applied', cursor });
          await this.repo.addCounters(tx, run.store_id, run.id, delta);
          if (handler.finishTable) {
            await handlerCall(() => handler.finishTable!(this.pageCtx(tx, plan, decisions, state)));
          }
          return { cursor, delta, processed, stock };
        }, IMPORT_LIMITS.tx.accountingTable),
      );
      const retried = async () => {
        for (let retries = 0; ; retries += 1) {
          try {
            return await attempt();
          } catch (error) {
            const cause = tableErrorOf(error);
            if (!cause || retries >= (cause.options.retries ?? 0)) throw error;
            this.logger.warn(`[ImportApply] run=${run.public_id} table=${plan.table.id} ${cause.code}, retry ${retries + 1}`);
          }
        }
      };
      // Once more, in a new transaction that reads what the other one created.
      const done = await retried().catch((error: unknown) => {
        if (!isCodeConflict(error)) throw error;
        this.logger.warn(`[ImportApply] run=${run.public_id} table=${plan.table.id} code conflict, retrying once: ${error.message}`);
        return attempt();
      });
      plan.table.cursor = done.cursor;
      plan.table.status = 'applied';
      state.delta = addDelta(state.delta, done.delta);
      state.processed += done.processed;
      await this.afterCommit(handler, state);
      if (done.stock) await this.afterStockCommit(state);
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
        const said = tableErrorOf(error);
        const rest: ImportApplyRowError = approvalRejected
          ? IMPORT_APPLY_APPROVAL_REJECTED
          : said
            ? { code: said.code, message: said.message, ...(said.options.http_status ? { http_status: said.options.http_status } : {}) }
            : isCodeConflict(error)
              ? { code: IMPORT_TABLE_CODE_CONFLICT, message: error.message }
              : thrown
                ? IMPORT_APPLY_TABLE_FAILED
                : IMPORT_APPLY_TABLE_ROLLED_BACK;
        const specific = error instanceof ImportTableRejectedError ? error.errors : [];
        let marked: { errors: number; cursor: ImportApplyCursor };
        try {
          marked = await this.tx.run(async (tx) => {
            await this.assertOwner(tx, state);
            await this.repo.markRowErrors(tx, run.store_id, run.id, specific);
            const others = await this.repo.markTableRowsError(tx, run.store_id, run.id, { id: plan.table.id, last_row_id: null }, rest);
            const errors = specific.length + others;
            const cursor = countInCursor(plan.table.cursor, { errors });
            await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { status: 'failed', cursor });
            await this.repo.addCounters(tx, run.store_id, run.id, { ...emptyDelta(), errors });
            await saveStagedRows(tx, run, { table_id: plan.table.id });
            return { errors, cursor };
          }, IMPORT_LIMITS.tx.applyPage);
        } catch (failure) {
          if (failure instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
          throw failure;
        }
        state.delta.errors += marked.errors;
        plan.table.cursor = marked.cursor;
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
   * The events of a page (the accounting entries of its stock) go out while the
   * next one is written, in the order of the pages and one behind at most: a
   * page waits here for the events of the one before it.
   */
  private async emitWhileWriting(handler: ImportApplyHandler, stock: boolean, state: LoadState): Promise<void> {
    await state.emitting;
    // Its own state: these two do not wait for the promise they are part of.
    const own = { ...state, emitting: undefined };
    state.emitting = (async () => {
      await this.afterCommit(handler, own);
      if (stock) await this.afterStockCommit(own);
    })();
  }

  /** Events of the stock a page derived (e.g. the entry of each initial stock). */
  private async afterStockCommit(state: LoadState): Promise<void> {
    const handler = this.stockHandler();
    if (handler) await this.afterCommit(handler, state);
  }

  /**
   * One page inside `tx`: `snapshotBefore` → `applyPage` → `captureAfter`,
   * then the items (merged), their effects, the stock the page derives, the
   * row errors, the result of each row (`import_row_outcomes`, §18.1) and —
   * when `persist` — the cursor and the counters, all in
   * the same transaction. `stock` = the page wrote derived stock.
   */
  private async writePage(
    tx: ImportApplyDb,
    plan: ImportApplyTablePlan,
    page: ImportApplyGroupPage & { held?: number },
    cursor: ImportApplyCursor,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
    persist: boolean,
    /** Rows already decided before the page (`openPage`): the handler does not get them. */
    opened: OpenedPage = newPage(),
  ): Promise<{
    cursor: ImportApplyCursor;
    delta: ImportApplyCountersDelta;
    errors: { row_id: bigint; error: ImportApplyRowError }[];
    stock: boolean;
    /** Rows of the page whose stock may still go in, once it commits. */
    late: LateStockRow[];
  }> {
    const handler = plan.handler as ImportApplyHandler;
    const { run } = state;
    const started = this.clock.now();
    // Owner barrier inside the page transaction (§3.2): a job that lost the
    // run (reconciler + «Continuar») rolls its page back.
    await this.assertOwner(tx, state);
    const ctx = this.pageCtx(tx, plan, decisions, state);
    if (opened.originals) ctx.options.originals = opened.originals;
    const fields = handler.fields.map((f) => f.key);
    const { rows: toWrite, rejected: late } = await this.recheckBeforeWriter(
      plan,
      page.rows.filter((row) => !opened.rejected.has(row.id) && !opened.adopted.has(row.id)),
      ctx,
      opened,
      state,
    );
    const rejected = new Map([...opened.rejected, ...late]);
    const rows = page.rows.filter((row) => !rejected.has(row.id));
    // Records the person chose to change go after the new ones and in THIS
    // transaction, with their items: the writer of the target commits on its
    // own and could wait for a record this page holds.
    const isChosen = (row: ImportMatchRow) => importKeepsExisting(plan.table.movement) && isChosenRow(row);
    const chosen = toWrite.filter(isChosen);
    const fresh = toWrite.filter((row) => !isChosen(row));
    const updateIds = [...new Set(fresh.filter((r) => r.action === 'update' && r.existing_id).map((r) => Number(r.existing_id)))];
    const before = {
      ...(updateIds.length > 0 ? await handlerCall(() => handler.snapshotBefore(updateIds, fields, ctx)) : {}),
      ...opened.originals?.[plan.target],
    };
    const answers = fresh.length > 0 ? ((await handlerCall(() => handler.applyPage(fresh, ctx))) as ImportApplyRowResult[]) : [];
    const changed = chosen.length > 0 ? await this.applyChosen(plan, chosen, ctx, started) : [];
    // The adopted ones first, as they were written: the item of a record this
    // load created stays `created` though another row of the page changes it.
    const results = [...opened.adopted.values(), ...answers, ...changed];
    // `after` of every written entity, read by the handler of ITS target: a
    // price change that a table of another target makes on a product merges
    // into the product's item with the product's columns (§4.2 rule 4).
    const entityOf = (r: ImportApplyRowResult): string => r.entity ?? plan.target;
    const readers = new Map<string, ImportApplyHandler>([[plan.target, handler]]);
    const byEntity = new Map<string, Set<number>>();
    for (const r of results) {
      // Items the handler already captured are stored as they come.
      if (r.items) continue;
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
    // A held row counts as left alone until its stock goes in.
    const delta = { ...emptyDelta(), skipped: page.held ?? 0 };
    // Rows that only bring a count: nothing of their record changed unless it goes in.
    const countOnly = new Set(
      changed.flatMap((r) => {
        const row = r.status === 'updated' && r.items?.length === 0 ? byId.get(String(r.row_id)) : undefined;
        // A change the load left out (its notice names the field) is not one.
        const kept = new Set(r.notices?.map((notice) => notice.field));
        return row && !shownChanges(row.raw)?.changes?.some((change) => !kept.has(change.field)) ? [row.id] : [];
      }),
    );
    const errors = [...rejected].map(([row_id, error]) => ({ row_id: BigInt(row_id), error }));
    delta.errors += errors.length;
    const answered = new Set<string>();
    const now = new Date(this.clock.now());
    const keeps = importKeepsExisting(plan.table.movement);
    /** Result of each row that is not an error; those come from the staging. */
    const outcomes = new Map<number, ImportLoadedRow>();
    /** Rows the handler left as «Ya existe»: the staging gives their result. */
    const kept: { row: ImportMatchRow; verdict: Extract<ImportExistingVerdict, { kind: 'skip' }> }[] = [];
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
        if (result.existing) {
          kept.push({ row, verdict: { kind: 'skip', ...result.existing } });
          continue;
        }
        // A row the preview or `openPage` left as repeated says so in the
        // staging; one that already wrote something keeps that result.
        if (row.action !== 'skip' && !outcomes.has(row.id)) {
          // The rows of a stock table are the adjustments themselves; in Productos they are the product.
          const left_out = !!handler.requestApprovals && importAdjustmentsExcluded(decisions);
          const folded = importFoldedRecord(result, plan.target);
          if (left_out) outcomes.set(row.id, leftOut(row.id));
          else if (folded) outcomes.set(row.id, { row_id: row.id, outcome: 'unchanged', ...folded });
          else outcomes.set(row.id, { row_id: row.id, outcome: !isChosen(row) && keeps ? 'existing' : 'unchanged' });
        }
        continue;
      }
      const action = importItemActionOf(plan.target, result);
      if (!action) continue;
      if (result.status === 'created') delta.created += 1;
      else delta.updated += 1;
      written += 1;
      outcomes.set(row.id, {
        row_id: row.id,
        outcome: result.status === 'created' ? 'created' : 'updated',
        ...importResultRecord(result, plan.target),
      });
      const movement = result.movement ?? plan.table.movement ?? rowMovement(row.action);
      const origin = {
        table_id: plan.table.id,
        row_ref: row.row_ref,
        movement,
        group_key: result.group_key ?? row.group_key ?? null,
        undo_mode: handler.undo,
        normalized_row: [{ row_ref: row.row_ref, data: row.data }],
        receipt: result.receipt ?? null,
        applied_at: now,
      };
      if (result.items) {
        for (const [index, item] of result.items.entries()) {
          const itemId = await this.repo.upsertItem(tx, run, { ...origin, ...item });
          if (index === 0 && result.effects?.length) await this.repo.insertEffects(tx, run, itemId, result.effects);
        }
        continue;
      }
      const entityId = typeof result.entity_id === 'number' ? result.entity_id : null;
      const afterColumns = entityId !== null ? importAfterColumns(after.get(entityOf(result))?.[entityId]) : null;
      // `before` keeps the same columns as `after`: the undo of the adapters
      // recomputes `after_hash` over `Object.keys(before)` (posterior change
      // check, bulk-import-target.adapter.ts), so a narrower `before` would
      // read as «changed after import». The 7-day purge (D15) clears it.
      const beforeColumns =
        result.status === 'updated' && entityId !== null ? importAfterColumns((before as Record<number, object>)[entityId]) : null;
      const itemId = await this.repo.upsertItem(tx, run, {
        ...origin,
        entity: result.entity ?? plan.target,
        entity_id: entityId,
        action,
        before: beforeColumns,
        after: afterColumns,
        after_hash: afterColumns ? computeImportAfterHash(afterColumns, Object.keys(afterColumns)) : null,
      });
      if (result.effects?.length) await this.repo.insertEffects(tx, run, itemId, result.effects);
    }
    // A row the handler did not answer was not written: it is an error of the
    // load, so it is in the download and can be retried. In a table that is
    // all or nothing it undoes the table, like any other error (D9).
    const unanswered: { row_id: bigint; error: ImportApplyRowError }[] = [];
    for (const row of rows) {
      if (answered.has(String(row.id))) continue;
      if (row.action === 'skip') {
        delta.skipped += 1;
        continue;
      }
      delta.errors += 1;
      unanswered.push({ row_id: BigInt(row.id), error: IMPORT_APPLY_NOT_WRITTEN });
    }
    errors.push(...unanswered);
    const stock = await this.writeStock(tx, plan, rows, results, ctx, state, started + STOCK_BUDGET_MS, countOnly);
    const late_stock = stock.late.flatMap((derived): LateStockRow[] => {
      const row = byId.get(String(derived.row_id));
      const loaded = outcomes.get(derived.row_id);
      return row && loaded ? [{ row, derived, loaded: { ...loaded }, count_only: countOnly.has(derived.row_id) }] : [];
    });
    if (late_stock.length > 0) {
      const since = await this.repo.pageClock(tx, run.store_id, run.id, new Date(started));
      await this.repo.updateLateNotices(tx, run.store_id, run.id, late_stock.map((late) => ({ row_id: late.row.id, patch: { late: keptOf(late, since) } })));
    }
    for (const id of countOnly) {
      if (stock.rows.has(id) || !outcomes.has(id)) continue;
      outcomes.set(id, stock.left_out.has(id) ? leftOut(id) : { row_id: id, outcome: 'unchanged' });
      delta.updated -= 1;
      delta.skipped += 1;
      written -= 1;
    }
    for (const id of stock.not_loaded) {
      const outcome = outcomes.get(id);
      if (outcome && outcome.outcome !== 'excluded') outcome.failure_code = IMPORT_STOCK_NOT_LOADED;
    }
    if (persist && errors.length > 0) await this.repo.markRowErrors(tx, run.store_id, run.id, errors);
    await this.repo.markExistingRows(tx, run.store_id, run.id, kept);
    await this.repo.addRowNotices(
      tx,
      run.store_id,
      run.id,
      results.flatMap((result) => (result.notices ?? []).map((issue) => ({ row_id: Number(result.row_id), issue }))),
    );
    await saveLoadedRows(tx, run, plan.table.id, [...outcomes.values()]);
    const staged = page.rows.filter((row) => !outcomes.has(row.id)).map((row) => row.id);
    if (staged.length > 0) await saveStagedRows(tx, run, { table_id: plan.table.id, row_ids: staged });
    const next: ImportApplyCursor = {
      ...countInCursor(cursor, delta),
      last_row_id: page.last_row_id,
      pages_done: cursor.pages_done + (written > 0 ? 1 : 0),
      pages_seen: cursor.pages_seen + 1,
    };
    if (persist) {
      await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { cursor: next, page_mark: remainingMark(plan.table.page_mark, page.rows) });
      await this.repo.addCounters(tx, run.store_id, run.id, delta);
    }
    return { cursor: next, delta, errors, stock: stock.rows.size > 0, late: late_stock };
  }

  /** Rows whose record the person chose to change; a target that cannot do it leaves them with an error. */
  private async applyChosen(plan: ImportApplyTablePlan, rows: ImportMatchRow[], ctx: ImportApplyPageCtx, started: number): Promise<ImportApplyRowResult[]> {
    const handler = plan.handler;
    if (!hasChoiceHooks(handler)) return rows.map((row) => ({ row_id: BigInt(row.id), status: 'error', error: IMPORT_APPLY_NOT_WRITTEN }));
    const chosen = rows.flatMap((row): ImportChosenRow[] =>
      isChangingChoice(row.existing_choice) ? [{ ...row, choice: row.existing_choice }] : [],
    );
    ctx.options.deadline = Date.now() + CHOSEN_ROWS_BUDGET_MS - (this.clock.now() - started);
    return handlerCall(() => handler.applyExisting(chosen, { mapped: mappedFields(plan.table.column_map) }, ctx));
  }

  /**
   * Stock of the page's own quantity column (`stockRows`, §5.4): the derived
   * rows go through the stock target inside this same transaction, with the
   * movement of the column, and each one leaves its item on the row of the
   * file. A row whose stock was not loaded keeps its product and gets the
   * notice `stock_not_loaded`; it is never an error of the row. Returns the
   * rows whose stock was written, and the ones left without theirs.
   */
  private async writeStock(
    tx: ImportApplyDb,
    plan: ImportApplyTablePlan,
    rows: ImportStagingRow[],
    results: ImportApplyRowResult[],
    pageCtx: ImportApplyPageCtx,
    state: LoadState,
    /** Instant (`clock.now()`) after which no more stock is tried. */
    deadline: number,
    /** Rows that bring nothing else: without their stock, nothing was saved. */
    countOnly: ReadonlySet<number>,
  ): Promise<{ rows: Set<number>; not_loaded: number[]; left_out: Set<number>; late: ImportDerivedRow[] }> {
    const source = plan.handler as ImportApplyHandler;
    if (!source.stockRows) return { rows: new Set(), not_loaded: [], left_out: new Set(), late: [] };
    const { run } = state;
    const derived: ImportDerivedRow[] = source.stockRows(rows, results);
    const stock = await this.writeDerivedStock(tx, plan, rows, derived, pageCtx, state, deadline);
    const notices = [...rowsWithoutStockOwner(rows, results, derived), ...stock.notices];
    if (notices.length > 0) {
      const told = notices.map((notice) => (countOnly.has(notice.row_id) ? { ...notice, nothing_saved: true } : notice));
      await this.repo.addStockNotices(tx, run.store_id, run.id, told);
    }
    const waiting = lateRowsOf(stock.notices);
    return {
      rows: stock.written,
      not_loaded: notices.map((notice) => Number(notice.row_id)),
      left_out: new Set(notices.filter((notice) => notice.reason === IMPORT_COUNT_EXCLUDED.reason).map((notice) => Number(notice.row_id))),
      late: derived.filter((row) => waiting.has(row.row_id)),
    };
  }

  /**
   * The derived rows through the stock target, with the item and the effects
   * of each one that went in; the others come back with their reason.
   */
  private async writeDerivedStock(
    tx: ImportApplyDb,
    plan: ImportApplyTablePlan,
    rows: readonly ImportStagingRow[],
    derived: readonly ImportDerivedRow[],
    pageCtx: ImportApplyPageCtx,
    state: LoadState,
    deadline: number,
  ): Promise<{ written: Set<number>; notices: ImportStockNotLoaded[] }> {
    const { run } = state;
    const written = new Set<number>();
    const notices: ImportStockNotLoaded[] = [];
    if (derived.length > 0) {
      const handler = this.stockHandler();
      // The initial stock of what is new, then the count of what the store already had.
      const column = stockColumnMovement(plan.table.column_map);
      const movementOf = (row: ImportDerivedRow): MovementKind | null => row.movement ?? column;
      const outcome = new Map<number, ImportApplyRowResult>();
      for (const movement of new Set(derived.map(movementOf))) {
        if (!handler) break;
        const part = derived.filter((row) => movementOf(row) === movement);
        const ctx: ImportApplyPageCtx = {
          ...pageCtx,
          options: { ...pageCtx.options, approval: movement !== column && pageCtx.options.approval, movement },
        };
        for (const [id, result] of await this.applyStock(tx, handler, this.stockStagingRows(plan, rows, part), ctx, deadline)) outcome.set(id, result);
      }
      for (const row of derived) {
        const result = outcome.get(row.row_id);
        if (result?.status === 'skipped') {
          // The run did not create it (it brought it back): its stock stays as it was, and the row says so.
          if (result.existing) {
            const { code, message } = result.existing.issue;
            notices.push({ row_id: row.row_id, reason: code, message });
          } else if (importAdjustmentsExcluded(pageCtx.options.decisions ?? {})) {
            // A count with nothing to change is skipped too, but the person left this table's counts out.
            notices.push({ row_id: row.row_id, ...IMPORT_COUNT_EXCLUDED });
          }
          continue;
        }
        if (!handler || !result || result.status === 'error') {
          notices.push({
            row_id: row.row_id,
            reason: result?.error?.code ?? STOCK_FAILED.reason,
            message: result?.error?.message ?? STOCK_FAILED.message,
          });
          continue;
        }
        const action = importItemActionOf(STOCK_TARGET, result);
        if (!action) continue;
        written.add(row.row_id);
        const itemId = await this.repo.upsertItem(tx, run, {
          table_id: plan.table.id,
          row_ref: row.row_ref,
          entity: result.entity ?? STOCK_TARGET,
          entity_id: typeof result.entity_id === 'number' ? result.entity_id : null,
          action,
          movement: result.movement ?? movementOf(row),
          group_key: row.group_key,
          undo_mode: handler.undo,
          // The quantity and the cost are already columns of the product's own
          // item: here they would show up twice in «lo importado».
          normalized_row: [{ row_ref: row.row_ref, data: {} }],
          before: null,
          after: null,
          after_hash: null,
          receipt: null,
          applied_at: new Date(this.clock.now()),
        });
        if (result.effects?.length) await this.repo.insertEffects(tx, run, itemId, result.effects);
      }
    }
    return { written, notices };
  }

  /**
   * The stock that did not fit in its page (`stock_no_time`) or whose product
   * was busy (`stock_busy`), tried again right after the page commits, in
   * transactions of its own (u5-37): the products are already saved, so all
   * the time goes to their stock.
   *
   * It is never loaded twice: each transaction takes only the rows that still
   * say «sin inventario» in the database, and the notice goes away together
   * with the stock, its item and its effects. So a transaction that expired
   * (`P2028`), also with its commit in doubt, is simply repeated. While some
   * row may still go in there is another round, also after one that loaded
   * nothing: a busy product may be free by then. What stays out keeps its
   * notice, with the reason of the last round. A failure here never undoes nor
   * stops the load, and a load that stops between rounds goes on from the
   * notices ({@link resumeLateStock}).
   *
   * A count goes in only if the stock is still the one the person approved
   * starting from ({@link recheckLateCounts}, u5-40): the commit of the page
   * let go of it, and a sale may have come first.
   */
  private async loadLateStock(
    plan: ImportApplyTablePlan,
    late: LateStockRow[],
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<LoopStop | null> {
    const { run } = state;
    let left = late;
    for (let round = 0; left.length > 0 && round < LATE_STOCK_ROUNDS; round += 1) {
      const yielded = await this.yieldPoint(state);
      if (yielded) return yielded;
      const waiting = left;
      let done: { cursor: ImportApplyCursor; delta: ImportApplyCountersDelta; left: LateStockRow[] } | null = null;
      try {
        done = await this.retryTransient(IMPORT_RETRY_BACKOFF_MS, () =>
          this.tx.run((tx) => this.writeLateStock(tx, plan, waiting, decisions, state), IMPORT_LIMITS.tx.applyPage),
        );
      } catch (error) {
        if (error instanceof ImportApplyOwnershipLostError) return { kind: 'lost' };
        this.logger.warn(`[ImportApply] run=${run.public_id} table=${plan.table.id} late stock of ${waiting.length} row(s): ${(error as Error)?.message}`);
      }
      // Always: a round may have committed even when its answer was lost.
      await this.afterStockCommit(state);
      if (!done) return null;
      plan.table.cursor = done.cursor;
      state.delta = addDelta(state.delta, done.delta);
      left = done.left;
      const stop = await this.renewAfterCommit(state);
      if (stop) return stop;
    }
    return null;
  }

  /** Tables already loaded that still have stock to try again: they need their keys too. */
  private async findLateStock(db: ImportApplyDb, run: ImportApplyRunRow, plans: readonly ImportApplyTablePlan[]): Promise<void> {
    const loaded = plans.filter((p) => p.table.status === 'applied' && p.handler?.stockRows && !p.forbidden);
    if (loaded.length === 0) return;
    const found = await this.repo.tablesWithLateStock(db, run.store_id, run.id, loaded.map((p) => p.table.id));
    for (const p of loaded) p.late_stock = found.has(String(p.table.id));
  }

  /**
   * The stock a cut left waiting, found by the notices of the rows (u5-32):
   * the process died between the commit of a page and its rounds, or the
   * answer of that commit was lost. Same rules as {@link loadLateStock}.
   */
  private async resumeLateStock(
    plan: ImportApplyTablePlan,
    decisions: Partial<Record<string, string>>,
    state: LoadState,
    /** `only` these rows, or every one of the table but `except`. */
    { only, except }: { only?: readonly number[]; except?: ReadonlySet<number> } = {},
  ): Promise<LoopStop | null> {
    if (!plan.handler?.stockRows) return null;
    const { run, granted } = state;
    const column = stockColumnMovement(plan.table.column_map);
    for (let after = 0; ; ) {
      const found = await this.repo.lateStockRows(this.tx.base(), run.store_id, run.id, plan.table.id, { after, limit: STOCK_PAGE_ROWS, only });
      const late = found.flatMap(({ row, late: kept }): LateStockRow[] => {
        if (except?.has(row.id)) return [];
        const { derived, loaded, count_only, since } = kept as unknown as KeptLateStock;
        const movement = derived.movement ?? column;
        // The cursor is past these rows, so the check of the table did not ask for them.
        if (!movement || (granted !== 'all' && !importCanLoad(STOCK_TARGET, movement, granted))) return [];
        return [{ row, derived: { ...derived, row_id: row.id, row_ref: row.row_ref }, loaded: { ...loaded, row_id: row.id }, count_only, resumed: new Date(since) }];
      });
      const stop = await this.loadLateStock(plan, late, decisions, state);
      if (stop || found.length < STOCK_PAGE_ROWS) return stop;
      after = found[found.length - 1].row.id;
    }
  }

  /**
   * {@link recheckLateCounts} with the wait for a lock of the page: past it
   * nothing stays locked and every count is busy, for another round.
   */
  private async recheckCounts(tx: ImportApplyDb, plan: ImportApplyTablePlan, rows: ImportStagingRow[], ctx: ImportApplyPageCtx): Promise<LateCounts> {
    if (rows.length === 0) return { ready: new Set(), busy: new Set(), moved: new Set() };
    await tx.$executeRawUnsafe(`SAVEPOINT ${STOCK_SAVEPOINT}`);
    try {
      await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${STOCK_LOCK_WAIT_MS}`);
      const counted = await recheckLateCounts(plan.handler as ImportApplyHandler, rows, ctx);
      await tx.$executeRawUnsafe('SET LOCAL lock_timeout TO DEFAULT');
      await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${STOCK_SAVEPOINT}`);
      return counted;
    } catch (error) {
      if (!isDeadlock(error) && !isLockTimeout(error)) throw error;
      await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${STOCK_SAVEPOINT}`);
      this.logger.warn(`[ImportApply] run=${ctx.run_public_id} late counts of ${rows.length} row(s): ${(error as Error)?.message}`);
      return { ready: new Set(), busy: new Set(rows.map((row) => row.id)), moved: new Set() };
    }
  }

  /** One round of {@link loadLateStock}, inside `tx`. */
  private async writeLateStock(
    tx: ImportApplyDb,
    plan: ImportApplyTablePlan,
    late: readonly LateStockRow[],
    decisions: Partial<Record<string, string>>,
    state: LoadState,
  ): Promise<{ cursor: ImportApplyCursor; delta: ImportApplyCountersDelta; left: LateStockRow[] }> {
    const { run } = state;
    const started = this.clock.now();
    await this.assertOwner(tx, state);
    const open = await this.repo.rowsWithoutStock(tx, run.store_id, run.id, late.map(({ row }) => row.id));
    const waiting = late.filter(({ row }) => open.has(row.id));
    const ctx = this.pageCtx(tx, plan, decisions, state);
    const column = stockColumnMovement(plan.table.column_map);
    const isCount = ({ derived }: LateStockRow): boolean => (derived.movement ?? column) === IMPORT_CHOSEN_STOCK_MOVEMENT;
    const counted = await this.recheckCounts(tx, plan, waiting.filter(isCount).map(({ row }) => row), ctx);
    // After a cut, someone may have loaded by hand what the notice said was missing, and sold it.
    const handled = await this.repo.rowsWithMovements(
      tx,
      run.store_id,
      run.id,
      waiting.flatMap((r) => (r.resumed && !isCount(r) ? [{ row_id: r.row.id, sku: String(r.derived.data.sku ?? ''), since: r.resumed }] : [])),
    );
    const going = waiting.filter((late) => (isCount(late) ? counted.ready.has(late.row.id) : !handled.has(late.row.id)));
    const stock = await this.writeDerivedStock(
      tx,
      plan,
      going.map(({ row }) => row),
      going.map(({ derived }) => derived),
      ctx,
      state,
      started + STOCK_BUDGET_MS,
    );
    stock.notices.push(
      ...[...counted.moved, ...handled].map((row_id) => ({ row_id, ...STOCK_MOVED })),
      ...[...counted.busy].map((row_id) => ({ row_id, ...STOCK_BUSY })),
    );
    const still = lateRowsOf(stock.notices);
    const loaded = waiting.filter(({ row }) => stock.written.has(row.id));
    // A new reason (its data, not the time) replaces the old one.
    const told = stock.notices.filter((notice) => !still.has(notice.row_id));
    await this.repo.clearStockNotices(tx, run.store_id, run.id, [...loaded.map(({ row }) => row.id), ...told.map((notice) => notice.row_id)]);
    const counts = new Set(waiting.filter((r) => r.count_only).map((r) => r.row.id));
    await this.repo.addStockNotices(tx, run.store_id, run.id, told.map((notice) => (counts.has(notice.row_id) ? { ...notice, nothing_saved: true } : notice)));
    const waits = stock.notices.filter((notice) => still.has(notice.row_id));
    await this.repo.updateLateNotices(tx, run.store_id, run.id, waits.map((notice) => ({ row_id: notice.row_id, patch: stockNoticeOf({ ...notice, nothing_saved: counts.has(notice.row_id) }) })));
    // The person left the counts out before going on: the row says so, as it does in its page.
    const excluded = told.filter((notice) => notice.reason === IMPORT_COUNT_EXCLUDED.reason && counts.has(notice.row_id));
    // A load that went back with nothing changed dropped the results of its rows: the ones that stay out say theirs again.
    const out = new Set([...stock.written, ...excluded.map((notice) => notice.row_id)]);
    const same = waiting.filter((r) => r.resumed && !out.has(r.row.id)).map((r): ImportLoadedRow => ({
      ...(r.count_only ? { row_id: r.row.id, outcome: 'unchanged' } : r.loaded),
      failure_code: IMPORT_STOCK_NOT_LOADED,
    }));
    await saveLoadedRows(tx, run, plan.table.id, [...loaded.map((r) => r.loaded), ...excluded.map((notice) => leftOut(notice.row_id)), ...same]);
    // Its page counted it as left alone: now its count did change the product.
    const moved = (n: number): ImportApplyCountersDelta => ({ ...emptyDelta(), updated: n, skipped: -n });
    const changed = loaded.filter((r) => r.count_only).length;
    // What an attempt with its answer lost did commit is already in the counters of the run.
    const known = late.filter((r) => r.count_only && !open.has(r.row.id)).length;
    const delta = moved(changed + known);
    const cursor = countInCursor(plan.table.cursor, delta);
    if (changed > 0) {
      await this.repo.saveTable(tx, run.store_id, run.id, plan.table.id, { cursor });
      await this.repo.addCounters(tx, run.store_id, run.id, moved(changed));
    }
    return { cursor, delta, left: waiting.filter(({ row }) => still.has(row.id)) };
  }

  /** The derived rows as the stock target reads them: its fields, the row of the file. */
  private stockStagingRows(
    plan: ImportApplyTablePlan,
    rows: readonly ImportStagingRow[],
    derived: readonly DerivedTargetRow[],
  ): ImportStagingRow[] {
    const byId = new Map(rows.map((row) => [row.id, row]));
    return derived.map((row) => ({
      ...(byId.get(row.row_id) as ImportStagingRow),
      table_id: String(plan.table.id),
      row_ref: row.row_ref,
      group_key: row.group_key,
      data: row.data,
      action: 'create',
      status: 'valid',
      existing_id: null,
      issues: [],
      raw: null,
    }));
  }

  /**
   * Writes the derived rows in parts, each one in its savepoint, so what is
   * already written stays whatever happens to the rest (u6-33):
   *
   * - A part that does not go in is halved, down to one product: only the one
   *   that fails loses its stock. Rows of the same SKU go together, because
   *   the target tells a repeated one inside a call.
   * - The first part is one product and says how fast the server is: a bigger
   *   one that did not fit would spend, for nothing, the time of rows that
   *   did. From there on a part is written only when it should take up to
   *   half of the time left; a bigger one is halved before trying it.
   * - A busy product is looked for with short waits and tried again at the
   *   end, so it does not take the time of the others. A deadlock with a sale
   *   never stops the page: its products are already committed by their writer
   *   and would be left without items. Retrying does not always win (the sale
   *   may be waiting for this whole transaction, not for the savepoint).
   *
   * No lock is waited for more than `STOCK_LOCK_WAIT_MS`, and no query starts
   * when its wait could go past `deadline`. What stays out keeps its product
   * and gets the notice: `stock_busy` when another operation held it,
   * `stock_no_time` when the page ran out of time; both are tried again after
   * the commit ({@link loadLateStock}). Any other database failure
   * stops the page.
   */
  private async applyStock(
    tx: ImportApplyDb,
    handler: ImportApplyHandler,
    rows: ImportStagingRow[],
    ctx: ImportApplyPageCtx,
    deadline: number,
  ): Promise<Map<number, ImportApplyRowResult>> {
    const out = new Map<number, ImportApplyRowResult>();
    const left = (): number => deadline - this.clock.now();
    const leaveOut = (part: ImportStagingRow[][], { reason, message }: typeof STOCK_BUSY): void => {
      for (const row of part.flat()) out.set(row.id, { row_id: BigInt(row.id), status: 'error', error: { code: reason, message } });
    };
    /** Time and rows of the parts already written: the pace of the server. */
    let spent = 0;
    let loaded = 0;
    const attempt = async (part: ImportStagingRow[][], longestWait: number, share: number): Promise<StockAttempt> => {
      const started = this.clock.now();
      // Half of what is left to wait, half to start queries.
      const wait = Math.min(longestWait, Math.floor(left() / 2));
      if (wait <= 0) return 'no_time';
      const time = { until: Math.min(deadline - wait, started + share), over: false };
      const batch = part.flat();
      await tx.$executeRawUnsafe(`SAVEPOINT ${STOCK_SAVEPOINT}`);
      try {
        // Undone with the savepoint; put back before keeping it.
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${wait}`);
        const results = (await handlerCall(() => handler.applyPage(batch, { ...ctx, tx: this.untilInstant(tx, time) }))) as ImportApplyRowResult[];
        await tx.$executeRawUnsafe('SET LOCAL lock_timeout TO DEFAULT');
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${STOCK_SAVEPOINT}`);
        for (const result of results) out.set(Number(result.row_id), result);
        spent += this.clock.now() - started;
        loaded += batch.length;
        return 'written';
      } catch (error) {
        const deadlock = isDeadlock(error);
        // Its transaction ended under the write: of the moment, like a lock, so the next round writes it.
        const busy = deadlock || isLockTimeout(error) || error instanceof ImportStockWriteLostError;
        if (!time.over && !busy && !(error instanceof ImportHandlerPageError) && !isImportApprovalRequiredError(error)) throw error;
        await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${STOCK_SAVEPOINT}`);
        this.logger.warn(`[ImportApply] run=${ctx.run_public_id} stock of ${batch.length} row(s): ${(error as Error)?.message}`);
        if (time.over) return 'no_time';
        return deadlock ? 'deadlock' : busy ? 'busy' : 'rejected';
      }
    };

    const bySku = new Map<unknown, ImportStagingRow[]>();
    for (const row of rows) bySku.set(row.data.sku, [...(bySku.get(row.data.sku) ?? []), row]);
    const queue: ImportStagingRow[][][] = [[...bySku.values()]];
    const held: ImportStagingRow[][][] = [];
    let longestWait = STOCK_LOCK_WAIT_MS;
    for (let part = queue.shift(); part; part = queue.shift()) {
      const pace = loaded > 0 ? spent / loaded : null;
      const needs = (pace ?? 0) * part.flat().length;
      const alone = part.length === 1;
      const tooBig = pace === null || needs > left() / 2;
      let ended: StockAttempt | 'halve' = 'halve';
      if (alone ? needs > left() : left() <= 0) ended = 'no_time';
      else if (alone) ended = await attempt(part, longestWait, left());
      else if (!tooBig) ended = await attempt(part, longestWait, left() / 2);
      if (ended === 'written') continue;
      if (ended === 'busy' || ended === 'deadlock') longestWait = STOCK_LOCK_PROBE_MS;
      if (!alone) {
        const cut = pace === null ? 1 : Math.ceil(part.length / 2);
        if (left() > 0) queue.unshift(part.slice(0, cut), part.slice(cut));
        else leaveOut(part, STOCK_NO_TIME);
      } else if (ended === 'busy' || ended === 'deadlock') {
        held.push(part);
      } else if (ended !== 'rejected') {
        leaveOut(part, STOCK_NO_TIME);
      }
    }
    let retries = 0;
    for (const part of held) {
      let ended = await attempt(part, STOCK_LOCK_WAIT_MS, left());
      for (; ended === 'deadlock' && retries < STOCK_DEADLOCK_RETRIES; retries += 1) ended = await attempt(part, STOCK_LOCK_WAIT_MS, left());
      // Another operation did hold it, also when there was no time to insist.
      if (ended !== 'written' && ended !== 'rejected') leaveOut(part, STOCK_BUSY);
    }
    return out;
  }

  /**
   * `tx` that starts no query after `time.until`: it throws and says so in
   * `time.over`. The target can still undo its own savepoint, so a wait for a
   * lock that ends past that instant keeps its own error.
   */
  private untilInstant(tx: ImportApplyDb, time: { until: number; over: boolean }): ImportApplyDb {
    const check = (): void => {
      if (this.clock.now() <= time.until) return;
      time.over = true;
      throw new ImportStockTimeOverError();
    };
    return new Proxy(tx, {
      get: (target, key) => {
        if (key === '$executeRawUnsafe') {
          return (query: string, ...values: unknown[]) => {
            if (!query.startsWith('ROLLBACK TO SAVEPOINT')) check();
            return target.$executeRawUnsafe(query, ...values);
          };
        }
        check();
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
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
    // half-written outside the transaction, so `applyPages` opens it again.
    return this.retryTransient(handler.undo === 'exact' ? IMPORT_RETRY_BACKOFF_MS : [], fn);
  }

  private async retryTransient<T>(retries: readonly number[], fn: () => Promise<T>): Promise<T> {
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
    if (await this.signals.cancelRequested(state.run.public_id, state.jobId)) return { kind: 'cancel' };
    if (this.signals.shutdownRequested()) return { kind: 'chain' };
    if (this.clock.now() - state.started >= IMPORT_LIMITS.applyChainAfterMs) return { kind: 'chain' };
    return null;
  }

  /**
   * The load's bar (§13.1 «Carga»): ETA from the measured speed, written at
   * most every 5 s (at once on a new table) and sent to the author on every
   * page (the publisher throttles to 1 event/s).
   */
  private async progress(state: LoadState, target: ImportTargetKey, message = 'Cargando'): Promise<void> {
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
        modules: importLoadModules(state.plans.map((p) => p.table), target),
        counts: {
          total: state.total,
          processed: state.processed,
          created: state.delta.created,
          updated: state.delta.updated,
          failed: state.delta.errors,
          skipped: state.delta.skipped,
        },
        message,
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
    if (outcome !== 'skipped' && stop.kind !== 'approval') await this.settle(run, keys);
    // Only the owner that moved the run releases (every key of the run).
    if (outcome !== 'skipped') await this.locks.releaseRun(run.public_id, keys);
    return outcome;
  }

  /**
   * End of the load: `completed` when something was written, even if only
   * categories (or it is a continuation), or when everything new was already
   * in the store by the time it loaded (§18.2: 0 created, not a failure).
   * Otherwise `failed` (`apply_nothing_applied`: data or permissions, §13.2).
   * The first exit fixes `completed_at` / `undo_until`.
   */
  private async finish(state: LoadState, plans: readonly ImportApplyTablePlan[]): Promise<ImportApplyOutcome> {
    const db = this.tx.base();
    const { run, jobId, keys } = state;
    const now = new Date(this.clock.now());
    const from = { status: 'applying' as const, job_id: jobId };
    const applied = (await this.repo.pagesDone(db, run.store_id, run.id)) > 0 || run.completed_at !== null;
    const ended = applied || !(await this.repo.hasLoadErrors(db, run.store_id, run.id));
    let detail: Record<string, unknown> | undefined;
    if (run.error_detail?.approval) {
      // The approval wait is over: the run no longer shows it.
      const { approval: _done, ...rest } = run.error_detail;
      void _done;
      detail = rest;
    }
    const moved = ended
      ? await this.repo.moveRun(db, run, from, { status: 'completed', ...(detail ? { error_detail: detail } : {}) }, now)
      : await this.repo.moveRun(db, run, from, { status: 'failed', failure_code: 'apply_nothing_applied' }, now);
    if (!moved) return 'skipped';
    await this.settle(run, keys);
    // Every key of the run, also those of tables applied by an earlier job.
    await this.locks.releaseRun(run.public_id, keys);
    if (applied) await this.remember(run, plans);
    return ended ? 'completed' : 'failed';
  }

  /**
   * What a table left committed without loading (`settle` of its target).
   * Never fatal: the reconciler tries again. Thousands of loads take many
   * pages, and the run already left `applying`: between pages the locks are
   * renewed, so nobody loads over them. A lost lock, SIGTERM or the time of a
   * job leave the rest to the reconciler.
   */
  private async settle(run: ImportApplyRunRow, keys: readonly string[]): Promise<void> {
    const started = this.clock.now();
    const goOn = async (): Promise<boolean> =>
      !this.signals.shutdownRequested() &&
      this.clock.now() - started < SETTLE_MAX_MS &&
      (await this.locks.renewAll(run.public_id, keys)) === 0;
    for (const handler of this.registry.list() as unknown as ImportApplyHandler[]) {
      if (!handler.settle) continue;
      try {
        await handler.settle({ id: run.id, store_id: run.store_id }, goOn);
      } catch (error) {
        this.logger.warn(`[ImportApply] settle ${handler.key} run=${run.public_id}: ${(error as Error)?.message}`);
      }
    }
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
          // The retention already removed the headers (u2-11): nothing to learn.
          if (!columns.some((c) => typeof c.header === 'string')) return [];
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
