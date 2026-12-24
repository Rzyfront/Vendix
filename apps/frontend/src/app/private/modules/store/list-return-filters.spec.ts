import { Type, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { of } from 'rxjs';

import { MembershipAmbientAccessService } from '../../../core/services/membership-ambient-access.service';
import { StoreSettingsFacade } from '../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../shared/components/index';
import { CurrencyFormatService } from '../../../shared/pipes/currency';
import { ListUrlStateService } from '../../../shared/services/list-url-state.service';
import { ContractsService } from './contracts/services/contracts.service';
import { DispatchNoteListComponent } from './dispatch-notes/components/dispatch-note-list/dispatch-note-list.component';
import { DispatchNotePrintService } from './dispatch-notes/services/dispatch-note-print.service';
import { DispatchNotesService } from './dispatch-notes/services/dispatch-notes.service';
import { AdminReviewsService } from './customers/reviews/services/reviews.service';
import { OrderReviewsListComponent } from './customers/reviews/components/order-reviews-list/order-reviews-list.component';
import { CustomersService } from './customers/services/customers.service';
import { SuppliersService } from './inventory/services';
import { SuppliersComponent } from './inventory/suppliers/suppliers.component';
import { MembershipAccessPageComponent } from './memberships/access/pages/access-page/access-page.component';
import { MembershipAccessService } from './memberships/access/services';
import { MemberBulkScannerService } from './memberships/members/services/member-bulk-scanner.service';
import { MembershipMembersListPageComponent } from './memberships/members/pages/members-list-page/members-list-page.component';
import { MembershipFormPageComponent } from './memberships/members/pages/membership-form-page/membership-form-page.component';
import { MembershipsService } from './memberships/members/services';
import { MembershipPlansService } from './memberships/plans/services';
import { PlanillasListComponent } from './planillas-rutas/components/planillas-list/planillas-list.component';
import { PlanillasRutasService } from './planillas-rutas/services/planillas-rutas.service';
import { QuotationsComponent } from './quotations/quotations.component';
import { QuotationsService } from './quotations/services/quotations.service';
import { StoreSettingsService } from './settings/general/services/store-settings.service';

/** QUI-1331 — abrir un detalle y volver deja la lista como estaba. */
const LISTS: Array<{
  name: string;
  path: string;
  component: Type<unknown>;
  service: Type<unknown>;
  method: string;
  url: Record<string, string>;
  query: Record<string, unknown>;
}> = [
  { name: 'cotizaciones', path: '/admin/orders/quotations', component: QuotationsComponent, service: QuotationsService, method: 'getQuotations', url: { status: 'sent' }, query: { status: 'sent' } },
  { name: 'remisiones', path: '/admin/orders/dispatch-notes', component: DispatchNoteListComponent, service: DispatchNotesService, method: 'getDispatchNotes', url: { status: 'draft', reason: 'loan' }, query: { status: 'draft', reason: 'loan' } },
  { name: 'rutas', path: '/admin/orders/rutas', component: PlanillasListComponent, service: PlanillasRutasService, method: 'list', url: { status: 'closed', pending_close: 'true' }, query: { status: 'closed', pending_close: true } },
  { name: 'proveedores', path: '/admin/inventory/suppliers', component: SuppliersComponent, service: SuppliersService, method: 'getSuppliers', url: { state: 'archived' }, query: { state: 'archived' } },
  { name: 'miembros', path: '/admin/memberships/members', component: MembershipMembersListPageComponent, service: MembershipsService, method: 'listPaginated', url: { status: 'frozen' }, query: { status: 'frozen' } },
];

describe('Los filtros se conservan al volver del detalle', () => {
  for (const list of LISTS) {
    const open = (queryParams: Record<string, string>) => {
      const load = jasmine.createSpy(list.method).and.returnValue(
        of({ data: [], meta: { total: 0 }, pagination: { page: 1, limit: 10, total: 0, totalPages: 1 } }),
      );
      const router = {
        navigate: jasmine.createSpy('navigate').and.resolveTo(true),
        routerState: { snapshot: { root: { queryParams } } },
      };
      TestBed.overrideComponent(list.component, { set: { template: '', imports: [] } });
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          { provide: Router, useValue: router },
          { provide: ActivatedRoute, useValue: { queryParamMap: of(convertToParamMap({})) } },
          ...[ContractsService, DispatchNotePrintService, MemberBulkScannerService, DialogService, ToastService, CurrencyFormatService].map(
            (provide) => ({ provide, useValue: { loadCurrency: () => undefined, format: String } }),
          ),
          {
            provide: AuthFacade,
            useValue: {
              operatingScope: () => 'STORE',
              storeIndustries: () => [],
              userPermissions: () => [],
              userRoles: () => [],
              hasAnyPermission: () => false,
              hasPermission: () => false,
            },
          },
          { provide: list.service, useValue: { [list.method]: load, getQuotationStats: () => of({}) } },
        ],
      });
      const fixture = TestBed.createComponent(list.component);
      fixture.detectChanges();
      return { load };
    };

    it(`${list.name}: abre con los filtros, la búsqueda y la página de la URL`, () => {
      const { load } = open({ ...list.url, search: 'ana', page: '3' });
      expect(load).toHaveBeenCalledTimes(1);
      expect(load.calls.mostRecent().args[0]).toEqual(
        jasmine.objectContaining({ ...list.query, search: 'ana', page: 3 }),
      );
      expect(TestBed.inject(ListUrlStateService).returnParams(list.path)).toEqual({
        ...list.url,
        search: 'ana',
        page: '3',
      });
    });

    it(`${list.name}: sin filtros en la URL abre limpia`, () => {
      const { load } = open({});
      const query = load.calls.mostRecent().args[0];
      expect(query.page).toBe(1);
      expect(query.search).toBeUndefined();
      for (const key of Object.keys(list.query)) expect(query[key]).toBeUndefined();
      expect(TestBed.inject(ListUrlStateService).returnParams(list.path)).toBeUndefined();
    });
  }
});

describe('Bitácora de accesos, experiencias de compra y «Cancelar» de una membresía', () => {
  const setup = <T>(component: Type<T>, queryParams: Record<string, string>, services: Array<[Type<unknown>, object]>) => {
    const router = {
      url: '/admin/customers/reviews?tab=experience&rating=2',
      navigate: jasmine.createSpy('navigate').and.resolveTo(true),
      routerState: { snapshot: { root: { queryParams } } },
    };
    TestBed.overrideComponent(component, { set: { template: '', imports: [] } });
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        { provide: Router, useValue: router },
        { provide: ActivatedRoute, useValue: { snapshot: { queryParamMap: convertToParamMap({}) } } },
        ...[ToastService, DialogService, AuthFacade].map((provide) => ({ provide, useValue: {} })),
        ...services.map(([provide, useValue]) => ({ provide, useValue })),
      ],
    });
    return { page: TestBed.createComponent(component).componentInstance, router };
  };

  const openAccess = (queryParams: Record<string, string>) => {
    const listLogs = jasmine.createSpy('listLogs').and.returnValue(of({ data: [], meta: { total: 0 } }));
    const { page, router } = setup(MembershipAccessPageComponent, queryParams, [
      [MembershipAccessService, { listLogs }],
      [MembershipsService, {}],
      [MembershipAmbientAccessService, { occupancy: () => null, connectionState: () => 'closed' }],
      [StoreSettingsService, {}],
    ]);
    for (const method of ['loadOccupancy', 'loadExpiring', 'hydrateConfigFromSettings']) {
      spyOn(page as unknown as Record<string, () => void>, method);
    }
    page.ngOnInit();
    return { page, router, listLogs };
  };

  it('accesos: vuelve a la Bitácora con sus filtros; las otras pestañas limpian la URL', () => {
    const { page, router, listLogs } = openAccess({
      tab: 'logs',
      result: 'denied_expired',
      date_from: '2026-12-01T08:00',
      search: 'ana',
      page: '3',
    });
    expect(page.activeTab()).toBe('logs');
    expect(listLogs).toHaveBeenCalledOnceWith({
      page: 3,
      limit: 20,
      result: 'denied_expired',
      search: 'ana',
      date_from: '2026-12-01T08:00',
    });
    expect(page.logsFilterValues).toEqual({ result: 'denied_expired', date_from: '2026-12-01T08:00' });

    page.onTabChanged('aforo');
    expect(router.navigate.calls.mostRecent().args[1].queryParams).toEqual({
      search: null,
      tab: null,
      result: null,
      date_from: null,
      date_to: null,
      page: null,
    });
  });

  it('accesos: sin parámetros abre en Aforo y con la Bitácora sin filtros', () => {
    const { page, listLogs } = openAccess({});
    expect(page.activeTab()).toBe('aforo');
    expect(listLogs).toHaveBeenCalledOnceWith({ page: 1, limit: 20 });
  });

  it('experiencias de compra: abre filtrada y la orden sabe a dónde volver', () => {
    const getOrderReviews = jasmine.createSpy('getOrderReviews').and.returnValue(of({ data: [], meta: {} }));
    const { page, router } = setup(OrderReviewsListComponent, { rating: '2', page: '4' }, [
      [AdminReviewsService, { getOrderReviews }],
      [StoreSettingsFacade, { timezone: () => 'America/Bogota' }],
    ]);
    expect(getOrderReviews.calls.mostRecent().args[0]).toEqual(jasmine.objectContaining({ rating: 2, page: 4 }));

    page.openOrder({ order_id: 9 } as Parameters<typeof page.openOrder>[0]);
    expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/orders', 9], {
      queryParams: { return_to: router.url },
    });
  });

  it('«Cancelar» al asignar una membresía vuelve a Miembros con los filtros', () => {
    const { page, router } = setup(MembershipFormPageComponent, { status: 'frozen' }, [
      [MembershipsService, {}],
      [MembershipPlansService, {}],
      [CustomersService, {}],
    ]);
    const params = { status: 'frozen' };
    spyOn(TestBed.inject(ListUrlStateService), 'returnParams')
      .withArgs('/admin/memberships/members')
      .and.returnValue(params);
    page.onHeaderAction('cancel');
    expect(router.navigate).toHaveBeenCalledOnceWith(['/admin/memberships/members'], { queryParams: params });
  });
});
