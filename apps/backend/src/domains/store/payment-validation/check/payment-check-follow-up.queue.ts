import { InjectQueue } from '@nestjs/bullmq';
import { Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { CHECK_FOLLOW_UP_EVERY_SECONDS } from '../contracts/payment-check.contract';

export const PAYMENT_CHECK_QUEUE = 'payment-check-follow-up';

export interface PaymentCheckJobData {
  check_id: number;
  store_id: number;
  organization_id: number | null;
  user_id: number;
  /** Número de revisión: hace único el trabajo y corta la cadena. */
  round: number;
}

/** Vuelve a mirar cada 15 s si el aviso del banco ya llegó. No toca la recepción de correos. */
@Injectable()
export class PaymentCheckFollowUpQueue {
  private readonly logger = new Logger(PaymentCheckFollowUpQueue.name);

  constructor(@InjectQueue(PAYMENT_CHECK_QUEUE) private readonly queue: Queue) {}

  /** Un fallo de la cola no quita la respuesta que ya se tiene. */
  async schedule(checkId: number): Promise<void> {
    const ctx = RequestContextService.getContext();
    if (!ctx?.store_id || !ctx.user_id) return;
    try {
      await this.add({
        check_id: checkId,
        store_id: ctx.store_id,
        organization_id: ctx.organization_id ?? null,
        user_id: ctx.user_id,
        round: 1,
      });
    } catch (e) {
      this.logger.warn(`PAYVAL_CHECK follow-up not queued check=${checkId}: ${(e as Error)?.message}`);
    }
  }

  async add(data: PaymentCheckJobData): Promise<void> {
    await this.queue.add('follow-up', data, {
      jobId: `paycheck-${data.check_id}-${data.round}`,
      delay: CHECK_FOLLOW_UP_EVERY_SECONDS * 1000,
      attempts: 3,
      backoff: { type: 'fixed', delay: 5_000 },
      removeOnComplete: { age: 3600, count: 500 },
      removeOnFail: { age: 24 * 3600, count: 200 },
    });
  }
}
