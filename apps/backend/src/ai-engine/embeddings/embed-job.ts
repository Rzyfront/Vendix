import type { JobsOptions } from 'bullmq';
import { jobOrigin, type JobOriginSource } from '../../common/queue/job-origin';
import type { AIEmbeddingJob } from '../queue/interfaces/ai-queue.interface';

/**
 * Options of every `embed` job. A passing problem of the provider gets five
 * tries in about eight minutes; after that the processor makes the job wait
 * longer instead of losing it.
 */
export const EMBED_JOB_OPTIONS: JobsOptions = {
  attempts: 5,
  backoff: { type: 'exponential', delay: 30_000 },
  removeOnComplete: { count: 500 },
  removeOnFail: { count: 100 },
};

/**
 * One indexing job. It carries only which record it is: the text is read when
 * the job runs, so work that waited for hours never stores an old version.
 */
export function embedJob(
  record: Pick<AIEmbeddingJob, 'store_id' | 'entity_type' | 'entity_id'>,
  source: JobOriginSource,
  jobId?: string,
) {
  return {
    name: 'embed',
    data: {
      store_id: record.store_id,
      entity_type: record.entity_type,
      entity_id: record.entity_id,
      ...jobOrigin(source),
    },
    opts: { ...EMBED_JOB_OPTIONS, ...(jobId && { jobId }) },
  };
}
