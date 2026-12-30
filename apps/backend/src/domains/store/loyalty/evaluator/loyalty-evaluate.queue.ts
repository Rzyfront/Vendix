import { InjectQueue } from '@nestjs/bullmq';
import { Injectable } from '@nestjs/common';
import type { JobsOptions, Queue } from 'bullmq';
import type { LoyaltySource, LoyaltySourceType } from '../rules/loyalty-rules.types';

export const LOYALTY_EVALUATE_QUEUE = 'loyalty-evaluate';

export interface LoyaltyEvaluateJobData {
  source_type: LoyaltySourceType;
  source_id: number;
}

const BATCH = 500;

const toJob = ({ type, id }: LoyaltySource) => ({
  name: 'evaluate',
  data: { source_type: type, source_id: id } satisfies LoyaltyEvaluateJobData,
  opts: {
    // Una venta no se repite mientras espera. Quien la procesa suelta la marca antes de
    // leerla: un aviso que llegue mientras corre deja un trabajo más, no se pierde.
    deduplication: { id: `${type}-${id}` },
    attempts: 5,
    backoff: { type: 'exponential', delay: 2_000 },
    removeOnComplete: { age: 3600, count: 500 },
    removeOnFail: { age: 24 * 3600, count: 500 },
  } satisfies JobsOptions,
});

/** Ventas por medir. Solo encola: el cálculo es del worker, nunca del cobro. */
@Injectable()
export class LoyaltyEvaluateQueue {
  constructor(@InjectQueue(LOYALTY_EVALUATE_QUEUE) private readonly queue: Queue) {}

  async add(sources: readonly LoyaltySource[]): Promise<void> {
    for (let from = 0; from < sources.length; from += BATCH) {
      await this.queue.addBulk(sources.slice(from, from + BATCH).map(toJob));
    }
  }
}
