import { DispatchRoute } from '../interfaces/planilla.interface';

/**
 * QUI-660 — whether the panel offers "Asignar a repartidor" for a route.
 *
 * Only panel routes (not the ones a carrier assembled from the pool) in
 * `draft` or `dispatched`. The backend still rejects a dispatched route whose
 * stops already started; this only hides the action where it can never apply.
 */
export function canAssignCarrier(route: Pick<DispatchRoute, 'status' | 'is_carrier_route'>): boolean {
  return (
    !route.is_carrier_route &&
    (route.status === 'draft' || route.status === 'dispatched')
  );
}
