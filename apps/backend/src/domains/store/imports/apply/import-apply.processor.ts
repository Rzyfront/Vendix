import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger, Optional } from '@nestjs/common';
import { DelayedError, type Job } from 'bullmq';
import { RequestContextService } from '@common/context/request-context.service';
import { IMPORT_APPLY_QUEUE } from '../contracts/imports-contract';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import { ImportApplyRunner } from './import-apply.runner';
import { IMPORT_REVERT_JOB_NAME, type ImportRevertJobData } from '../revert/import-revert.service';
import { ImportRevertRunner, type ImportRevertOutcome } from '../revert/import-revert.runner';
import { ImportArchiveWriterService, type ImportArchiveOutcome } from '../archive/import-archive-writer.service';
import { ImportApplySignals } from './import-apply.ports';
import { IMPORT_ARCHIVE_JOB_NAME, IMPORT_ARCHIVE_SLICE_MS, IMPORT_ARCHIVE_YIELD_MS, type ImportArchiveJobData } from './import-archive-job';
import {
  IMPORT_APPLY_CHAIN_DEADLINE_MS,
  IMPORT_APPLY_CHAIN_DELAY_MS,
  IMPORT_APPLY_JOB_DEADLINE_MS,
  importApplyDeadline,
  IMPORT_APPLY_LOCK_DURATION_MS,
  IMPORT_APPLY_QUEUE_CONCURRENCY,
  type ImportApplyJobData,
  type ImportApplyOutcome,
} from './import-apply.types';

/**
 * Worker of `import-apply` (§3.2): the load (stage 9) of confirmed runs; the
 * undo of u3-13 shares the queue and the locks (jobs named
 * `IMPORT_REVERT_JOB_NAME` go to `ImportRevertRunner`, same snapshot, same
 * `queued` / `chained` handling), and so do the historical archives of u6-02
 * (`IMPORT_ARCHIVE_JOB_NAME`), without locks: they write no business data.
 *
 * - Tenant restored ONLY from the job snapshot with `runIsolated` — never
 *   `run` (§4.5; same pattern as `bulk-upload-jobs.processor.ts`).
 * - `maxStalledCount: 0`: a stalled job is never redelivered; the entrance
 *   barrier (`apply_job_id`) and the reconciler of u2-07 own that case.
 * - One load or undo per store: the store lock of C5, not the concurrency.
 * - `queued` (a lock is taken): `moveToDelayed` every 30 s with the attempt
 *   counted in the job data, cap `queuedMaxAttempts` (the runner decides).
 * - `chained` (55 min or SIGTERM, §3.2): the SAME job goes back to the queue
 *   with `moveToDelayed` (kind `chain`), keeping `apply_job_id` and the
 *   locks. It uses the worker's own connection, which `Worker.close()` keeps
 *   open until the active job settles, so a deploy never loses the chain
 *   (a separate `Queue.add` could hit a queue Nest already closed).
 * - `deadline_at` in the data of each job (§3.2): renewed whenever the job
 *   goes back to the queue; a delivery that starts later writes nothing.
 * `VENDIX_PROCESS_ROLE=api` leaves this worker dormant (main.ts).
 */
@Processor(IMPORT_APPLY_QUEUE, {
  concurrency: IMPORT_APPLY_QUEUE_CONCURRENCY,
  lockDuration: IMPORT_APPLY_LOCK_DURATION_MS,
  maxStalledCount: 0,
})
export class ImportApplyProcessor extends WorkerHost {
  private readonly logger = new Logger(ImportApplyProcessor.name);
  private archiving = false;

  constructor(
    private readonly runner: ImportApplyRunner,
    @Optional() private readonly revertRunner?: ImportRevertRunner,
    @Optional() private readonly archives?: ImportArchiveWriterService,
    @Optional() private readonly signals?: ImportApplySignals,
  ) {
    super();
  }

  async process(
    job: Job<ImportApplyJobData | ImportRevertJobData | ImportArchiveJobData>,
    token?: string,
  ): Promise<{ outcome: ImportApplyOutcome | ImportRevertOutcome | ImportArchiveOutcome }> {
    const data = job.data;
    const revert = job.name === IMPORT_REVERT_JOB_NAME ? this.revertRunner : null;
    if (revert === undefined) throw new Error('import-apply: no runner for the undo jobs');
    // A second archive of this worker: it did not run, so it says nothing of why the last one died.
    const waits = job.name === IMPORT_ARCHIVE_JOB_NAME && this.archiving;
    const outcome = await RequestContextService.runIsolated(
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
      (): Promise<ImportApplyOutcome | ImportRevertOutcome | ImportArchiveOutcome> => {
        if (job.name === IMPORT_ARCHIVE_JOB_NAME) return this.archive(data as ImportArchiveJobData);
        return revert
          ? revert.execute(data as ImportRevertJobData, String(job.id))
          : this.runner.execute(data as ImportApplyJobData, String(job.id));
      },
    );
    if (outcome === 'queued') {
      const at = Date.now() + IMPORT_LIMITS.queuedRetryDelayMs;
      await job.updateData({
        ...data,
        queued_attempts: ((data as ImportApplyJobData).queued_attempts ?? 0) + 1,
        deadline_at: importApplyDeadline(at, IMPORT_APPLY_JOB_DEADLINE_MS),
      });
      await job.moveToDelayed(at, token);
      throw new DelayedError();
    }
    if (outcome === 'chained') {
      this.logger.log(`[ImportApply] run=${data.public_id} job=${job.id} → chained`);
      const at = Date.now() + (job.name === IMPORT_ARCHIVE_JOB_NAME ? IMPORT_ARCHIVE_YIELD_MS : IMPORT_APPLY_CHAIN_DELAY_MS);
      await job.updateData({
        ...data,
        kind: 'chain',
        // It ended with its word: what follows is not after a death.
        ...(job.name === IMPORT_ARCHIVE_JOB_NAME && !waits ? { deaths: 0 } : {}),
        queued_attempts: 0,
        enqueued_at: new Date().toISOString(),
        deadline_at: importApplyDeadline(at, IMPORT_APPLY_CHAIN_DEADLINE_MS),
      });
      await job.moveToDelayed(at, token);
      throw new DelayedError();
    }
    this.logger.log(`[ImportApply] run=${data.public_id} job=${job.id} → ${outcome}`);
    return { outcome };
  }

  /** Between two chunks of 500 rows it stops for a deploy, or at the end of its slice; a second one waits its turn. */
  private async archive(data: ImportArchiveJobData): Promise<ImportArchiveOutcome> {
    if (!this.archives) throw new Error('import-apply: no writer for the archive jobs');
    if (this.archiving) return 'chained';
    this.archiving = true;
    const started = Date.now();
    try {
      return await this.archives.execute(
        { id: data.run_id, store_id: data.store_id },
        () => !!this.signals?.shutdownRequested() || Date.now() - started >= IMPORT_ARCHIVE_SLICE_MS,
        data.deaths,
      );
    } finally {
      this.archiving = false;
    }
  }
}
