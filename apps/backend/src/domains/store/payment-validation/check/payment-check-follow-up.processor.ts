import { Processor, WorkerHost } from '@nestjs/bullmq';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Job } from 'bullmq';
import { RequestContextService } from '../../../../common/context/request-context.service';
import {
  CHECK_FOLLOW_UP_EVERY_SECONDS,
  CHECK_FOLLOW_UP_MINUTES,
  PAYMENT_CHECK_SETTLED_EVENT,
  PaymentCheckChannel,
  PaymentCheckSettledEvent,
} from '../contracts/payment-check.contract';
import { PAYMENT_CHECK_QUEUE, PaymentCheckFollowUpQueue, PaymentCheckJobData } from './payment-check-follow-up.queue';
import { PaymentCheckService } from './payment-check.service';

/** La última revisión cae después de vencida la espera, con una de sobra. */
const MAX_ROUNDS = Math.ceil((CHECK_FOLLOW_UP_MINUTES * 60) / CHECK_FOLLOW_UP_EVERY_SECONDS) + 2;

@Processor(PAYMENT_CHECK_QUEUE)
export class PaymentCheckFollowUpProcessor extends WorkerHost {
  constructor(
    private readonly checks: PaymentCheckService,
    private readonly queue: PaymentCheckFollowUpQueue,
    private readonly events: EventEmitter2,
  ) {
    super();
  }

  async process(job: Job<PaymentCheckJobData>): Promise<{ status: string }> {
    const data = job.data;
    if (!data?.check_id || !data.store_id) return { status: 'skipped' };
    // Contexto de la tienda de la consulta, sin permisos: aquí solo se mira.
    return RequestContextService.runIsolated(
      {
        is_super_admin: false,
        is_owner: false,
        store_id: data.store_id,
        organization_id: data.organization_id ?? undefined,
        user_id: data.user_id,
      },
      async () => {
        // Un reintento vuelve a avisar: quien escucha no repite el mensaje.
        const { settled, waiting, answer, row } = await this.checks.followUp(data.check_id, (job.attemptsMade ?? 0) > 0);
        if (waiting && data.round < MAX_ROUNDS) {
          await this.queue.add({ ...data, round: data.round + 1 });
          return { status: 'waiting' };
        }
        if (!settled || !answer || !row) return { status: 'done' };
        const event: PaymentCheckSettledEvent = {
          check_id: data.check_id,
          store_id: data.store_id,
          user_id: row.user_id,
          channel: row.channel as PaymentCheckChannel,
          answer,
        };
        await this.events.emitAsync(PAYMENT_CHECK_SETTLED_EVENT, event);
        return { status: 'settled' };
      },
    );
  }
}
