import { Injectable } from '@nestjs/common';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { formatStoreDate } from '../../../../common/utils/store-timezone.util';
import { industryAllowsKey } from '../../../../common/access/module-industries';
import { readStoreReminderSettings } from '../../notifications/reminders/reminder-settings';
import {
  ClaimedReminder,
  ReminderResolution,
  ReminderSourceHandler,
} from '../../notifications/reminders/reminder-source.registry';
import {
  DISPATCH_ROUTE_OVERDUE_NOTIFICATION,
  DISPATCH_ROUTE_OVERDUE_SOURCE,
  DISPATCH_ROUTES_INDUSTRY_MODULE,
  DISPATCH_ROUTES_READ_PERMISSION,
  dispatchRouteDetailUrl,
  isOverdueDispatchRoute,
  startOfStoreToday,
} from './dispatch-route-overdue';

const STATUS_LABEL: Record<string, string> = {
  draft: 'Borrador',
  dispatched: 'Despachada',
  in_transit: 'En ruta',
};

const skip = (reason: string): ReminderResolution => ({ action: 'skip', reason });

/**
 * QUI-1124 — relee la ruta al disparar el recordatorio del día
 * (`ScheduledRemindersJob`) y arma el aviso de "ruta pendiente de cierre".
 *
 * Corre sin contexto: la ruta se busca por id Y tienda de la fila, así nunca
 * avisa algo de otra tienda. Una ruta cerrada, anulada, re-fechada a hoy o
 * en adelante, o de una tienda que ya no tiene el módulo de Rutas, queda
 * `skipped`. Los destinatarios son el personal activo de ESA tienda con el
 * permiso de ver Rutas; el despachador descarta a quien no sea miembro.
 */
@Injectable()
export class DispatchRouteReminderSource implements ReminderSourceHandler {
  readonly source_types = [DISPATCH_ROUTE_OVERDUE_SOURCE] as const;

  constructor(private readonly prisma: GlobalPrismaService) {}

  async resolve(reminder: ClaimedReminder, now: Date): Promise<ReminderResolution> {
    const store_id = reminder.store_id;
    const route = await this.prisma.dispatch_routes.findFirst({
      where: { id: reminder.source_id, store_id },
      select: {
        id: true,
        route_number: true,
        route_code: true,
        status: true,
        planned_date: true,
        external_driver_name: true,
        driver_user: { select: { first_name: true, last_name: true } },
        store: { select: { industries: true } },
      },
    });
    if (!route) return skip('Route no longer exists');
    if (!industryAllowsKey(DISPATCH_ROUTES_INDUSTRY_MODULE, route.store?.industries)) {
      return skip('Store industry has no dispatch routes module');
    }

    const { timezone } = await readStoreReminderSettings(this.prisma, store_id);
    if (!isOverdueDispatchRoute(route, startOfStoreToday(now, timezone))) {
      return skip(`Route is not pending close (${route.status})`);
    }

    const user_ids = await this.recipients(store_id);
    if (user_ids.length === 0) return skip('No recipients');

    const code = route.route_code || route.route_number;
    const driver =
      [route.driver_user?.first_name, route.driver_user?.last_name]
        .filter(Boolean)
        .join(' ')
        .trim() ||
      route.external_driver_name?.trim() ||
      'Sin conductor';
    const planned = formatStoreDate(route.planned_date, timezone);

    return {
      action: 'notify',
      notifications: [
        {
          store_id,
          user_ids,
          type: DISPATCH_ROUTE_OVERDUE_NOTIFICATION,
          title: 'Ruta pendiente de cierre',
          body: `${code} · Conductor: ${driver} · Planeada: ${planned} · ${
            STATUS_LABEL[route.status] ?? route.status
          }`,
          data: {
            kind: 'dispatch_route',
            dispatch_route_id: route.id,
            route_code: code,
            driver_name: driver,
            planned_date: route.planned_date.toISOString(),
            url: dispatchRouteDetailUrl(route.id),
          },
          dedupe_key: `${DISPATCH_ROUTE_OVERDUE_SOURCE}:${route.id}:${reminder.fire_at.toISOString()}`,
        },
      ],
    };
  }

  /**
   * Personal activo de la tienda con el permiso de ver Rutas, con la misma
   * regla del `PermissionsGuard`: rol de la tienda o de la organización
   * (`store_id` nulo) y permiso activo.
   */
  private async recipients(store_id: number): Promise<number[]> {
    const users = await this.prisma.users.findMany({
      where: {
        state: 'active',
        store_users: { some: { store_id } },
        user_roles: {
          some: {
            OR: [{ store_id: null }, { store_id }],
            roles: {
              role_permissions: {
                some: {
                  granted: true,
                  permissions: { name: DISPATCH_ROUTES_READ_PERMISSION, status: 'active' },
                },
              },
            },
          },
        },
      },
      select: { id: true },
    });
    return users.map((user) => user.id);
  }
}
