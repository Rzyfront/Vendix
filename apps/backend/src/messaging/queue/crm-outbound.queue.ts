import { withJobOrigin, JobOriginSource } from '../../common/queue/job-origin';
import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import { Queue } from 'bullmq';
import { CRM_OUTBOUND_QUEUE, CrmOutboundJob } from './crm-outbound.constants';

/**
 * Enqueues delivery of an outbound `crm_messages` row. The caller creates the
 * row in status `queued` first; the job only carries its id.
 *
 * The job id is derived from the message id, so enqueuing the same message
 * twice while its job is still kept by Redis is a no-op.
 */
@Injectable()
export class CrmOutboundQueue {
  constructor(
    @InjectQueue(CRM_OUTBOUND_QUEUE)
    private readonly queue: Queue<CrmOutboundJob>,
  ) {}

  /**
   * `delayMs` spaces campaign messages so one store's campaign does not
   * monopolize the worker's global limiter (per-store pacing, PLAN-CRM §5.0).
   * `attempt` names the job of a message a person asked to retry (QUI-1482):
   * its first job may still be kept by Redis. The worker claims the row, so
   * two jobs of one message still send it once.
   */
  async enqueue(
    messageId: number,
    options: { delayMs?: number; source?: JobOriginSource; attempt?: string } = {},
  ): Promise<void> {
    await this.queue.add(
      'send',
      withJobOrigin(
        { message_id: messageId },
        options.source ?? 'system:crm-mensajes',
      ),
      {
        jobId: options.attempt
          ? `crm-outbound-${messageId}-${options.attempt}`
          : `crm-outbound-${messageId}`,
        ...(options.delayMs && options.delayMs > 0
          ? { delay: options.delayMs }
          : {}),
        attempts: 5,
        backoff: { type: 'exponential', delay: 10_000 },
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 5000 },
      },
    );
  }
}
