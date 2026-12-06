import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { readStoreReminderSettings } from '../../notifications/reminders/reminder-settings';
import { digestInstantFor } from '../../notifications/reminders/reminder-scheduler.service';
import { industryAllowsKey } from '../../../../common/access/module-industries';
import {
  DISPATCH_ROUTE_OVERDUE_KIND,
  DISPATCH_ROUTE_OVERDUE_MAX_AGE_DAYS,
  DISPATCH_ROUTES_INDUSTRY_MODULE,
  DISPATCH_ROUTE_OVERDUE_SOURCE,
  OPEN_DISPATCH_ROUTE_STATUSES,
  startOfStoreToday,
} from './dispatch-route-overdue';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface DispatchRouteReminderPlanRun {
  stores: number;
  overdue: number;
  scheduled: number;
}

/**
 * QUI-1124 — planificador del recordatorio diario de rutas pendientes de
 * cierre. Cada hora, solo en el worker (la API desmonta los `@Cron`):
 *
 * 1. Busca las rutas abiertas (Borrador, Despachada, En ruta) cuya fecha
 *    planeada es de un día anterior al de hoy en la zona de su tienda y de
 *    como máximo `DISPATCH_ROUTE_OVERDUE_MAX_AGE_DAYS` días atrás, solo en
 *    tiendas cuya industria tiene el módulo de Rutas.
 * 2. Por cada una asegura UNA fila de `scheduled_reminders` para hoy, a la
 *    hora del resumen diario de la tienda (`notifications.daily_digest_hour`,
 *    7:00 por defecto). Si ya existe una fila de esa ruta para hoy (aunque la
 *    tienda haya cambiado la hora), no crea otra: como máximo un aviso por
 *    ruta por día.
 * 3. El motor (`ScheduledRemindersJob`) la dispara y
 *    `DispatchRouteReminderSource` relee la ruta: cerrada o anulada → se
 *    salta. No hay pipeline paralelo de notificaciones.
 */
@Injectable()
export class DispatchRouteRemindersJob {
  private readonly logger = new Logger(DispatchRouteRemindersJob.name);
  private running = false;

  constructor(private readonly prisma: GlobalPrismaService) {}

  @Cron(CronExpression.EVERY_HOUR)
  async handle(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const result = await this.run(new Date());
      if (result.scheduled > 0) {
        this.logger.log(
          `Pending-close route reminders: ${result.scheduled} scheduled (${result.overdue} overdue routes in ${result.stores} stores)`,
        );
      }
    } catch (error) {
      this.logger.error(`Pending-close route reminders failed: ${(error as Error)?.message}`);
    } finally {
      this.running = false;
    }
  }

  async run(now: Date): Promise<DispatchRouteReminderPlanRun> {
    const result: DispatchRouteReminderPlanRun = { stores: 0, overdue: 0, scheduled: 0 };
    // Prefiltro barato: el inicio del día local nunca es posterior a `now`.
    // Tope de antigüedad: un día de margen extra por la zona horaria.
    const oldest = new Date(now.getTime() - (DISPATCH_ROUTE_OVERDUE_MAX_AGE_DAYS + 1) * DAY_MS);
    const found = await this.prisma.dispatch_routes.findMany({
      where: {
        status: { in: OPEN_DISPATCH_ROUTE_STATUSES },
        planned_date: { lt: now, gte: oldest },
      },
      select: {
        id: true,
        store_id: true,
        planned_date: true,
        store: { select: { industries: true } },
      },
    });
    // Tiendas cuya industria no tiene el módulo de Rutas: no se programa nada
    // (la fila terminaría `skipped` en la fuente y solo haría crecer la tabla).
    const candidates = found.filter((route) =>
      industryAllowsKey(DISPATCH_ROUTES_INDUSTRY_MODULE, route.store?.industries),
    );
    if (candidates.length === 0) return result;

    const byStore = new Map<number, typeof candidates>();
    for (const route of candidates) {
      const list = byStore.get(route.store_id) ?? [];
      list.push(route);
      byStore.set(route.store_id, list);
    }

    for (const [store_id, routes] of byStore) {
      try {
        result.scheduled += await this.planStore(store_id, routes, now, result);
      } catch (error) {
        this.logger.warn(
          `Store ${store_id}: pending-close route reminders not planned: ${(error as Error)?.message}`,
        );
      }
    }
    return result;
  }

  private async planStore(
    store_id: number,
    routes: Array<{ id: number; planned_date: Date }>,
    now: Date,
    result: DispatchRouteReminderPlanRun,
  ): Promise<number> {
    const settings = await readStoreReminderSettings(this.prisma, store_id);
    const today = startOfStoreToday(now, settings.timezone);
    const oldest = today.getTime() - DISPATCH_ROUTE_OVERDUE_MAX_AGE_DAYS * DAY_MS;
    const overdue = routes.filter(
      (route) =>
        route.planned_date.getTime() < today.getTime() && route.planned_date.getTime() >= oldest,
    );
    if (overdue.length === 0) return 0;
    result.stores++;
    result.overdue += overdue.length;

    const ids = overdue.map((route) => route.id);
    const already = await this.prisma.scheduled_reminders.findMany({
      where: {
        source_type: DISPATCH_ROUTE_OVERDUE_SOURCE,
        source_id: { in: ids },
        fire_at: { gte: today, lt: new Date(today.getTime() + DAY_MS) },
      },
      select: { source_id: true },
    });
    const covered = new Set(already.map((row) => row.source_id));
    const missing = ids.filter((id) => !covered.has(id));
    if (missing.length === 0) return 0;

    const fire_at = digestInstantFor(now, settings);
    const { count } = await this.prisma.scheduled_reminders.createMany({
      data: missing.map((source_id) => ({
        store_id,
        source_type: DISPATCH_ROUTE_OVERDUE_SOURCE,
        source_id,
        kind: DISPATCH_ROUTE_OVERDUE_KIND,
        fire_at,
      })),
      skipDuplicates: true,
    });
    return count;
  }
}
