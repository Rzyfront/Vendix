import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { DelayedError, Job, Queue, UnrecoverableError } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { withJobOrigin } from '@common/queue/job-origin';
import {
  IMPORT_ANALYZE_AI_QUEUE,
  IMPORT_ANALYZE_QUEUE,
  type ImportRunStatus,
  type StageProgress,
} from '../contracts/imports-contract';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { ImportProgressCadence } from '../progress/import-progress.cadence';
import { initialImportStageProgress } from '../runs/import-run-state';
import type { ImportRunRow } from '../runs/import-run.view';
import { ImportRunsService } from '../runs/import-runs.service';
import { hasRegisteredAiConsent } from './ai-consent';
import { ImportAiLaneSlotsService } from './import-ai-lane-slots.service';
import { ImportAiLaneReader } from './import-ai-lane-reader';
import { ImportAnalysisRunWriter } from './import-analysis-run.writer';
import { markRunningFailed } from './import-analysis-progress';
import {
  IMPORT_ANALYZE_AI_CONCURRENCY,
  IMPORT_ANALYZE_AI_HANDBACK_ATTEMPTS,
  IMPORT_ANALYZE_AI_HANDBACK_RETRY_MS,
  IMPORT_ANALYZE_AI_LOCK_DURATION_MS,
  IMPORT_ANALYZE_AI_SLOT_RETRY_MS,
  importAnalyzeAfterAiJobId,
  type ImportAnalyzeAiJobData,
  type ImportAnalyzeAiOutcome,
} from './import-analyze-ai.types';
import {
  IMPORT_ANALYZE_JOB_NAME,
  IMPORT_ANALYZE_JOB_RETENTION_SECONDS,
  type ImportAnalyzeJobData,
} from './import-analyze.types';

const FAILED_MESSAGE =
  'No pudimos terminar la lectura con IA por un problema técnico. Intenta de nuevo.';

const NO_CONSENT_MESSAGE =
  'No encontramos tu permiso para leer con IA. Intenta de nuevo.';

/** The AI lane reads the run's consent and pause number too. */
type AiLaneRunRow = ImportRunRow & {
  ai_consent?: unknown;
  ai_pause_seq?: number | null;
};

/**
 * Worker of the AI lane `import-analyze-ai` (§3.2, §7.2 E1r–E4): reads
 * `image` pages, photos and free text with AI and hands the tables back to
 * the fast lane. Separate queue and worker from `import-analyze`, so three
 * long scans never hold a spreadsheet of another store.
 *
 * - Tenant: ONLY from the job snapshot with `RequestContextService.runIsolated`
 *   (never `run`, which writes the static fallback other workers adopt).
 * - Consent: the AI is never called without a registered acceptance
 *   (`hasRegisteredAiConsent`: `accepted_by` + `accepted_at` in
 *   `import_runs.ai_consent`, read fresh from the run, not from the job; a
 *   pending estimate alone is not one); a job of a superseded acceptance
 *   (`ai_pause_seq` moved or a new `accepted_at`) or revision is skipped,
 *   and a newer revision during the reading stops it (`isCancelled`).
 * - Limits: global concurrency 3 (as `ai-scan`) and at most
 *   `maxConcurrentAiReadersPerStore` runs of one store reading (Redis slots
 *   with TTL, §8.4); without a slot the job is delayed 30 s, never failed.
 * - It receives no domain write service (architecture.spec.ts): the reader
 *   writes the staging of its run only; loads are `import-apply`.
 * - 15-minute chaining and the quota pause belong to u4-05 (same file).
 */
@Processor(IMPORT_ANALYZE_AI_QUEUE, {
  concurrency: IMPORT_ANALYZE_AI_CONCURRENCY,
  lockDuration: IMPORT_ANALYZE_AI_LOCK_DURATION_MS,
  // A stalled AI job is never redelivered while the original may still be
  // reading (paid batches would be read twice); same as `import-apply`.
  // An orphaned `in_flight` batch is recovered by §8.2 (u4-02/u4-05).
  maxStalledCount: 0,
})
export class ImportAnalyzeAiProcessor extends WorkerHost {
  private readonly logger = new Logger(ImportAnalyzeAiProcessor.name);

  constructor(
    private readonly runs: ImportRunsService,
    private readonly slots: ImportAiLaneSlotsService,
    private readonly reader: ImportAiLaneReader,
    private readonly writer: ImportAnalysisRunWriter,
    private readonly progress: ImportProgressPublisher,
    @InjectQueue(IMPORT_ANALYZE_QUEUE) private readonly fastLane: Queue,
  ) {
    super();
  }

  async process(
    job: Job<ImportAnalyzeAiJobData>,
    token?: string,
  ): Promise<{ outcome: ImportAnalyzeAiOutcome }> {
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
      async () => ({ outcome: await this.read(job, token) }),
    );
  }

  private async read(
    job: Job<ImportAnalyzeAiJobData>,
    token: string | undefined,
  ): Promise<ImportAnalyzeAiOutcome> {
    const data = job.data;
    const run = (await this.runs.findForWorker(data.run_id)) as AiLaneRunRow | null;
    if (
      !run ||
      run.public_id !== data.public_id ||
      run.revision !== data.revision ||
      run.status !== 'analyzing'
    ) {
      return 'skipped';
    }
    // A job of a superseded acceptance belongs to nobody: a newer flow owns
    // the run.
    if ((run.ai_pause_seq ?? 0) !== data.pause_seq) return 'skipped';
    const consent = run.ai_consent;
    if (!hasRegisteredAiConsent(consent)) {
      // Unreachable through the dispatcher (it only queues with an
      // acceptance). If the acceptance vanished anyway, the AI is never
      // called and the run does not hang in `analyzing` until the
      // reconciler: it ends `failed/analysis_infra` and the user retries.
      this.logger.warn(
        `[ImportAnalyzeAi] run=${data.public_id} without ai_consent: the AI is not called`,
      );
      const progress = markRunningFailed(
        Array.isArray(run.stage_progress)
          ? (run.stage_progress as StageProgress[])
          : initialImportStageProgress(),
        NO_CONSENT_MESSAGE,
      );
      if (await this.writer.fail(run, 'analysis_infra', progress)) {
        await this.publish(run, 'failed', progress);
      }
      return 'no_consent';
    }
    // A job of an acceptance that was replaced (re-accepted in the same
    // pause) belongs to nobody: the job of the new acceptance reads.
    if (consent.accepted_at !== data.accepted_at) return 'skipped';

    if (!(await this.slots.acquire(data.store_id, data.public_id))) {
      await job.moveToDelayed(Date.now() + IMPORT_ANALYZE_AI_SLOT_RETRY_MS, token);
      throw new DelayedError();
    }

    const controller = new AbortController();
    const cadence = new ImportProgressCadence();
    const isCancelled = async (): Promise<boolean> => {
      const current = await this.runs.findForWorker(run.id);
      return (
        !current ||
        current.status !== 'analyzing' ||
        current.revision !== run.revision
      );
    };
    let lastProgress: StageProgress[] = Array.isArray(run.stage_progress)
      ? (run.stage_progress as StageProgress[])
      : initialImportStageProgress();
    try {
      const result = await this.reader.read({
        run,
        consent,
        signal: controller.signal,
        // A newer revision (re-analysis, u2-04) stops this reading too: it
        // must not keep reading (and charging) nor write the new revision's
        // progress.
        isCancelled,
        // «Leyendo la página N de M» (§13.1): ETA by page, saved at most
        // every 5 s (at once on a new stage or source); the stream keeps the
        // author's screen live in between. Cancellation and a newer revision
        // are checked between batches (`isCancelled`) and, between writes,
        // at most every second.
        report: async (progress) => {
          const step = cadence.step(progress);
          lastProgress = step.progress;
          const saved = step.persist
            ? await this.writer.saveStageProgress(run, step.progress)
            : !(step.checkCancelled && (await isCancelled()));
          if (saved) await this.publish(run, 'analyzing', step.progress);
          return saved;
        },
      });
      if (result.outcome === 'paused') {
        // The reader already wrote the pause (`needs_input`, its stages):
        // the author's screen leaves «Leyendo» without waiting for polling.
        await this.progress.publishPersisted({
          public_id: run.public_id,
          store_id: run.store_id,
          revision: run.revision,
        });
        return 'paused';
      }
    } catch (error) {
      this.logger.error(
        `[ImportAnalyzeAi] run=${data.public_id} failed: ${(error as Error)?.message ?? error}`,
      );
      const progress = markRunningFailed(lastProgress, FAILED_MESSAGE);
      const failed = await this.writer.fail(run, 'analysis_infra', progress);
      if (!failed) return 'cancelled';
      await this.publish(run, 'failed', progress);
      throw new UnrecoverableError('IMPORT_AI_LANE_FAILED');
    } finally {
      if (!controller.signal.aborted) controller.abort();
      // §13.3: a cancelled run's job deletes its staging and the cancel key.
      await this.runs
        .confirmAnalysisStopped(run.id, data.public_id)
        .catch(() => false);
      await this.slots
        .release(data.store_id, data.public_id)
        .catch((error: unknown) =>
          this.logger.warn(
            `[ImportAnalyzeAi] run=${data.public_id} slot not released (${(error as Error)?.message ?? error}); it expires by TTL`,
          ),
        );
    }

    // Cancelled or superseded while reading: nothing goes back to the fast
    // lane (its pass would only be skipped).
    const current = await this.runs.findForWorker(run.id);
    if (!current || current.status !== 'analyzing') return 'cancelled';
    if (current.revision !== run.revision) return 'skipped';

    // The last pages read may still be held back by the 5-second cadence:
    // write them before handing back, so the backup polling is not behind.
    const pending = cadence.pending();
    if (pending) {
      await this.writer.saveStageProgress(run, pending).catch(() => false);
      cadence.flushed();
    }

    // Outside the reader's catch: a hiccup handing the tables back never
    // turns a finished (paid) reading into `failed` on the first error.
    if (await this.handBackWithRetry(data)) return 'read';
    const progress = markRunningFailed(lastProgress, FAILED_MESSAGE);
    const failed = await this.writer.fail(run, 'analysis_infra', progress);
    if (!failed) return 'cancelled';
    await this.publish(run, 'failed', progress);
    throw new UnrecoverableError('IMPORT_AI_LANE_HANDBACK_FAILED');
  }

  /**
   * `handBack` with `IMPORT_ANALYZE_AI_HANDBACK_ATTEMPTS` tries; the jobId is
   * deterministic, so a try that did reach Redis is deduplicated.
   */
  private async handBackWithRetry(data: ImportAnalyzeAiJobData): Promise<boolean> {
    for (let attempt = 1; attempt <= IMPORT_ANALYZE_AI_HANDBACK_ATTEMPTS; attempt++) {
      try {
        await this.handBack(data);
        return true;
      } catch (error) {
        this.logger.warn(
          `[ImportAnalyzeAi] run=${data.public_id} hand back ${attempt}/${IMPORT_ANALYZE_AI_HANDBACK_ATTEMPTS} failed: ${(error as Error)?.message ?? error}`,
        );
        if (attempt < IMPORT_ANALYZE_AI_HANDBACK_ATTEMPTS) {
          await new Promise((resolve) =>
            setTimeout(resolve, IMPORT_ANALYZE_AI_HANDBACK_RETRY_MS * attempt),
          );
        }
      }
    }
    return false;
  }

  /** Stages 4–7 go back to the fast lane with the same tenant snapshot. */
  private async handBack(data: ImportAnalyzeAiJobData): Promise<void> {
    const next: ImportAnalyzeJobData = {
      run_id: data.run_id,
      public_id: data.public_id,
      store_id: data.store_id,
      organization_id: data.organization_id,
      user_id: data.user_id,
      roles: data.roles,
      permissions: data.permissions,
      request_id: data.request_id,
      revision: data.revision,
      enqueued_at: new Date().toISOString(),
      phase: 'after_ai',
    };
    await this.fastLane.add(
      IMPORT_ANALYZE_JOB_NAME,
      withJobOrigin(next, 'job:importador/carril-ia', data.user_id),
      {
        jobId: importAnalyzeAfterAiJobId(
          data.public_id,
          data.revision,
          data.pause_seq,
          data.accepted_at,
        ),
        attempts: 1,
        removeOnComplete: { age: IMPORT_ANALYZE_JOB_RETENTION_SECONDS },
        removeOnFail: { age: IMPORT_ANALYZE_JOB_RETENTION_SECONDS },
      },
    );
  }

  /** `import.progress` only to the user that started the run. */
  private async publish(
    run: ImportRunRow,
    status: ImportRunStatus,
    progress: StageProgress[],
  ): Promise<boolean> {
    // The publisher reads the run by store + public_id and sends to ITS
    // author, only while the run is still at this job's revision (a
    // superseded job says nothing); it never throws.
    return this.progress.publish(
      { public_id: run.public_id, store_id: run.store_id, revision: run.revision },
      status,
      progress.length > 0 ? progress : initialImportStageProgress(),
    );
  }
}
