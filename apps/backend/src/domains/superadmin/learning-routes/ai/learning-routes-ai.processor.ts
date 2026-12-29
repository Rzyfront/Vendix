import { Processor, WorkerHost } from '@nestjs/bullmq';
import { DelayedError, Job } from 'bullmq';
import { randomUUID } from 'crypto';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { LearningRouteDesignerService } from './learning-route-designer.service';
import { LearningRouteMediaJobsService } from './learning-route-media-jobs.service';
import {
  LEARNING_ROUTES_AI_QUEUE,
  platformContext,
  type MediaJob,
  type ProposeJob,
  type ProposeResult,
} from './learning-routes-ai.queue';

/** `VENDIX_PROCESS_ROLE=api` lo deja dormido (main.ts). */
@Processor(LEARNING_ROUTES_AI_QUEUE, { concurrency: 3 })
export class LearningRoutesAiProcessor extends WorkerHost {
  constructor(
    private readonly designer: LearningRouteDesignerService,
    private readonly media: LearningRouteMediaJobsService,
  ) {
    super();
  }

  process(job: Job, token?: string): Promise<ProposeResult | void> {
    const { user_id } = job.data as { user_id: number };
    return RequestContextService.runIsolated(
      platformContext(user_id, randomUUID()),
      async (): Promise<ProposeResult | void> => {
        if (job.name === 'propose') return this.designer.propose(job.data as ProposeJob);
        const last = job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
        const busyUntil = await this.media.run(job.data as MediaJob, last);
        if (!busyUntil) return;
        // Si el proceso que la tenía murió, este trabajo la retoma apenas venza el bloqueo.
        await job.moveToDelayed(busyUntil.getTime() + 1_000, token);
        throw new DelayedError();
      },
    );
  }
}
