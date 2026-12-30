import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AiTopupInvoicingService } from './ai-topup-invoicing.service';

/** QUI-1502 — invoices and credit notes of AI top-ups still owed. */
@Injectable()
export class AiTopupInvoicingJob {
  private readonly logger = new Logger(AiTopupInvoicingJob.name);
  private isRunning = false;

  constructor(private readonly invoicing: AiTopupInvoicingService) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async run(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      const worked = await this.invoicing.processDue();
      if (worked > 0) this.logger.log(`AI_TOPUP_INVOICES worked=${worked}`);
    } catch (error) {
      this.logger.error(
        `AI_TOPUP_INVOICES failed: ${error instanceof Error ? error.message : error}`,
      );
    } finally {
      this.isRunning = false;
    }
  }
}
