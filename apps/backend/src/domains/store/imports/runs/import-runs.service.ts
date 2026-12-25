import { InjectQueue } from '@nestjs/bullmq';
import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type Redis from 'ioredis';
import { REDIS_CLIENT } from '@common/redis/redis.module';
import type { Queue } from 'bullmq';
import { Prisma } from '@prisma/client';
import { AuditService } from '@common/audit/audit.service';
import {
  RequestContextService,
  type RequestContext,
} from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { withJobOrigin } from '@common/queue/job-origin';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  IMPORT_ANALYZE_QUEUE,
  IMPORT_PERMISSIONS,
  checkImportRunTransition,
  importCancelKey,
  importRunRequestId,
  isNeedsInputReason,
  type ImportRunContext,
  type ImportRunFailureCode,
  type ImportRunStatus,
  type NeedsInputReason,
  type StageProgress,
} from '../contracts/imports-contract';
import type {
  ImportRunOriginF0 as ImportRunOrigin,
  ImportRunViewF0 as ImportRunView,
} from '../contracts/imports-f0-legacy.types';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import {
  IMPORT_ANALYZE_JOB_NAME,
  IMPORT_ANALYZE_JOB_RETENTION_SECONDS,
  importAnalyzeJobId,
  type ImportAnalyzeJobData,
} from '../analysis/import-analyze.types';
import { ImportRunLimitsService } from './import-run-limits.service';
import { ImportRunTransitionHooks } from './import-run-hooks';
import { nextImportRunNumber } from './import-run-number';
import {
  IMPORT_RUN_IMMEDIATE_CANCEL_STATUSES,
  initialImportStageProgress,
  importRunSourcesOf,
} from './import-run-state';
import {
  toImportRunStatus,
  toImportRunView,
  type ImportRunRow,
  type ImportSourceRow,
} from './import-run.view';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `audit_logs.resource` of every importer event (§9.3). */
export const IMPORT_AUDIT_RESOURCE = 'import_run';

export const IMPORT_AUDIT_ACTIONS = {
  started: 'import.started',
  cancelled: 'import.cancelled',
} as const;

export interface CreateImportRunInput {
  context?: ImportRunContext;
  origin: ImportRunOrigin;
  /**
   * `false` = the caller stores its files first and then asks for the analysis
   * (`ImportRunLifecycleService.analyze`). An analysis enqueued before any
   * file exists fails the run as soon as a worker takes it.
   */
  analyze?: boolean;
}

export interface ImportRunTransitionOptions {
  /** Narrow the allowed sources (still intersected with the state machine). */
  from?: readonly ImportRunStatus[];
  stage_progress?: StageProgress[];
  /** Required by every entry to `failed` (closed list of u0-03, §13.2). */
  failure_code?: ImportRunFailureCode;
  /** Reason of a `needs_input` target. */
  needs_input_reason?: NeedsInputReason;
}

/** TTL of the cooperative cancel key `import:cancel:{public_id}` (§13.3). */
export const IMPORT_CANCEL_KEY_TTL_SECONDS = 24 * 60 * 60;

/**
 * Lifecycle of an import run (odd/tasks/importador-universal.md §2.1 etapa 0,
 * §2.2, §5, §7; T0.5).
 *
 * Isolation: every query goes through `StorePrismaService`, which injects the
 * `store_id` of the context; reads also pin `organization_id`. A run of another
 * store, of another organization, or of another user without
 * `store:imports:read` answers the same 404 as a run that does not exist.
 * Only `public_id` leaves this service.
 */
@Injectable()
export class ImportRunsService {
  private readonly logger = new Logger(ImportRunsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    @InjectQueue(IMPORT_ANALYZE_QUEUE) private readonly queue: Queue,
    private readonly limits: ImportRunLimitsService,
    private readonly audit: AuditService,
    @Inject(REDIS_CLIENT) private readonly redis: Redis,
    /** u2-07: bell and `import.run.finished` after a won move (bound in ImportsModule). */
    @Optional() private readonly hooks?: ImportRunTransitionHooks,
  ) {}

  /**
   * Inserts the run with the next per-store `number` (the «#N» of the UI,
   * UNIQUE (store_id, number), §4.6): the store's advisory lock and max + 1 in
   * the same transaction as the INSERT, so concurrent creations of one store
   * (UI and Vex, two tabs) are serialized instead of colliding. Inside the
   * transaction there is no automatic scoping (§4.5): `store_id` is explicit
   * in the lock, the MAX and the row.
   */
  private async createWithNextNumber(
    storeId: number,
    data: (number: number) => Record<string, unknown>,
  ): Promise<ImportRunRow> {
    return this.prisma.withoutScope().$transaction(async (tx) => {
      const number = await nextImportRunNumber(tx, storeId);
      return (await tx.import_runs.create({
        data: {
          ...data(number),
          store_id: storeId,
        } as Prisma.import_runsUncheckedCreateInput,
      })) as unknown as ImportRunRow;
    });
  }

  // ─── HTTP flows ─────────────────────────────────────────────────────────

  /** Creates the run (`uploaded`) and enqueues its analysis, unless `analyze: false`. */
  async create(input: CreateImportRunInput): Promise<ImportRunView> {
    const ctx = this.requireTenant();

    if (!(await this.limits.consumeHourlyRun(ctx.store_id))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_RATE_LIMITED);
    }

    const run = await this.createWithNextNumber(ctx.store_id, (number) => ({
      number,
      organization_id: ctx.organization_id,
      user_id: ctx.user_id,
      origin: input.origin,
      context: input.context ?? undefined,
      status: 'uploaded',
      revision: 0,
      stage_progress: initialImportStageProgress(),
      expires_at: new Date(
        Date.now() + IMPORT_LIMITS.unconfirmedStagingTtlHours * 3_600_000,
      ),
    }));

    if (input.analyze !== false) await this.enqueueFirstAnalysis(ctx, run, input.origin);

    await this.audit.log({
      userId: ctx.user_id,
      storeId: ctx.store_id,
      organizationId: ctx.organization_id,
      action: IMPORT_AUDIT_ACTIONS.started,
      resource: IMPORT_AUDIT_RESOURCE,
      resourceId: run.id,
      metadata: {
        public_id: run.public_id,
        origin: input.origin,
        context: input.context ?? null,
      },
    });

    return toImportRunView(run);
  }

  /** A queue failure leaves the run `failed` and answers `IMPORT_RUN_ENQUEUE_FAILED`. */
  private async enqueueFirstAnalysis(
    ctx: RequestContext & { store_id: number; organization_id: number; user_id: number },
    run: ImportRunRow,
    origin: ImportRunOrigin,
  ): Promise<void> {
    const data: ImportAnalyzeJobData = {
      run_id: run.id,
      public_id: run.public_id,
      store_id: ctx.store_id,
      organization_id: ctx.organization_id,
      user_id: ctx.user_id,
      roles: ctx.roles ?? [],
      permissions: ctx.permissions ?? [],
      request_id: importRunRequestId(run.public_id),
      revision: run.revision,
      enqueued_at: new Date().toISOString(),
    };

    try {
      await this.queue.add(
        IMPORT_ANALYZE_JOB_NAME,
        withJobOrigin(data, `http:importador/${origin}`),
        {
          jobId: importAnalyzeJobId(run.public_id, run.revision),
          attempts: 1,
          removeOnComplete: { age: IMPORT_ANALYZE_JOB_RETENTION_SECONDS },
          removeOnFail: { age: IMPORT_ANALYZE_JOB_RETENTION_SECONDS },
        },
      );
    } catch (error) {
      this.logger.error(
        `Import run ${run.public_id} could not be enqueued: ${(error as Error)?.message ?? error}`,
      );
      await this.transition(run.id, 'failed', {
        from: ['uploaded'],
        failure_code: 'analysis_infra',
      });
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED);
    }
  }

  /** `GET store/imports/:public_id` (polling). */
  async getView(publicId: string): Promise<ImportRunView> {
    const run = await this.findVisible(publicId);
    return toImportRunView(run, await this.loadSources(run.id));
  }

  /**
   * «Descartar importación» before the load (§13.3), author-only (the
   * controller checks it):
   *
   * - `uploaded`, `ready`, `needs_input` (not `approval`): immediate and
   *   without effects on business data — compare-and-set to `cancelled`,
   *   staging deleted, queued analysis dropped.
   * - `analyzing`: the API and the worker are different processes, so the
   *   request is the key `import:cancel:{public_id}` (TTL 24 h) plus
   *   `cancel_requested_at`, and the run moves to `cancelled` in the same
   *   compare-and-set. Every write of the job is conditioned on
   *   `status = 'analyzing'` (`INSERT … SELECT … WHERE EXISTS`, u2-04), so
   *   nothing more lands; the job deletes the staging and the key when it
   *   confirms it stopped (`confirmAnalysisStopped`). A job that had not
   *   started is removed here and the confirmation happens now.
   *
   * The load statuses (`queued`, `applying`, `needs_input(approval)`) are
   * `ImportRunControlService`'s. Cancelling a cancelled run answers its view.
   */
  async cancel(publicId: string, retried = false): Promise<ImportRunView> {
    const ctx = this.requireTenant();
    const run = await this.findVisible(publicId);
    const from = toImportRunStatus(run.status);
    if (from === 'cancelled') return this.getView(publicId);

    const reason = isNeedsInputReason(run.needs_input_reason) ? run.needs_input_reason : null;
    const cancellable =
      IMPORT_RUN_IMMEDIATE_CANCEL_STATUSES.includes(from) &&
      !(from === 'needs_input' && reason === 'approval');
    if (!cancellable) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_CANCELLABLE);

    let moved: boolean;
    if (from === 'analyzing') {
      await this.redis.set(importCancelKey(run.public_id), '1', 'EX', IMPORT_CANCEL_KEY_TTL_SECONDS);
      const result = await this.prisma.import_runs.updateMany({
        where: { id: run.id, status: 'analyzing' },
        data: { status: 'cancelled', needs_input_reason: null, cancel_requested_at: new Date() },
      });
      moved = (result?.count ?? 0) > 0;
      if (moved) {
        await this.afterMove(run, { status: 'analyzing' }, { status: 'cancelled' });
        // A job that never started cannot confirm: confirm now.
        if (await this.dropQueuedAnalysis(run.public_id, run.revision)) {
          await this.confirmAnalysisStopped(run.id, run.public_id);
        }
      } else {
        await this.redis.del(importCancelKey(run.public_id)).catch(() => 0);
      }
    } else {
      const check = checkImportRunTransition(
        { status: from, needs_input_reason: reason },
        { status: 'cancelled' },
        { pages_done: 0, completed_at: run.completed_at ?? null },
      );
      if (!check.ok) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_CANCELLABLE);
      const result = await this.prisma.import_runs.updateMany({
        where: {
          id: run.id,
          status: from,
          ...(from === 'needs_input' ? { needs_input_reason: reason } : {}),
        },
        data: { status: 'cancelled', needs_input_reason: null },
      });
      moved = (result?.count ?? 0) > 0;
      if (moved) {
        await this.afterMove(run, { status: from, needs_input_reason: reason }, { status: 'cancelled' });
        await this.discardStaging(run.id);
        await this.dropQueuedAnalysis(run.public_id, run.revision);
      }
    }

    if (!moved) {
      const current = await this.findVisible(publicId);
      if (current.status === 'cancelled') return this.getView(publicId);
      // Lost the race to the job (e.g. the analysis just moved to `ready`):
      // cancel once more from the status the run has now.
      const latest = toImportRunStatus(current.status);
      if (!retried && latest !== from && IMPORT_RUN_IMMEDIATE_CANCEL_STATUSES.includes(latest)) {
        return this.cancel(publicId, true);
      }
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_CANCELLABLE);
    }

    await this.audit.log({
      userId: ctx.user_id,
      storeId: ctx.store_id,
      organizationId: ctx.organization_id,
      action: IMPORT_AUDIT_ACTIONS.cancelled,
      resource: IMPORT_AUDIT_RESOURCE,
      resourceId: run.id,
      metadata: {
        public_id: run.public_id,
        origin: run.origin,
        status_before: from,
        started_by_user: run.user_id === ctx.user_id,
      },
    });
    return this.getView(publicId);
  }

  /**
   * The analysis job confirms it stopped (§13.3): when its run was
   * cancelled, it deletes what a chunk wrote before the cancellation and
   * the cancel key. Idempotent; a run that is not `cancelled` is untouched.
   */
  async confirmAnalysisStopped(runId: number, publicId: string): Promise<boolean> {
    const run = await this.findForWorker(runId);
    if (!run || run.status !== 'cancelled') return false;
    await this.discardStaging(runId);
    await this.redis.del(importCancelKey(publicId)).catch(() => 0);
    return true;
  }

  // ─── Worker-side helpers (run inside `runIsolated` with the snapshot) ────

  /** The run of the context's store, by numeric id; `null` if absent. */
  async findForWorker(runId: number): Promise<ImportRunRow | null> {
    return (await this.prisma.import_runs.findFirst({
      where: { id: runId },
    })) as ImportRunRow | null;
  }

  /**
   * Compare-and-set move along the state machine. `true` only if THIS call
   * moved the run; `false` when the run was no longer in an allowed source
   * status (another actor won the race) or the guard of u0-03 rejects the
   * edge (`failed` without `failure_code`, a continuation to `ready`…).
   * The winner reports the move (`ImportRunTransitionHooks`).
   */
  async transition(
    runId: number,
    to: ImportRunStatus,
    options: ImportRunTransitionOptions = {},
  ): Promise<boolean> {
    const allowed = importRunSourcesOf(to).filter(
      (status) => !options.from || options.from.includes(status),
    );
    if (allowed.length === 0) return false;
    const current = await this.findForWorker(runId);
    if (!current || !allowed.includes(current.status as ImportRunStatus)) return false;
    const fromStatus = current.status as ImportRunStatus;
    const fromReason = isNeedsInputReason(current.needs_input_reason) ? current.needs_input_reason : null;
    const toPosition = { status: to, needs_input_reason: options.needs_input_reason ?? null };
    const check = checkImportRunTransition(
      { status: fromStatus, needs_input_reason: fromReason },
      toPosition,
      {
        // Statuses this service moves never come from the load.
        pages_done: 0,
        completed_at: current.completed_at ?? null,
        failure_code: options.failure_code ?? null,
      },
    );
    if (!check.ok) return false;
    const result = await this.prisma.import_runs.updateMany({
      where: {
        id: runId,
        status: fromStatus,
        ...(fromStatus === 'needs_input' && { needs_input_reason: fromReason }),
      },
      data: {
        status: to,
        needs_input_reason: options.needs_input_reason ?? null,
        ...(options.failure_code && { failure_code: options.failure_code }),
        ...(options.stage_progress && {
          stage_progress: options.stage_progress,
        }),
      },
    });
    if ((result?.count ?? 0) === 0) return false;
    await this.afterMove(current, { status: fromStatus, needs_input_reason: fromReason }, toPosition);
    return true;
  }

  /** Saves the progress only while the run is still in `status`. */
  async saveStageProgress(
    runId: number,
    status: ImportRunStatus,
    stageProgress: StageProgress[],
  ): Promise<boolean> {
    const result = await this.prisma.import_runs.updateMany({
      where: { id: runId, status },
      data: { stage_progress: stageProgress },
    });
    return (result?.count ?? 0) > 0;
  }

  // ─── Internals ──────────────────────────────────────────────────────────

  private requireTenant(): RequestContext & {
    store_id: number;
    organization_id: number;
    user_id: number;
  } {
    const ctx = RequestContextService.getContext();
    if (ctx?.store_id == null || ctx.organization_id == null) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    if (ctx.user_id == null) {
      throw new VendixHttpException(ErrorCodes.AUTH_CONTEXT_001);
    }
    return ctx as RequestContext & {
      store_id: number;
      organization_id: number;
      user_id: number;
    };
  }

  /**
   * Store (injected by the scoped client) + organization + (own run or
   * `store:imports:read`). Every miss is the same 404, so the endpoint never
   * confirms that a run of someone else exists.
   */
  private async findVisible(publicId: string): Promise<ImportRunRow> {
    const ctx = this.requireTenant();
    const notFound = () =>
      new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_FOUND);
    if (typeof publicId !== 'string' || !UUID_RE.test(publicId)) {
      throw notFound();
    }
    const run = (await this.prisma.import_runs.findFirst({
      where: {
        public_id: publicId.toLowerCase(),
        organization_id: ctx.organization_id,
      },
    })) as ImportRunRow | null;
    if (
      !run ||
      run.store_id !== ctx.store_id ||
      run.organization_id !== ctx.organization_id
    ) {
      throw notFound();
    }
    const readsOthers =
      ctx.is_super_admin ||
      (ctx.permissions ?? []).includes(IMPORT_PERMISSIONS.read);
    if (run.user_id !== ctx.user_id && !readsOthers) throw notFound();
    return run;
  }

  private async loadSources(runId: number): Promise<ImportSourceRow[]> {
    return (await this.prisma.import_sources.findMany({
      where: { run_id: runId },
      orderBy: { id: 'asc' },
    })) as ImportSourceRow[];
  }

  private async afterMove(
    run: Pick<ImportRunRow, 'id' | 'store_id'>,
    from: { status: ImportRunStatus; needs_input_reason?: NeedsInputReason | null },
    to: { status: ImportRunStatus; needs_input_reason?: NeedsInputReason | null },
  ): Promise<void> {
    await this.hooks?.afterMove({
      run_id: run.id,
      store_id: run.store_id,
      from: { status: from.status, needs_input_reason: from.needs_input_reason ?? null },
      to: { status: to.status, needs_input_reason: to.needs_input_reason ?? null },
      sets_completion: false,
    });
  }

  private async discardStaging(runId: number): Promise<void> {
    await this.prisma.import_staging_rows.deleteMany({
      where: { run_id: runId },
    });
  }

  /**
   * Removes the analysis job if it has not started. `true` when no job is
   * left to confirm the cancellation (removed or absent); an active job
   * sees `cancelled` at its next chunk and confirms by itself.
   */
  private async dropQueuedAnalysis(
    publicId: string,
    revision: number,
  ): Promise<boolean> {
    try {
      const job = await this.queue.getJob(importAnalyzeJobId(publicId, revision));
      if (!job) return true;
      const state = await job.getState();
      if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
        await job.remove();
        return true;
      }
      return state === 'completed' || state === 'failed' || state === 'unknown';
    } catch (error) {
      this.logger.warn(
        `Import run ${publicId}: queued analysis not removed (${(error as Error)?.message ?? error}); the worker will see it cancelled`,
      );
      return false;
    }
  }
}
