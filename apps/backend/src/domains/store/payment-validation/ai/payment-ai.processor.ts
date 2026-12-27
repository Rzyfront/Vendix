import { Processor, WorkerHost } from '@nestjs/bullmq';
import { Logger } from '@nestjs/common';
import { Job } from 'bullmq';
import { RequestContextService } from '../../../../common/context/request-context.service';
import { PAYMENT_AI_QUEUE } from '../payment-validation.types';
import { PaymentAiOrchestratorService } from './payment-ai-orchestrator.service';
import { PaymentAiJobData } from './payment-ai-queue.service';

/**
 * Worker de la cola `payment-ai-analysis` (QUI-1197 F4, H7).
 *
 * El `AsyncLocalStorage` del request no llega al worker: se restaura el
 * contexto de la tienda DEL PAGO con `runIsolated` (sin tocar el estático de
 * depuración, para no filtrar tienda a otros trabajos) y nunca cruza tiendas.
 * Si un paso falla con intentos por gastar, se lanza para que BullMQ aplique el
 * reintento con backoff; el último intento termina sin lanzar (el estado
 * `failed`/`unread` queda en `payment_ai_analyses`).
 */
@Processor(PAYMENT_AI_QUEUE)
export class PaymentAiProcessor extends WorkerHost {
  private readonly logger = new Logger(PaymentAiProcessor.name);

  constructor(private readonly orchestrator: PaymentAiOrchestratorService) {
    super();
  }

  async process(job: Job<PaymentAiJobData>): Promise<{ status: string }> {
    const data = job.data;
    if (!data?.store_id) return { status: 'skipped' };

    const isLastAttempt = (job.attemptsMade ?? 0) + 1 >= (job.opts?.attempts ?? 1);
    const result = await RequestContextService.runIsolated(
      {
        is_super_admin: false,
        is_owner: false,
        store_id: data.store_id,
        organization_id: data.organization_id ?? undefined,
        user_id: data.requested_by ?? undefined,
      },
      async () => {
        if (data.kind === 'notice' && data.notice_id) {
          return this.orchestrator.parseNotice(data.notice_id, { requested_by: data.requested_by ?? null });
        }
        if (data.kind === 'payment' && data.ref) {
          return this.orchestrator.analyzePayment(data.ref, {
            manual: !!data.manual,
            nonce: data.nonce,
            requested_by: data.requested_by ?? null,
            last_attempt: isLastAttempt,
          });
        }
        return { status: 'skipped', retryable: false };
      },
    );

    this.logger.log(`payment-ai job=${job.id} store=${data.store_id} kind=${data.kind} status=${result.status}`);
    if (result.retryable && !isLastAttempt) {
      throw new Error('payment_ai_retry');
    }
    return { status: result.status };
  }
}
