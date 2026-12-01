import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { Subject } from 'rxjs';

import {
  RouteStepComponent,
  isRouteAssignable,
} from './route-step.component';
import { PlanillasRutasService } from '../../../planillas-rutas/services/planillas-rutas.service';
import {
  DispatchRoute,
  DispatchRouteQuery,
  PaginatedDispatchRoutesResponse,
} from '../../../planillas-rutas/interfaces/planilla.interface';
import {
  DispatchNoteWizardService,
  WizardRouteMode,
} from '../../services/dispatch-note-wizard.service';

function route(id: number, status: DispatchRoute['status'], extra: Partial<DispatchRoute> = {}): DispatchRoute {
  return { id, status, route_number: `PLN${id}`, ...extra } as DispatchRoute;
}

function page(
  data: DispatchRoute[],
  pagination: Partial<PaginatedDispatchRoutesResponse['pagination']> = {},
): PaginatedDispatchRoutesResponse {
  return {
    data,
    pagination: { total: data.length, page: 1, limit: 20, totalPages: 1, ...pagination },
  };
}

describe('isRouteAssignable', () => {
  it('is true for draft and dispatched', () => {
    expect(isRouteAssignable({ status: 'draft' })).toBeTrue();
    expect(isRouteAssignable({ status: 'dispatched' })).toBeTrue();
  });

  it('accepts in_transit only on carrier routes', () => {
    expect(isRouteAssignable({ status: 'in_transit', is_carrier_route: true })).toBeTrue();
    expect(isRouteAssignable({ status: 'in_transit', is_carrier_route: false })).toBeFalse();
    expect(isRouteAssignable({ status: 'in_transit' })).toBeFalse();
  });

  it('is false for closed and voided', () => {
    expect(isRouteAssignable({ status: 'closed' })).toBeFalse();
    expect(isRouteAssignable({ status: 'voided' })).toBeFalse();
  });
});

describe('RouteStepComponent', () => {
  /** One controllable response per call, split by block. */
  interface Call {
    query: DispatchRouteQuery;
    res$: Subject<PaginatedDispatchRoutesResponse>;
    observed: () => boolean;
  }
  let openCalls: Call[];
  let finishedCalls: Call[];
  let listSpy: jasmine.Spy;
  let wizardStub: {
    routeMode: ReturnType<typeof signal<WizardRouteMode>>;
    selectedRouteId: ReturnType<typeof signal<number | null>>;
    selectedRouteLabel: ReturnType<typeof signal<string | null>>;
    newRouteDraft: ReturnType<typeof signal<null>>;
    setRouteMode: (m: WizardRouteMode) => void;
    setSelectedRouteId: (id: number | null, label?: string | null) => void;
    setNewRouteDraft: jasmine.Spy;
  };

  const isFinished = (q: DispatchRouteQuery) =>
    Array.isArray(q.status) && q.status.includes('closed');

  function create(): RouteStepComponent {
    return TestBed.createComponent(RouteStepComponent).componentInstance;
  }
  const lastOpen = () => openCalls[openCalls.length - 1];
  const lastFinished = () => finishedCalls[finishedCalls.length - 1];
  function respond(call: Call, res: PaginatedDispatchRoutesResponse): void {
    call.res$.next(res);
    call.res$.complete();
  }

  beforeEach(() => {
    openCalls = [];
    finishedCalls = [];
    listSpy = jasmine.createSpy('list').and.callFake((query: DispatchRouteQuery) => {
      const res$ = new Subject<PaginatedDispatchRoutesResponse>();
      const call: Call = { query, res$, observed: () => res$.observed };
      (isFinished(query) ? finishedCalls : openCalls).push(call);
      return res$.asObservable();
    });
    wizardStub = {
      routeMode: signal<WizardRouteMode>('none'),
      selectedRouteId: signal<number | null>(null),
      selectedRouteLabel: signal<string | null>(null),
      newRouteDraft: signal(null),
      setRouteMode(m) {
        this.routeMode.set(m);
      },
      setSelectedRouteId(id, label = null) {
        this.selectedRouteId.set(id);
        this.selectedRouteLabel.set(label);
      },
      setNewRouteDraft: jasmine.createSpy('setNewRouteDraft'),
    };

    TestBed.configureTestingModule({
      providers: [
        { provide: PlanillasRutasService, useValue: { list: listSpy } },
        { provide: DispatchNoteWizardService, useValue: wizardStub },
      ],
    });
    TestBed.overrideComponent(RouteStepComponent, {
      set: { template: '', imports: [] },
    });
  });

  it('requests open routes first and closed/voided apart', () => {
    const cmp = create();
    cmp.onModeChange('existing');

    expect(lastOpen().query).toEqual(
      jasmine.objectContaining({ status: ['draft', 'dispatched', 'in_transit'], limit: 20, page: 1 }),
    );
    expect(lastFinished().query).toEqual(
      jasmine.objectContaining({ status: ['closed', 'voided'], limit: 5, page: 1 }),
    );

    respond(lastOpen(), page([route(1, 'draft')]));
    respond(lastFinished(), page([route(9, 'closed')], { total: 8 }));

    expect(cmp.routes().map((r) => r.id)).toEqual([1]);
    expect(cmp.finishedRoutes().map((r) => r.id)).toEqual([9]);
    expect(cmp.finishedRemaining()).toBe(7);
    expect(cmp.loadingRoutes()).toBeFalse();
  });

  it('keeps the latest search when an older response arrives later (no race)', () => {
    const cmp = create();
    cmp.onRouteSearch('A');
    const openA = lastOpen();
    const finA = lastFinished();

    cmp.onRouteSearch('B');
    const openB = lastOpen();
    const finB = lastFinished();
    expect(openB.query.search).toBe('B');

    // A was cancelled by the switchMap.
    expect(openA.observed()).toBeFalse();
    expect(finA.observed()).toBeFalse();
    expect(cmp.loadingRoutes()).toBeTrue();

    respond(openB, page([route(2, 'draft')]));
    // Still waiting for B's second block.
    expect(cmp.loadingRoutes()).toBeTrue();
    respond(finB, page([]));

    respond(openA, page([route(1, 'draft')]));
    respond(finA, page([]));

    expect(cmp.routes().map((r) => r.id)).toEqual([2]);
    expect(cmp.loadingRoutes()).toBeFalse();
    expect(cmp.searchQuery()).toBe('B');
  });

  it('"Ver más" requests the next page with the same query and appends', () => {
    const cmp = create();
    cmp.onRouteSearch('ruta');
    respond(lastOpen(), page([route(1, 'draft')], { totalPages: 2, total: 21 }));
    respond(lastFinished(), page([route(9, 'voided')]));
    expect(cmp.hasMore()).toBeTrue();

    cmp.onLoadMore();
    expect(cmp.loadingMore()).toBeTrue();
    expect(cmp.routes().length).toBe(1);
    expect(lastOpen().query).toEqual(jasmine.objectContaining({ search: 'ruta', page: 2 }));
    // Only page 1 asks for closed/voided.
    expect(finishedCalls.length).toBe(1);

    respond(lastOpen(), page([route(2, 'dispatched')], { page: 2, totalPages: 2, total: 21 }));

    expect(cmp.routes().map((r) => r.id)).toEqual([1, 2]);
    expect(cmp.finishedRoutes().map((r) => r.id)).toEqual([9]);
    expect(cmp.hasMore()).toBeFalse();
    expect(cmp.loadingMore()).toBeFalse();
  });

  it('a new search replaces both blocks after "Ver más"', () => {
    const cmp = create();
    cmp.onRouteSearch('');
    respond(lastOpen(), page([route(1, 'draft')], { totalPages: 2 }));
    respond(lastFinished(), page([route(9, 'closed')]));
    cmp.onLoadMore();
    respond(lastOpen(), page([route(2, 'draft')], { page: 2, totalPages: 2 }));

    cmp.onRouteSearch('x');
    respond(lastOpen(), page([route(3, 'draft')]));
    respond(lastFinished(), page([]));

    expect(cmp.routes().map((r) => r.id)).toEqual([3]);
    expect(cmp.finishedRoutes()).toEqual([]);
    expect(cmp.page()).toBe(1);
  });

  it('an error does not kill the stream: a later search loads', () => {
    const cmp = create();
    cmp.onRouteSearch('A');
    lastOpen().res$.error(new Error('boom'));
    respond(lastFinished(), page([]));
    expect(cmp.routes()).toEqual([]);
    expect(cmp.loadingRoutes()).toBeFalse();

    cmp.onRouteSearch('B');
    respond(lastOpen(), page([route(5, 'draft')]));
    respond(lastFinished(), page([]));
    expect(cmp.routes().map((r) => r.id)).toEqual([5]);
  });

  it('a failing closed/voided request keeps the open list', () => {
    const cmp = create();
    cmp.onRouteSearch('');
    respond(lastOpen(), page([route(1, 'draft')]));
    lastFinished().res$.error(new Error('boom'));

    expect(cmp.routes().map((r) => r.id)).toEqual([1]);
    expect(cmp.finishedRoutes()).toEqual([]);
  });

  it('labels the mode options as "ruta", never "planilla" (QUI-720)', () => {
    const cmp = create();
    const labels = cmp.modeOptions.map((o) => `${o.label} ${o.description}`).join(' ');

    expect(labels).toContain('Ruta existente');
    expect(labels).toContain('Nueva ruta');
    expect(labels.toLowerCase()).not.toContain('planilla');
  });

  it('ignores non-assignable routes and stores id + readable label for assignable ones', () => {
    const cmp = create();

    cmp.onPickRoute(route(2, 'closed'));
    cmp.onPickRoute(route(3, 'in_transit', { is_carrier_route: false }));
    expect(wizardStub.selectedRouteId()).toBeNull();

    cmp.onPickRoute(route(1, 'draft', { route_number: 'PLN2610280001', route_code: 'dividivi' }));
    expect(wizardStub.selectedRouteId()).toBe(1);
    expect(wizardStub.selectedRouteLabel()).toBe('PLN2610280001 · dividivi');

    cmp.onPickRoute(route(4, 'in_transit', { is_carrier_route: true, route_number: 'PLN4' }));
    expect(wizardStub.selectedRouteId()).toBe(4);
    expect(wizardStub.selectedRouteLabel()).toBe('PLN4');
  });

  it('explains why a route is disabled', () => {
    const cmp = create();
    expect(cmp.unassignableReason(route(1, 'closed'))).toBe('Ruta cerrada o anulada');
    expect(cmp.unassignableReason(route(2, 'in_transit'))).toContain('En ruta si es de Repartos');
  });

  it('shows the planned date as a date-only value, not raw ISO', () => {
    const cmp = create();
    const meta = cmp.routeMeta(route(1, 'draft', { planned_date: '2026-10-28T00:00:00.000Z' }));
    expect(meta).not.toContain('T00:00');
    expect(meta).toContain('2026');
    expect(cmp.routeMeta(route(2, 'draft', { planned_date: '' }))).toBe('');
  });

  it('empty messages differ with and without a search', () => {
    const cmp = create();
    cmp.onRouteSearch('');
    respond(lastOpen(), page([]));
    respond(lastFinished(), page([]));
    expect(cmp.emptyMessage()).toBe('No hay rutas registradas.');

    cmp.onRouteSearch('zzz');
    expect(cmp.emptyMessage()).toBeNull(); // loading
    respond(lastOpen(), page([]));
    respond(lastFinished(), page([]));
    expect(cmp.emptyMessage()).toBe('No hay rutas que coincidan con "zzz".');

    cmp.onRouteSearch('');
    respond(lastOpen(), page([]));
    respond(lastFinished(), page([route(9, 'closed')]));
    expect(cmp.emptyMessage()).toBe('No hay rutas en Borrador, Despachada o En ruta.');
  });
});
