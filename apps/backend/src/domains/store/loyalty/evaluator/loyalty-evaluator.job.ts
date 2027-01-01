import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { LoyaltyEvaluatorService, SWEEP_WINDOWS } from './loyalty-evaluator.service';

const TIME_ZONE = { timeZone: 'America/Bogota' } as const;

/** Red de seguridad de los sellos (QUI-1492). Con la función apagada no hace nada. */
@Injectable()
export class LoyaltyEvaluatorJob {
  private readonly logger = new Logger(LoyaltyEvaluatorJob.name);
  private readonly running = new Set<string>();

  constructor(private readonly evaluator: LoyaltyEvaluatorService) {}

  @Cron('*/5 * * * *')
  async recent(): Promise<void> {
    // Antes del barrido: lo que él mismo recoge no es un atraso.
    await this.once('ventas atrasadas', () => this.evaluator.watchLate());
    await this.once('barrido', () => this.evaluator.sweep(SWEEP_WINDOWS.recent));
  }

  @Cron('30 1 * * *', TIME_ZONE)
  async nightly(): Promise<void> {
    await this.once('barrido nocturno', () => this.evaluator.sweep(SWEEP_WINDOWS.nightly));
    await this.once('revisión del libro', () => this.evaluator.checkBalances());
  }

  /** Después del barrido: una compra recuperada puede evitar que la tarjeta venza. */
  @Cron('30 2 * * *', TIME_ZONE)
  expirations(): Promise<void> {
    return this.once('vencimientos', () => this.evaluator.expireDue());
  }

  private async once(name: string, work: () => Promise<number>): Promise<void> {
    if (this.running.has(name)) return;
    this.running.add(name);
    try {
      const count = await work();
      if (count > 0) this.logger.log(`Fidelidad, ${name}: ${count}`);
    } catch (error) {
      this.logger.error(`Fidelidad, ${name}: ${(error as Error)?.message}`);
    } finally {
      this.running.delete(name);
    }
  }
}
