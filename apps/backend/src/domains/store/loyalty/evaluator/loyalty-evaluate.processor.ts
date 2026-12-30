import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { LoyaltyNoticesJob } from '../notices/loyalty-notices.job';
import { LOYALTY_EVALUATE_QUEUE, type LoyaltyEvaluateJobData } from './loyalty-evaluate.queue';

@Processor(LOYALTY_EVALUATE_QUEUE, { concurrency: 3 })
export class LoyaltyEvaluateProcessor extends WorkerHost {
  constructor(
    private readonly ledger: LoyaltyLedgerService,
    private readonly notices: LoyaltyNoticesJob,
  ) {
    super();
  }

  async process(job: Job<LoyaltyEvaluateJobData>): Promise<{ stamps: number | null; reason: string | null }> {
    // Antes de leer la venta: lo que cambie desde aquí necesita otro trabajo.
    await job.removeDeduplicationKey();
    const { source_type, source_id } = job.data;
    const result = await this.ledger.evaluate({ type: source_type, id: source_id });
    // «Premio listo» no espera al próximo minuto. Si falla, lo recoge su propia cola.
    if (result?.stamps) void this.notices.prompt();
    return { stamps: result?.stamps ?? null, reason: result?.reason ?? null };
  }
}
