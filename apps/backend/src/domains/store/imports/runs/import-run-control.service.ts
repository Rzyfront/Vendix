import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { randomUUID } from 'crypto';
import type Redis from 'ioredis';
import { Prisma } from '@prisma/client';
import { AuditService } from '@common/audit/audit.service';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  IMPORT_APPLY_QUEUE,
  checkImportRunTransition,
  importRunRequestId,
  isNeedsInputReason,
  type ImportRunCloseReason,
  type ImportRunStatus,
  type NeedsInputReason,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { askImportCancel, clearImportCancel } from '../common/import-cancel-signal';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  tenantWhere,
} from '../common/import-tenant-sql';
import { IMPORT_ARCHIVE_PERMISSIONS_KEY } from '../archive/import-archive-payroll';
import { importPendingAdjustments, importWaitingTable } from '../apply/import-apply-approvals';
import { ImportApplyLockService } from '../apply/import-apply-lock.service';
import { ImportApplyTransactions } from '../apply/import-apply.ports';
import { ImportApplyReconciler } from '../apply/import-apply.reconciler';
import { ImportApplyRepository, LOAD_END_TX, type ImportApplyDb } from '../apply/import-apply.repository';
import { ImportRevertInterruptedPages, type ImportRevertAdoption } from '../revert/import-revert-interrupted';
import { ImportApplyLauncher } from '../staging/import-apply-launcher';
import { quantityDecimals, withQuantityDecimals, type QuantityDecimals } from '../staging/quantity-decimals';
import { STOCK_HISTORY_KEY, isAdvancesTable } from '../staging/staging.types';
import { nextImportRunNumber } from './import-run-number';
import { ImportRunTransitionHooks } from './import-run-hooks';
import {
  IMPORT_AUDIT_ACTIONS,
  IMPORT_AUDIT_RESOURCE,
  ImportRunsService,
} from './import-runs.service';

/** Statuses of the load the cancellation of this service owns (§13.3). */
const LOAD_STATUSES: readonly ImportRunStatus[] = ['queued', 'applying', 'needs_input'];

/** A run whose rows with errors can be retried in a child run (§13.5). */
const RETRYABLE_PARENT_STATUSES: readonly ImportRunStatus[] = ['completed', 'partial'];

/**
 * A child that already took the rows of the parent: alive, or loaded at
 * least once (`completed_at` set) and not fully undone. «Reintentar» answers
 * that child instead of creating another one, so the same failed rows are
 * never applied twice (the parent rows stay `error`). A `cancelled`,
 * `expired`, `failed` before its first page or `reverted` child applied
 * nothing that remains: the rows can be retried again.
 */
const LIVE_CHILD_STATUSES: readonly ImportRunStatus[] = [
  'uploaded',
  'analyzing',
  'needs_input',
  'ready',
  'queued',
  'applying',
];
const CHILD_UNDONE_STATUSES: readonly ImportRunStatus[] = ['reverted', 'cancelled', 'expired'];

/**
 * Rows `s` of an import that failed and that none of its `children` took: by
 * their preview or, once it is purged, by their results.
 */
function rowsToRetry(store_id: number, parent_id: number, children: readonly number[]): Prisma.Sql {
  const failed = Prisma.sql`s."status" = 'error' AND s."excluded" = false`;
  if (children.length === 0) return failed;
  const store = { store_id };
  const ids = Prisma.sql`ANY(${[...children]}::int[])`;
  return Prisma.sql`${failed} AND (s."table_id", s."row_number") NOT IN (
    SELECT mine."id", took."row_number" FROM (
      SELECT t."source_id", t."table_key", r."row_number" FROM "import_staging_rows" r
        JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
        WHERE r."run_id" = ${ids} AND ${tenantSql(store, 'r')}
      UNION SELECT o."source_id", o."table_key", o."row_number" FROM "import_row_outcomes" o WHERE o."run_id" = ${ids} AND ${tenantSql(store, 'o')}
    ) took
    JOIN "import_sources" theirs ON theirs."id" = took."source_id" AND ${tenantSql(store, 'theirs')}
    JOIN "import_sources" own ON own."run_id" = ${parent_id} AND own."sha256" = theirs."sha256" AND ${tenantSql(store, 'own')}
    JOIN "import_tables" mine ON mine."run_id" = ${parent_id} AND mine."source_id" = own."id" AND mine."table_key" = took."table_key" AND ${tenantSql(store, 'mine')})`;
}

export const IMPORT_RUN_CONTROL_AUDIT_ACTIONS = {
  cancelRequested: 'import.cancel_requested',
  continuationStopped: 'import.continuation_stopped',
  closed: 'import.closed',
  retryErrors: 'import.retry_errors',
  adjustmentsExcluded: 'import.adjustments_excluded',
} as const;

export type ImportRunCancelOutcome =
  /** Moved now to `cancelled`. */
  | 'moved'
  /** A continuation stopped back to `partial`: what was applied stays. */
  | 'stopped'
  /** `applying`: the job stops at the end of the page in progress. */
  | 'requested'
  /** Already `cancelled`. */
  | 'noop';

/** «Revisar aprobaciones»: the load goes on, some answer is missing, or it is still asking. */
export type ImportApprovalCheck = 'resumed' | 'waiting' | 'checking';

/** With thousands of rows asking takes minutes: the screen gets its answer before, and the check goes on. */
export const IMPORT_APPROVAL_CHECK_REPLY_MS = 20_000;
/** One check per import at a time; the key outlives a process that died asking. */
const APPROVAL_CHECK_TTL_SECONDS = 300;
export const importApprovalCheckKey = (publicId: string): string => `import:approval-check:${publicId}`;

const NOT_WAITING = 'La carga ya no espera aprobaciones: no se excluyó nada. Recarga para ver cómo va.';

/** The two answers of the `approval` card, for a table whose preview had none (its flow is newer). */
const APPROVAL_OPTIONS = [
  { value: 'request', label: 'Solicitar aprobación' },
  { value: 'exclude', label: 'Excluir conteos y ajustes' },
];

interface LoadRun {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  status: ImportRunStatus;
  needs_input_reason: NeedsInputReason | null;
  origin: string;
  apply_job_id: string | null;
  cancel_requested_at: Date | null;
  completed_at: Date | null;
  undo_until: Date | null;
  confirmed_revision: number | null;
  error_detail: Record<string, unknown> | null;
  context: unknown;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/** What a retry inherits: all but how the parent was confirmed (the child is reviewed and confirmed anew) and how often it failed to close. */
function retryContext(value: unknown): Prisma.InputJsonValue | undefined {
  const context = record(value);
  if (!context) return undefined;
  const { confirm: _confirm, auto_close_failures: _failures, ...rest } = context;
  return rest as Prisma.InputJsonValue;
}

/**
 * What a retried table keeps of `decided_by`: a kardex is still one with only
 * its failed rows, and a list still a list (§18.3); and, once the purge took
 * its headers, which permission its file asks for (u6-23).
 */
function retryDecidedBy(value: unknown, decimals: QuantityDecimals | null): { decided_by?: Prisma.InputJsonValue } {
  const from = record(value) ?? {};
  const kept: Record<string, unknown> = {};
  if (typeof from[STOCK_HISTORY_KEY] === 'boolean') kept[STOCK_HISTORY_KEY] = from[STOCK_HISTORY_KEY];
  if (Array.isArray(from[IMPORT_ARCHIVE_PERMISSIONS_KEY])) {
    kept[IMPORT_ARCHIVE_PERMISSIONS_KEY] = from[IMPORT_ARCHIVE_PERMISSIONS_KEY];
  }
  if (decimals) return { decided_by: withQuantityDecimals(kept, decimals) };
  return Object.keys(kept).length ? { decided_by: kept as Prisma.InputJsonValue } : {};
}

/**
 * A receipt keeps its date and its total in the header of its table: without
 * it, the retry of its lines could never load (u5-41). It is erased with the
 * child's staging, like the cells the retry copies (§4.4).
 */
function retryExpenseHeader(table: { target_key: string | null; document_header: Prisma.JsonValue | null }): { document_header?: Prisma.InputJsonValue } {
  if (table.target_key !== 'expenses' || table.document_header === null) return {};
  return { document_header: table.document_header as Prisma.InputJsonValue };
}

/**
 * Run controls around the load (u2-07, §13.2–§13.5), kept out of
 * `ImportRunsService` because they reach `apply/` (locks, load queue), which
 * the analysis workers must never reach (`architecture.spec.ts`):
 *
 * - `cancel`: «Descartar importación» in every status. Before the load it
 *   delegates to `ImportRunsService.cancel`. `queued` and
 *   `needs_input(approval)` move now (compare-and-set with the guard of
 *   u0-03): `cancelled` when nothing was ever applied, otherwise back to
 *   `partial` with `undo_until` intact (a continuation never ends
 *   `cancelled`); the run's locks are released. `applying` is cooperative:
 *   the key `import:cancel:{public_id}` makes the job stop at the end of the
 *   page in progress (an accounting table finishes or rolls back whole).
 * - `closePartial`: `partial → completed` with `close_reason`
 *   (`user_closed`, or `auto_closed` at `undo_until`, used by u2-06). What a
 *   page cut in the middle left in the store is recognised first (u6-32).
 * - `retryErrors`: «Corregir ahora» creates a child run
 *   (`parent_run_id`) with the rows that failed, ready to review.
 * - `excludeAdjustments` and `checkApprovals`: the two ways out of
 *   `needs_input(approval)` (§14.4).
 */
@Injectable()
export class ImportRunControlService {
  private readonly logger = new Logger(ImportRunControlService.name);

  constructor(
    private readonly runs: ImportRunsService,
    private readonly tx: ImportApplyTransactions,
    private readonly repo: ImportApplyRepository,
    private readonly locks: ImportApplyLockService,
    @InjectQueue(IMPORT_APPLY_QUEUE) private readonly applyQueue: Queue,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    private readonly audit: AuditService,
    private readonly interrupted: ImportRevertInterruptedPages,
    private readonly launcher: ImportApplyLauncher,
    private readonly reconciler: ImportApplyReconciler,
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
  ) {}

  // ─── Cancel ─────────────────────────────────────────────────────────────

  /** The controller already checked the run is the caller's (author-only). */
  async cancel(publicId: string, retried = false): Promise<ImportRunCancelOutcome> {
    const ctx = this.tenant();
    const run = await this.load(ctx.store_id, publicId);
    if (!run) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    if (run.status === 'cancelled') return 'noop';
    const isApproval = run.status === 'needs_input' && run.needs_input_reason === 'approval';
    if (!LOAD_STATUSES.includes(run.status) || (run.status === 'needs_input' && !isApproval)) {
      await this.runs.cancel(publicId);
      return 'moved';
    }

    if (run.status === 'applying') return this.requestStop(run, ctx.user_id, retried);

    const db = this.tx.base();
    const now = new Date();
    const from = { status: run.status, needs_input_reason: run.needs_input_reason, job_id: null };
    const toCancelled = await this.repo.moveRun(db, run, from, { status: 'cancelled' }, now);
    const moved = toCancelled || (await this.repo.moveRun(db, run, from, { status: 'partial' }, now));
    if (!moved) {
      // The job claimed the run meanwhile (`queued → applying`): stop it there.
      const current = await this.load(ctx.store_id, publicId);
      if (current?.status === 'applying') return this.requestStop(current, ctx.user_id, true);
      if (current?.status === 'cancelled') return 'noop';
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_CANCELLABLE);
    }
    if (run.status === 'queued') await this.dropWaitingJob(run.apply_job_id);
    await this.releaseLocks(run);
    await this.audit.log({
      userId: ctx.user_id,
      storeId: run.store_id,
      organizationId: run.organization_id,
      // A continuation stopped back to `partial` is not a cancelled import.
      action: toCancelled ? IMPORT_AUDIT_ACTIONS.cancelled : IMPORT_RUN_CONTROL_AUDIT_ACTIONS.continuationStopped,
      resource: IMPORT_AUDIT_RESOURCE,
      resourceId: run.id,
      metadata: {
        public_id: run.public_id,
        status_before: run.status,
        status_after: toCancelled ? 'cancelled' : 'partial',
        needs_input_reason: run.needs_input_reason,
        continuation: run.completed_at !== null,
      },
    });
    return toCancelled ? 'moved' : 'stopped';
  }

  /** `applying`: cooperative stop between pages (§13.3). */
  private async requestStop(run: LoadRun, userId: number, retried = false): Promise<ImportRunCancelOutcome> {
    await askImportCancel(this.redis, run.public_id, run.apply_job_id);
    // The load may have left `applying` between the read and the SET. The key
    // is of that launch, so it never stops the next one; re-read and act on
    // the status the run really has.
    const current = await this.load(run.store_id, run.public_id);
    if (current?.status !== 'applying') {
      await clearImportCancel(this.redis, run.public_id, run.apply_job_id);
      if (!current || current.status === 'cancelled') return 'noop';
      if (retried) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_CANCELLABLE);
      // Back to `ready` (dead before its first page) or still cancellable:
      // cancel from there; a finished load (`completed`/`partial`) is not.
      if (current.status === 'completed' || current.status === 'partial') {
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_CANCELLABLE);
      }
      // Loaded again meanwhile and waiting its turn: nobody asked to stop that one.
      if (current.status === 'queued' && current.apply_job_id !== run.apply_job_id) {
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_CANCELLABLE);
      }
      return this.cancel(run.public_id, true);
    }
    if (current.apply_job_id !== run.apply_job_id) {
      // That load ended and another one is already running: nobody asked to
      // stop this one here. If somebody did, the SET above went over it.
      if (current.cancel_requested_at) await askImportCancel(this.redis, run.public_id, current.apply_job_id);
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_CANCELLABLE);
    }
    // When the person asked (audit of §13.3; the first request wins).
    const asked = await this.tx.base().import_runs.updateMany({
      where: tenantWhere(
        { store_id: run.store_id },
        { id: run.id, status: 'applying', apply_job_id: run.apply_job_id, cancel_requested_at: null },
      ),
      data: { cancel_requested_at: new Date() },
    });
    // Again, once the row says it: a late request of an earlier launch that
    // wrote its own meanwhile finds this one in the row and puts it back.
    // Not when that load already ended: its signal would only be in the way.
    const still = asked.count > 0 ? run : await this.load(run.store_id, run.public_id);
    if (still?.status === 'applying' && still.apply_job_id === run.apply_job_id) {
      await askImportCancel(this.redis, run.public_id, run.apply_job_id);
    }
    await this.audit.log({
      userId,
      storeId: run.store_id,
      organizationId: run.organization_id,
      action: IMPORT_RUN_CONTROL_AUDIT_ACTIONS.cancelRequested,
      resource: IMPORT_AUDIT_RESOURCE,
      resourceId: run.id,
      metadata: { public_id: run.public_id, status_before: 'applying' },
    });
    return 'requested';
  }

  // ─── Waiting for approvals ──────────────────────────────────────────────

  /**
   * «Excluir ajustes y seguir» (§14.4): with the load stopped for approvals,
   * answers `exclude` in the `approval` card of every table that still has
   * adjustments ahead and queues the load, all or nothing. The run row is held
   * meanwhile: a second click, the reconciler or an approval that arrives at
   * the same time find it already queued, so it is launched once. What was
   * loaded stays; the job closes the requests nobody has to answer any more.
   */
  async excludeAdjustments(publicId: string, revision: number): Promise<{ excluded: number }> {
    const ctx = this.tenant();
    const run = await this.load(ctx.store_id, publicId);
    if (!run) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    const store = { store_id: run.store_id };
    const now = new Date();
    const { move, tables } = await this.tx.run(async (tx) => {
      const [held] = await importScopedQueryRaw<
        { status: string; needs_input_reason: string | null; revision: number; error_detail: unknown }[]
      >(
        tx,
        importScopedSql`SELECT "status", "needs_input_reason", "revision", "error_detail"
          FROM "import_runs" WHERE "id" = ${run.id} AND ${tenantSql(store)} FOR UPDATE`,
      );
      const waiting = importWaitingTable(held?.error_detail);
      if (held?.status !== 'needs_input' || held.needs_input_reason !== 'approval' || !waiting) {
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, NOT_WAITING);
      }
      if (held.revision !== revision) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_REVISION_CONFLICT);
      const left = await importPendingAdjustments(tx, run, waiting);
      for (const { table_id } of left) await this.answerExclude(tx, run, table_id, now);
      const queued = await this.repo.casMove(
        tx,
        run,
        { status: 'needs_input', needs_input_reason: 'approval', job_id: null },
        { status: 'queued' },
        now,
      );
      if (!queued) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, NOT_WAITING);
      return { move: queued, tables: left };
    }, LOAD_END_TX);
    await this.repo.afterMove(move);
    const excluded = tables.reduce((sum, t) => sum + t.rows, 0);
    await this.audit.log({
      userId: ctx.user_id,
      storeId: run.store_id,
      organizationId: run.organization_id,
      action: IMPORT_RUN_CONTROL_AUDIT_ACTIONS.adjustmentsExcluded,
      resource: IMPORT_AUDIT_RESOURCE,
      resourceId: run.id,
      metadata: {
        public_id: run.public_id,
        status_before: 'needs_input',
        status_after: 'queued',
        rows: excluded,
        tables: tables.map((t) => ({ table_id: String(t.table_id), rows: t.rows })),
      },
    });
    // Not queued (Redis down): it goes back to `ready` or `partial` with the
    // adjustments already left out, and answers `IMPORT_RUN_ENQUEUE_FAILED`.
    await this.launcher.launch({ id: run.id, public_id: run.public_id, confirmed_revision: run.confirmed_revision }, 'continue');
    return { excluded };
  }

  /** The person's `exclude` in the `approval` card of a table, the same answer Revisar saves. */
  private async answerExclude(tx: ImportApplyDb, run: LoadRun, tableId: bigint, now: Date): Promise<void> {
    const answer = { chosen: { value: 'exclude' }, chosen_by: 'user', chosen_at: now, status: 'resolved' };
    const card = { run_id: run.id, table_id: tableId, kind: 'approval' };
    const answered = await tx.import_decisions.updateMany({
      where: tenantWhere({ store_id: run.store_id }, { ...card, status: { not: 'obsolete' } }),
      data: answer,
    });
    if (answered.count > 0) return;
    await tx.import_decisions.create({
      data: {
        ...card,
        store_id: run.store_id,
        organization_id: run.organization_id,
        impact: 'high',
        options: APPROVAL_OPTIONS,
        ...answer,
      },
    });
  }

  /**
   * «Revisar aprobaciones» (§14.4): asks now, instead of waiting for the pass
   * of the reconciler, with its same code: whichever moves the run launches it.
   */
  async checkApprovals(publicId: string): Promise<ImportApprovalCheck> {
    const ctx = this.tenant();
    const run = await this.load(ctx.store_id, publicId);
    if (!run) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    if (!this.waitsForApproval(run)) return 'resumed';
    const key = importApprovalCheckKey(run.public_id);
    // Without Redis it asks anyway: asking twice opens no second request.
    const token = randomUUID();
    const first = await this.redis.set(key, token, 'EX', APPROVAL_CHECK_TTL_SECONDS, 'NX').catch(() => 'OK');
    if (first !== 'OK') return 'checking';
    const asked = this.reconciler.reviewApprovals(run).finally(() => this.endCheck(key, token));
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => resolve('late'), IMPORT_APPROVAL_CHECK_REPLY_MS);
    });
    const outcome = await Promise.race([asked, late]).finally(() => clearTimeout(timer));
    if (outcome === 'late') {
      asked.catch((error: unknown) =>
        this.logger.warn(`[ImportRun] approvals of ${run.public_id} not checked: ${(error as Error)?.message ?? error}`),
      );
      return 'checking';
    }
    if (outcome) return 'resumed';
    const current = await this.load(run.store_id, run.public_id);
    return current && this.waitsForApproval(current) ? 'waiting' : 'resumed';
  }

  /** Only its own key: a check longer than the key must not free the one of the next. */
  private async endCheck(key: string, token: string): Promise<void> {
    try {
      if ((await this.redis.get(key)) === token) await this.redis.del(key);
    } catch {
      // Redis down: the key expires by itself.
    }
  }

  private waitsForApproval(run: LoadRun): boolean {
    return run.status === 'needs_input' && run.needs_input_reason === 'approval';
  }

  // ─── Close a partial ────────────────────────────────────────────────────

  /**
   * `partial → completed` with its `close_reason` (§13.2). `auto_closed`
   * only once `undo_until` passed (u2-06 calls it then). Compare-and-set:
   * `false` when the run is no longer `partial` (a continuation started).
   *
   * Nobody can press «Continuar» on a closed run, so the records a page cut
   * in the middle left in the store (§13.4) are recognised here, in the same
   * transaction: the move holds the run row, and a failure to recognise them
   * undoes it, so the run stays `partial` with its staging. It writes no row
   * of the file, no stock and no entry.
   */
  async closePartial(
    run: { id: number; store_id: number },
    reason: Extract<ImportRunCloseReason, 'user_closed' | 'auto_closed'>,
    now: Date = new Date(),
  ): Promise<boolean> {
    const check = checkImportRunTransition(
      { status: 'partial' },
      { status: 'completed' },
      // `partial` always has `completed_at`: it is a continuation by definition.
      { pages_done: 1, completed_at: now, close_reason: reason },
    );
    if (!check.ok) return false;
    const closed = await this.tx.run(async (tx) => {
      const moved = await tx.import_runs.updateMany({
        where: tenantWhere(
          { store_id: run.store_id },
          {
            id: run.id,
            status: 'partial',
            ...(reason === 'auto_closed' ? { undo_until: { lte: now } } : {}),
          },
        ),
        // What the close recognises of a cut page changes the state of its archived rows (u6-02).
        data: { status: 'completed', close_reason: reason, archive_status: 'pending' },
      });
      return moved.count === 0 ? null : { adoption: await this.adoptInterrupted(tx, run, now) };
    }, IMPORT_LIMITS.tx.accountingTable);
    if (!closed) return false;
    if (closed.adoption) {
      const { adopted, unrecognised, gone } = closed.adoption;
      this.logger.log(`[ImportRunControl] closed run=${run.id} with a cut page: adopted=${adopted} to_check=${unrecognised} gone=${gone}`);
    }
    await this.hooks?.afterMove({
      run_id: run.id,
      store_id: run.store_id,
      from: { status: 'partial' },
      to: { status: 'completed' },
      sets_completion: false,
    });
    return true;
  }

  /** The records of the cut pages of a run that ends: their item, their result and the count. `null` = no cut page. */
  private async adoptInterrupted(
    tx: ImportApplyDb,
    { id, store_id }: { id: number; store_id: number },
    now: Date,
  ): Promise<ImportRevertAdoption | null> {
    if (!(await this.interrupted.pending(tx, store_id, id))) return null;
    const run = await tx.import_runs.findFirstOrThrow({
      where: tenantWhere({ store_id }, { id }),
      select: { public_id: true, organization_id: true, user_id: true },
    });
    return this.interrupted.adopt(
      tx,
      {
        run_id: id,
        public_id: run.public_id,
        store_id,
        organization_id: run.organization_id,
        user_id: run.user_id,
        // Nobody asked for it: it reads and records, and no permission decides it.
        roles: [],
        permissions: [],
        request_id: importRunRequestId(run.public_id),
      },
      { settle: true, now },
    );
  }

  // ─── Retry rows with errors ─────────────────────────────────────────────

  /**
   * «Corregir ahora» (§13.5): a child run (`parent_run_id`, same
   * store by the composite FK) with the rows of the parent that ended in
   * `error`, their table definitions and their errors, in `ready` so its
   * Revisar opens with them. No file is copied: the child's sources keep the
   * metadata and point at the parent's kept original (D21). Retrying again
   * answers the child that already took the rows (alive or loaded), so the
   * same rows are never applied twice; the ones that failed afterwards (the
   * parent went on with «Continuar») go in a child of their own.
   */
  async retryErrors(publicId: string): Promise<{ public_id: string; number: number }> {
    const ctx = this.tenant();
    const parent = await this.load(ctx.store_id, publicId);
    if (!parent) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    if (parent.user_id !== ctx.user_id) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_AUTHOR_ONLY);
    if (!RETRYABLE_PARENT_STATUSES.includes(parent.status)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    const store = { store_id: parent.store_id };

    const result = await this.tx.run(
      async (tx) => {
        // Serializes two clicks on the same parent: the second one waits and
        // then finds the child the first one created.
        await importScopedQueryRaw(
          tx,
          importScopedSql`SELECT "id" FROM "import_runs" WHERE "id" = ${parent.id} AND ${tenantSql(store)} FOR UPDATE`,
        );
        const children = await tx.import_runs.findMany({
          where: tenantWhere(store, {
            parent_run_id: parent.id,
            OR: [
              { status: { in: [...LIVE_CHILD_STATUSES] } },
              { completed_at: { not: null }, status: { notIn: [...CHILD_UNDONE_STATUSES] } },
            ],
          }),
          select: { id: true, public_id: true, number: true, status: true },
          orderBy: { id: 'desc' },
        });
        const alive = children.find((child) => LIVE_CHILD_STATUSES.includes(child.status as ImportRunStatus));
        if (alive) return { child: alive, created: false };

        const fresh = rowsToRetry(parent.store_id, parent.id, children.map((child) => child.id));
        const tables = (await importScopedQueryRaw<{ table_id: bigint; rows: number }[]>(
          tx,
          importScopedSql`SELECT s."table_id", COUNT(*)::int AS rows FROM "import_staging_rows" s
            WHERE s."run_id" = ${parent.id} AND ${tenantSql(store, 's')} AND ${fresh} GROUP BY s."table_id"`,
        )).map((table) => ({ table_id: BigInt(table.table_id), rows: Number(table.rows) }));
        // Another import already took every one of them: that one is where they are corrected.
        if (tables.length === 0 && children.length > 0) return { child: children[0], created: false };
        if (tables.length === 0) {
          throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, 'No hay filas con error para reintentar.');
        }

        const number = await nextImportRunNumber(tx, parent.store_id);
        const total = tables.reduce((sum, t) => sum + t.rows, 0);
        const created = await tx.import_runs.create({
          data: {
            number,
            store_id: parent.store_id,
            organization_id: parent.organization_id,
            user_id: parent.user_id,
            // A retry keeps where the import came from (Vex or the importer).
            origin: parent.origin,
            context: retryContext(parent.context),
            status: 'ready',
            revision: 0,
            stage_progress: [],
            row_count: total,
            table_count: tables.length,
            parent_run_id: parent.id,
            expires_at: new Date(Date.now() + IMPORT_LIMITS.unconfirmedStagingTtlHours * 3_600_000),
          },
          select: { id: true, public_id: true, number: true },
        });
        const parentTables = await tx.import_tables.findMany({
          where: tenantWhere(store, { run_id: parent.id, id: { in: tables.map((t) => t.table_id) } }),
          // The child gets its own (`saveRetryLedger`).
          omit: { row_ledger: true },
          orderBy: { id: 'asc' },
        });
        const sourceMap = new Map<number, number>();
        const tableMap = new Map<bigint, bigint>();
        for (const table of parentTables) {
          let sourceId = sourceMap.get(table.source_id);
          if (sourceId === undefined) {
            sourceId = await this.copySource(tx, parent, created.id, table.source_id);
            sourceMap.set(table.source_id, sourceId);
          }
          const count = tables.find((t) => t.table_id === BigInt(table.id))?.rows ?? 0;
          const copy = await tx.import_tables.create({
            data: {
              run_id: created.id,
              store_id: parent.store_id,
              organization_id: parent.organization_id,
              source_id: sourceId,
              table_key: table.table_key,
              locator: table.locator,
              target_key: table.target_key,
              movement: table.movement,
              source_system: table.source_system,
              column_map: table.column_map as Prisma.InputJsonValue,
              confidence: table.confidence,
              is_manual: table.is_manual,
              layout: table.layout,
              layout_ops: (table.layout_ops ?? undefined) as Prisma.InputJsonValue | undefined,
              atomicity: table.atomicity,
              // Its rows are some of the column: they are read as the whole one told.
              ...retryDecidedBy(table.decided_by, await quantityDecimals(tx, table)),
              ...retryExpenseHeader(table),
              apply_order: table.apply_order,
              status: 'ready',
              row_count: count,
              is_payroll: table.is_payroll,
            },
            select: { id: true },
          });
          tableMap.set(BigInt(table.id), BigInt(copy.id));
          // An error of the parent's load is not one of the child's: its own end
          // only looks at what failed while it loaded (`hasLoadErrors`).
          const withoutStage = Prisma.sql`CASE WHEN jsonb_typeof(s."errors") = 'array' THEN COALESCE(
            (SELECT jsonb_agg(i.issue - 'stage' ORDER BY i.n) FROM jsonb_array_elements(s."errors") WITH ORDINALITY AS i(issue, n)), '[]'::jsonb)
            ELSE s."errors" END`;
          await importScopedExecuteRaw(
            tx,
            importScopedSql`INSERT INTO "import_staging_rows"
              ("run_id", "store_id", "organization_id", "table_id", "row_ref", "row_number", "group_key",
               "data", "raw", "match_key", "action", "status", "existing_id", "matched_by", "existing_choice", "errors", "edited",
               "excluded", "row_version", "extraction_confidence", "created_at", "updated_at")
              SELECT ${created.id}, s."store_id", s."organization_id", ${copy.id}, s."row_ref", s."row_number",
                     s."group_key", s."data", s."raw", s."match_key", s."action", 'error', s."existing_id",
                     s."matched_by", s."existing_choice",
                     ${withoutStage}, s."edited", false, 0, s."extraction_confidence", now(), now()
              FROM "import_staging_rows" s
              WHERE s."run_id" = ${parent.id} AND s."table_id" = ${table.id} AND ${tenantSql(store, 's')}
                AND ${fresh}`,
          );
          // Not rows of the file: the ones of its bookings are counted there (u6-38).
          if (!isAdvancesTable(table)) await this.saveRetryLedger(tx, parent.store_id, created.id, copy.id);
        }
        await this.copyDecisions(tx, parent, created.id, tableMap);
        return { child: created, created: true };
      },
      IMPORT_LIMITS.tx.applyPage,
    );
    const { child } = result;
    if (!result.created) return { public_id: child.public_id, number: child.number };

    await this.audit.log({
      userId: ctx.user_id,
      storeId: parent.store_id,
      organizationId: parent.organization_id,
      action: IMPORT_RUN_CONTROL_AUDIT_ACTIONS.retryErrors,
      resource: IMPORT_AUDIT_RESOURCE,
      resourceId: child.id,
      metadata: { public_id: child.public_id, parent_public_id: parent.public_id },
    });
    return { public_id: child.public_id, number: child.number };
  }

  // ─── Internals ──────────────────────────────────────────────────────────

  /**
   * The rows the child received are the ones it retries, with their number in
   * the file (§18.1): nothing of the rest of the parent's table counts here.
   */
  private async saveRetryLedger(tx: ImportApplyDb, storeId: number, runId: number, tableId: bigint): Promise<void> {
    await importScopedExecuteRaw(
      tx,
      importScopedSql`UPDATE "import_tables" t SET "row_ledger" = c.ledger
        FROM (SELECT jsonb_build_object('received', COUNT(*), 'first_row', MIN(s."row_number"),
                  'last_row', MAX(s."row_number"), 'discarded', '[]'::jsonb, 'retry', true) AS ledger
                FROM "import_staging_rows" s
                WHERE s."run_id" = ${runId} AND s."table_id" = ${tableId} AND ${tenantSql({ store_id: storeId }, 's')}) c
        WHERE t."id" = ${tableId} AND t."run_id" = ${runId} AND ${tenantSql({ store_id: storeId }, 't')}`,
    );
  }

  /**
   * The decisions the person already took on the parent (run-wide ones and
   * those of the copied tables: movement, accounting date, approvals…) go
   * with the child, so loading it applies the retried rows under the same
   * choices instead of asking again or loading without them. Obsolete ones
   * stay behind.
   */
  private async copyDecisions(
    tx: ImportApplyDb,
    parent: LoadRun,
    childRunId: number,
    tableMap: ReadonlyMap<bigint, bigint>,
  ): Promise<void> {
    const decisions = await tx.import_decisions.findMany({
      where: tenantWhere(
        { store_id: parent.store_id },
        {
          run_id: parent.id,
          status: { not: 'obsolete' },
          OR: [{ table_id: null }, { table_id: { in: [...tableMap.keys()] } }],
        },
      ),
      orderBy: { id: 'asc' },
    });
    if (decisions.length === 0) return;
    const json = (value: Prisma.JsonValue | null): Prisma.InputJsonValue | typeof Prisma.DbNull =>
      value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue);
    await tx.import_decisions.createMany({
      data: decisions.map((d) => ({
        run_id: childRunId,
        store_id: parent.store_id,
        organization_id: parent.organization_id,
        table_id: d.table_id === null ? null : (tableMap.get(BigInt(d.table_id)) ?? null),
        kind: d.kind,
        impact: d.impact,
        options: d.options as Prisma.InputJsonValue,
        suggested: json(d.suggested),
        suggested_by: d.suggested_by,
        chosen: json(d.chosen),
        chosen_by: d.chosen_by,
        chosen_at: d.chosen_at,
        status: d.status,
      })),
    });
  }

  private async copySource(
    tx: ImportApplyDb,
    parent: LoadRun,
    childRunId: number,
    sourceId: number,
  ): Promise<number> {
    // Waits for an «Eliminar archivo original» under way, so the child never
    // inherits a copy that is being deleted (that one takes the same rows).
    await importScopedQueryRaw(
      tx,
      importScopedSql`SELECT "id" FROM "import_sources"
        WHERE "id" = ${sourceId} AND "run_id" = ${parent.id} AND ${tenantSql({ store_id: parent.store_id })} FOR SHARE`,
    );
    const source = await tx.import_sources.findFirstOrThrow({
      where: tenantWhere({ store_id: parent.store_id }, { id: sourceId, run_id: parent.id }),
    });
    // The working copy is gone; the kept original is the parent's (D21): the
    // child points at it and never deletes it.
    const copy = await tx.import_sources.create({
      data: {
        run_id: childRunId,
        store_id: parent.store_id,
        organization_id: parent.organization_id,
        sha256: source.sha256,
        content_fingerprint: source.content_fingerprint,
        file_name: source.file_name,
        size_bytes: source.size_bytes,
        format_class: source.format_class,
        mime: source.mime,
        page_count: source.page_count,
        lane: source.lane,
        storage_status: 'deleted',
        deleted_at: source.deleted_at ?? new Date(),
        archive_key: source.archived_at || source.archive_deleted_at ? source.archive_key : null,
        archive_version_id: source.archive_version_id,
        archived_at: source.archived_at,
        archive_deleted_at: source.archive_deleted_at,
        archive_deleted_by: source.archive_deleted_by,
        // The rows as read go with their original (u6-23): never copied again.
        archive_rows_key: source.archived_at || source.archive_deleted_at ? source.archive_rows_key : null,
      },
      select: { id: true },
    });
    return copy.id;
  }

  private async load(storeId: number, publicId: string): Promise<LoadRun | null> {
    const row = await this.tx.base().import_runs.findFirst({
      where: tenantWhere({ store_id: storeId }, { public_id: publicId.toLowerCase() }),
      select: {
        id: true,
        public_id: true,
        store_id: true,
        organization_id: true,
        user_id: true,
        status: true,
        needs_input_reason: true,
        origin: true,
        apply_job_id: true,
        cancel_requested_at: true,
        completed_at: true,
        undo_until: true,
        confirmed_revision: true,
        error_detail: true,
        context: true,
      },
    });
    if (!row) return null;
    return {
      ...row,
      status: row.status as ImportRunStatus,
      needs_input_reason: isNeedsInputReason(row.needs_input_reason) ? row.needs_input_reason : null,
      error_detail: record(row.error_detail),
    };
  }

  /** Every lock of the run, by compare-and-delete (C5; foreign keys untouched). */
  private async releaseLocks(run: LoadRun): Promise<void> {
    const scope = record(run.context)?.scope;
    await this.locks
      .releaseAllForRun(run.public_id, {
        store_ids: [run.store_id],
        ...(scope === 'organization' ? { organization_id: run.organization_id } : {}),
      })
      .catch((error: unknown) =>
        this.logger.warn(`[ImportRun] locks of ${run.public_id} not released: ${(error as Error)?.message ?? error}`),
      );
  }

  /** A `queued` job waiting for its locks is removed; an active one finds the run moved. */
  private async dropWaitingJob(jobId: string | null): Promise<void> {
    if (!jobId) return;
    try {
      const job = await this.applyQueue.getJob(jobId);
      if (!job) return;
      const state = await job.getState();
      if (state === 'waiting' || state === 'delayed' || state === 'prioritized') await job.remove();
    } catch (error) {
      this.logger.warn(`[ImportRun] queued load ${jobId} not removed: ${(error as Error)?.message ?? error}`);
    }
  }

  private tenant(): { store_id: number; organization_id: number; user_id: number } {
    const ctx = RequestContextService.getContext();
    if (ctx?.store_id == null || ctx.organization_id == null) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (ctx.user_id == null) throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    return { store_id: ctx.store_id, organization_id: ctx.organization_id, user_id: ctx.user_id };
  }
}
