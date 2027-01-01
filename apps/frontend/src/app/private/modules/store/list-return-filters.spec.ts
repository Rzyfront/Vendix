import { Type, provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap } from '@angular/router';
import { EMPTY, of } from 'rxjs';

import { MembershipAmbientAccessService } from '../../../core/services/membership-ambient-access.service';
import { StoreSettingsFacade } from '../../../core/store/store-settings/store-settings.facade';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { DialogService, ToastService } from '../../../shared/components/index';
import { CurrencyFormatService } from '../../../shared/pipes/currency';
import { ListUrlStateService } from '../../../shared/services/list-url-state.service';
import { ApiErrorService } from '../../../core/services/api-error.service';
import { ContractsComponent } from './contracts/contracts.component';
import { ContractDetailComponent } from './contracts/pages/contract-detail/contract-detail.component';
import { ContractsService } from './contracts/services/contracts.service';
import { DispatchNotesBulkPageComponent } from './dispatch-notes/bulk/dispatch-notes-bulk-page.component';
import { DispatchNoteListComponent } from './dispatch-notes/components/dispatch-note-list/dispatch-note-list.component';
import { DispatchTicketPrintService } from './dispatch-ticket/services/dispatch-ticket-print.service';
import { DispatchNotePrintService } from './dispatch-notes/services/dispatch-note-print.service';
import { DispatchNotesService } from './dispatch-notes/services/dispatch-notes.service';
import { AdminReviewsService } from './customers/reviews/services/reviews.service';
import { OrderReviewsListComponent } from './customers/reviews/components/order-reviews-list/order-reviews-list.component';
import { CustomersBulkEditPageComponent } from './customers/bulk-edit/customers-bulk-edit-page.component';
import { CustomersBulkEditService } from './customers/bulk-edit/customers-bulk-edit.service';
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
import { PaymentDetailPageComponent } from './payment-center/pages/payment-detail-page/payment-detail-page.component';
import { PaymentsQueuePageComponent } from './payment-center/pages/payments-queue-page/payments-queue-page.component';
import { PaymentActionsService } from './payment-center/services/payment-actions.service';
import { PaymentAssistantService } from './payment-center/services/payment-assistant.service';
import { PaymentCenterService } from './payment-center/services/payment-center.service';
import { PlanillasListComponent } from './planillas-rutas/components/planillas-list/planillas-list.component';
import { PlanillasRutasService } from './planillas-rutas/services/planillas-rutas.service';
import { PqrDetailPageComponent } from './pqr/pages/pqr-detail-page/pqr-detail-page.component';
import { PqrListPageComponent } from './pqr/pages/pqr-list-page/pqr-list-page.component';
import { PqrAdminService } from './pqr/services/pqr-admin.service';
import { PriceTiersListPageComponent } from './price-tiers/pages/price-tiers-list-page/price-tiers-list-page.component';
import { PriceTierCacheService } from './price-tiers/services/price-tier-cache.service';
import { PriceTiersService } from './price-tiers/services/price-tiers.service';
import { MembershipPlansListPageComponent } from './memberships/plans/pages/plans-list-page/plans-list-page.component';
import { FormulasListPageComponent } from './manufacturing/formulas/pages/formulas-list-page/formulas-list-page.component';
import { OrdersListPageComponent } from './manufacturing/orders/pages/orders-list-page/orders-list-page.component';
import {
  ManufacturingFormulasService,
  ManufacturingOrdersService,
} from './manufacturing/services';
import { ProductionOrdersListPageComponent } from './restaurant-ops/production/pages/production-orders-list-page/production-orders-list-page.component';
import {
  ProductionOrdersService,
  ProductionSessionService,
  ProductionSseService,
} from './restaurant-ops/production/services';
import { RecordsListPageComponent } from './workflows/records/pages/records-list-page/records-list-page.component';
import { RecordsApiService } from './workflows/records/services/records-api.service';
import { QuotationsComponent } from './quotations/quotations.component';
import { QuotationsService } from './quotations/services/quotations.service';
import { MenusListPageComponent } from './restaurant-ops/menus/pages/menus-list-page/menus-list-page.component';
import { MenusService } from './restaurant-ops/menus/services';
import { RecipesListPageComponent } from './restaurant-ops/recipes/pages/recipes-list-page/recipes-list-page.component';
import { RecipesService } from './restaurant-ops/recipes/services';
import { StoreSettingsService } from './settings/general/services/store-settings.service';
import { OrgConsolidationDetailComponent } from '../organization/accounting/pages/consolidation/consolidation-detail.component';
import { OrgConsolidationListComponent } from '../organization/accounting/pages/consolidation/consolidation-list.component';
import { OrgAccountingService } from '../organization/accounting/services/org-accounting.service';
import { OrgConsolidationService } from '../organization/accounting/services/org-consolidation.service';
import { OrgTransfersComponent } from '../organization/inventory/pages/transfers/transfers.component';
import { OrgInventoryService } from '../organization/inventory/services/org-inventory.service';
import { OrgTransfersService } from '../organization/inventory/services/org-transfers.service';
import { StoreSubscriptionDetailComponent } from '../organization/subscriptions/pages/store-detail/store-subscription-detail.component';
import { OrgSubscriptionsService } from '../organization/subscriptions/services/org-subscriptions.service';
import { PartnerDocumentsPageComponent } from '../api-partner/documents/documents-page.component';
import { PartnerMerchantsPageComponent } from '../api-partner/merchants/merchants-page.component';
import { PartnerDocumentsService } from '../api-partner/services/partner-documents.service';
import { PartnerMerchantsService } from '../api-partner/services/partner-merchants.service';

/** QUI-1331 y QUI-1372 — abrir un detalle y volver deja la lista como estaba. */
const LISTS: Array<{
  name: string;
  path: string;
  component: Type<unknown>;
  service: Type<unknown>;
  method: string;
  url: Record<string, string>;
  query: Record<string, unknown>;
  extra?: Array<[Type<unknown>, object]>;
}> = [
  { name: 'cotizaciones', path: '/admin/orders/quotations', component: QuotationsComponent, service: QuotationsService, method: 'getQuotations', url: { status: 'sent' }, query: { status: 'sent' } },
  { name: 'remisiones', path: '/admin/orders/dispatch-notes', component: DispatchNoteListComponent, service: DispatchNotesService, method: 'getDispatchNotes', url: { status: 'draft', reason: 'loan' }, query: { status: 'draft', reason: 'loan' } },
  { name: 'rutas', path: '/admin/orders/rutas', component: PlanillasListComponent, service: PlanillasRutasService, method: 'list', url: { status: 'closed', pending_close: 'true' }, query: { status: 'closed', pending_close: true } },
  { name: 'proveedores', path: '/admin/inventory/suppliers', component: SuppliersComponent, service: SuppliersService, method: 'getSuppliers', url: { state: 'archived' }, query: { state: 'archived' } },
  { name: 'miembros', path: '/admin/memberships/members', component: MembershipMembersListPageComponent, service: MembershipsService, method: 'listPaginated', url: { status: 'frozen' }, query: { status: 'frozen' } },
  { name: 'contratos', path: '/admin/orders/contracts', component: ContractsComponent, service: ContractsService, method: 'getContracts', url: { status: 'active' }, query: { status: 'active' } },
  { name: 'PQR', path: '/admin/pqrs', component: PqrListPageComponent, service: PqrAdminService, method: 'list', url: { status: 'NEW', pqr_type: 'CLAIM', quick: 'overdue' }, query: { status: 'NEW', pqr_type: 'CLAIM' } },
  { name: 'recetas', path: '/admin/restaurant-ops/recipes', component: RecipesListPageComponent, service: RecipesService, method: 'listPaginated', url: { is_active: 'false' }, query: { is_active: false } },
  { name: 'cartas', path: '/admin/restaurant-ops/menus', component: MenusListPageComponent, service: MenusService, method: 'listPaginated', url: { is_active: 'true' }, query: { is_active: true } },
  { name: 'pagos por validar', path: '/admin/payments/queue', component: PaymentsQueuePageComponent, service: PaymentCenterService, method: 'queue', url: {}, query: {}, extra: [[PaymentActionsService, {}], [PaymentAssistantService, {}], [StoreSettingsFacade, {}]] },
  { name: 'transferencias de la organización', path: '/admin/inventory/transfers', component: OrgTransfersComponent, service: OrgTransfersService, method: 'list', url: { status: 'in_transit', alert: 'with_alert' }, query: { status: 'in_transit', with_alert: true }, extra: [[OrgInventoryService, { getLocations: () => EMPTY }]] },
  { name: 'producción', path: '/admin/restaurant-ops/production', component: ProductionOrdersListPageComponent, service: ProductionOrdersService, method: 'listPaginated', url: { status: 'in_progress' }, query: { status: 'in_progress' }, extra: [[ProductionSseService, { listen: () => undefined }], [ProductionSessionService, { plants: signal([]) }], [StoreSettingsFacade, {}]] },
  { name: 'fórmulas', path: '/admin/manufacturing/formulas', component: FormulasListPageComponent, service: ManufacturingFormulasService, method: 'listPaginated', url: { status: 'active' }, query: { status: 'active' } },
  { name: 'órdenes de manufactura', path: '/admin/manufacturing/orders', component: OrdersListPageComponent, service: ManufacturingOrdersService, method: 'listAll', url: { status: 'draft', product_id: '4', due_start: '2026-12-01' }, query: { status: 'draft', product_id: 4, date_from: '2026-12-01' }, extra: [[ManufacturingFormulasService, { listProducts: () => EMPTY }], [ProductionOrdersService, {}], [ProductionSessionService, { plants: signal([]), refresh: () => of(null) }], [ProductionSseService, { listen: () => undefined }], [StoreSettingsFacade, {}]] },
  { name: 'tarifas', path: '/admin/price-tiers', component: PriceTiersListPageComponent, service: PriceTiersService, method: 'listPaginated', url: { is_active: 'false', kind: 'sale_unit' }, query: { is_active: false, kind: 'sale_unit' }, extra: [[PriceTierCacheService, {}]] },
  { name: 'planes', path: '/admin/memberships/plans', component: MembershipPlansListPageComponent, service: MembershipPlansService, method: 'listPaginated', url: { is_active: 'true' }, query: { is_active: true }, extra: [[MembershipsService, { listPaginated: () => EMPTY }]] },
];

describe('Los filtros se conservan al volver del detalle', () => {
  for (const list of LISTS) {
    const open = (queryParams: Record<string, string>, pages = 0) => {
      const load = jasmine.createSpy(list.method).and.callFake((query: { page: number; limit: number }) => {
        const total = pages * query.limit;
        return of({ data: [], total, meta: { total }, pagination: { page: query.page, limit: query.limit, total, totalPages: pages || 1 } });
      });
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
          ...[ContractsService, DispatchNotePrintService, DispatchTicketPrintService, MemberBulkScannerService, DialogService, ToastService, CurrencyFormatService].map(
            (provide) => ({ provide, useValue: { loadCurrency: () => undefined, format: String } }),
          ),
          {
            provide: AuthFacade,
            useValue: {
              operatingScope: () => 'STORE',
              storeIndustries: () => [],
              userPermissions: () => [],
              userRoles: () => [],
              isOwner: () => false,
              userEmail$: EMPTY,
              userName$: EMPTY,
              hasAnyPermission: () => false,
              hasPermission: () => false,
            },
          },
          ...(list.extra ?? []).map(([provide, useValue]) => ({ provide, useValue })),
          {
            provide: list.service,
            useValue: {
              [list.method]: load,
              getQuotationStats: () => of({}),
              getStats: () => EMPTY,
              assistantEnabled: () => EMPTY,
            },
          },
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

    it(`${list.name}: si su última página se vació, abre la que sí existe con los mismos filtros`, () => {
      const { load } = open({ ...list.url, search: 'ana', page: '3' }, 2);
      expect(load).toHaveBeenCalledTimes(2);
      expect(load.calls.mostRecent().args[0]).toEqual(
        jasmine.objectContaining({ ...list.query, search: 'ana', page: 2 }),
      );
      expect(TestBed.inject(ListUrlStateService).returnParams(list.path)).toEqual({ ...list.url, search: 'ana', page: '2' });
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

  it('registros: cada colección abre con su búsqueda y su página, y retrocede si se vació', () => {
    const listRecords = jasmine.createSpy('listRecords').and.callFake((query: { limit: number }) =>
      of({ data: [], meta: { total: 2 * query.limit } }),
    );
    const { page } = setup(RecordsListPageComponent, { search: 'ana', page: '3' }, [
      [RecordsApiService, { getCollection: () => of({ id: 8, fields: [] }), listRecords }],
      [CurrencyFormatService, { loadCurrency: () => undefined }],
      [ActivatedRoute, { snapshot: { paramMap: convertToParamMap({ collectionId: '8' }) } }],
    ]);
    page.ngOnInit();
    expect(listRecords.calls.allArgs().map(([query]) => [query.search, query.page])).toEqual([['ana', 3], ['ana', 2]]);
    expect(TestBed.inject(ListUrlStateService).returnParams('/admin/workflows/records/collections/8')).toEqual({
      search: 'ana',
      page: '2',
    });
  });

  it('comercios del aliado: abre con la búsqueda y la página de la URL', () => {
    const list = jasmine.createSpy('list').and.returnValue(of({ data: [], meta: { total: 0 } }));
    const { page } = setup(PartnerMerchantsPageComponent, { search: 'ana', page: '3' }, [
      [PartnerMerchantsService, { list }],
    ]);
    page.ngOnInit();
    expect(list).toHaveBeenCalledOnceWith({ q: 'ana', page: 3, limit: 10 });
  });

  it('documentos del aliado: abre con el comercio, las fechas y la página de la URL', () => {
    const list = jasmine.createSpy('list').and.returnValue(EMPTY);
    const { page } = setup(
      PartnerDocumentsPageComponent,
      { store_id: '7', date_from: '2026-12-01T08:00', page: '2' },
      [
        [PartnerDocumentsService, { list }],
        [PartnerMerchantsService, { list: () => EMPTY }],
        [CurrencyFormatService, { loadCurrency: () => undefined }],
      ],
    );
    page.ngOnInit();
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ store_id: 7, date_from: '2026-12-01T08:00', page: 2 }),
    );
  });

  it('consolidación contable: vuelve a la misma página y la guarda al cambiarla', () => {
    const listSessions = jasmine.createSpy('listSessions').and.returnValue(EMPTY);
    const { page, router } = setup(OrgConsolidationListComponent, { page: '3' }, [
      [OrgConsolidationService, { listSessions }],
      [OrgAccountingService, {}],
      [ApiErrorService, {}],
    ]);
    expect(listSessions.calls.mostRecent().args[0].page).toBe(3);

    page.changePage(4);
    expect(listSessions.calls.mostRecent().args[0].page).toBe(4);
    expect(router.navigate.calls.mostRecent().args[1].queryParams).toEqual({ search: null, page: '4' });
  });
});

describe('«Volver» conserva los filtros de la lista (QUI-1372)', () => {
  const route = { snapshot: { paramMap: convertToParamMap({}), queryParamMap: convertToParamMap({}) } };
  const cases: Array<{
    name: string;
    path: string;
    component: Type<unknown>;
    back: (page: any) => void;
    services: Array<[Type<unknown>, object]>;
    /** El botón nombra el listado («Volver al listado»): va siempre ahí. */
    namesDestination?: boolean;
  }> = [
    {
      name: 'edición masiva de clientes',
      path: '/admin/customers/all',
      component: CustomersBulkEditPageComponent,
      back: (page: CustomersBulkEditPageComponent) => page.onHeaderAction('back'),
      services: [
        [
          CustomersBulkEditService,
          { getPage: () => EMPTY, getOptions: () => EMPTY },
        ],
        [PriceTiersService, { list: () => EMPTY }],
      ],
    },
    {
      name: 'operaciones masivas de remisiones',
      path: '/admin/orders/dispatch-notes',
      component: DispatchNotesBulkPageComponent,
      back: (page: DispatchNotesBulkPageComponent) => page.onHeaderAction('back'),
      services: [
        [DispatchNotesService, { getDispatchNotes: () => EMPTY }],
        [DispatchNotePrintService, {}],
        [DispatchTicketPrintService, {}],
        [CurrencyFormatService, { loadCurrency: () => undefined }],
      ],
    },
    {
      name: 'detalle de un pago',
      path: '/admin/payments/list',
      component: PaymentDetailPageComponent,
      back: (page: PaymentDetailPageComponent) => page.back(),
      services: [
        [PaymentCenterService, {}],
        [PaymentActionsService, {}],
        [StoreSettingsFacade, {}],
        [CurrencyFormatService, {}],
      ],
    },
    {
      name: 'detalle de una PQR',
      path: '/admin/pqrs',
      component: PqrDetailPageComponent,
      back: (page: PqrDetailPageComponent) => page.goBack(),
      services: [[PqrAdminService, {}]],
    },
    {
      name: 'detalle de un contrato',
      path: '/admin/orders/contracts',
      component: ContractDetailComponent,
      back: (page: ContractDetailComponent) => page.goToList(),
      services: [
        [ContractsService, {}],
        [CurrencyFormatService, {}],
      ],
      namesDestination: true,
    },
    {
      name: 'detalle de una consolidación',
      path: '/admin/accounting/consolidation',
      component: OrgConsolidationDetailComponent,
      back: (page: OrgConsolidationDetailComponent) => page.goBack(),
      services: [
        [OrgConsolidationService, { getSession: () => EMPTY }],
        [ApiErrorService, {}],
        [CurrencyFormatService, { loadCurrency: () => undefined }],
      ],
    },
    {
      name: 'suscripción de una tienda',
      path: '/admin/subscriptions',
      component: StoreSubscriptionDetailComponent,
      back: (page: StoreSubscriptionDetailComponent) => page.goBack(),
      services: [
        [OrgSubscriptionsService, {}],
        [CurrencyFormatService, {}],
      ],
    },
  ];

  for (const test of cases) {
    it(test.name, () => {
      // Sin pantalla anterior, «Atrás» (QUI-1374) abre el listado con `navigateByUrl(createUrlTree(…))`.
      const navigate = jasmine.createSpy('navigate').and.resolveTo(true);
      const tree = {};
      const createUrlTree = jasmine.createSpy('createUrlTree').and.returnValue(tree);
      const navigateByUrl = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
      TestBed.overrideComponent(test.component, { set: { template: '', imports: [] } });
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          { provide: Router, useValue: { navigate, createUrlTree, navigateByUrl, getCurrentNavigation: () => null } },
          { provide: ActivatedRoute, useValue: route },
          ...[ToastService, DialogService, AuthFacade].map((provide) => ({ provide, useValue: {} })),
          ...test.services.map(([provide, useValue]) => ({ provide, useValue })),
        ],
      });
      const params = { search: 'ana', page: '3' };
      spyOn(TestBed.inject(ListUrlStateService), 'returnParams').withArgs(test.path).and.returnValue(params);
      test.back(TestBed.createComponent(test.component).componentInstance);
      if (test.namesDestination) {
        expect(navigate).toHaveBeenCalledOnceWith([test.path], { queryParams: params });
        return;
      }
      expect(createUrlTree).toHaveBeenCalledOnceWith([test.path], { queryParams: params });
      expect(navigateByUrl).toHaveBeenCalledOnceWith(tree);
      expect(navigate).not.toHaveBeenCalled();
    });
  }
});
