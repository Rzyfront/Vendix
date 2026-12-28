import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { PaymentNoticeHoldsService } from './payment-notice-holds.service';

/** QUI-1467 — cada minuto entrega los avisos retenidos cuya venta ya apareció en una sola tienda. */
@Injectable()
export class PaymentNoticeHoldsJob {
  private readonly logger = new Logger(PaymentNoticeHoldsJob.name);
  private running = false;

  constructor(private readonly holds: PaymentNoticeHoldsService) {}

  @Cron('* * * * *')
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const delivered = await this.holds.retry();
      if (delivered) this.logger.log(`PAYVAL_HOLD delivered=${delivered}`);
    } catch (error) {
      this.logger.error(`PAYVAL_HOLD sweep failed: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }
}
