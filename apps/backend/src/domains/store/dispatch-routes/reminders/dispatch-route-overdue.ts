import { Prisma, dispatch_route_status_enum } from '@prisma/client';
import {
  localCivil,
  zonedWallClockToUtc,
} from '../../../../common/utils/store-timezone.util';

/**
 * QUI-1124 — rutas pendientes de cierre.
 *
 * Una ruta está "pendiente de cierre" cuando sigue abierta (Borrador,
 * Despachada o En ruta) y su fecha planeada es de un día ANTERIOR al día de
 * hoy en la zona horaria de la tienda. Una ruta planeada para hoy todavía está
 * en su día de trabajo: no es pendiente.
 */
export const OPEN_DISPATCH_ROUTE_STATUSES: dispatch_route_status_enum[] = [
  'draft',
  'dispatched',
  'in_transit',
];

/** `source_type` de la fila en `scheduled_reminders`. */
export const DISPATCH_ROUTE_OVERDUE_SOURCE = 'dispatch_route_overdue';
/** Un solo tipo de disparo: el aviso del día. */
export const DISPATCH_ROUTE_OVERDUE_KIND = 'overdue';
/** Tipo de la notificación (campana, push y preferencias). */
export const DISPATCH_ROUTE_OVERDUE_NOTIFICATION = 'dispatch_route_overdue';
/** Permiso que ya protege el listado y el detalle de Rutas. */
export const DISPATCH_ROUTES_READ_PERMISSION = 'store:dispatch_routes:read';
/** Llave del módulo por industria (misma que `@IndustryModule` del controlador). */
export const DISPATCH_ROUTES_INDUSTRY_MODULE = 'orders_dispatch_routes';

/**
 * Antigüedad máxima (días desde la fecha planeada) para seguir enviando el
 * aviso diario. Una ruta abierta más vieja se considera abandonada: deja de
 * llegar a la campana (evita ruido con borradores históricos), pero sigue
 * contando en el banner y el filtro "pendientes de cierre" del listado.
 */
export const DISPATCH_ROUTE_OVERDUE_MAX_AGE_DAYS = 30;

/** Detalle de la ruta en el panel admin. */
export function dispatchRouteDetailUrl(route_id: number): string {
  return `/admin/orders/rutas/${route_id}`;
}

/** Inicio (UTC) del día de hoy en la zona horaria de la tienda. */
export function startOfStoreToday(now: Date, timezone: string): Date {
  const today = localCivil(now, timezone);
  return zonedWallClockToUtc(today.year, today.month, today.day, 0, 0, 0, 0, timezone);
}

/** Filtro de rutas pendientes de cierre de una tienda. */
export function overdueDispatchRoutesWhere(
  store_id: number,
  start_of_today: Date,
): Prisma.dispatch_routesWhereInput {
  return {
    store_id,
    status: { in: OPEN_DISPATCH_ROUTE_STATUSES },
    planned_date: { lt: start_of_today },
  };
}

export function isOverdueDispatchRoute(
  route: { status: dispatch_route_status_enum; planned_date: Date },
  start_of_today: Date,
): boolean {
  return (
    OPEN_DISPATCH_ROUTE_STATUSES.includes(route.status) &&
    route.planned_date.getTime() < start_of_today.getTime()
  );
}
