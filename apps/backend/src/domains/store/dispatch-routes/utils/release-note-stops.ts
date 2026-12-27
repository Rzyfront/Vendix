import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  aggregateRouteTotals,
  deriveStopIsPrepaid,
  type RouteLiveTotals,
} from './route-stop-calc';
import { CarrierRouteNoticeRow } from './carrier-route-guard';

/**
 * Prisma surface the helpers below need. Both a `TransactionClient` and the
 * regular `StorePrismaService` expose these models with the same shape, so
 * the helpers compose with a caller's transaction and stay mockable in specs.
 */
type RouteStopsClient = Prisma.TransactionClient | StorePrismaService;

/**
 * Totals of several routes from their current stops and the live balance of
 * their orders. Routes without stops are not in the answer.
 */
export async function readLiveRouteTotals(
  prismaClient: RouteStopsClient,
  route_ids: number[],
  /**
   * Order balances to use instead of the stored ones. The quick close writes
   * all its stops in one transaction, before the payments reach the orders.
   */
  orderBalances?: ReadonlyMap<number, number>,
): Promise<Map<number, RouteLiveTotals>> {
  const stops = await prismaClient.dispatch_route_stops.findMany({
    where: { route_id: { in: route_ids } },
    orderBy: [{ stop_sequence: 'asc' }, { id: 'asc' }],
    select: {
      route_id: true,
      status: true,
      result: true,
      is_prepaid: true,
      collected_amount: true,
      anticipo_amount: true,
      change_amount: true,
      withholding_amount: true,
      credit_amount: true,
      // QUI-1127: a delivered_only partial stop expects less than the note.
      partial_collection_mode: true,
      undelivered_amount: true,
      dispatch_note: {
        select: {
          grand_total: true,
          order_id: true,
          // Live payment signals so is_prepaid is DERIVED, not the frozen
          // persisted boolean (mirrors getRoute / withDerivedStopPrepaid).
          needs_collection: true,
          invoice: { select: { payment_date: true } },
          order: { select: { remaining_balance: true } },
        },
      },
    },
  });

  if (orderBalances) {
    for (const { dispatch_note: note } of stops) {
      const balance =
        note?.order_id != null ? orderBalances.get(note.order_id) : undefined;
      if (note?.order && balance !== undefined) {
        note.order.remaining_balance = new Prisma.Decimal(balance);
      }
    }
  }

  const byRoute = new Map<number, typeof stops>();
  for (const stop of stops) {
    byRoute.set(stop.route_id, [...(byRoute.get(stop.route_id) ?? []), stop]);
  }
  // Prisma returns Decimal columns — normalise to number so the pure helper
  // (which expects number | string | null) accepts them.
  return new Map(
    [...byRoute].map(([route_id, own]) => [
      route_id,
      aggregateRouteTotals(
        own.map((s) => ({
          is_prepaid: deriveStopIsPrepaid(s),
          collected_amount: Number(s.collected_amount ?? 0),
          anticipo_amount: Number(s.anticipo_amount ?? 0),
          change_amount: Number(s.change_amount ?? 0),
          withholding_amount: Number(s.withholding_amount ?? 0),
          credit_amount: Number(s.credit_amount ?? 0),
          dispatch_note_grand_total: Number(s.dispatch_note?.grand_total ?? 0),
          result: s.result,
          partial_collection_mode: s.partial_collection_mode,
          undelivered_amount: Number(s.undelivered_amount ?? 0),
          order_id: s.dispatch_note?.order_id,
          order_remaining_balance:
            s.dispatch_note?.order?.remaining_balance == null
              ? null
              : Number(s.dispatch_note.order.remaining_balance),
        })),
      ),
    ]),
  );
}

/** Final totals: they never change again. */
export const isFinalRoute = (status: string): boolean =>
  status === 'closed' || status === 'voided';

/**
 * QUI-1376 — the routes as they must be read: while a route is open, «Total a
 * recaudar» follows the live balance of its orders, so an advance received
 * after planning it is not collected again. A finished route keeps what it saved.
 */
export async function withLiveRouteTotals<
  R extends {
    id: number;
    status: string;
    total_to_collect: Prisma.Decimal | null;
    total_prepaid: Prisma.Decimal | null;
  },
>(prismaClient: RouteStopsClient, routes: R[]): Promise<R[]> {
  const open_ids = routes.filter((r) => !isFinalRoute(r.status)).map((r) => r.id);
  if (open_ids.length === 0) return routes;
  const totals = await readLiveRouteTotals(prismaClient, open_ids);
  return routes.map((route) => {
    const live = isFinalRoute(route.status) ? undefined : totals.get(route.id);
    return live
      ? {
          ...route,
          total_to_collect: new Prisma.Decimal(live.total_to_collect),
          total_prepaid: new Prisma.Decimal(live.total_prepaid),
        }
      : route;
  });
}

/**
 * Recompute and persist the parent `dispatch_routes` aggregate columns
 * (total_collected, total_to_collect, total_prepaid, total_credit,
 * total_withholdings, total_changes) from the current stop set.
 *
 * No-op when the route is closed/voided (its totals are final).
 * Single owner shared by `RouteFlowService` (settle / release / close) and the
 * remisión flow (QUI-1130: void / off-route delivery release the stop).
 */
export async function refreshDispatchRouteTotals(
  prismaClient: RouteStopsClient,
  route_id: number,
  orderBalances?: ReadonlyMap<number, number>,
): Promise<void> {
  const route = await prismaClient.dispatch_routes.findFirst({
    where: { id: route_id },
    select: { status: true },
  });
  if (!route || isFinalRoute(route.status)) return;

  const totals =
    (await readLiveRouteTotals(prismaClient, [route_id], orderBalances)).get(
      route_id,
    ) ?? aggregateRouteTotals([]);

  await prismaClient.dispatch_routes.update({
    where: { id: route_id },
    data: {
      total_collected: totals.total_collected,
      total_to_collect: totals.total_to_collect,
      total_prepaid: totals.total_prepaid,
      // `total_credit` es un espejo denormalizado de `credit_amount` de las
      // paradas, que la liquidación ya no escribe: para toda ruta nueva vale
      // 0. Se conserva para que el espejo siga coherente con
      // `aggregateRouteTotals` y para no alterar las rutas históricas
      // (todas cerradas) que sí acumularon crédito antes de la regla.
      total_credit: totals.total_credit,
      total_withholdings: totals.total_withholdings,
      total_changes: totals.total_changes,
      updated_at: new Date(),
    },
  });
}

/** Stop states that still reserve the remisión AND can be released. */
const RELEASABLE_STOP_STATUSES = ['pending', 'in_progress'] as const;
/** Route states whose stops can still be released (see `releaseStop`). */
const OPEN_ROUTE_STATUSES = ['draft', 'dispatched', 'in_transit'] as const;

export type NoteStopReleaseCause = 'note_voided' | 'note_delivered_off_route';

export interface ReleasedNoteStop {
  stop_id: number;
  route: CarrierRouteNoticeRow;
}

/**
 * QUI-1130 — when a remisión leaves the route flow on its own (it is voided,
 * or delivered outside the planilla), its still-open stop must stop reserving
 * it. Releases every `pending`/`in_progress` stop of the note on an open route
 * (`draft`/`dispatched`/`in_transit`) exactly like `RouteFlowService.releaseStop`
 * does: conditional write (`status` unchanged since the read), `released` +
 * `result='released'`, one `dispatch_route_stop_history` row (`action` = the
 * cause) and the route aggregates refreshed.
 *
 * Settled stops (`delivered`/`rejected`/`partial`) are never touched: their
 * cash already hit the ledger. Closed/voided routes are never touched.
 *
 * Runs inside the caller's transaction so the remisión status change and the
 * release are all-or-nothing. A stop that changed state between the read and
 * the write (a concurrent settle) is skipped, not overwritten. Returns the
 * released stops so the caller can notify the route's carrier post-commit.
 */
export async function releaseOpenStopsOfNoteInTx(
  tx: RouteStopsClient,
  params: {
    dispatch_note_id: number;
    cause: NoteStopReleaseCause;
    reason: string;
    user_id: number | null | undefined;
  },
): Promise<ReleasedNoteStop[]> {
  const stops = await tx.dispatch_route_stops.findMany({
    where: {
      dispatch_note_id: params.dispatch_note_id,
      status: { in: [...RELEASABLE_STOP_STATUSES] },
      route: { status: { in: [...OPEN_ROUTE_STATUSES] } },
    },
    select: {
      id: true,
      status: true,
      route: {
        select: {
          id: true,
          route_number: true,
          is_carrier_route: true,
          driver_user_id: true,
          is_primary_driver_external: true,
        },
      },
    },
    orderBy: { id: 'asc' },
  });

  const released: ReleasedNoteStop[] = [];
  const now = new Date();
  for (const stop of stops) {
    const guard = await tx.dispatch_route_stops.updateMany({
      where: { id: stop.id, status: stop.status },
      data: {
        status: 'released',
        result: 'released',
        released_at: now,
        updated_at: now,
      },
    });
    if (guard.count === 0) continue;
    await tx.dispatch_route_stop_history.create({
      data: {
        stop_id: stop.id,
        action: params.cause,
        from_status: stop.status,
        to_status: 'released',
        reason: params.reason,
        released_by: params.user_id ?? null,
      },
    });
    released.push({ stop_id: stop.id, route: stop.route });
  }

  const route_ids = [...new Set(released.map((r) => r.route.id))];
  for (const route_id of route_ids) {
    await refreshDispatchRouteTotals(tx, route_id);
  }
  return released;
}
