import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import type { Queue } from 'bullmq';
import type Redis from 'ioredis';
import { RequestContextService } from '@common/context/request-context.service';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import {
  IMPORT_APPLY_QUEUE,
  importCancelKey,
  isNeedsInputReason,
  type ImportRunStatus,
  type NeedsInputReason,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { ImportApplyLockService } from './import-apply-lock.service';
import { ImportApplyTransactions } from './import-apply.ports';
import { ImportApplyRepository } from './import-apply.repository';

/** BullMQ states in which a load job still owns its run (it runs or will). */
const LIVE_JOB_STATES = new Set(['active', 'waiting', 'delayed', 'prioritized', 'waiting-children']);

/**
 * A load job that waits in the queue (a chained page after SIGTERM, a deploy,
 * a busy queue) beats no heartbeat until a worker takes it: it gets this much
 * since its last beat before it counts as dead. Still well under the 8 min of
 * the acceptance (§13.4: locks free before minute 8 after a crash).
 */
export const IMPORT_RECONCILER_QUEUED_GRACE_MS = 5 * 60_000;

/** Runs read per page; a pass walks every page by id cursor. */
export const IMPORT_RECONCILER_BATCH = 100;
/** Pages per kind and pass (bounds one pass; the next pass continues). */
const IMPORT_RECONCILER_MAX_PAGES = 50;

/** `error_detail.code` of a load the reconciler found dead (§13.4). */
export const IMPORT_RUN_INTERRUPTED = 'interrupted';

/** State of a load job in BullMQ; `null` when the job no longer exists. */
export abstract class ImportApplyJobProbe {
  abstract state(jobId: string): Promise<string | null>;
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
}

export interface ImportReconcileSummary {
  interrupted: number;
  back_to_ready: number;
  /** Dead before its first page after the person asked to discard it. */
  cancelled: number;
  approval_closed: number;
  expired: number;
}

interface CandidateRun {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  status: string;
  needs_input_reason: string | null;
  apply_job_id: string | null;
  heartbeat_at: Date | null;
  completed_at: Date | null;
  undo_until: Date | null;
  expires_at: Date | null;
  error_detail: unknown;
  context: unknown;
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
 *    while the job is active (5 min while it still waits in the queue),
 *    is dead (a worker killed without warning: `maxStalledCount: 0` never
 *    redelivers it). In the same pass: `partial` (`interrupted`) when some
 *    table has `pages_done > 0` or the run is a continuation
 *    (`completed_at IS NOT NULL`); otherwise `ready` without `completed_at`
 *    nor `undo_until` (the frozen revision and the original stay; loading
 *    again charges nothing), or `cancelled` when nothing was applied and the
 *    person had asked to discard it (`import:cancel:{public_id}`). Either
 *    way every lock of the run is released (`releaseAllForRun`), so the
 *    legacy upload modal stops answering 409.
 *    The dead job, if it ever wakes, fails its entrance barrier.
 * 2. **Approval that never came.** `needs_input(approval)` past its life
 *    (`expires_at`, or `undo_until` for a continuation) → `partial` when
 *    something was applied, otherwise `expired`.
 * 3. **Expired drafts.** `uploaded`, `ready` and `needs_input` (not
 *    `approval`) past `expires_at` → `expired` (compare-and-set; the staging
 *    is purged by the retention sweep, u2-11; the original by u2-06).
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
    @Inject(REDIS_CLIENT) private readonly redis: Pick<Redis, 'exists'>,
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
      approval_closed: 0,
      expired: 0,
    };
    for await (const run of this.candidates({ status: 'applying' })) {
      await this.isolated(run, async () => {
        const outcome = await this.reconcileLoad(run, now);
        if (outcome === 'partial') summary.interrupted += 1;
        if (outcome === 'ready') summary.back_to_ready += 1;
        if (outcome === 'cancelled') summary.cancelled += 1;
      });
    }
    const approvalDue = {
      status: 'needs_input',
      needs_input_reason: 'approval',
      OR: [
        { completed_at: null, expires_at: { lte: now } },
        { completed_at: { not: null }, undo_until: { lte: now } },
      ],
    };
    for await (const run of this.candidates(approvalDue)) {
      await this.isolated(run, async () => {
        if (await this.closeApproval(run, now)) summary.approval_closed += 1;
      });
    }
    const draftsDue = {
      expires_at: { lte: now },
      OR: [
        { status: { in: ['uploaded', 'ready'] } },
        { status: 'needs_input', needs_input_reason: { not: 'approval' } },
      ],
    };
    for await (const run of this.candidates(draftsDue)) {
      await this.isolated(run, async () => {
        if (await this.expireDraft(run, now)) summary.expired += 1;
      });
    }
    if (Object.values(summary).some((n) => n > 0)) {
      this.logger.log(
        `[ImportReconciler] interrupted=${summary.interrupted} ready=${summary.back_to_ready} ` +
          `cancelled=${summary.cancelled} ` +
          `approval_closed=${summary.approval_closed} expired=${summary.expired}`,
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
    const db = this.tx.base();
    const from = { status: 'applying' as const, job_id: run.apply_job_id };
    const detail = { ...(record(run.error_detail) ?? {}), code: IMPORT_RUN_INTERRUPTED };
    const applied =
      run.completed_at !== null || (await this.repo.pagesDone(db, run.store_id, run.id)) > 0;
    // The person asked to discard it before the worker died: nothing was
    // applied, so it ends `cancelled` (not back to «Listo para cargar»).
    if (!applied && (await this.cancelRequested(run.public_id))) {
      if (await this.repo.moveRun(db, run, from, { status: 'cancelled' }, now)) {
        await this.releaseLocks(run);
        return 'cancelled';
      }
    }
    const to: ImportRunStatus = applied ? 'partial' : 'ready';
    const moved = await this.repo.moveRun(db, run, from, { status: to, error_detail: detail }, now);
    if (!moved) return null;
    // Same pass: a dead run keeps no key. Only the mover releases — another
    // actor that moved it first released its own, and a «Continuar» after
    // that holds keys with the same value that must survive.
    await this.releaseLocks(run);
    return to;
  }

  /**
   * Dead when the job is gone from BullMQ, or when its heartbeat is older
   * than 2 min while the job is `active` (a killed worker leaves it active).
   * A job still waiting in the queue gets `IMPORT_RECONCILER_QUEUED_GRACE_MS`
   * since its last beat: it beats only once a worker takes it.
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
    const limit = state === 'active' ? IMPORT_LIMITS.heartbeatStaleMs : IMPORT_RECONCILER_QUEUED_GRACE_MS;
    return silence <= limit;
  }

  private async cancelRequested(publicId: string): Promise<boolean> {
    try {
      return (await this.redis.exists(importCancelKey(publicId))) > 0;
    } catch {
      return false;
    }
  }

  private async closeApproval(run: CandidateRun, now: Date): Promise<boolean> {
    const continuation = run.completed_at !== null;
    const deadline = continuation ? run.undo_until : run.expires_at;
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
        apply_job_id: true,
        heartbeat_at: true,
        completed_at: true,
        undo_until: true,
        expires_at: true,
        error_detail: true,
        context: true,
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
