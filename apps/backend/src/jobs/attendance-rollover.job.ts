import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { AttendanceEngine } from '../domains/store/attendance/attendance.engine';

/**
 * QUI-1375 · Cierra salidas olvidadas, escribe ausencias y abre la jornada
 * nueva sin que nadie abra la app. Repetirlo no cambia el resultado: cada
 * cierre lleva su hora programada, no la del proceso.
 */
@Injectable()
export class AttendanceRolloverJob {
  private readonly logger = new Logger(AttendanceRolloverJob.name);
  private isRunning = false;

  constructor(private readonly engine: AttendanceEngine) {}

  @Cron(CronExpression.EVERY_5_MINUTES)
  async handleRollover(): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      await this.run(new Date());
    } catch (error) {
      this.logger.error(`Attendance rollover failed: ${String(error)}`);
    } finally {
      this.isRunning = false;
    }
  }

  /** Una tienda que falla no detiene a las demás; se reintenta en 5 minutos. */
  async run(now: Date): Promise<void> {
    for (const storeId of await this.engine.storesToRefresh(now)) {
      try {
        const store = await this.engine.store(storeId);
        if (store) await this.engine.refresh(store, now);
      } catch (error) {
        this.logger.error(
          `Attendance rollover failed for store ${storeId}: ${String(error)}`,
        );
      }
    }
  }
}
