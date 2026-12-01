import { Prisma } from '@prisma/client';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';

/**
 * QUI-660 — Shared rules between the store panel and the Repartos app for
 * panel routes ASSIGNED to a carrier (`is_carrier_route = false` with an
 * internal `driver_user_id`).
 */

/**
 * Optional engine guard: the carrier facade passes the driver it validated
 * (JWT) so the engine re-checks it under the route row lock.
 */
export interface ExpectedDriverOpts {
  expectedDriverUserId?: number;
}

/**
 * Internal driver that sees the route in the Repartos app. With an external
 * primary driver there is no internal user, even if a stale `driver_user_id`
 * remains in the row.
 */
export function effectiveDriverUserId(route: {
  driver_user_id: number | null;
  is_primary_driver_external: boolean | null;
}): number | null {
  return route.is_primary_driver_external ? null : (route.driver_user_id ?? null);
}

/**
 * Locks the route row (`SELECT ... FOR UPDATE`) and, when the caller expects a
 * specific driver, requires that driver to still own the route. Must run as the
 * FIRST statement of the write transaction: a store reassignment
 * (`DispatchRoutesService.assignCarrier`) takes the same lock, so both sides
 * serialize. Mismatch → 404 `CARRIER_NO_ACTIVE_ROUTE` thrown inside the tx, so
 * nothing is written. Without `expectedDriverUserId` it is a no-op (panel
 * behaviour unchanged).
 */
export async function assertExpectedDriverInTx(
  tx: Prisma.TransactionClient,
  route_id: number,
  store_id: number,
  opts?: ExpectedDriverOpts,
): Promise<void> {
  const expected = opts?.expectedDriverUserId;
  if (expected === undefined) return;
  const rows = await tx.$queryRaw<
    { driver_user_id: number | null; is_primary_driver_external: boolean | null }[]
  >`
    SELECT driver_user_id, is_primary_driver_external FROM dispatch_routes
    WHERE id = ${route_id} AND store_id = ${store_id}
    FOR UPDATE
  `;
  const row = rows[0];
  if (
    !row ||
    row.is_primary_driver_external === true ||
    row.driver_user_id === null ||
    Number(row.driver_user_id) !== Number(expected)
  ) {
    throw new VendixHttpException(ErrorCodes.CARRIER_NO_ACTIVE_ROUTE);
  }
}

export const CARRIER_ROUTE_UPDATED_EVENT = 'dispatch_route.carrier_route_updated';

export type CarrierRouteUpdateChange =
  | 'dispatched'
  | 'voided'
  | 'stops_added'
  | 'edited'
  | 'reordered'
  | 'stop_updated'
  | 'closed';

export interface DispatchRouteCarrierRouteUpdatedEvent {
  store_id: number;
  route_id: number;
  route_number: string;
  driver_user_id: number;
  change: CarrierRouteUpdateChange;
}

/** Route fields `emitCarrierRouteUpdated` needs to decide and build the notice. */
export interface CarrierRouteNoticeRow {
  id: number;
  route_number: string;
  is_carrier_route: boolean | null;
  driver_user_id: number | null;
  is_primary_driver_external: boolean | null;
}

/**
 * Post-commit notice to the carrier assigned to a panel route when the STORE
 * changed it (dispatch, void, stops added, edit, reorder, stop settled or
 * released, close). Single owner of the condition: only panel routes
 * (`is_carrier_route = false`) with an internal driver, and never when the
 * actor (request `user_id`) is that driver. Returns whether it emitted.
 */
export function emitCarrierRouteUpdated(
  eventEmitter: Pick<EventEmitter2, 'emit'>,
  store_id: number,
  route: CarrierRouteNoticeRow,
  change: CarrierRouteUpdateChange,
): boolean {
  if (route.is_carrier_route) return false;
  const driver_user_id = effectiveDriverUserId(route);
  if (driver_user_id === null) return false;
  const actor = RequestContextService.getContext()?.user_id;
  if (actor != null && Number(actor) === Number(driver_user_id)) return false;
  const payload: DispatchRouteCarrierRouteUpdatedEvent = {
    store_id,
    route_id: route.id,
    route_number: route.route_number,
    driver_user_id,
    change,
  };
  eventEmitter.emit(CARRIER_ROUTE_UPDATED_EVENT, payload);
  return true;
}
