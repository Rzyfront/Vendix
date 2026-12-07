/**
 * QUI-1130 — single rule of "active route stop" on the web: a stop still
 * reserves its remisión unless it was released or rejected. Mirrors the
 * backend `dispatch-routes/utils/active-stop.ts` and the partial unique index
 * `dispatch_route_stops_dispatch_note_id_active_idx`.
 *
 * Use it ONLY to tell whether a remisión is currently on a planilla. Route
 * views (stops of a planilla, carrier app, analytics) keep showing rejected
 * stops as part of the route's history.
 */
export const INACTIVE_ROUTE_STOP_STATUSES: readonly string[] = [
  'released',
  'rejected',
];

export function isActiveRouteStop(stop: { status: string }): boolean {
  return !INACTIVE_ROUTE_STOP_STATUSES.includes(stop.status);
}
