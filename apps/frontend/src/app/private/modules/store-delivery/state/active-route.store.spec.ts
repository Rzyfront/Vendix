import { TestBed } from '@angular/core/testing';
import { Observable, of } from 'rxjs';
import { ActiveRouteStore } from './active-route.store';
import { RepartosService } from '../services/repartos.service';
import { PoolSseService, parseRouteAssignmentEvent } from '../services/pool-sse.service';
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
