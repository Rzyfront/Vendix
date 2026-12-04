import { TestBed } from '@angular/core/testing';
import { Observable, Subject, of, throwError } from 'rxjs';
import { ActiveRouteStore } from './active-route.store';
import { RepartosApiError, RepartosService } from '../services/repartos.service';
import {
  PoolSseService,
  parseRouteAssignmentEvent,
  parseRouteUpdatedEvent,
  routeUpdatedMessage,
} from '../services/pool-sse.service';
import { StreamTicketService } from '../../../../core/services/stream-ticket.service';
import type {
  CarrierActiveRouteResponse,
  DispatchRoute,
  RouteHistoryResponse,
} from '../interfaces/repartos.interface';

/**
 * QUI-660 — the Repartos app can operate a route the store assigned to the
 * carrier (`selectedRouteId`) besides their own pool route (`null`).
 */
describe('ActiveRouteStore — assigned routes (QUI-660)', () => {
  const route = (
    id: number,
    isCarrierRoute: boolean,
    status: DispatchRoute['status'] = 'dispatched',
  ): DispatchRoute =>
    ({
      id,
      route_number: `PLN-${id}`,
      status,
      is_carrier_route: isCarrierRoute,
    }) as DispatchRoute;

  const activeResponse = (r: DispatchRoute | null): CarrierActiveRouteResponse =>
    ({ route: r, stops: [], payout: null }) as unknown as CarrierActiveRouteResponse;

  const history = (rows: DispatchRoute[]): RouteHistoryResponse =>
    ({ data: rows, meta: { total: rows.length } }) as unknown as RouteHistoryResponse;

  let getMyActiveRoute: jasmine.Spy<(id?: number | null) => Observable<CarrierActiveRouteResponse>>;
  let getRouteHistory: jasmine.Spy;
  let poolRoute: DispatchRoute | null;
  let assigned: DispatchRoute[];
  let store: ActiveRouteStore;

  beforeEach(() => {
    poolRoute = null;
    assigned = [];
    getMyActiveRoute = jasmine
      .createSpy('getMyActiveRoute')
      .and.callFake((id?: number | null) =>
        of(
          activeResponse(
            id == null ? poolRoute : (assigned.find((r) => r.id === id) ?? null),
          ),
        ),
      );
    getRouteHistory = jasmine
      .createSpy('getRouteHistory')
      .and.callFake(() => of(history(assigned)));

    TestBed.configureTestingModule({
      providers: [
        ActiveRouteStore,
        {
          provide: RepartosService,
          useValue: { getMyActiveRoute, getRouteHistory },
        },
      ],
    });
    store = TestBed.inject(ActiveRouteStore);
  });

  it('keeps the pool route by default (no route_id) and lists assigned routes as active', () => {
    poolRoute = route(1, true);
    assigned = [route(1, true), route(7, false)];

    store.resolve();

    expect(getMyActiveRoute).toHaveBeenCalledWith(null);
    expect(getRouteHistory).toHaveBeenCalledWith({ page: 1, limit: 50, active: true });
    expect(store.selectedRouteId()).toBeNull();
    expect(store.activeRoute()?.id).toBe(1);
    expect(store.hasPoolRoute()).toBeTrue();
    // Only panel routes count as "assigned"; the pool route is excluded.
    expect(store.assignedRoutes().map((r) => r.id)).toEqual([7]);
  });

  it('auto-selects the first assigned route when there is no pool route', () => {
    assigned = [route(7, false), route(8, false)];

    store.resolve();

    expect(store.selectedRouteId()).toBe(7);
    expect(getMyActiveRoute).toHaveBeenCalledWith(7);
    expect(store.activeRoute()?.id).toBe(7);
    expect(store.isAssignedSelected()).toBeTrue();
  });

  it('select(id) reloads that route and select(null) goes back to the pool route', () => {
    poolRoute = route(1, true);
    assigned = [route(7, false)];
    store.resolve();

    store.select(7);
    expect(store.activeRoute()?.id).toBe(7);

    store.select(null);
    expect(store.activeRoute()?.id).toBe(1);
    expect(getMyActiveRoute.calls.mostRecent().args[0]).toBeNull();
  });

  it('falls back to the pool route when the selected assigned route is removed', () => {
    poolRoute = route(1, true);
    assigned = [route(7, false)];
    store.resolve();
    store.select(7);

    assigned = [];
    store.refreshAssigned();

    expect(store.selectedRouteId()).toBeNull();
    expect(store.assignedRoutes()).toEqual([]);
    expect(store.activeRoute()?.id).toBe(1);
  });

  it('selectPoolRoute() reloads the pool route even with an assigned route selected (claim)', () => {
    poolRoute = route(1, true);
    assigned = [route(7, false)];
    store.resolve();
    store.select(7);

    store.selectPoolRoute();

    expect(store.selectedRouteId()).toBeNull();
    expect(store.activeRoute()?.id).toBe(1);
  });

  it('refreshAssigned({ keepSelection }) updates the chips without leaving the closed route', () => {
    poolRoute = route(1, true);
    assigned = [route(7, false)];
    store.resolve();
    store.select(7);
    const loads = getMyActiveRoute.calls.count();

    // The assigned route was just closed: it is no longer active.
    assigned = [];
    store.refreshAssigned({ keepSelection: true });

    expect(store.assignedRoutes()).toEqual([]);
    expect(store.selectedRouteId()).toBe(7);
    expect(store.activeRoute()?.id).toBe(7);
    expect(getMyActiveRoute.calls.count()).toBe(loads);
  });

  it('switching routes clears the previous route before the new one arrives (r4)', () => {
    poolRoute = route(1, true);
    assigned = [route(7, false)];
    store.resolve();
    expect(store.activeRoute()?.id).toBe(1);

    const pending = new Subject<CarrierActiveRouteResponse>();
    getMyActiveRoute.and.callFake(() => pending.asObservable());
    store.select(7);

    expect(store.selectedRouteId()).toBe(7);
    expect(store.loading()).toBeTrue();
    expect(store.activeRoute()).toBeNull();
    expect(store.stops()).toEqual([]);
    expect(store.payout()).toBeNull();
    expect(store.selectedRouteReady()).toBeFalse();
    expect(store.assignedRoutes().map((r) => r.id)).toEqual([7]);

    pending.next(activeResponse(assigned[0]));
    expect(store.activeRoute()?.id).toBe(7);
    expect(store.selectedRouteReady()).toBeTrue();
  });

  it('selectPoolRoute() from an assigned route clears it before the pool route arrives (r4)', () => {
    poolRoute = route(1, true);
    assigned = [route(7, false)];
    store.resolve();
    store.select(7);
    expect(store.activeRoute()?.id).toBe(7);

    const pending = new Subject<CarrierActiveRouteResponse>();
    getMyActiveRoute.and.callFake(() => pending.asObservable());
    store.selectPoolRoute();

    expect(store.selectedRouteId()).toBeNull();
    expect(store.activeRoute()).toBeNull();
    expect(store.selectedRouteReady()).toBeFalse();

    pending.next(activeResponse(poolRoute));
    expect(store.activeRoute()?.id).toBe(1);
    expect(store.selectedRouteReady()).toBeTrue();
  });

  describe('load failures (r3)', () => {
    const apiError = (errorCode: string | null, status: number): RepartosApiError =>
      Object.assign(new Error(errorCode ? 'No encontrada' : 'Sin conexión'), {
        errorCode,
        original: { status },
      });

    it('404 CARRIER_NO_ACTIVE_ROUTE on the assigned route → back to the pool route', () => {
      poolRoute = route(1, true);
      assigned = [route(7, false)];
      store.resolve();
      store.select(7);

      getMyActiveRoute.and.callFake((id?: number | null) =>
        id == null
          ? of(activeResponse(poolRoute))
          : throwError(() => apiError('CARRIER_NO_ACTIVE_ROUTE', 404)),
      );
      store.refresh();

      expect(store.selectedRouteId()).toBeNull();
      expect(store.activeRoute()?.id).toBe(1);
      expect(store.loadError()).toBeNull();
    });

    it('P1-1: 404 SYS_RECORD_MISSING_001 (data safety net) keeps the assigned route selected and exposes loadError', () => {
      poolRoute = route(1, true);
      assigned = [route(7, false)];
      store.resolve();
      store.select(7);

      getMyActiveRoute.and.callFake((id?: number | null) =>
        id == null
          ? of(activeResponse(poolRoute))
          : throwError(() => apiError('SYS_RECORD_MISSING_001', 404)),
      );
      store.refresh();

      expect(store.selectedRouteId()).toBe(7);
      expect(store.loadError()).toBe('No encontrada');
    });

    it('plain 404 without code still means "no active route" (previous behavior)', () => {
      poolRoute = route(1, true);
      assigned = [route(7, false)];
      store.resolve();
      store.select(7);

      getMyActiveRoute.and.callFake((id?: number | null) =>
        id == null
          ? of(activeResponse(poolRoute))
          : throwError(() => apiError(null, 404)),
      );
      store.refresh();

      expect(store.selectedRouteId()).toBeNull();
      expect(store.activeRoute()?.id).toBe(1);
    });

    it('network error on the assigned route → keeps the selection with an empty state, exposes loadError', () => {
      poolRoute = route(1, true);
      assigned = [route(7, false)];
      store.resolve();
      expect(store.activeRoute()?.id).toBe(1);
      const callsBefore = getMyActiveRoute.calls.count();

      getMyActiveRoute.and.callFake(() => throwError(() => apiError(null, 0)));
      store.select(7);

      expect(store.selectedRouteId()).toBe(7);
      // r4: the pool route is never shown under the chip of route 7.
      expect(store.activeRoute()).toBeNull();
      expect(store.stops()).toEqual([]);
      expect(store.payout()).toBeNull();
      expect(store.selectedRouteReady()).toBeFalse();
      expect(store.loadError()).toBe('Sin conexión');
      expect(store.loading()).toBeFalse();
      // No silent reload against the pool route.
      expect(getMyActiveRoute.calls.count()).toBe(callsBefore + 1);
      expect(getMyActiveRoute.calls.mostRecent().args[0]).toBe(7);
      expect(store.assignedRoutes().map((r) => r.id)).toEqual([7]);

      // Retry succeeds → route 7 loaded, error cleared.
      getMyActiveRoute.and.callFake((id?: number | null) =>
        of(activeResponse(id === 7 ? assigned[0] : poolRoute)),
      );
      store.retry();
      expect(store.loadError()).toBeNull();
      expect(store.selectedRouteId()).toBe(7);
      expect(store.activeRoute()?.id).toBe(7);
      expect(store.selectedRouteReady()).toBeTrue();
    });

    it('network error while refreshing the same route keeps its data', () => {
      assigned = [route(7, false)];
      store.resolve();
      expect(store.activeRoute()?.id).toBe(7);

      getMyActiveRoute.and.callFake(() => throwError(() => apiError(null, 0)));
      store.refresh();

      expect(store.selectedRouteId()).toBe(7);
      expect(store.activeRoute()?.id).toBe(7);
      expect(store.loadError()).toBe('Sin conexión');
    });

    it('refreshAssigned failure keeps the previous list and exposes assignedError', () => {
      poolRoute = route(1, true);
      assigned = [route(7, false)];
      store.resolve();

      getRouteHistory.and.callFake(() => throwError(() => apiError(null, 503)));
      store.refreshAssigned();

      expect(store.assignedRoutes().map((r) => r.id)).toEqual([7]);
      expect(store.assignedError()).toBe('Sin conexión');
    });
  });

  describe('canReorderStops (P2-4, same gate as the backend)', () => {
    it('allows reordering the pool route while in transit', () => {
      poolRoute = route(1, true, 'in_transit');
      store.resolve();
      expect(store.canReorderStops()).toBeTrue();
    });

    it('blocks reordering an assigned route in transit', () => {
      assigned = [route(7, false, 'in_transit')];
      store.resolve();
      expect(store.activeRoute()?.id).toBe(7);
      expect(store.canReorderStops()).toBeFalse();
    });

    it('allows reordering an assigned route while dispatched', () => {
      assigned = [route(7, false, 'dispatched')];
      store.resolve();
      expect(store.canReorderStops()).toBeTrue();
    });

    it('is false without an active route', () => {
      store.resolve();
      expect(store.canReorderStops()).toBeFalse();
    });
  });
});

describe('PoolSseService.disconnect (QUI-660)', () => {
  it('clears the last assignment so a remounted shell does not repeat the toast', () => {
    TestBed.configureTestingModule({
      providers: [PoolSseService, { provide: StreamTicketService, useValue: {} }],
    });
    const sse = TestBed.inject(PoolSseService);
    sse.routeAssigned.set({ type: 'route_assigned', route_id: 7, route_number: 'PLN-7' });

    sse.disconnect();

    expect(sse.routeAssigned()).toBeNull();
    expect(sse.connectionState()).toBe('closed');
  });
});

describe('parseRouteAssignmentEvent (QUI-660)', () => {
  it('parses targeted assignment events', () => {
    expect(
      parseRouteAssignmentEvent(
        JSON.stringify({ type: 'route_assigned', route_id: 7, route_number: 'PLN-7', driver_user_id: 5 }),
      ),
    ).toEqual({ type: 'route_assigned', route_id: 7, route_number: 'PLN-7' });
    expect(
      parseRouteAssignmentEvent(
        JSON.stringify({ type: 'route_unassigned', route_id: 7, route_number: 'PLN-7' }),
      )?.type,
    ).toBe('route_unassigned');
  });

  it('treats pool_changed and non-JSON payloads as pool nudges (null)', () => {
    expect(parseRouteAssignmentEvent(JSON.stringify({ type: 'pool_changed' }))).toBeNull();
    expect(parseRouteAssignmentEvent('ping')).toBeNull();
  });
});

describe('parseRouteUpdatedEvent (QUI-660 r3)', () => {
  it('parses the targeted route_updated event', () => {
    expect(
      parseRouteUpdatedEvent(
        JSON.stringify({
          type: 'route_updated',
          route_id: 7,
          route_number: 'PLN-7',
          driver_user_id: 5,
          change: 'dispatched',
        }),
      ),
    ).toEqual({ type: 'route_updated', route_id: 7, route_number: 'PLN-7', change: 'dispatched' });
  });

  it('unknown change → edited; other payloads → null', () => {
    expect(
      parseRouteUpdatedEvent(JSON.stringify({ type: 'route_updated', route_id: 7, change: 'x' }))
        ?.change,
    ).toBe('edited');
    expect(parseRouteUpdatedEvent(JSON.stringify({ type: 'pool_changed' }))).toBeNull();
    expect(
      parseRouteUpdatedEvent(JSON.stringify({ type: 'route_assigned', route_id: 7 })),
    ).toBeNull();
    expect(parseRouteUpdatedEvent('ping')).toBeNull();
    // The assignment parser ignores route_updated (no double handling).
    expect(
      parseRouteAssignmentEvent(JSON.stringify({ type: 'route_updated', route_id: 7 })),
    ).toBeNull();
  });

  it('toast copy by change', () => {
    const ev = (change: 'dispatched' | 'voided' | 'reordered') =>
      routeUpdatedMessage({ type: 'route_updated', route_id: 7, route_number: 'PLN-7', change });
    expect(ev('dispatched')).toBe('La tienda despachó la planilla PLN-7');
    expect(ev('voided')).toBe('La tienda anuló la planilla PLN-7');
    expect(ev('reordered')).toBe('La tienda actualizó la planilla PLN-7');
  });
});
