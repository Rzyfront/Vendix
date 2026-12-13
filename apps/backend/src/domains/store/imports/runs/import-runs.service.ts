import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import type { Queue } from 'bullmq';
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
  importRunRequestId,
  type ImportRunContext,
  type ImportRunStatus,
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
}

export interface ImportRunTransitionOptions {
  /** Narrow the allowed sources (still intersected with the state machine). */
  from?: readonly ImportRunStatus[];
  stage_progress?: StageProgress[];
}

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
  ) {}

  /**
   * Inserts the run with the next per-store `number` (the «#N» of the UI,
   * UNIQUE (store_id, number), §4.6). Two concurrent creations may read the
   * same MAX; the loser hits the unique index (P2002) and retries with a fresh
   * MAX, so the number stays correlative without leaving the scoped client.
   */
  private async createWithNextNumber(
    data: (number: number) => Record<string, unknown>,
  ): Promise<ImportRunRow> {
    const maxAttempts = 5;
    for (let attempt = 1; ; attempt++) {
      const agg = (await this.prisma.import_runs.aggregate({
        _max: { number: true },
      })) as { _max: { number: number | null } };
      const next = (agg._max.number ?? 0) + 1;
      try {
        return (await this.prisma.import_runs.create({
          data: data(next),
        })) as ImportRunRow;
      } catch (error) {
        const e = error as { code?: string; meta?: { target?: unknown } };
        const target = e.meta?.target;
        const numberConflict =
          e.code === 'P2002' &&
          (Array.isArray(target)
            ? target.includes('number')
            : String(target ?? '').includes('number'));
        if (!numberConflict || attempt >= maxAttempts) throw error;
      }
    }
  }

  // ─── HTTP flows ─────────────────────────────────────────────────────────

  /** Creates the run (`uploaded`) and enqueues its analysis. */
  async create(input: CreateImportRunInput): Promise<ImportRunView> {
    const ctx = this.requireTenant();

    if (!(await this.limits.consumeHourlyRun(ctx.store_id))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_RATE_LIMITED);
    }

    const run = await this.createWithNextNumber((number) => ({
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
        withJobOrigin(data, `http:importador/${input.origin}`),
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
      await this.transition(run.id, 'failed', { from: ['uploaded'] });
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ENQUEUE_FAILED);
    }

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

  /** `GET store/imports/:public_id` (polling). */
  async getView(publicId: string): Promise<ImportRunView> {
    const run = await this.findVisible(publicId);
    return toImportRunView(run, await this.loadSources(run.id));
  }

  /**
   * §5 Cancelación, in analysis or preview: immediate, without effects on the
   * store's data; deletes the staging and drops the queued analysis. Cancelling
   * an already cancelled run answers its current view (idempotent).
   */
  async cancel(publicId: string): Promise<ImportRunView> {
    const ctx = this.requireTenant();
    const run = await this.findVisible(publicId);
    const from = toImportRunStatus(run.status);

    if (from !== 'cancelled') {
      const moved = await this.transition(run.id, 'cancelled', {
        from: IMPORT_RUN_IMMEDIATE_CANCEL_STATUSES,
      });
      if (!moved) {
        const current = await this.findVisible(publicId);
        if (current.status !== 'cancelled') {
          throw new VendixHttpException(ErrorCodes.IMPORT_RUN_NOT_CANCELLABLE);
        }
      } else {
        await this.discardStaging(run.id);
        await this.dropQueuedAnalysis(run.public_id, run.revision);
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
      }
    }

    return this.getView(publicId);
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
   * status (another actor won the race).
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
    const result = await this.prisma.import_runs.updateMany({
      where: { id: runId, status: { in: allowed } },
      data: {
        status: to,
        ...(options.stage_progress && {
          stage_progress: options.stage_progress,
        }),
      },
    });
    return (result?.count ?? 0) > 0;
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

  private async discardStaging(runId: number): Promise<void> {
    await this.prisma.import_staging_rows.deleteMany({
      where: { run_id: runId },
    });
  }

  /**
   * Removes the analysis job if it has not started. An active job cannot be
   * removed: it sees `cancelled` at its next stage and stops by itself.
   */
  private async dropQueuedAnalysis(
    publicId: string,
    revision: number,
  ): Promise<void> {
    try {
      const job = await this.queue.getJob(importAnalyzeJobId(publicId, revision));
      if (!job) return;
      const state = await job.getState();
      if (state === 'waiting' || state === 'delayed' || state === 'prioritized') {
        await job.remove();
      }
    } catch (error) {
      this.logger.warn(
        `Import run ${publicId}: queued analysis not removed (${(error as Error)?.message ?? error}); the worker will see it cancelled`,
      );
    }
  }
}
