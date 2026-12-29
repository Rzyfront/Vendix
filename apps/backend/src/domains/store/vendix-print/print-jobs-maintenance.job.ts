import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import {
  BROWSER_SHEET_RETENTION_DAYS,
  FINISHED_JOB_RETENTION_DAYS,
  PRINT_JOB_REASONS,
  UNRESOLVED_JOB_RETENTION_DAYS,
} from './vendix-print.constants';
import { PrintJobsService } from './services/print-jobs.service';

const daysAgo = (days: number, now: Date) => new Date(now.getTime() - days * 86_400_000);

/**
 * Vence reservas y trabajos viejos aunque nadie tenga una pantalla abierta, y
 * limpia la cola. Solo corre en el worker (la API desmonta los `@Cron`).
 */
@Injectable()
export class PrintJobsMaintenanceJob {
  private readonly logger = new Logger(PrintJobsMaintenanceJob.name);
  private isRunning = false;

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly storeRunner: StoreContextRunner,
    private readonly jobs: PrintJobsService,
  ) {}

  @Cron(CronExpression.EVERY_30_SECONDS)
  async settle(now = new Date()): Promise<void> {
    if (this.isRunning) return;
    this.isRunning = true;
    try {
      const stores = await this.prisma.print_jobs.findMany({
        where: {
          OR: [
            { status: 'sent', lease_expires_at: { lte: now } },
            { status: 'pending', expires_at: { lte: now } },
          ],
        },
        distinct: ['store_id'],
        select: { store_id: true },
      });
      const waiting = await this.withBackup(now);
      for (const store_id of new Set([...stores, ...waiting].map((s) => s.store_id))) {
        try {
          await this.storeRunner.runInStoreContext(store_id, () => this.jobs.settleOverdue(now));
        } catch (error) {
          this.logger.error(
            `Tienda ${store_id}: ${error instanceof Error ? error.message : error}`,
          );
        }
      }
    } finally {
      this.isRunning = false;
    }
  }

  /** Tiendas con equipo de respaldo y algo sin salir que él podría tomar. */
  private async withBackup(now: Date): Promise<Array<{ store_id: number }>> {
    const backups: Array<{ store_id: number }> = await this.prisma.print_agents.findMany({
      where: { is_backup: true, revoked_at: null },
      select: { store_id: true },
    });
    if (backups.length === 0) return [];
    return this.prisma.print_jobs.findMany({
      where: {
        store_id: { in: backups.map((b) => b.store_id) },
        status: { in: ['pending', 'failed'] },
        expires_at: { gt: now },
      },
      distinct: ['store_id'],
      select: { store_id: true },
    });
  }

  /**
   * Los documentos traen datos de clientes: los que nadie resolvió se cierran a
   * los 7 días, la hoja que se llevó el navegador se borra al día siguiente y los
   * terminados, a los 30.
   */
  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async purge(now = new Date()): Promise<void> {
    await this.prisma.print_jobs.updateMany({
      where: {
        status: { in: ['failed', 'needs_review'] },
        updated_at: { lt: daysAgo(UNRESOLVED_JOB_RETENTION_DAYS, now) },
      },
      data: {
        status: 'cancelled',
        content_html: null,
        claim_id: null,
        error_code: PRINT_JOB_REASONS.ABANDONED,
      },
    });
    // La hoja que se llevó el navegador solo se guarda por si hay que repetir la entrega.
    await this.prisma.print_jobs.updateMany({
      where: {
        status: 'cancelled',
        content_html: { not: null },
        updated_at: { lt: daysAgo(BROWSER_SHEET_RETENTION_DAYS, now) },
      },
      data: { content_html: null },
    });
    await this.prisma.print_jobs.deleteMany({
      where: {
        status: { in: ['printed', 'cancelled'] },
        updated_at: { lt: daysAgo(FINISHED_JOB_RETENTION_DAYS, now) },
      },
    });
  }
}
