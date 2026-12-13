import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { DelayedError, Job, UnrecoverableError } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import {
  IMPORT_ANALYZE_QUEUE,
  type ImportRunStatus,
  type StageProgress,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { ImportRunLimitsService } from '../runs/import-run-limits.service';
import { ImportRunsService } from '../runs/import-runs.service';
import { initialImportStageProgress } from '../runs/import-run-state';
import type { ImportRunRow } from '../runs/import-run.view';
import { ImportProgressEtaTracker } from '../progress/import-eta-estimator';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import {
  ImportAnalysisCancelledError,
  ImportAnalysisPipeline,
} from './import-analysis-pipeline';
import {
  IMPORT_ANALYZE_MAX_SLOT_WAIT_MS,
  IMPORT_ANALYZE_SLOT_RETRY_MS,
  type ImportAnalyzeJobData,
  type ImportAnalyzeOutcome,
} from './import-analyze.types';
import { IMPORT_ANALYZE_LOCK_DURATION_MS } from '../extract/tabular/tabular-limits';

const TIMEOUT_MESSAGE =
  'El análisis superó el tiempo máximo de 10 minutos. Puedes ver lo que se alcanzó a leer o intentarlo con menos archivos.';
const FAILED_MESSAGE =
  'No pudimos terminar el análisis por un problema técnico. Intenta de nuevo.';
const SLOT_WAIT_MESSAGE =
  'La tienda tiene otros análisis en curso desde hace demasiado tiempo. Intenta de nuevo en unos minutos.';

class ImportAnalysisTimeoutError extends Error {
  constructor() {
    super('IMPORT_ANALYSIS_TIMEOUT');
    this.name = 'ImportAnalysisTimeoutError';
  }
}

/**
 * Worker of the `import-analyze` queue (stages 1–6, §2.1).
 *
 * Tenant context: restored ONLY from the job's snapshot with
 * `RequestContextService.runIsolated` — never `run`, which writes the static
 * fallback that other workers would silently adopt (§7; same pattern as
 * `bulk-upload-jobs.processor.ts`, NOT `ai-scan.processor.ts`). Roles and
 * permissions travel in the snapshot so handlers can re-check them.
 *
 * Limits: global concurrency `IMPORT_LIMITS.analyzeQueueConcurrency`, at most
 * `maxConcurrentAnalysesPerStore` per store (Redis slots with TTL; a job
 * without a slot is delayed, not failed) and `analysisTimeoutMs` per analysis,
 * after which the run is `failed` with what was reached visible.
 * `VENDIX_PROCESS_ROLE=api` leaves this worker dormant (main.ts).
 *
 * Progress (§5, S6): every report gets its ETA from `ImportProgressEtaTracker`
 * before it is saved, and is published as `import.progress` ONLY to the user
 * that started the run (`run.user_id`), never to the store broadcast.
 */
@Processor(IMPORT_ANALYZE_QUEUE, {
  concurrency: IMPORT_LIMITS.analyzeQueueConcurrency,
  // Above the longest xlsx parse (u1-04, §3.2): a job waiting on its parse
  // thread is never seen as stalled.
  lockDuration: IMPORT_ANALYZE_LOCK_DURATION_MS,
  maxStalledCount: 1,
})
export class ImportAnalyzeProcessor extends WorkerHost {
  private readonly logger = new Logger(ImportAnalyzeProcessor.name);

  constructor(
    private readonly runs: ImportRunsService,
    private readonly limits: ImportRunLimitsService,
    private readonly pipeline: ImportAnalysisPipeline,
    private readonly progress: ImportProgressPublisher,
  ) {
    super();
  }

  async process(
    job: Job<ImportAnalyzeJobData>,
    token?: string,
  ): Promise<{ outcome: ImportAnalyzeOutcome }> {
    const data = job.data;
    return RequestContextService.runIsolated(
      {
        is_super_admin: data.roles?.includes('super_admin') ?? false,
        is_owner: data.roles?.includes('owner') ?? false,
        store_id: data.store_id,
        organization_id: data.organization_id,
        user_id: data.user_id,
        roles: data.roles ?? [],
        permissions: data.permissions ?? [],
        request_id: data.request_id,
      },
      async () => ({ outcome: await this.analyze(job, token) }),
    );
  }

  private async analyze(
    job: Job<ImportAnalyzeJobData>,
    token: string | undefined,
  ): Promise<ImportAnalyzeOutcome> {
    const data = job.data;
    const run = await this.runs.findForWorker(data.run_id);
    if (
      !run ||
      run.public_id !== data.public_id ||
      run.revision !== data.revision ||
      (run.status !== 'uploaded' && run.status !== 'analyzing')
    ) {
      // Cancelled, superseded by a newer revision, or not in this store.
      return 'skipped';
    }

    const acquired = await this.limits.acquireAnalysisSlot(
      data.store_id,
      data.public_id,
    );
    if (!acquired) {
      const waited = Date.now() - Date.parse(data.enqueued_at);
      if (Number.isFinite(waited) && waited > IMPORT_ANALYZE_MAX_SLOT_WAIT_MS) {
        await this.fail(run, initialImportStageProgress(), SLOT_WAIT_MESSAGE);
        throw new UnrecoverableError('IMPORT_ANALYSIS_SLOT_WAIT_EXCEEDED');
      }
      await job.moveToDelayed(Date.now() + IMPORT_ANALYZE_SLOT_RETRY_MS, token);
      throw new DelayedError();
    }

    let lastProgress: StageProgress[] = Array.isArray(run.stage_progress)
      ? (run.stage_progress as StageProgress[])
      : initialImportStageProgress();
    const controller = new AbortController();
    const eta = new ImportProgressEtaTracker();
    let timer: NodeJS.Timeout | undefined;

    try {
      if (run.status === 'uploaded') {
        const started = await this.runs.transition(run.id, 'analyzing', {
          from: ['uploaded'],
        });
        if (!started) return 'skipped';
      }

      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          const error = new ImportAnalysisTimeoutError();
          controller.abort(error);
          reject(error);
        }, IMPORT_LIMITS.analysisTimeoutMs);
      });

      const analysis = this.pipeline.analyze({
        run,
        signal: controller.signal,
        isCancelled: async () => {
          const current = await this.runs.findForWorker(run.id);
          return !current || current.status !== 'analyzing';
        },
        report: async (progress) => {
          const estimated = eta.apply(progress);
          lastProgress = estimated;
          const saved = await this.runs.saveStageProgress(
            run.id,
            'analyzing',
            estimated,
          );
          if (saved) this.publish(run, 'analyzing', estimated);
          return saved;
        },
      });
      // After a timeout the pipeline keeps unwinding on the aborted signal;
      // its late rejection must not become an unhandled rejection.
      analysis.catch(() => undefined);
      const result = await Promise.race([analysis, timeout]);

      const finalProgress = eta.apply(result.stage_progress);
      const finished = await this.runs.transition(run.id, result.status, {
        from: ['analyzing'],
        stage_progress: finalProgress,
      });
      if (!finished) {
        this.publish(run, 'cancelled', lastProgress);
        return 'cancelled';
      }
      this.publish(run, result.status, finalProgress);
      return 'analyzed';
    } catch (error) {
      if (error instanceof ImportAnalysisCancelledError) {
        this.publish(run, 'cancelled', lastProgress);
        return 'cancelled';
      }
      if (error instanceof ImportAnalysisTimeoutError) {
        this.logger.warn(`[ImportAnalyze] run=${data.public_id} timed out`);
        const failed = await this.fail(run, lastProgress, TIMEOUT_MESSAGE);
        if (!failed) return 'cancelled';
        throw new UnrecoverableError('IMPORT_ANALYSIS_TIMEOUT');
      }
      this.logger.error(
        `[ImportAnalyze] run=${data.public_id} failed: ${(error as Error)?.message ?? error}`,
      );
      const failed = await this.fail(run, lastProgress, FAILED_MESSAGE);
      if (!failed) return 'cancelled';
      throw new UnrecoverableError('IMPORT_ANALYSIS_FAILED');
    } finally {
      if (timer) clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort();
      await this.limits
        .releaseAnalysisSlot(data.store_id, data.public_id)
        .catch((error: unknown) =>
          this.logger.warn(
            `[ImportAnalyze] run=${data.public_id} slot not released (${(error as Error)?.message ?? error}); it expires by TTL`,
          ),
        );
    }
  }

  /**
   * Leaves the run `failed` with the progress reached and the running stage
   * marked failed with a Spanish explanation. `false` if it was cancelled.
   */
  private async fail(
    run: ImportRunRow,
    progress: StageProgress[],
    message: string,
  ): Promise<boolean> {
    const running = progress.findIndex((stage) => stage.status === 'running');
    const index =
      running >= 0
        ? running
        : progress.findIndex((stage) => stage.status === 'pending');
    const finishedAt = new Date().toISOString();
    const stageProgress = progress.map((stage, i) =>
      i === index
        ? { ...stage, status: 'failed' as const, message, finished_at: finishedAt }
        : stage,
    );
    const failed = await this.runs.transition(run.id, 'failed', {
      from: ['uploaded', 'analyzing'],
      stage_progress: stageProgress,
    });
    if (failed) this.publish(run, 'failed', stageProgress);
    return failed;
  }

  /**
   * `import.progress` to the user that started the run (never the store
   * subject). An empty progress (run created before any report) falls back to
   * the initial stages so the final status still reaches the user.
   */
  private publish(
    run: ImportRunRow,
    status: ImportRunStatus,
    progress: StageProgress[],
  ): void {
    this.progress.publish(
      { public_id: run.public_id, store_id: run.store_id, user_id: run.user_id },
      status,
      progress.length > 0 ? progress : initialImportStageProgress(),
    );
  }
}
