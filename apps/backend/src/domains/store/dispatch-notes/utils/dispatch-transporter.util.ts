import { isActiveStop } from '../../dispatch-routes/utils/active-stop';

/**
 * QUI-1022 — single source of truth for "who carries this dispatch note".
 *
 * Used by the remisión PDF (`dispatch-note-pdf.service.ts`) and by the
 * dispatch ticket (`print-formats/providers/dispatch-ticket.provider.ts`) so
 * both documents name the same route, plate and driver.
 */

export interface DispatchTransporter {
  route_number: string;
  vehicle_plate?: string | null;
  driver_name?: string | null;
}

export interface DispatchTransporterStop {
  status: string;
  route: {
    route_number: string;
    status: string;
    vehicle: { plate: string } | null;
    driver_user: { first_name: string | null; last_name: string | null } | null;
    external_driver_name: string | null;
  } | null;
}

/**
 * Prisma `select` for `dispatch_notes.dispatch_route_stops` that feeds
 * {@link resolveDispatchTransporter}. Newest stop first.
 */
export const DISPATCH_TRANSPORTER_STOPS_SELECT = {
  orderBy: { id: 'desc' as const },
  select: {
    id: true,
    status: true,
    route: {
      select: {
        id: true,
        route_number: true,
        status: true,
        vehicle: { select: { plate: true } },
        driver_user: { select: { first_name: true, last_name: true } },
        external_driver_name: true,
      },
    },
  },
};

/**
 * Resolves the transporter from the dispatch_route_stops history. A dispatch
 * note can have multiple stops over its lifetime (released stops from prior
 * routes), so we pick the first ACTIVE stop (QUI-1130: not `released` nor
 * `rejected`, see `active-stop.ts`) whose route is not `voided`. Internal
 * driver (`driver_user`) wins over the external one (`external_driver_name`).
 */
export function resolveDispatchTransporter(
  stops: DispatchTransporterStop[] | null | undefined,
): DispatchTransporter | undefined {
  if (!stops || stops.length === 0) return undefined;

  const active = stops.find(
    (s) => isActiveStop(s) && s.route && s.route.status !== 'voided',
  );
  if (!active || !active.route) return undefined;

  const route = active.route;
  const driver_name = route.driver_user
    ? `${route.driver_user.first_name || ''} ${route.driver_user.last_name || ''}`.trim()
    : route.external_driver_name || null;

  return {
    route_number: route.route_number,
    vehicle_plate: route.vehicle?.plate ?? null,
    driver_name: driver_name && driver_name.length > 0 ? driver_name : null,
  };
}
