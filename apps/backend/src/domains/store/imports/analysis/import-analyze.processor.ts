import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import { DelayedError, Job, UnrecoverableError } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import {
  IMPORT_ANALYZE_QUEUE,
  type ImportAiEstimate,
  type ImportRunFailureCode,
  type ImportRunStatus,
  type StageProgress,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { ImportRunLimitsService } from '../runs/import-run-limits.service';
import { ImportRunsService } from '../runs/import-runs.service';
import { initialImportStageProgress } from '../runs/import-run-state';
import type { ImportRunRow } from '../runs/import-run.view';
import { ImportProgressCadence } from '../progress/import-progress.cadence';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import {
  ImportAnalysisCancelledError,
  ImportAnalysisPipeline,
  ImportAnalysisStorageError,
  ImportAnalysisUnreadableError,
  type ImportAnalysisResult,
} from './import-analysis-pipeline';
import { AiEstimatePort } from './ai-estimate.port';
import { hasRegisteredAiConsent, isAiConsentAcceptedBefore } from './ai-consent';
import { ImportRereadRescueService, rereadMarkOf } from './import-reread-rescue.service';
import { ImportAnalysisRunWriter } from './import-analysis-run.writer';
import { markRunningFailed } from './import-analysis-progress';
import {
  IMPORT_ANALYZE_ESTIMATE_TIMEOUT_MS,
  IMPORT_ANALYZE_MAX_SLOT_WAIT_MS,
  IMPORT_ANALYZE_SLOT_RETRY_MS,
  IMPORT_ANALYZE_STORAGE_RETRIES,
  IMPORT_ANALYZE_STORAGE_RETRY_MS,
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

/** The fast lane reads the consent too (full row from `findForWorker`). */
type AiAwareRunRow = ImportRunRow & { ai_consent?: unknown };

class ImportAnalysisTimeoutError extends Error {
  constructor() {
    super('IMPORT_ANALYSIS_TIMEOUT');
    this.name = 'ImportAnalysisTimeoutError';
  }
}

/**
 * Worker of the fast lane `import-analyze` (§3.2): E0–E2 and stages 4–7,
 * never AI. Its sibling `import-analyze-ai` (`ImportAnalyzeAiProcessor`) is a
 * separate queue and worker, so a store's scanned PDFs never hold another
 * store's spreadsheet.
 *
 * Lane decision (§7.2 «Regla de consentimiento»): when E0–E2 find mandatory
 * L work the run ends in `needs_input/ai_consent` with the estimate of
 * `AiEstimatePort` (u4-04; «sin estimado» until then) stored as the pending
 * `ai_consent = { estimate }` (§8.3) — never an acceptance: `accepted_by` /
 * `accepted_at` are written only by `POST …/ai-read`. `import_runs.ai_estimate`
 * is the classifier's K estimate and is not touched here. This worker never
 * enqueues the AI lane and never touches the store's AI pool. A job with
 * `phase: 'after_ai'` takes the AI lane's tables back (stages 4–7 only).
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
 * after which the run is `failed` with what was reached visible. When S3 does
 * not answer the job is delayed too, `IMPORT_ANALYZE_STORAGE_RETRIES` times,
 * with the run still `analyzing`; only then it fails.
 * `VENDIX_PROCESS_ROLE=api` leaves this worker dormant (main.ts).
 *
 * Progress (§13.1, S6): every report gets its ETA from `ImportProgressCadence`,
 * is saved at most every 5 s (at once on a new stage) and is published as
 * `import.progress` ONLY to the user that started the run (`run.user_id`,
 * read from the run by the publisher), never to the store broadcast.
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
    private readonly writer: ImportAnalysisRunWriter,
    private readonly estimates: AiEstimatePort,
    /** u4-06: the pass that closes a reread never ends its import in `failed`. */
    @Optional() private readonly rereads?: ImportRereadRescueService,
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
    const phase = data.phase ?? 'initial';
    const run = await this.runs.findForWorker(data.run_id);
    const consent = (run as AiAwareRunRow | null)?.ai_consent ?? null;
    // The stored consent belongs to an earlier analysis (or is only a pending
    // estimate): this initial pass may replace it with its own result.
    const consentReplaceable =
      !hasRegisteredAiConsent(consent) ||
      isAiConsentAcceptedBefore(consent, data.enqueued_at);
    const startable =
      phase === 'after_ai'
        ? run?.status === 'analyzing'
        : run?.status === 'uploaded' ||
          // A redelivered first pass whose acceptance arrived AFTER it was
          // enqueued (the AI lane reads for this analysis) must not reset the
          // run to `needs_input/ai_consent`. A re-analysis enqueued after an
          // old acceptance (u2-04: `ready → analyzing`, revision + 1) runs.
          (run?.status === 'analyzing' && consentReplaceable);
    if (
      !run ||
      run.public_id !== data.public_id ||
      run.revision !== data.revision ||
      !startable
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
      // The pass after a (paid) AI reading never gives up waiting for a
      // slot: failing it would throw the reading away. Slots expire by TTL,
      // so the wait always ends.
      if (
        phase !== 'after_ai' &&
        Number.isFinite(waited) &&
        waited > IMPORT_ANALYZE_MAX_SLOT_WAIT_MS
      ) {
        await this.fail(
          run,
          initialImportStageProgress(),
          SLOT_WAIT_MESSAGE,
          'analysis_infra',
        );
        throw new UnrecoverableError('IMPORT_ANALYSIS_SLOT_WAIT_EXCEEDED');
      }
      await job.moveToDelayed(Date.now() + IMPORT_ANALYZE_SLOT_RETRY_MS, token);
      throw new DelayedError();
    }

    let lastProgress: StageProgress[] = Array.isArray(run.stage_progress)
      ? (run.stage_progress as StageProgress[])
      : initialImportStageProgress();
    const controller = new AbortController();
    const cadence = new ImportProgressCadence();
    let timer: NodeJS.Timeout | undefined;
    const isCancelled = async (): Promise<boolean> => {
      const current = await this.runs.findForWorker(run.id);
      return !current || current.status !== 'analyzing';
    };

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
      // Once the race is decided (e.g. while asking the AI estimate) a late
      // timeout must not become an unhandled rejection.
      timeout.catch(() => undefined);

      const analysis = this.pipeline.analyze({
        run,
        phase,
        signal: controller.signal,
        isCancelled,
        report: async (progress) => {
          const step = cadence.step(progress);
          lastProgress = step.progress;
          // Between writes (§13.1: every 5 s) the stream keeps the screen
          // live; a cancellation is still noticed within ~1 s (the write
          // used to be that check).
          const saved = step.persist
            ? await this.runs.saveStageProgress(run.id, 'analyzing', step.progress)
            : !(step.checkCancelled && (await isCancelled()));
          if (saved) await this.publish(run, 'analyzing', step.progress);
          return saved;
        },
      });
      // After a timeout the pipeline keeps unwinding on the aborted signal;
      // its late rejection must not become an unhandled rejection.
      analysis.catch(() => undefined);
      const result = await Promise.race([analysis, timeout]);

      const finalProgress = cadence.estimate(result.stage_progress);
      const pendingEstimate = await this.estimateIfConsentNeeded(run, result);
      const needsAiReading =
        result.status === 'needs_input' && result.needs_input_reason === 'ai_consent';
      const finished = await this.writer.finish(
        run,
        { ...result, stage_progress: finalProgress },
        {
          // `ai_unavailable` never reads with AI: the run stays in the fast lane.
          lane: phase === 'after_ai' || needsAiReading ? 'ai' : 'fast',
          pending_estimate: pendingEstimate,
          // Only an initial pass owns the consent it found: a stale pending
          // estimate or an acceptance of an earlier analysis gives way to
          // this pass's estimate (or to NULL, «sin estimado»).
          ...(phase === 'initial' &&
            consentReplaceable && { replace_consent: { observed: consent } }),
        },
      );
      if (!finished) {
        // A newer revision took the run over (re-analysis): its own job
        // reports; this superseded one leaves without a word. On cancel the
        // run already left `analyzing` (CAS would write 0 rows) and a
        // cancelled row is not mutated (same as the AI lane).
        const current = await this.runs.findForWorker(run.id);
        if (current && current.revision !== run.revision) return 'skipped';
        await this.publish(run, 'cancelled', lastProgress);
        return 'cancelled';
      }
      await this.publish(run, result.status, finalProgress);
      return 'analyzed';
    } catch (error) {
      if (error instanceof ImportAnalysisCancelledError) {
        // Run already left `analyzing`: do not flush `cadence.pending()` onto
        // a cancelled row; only notify the author with the last known progress.
        await this.publish(run, 'cancelled', lastProgress);
        return 'cancelled';
      }
      if (error instanceof ImportAnalysisUnreadableError) {
        const failed = await this.fail(
          run,
          lastProgress,
          error.userMessage,
          'file_unreadable',
        );
        if (!failed) return 'cancelled';
        throw new UnrecoverableError('IMPORT_ANALYSIS_FILE_UNREADABLE');
      }
      if (error instanceof ImportAnalysisTimeoutError) {
        this.logger.warn(`[ImportAnalyze] run=${data.public_id} timed out`);
        const failed = await this.fail(
          run,
          lastProgress,
          TIMEOUT_MESSAGE,
          'analysis_infra',
        );
        if (!failed) return 'cancelled';
        throw new UnrecoverableError('IMPORT_ANALYSIS_TIMEOUT');
      }
      const retries = data.storage_retries ?? 0;
      if (error instanceof ImportAnalysisStorageError && retries < IMPORT_ANALYZE_STORAGE_RETRIES) {
        this.logger.warn(`[ImportAnalyze] run=${data.public_id} waits for S3 (retry ${retries + 1}): ${error.message}`);
        await job.updateData({ ...data, storage_retries: retries + 1 });
        await job.moveToDelayed(Date.now() + IMPORT_ANALYZE_STORAGE_RETRY_MS * (retries + 1), token);
        throw new DelayedError();
      }
      this.logger.error(
        `[ImportAnalyze] run=${data.public_id} failed: ${(error as Error)?.message ?? error}`,
      );
      const failed = await this.fail(
        run,
        lastProgress,
        FAILED_MESSAGE,
        'analysis_infra',
      );
      if (!failed) return 'cancelled';
      throw new UnrecoverableError('IMPORT_ANALYSIS_FAILED');
    } finally {
      if (timer) clearTimeout(timer);
      if (!controller.signal.aborted) controller.abort();
      // §13.3: a cancelled run's job deletes its staging and the cancel key.
      await this.runs
        .confirmAnalysisStopped(run.id, data.public_id)
        .catch(() => false);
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
   * The estimate of the mandatory L work, asked ONCE when the run enters
   * `needs_input/ai_consent` (§7.2 E2e). `null` = «sin estimado» (no
   * estimator yet, it failed or it took longer than
   * `IMPORT_ANALYZE_ESTIMATE_TIMEOUT_MS`: the card still lets the person
   * decide). The store's analysis slot stays held while it waits, at most
   * `IMPORT_ANALYZE_ESTIMATE_TIMEOUT_MS` (30 s): a hung estimator never keeps
   * it longer. Reads only.
   */
  private async estimateIfConsentNeeded(
    run: ImportRunRow,
    result: ImportAnalysisResult,
  ): Promise<ImportAiEstimate | null> {
    if (result.status !== 'needs_input' || result.needs_input_reason !== 'ai_consent') {
      return null;
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      const estimate = this.estimates.estimate({
        run_id: run.id,
        public_id: run.public_id,
        store_id: run.store_id,
        work: result.ai_work,
      });
      estimate.catch(() => undefined);
      const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          this.logger.warn(
            `[ImportAnalyze] run=${run.public_id} AI estimate timed out: «sin estimado»`,
          );
          resolve(null);
        }, IMPORT_ANALYZE_ESTIMATE_TIMEOUT_MS);
      });
      return await Promise.race([estimate, timeout]);
    } catch (error) {
      this.logger.warn(
        `[ImportAnalyze] run=${run.public_id} AI estimate unavailable: ${(error as Error)?.message ?? error}`,
      );
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /**
   * Leaves the run `failed` with its closed `failure_code`, the progress
   * reached and the running stage marked failed with a Spanish explanation.
   * `false` if it was cancelled meanwhile. The pass after a reread (u4-06)
   * goes back to the preview the person already had, never to `failed`.
   */
  private async fail(
    run: ImportRunRow,
    progress: StageProgress[],
    message: string,
    failureCode: ImportRunFailureCode,
  ): Promise<boolean> {
    const reread = rereadMarkOf(run as AiAwareRunRow);
    if (reread && this.rereads) {
      const rescued = await this.rereads.rescue(
        { id: run.id, store_id: run.store_id, revision: run.revision, ai_pause_seq: reread.pause_seq },
        { accepted_at: reread.accepted_at },
      );
      if (rescued) {
        await this.progress.publishPersisted({ public_id: run.public_id, store_id: run.store_id, revision: run.revision });
      }
      return rescued;
    }
    const stageProgress = markRunningFailed(progress, message);
    const failed = await this.writer.fail(run, failureCode, stageProgress);
    if (failed) await this.publish(run, 'failed', stageProgress);
    return failed;
  }

  /**
   * `import.progress` to the user that started the run (never the store
   * subject). An empty progress (run created before any report) falls back to
   * the initial stages so the final status still reaches the user.
   */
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
