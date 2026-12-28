import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { Queue } from 'bullmq';
import { withJobOrigin } from '@common/queue/job-origin';
import { IMPORT_APPLY_QUEUE, importRunRequestId } from '../contracts/imports-contract';
import type { ImportJobSnapshot } from '../contracts/import-target-handler.types';
import { IMPORT_APPLY_JOB_RETENTION_SECONDS } from './import-apply.types';

/**
 * Job of the historical archive (§18.2, u6-02) inside the `import-apply`
 * queue. It takes no store lock: it writes nothing of the business, so another
 * load never waits for it.
 */
export const IMPORT_ARCHIVE_JOB_NAME = 'import-archive';

/** One per run: asking twice for the same archive queues it once. */
export const importArchiveJobId = (publicId: string): string => `import-archive-${publicId}`;

export type ImportArchiveJobData = ImportJobSnapshot;

export interface ImportArchiveJobRun {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
}

/** States of a job that will still run, or is running. */
const LIVE_JOB_STATES = new Set(['active', 'waiting', 'delayed', 'prioritized', 'waiting-children']);

/** Asks for the archive of a run whose `archive_status` says it is due. */
export abstract class ImportArchiveQueue {
  /** `false` when its job is already there: it reads the results when it gets to them. */
  abstract enqueue(run: ImportArchiveJobRun): Promise<boolean>;
}

@Injectable()
export class BullImportArchiveQueue extends ImportArchiveQueue {
  constructor(@InjectQueue(IMPORT_APPLY_QUEUE) private readonly queue: Queue) {
    super();
  }

  async enqueue(run: ImportArchiveJobRun): Promise<boolean> {
    const jobId = importArchiveJobId(run.public_id);
    const earlier = await this.queue.getJob(jobId);
    if (earlier) {
      if (LIVE_JOB_STATES.has(await earlier.getState())) return false;
      // BullMQ ignores an id it still keeps, also of a finished job.
      await earlier.remove();
    }
    const data: ImportArchiveJobData = {
      run_id: run.id,
      public_id: run.public_id,
      store_id: run.store_id,
      organization_id: run.organization_id,
      user_id: run.user_id,
      roles: [],
      permissions: [],
      request_id: importRunRequestId(run.public_id),
    };
    await this.queue.add(IMPORT_ARCHIVE_JOB_NAME, withJobOrigin(data, 'job:import-archive', run.user_id), {
      jobId,
      // `import_runs.archive_status` is what is tried again, by the reconciler.
      attempts: 1,
      removeOnComplete: true,
      removeOnFail: { age: IMPORT_APPLY_JOB_RETENTION_SECONDS },
    });
    return true;
  }
}
