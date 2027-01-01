import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Queue } from 'bullmq';
import { Prisma } from '@prisma/client';
import type Redis from 'ioredis';
import { RequestContextService } from '@common/context/request-context.service';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  IMPORT_APPLY_QUEUE,
  isNeedsInputReason,
  type ImportRunStatus,
  type NeedsInputReason,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { INITIAL_STOCK_REGISTER, INITIAL_STOCK_REGISTER_EFFECT } from '../accounting/initial-stock-period';
import { importCancelAsked } from '../common/import-cancel-signal';
import { importScopedExecuteRaw, importScopedQueryRaw, importScopedSql, tenantSql, tenantWhere } from '../common/import-tenant-sql';
import { importDraftExpiry, renewImportDraftLife } from '../runs/import-run-draft-life';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { ImportApplyLauncher } from '../staging/import-apply-launcher';
import { ImportApplyLockService } from './import-apply-lock.service';
import { ImportApplyTransactions } from './import-apply.ports';
import { ImportApplyRepository, LOAD_END_TX, type ImportApplyTableRow } from './import-apply.repository';
import { askImportApprovals, importApprovalRequest, importApprovalWithdrawal, importWaitingTable } from './import-apply-approvals';
import { importTablesToWithdraw } from '../adapters/import-approval-marks';
import type { ImportApplyHandler } from './import-apply.types';
import { IMPORT_ARCHIVE_MAX_UNREADABLE, IMPORT_ARCHIVE_ORIGINAL_KEY } from '../archive/import-archive.repository';
import { ImportArchiveQueue, importArchiveGuardKey, importArchiveTriesKey, readArchiveTries, writeArchiveTries } from './import-archive-job';

/** BullMQ states in which a load job still owns its run (it runs or will). */
const LIVE_JOB_STATES = new Set(['active', 'waiting', 'delayed', 'prioritized', 'waiting-children']);

/**
 * A load job that waits in the queue (a chained page after SIGTERM, a deploy,
 * a busy queue) beats no heartbeat until a worker takes it. It stays alive
 * while its own `deadline_at` has not passed (a later delivery writes
 * nothing, so past it the job is as good as dead). A job without
 * `deadline_at` (enqueued before the field existed) gets this much since its
 * last beat. Also the age of a `queued` run before the reconciler checks
 * whether its job still exists. A killed worker leaves its job `active`, so
 * the 2 min heartbeat rule still frees the locks before minute 8 (§13.4).
 */
export const IMPORT_RECONCILER_QUEUED_GRACE_MS = 5 * 60_000;

/** Runs read per page; a pass walks every page by id cursor. */
export const IMPORT_RECONCILER_BATCH = 100;
/** Pages per kind and pass (bounds one pass; the next pass continues). */
const IMPORT_RECONCILER_MAX_PAGES = 50;

/** `error_detail.code` of a load the reconciler found dead (§13.4). */
export const IMPORT_RUN_INTERRUPTED = 'interrupted';

/** `error_detail.code` of a `queued` run whose job vanished from BullMQ. */
export const IMPORT_RUN_JOB_LOST = 'job_lost';

const HOUR_MS = 3_600_000;

/**
 * A run whose `emit_pending` events were emitted again waits this long before
 * the next attempt: a handler that keeps failing is retried every 15 min, not
 * every minute (the first attempt, in the pass that found the dead load, is
 * immediate).
 */
export const IMPORT_RECONCILER_REEMIT_BACKOFF_SECONDS = 15 * 60;

/**
 * How often an import that waits asks again for every approval: some queries
 * per row, for up to 10.000 rows, while the other stores wait for this pass.
 * Between asks a single read says whether the person got an answer
 * (`approvalAnswers`): with none, only once per `IDLE`; a table of more than
 * one page whose requests are still being answered, once per `BUSY`.
 */
export const IMPORT_APPROVAL_IDLE_MS = 10 * 60_000;
export const IMPORT_APPROVAL_BUSY_MS = 5 * 60_000;
const APPROVAL_OPERATION = 'inventory_adjustment.create';

const reemitGuardKey = (publicId: string): string => `import:reemit:${publicId}`;

/**
 * The same wait for the initial stock an import took out and cannot put back
 * yet (its period is closed, it is in a reconciliation): only a person
 * changes that, and asking every minute takes the time of the other stores.
 */
export const IMPORT_RECONCILER_SETTLE_BACKOFF_SECONDS = 15 * 60;
const settleGuardKey = (publicId: string): string => `import:settle:${publicId}`;

/**
 * A historical archive that failed (S3 down, a secret missing) or whose worker
 * died is tried again at once, then after 2, 6, 18… minutes, up to every 6
 * hours: it never stops.
 */
const ARCHIVE_BACKOFF_SECONDS = 2 * 60;
const ARCHIVE_BACKOFF_MAX_SECONDS = 6 * 60 * 60;
const ARCHIVE_TRIES_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Seconds until the attempt after number `tries` (0 = the first one again). */
export const importArchiveBackoffSeconds = (tries: number): number =>
  Math.min(ARCHIVE_BACKOFF_SECONDS * 3 ** Math.min(tries, 10), ARCHIVE_BACKOFF_MAX_SECONDS);

/** How often the requests a load left open are tried again, and for how long after the import last moved. */
export const IMPORT_RECONCILER_WITHDRAW_BACKOFF_SECONDS = 5 * 60;
const WITHDRAW_LOOKBACK_MS = 24 * HOUR_MS;
const withdrawGuardKey = (publicId: string): string => `import:withdraw:${publicId}`;

/** Statuses whose `emit_pending` effects belong to a job still at work. */
const EMIT_OWNED_STATUSES: readonly ImportRunStatus[] = ['queued', 'applying', 'reverting'];

/** State of a load job in BullMQ; `null` when the job no longer exists. */
export abstract class ImportApplyJobProbe {
  abstract state(jobId: string): Promise<string | null>;

  /** `deadline_at` (epoch ms) in the job data; `null` when absent or the job is gone. */
  async deadlineAt(_jobId: string): Promise<number | null> {
    return null;
  }
}

interface ApprovalAnswers {
  pending: number;
  last: number;
}

/** Whether an import that waits asks again now for every approval. */
function approvalsDue(approval: Record<string, unknown>, now: ApprovalAnswers, at: Date): boolean {
  const asked = record(approval.asked);
  if (typeof asked?.at !== 'number') return true;
  const since = at.getTime() - asked.at;
  if (since >= IMPORT_APPROVAL_IDLE_MS) return true;
  if (asked.pending === now.pending && asked.last === now.last) return false;
  return now.pending === 0 || Number(approval.required) <= IMPORT_LIMITS.validatePageSize || since >= IMPORT_APPROVAL_BUSY_MS;
}

@Injectable()
export class BullImportApplyJobProbe extends ImportApplyJobProbe {
  constructor(@InjectQueue(IMPORT_APPLY_QUEUE) private readonly queue: Queue) {
    super();
  }

  async state(jobId: string): Promise<string | null> {
    const job = await this.queue.getJob(jobId);
    if (!job) return null;
    return job.getState();
  }

  override async deadlineAt(jobId: string): Promise<number | null> {
    const job = await this.queue.getJob(jobId);
    const raw = (job?.data as { deadline_at?: unknown } | undefined)?.deadline_at;
    const at = typeof raw === 'string' ? Date.parse(raw) : NaN;
    return Number.isFinite(at) ? at : null;
  }
}

export interface ImportReconcileSummary {
  interrupted: number;
  back_to_ready: number;
  /** Dead before its first page after the person asked to discard it. */
  cancelled: number;
  /** `queued` runs whose job is gone, back to where they came from. */
  queue_recovered: number;
  approval_closed: number;
  /** `needs_input(approval)` with nothing pending any more → `queued`. */
  approval_resumed: number;
  expired: number;
  /** Runs whose `emit_pending` accounting events were emitted again. */
  reemitted: number;
  /** Ended runs whose `import.run.finished` (Vex reservation) was emitted late. */
  finished_reclaimed: number;
  /** Runs whose initial stock counts again after a cut (§6.5.1). */
  settled: number;
  /** Runs whose left-out adjustments had a request still open, closed now. */
  withdrawn: number;
  /** Historical archives queued again (§18.2, u6-02). */
  archives: number;
}

/** A run that waits for approvals, as «Revisar aprobaciones» needs it. */
export interface ImportApprovalRun {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  confirmed_revision: number | null;
  completed_at: Date | null;
  error_detail: Record<string, unknown> | null;
}

interface CandidateRun extends ImportApprovalRun {
  status: string;
  needs_input_reason: string | null;
  apply_job_id: string | null;
  heartbeat_at: Date | null;
  undo_until: Date | null;
  expires_at: Date | null;
  created_at: Date;
  context: unknown;
  archive_status: string | null;
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

/**
 * Reconciler of the load (u2-07, §13.4), every minute in the worker (the
 * API unmounts crons, `main.ts`). Each run is handled inside `runIsolated`
 * with ITS tenant; every move is a compare-and-set through
 * `ImportApplyRepository.moveRun` (guard of u0-03, owner job, post-move
 * hooks: bell and `import.run.finished`).
 *
 * 1. **Dead load.** A run in `applying` whose `apply_job_id` is not alive in
 *    BullMQ, or whose heartbeat (`heartbeat_at`, 30 s) is older than 2 min
 *    while the job is active, is dead. A job that waits in the queue (a
 *    chain after SIGTERM, a deploy, a busy queue) is alive until its own
 *    `deadline_at`; past it a delivery writes nothing, so it (a worker killed without warning: `maxStalledCount: 0` never
 *    redelivers it). In the same pass: `partial` (`interrupted`) when some
 *    table has `pages_done > 0` or a page its writer started and never
 *    committed (`page_mark`, u6-26), or the run is a continuation
 *    (`completed_at IS NOT NULL`); otherwise `ready` without `completed_at`
 *    nor `undo_until` (the frozen revision and the original stay; loading
 *    again charges nothing), or `cancelled` when nothing was applied and the
 *    person had asked to discard it (`import:cancel:{public_id}`). Either
 *    way every lock of the run is released (`releaseAllForRun`), so the
 *    legacy upload modal stops answering 409.
 *    The decision and the move run while the pass holds the run row
 *    (`FOR UPDATE SKIP LOCKED`): a page in flight keeps the row under its
 *    owner barrier, so the run is skipped and `pages_done` cannot change
 *    between the count and the compare-and-set.
 *    The dead job, if it ever wakes, fails its entrance barrier.
 *    A run sent back to `ready` gets a fresh draft life (`expires_at`), so
 *    the same or the next pass never expires what can be loaded again.
 * 2. **Lost queue job.** A `queued` run untouched for
 *    `IMPORT_RECONCILER_QUEUED_GRACE_MS` whose job is not alive in BullMQ
 *    (Redis flushed, job failed) goes back to `ready` (or `partial` for a
 *    continuation): it never stays «En cola» forever.
 * 3. **Approval.** `needs_input(approval)` past its life (`expires_at`, or
 *    `undo_until` for a continuation) → `partial` when something was
 *    applied, otherwise `expired`. Before that, every pass asks the handler
 *    again (`requestApprovals`, idempotent, §5.3.2): with nothing pending the
 *    run goes to `queued` and the load continues from `apply_cursor`.
 * 4. **Expired drafts.** `uploaded`, `ready` and `needs_input` (not
 *    `approval`) past `expires_at` (or 24 h from creation without it) →
 *    `expired` (compare-and-set; the staging
 *    is purged by the retention sweep, u2-11; the original by u2-06).
 *
 * 5. **Accounting events left `emit_pending`** (§4.2 rule 5, §13.4): every
 *    run not owned by a job (`queued`, `applying`, `reverting`) with such
 *    effects gets its handlers' `afterCommit` again (idempotent by the
 *    auto-entry `source_type` + `source_id`), in the same pass that moved a
 *    dead load, and also for a `partial` that is later closed. At most once
 *    per run every `IMPORT_RECONCILER_REEMIT_BACKOFF_SECONDS`.
 *
 * 6. **Initial stock taken out** by a load that never published its entries,
 *    or by one already undone (§6.5.1, u3-11): its target makes it count again.
 *
 * 7. **Requests left open** by adjustments the person excluded (u5-36): closed
 *    again, a bounded number of times per request.
 * 8. **Historical archive** (§18.2, u6-02): `archive_status` `pending`,
 *    `writing` or `failed` without a live job gets its job again.
 *
 * `reverting` runs belong to the undo engine (u3-13).
 */
@Injectable()
export class ImportApplyReconciler {
  private readonly logger = new Logger(ImportApplyReconciler.name);
  private running = false;

  constructor(
    private readonly tx: ImportApplyTransactions,
    private readonly repo: ImportApplyRepository,
    private readonly locks: ImportApplyLockService,
    private readonly jobs: ImportApplyJobProbe,
    @Inject(REDIS_CLIENT) private readonly redis: Pick<Redis, 'exists' | 'get' | 'set' | 'del'>,
    private readonly registry: ImportTargetRegistry,
    private readonly launcher: ImportApplyLauncher,
    @Optional() private readonly archives?: ImportArchiveQueue,
  ) {}

  @Cron(CronExpression.EVERY_MINUTE, { name: 'import-apply-reconciler' })
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.reconcile(new Date());
    } catch (error) {
      this.logger.error(`[ImportReconciler] pass failed: ${(error as Error)?.message ?? error}`);
    } finally {
      this.running = false;
    }
  }

  async reconcile(now: Date): Promise<ImportReconcileSummary> {
    const summary: ImportReconcileSummary = {
      interrupted: 0,
      back_to_ready: 0,
      cancelled: 0,
      queue_recovered: 0,
      approval_closed: 0,
      approval_resumed: 0,
      expired: 0,
      reemitted: 0,
      finished_reclaimed: 0,
      settled: 0,
      withdrawn: 0,
      archives: 0,
    };
    for await (const run of this.candidates({ status: 'applying' })) {
      await this.isolated(run, async () => {
        const outcome = await this.reconcileLoad(run, now);
        if (outcome === 'partial') summary.interrupted += 1;
        if (outcome === 'ready') summary.back_to_ready += 1;
        if (outcome === 'cancelled') summary.cancelled += 1;
      });
    }
    const queuedStale = {
      status: 'queued',
      updated_at: { lte: new Date(now.getTime() - IMPORT_RECONCILER_QUEUED_GRACE_MS) },
    };
    for await (const run of this.candidates(queuedStale)) {
      await this.isolated(run, async () => {
        if (await this.recoverQueued(run, now)) summary.queue_recovered += 1;
      });
    }
    for await (const run of this.candidates({ status: 'needs_input', needs_input_reason: 'approval' })) {
      await this.isolated(run, async () => {
        if (await this.closeApproval(run, now)) summary.approval_closed += 1;
        else if (await this.resumeApproval(run, now)) summary.approval_resumed += 1;
      });
    }
    // Same life as the retention sweep (u2-11): an explicit `expires_at`, or
    // 24 h from creation when it has none. The reconciler (every minute)
    // gets there before the hourly sweep, so the move goes through the guard
    // and its hooks (`import.run.finished` frees the Vex reservation).
    const draftLifeCutoff = new Date(now.getTime() - IMPORT_LIMITS.unconfirmedStagingTtlHours * HOUR_MS);
    const draftsDue = {
      AND: [
        {
          OR: [
            { status: { in: ['uploaded', 'ready'] } },
            { status: 'needs_input', needs_input_reason: { not: 'approval' } },
          ],
        },
        {
          OR: [
            { expires_at: { lte: now } },
            { expires_at: null, created_at: { lte: draftLifeCutoff } },
          ],
        },
      ],
    };
    for await (const run of this.candidates(draftsDue)) {
      await this.isolated(run, async () => {
        if (await this.expireDraft(run, now)) summary.expired += 1;
      });
    }
    const emitDue = {
      status: { notIn: [...EMIT_OWNED_STATUSES] },
      effects: { some: { kind: 'accounting_entry', ref_status: 'emit_pending' } },
    };
    for await (const run of this.candidates(emitDue)) {
      await this.isolated(run, async () => {
        if (await this.reemitPending(run)) summary.reemitted += 1;
      });
    }
    // An ended run that still holds its Vex reservation lost its
    // `import.run.finished` (the mover's hook failed or the process died
    // after the move): emitted again here. The age keeps clear of a mover
    // whose hook is still running; the reservation is taken atomically, so
    // the counter is adjusted once whoever gets there.
    const finishedDue = {
      vex_row_reservation: { not: Prisma.DbNull },
      updated_at: { lte: new Date(now.getTime() - IMPORT_LIMITS.heartbeatStaleMs) },
      OR: [{ completed_at: { not: null } }, { status: { in: ['failed', 'cancelled', 'expired'] } }],
    };
    for await (const run of this.candidates(finishedDue)) {
      await this.isolated(run, async () => {
        if (await this.repo.reclaimFinished(run)) summary.finished_reclaimed += 1;
      });
    }
    // A load that took out the initial stock and never published its entries,
    // or an undo that took them all back, cut before its last step (u3-11).
    const settleDue = {
      status: { notIn: ['queued', 'applying', 'reverting'] },
      items: {
        some: {
          entity: INITIAL_STOCK_REGISTER,
          effects: { some: { kind: INITIAL_STOCK_REGISTER_EFFECT, compensated_by_ref_id: null, ref_status: 'posted' } },
        },
      },
      // Not every run that keeps its entries: with one undone, or a sheet that
      // did not load, only the target knows whether something has to come back.
      OR: [
        { items: { none: { entity: 'journal_entries', action: 'posted', revert_status: { not: 'reverted' } } } },
        { items: { some: { entity: 'journal_entries', action: 'posted', revert_status: 'reverted' } } },
        { tables: { some: { target_key: 'journal_entries', status: { not: 'applied' } } } },
      ],
    };
    for await (const run of this.candidates(settleDue)) {
      await this.isolated(run, async () => {
        if (await this.settle(run)) summary.settled += 1;
      });
    }
    const withdrawDue = {
      status: { notIn: [...EMIT_OWNED_STATUSES] },
      updated_at: { gte: new Date(now.getTime() - WITHDRAW_LOOKBACK_MS) },
      decisions: { some: { kind: 'approval', status: 'resolved', chosen: { path: ['value'], equals: 'exclude' } } },
    };
    for await (const run of this.candidates(withdrawDue)) {
      await this.isolated(run, async () => {
        if (await this.withdrawLeftOpen(run)) summary.withdrawn += 1;
      });
    }
    if (this.archives) {
      for await (const run of this.candidates({ archive_status: { in: ['pending', 'writing', 'failed'] } })) {
        await this.isolated(run, async () => {
          if (await this.requeueArchive(run)) summary.archives += 1;
        });
      }
    }
    if (Object.values(summary).some((n) => n > 0)) {
      this.logger.log(
        `[ImportReconciler] interrupted=${summary.interrupted} ready=${summary.back_to_ready} ` +
          `cancelled=${summary.cancelled} queue_recovered=${summary.queue_recovered} ` +
          `approval_closed=${summary.approval_closed} approval_resumed=${summary.approval_resumed} ` +
          `expired=${summary.expired} reemitted=${summary.reemitted} finished_reclaimed=${summary.finished_reclaimed} settled=${summary.settled} withdrawn=${summary.withdrawn} archives=${summary.archives}`,
      );
    }
    return summary;
  }

  /** `alive` | the status the dead run was left in | `null` (another actor won). */
  async reconcileLoad(
    run: CandidateRun,
    now: Date,
  ): Promise<'alive' | 'partial' | 'ready' | 'cancelled' | null> {
    if (await this.alive(run, now)) return 'alive';
    const cancelAsked = await this.cancelRequested(run);
    // Before holding the run row: a long hidden sheet takes its time (u6-17).
    // If the run goes back to `ready` or is cancelled, the move deletes them.
    await this.repo.prepareLoadEnd(this.tx.base(), run);
    // The decision `ready` vs `partial` and the move happen while THIS pass
    // holds the run row (`FOR UPDATE`, which conflicts with the `FOR KEY
    // SHARE` owner barrier every page transaction takes first). A page in
    // flight of a job only late on its heartbeat keeps the row locked: the
    // run is skipped (`SKIP LOCKED`, alive). A page that starts after the
    // lock waits for it and then fails its barrier. So `pages_done` cannot
    // change between the count and the compare-and-set.
    const decided = await this.tx.run(async (db) => {
      const held = await importScopedQueryRaw<{ id: number }[]>(
        db,
        importScopedSql`SELECT "id" FROM "import_runs"
          WHERE "id" = ${run.id} AND ${tenantSql({ store_id: run.store_id })} AND "status" = 'applying'
          FOR UPDATE SKIP LOCKED`,
      );
      if (held.length === 0) return { outcome: 'busy' as const };
      const from = { status: 'applying' as const, job_id: run.apply_job_id };
      const detail = { ...(record(run.error_detail) ?? {}), code: IMPORT_RUN_INTERRUPTED };
      const applied =
        run.completed_at !== null || (await this.repo.pagesDone(db, run.store_id, run.id)) > 0;
      // The person asked to discard it before the worker died: nothing was
      // applied, so it ends `cancelled` (not back to «Listo para cargar»).
      if (!applied && cancelAsked) {
        const move = await this.repo.casMove(db, run, from, { status: 'cancelled' }, now);
        if (move) return { outcome: 'cancelled' as const, move };
      }
      const to = applied ? ('partial' as const) : ('ready' as const);
      const move = await this.repo.casMove(db, run, from, { status: to, error_detail: detail }, now);
      if (!move) return { outcome: null };
      if (to === 'ready') await renewImportDraftLife(db, run, now);
      return { outcome: to, move };
    }, LOAD_END_TX);
    if (decided.outcome === 'busy') return 'alive';
    if (!decided.outcome || !decided.move) return null;
    // Committed: hooks (bell, `import.run.finished`, cancel key) and, in the
    // same pass, every key of the dead run. Only the mover releases — another
    // actor that moved it first released its own, and a «Continuar» after
    // that holds keys with the same value that must survive.
    await this.repo.afterMove(decided.move);
    await this.releaseLocks(run);
    return decided.outcome;
  }

  /**
   * Dead when the job is gone from BullMQ, or when its heartbeat is older
   * than 2 min while the job is `active` (a killed worker leaves it active).
   * A job still waiting in the queue beats only once a worker takes it: it
   * is alive until its own `deadline_at` (a busy queue or a long deploy is
   * not a death), or `IMPORT_RECONCILER_QUEUED_GRACE_MS` since its last beat
   * when the job carries no deadline.
   */
  private async alive(run: CandidateRun, now: Date): Promise<boolean> {
    if (!run.apply_job_id) return false;
    const silence = now.getTime() - (run.heartbeat_at?.getTime() ?? 0);
    let state: string | null;
    try {
      state = await this.jobs.state(run.apply_job_id);
    } catch (error) {
      // BullMQ unreachable: the heartbeat alone decides.
      this.logger.warn(`[ImportReconciler] job ${run.apply_job_id}: ${(error as Error)?.message ?? error}`);
      return silence <= IMPORT_LIMITS.heartbeatStaleMs;
    }
    if (state === null || !LIVE_JOB_STATES.has(state)) return false;
    if (state === 'active') return silence <= IMPORT_LIMITS.heartbeatStaleMs;
    let deadline: number | null = null;
    try {
      deadline = await this.jobs.deadlineAt(run.apply_job_id);
    } catch {
      deadline = null;
    }
    if (deadline !== null) return now.getTime() <= deadline;
    return silence <= IMPORT_RECONCILER_QUEUED_GRACE_MS;
  }

  private async cancelRequested(run: CandidateRun): Promise<boolean> {
    try {
      return await importCancelAsked(this.redis, run.public_id, run.apply_job_id);
    } catch {
      return false;
    }
  }

  /** `queued` with its job gone from BullMQ → back to `ready` (or `partial`). */
  private async recoverQueued(run: CandidateRun, now: Date): Promise<boolean> {
    if (run.apply_job_id) {
      let state: string | null;
      try {
        state = await this.jobs.state(run.apply_job_id);
      } catch {
        return false; // BullMQ unreachable: never guess on a queued run.
      }
      if (state !== null && LIVE_JOB_STATES.has(state)) return false;
    }
    const db = this.tx.base();
    const from = { status: 'queued' as const, job_id: run.apply_job_id };
    const detail = { ...(record(run.error_detail) ?? {}), code: IMPORT_RUN_JOB_LOST };
    if (await this.repo.moveRun(db, run, from, { status: 'ready', error_detail: detail }, now)) {
      await renewImportDraftLife(this.tx.base(), run, now);
      return true;
    }
    // A continuation never goes back to ready (§13.2).
    return this.repo.moveRun(db, run, from, { status: 'partial', error_detail: detail }, now);
  }

  /**
   * «Revisar aprobaciones» pressed by the person (§14.4): what the pass does,
   * now. Run it in the context of who loads: the requests are theirs. It and
   * the pass move the run by compare-and-set, so the load starts once.
   */
  reviewApprovals(run: ImportApprovalRun): Promise<boolean> {
    return this.resumeApproval(run, new Date(), true);
  }

  /**
   * «Revisar aprobaciones» done by the reconciler (§5.3.2, §13.2): asks again
   * for the rows still ahead of the table that waited, with what the job asked
   * for (same input, so no request is duplicated). Nothing pending → `queued`
   * and the load continues from `apply_cursor`.
   */
  private async resumeApproval(run: ImportApprovalRun, now: Date, asked = false): Promise<boolean> {
    const approval = record(record(run.error_detail)?.approval);
    const tableId = importWaitingTable(run.error_detail);
    if (!approval || !tableId) return false;
    const db = this.tx.base();
    const answers = await this.approvalAnswers(db, run);
    if (!asked && !approvalsDue(approval, answers, now)) return false;
    const table = (await this.repo.loadTables(db, run.store_id, run.id)).find((t) => String(t.id) === tableId);
    if (!table?.target_key) return false;
    const handler = this.registry.get(table.target_key) as unknown as ImportApplyHandler | undefined;
    const decisions = await this.repo.tableDecisions(db, run.store_id, run.id, table.id);
    const request = importApprovalRequest(this.registry, handler, table, decisions);
    if (!request) return false;
    const { waiting, required, approved, pending } = await askImportApprovals(this.repo, db, run, table, request);
    // Asking may take a while: the person may have left the adjustments out, or
    // whoever relaunched it may have left it waiting for another table.
    if (!(await this.stillWaits(db, run, tableId))) {
      await this.closeLateRequests(db, run, table, handler);
      return false;
    }
    if (waiting) {
      // «Aprobadas n de m» (§14.4) says how it is now, not how it was when the load stopped.
      // Only its own key: what anybody else wrote in the detail while it asked stays.
      const figures = { required, approved, pending, asked: { at: now.getTime(), pending: answers.pending, last: answers.last } };
      await importScopedExecuteRaw(
        db,
        importScopedSql`UPDATE "import_runs" AS r
          SET "error_detail" = jsonb_set(r."error_detail", '{approval}', (r."error_detail" -> 'approval') || ${JSON.stringify(figures)}::jsonb),
            "updated_at" = now()
          WHERE r."id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'r')} AND r."status" = 'needs_input'
            AND r."needs_input_reason" = 'approval' AND r."error_detail" #>> '{approval,table_id}' = ${tableId}`,
      );
      return false;
    }
    const from = { status: 'needs_input' as const, needs_input_reason: 'approval' as NeedsInputReason, job_id: null };
    if (!(await this.repo.moveRun(db, run, from, { status: 'queued' }, new Date()))) return false;
    await this.launcher.launch(
      { id: run.id, public_id: run.public_id, confirmed_revision: run.confirmed_revision },
      'continue',
    );
    return true;
  }

  /** «Excluir ajustes y seguir» while it asked: a request opened after the load closed them would wait for nobody. */
  private async closeLateRequests(
    db: ReturnType<ImportApplyTransactions['base']>,
    run: ImportApprovalRun,
    table: ImportApplyTableRow,
    handler: ImportApplyHandler | undefined,
  ): Promise<void> {
    // The import already moved: whoever asked is told that, not this failure.
    // What stays open is closed by `withdrawLeftOpen`.
    try {
      await this.withdraw(db, run, table, handler);
    } catch (error) {
      this.logger.warn(`[ImportReconciler] run=${run.public_id} table=${table.id} approval requests not closed: ${(error as Error)?.message ?? error}`);
    }
  }

  private async withdraw(
    db: ReturnType<ImportApplyTransactions['base']>,
    run: Pick<ImportApprovalRun, 'id' | 'store_id'>,
    table: ImportApplyTableRow,
    handler: ImportApplyHandler | undefined,
    options: { limited?: boolean } = {},
  ): Promise<{ closed: number; failed: number }> {
    const out = { closed: 0, failed: 0 };
    const decisions = await this.repo.tableDecisions(db, run.store_id, run.id, table.id);
    const withdraw = importApprovalWithdrawal(this.registry, handler, table, decisions, options);
    for (let after: number | null = 0; withdraw && after !== null; ) {
      const part = await withdraw(after);
      out.closed += part.closed;
      out.failed += part.failed;
      after = part.next;
    }
    return out;
  }

  /**
   * Requests of adjustments the person left out that nobody closed: the load
   * could not, or the import was cancelled before its job. Only the ones this
   * import marked and no other one may use, `IMPORT_WITHDRAW_RETRIES` times.
   */
  private async withdrawLeftOpen(run: CandidateRun): Promise<boolean> {
    if (!(await this.firstIn(withdrawGuardKey(run.public_id), IMPORT_RECONCILER_WITHDRAW_BACKOFF_SECONDS))) return false;
    const db = this.tx.base();
    const open = new Set(await importTablesToWithdraw(db, run));
    if (open.size === 0) return false;
    let closed = 0;
    let failed = 0;
    for (const table of await this.repo.loadTables(db, run.store_id, run.id)) {
      if (!table.target_key || !open.has(String(table.id))) continue;
      const handler = this.registry.get(table.target_key) as unknown as ImportApplyHandler | undefined;
      const done = await this.withdraw(db, run, table, handler, { limited: true });
      closed += done.closed;
      failed += done.failed;
    }
    if (failed > 0) this.logger.warn(`[ImportReconciler] run=${run.public_id}: ${failed} approval request(s) stay open`);
    return closed > 0;
  }

  private async stillWaits(db: ReturnType<ImportApplyTransactions['base']>, run: ImportApprovalRun, tableId: string): Promise<boolean> {
    const [found] = await importScopedQueryRaw<{ id: number }[]>(
      db,
      importScopedSql`SELECT r."id" FROM "import_runs" r
        WHERE r."id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'r')} AND r."status" = 'needs_input'
          AND r."needs_input_reason" = 'approval' AND r."error_detail" #>> '{approval,table_id}' = ${tableId}`,
    );
    return !!found;
  }

  /** The adjustment requests of the person who loads, in one read: it changes when one is answered or opened. */
  private async approvalAnswers(db: ReturnType<ImportApplyTransactions['base']>, run: ImportApprovalRun): Promise<ApprovalAnswers> {
    const organization = { organization_id: run.organization_id };
    const [found] = await importScopedQueryRaw<ApprovalAnswers[]>(
      db,
      importScopedSql`
        SELECT (count(*) FILTER (WHERE g."status" = 'pending'))::int AS pending, COALESCE(max(g."id"), 0)::int AS last
        FROM "workflow_approval_gates" g
        WHERE ${tenantSql(organization, 'g')}
          AND g."store_id" IN (SELECT s."id" FROM "stores" s WHERE ${tenantSql(organization, 's')})
          AND g."operation" = ${APPROVAL_OPERATION} AND g."requested_by_user_id" = ${run.user_id}`,
    );
    return { pending: Number(found?.pending ?? 0), last: Number(found?.last ?? 0) };
  }

  /** Emits again the `emit_pending` accounting events of a run no job owns. */
  private async reemitPending(run: CandidateRun): Promise<boolean> {
    if (!(await this.firstIn(reemitGuardKey(run.public_id), IMPORT_RECONCILER_REEMIT_BACKOFF_SECONDS))) return false;
    const snapshot = { store_id: run.store_id, organization_id: run.organization_id, user_id: run.user_id };
    let any = false;
    for (const handler of this.registry.list() as unknown as ImportApplyHandler[]) {
      if (!handler.afterCommit) continue;
      try {
        await handler.afterCommit(run.public_id, snapshot);
        any = true;
      } catch (error) {
        this.logger.warn(
          `[ImportReconciler] afterCommit ${handler.key} run=${run.public_id}: ${(error as Error)?.message ?? error}`,
        );
      }
    }
    return any;
  }

  /**
   * Bounded cost: one attempt per run every `seconds`, the first one at once.
   * An unreachable Redis does not stop it (what follows is idempotent).
   */
  private async firstIn(key: string, seconds: number): Promise<boolean> {
    return (await this.redis.set(key, '1', 'EX', seconds, 'NX').catch(() => 'OK')) === 'OK';
  }

  private async requeueArchive(run: CandidateRun): Promise<boolean> {
    if (run.archive_status === 'pending') return this.archives!.enqueue(run);
    const wait = importArchiveGuardKey(run.public_id);
    if (await this.redis.get(wait).catch(() => null)) return false;
    if (run.archive_status === 'failed') {
      // Nobody can read its original: it waits, however long, until the import changes (`pending`).
      const unreadable = await this.tx.base().import_archives.findMany({
        where: tenantWhere(
          { store_id: run.store_id },
          { run_id: run.id, table_key: IMPORT_ARCHIVE_ORIGINAL_KEY, status: 'failed', row_count: { gt: 0 } },
        ),
        select: { row_count: true, source: { select: { archive_deleted_at: true } } },
      });
      // Once its owner deletes it there is nothing left to read, and the next attempt closes the archive.
      const stopped = unreadable.every((a) => a.row_count >= IMPORT_ARCHIVE_MAX_UNREADABLE && a.source.archive_deleted_at === null);
      if (unreadable.length > 0 && stopped) {
        await this.redis.set(wait, '1', 'EX', ARCHIVE_BACKOFF_MAX_SECONDS).catch(() => null);
        return false;
      }
    }
    const before = readArchiveTries(await this.redis.get(importArchiveTriesKey(run.public_id)).catch(() => null));
    // `writing` without a job: its worker died. `failed` ended with its word, so the cuts in a row start again.
    const after = { tries: before.tries + 1, cuts: run.archive_status === 'writing' ? before.cuts + 1 : 0 };
    // With a job alive, nothing is asked nor counted.
    if (!(await this.archives!.enqueue(run, after.cuts))) return false;
    await this.redis.set(wait, '1', 'EX', importArchiveBackoffSeconds(before.tries)).catch(() => null);
    await this.redis.set(importArchiveTriesKey(run.public_id), writeArchiveTries(after), 'EX', ARCHIVE_TRIES_TTL_SECONDS).catch(() => null);
    return true;
  }

  private async settle(run: CandidateRun): Promise<boolean> {
    if (!(await this.firstIn(settleGuardKey(run.public_id), IMPORT_RECONCILER_SETTLE_BACKOFF_SECONDS))) return false;
    let restored = 0;
    try {
      for (const handler of this.registry.list() as unknown as ImportApplyHandler[]) {
        if (!handler.settle) continue;
        restored += (await handler.settle({ id: run.id, store_id: run.store_id })).restored;
      }
    } catch (error) {
      // It did not finish (a conflict, a cut connection): nobody has to do
      // anything, so the next pass tries again instead of waiting.
      await this.redis.del(settleGuardKey(run.public_id)).catch(() => 0);
      throw error;
    }
    return restored > 0;
  }

  private async closeApproval(run: CandidateRun, now: Date): Promise<boolean> {
    const continuation = run.completed_at !== null;
    // A first load gets a fresh `expires_at` when it enters approval
    // (`casMove`); without one, the same 24 h from creation as any draft.
    const deadline = continuation ? run.undo_until : (run.expires_at ?? importDraftExpiry(run.created_at));
    if (!deadline || deadline.getTime() > now.getTime()) return false;
    const db = this.tx.base();
    const from = { status: 'needs_input' as const, needs_input_reason: 'approval' as NeedsInputReason, job_id: null };
    const moved =
      (await this.repo.moveRun(db, run, from, { status: 'expired' }, now)) ||
      (await this.repo.moveRun(db, run, from, { status: 'partial' }, now));
    if (moved) await this.releaseLocks(run);
    return moved;
  }

  private async expireDraft(run: CandidateRun, now: Date): Promise<boolean> {
    const reason = isNeedsInputReason(run.needs_input_reason) ? run.needs_input_reason : null;
    if (run.status === 'needs_input' && !reason) return false;
    return this.repo.moveRun(
      this.tx.base(),
      run,
      { status: run.status as ImportRunStatus, needs_input_reason: reason, job_id: null },
      { status: 'expired' },
      now,
    );
  }

  private async releaseLocks(run: CandidateRun): Promise<void> {
    const scope = record(run.context)?.scope;
    try {
      await this.locks.releaseAllForRun(run.public_id, {
        store_ids: [run.store_id],
        ...(scope === 'organization' ? { organization_id: run.organization_id } : {}),
      });
    } catch (error) {
      this.logger.warn(`[ImportReconciler] locks of ${run.public_id}: ${(error as Error)?.message ?? error}`);
    }
  }

  /**
   * Cross-store scan of a system job (no tenant to scope by): only ids and
   * flags are read here; every move pins the run's store.
   */
  private async *candidates(where: Record<string, unknown>): AsyncGenerator<CandidateRun> {
    // Id cursor: live runs that stay in the filter never starve the ones
    // after them (a pass walks every page, bounded by MAX_PAGES).
    let cursor = 0;
    for (let page = 0; page < IMPORT_RECONCILER_MAX_PAGES; page++) {
      const rows = await this.page(where, cursor);
      for (const row of rows) yield row;
      if (rows.length < IMPORT_RECONCILER_BATCH) return;
      cursor = rows[rows.length - 1].id;
    }
  }

  private async page(where: Record<string, unknown>, cursor: number): Promise<CandidateRun[]> {
    const rows = await this.tx.base().import_runs.findMany({
      where: { AND: [where, { id: { gt: cursor } }] },
      select: {
        id: true,
        public_id: true,
        store_id: true,
        organization_id: true,
        user_id: true,
        status: true,
        needs_input_reason: true,
        confirmed_revision: true,
        apply_job_id: true,
        heartbeat_at: true,
        completed_at: true,
        undo_until: true,
        expires_at: true,
        created_at: true,
        error_detail: true,
        context: true,
        archive_status: true,
      },
      orderBy: { id: 'asc' },
      take: IMPORT_RECONCILER_BATCH,
    });
    return rows as CandidateRun[];
  }

  /** §4.5: every executor outside a request works per run inside `runIsolated`. */
  private async isolated(run: CandidateRun, fn: () => Promise<void>): Promise<void> {
    try {
      await RequestContextService.runIsolated(
        {
          is_super_admin: false,
          is_owner: false,
          store_id: run.store_id,
          organization_id: run.organization_id,
          user_id: run.user_id,
          roles: [],
          permissions: [],
          request_id: `import-reconciler-${run.public_id}`,
        },
        fn,
      );
    } catch (error) {
      this.logger.warn(`[ImportReconciler] run=${run.public_id}: ${(error as Error)?.message ?? error}`);
    }
  }
}
