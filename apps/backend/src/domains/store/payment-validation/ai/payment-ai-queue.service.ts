import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { PAYMENT_AI_LIMITS, PAYMENT_AI_QUEUE } from '../payment-validation.types';

/** Datos de un trabajo de la cola `payment-ai-analysis` (H7). */
export interface PaymentAiJobData {
  kind: 'payment' | 'notice';
  store_id: number;
  organization_id: number | null;
  /** `order_payment:123` (kind `payment`). */
  ref?: string;
  /** Id del aviso (kind `notice`). */
  notice_id?: number;
  /** «Volver a analizar»: llaves nuevas, cobra de nuevo a propósito. */
  manual?: boolean;
  /** Mismo nonce en los reintentos del trabajo: la llave sigue siendo estable. */
  nonce?: string;
  requested_by?: number | null;
}

/** Productor de la cola. Los reintentos acotados y la limpieza viven aquí. */
@Injectable()
export class PaymentAiQueueService {
  constructor(@InjectQueue(PAYMENT_AI_QUEUE) private readonly queue: Queue) {}

  /**
   * Encola con `jobId` estable (idempotencia): el mismo id no se duplica
   * mientras BullMQ lo retiene. La verdad la tiene `payment_ai_analyses`.
   */
  async enqueue(data: PaymentAiJobData, jobId: string): Promise<void> {
    await this.queue.add('analyze', data, {
      jobId,
      attempts: PAYMENT_AI_LIMITS.job_attempts,
      backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: { age: 3600, count: 500 },
      removeOnFail: { age: 24 * 3600, count: 500 },
    });
  }
}
