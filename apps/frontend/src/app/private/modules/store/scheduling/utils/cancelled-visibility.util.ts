/**
 * Canceladas ocultas por defecto en Agenda (Calendario y Programación).
 *
 * La casilla «Mostrar canceladas» del filtro Estado escribe `show_cancelled`
 * (`'true'` | `null`) en los `FilterValues` del dropdown. Sin ella, la consulta
 * pide todos los estados menos «Cancelado», así que el calendario, la lista y
 * sus totales no cuentan canceladas. Marcar «Cancelado» en el filtro Estado
 * también las muestra: es pedirlas explícitamente.
 */
import type { FilterValues } from '../../../../../shared/components/index';
import type {
  SchedulingQuery,
  SchedulingStatusGroup,
} from '../interfaces/scheduling.interface';

/** Key de la casilla en `FilterValues`. No cuenta como filtro activo. */
export const SHOW_CANCELLED_KEY = 'show_cancelled';

/** ¿La casilla «Mostrar canceladas» está marcada? */
export function isShowCancelled(values: FilterValues): boolean {
  return values[SHOW_CANCELLED_KEY] === 'true';
}

/** ¿Las canceladas quedan fuera de la consulta? */
export function cancelledHidden(
  statusGroups: SchedulingStatusGroup[] | undefined,
  showCancelled: boolean,
): boolean {
  return !showCancelled && !statusGroups?.includes('cancelled');
}

/**
 * Estados a pedir. Con las canceladas visibles devuelve el filtro tal cual
 * (vacío = todos). Ocultas: el filtro elegido (o todos los estados) sin
 * «Cancelado».
 */
export function visibleStatusGroups(
  statusGroups: SchedulingStatusGroup[] | undefined,
  allGroups: SchedulingStatusGroup[],
  showCancelled: boolean,
): SchedulingStatusGroup[] | undefined {
  if (!cancelledHidden(statusGroups, showCancelled)) return statusGroups;
  const base = statusGroups?.length ? statusGroups : allGroups;
  return base.filter((group) => group !== 'cancelled');
}

/** Aplica la visibilidad de canceladas a una consulta ya armada. */
export function withCancelledVisibility<Q extends SchedulingQuery>(
  query: Q,
  allGroups: SchedulingStatusGroup[],
  showCancelled: boolean,
): Q {
  const groups = visibleStatusGroups(query.status_groups, allGroups, showCancelled);
  const { status_groups: _omit, ...rest } = query;
  return (groups?.length ? { ...rest, status_groups: groups } : rest) as Q;
}

/** Misma consulta, solo canceladas: para contar las que se ocultaron. */
export function cancelledOnlyQuery<Q extends SchedulingQuery>(query: Q): Q {
  return { ...query, status_groups: ['cancelled'] };
}

/** «Hay 1 cancelada oculta» / «Hay N canceladas ocultas». */
export function hiddenCancelledLabel(count: number): string {
  return count === 1 ? 'Hay 1 cancelada oculta' : `Hay ${count} canceladas ocultas`;
}
