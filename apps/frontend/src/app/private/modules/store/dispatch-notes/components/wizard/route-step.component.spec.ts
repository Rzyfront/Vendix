import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { Subject } from 'rxjs';

import {
  RouteStepComponent,
  isRouteAssignable,
  routeDisplayLabel,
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

  it('is false for in_transit, closed and voided', () => {
    expect(isRouteAssignable({ status: 'in_transit' })).toBeFalse();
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
  let assignableCalls: Call[];
  let nonAssignableCalls: Call[];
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

  const isNonAssignable = (q: DispatchRouteQuery) =>
    Array.isArray(q.status) && q.status.includes('closed');

  function create(): RouteStepComponent {
    return TestBed.createComponent(RouteStepComponent).componentInstance;
  }
  const lastAssignable = () => assignableCalls[assignableCalls.length - 1];
  const lastNonAssignable = () => nonAssignableCalls[nonAssignableCalls.length - 1];
  function respond(call: Call, res: PaginatedDispatchRoutesResponse): void {
    call.res$.next(res);
    call.res$.complete();
  }

  beforeEach(() => {
    assignableCalls = [];
    nonAssignableCalls = [];
    listSpy = jasmine.createSpy('list').and.callFake((query: DispatchRouteQuery) => {
      const res$ = new Subject<PaginatedDispatchRoutesResponse>();
      const call: Call = { query, res$, observed: () => res$.observed };
      (isNonAssignable(query) ? nonAssignableCalls : assignableCalls).push(call);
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

  it('requests draft/dispatched first and in_transit/closed/voided apart', () => {
    const cmp = create();
    cmp.onModeChange('existing');

    expect(lastAssignable().query).toEqual(
      jasmine.objectContaining({ status: ['draft', 'dispatched'], limit: 20, page: 1 }),
    );
    expect(lastNonAssignable().query).toEqual(
      jasmine.objectContaining({ status: ['in_transit', 'closed', 'voided'], limit: 5, page: 1 }),
    );

    respond(lastAssignable(), page([route(1, 'draft')]));
    respond(lastNonAssignable(), page([route(9, 'closed')], { total: 8 }));

    expect(cmp.routes().map((r) => r.id)).toEqual([1]);
    expect(cmp.nonAssignableRoutes().map((r) => r.id)).toEqual([9]);
    expect(cmp.nonAssignableRemaining()).toBe(7);
    expect(cmp.loadingRoutes()).toBeFalse();
  });

  it('keeps the latest search when an older response arrives later (no race)', () => {
    const cmp = create();
    cmp.onRouteSearch('A');
    const openA = lastAssignable();
    const finA = lastNonAssignable();

    cmp.onRouteSearch('B');
    const openB = lastAssignable();
    const finB = lastNonAssignable();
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
    respond(lastAssignable(), page([route(1, 'draft')], { totalPages: 2, total: 21 }));
    respond(lastNonAssignable(), page([route(9, 'voided')]));
    expect(cmp.hasMore()).toBeTrue();

    cmp.onLoadMore();
    expect(cmp.loadingMore()).toBeTrue();
    expect(cmp.routes().length).toBe(1);
    expect(lastAssignable().query).toEqual(
      jasmine.objectContaining({ search: 'ruta', page: 2, status: ['draft', 'dispatched'] }),
    );
    // Only page 1 asks for the non-assignable block.
    expect(nonAssignableCalls.length).toBe(1);

    respond(lastAssignable(), page([route(2, 'dispatched')], { page: 2, totalPages: 2, total: 21 }));

    expect(cmp.routes().map((r) => r.id)).toEqual([1, 2]);
    expect(cmp.nonAssignableRoutes().map((r) => r.id)).toEqual([9]);
    expect(cmp.hasMore()).toBeFalse();
    expect(cmp.loadingMore()).toBeFalse();
  });

  it('a new search replaces both blocks after "Ver más"', () => {
    const cmp = create();
    cmp.onRouteSearch('');
    respond(lastAssignable(), page([route(1, 'draft')], { totalPages: 2 }));
    respond(lastNonAssignable(), page([route(9, 'closed')]));
    cmp.onLoadMore();
    respond(lastAssignable(), page([route(2, 'draft')], { page: 2, totalPages: 2 }));

    cmp.onRouteSearch('x');
    respond(lastAssignable(), page([route(3, 'draft')]));
    respond(lastNonAssignable(), page([]));

    expect(cmp.routes().map((r) => r.id)).toEqual([3]);
    expect(cmp.nonAssignableRoutes()).toEqual([]);
    expect(cmp.page()).toBe(1);
  });

  it('an error does not kill the stream: a later search loads', () => {
    const cmp = create();
    cmp.onRouteSearch('A');
    lastAssignable().res$.error(new Error('boom'));
    respond(lastNonAssignable(), page([]));
    expect(cmp.routes()).toEqual([]);
    expect(cmp.loadingRoutes()).toBeFalse();
    expect(cmp.routesError()).toBe('No se pudieron cargar las rutas.');

    cmp.onRouteSearch('B');
    respond(lastAssignable(), page([route(5, 'draft')]));
    respond(lastNonAssignable(), page([]));
    expect(cmp.routes().map((r) => r.id)).toEqual([5]);
  });

  it('a failing non-assignable request keeps the assignable list', () => {
    const cmp = create();
    cmp.onRouteSearch('');
    respond(lastAssignable(), page([route(1, 'draft')]));
    lastNonAssignable().res$.error(new Error('boom'));

    expect(cmp.routes().map((r) => r.id)).toEqual([1]);
    expect(cmp.nonAssignableRoutes()).toEqual([]);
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
    cmp.onPickRoute(route(3, 'in_transit'));
    expect(wizardStub.selectedRouteId()).toBeNull();

    cmp.onPickRoute(route(1, 'draft', { route_number: 'PLN2610280001', route_code: 'dividivi' }));
    expect(wizardStub.selectedRouteId()).toBe(1);
    expect(wizardStub.selectedRouteLabel()).toBe('PLN2610280001 · dividivi');

    cmp.onPickRoute(route(4, 'dispatched', { route_number: 'PLN4' }));
    expect(wizardStub.selectedRouteId()).toBe(4);
    expect(wizardStub.selectedRouteLabel()).toBe('PLN4');
  });

  it('explains why a route is disabled', () => {
    const cmp = create();
    expect(cmp.unassignableReason(route(1, 'in_transit'))).toBe('Ruta en curso: ya salió a reparto.');
    expect(cmp.unassignableReason(route(2, 'closed'))).toBe('Ruta cerrada o anulada.');
    expect(cmp.unassignableReason(route(3, 'voided'))).toBe('Ruta cerrada o anulada.');
  });

  it('shows the planned date as a date-only value (UTC day), driver and plate', () => {
    const cmp = create();
    const meta = cmp.routeMeta(
      route(1, 'draft', {
        planned_date: '2026-10-28T00:00:00.000Z',
        driver_user: { first_name: 'Ana', last_name: 'Pérez' },
        vehicle: { plate: 'ABC123' },
      } as Partial<DispatchRoute>),
    );
    expect(meta).toBe('28/10/2026 · Ana Pérez · ABC123');
    expect(cmp.routeMeta(route(2, 'draft', { planned_date: '' }))).toBe('');
  });

  it('falls back to the external driver name in the meta line', () => {
    const cmp = create();
    expect(
      cmp.routeMeta(route(1, 'draft', { driver_user: null, external_driver_name: ' Luis ' })),
    ).toBe('Luis');
  });

  it('labels routes without an orphan separator when the code is blank', () => {
    expect(routeDisplayLabel({ route_number: 'PLN1', route_code: '   ' })).toBe('PLN1');
    expect(routeDisplayLabel({ route_number: 'PLN1', route_code: ' r1 ' })).toBe('PLN1 · r1');
  });

  it('maps the status to a readable label', () => {
    const cmp = create();
    expect(cmp.statusLabel(route(1, 'dispatched'))).toBe('Despachada');
    expect(cmp.statusLabel(route(2, 'in_transit'))).toBe('En ruta');
  });

  it('empty messages differ with and without a search', () => {
    const cmp = create();
    cmp.onRouteSearch('');
    respond(lastAssignable(), page([]));
    respond(lastNonAssignable(), page([]));
    expect(cmp.emptyMessage()).toBe('No hay rutas registradas.');

    cmp.onRouteSearch('zzz');
    expect(cmp.emptyMessage()).toBeNull(); // loading
    respond(lastAssignable(), page([]));
    respond(lastNonAssignable(), page([]));
    expect(cmp.emptyMessage()).toBe('No hay rutas que coincidan con "zzz".');

    cmp.onRouteSearch('');
    respond(lastAssignable(), page([]));
    respond(lastNonAssignable(), page([route(9, 'in_transit')]));
    expect(cmp.emptyMessage()).toBe('No hay rutas en Borrador o Despachada.');

    cmp.onRouteSearch('norte');
    respond(lastAssignable(), page([]));
    respond(lastNonAssignable(), page([route(9, 'closed')]));
    expect(cmp.emptyMessage()).toBe(
      'No hay rutas en Borrador o Despachada que coincidan con "norte".',
    );
  });

  it('a new search cancels an in-flight "Ver más" (page 2 never applies)', () => {
    const cmp = create();
    cmp.onRouteSearch('a');
    respond(lastAssignable(), page([route(1, 'draft')], { totalPages: 2 }));
    respond(lastNonAssignable(), page([]));

    cmp.onLoadMore();
    const more = lastAssignable();
    expect(cmp.loadingMore()).toBeTrue();

    cmp.onRouteSearch('b');
    expect(more.observed()).toBeFalse();
    expect(cmp.loadingMore()).toBeFalse();

    respond(lastAssignable(), page([route(7, 'draft')]));
    respond(lastNonAssignable(), page([]));
    respond(more, page([route(2, 'draft')], { page: 2, totalPages: 2 }));

    expect(cmp.routes().map((r) => r.id)).toEqual([7]);
    expect(cmp.page()).toBe(1);
    expect(cmp.loadingMore()).toBeFalse();
    expect(cmp.searchQuery()).toBe('b');
  });

  it('page-1 failure shows an error (no false empty state) and "Reintentar" reloads', () => {
    const cmp = create();
    cmp.onRouteSearch('x');
    lastAssignable().res$.error(new Error('boom'));
    respond(lastNonAssignable(), page([]));

    expect(cmp.routesError()).toBe('No se pudieron cargar las rutas.');
    expect(cmp.emptyMessage()).toBeNull();
    expect(cmp.loadingRoutes()).toBeFalse();

    const before = assignableCalls.length;
    cmp.onRetry();
    expect(cmp.routesError()).toBeNull();
    expect(assignableCalls.length).toBe(before + 1);
    expect(lastAssignable().query).toEqual(jasmine.objectContaining({ search: 'x', page: 1 }));

    respond(lastAssignable(), page([route(3, 'draft')]));
    respond(lastNonAssignable(), page([]));
    expect(cmp.routes().map((r) => r.id)).toEqual([3]);
    expect(cmp.routesError()).toBeNull();
  });

  it('"Ver más" failure keeps the list, warns, and retry asks the same page', () => {
    const cmp = create();
    cmp.onRouteSearch('');
    respond(lastAssignable(), page([route(1, 'draft')], { totalPages: 3 }));
    respond(lastNonAssignable(), page([]));

    cmp.onLoadMore();
    lastAssignable().res$.error(new Error('boom'));

    expect(cmp.routes().map((r) => r.id)).toEqual([1]);
    expect(cmp.loadMoreError()).toBe('No se pudieron cargar más rutas.');
    expect(cmp.routesError()).toBeNull();
    expect(cmp.loadingMore()).toBeFalse();
    expect(cmp.page()).toBe(1);

    cmp.onLoadMore();
    expect(cmp.loadMoreError()).toBeNull();
    expect(lastAssignable().query).toEqual(jasmine.objectContaining({ page: 2 }));
    respond(lastAssignable(), page([route(2, 'draft')], { page: 2, totalPages: 3 }));
    expect(cmp.routes().map((r) => r.id)).toEqual([1, 2]);
    expect(cmp.page()).toBe(2);
  });

  it('"Ver más" drops rows already listed', () => {
    const cmp = create();
    cmp.onRouteSearch('');
    respond(lastAssignable(), page([route(1, 'draft'), route(2, 'draft')], { totalPages: 2 }));
    respond(lastNonAssignable(), page([]));

    cmp.onLoadMore();
    respond(lastAssignable(), page([route(2, 'draft'), route(3, 'dispatched')], { page: 2, totalPages: 2 }));

    expect(cmp.routes().map((r) => r.id)).toEqual([1, 2, 3]);
  });

  it('clicking the active mode does nothing (no reload, pages kept)', () => {
    const cmp = create();
    cmp.onModeChange('existing');
    respond(lastAssignable(), page([route(1, 'draft')], { totalPages: 2 }));
    respond(lastNonAssignable(), page([]));
    cmp.onLoadMore();
    respond(lastAssignable(), page([route(2, 'draft')], { page: 2, totalPages: 2 }));
    const calls = assignableCalls.length;

    cmp.onModeChange('existing');

    expect(assignableCalls.length).toBe(calls);
    expect(cmp.routes().map((r) => r.id)).toEqual([1, 2]);
    expect(cmp.page()).toBe(2);
  });

  it('leaving "existing" cancels the in-flight request and clears loading flags', () => {
    const cmp = create();
    cmp.onModeChange('existing');
    const open = lastAssignable();
    const fin = lastNonAssignable();
    expect(cmp.loadingRoutes()).toBeTrue();

    cmp.onModeChange('none');

    expect(open.observed()).toBeFalse();
    expect(fin.observed()).toBeFalse();
    expect(cmp.loadingRoutes()).toBeFalse();
    expect(cmp.loadingMore()).toBeFalse();
  });
});

describe('DispatchNoteWizardService selectedRouteLabel', () => {
  let svc: DispatchNoteWizardService;

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [DispatchNoteWizardService] });
    svc = TestBed.inject(DispatchNoteWizardService);
    svc.setRouteMode('existing');
    svc.setSelectedRouteId(7, 'PLN7 · norte');
  });

  it('is kept when switching to "existing"', () => {
    svc.setRouteMode('existing');
    expect(svc.selectedRouteLabel()).toBe('PLN7 · norte');
  });

  it('is cleared by setRouteMode("none")', () => {
    svc.setRouteMode('none');
    expect(svc.selectedRouteLabel()).toBeNull();
  });

  it('is cleared by setRouteMode("new")', () => {
    svc.setRouteMode('new');
    expect(svc.selectedRouteLabel()).toBeNull();
  });

  it('is cleared by setSelectedRouteId(null)', () => {
    svc.setSelectedRouteId(null);
    expect(svc.selectedRouteLabel()).toBeNull();
  });

  it('is cleared by reset()', () => {
    svc.reset();
    expect(svc.selectedRouteLabel()).toBeNull();
  });
});
