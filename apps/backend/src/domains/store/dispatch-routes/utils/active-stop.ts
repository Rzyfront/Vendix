import type { Prisma, dispatch_route_stop_status_enum } from '@prisma/client';

/**
 * QUI-1130 — single rule of "active stop" (a stop that still reserves its
 * remisión). A stop is active unless it was released or rejected.
 *
 * A rejected stop keeps its history, result and cash reconciliation on its
 * planilla, but the remisión is free to be planned again. Mirrors the partial
 * unique index `dispatch_route_stops_dispatch_note_id_active_idx`
 * (`WHERE status NOT IN ('released', 'rejected')`, migration
 * 20261231190000_dispatch_route_stops_active_excludes_rejected).
 *
 * Use it ONLY for "is this remisión reserved / on a route" questions. Route
 * views (stops of a planilla, carrier app, analytics) keep showing rejected
 * stops: they are part of the route's history.
 */
export const INACTIVE_STOP_STATUSES = [
  'released',
  'rejected',
] as const satisfies readonly dispatch_route_stop_status_enum[];

/** Prisma filter for a stop that still reserves its remisión. */
export function activeStopWhere(): Prisma.dispatch_route_stopsWhereInput {
  return { status: { notIn: [...INACTIVE_STOP_STATUSES] } };
}

/** True when the stop still reserves its remisión. */
export function isActiveStop(stop: { status: string }): boolean {
  return !(INACTIVE_STOP_STATUSES as readonly string[]).includes(stop.status);
}
