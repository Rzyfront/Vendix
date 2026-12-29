import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { OrderAutoFinishService } from './order-auto-finish.service';

/**
 * QUI-1489 — cada minuto revisa las órdenes con el pago validado que esperaban algo, y
 * las que un reinicio dejó a medias. Sin órdenes anotadas es una sola consulta.
 */
@Injectable()
export class ValidatedOrderFinishJob {
  private readonly logger = new Logger(ValidatedOrderFinishJob.name);
  private running = false;

  constructor(private readonly autoFinish: OrderAutoFinishService) {}

  @Cron('* * * * *')
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await this.autoFinish.sweep();
    } catch (error) {
      this.logger.error(`[auto-finish] sweep failed: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }
}
