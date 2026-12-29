import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';

import { FiscalScopeScheduleService } from '../common/services/fiscal-scope-schedule.service';

/**
 * QUI-1451 · Cambio de modo fiscal programado: avisa el día anterior y lo aplica
 * el primer día del mes. Cada 15 minutos porque debe entrar antes de la primera
 * factura del mes; la fila `pending` y la transacción del cambio garantizan que
 * se aplica una sola vez.
 */
@Injectable()
export class FiscalScopeScheduleJob {
  private readonly logger = new Logger(FiscalScopeScheduleJob.name);
  private isRunning = false;

  constructor(private readonly schedule: FiscalScopeScheduleService) {}

  @Cron('*/15 * * * *', { timeZone: 'America/Bogota' })
  async run(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      await this.schedule.applyDue();
      await this.schedule.sendReminders();
    } catch (error) {
      this.logger.error(
        `fiscal scope schedule run failed: ${(error as Error)?.message}`,
      );
    } finally {
      this.isRunning = false;
    }
  }
}
