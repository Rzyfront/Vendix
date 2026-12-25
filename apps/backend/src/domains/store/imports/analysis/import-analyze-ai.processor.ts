import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import { DelayedError, Job, Queue, UnrecoverableError } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { withJobOrigin } from '@common/queue/job-origin';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import {
  IMPORT_ANALYZE_AI_QUEUE,
  IMPORT_ANALYZE_QUEUE,
  importAiResumeJobId,
  type ImportAiConsent,
  type ImportRunStatus,
  type StageProgress,
} from '../contracts/imports-contract';
import { ImportProgressPublisher } from '../progress/import-progress.publisher';
import { ImportProgressCadence } from '../progress/import-progress.cadence';
import { initialImportStageProgress } from '../runs/import-run-state';
import type { ImportRunRow } from '../runs/import-run.view';
import { ImportRunsService } from '../runs/import-runs.service';
import { hasRegisteredAiConsent } from './ai-consent';
import { AiPauseService, type ImportAiResumeBegin } from './ai-pause.service';
import { ImportAiLaneSlotsService } from './import-ai-lane-slots.service';
import { ImportAiLaneReader } from './import-ai-lane-reader';
import { ImportRereadRescueService } from './import-reread-rescue.service';
import { ImportAnalysisRunWriter } from './import-analysis-run.writer';
import { IMPORT_AI_READING_FAILED_MESSAGE, markRunningFailed } from './import-analysis-progress';
import {
  IMPORT_ANALYZE_AI_CHAIN_DELAY_MS,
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

const NO_CONSENT_MESSAGE =
  'No encontramos tu permiso para leer con IA. Intenta de nuevo.';

/** Stage text while the store's two AI readers are busy (§8.4 «En cola»). */
const QUEUED_MESSAGE = 'En cola';

/**
 * A failure of the database or Redis outside the reading itself repeats the
 * same job after 30 s, at most this many times (5 min in all; u4-08) since
 * the reading last saved a batch (u5-21).
 */
export const IMPORT_ANALYZE_AI_INFRA_RETRIES = 10;
export const IMPORT_ANALYZE_AI_INFRA_RETRY_MS = 30_000;

type AiLaneJobData = ImportAnalyzeAiJobData & {
  /** Retries of {@link IMPORT_ANALYZE_AI_INFRA_RETRIES} already used. */
  infra_retries?: number;
  /** The reader failed and the run could not be closed: this job only closes it. */
  close_only?: true;
};

/** The reader failed and so did the write that closes the run (u5-21). */
class ReadingNotClosedError extends Error {}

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
 * - Deadline (u4-05, §8.5): past `IMPORT_LIMITS.aiJobChainAfterMs` (15 min)
 *   the reading stops at the next batch boundary, never in the middle of a
 *   read (every saved batch keeps its pages out of `pages_pending`), and the
 *   SAME job chains itself with `moveToDelayed`; it never ends `failed` by
 *   the deadline while accepted pages remain, and no batch is paid twice.
 * - Deferred resume (`resume_at_reset`, `read_at_reset`; u4-05, §8.5.1):
 *   before reading, `AiPauseService.beginResume` checks the run and its
 *   sources and passes the barrier on `ai_pause_seq`; a resume that cannot
 *   read never calls the AI and leaves `ai_consent.resume_error`, and one
 *   that meets another change of the run being written waits 30 s (§7.6).
 * - Failures around the reading (u4-08): a database or Redis error before the
 *   barrier, or before / after the reader, repeats this same job (nothing is
 *   paid twice: it reads only `pages_pending`). A reader that fails while the
 *   run cannot be closed either is not repeated: the job only closes it, and
 *   a batch in flight, which may be paid, asks for permission again (u5-21).
 *   When the retries or the job
 *   itself cannot go on, a pause keeps `ai_consent.resume_error` and a run
 *   already `analyzing` ends `failed/analysis_infra`: never `analyzing`
 *   without a reader. A worker that dies is covered by
 *   `AiPauseService.sweepOrphans`.
 * - Reread (`data.reread`, u4-06): any of those ends goes through
 *   {@link rescueReread} instead, so the import is never `failed` by it.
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
    /** u4-05: the resume barrier of the deferred jobs (`data.resume`). */
    @Optional() private readonly pauses?: AiPauseService,
    /** u4-06: a reread that cannot go on returns to its preview. */
    @Optional() private readonly rereads?: ImportRereadRescueService,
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
      async () => {
        const deferred = data.resume === 'at_reset';
        const begun = await this.beginDeferredResume(job, token);
        if (typeof begun === 'string') return { outcome: begun };
        if (begun.close_only) return { outcome: await this.closeReading(job, token, begun) };
        const attempt = { advanced: false };
        try {
          return { outcome: await this.read(job, token, begun, deferred, attempt) };
        } catch (error) {
          // The delay of this same job, or an end `read` already wrote.
          if (error instanceof DelayedError || error instanceof UnrecoverableError) throw error;
          if (error instanceof ReadingNotClosedError) {
            return this.retryClose(job, token, { ...begun, close_only: true, infra_retries: 0 }, error);
          }
          return this.retryRead(job, token, attempt.advanced ? { ...begun, infra_retries: 0 } : begun, error);
        }
      },
    );
  }

  /**
   * A deferred resume (`data.resume`) passes the barrier of its pause before
   * anything else (§8.5.1): only the job that moved the run to `analyzing`
   * reads, with the run's current revision and acceptance. Other jobs read
   * with their own data.
   */
  private async beginDeferredResume(
    job: Job<ImportAnalyzeAiJobData>,
    token?: string,
  ): Promise<AiLaneJobData | ImportAnalyzeAiOutcome> {
    const { resume, infra_retries, ...rest } = job.data as AiLaneJobData;
    if (resume !== 'at_reset') return job.data;
    if (!this.pauses) {
      this.logger.error(
        `[ImportAnalyzeAi] run=${rest.public_id} deferred resume without AiPauseService: the AI is not called`,
      );
      return 'skipped';
    }
    const retries = infra_retries ?? 0;
    let begun: ImportAiResumeBegin;
    try {
      begun = await this.pauses.beginResume({
        run_id: rest.run_id,
        pause_seq: rest.pause_seq,
        job_id: job.id ?? importAiResumeJobId(rest.public_id, rest.pause_seq),
        // An earlier try may have moved the run without hearing the answer.
        retry: retries > 0,
      });
    } catch (error) {
      const reason = (error as Error)?.message ?? String(error);
      this.logger.warn(
        `[ImportAnalyzeAi] run=${rest.public_id} resume not started (${retries}/${IMPORT_ANALYZE_AI_INFRA_RETRIES}): ${reason}`,
      );
      if (retries >= IMPORT_ANALYZE_AI_INFRA_RETRIES) return this.giveUpResume(this.pauses, rest);
      // Nothing was read: the barrier is asked again. A count that cannot be
      // saved does not stop the retry (Redis must be back to run it).
      await job
        .updateData({ ...job.data, infra_retries: retries + 1 } as AiLaneJobData)
        .catch(() => undefined);
      return this.delayResume(job, token, this.pauses, rest, IMPORT_ANALYZE_AI_INFRA_RETRY_MS);
    }
    if (begun.outcome === 'lost') return 'skipped';
    if (begun.outcome === 'busy') {
      // Another change of the run is being written (§7.6): this job waits
      // like a run without a reading slot, then passes the barrier — or
      // loses it, if that change left the pause («Continuar con lo leído»).
      return this.delayResume(job, token, this.pauses, rest, IMPORT_ANALYZE_AI_SLOT_RETRY_MS);
    }
    const ref = { public_id: rest.public_id, store_id: rest.store_id };
    if (begun.outcome === 'refused') {
      // The card says why at once («Ya no podemos leer el resto…»).
      await this.progress.publishPersisted(ref);
      return 'resume_refused';
    }
    const data: ImportAnalyzeAiJobData = {
      ...rest,
      revision: begun.revision,
      accepted_at: begun.accepted_at,
      enqueued_at: new Date().toISOString(),
    };
    // A continuation of this job (slot wait, 15-minute chain) reads with
    // these values and without the barrier. If this write fails, `postpone`
    // writes them again before the job is delayed.
    await job.updateData(data).catch((error: unknown) =>
      this.logger.warn(
        `[ImportAnalyzeAi] run=${rest.public_id} resume data not saved (${(error as Error)?.message ?? error})`,
      ),
    );
    await this.progress.publishPersisted({ ...ref, revision: begun.revision });
    return data;
  }

  /** Delays a resume that has not passed its barrier; the run keeps its pause. */
  private async delayResume(
    job: Job<ImportAnalyzeAiJobData>,
    token: string | undefined,
    pauses: AiPauseService,
    data: ImportAnalyzeAiJobData,
    delayMs: number,
  ): Promise<ImportAnalyzeAiOutcome> {
    try {
      await job.moveToDelayed(Date.now() + delayMs, token);
    } catch (error) {
      this.logger.error(
        `[ImportAnalyzeAi] run=${data.public_id} resume not delayed: ${(error as Error)?.message ?? error}`,
      );
      return this.giveUpResume(pauses, data);
    }
    throw new DelayedError();
  }

  /**
   * The scheduled resume cannot start: the pause says so (`resume_error`) and
   * the person resumes by hand. If not even that can be written the job
   * fails and `AiPauseService.sweepOrphans` writes it later.
   */
  private async giveUpResume(
    pauses: AiPauseService,
    data: ImportAnalyzeAiJobData,
  ): Promise<ImportAnalyzeAiOutcome> {
    if (!(await pauses.failScheduledResume({ run_id: data.run_id, pause_seq: data.pause_seq }))) {
      return 'skipped';
    }
    await this.progress.publishPersisted({ public_id: data.public_id, store_id: data.store_id });
    return 'resume_refused';
  }

  /**
   * An error around the reading (loading the run, the store's slot, the last
   * check before handing back), not of the reader: the same job runs again
   * and asks only for the pages still pending.
   */
  private async retryRead(
    job: Job<ImportAnalyzeAiJobData>,
    token: string | undefined,
    data: AiLaneJobData,
    error: unknown,
  ): Promise<never> {
    const retries = data.infra_retries ?? 0;
    this.logger.warn(
      `[ImportAnalyzeAi] run=${data.public_id} interrupted (${retries}/${IMPORT_ANALYZE_AI_INFRA_RETRIES}): ${(error as Error)?.message ?? error}`,
    );
    if (retries >= IMPORT_ANALYZE_AI_INFRA_RETRIES) {
      await this.failInfra(data);
      throw new UnrecoverableError('IMPORT_AI_LANE_FAILED');
    }
    const next: AiLaneJobData = { ...data, infra_retries: retries + 1 };
    return this.postpone(job, token, next, next, IMPORT_ANALYZE_AI_INFRA_RETRY_MS);
  }

  /** Runs this job again in 30 s only to close the run. Never reads nor fails the run here. */
  private async retryClose(
    job: Job<ImportAnalyzeAiJobData>,
    token: string | undefined,
    data: AiLaneJobData,
    error: unknown,
  ): Promise<never> {
    const retries = data.infra_retries ?? 0;
    this.logger.warn(
      `[ImportAnalyzeAi] run=${data.public_id} not closed (${retries}/${IMPORT_ANALYZE_AI_INFRA_RETRIES}): ${(error as Error)?.message ?? error}`,
    );
    let delayed = false;
    if (retries < IMPORT_ANALYZE_AI_INFRA_RETRIES) {
      try {
        await job.updateData({ ...data, infra_retries: retries + 1 } as AiLaneJobData);
        await job.moveToDelayed(Date.now() + IMPORT_ANALYZE_AI_INFRA_RETRY_MS, token);
        delayed = true;
      } catch (redisError) {
        this.logger.error(
          `[ImportAnalyzeAi] run=${data.public_id} close not delayed: ${(redisError as Error)?.message ?? redisError}`,
        );
      }
    }
    if (delayed) throw new DelayedError();
    // The job ends `failed`: `AiPauseService.sweepOrphans` closes the run.
    throw new UnrecoverableError('IMPORT_AI_LANE_NOT_CLOSED');
  }

  /**
   * End of a reading whose reader failed (`close_only`): with a batch in
   * flight the person is asked again for what is left, as the sweep does;
   * otherwise `failed/analysis_infra`. The AI is not called.
   */
  private async closeReading(
    job: Job<ImportAnalyzeAiJobData>,
    token: string | undefined,
    data: AiLaneJobData,
  ): Promise<ImportAnalyzeAiOutcome> {
    let failed: boolean;
    try {
      if (await this.pauses?.askAgain(data)) return 'paused';
      failed = await this.closeFailed(data);
    } catch (error) {
      return this.retryClose(job, token, data, error);
    }
    if (failed) throw new UnrecoverableError('IMPORT_AI_LANE_FAILED');
    // Someone else moved it, or an earlier close was saved without an answer.
    await this.progress.publishPersisted({ public_id: data.public_id, store_id: data.store_id });
    return 'cancelled';
  }

  private async read(
    job: Job<ImportAnalyzeAiJobData>,
    token: string | undefined,
    data: AiLaneJobData,
    /** This job just passed the barrier of a deferred resume. */
    resumed: boolean,
    /** `advanced`: this pass saved at least one batch. */
    attempt: { advanced: boolean },
  ): Promise<ImportAnalyzeAiOutcome> {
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
    // A reread (u4-06) carries its own acceptance in its batches, which the
    // dispatcher checked and the reader reads.
    if (!data.reread && !hasRegisteredAiConsent(consent)) {
      // Unreachable through the dispatcher (it only queues with an
      // acceptance). If the acceptance vanished anyway, the AI is never
      // called and the run does not hang in `analyzing` until its
      // draft expires: it ends `failed/analysis_infra` and the user retries.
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
    if (!data.reread && (consent as ImportAiConsent).accepted_at !== data.accepted_at) return 'skipped';

    if (!(await this.slots.acquire(data.store_id, data.public_id))) {
      // Two runs of this store are reading (§8.4): this one waits its turn
      // and its screen says so («En cola»), never `failed`.
      await this.markQueued(run);
      return this.postpone(job, token, data, resumed ? data : null, IMPORT_ANALYZE_AI_SLOT_RETRY_MS);
    }

    const controller = new AbortController();
    // §8.5 deadline: past 15 minutes the reading stops between batches and
    // this same job chains itself (below), with its slot given back. The
    // signal is aborted at the next report (one follows every saved batch) or
    // at the next check between batches (batches that fail report nothing),
    // never in the middle of a read: a Word file being parsed with an aborted
    // signal would fail its source.
    let deadlineReached = false;
    const deadline = setTimeout(() => {
      deadlineReached = true;
    }, IMPORT_LIMITS.aiJobChainAfterMs);
    deadline.unref?.();
    const stopAtDeadline = (): void => {
      if (deadlineReached && !controller.signal.aborted) controller.abort();
    };
    let chain = false;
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
    let reports = 0;
    let answered = false;
    try {
      const result = await this.reader.read({
        run,
        consent: data.reread ? null : (consent as ImportAiConsent),
        ...(data.reread ? { reread: { accepted_at: data.accepted_at } } : {}),
        signal: controller.signal,
        // A newer revision (re-analysis, u2-04) stops this reading too: it
        // must not keep reading (and charging) nor write the new revision's
        // progress.
        isCancelled: async () => {
          const cancelled = await isCancelled();
          if (!cancelled) stopAtDeadline();
          return cancelled;
        },
        // «Leyendo la página N de M» (§13.1): ETA by page, saved at most
        // every 5 s (at once on a new stage or source); the stream keeps the
        // author's screen live in between. Cancellation and a newer revision
        // are checked between batches (`isCancelled`) and, between writes,
        // at most every second.
        report: async (progress) => {
          // The first report opens the stage; each later one follows a saved batch.
          reports += 1;
          if (reports > 1) attempt.advanced = true;
          const step = cadence.step(progress);
          lastProgress = step.progress;
          const saved = step.persist
            ? await this.writer.saveStageProgress(run, step.progress)
            : !(step.checkCancelled && (await isCancelled()));
          if (saved) await this.publish(run, 'analyzing', step.progress);
          stopAtDeadline();
          return saved;
        },
      });
      answered = true;
      if (result.outcome === 'paused' && deadlineReached) {
        // Stopped by the deadline, not by a pause: the run is still reading.
        const current = (await this.runs.findForWorker(run.id)) as AiLaneRunRow | null;
        chain =
          !!current &&
          current.status === 'analyzing' &&
          current.revision === run.revision &&
          (current.ai_pause_seq ?? 0) === data.pause_seq;
      }
      if (result.outcome === 'paused' && !chain) {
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
      // The reader had finished: the error is around it (`retryRead`).
      if (answered) throw error;
      const reason = (error as Error)?.message ?? String(error);
      this.logger.error(`[ImportAnalyzeAi] run=${data.public_id} failed: ${reason}`);
      if (data.reread) {
        if ((await this.rescueReread(data)) === false) return 'cancelled';
        throw new UnrecoverableError('IMPORT_AI_LANE_FAILED');
      }
      const progress = markRunningFailed(lastProgress, IMPORT_AI_READING_FAILED_MESSAGE);
      let failed: boolean;
      try {
        failed = await this.writer.fail(run, 'analysis_infra', progress);
      } catch {
        throw new ReadingNotClosedError(reason);
      }
      if (!failed) return 'cancelled';
      await this.publish(run, 'failed', progress);
      throw new UnrecoverableError('IMPORT_AI_LANE_FAILED');
    } finally {
      clearTimeout(deadline);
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

    if (chain) {
      // The pages read are saved batch by batch (`pages_done`,
      // `pages_pending`); the chained pass reads only what is left, with a
      // fresh deadline and the same acceptance (no batch is paid twice).
      await this.flushProgress(run, cadence);
      this.logger.log(
        `[ImportAnalyzeAi] run=${data.public_id} reached ${IMPORT_LIMITS.aiJobChainAfterMs / 60_000} min: chained`,
      );
      const next: AiLaneJobData = attempt.advanced ? { ...data, infra_retries: 0 } : data;
      const save = resumed || next.infra_retries !== data.infra_retries ? next : null;
      return this.postpone(job, token, next, save, IMPORT_ANALYZE_AI_CHAIN_DELAY_MS);
    }

    // Cancelled or superseded while reading: nothing goes back to the fast
    // lane (its pass would only be skipped).
    const current = await this.runs.findForWorker(run.id);
    if (!current || current.status !== 'analyzing') return 'cancelled';
    if (current.revision !== run.revision) return 'skipped';

    // The last pages read may still be held back by the 5-second cadence:
    // write them before handing back, so the backup polling is not behind.
    await this.flushProgress(run, cadence);

    // Outside the reader's catch: a hiccup handing the tables back never
    // turns a finished (paid) reading into `failed` on the first error.
    if (await this.handBackWithRetry(data)) return 'read';
    if (data.reread) {
      if ((await this.rescueReread(data)) === false) return 'cancelled';
      throw new UnrecoverableError('IMPORT_AI_LANE_HANDBACK_FAILED');
    }
    const progress = markRunningFailed(lastProgress, IMPORT_AI_READING_FAILED_MESSAGE);
    const failed = await this.writer.fail(run, 'analysis_infra', progress);
    if (!failed) return 'cancelled';
    await this.publish(run, 'failed', progress);
    throw new UnrecoverableError('IMPORT_AI_LANE_HANDBACK_FAILED');
  }

  /**
   * Delays this same job. `save` is the data its next run needs: after a
   * deferred resume it must no longer carry the flag (the barrier admits each
   * pause once, so a continuation still flagged would be skipped and the run
   * would stay `analyzing` without a reader). If the data cannot be saved or
   * the job cannot be delayed, the run ends `failed/analysis_infra`, never
   * stuck.
   */
  private async postpone(
    job: Job<ImportAnalyzeAiJobData>,
    token: string | undefined,
    data: ImportAnalyzeAiJobData,
    save: ImportAnalyzeAiJobData | null,
    delayMs: number,
  ): Promise<never> {
    try {
      if (save) await job.updateData(save);
      await job.moveToDelayed(Date.now() + delayMs, token);
    } catch (error) {
      this.logger.error(
        `[ImportAnalyzeAi] run=${data.public_id} continuation not saved: ${(error as Error)?.message ?? error}`,
      );
      await this.failInfra(data);
      throw new UnrecoverableError('IMPORT_AI_LANE_NOT_CHAINED');
    }
    throw new DelayedError();
  }

  /**
   * {@link closeFailed} that never throws: a run that cannot be written now
   * is left to `AiPauseService.sweepOrphans`. A reread is rescued: its
   * preview was already usable.
   */
  private async failInfra(data: ImportAnalyzeAiJobData): Promise<void> {
    if (data.reread) {
      await this.rescueReread(data);
      return;
    }
    try {
      await this.closeFailed(data);
    } catch (error) {
      this.logger.error(
        `[ImportAnalyzeAi] run=${data.public_id} not closed: ${(error as Error)?.message ?? error}`,
      );
    }
  }

  /**
   * The reread this job owns goes back to its preview (u4-06). `false`: the
   * run is no longer this job's. Never throws: `null` leaves it to
   * `AiPauseService.sweepOrphans`.
   */
  private async rescueReread(data: ImportAnalyzeAiJobData): Promise<boolean | null> {
    try {
      if (!this.rereads) throw new Error('ImportRereadRescueService no disponible');
      const moved = await this.rereads.rescue(
        { id: data.run_id, store_id: data.store_id, revision: data.revision, ai_pause_seq: data.pause_seq },
        { accepted_at: data.accepted_at },
      );
      if (moved) {
        await this.progress.publishPersisted({
          public_id: data.public_id,
          store_id: data.store_id,
          revision: data.revision,
        });
      }
      return moved;
    } catch (error) {
      this.logger.error(
        `[ImportAnalyzeAi] run=${data.public_id} reread not rescued: ${(error as Error)?.message ?? error}`,
      );
      return null;
    }
  }

  /**
   * `analyzing → failed/analysis_infra` of the reading this job owns (its
   * revision, pause and acceptance). `false`: it is no longer its reading.
   */
  private async closeFailed(data: ImportAnalyzeAiJobData): Promise<boolean> {
    const run = (await this.runs.findForWorker(data.run_id)) as AiLaneRunRow | null;
    if (
      !run ||
      run.status !== 'analyzing' ||
      run.revision !== data.revision ||
      (run.ai_pause_seq ?? 0) !== data.pause_seq ||
      !hasRegisteredAiConsent(run.ai_consent) ||
      run.ai_consent.accepted_at !== data.accepted_at
    ) {
      return false;
    }
    const progress = markRunningFailed(
      Array.isArray(run.stage_progress)
        ? (run.stage_progress as StageProgress[])
        : initialImportStageProgress(),
      IMPORT_AI_READING_FAILED_MESSAGE,
    );
    if (!(await this.writer.fail(run, 'analysis_infra', progress))) return false;
    await this.publish(run, 'failed', progress);
    return true;
  }

  /** The last pages read may still be held back by the 5-second cadence. */
  private async flushProgress(run: ImportRunRow, cadence: ImportProgressCadence): Promise<void> {
    const pending = cadence.pending();
    if (!pending) return;
    await this.writer.saveStageProgress(run, pending).catch(() => false);
    cadence.flushed();
  }

  /**
   * «En cola» (§8.4): the AI reading stage waits (`pending`, no ETA), keeping
   * its counters; the author's screen shows it at once. Never throws.
   */
  private async markQueued(run: ImportRunRow): Promise<void> {
    try {
      const stages = Array.isArray(run.stage_progress)
        ? (run.stage_progress as StageProgress[])
        : initialImportStageProgress();
      const previous = stages.find((s) => s.stage === 'reading' && s.unit === 'pages');
      const reading: StageProgress = {
        ...(previous ?? { done: 0, total: null }),
        stage: 'reading',
        phase: 'analysis',
        status: 'pending',
        unit: 'pages',
        eta_seconds: null,
        slow: false,
        message: QUEUED_MESSAGE,
      };
      const progress = [reading, ...stages.filter((s) => s.stage !== 'reading')];
      if (await this.writer.saveStageProgress(run, progress)) {
        await this.publish(run, 'analyzing', progress);
      }
    } catch (error) {
      this.logger.warn(
        `[ImportAnalyzeAi] run=${run.public_id} queued mark not saved: ${(error as Error)?.message ?? error}`,
      );
    }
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
