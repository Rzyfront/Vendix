import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { layawaysLoadedToday } from '../domains/store/layaway/layaway-opening.util';

@Injectable()
export class LayawayOverdueJob {
  private readonly logger = new Logger(LayawayOverdueJob.name);

  constructor(
    private readonly prisma: GlobalPrismaService,
    private readonly eventEmitter: EventEmitter2,
  ) {}

  /**
   * Runs every hour to detect overdue layaway installments.
   * Marks pending installments past due_date as 'overdue'.
   * If all installments of a plan are overdue, marks the plan as 'overdue'.
   */
  @Cron(CronExpression.EVERY_HOUR)
  async handleOverdueDetection() {
    this.logger.log('Starting layaway overdue detection...');

    try {
      const now = new Date();

      // 1. Find pending installments that are past due
      const overdue_installments =
        await this.prisma.layaway_installments.findMany({
          where: {
            state: 'pending',
            due_date: { lt: now },
            layaway_plan: { state: { in: ['active'] } },
          },
          include: {
            layaway_plan: {
              select: { id: true, store_id: true, plan_number: true, customer_id: true },
            },
          },
        });

      if (overdue_installments.length === 0) {
        this.logger.debug('No overdue installments found');
        return;
      }

      // Los que el importador cargó hoy esperan al día siguiente: así una cuota
      // que vence el día de la carga se marca y se avisa entonces, una vez.
      const loaded_today = await layawaysLoadedToday(
        this.prisma,
        overdue_installments.map((i) => i.layaway_plan),
        now,
      );
      const to_mark = overdue_installments.filter(
        (i) => !loaded_today.has(i.layaway_plan_id),
      );
      if (to_mark.length === 0) return;
      const plan_ids = [...new Set(to_mark.map((i) => i.layaway_plan_id))];

      // 2. Mark installments as overdue. Solo las que siguen pendientes: el plan
      // pudo cancelarse o deshacerse después de la lectura.
      const marked = await this.prisma.layaway_installments.updateMany({
        where: {
          id: { in: to_mark.map((i) => i.id) },
          state: 'pending',
        },
        data: { state: 'overdue', updated_at: now },
      });

      this.logger.log(`Marked ${marked.count} installments as overdue`);

      // 3. Check if plans should be marked overdue
      for (const plan_id of plan_ids) {
        const pending_count = await this.prisma.layaway_installments.count({
          where: { layaway_plan_id: plan_id, state: 'pending' },
        });

        // If no pending installments left (all are paid, overdue, or cancelled), mark plan as overdue
        if (pending_count === 0) {
          const overdue_count = await this.prisma.layaway_installments.count({
            where: { layaway_plan_id: plan_id, state: 'overdue' },
          });

          if (overdue_count > 0) {
            // Uno que ya no está activo no revive ni avisa.
            const { count } = await this.prisma.layaway_plans.updateMany({
              where: { id: plan_id, state: 'active' },
              data: { state: 'overdue', updated_at: now },
            });

            const plan = to_mark.find(
              (i) => i.layaway_plan_id === plan_id,
            )?.layaway_plan;
            if (plan && count === 1) {
              this.eventEmitter.emit('layaway.overdue', {
                store_id: plan.store_id,
                plan_id: plan.id,
                plan_number: plan.plan_number,
                customer_id: plan.customer_id,
                overdue_count,
              });
            }
          }
        }
      }
    } catch (error) {
      this.logger.error(
        `Layaway overdue detection failed: ${error.message}`,
        error.stack,
      );
    }
  }
}
