import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { StoreContextRunner } from '@common/context/store-context-runner.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { KitchenAutoFireService } from './kitchen-auto-fire.service';
import { FINISHED_TASK_RETENTION_DAYS, SCHEDULED_SEND_WINDOW_MS } from './kitchen-print.constants';
import { KitchenPrintService } from './kitchen-print.service';

/**
 * Repaso de las comandas que salen solas: recoge lo que se perdió, vence lo que
 * nadie imprimió, avisa y envía los programados a su hora. Solo corre en el worker
 * (la API desmonta los `@Cron`).
 */
@Injectable()
export class KitchenPrintJob {
  private readonly logger = new Logger(KitchenPrintJob.name);
  private readonly running = new Set<string>();

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly storeRunner: StoreContextRunner,
    private readonly print: KitchenPrintService,
    private readonly autoFire: KitchenAutoFireService,
  ) {}

  @Cron(CronExpression.EVERY_30_SECONDS)
  async settle(now = new Date()): Promise<void> {
    await this.forStores(
      'settle',
      () =>
        this.prisma.kitchen_print_tasks.findMany({
          where: {
            OR: [
              { status: { in: ['pending', 'queued', 'waiting', 'printing'] } },
              { status: 'failed', alerted_at: null },
            ],
          },
          distinct: ['store_id'],
          select: { store_id: true },
        }),
      () => this.print.settle(now),
    );
  }

  @Cron(CronExpression.EVERY_MINUTE)
  async sendScheduled(now = new Date()): Promise<void> {
    await this.forStores(
      'scheduled',
      () =>
        this.prisma.withoutScope().order_fulfillment_schedules.findMany({
          where: {
            status: 'scheduled',
            scheduled_start: { lte: now, gt: new Date(now.getTime() - SCHEDULED_SEND_WINDOW_MS) },
          },
          distinct: ['store_id'],
          select: { store_id: true },
        }),
      (store_id) => this.autoFire.sendDueScheduled(store_id, now),
    );
  }

  @Cron(CronExpression.EVERY_DAY_AT_4AM)
  async purge(now = new Date()): Promise<void> {
    const limit = new Date(now.getTime() - FINISHED_TASK_RETENTION_DAYS * 86_400_000);
    await this.prisma.kitchen_print_tasks.deleteMany({
      where: { status: { in: ['printed', 'cancelled', 'failed'] }, updated_at: { lt: limit } },
    });
  }

  private async forStores(
    name: string,
    stores: () => Promise<Array<{ store_id: number }>>,
    run: (store_id: number) => Promise<void>,
  ): Promise<void> {
    if (this.running.has(name)) return;
    this.running.add(name);
    try {
      for (const { store_id } of await stores()) {
        try {
          await this.storeRunner.runInStoreContext(store_id, () => run(store_id));
        } catch (error) {
          this.logger.error(`Tienda ${store_id}: ${error instanceof Error ? error.message : error}`);
        }
      }
    } finally {
      this.running.delete(name);
    }
  }
}
