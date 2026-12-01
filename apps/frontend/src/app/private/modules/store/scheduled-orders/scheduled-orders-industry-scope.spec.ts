import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Route, provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { StoreSettingsFacade } from '../../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../../../../shared/components';
import { ProductionSseService } from '../restaurant-ops/production/services/production-sse.service';
import { ScheduleDetailModalComponent } from './components/schedule-detail-modal/schedule-detail-modal.component';
import { AgendaPageComponent } from './pages/agenda-page/agenda-page.component';
import { ProductionListPageComponent } from './pages/production-list-page/production-list-page.component';
import { AgendaPreferencesService } from './services/agenda-preferences.service';
import { SCHEDULED_ORDERS_ROUTES, manufacturingOnlyStoreMatch } from './scheduled-orders.routes';
import { ScheduledOrdersApiService } from './services/scheduled-orders-api.service';

/**
 * QUI-1001 (revisión R2 de #1460): Producción (`restaurant_ops_production`) es
 * de enforcement duro. Los pedidos programados son de restaurante y de
 * manufactura, así que sus superficies de producción no pueden depender de la
 * API, el stream ni las pantallas de Producción en una tienda solo manufactura:
 * ahí leen Planta. Restaurante queda igual; retail/servicio no tienen
 * producción que abrir (y el módulo ya les está cerrado por `orders_scheduled`).
 */
const auth = (industries: string[]) => ({ storeIndustries: () => industries });

describe('QUI-1001 — pedidos programados según la industria (rutas)', () => {
  const dayRoutes = SCHEDULED_ORDERS_ROUTES.filter((r) => r.path === 'day');

  const matches = (route: Route, industries: string[]): boolean => {
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({ providers: [{ provide: AuthFacade, useValue: auth(industries) }] });
    if (!route.canMatch?.length) return true;
    return TestBed.runInInjectionContext(() =>
      (route.canMatch as any[]).every((fn) => fn(route, []) === true),
    );
  };

  it('/day tiene la variante de Planta antes de la de restaurante', () => {
    expect(dayRoutes.length).toBe(2);
    expect(dayRoutes[0].canMatch).toEqual([manufacturingOnlyStoreMatch]);
    expect(dayRoutes[0].data).toEqual(
      jasmine.objectContaining({
        apiScope: 'manufacturing',
        manageInline: false,
        detailBase: '/admin/manufacturing/orders',
        activeBase: '/admin/manufacturing/orders/active',
        consolidatedPath: '/admin/scheduled-orders/production',
      }),
    );
    expect(dayRoutes[1].canMatch).toBeUndefined();
    expect(dayRoutes[1].data?.['apiScope']).toBeUndefined();
    expect(dayRoutes[1].data?.['detailBase']).toBe('/admin/restaurant-ops/production/orders');
  });

  it('solo manufactura cae en la variante de Planta (sin 403 de Producción)', () => {
    expect(matches(dayRoutes[0], ['manufacturing'])).toBeTrue();
  });

  it('restaurante (solo o con manufactura) sigue en la variante de siempre', () => {
    expect(matches(dayRoutes[0], ['restaurant'])).toBeFalse();
    expect(matches(dayRoutes[0], ['restaurant', 'manufacturing'])).toBeFalse();
  });

  it('retail/servicio no caen en Planta (el módulo ya se les cierra por orders_scheduled)', () => {
    expect(matches(dayRoutes[0], ['retail'])).toBeFalse();
    expect(matches(dayRoutes[0], ['service'])).toBeFalse();
  });
});

describe('QUI-1001 — ScheduleDetailModalComponent', () => {
  const goTo = (industries: string[]) => {
    const router = jasmine.createSpyObj('Router', ['navigate']);
    router.navigate.and.resolveTo(true);
    const isOpen = signal(true);
    const self = { auth: auth(industries), router, isOpen };
    ScheduleDetailModalComponent.prototype.goToProduction.call(self as any, 42);
    return { router, isOpen };
  };

  it('goToProduction: solo manufactura va al detalle de Planta (Producción daría paywall)', () => {
    const { router, isOpen } = goTo(['manufacturing']);
    expect(router.navigate).toHaveBeenCalledWith(['/admin/manufacturing/orders', 42]);
    expect(isOpen()).toBeFalse();
  });

  it('goToProduction: restaurante sigue yendo a Producción', () => {
    for (const industries of [['restaurant'], ['restaurant', 'manufacturing']]) {
      const { router } = goTo(industries);
      expect(router.navigate).toHaveBeenCalledWith(['/admin/restaurant-ops/production/orders', 42]);
    }
  });

  it('goToProduction: sin industria de producción no navega ni cierra', () => {
    const { router, isOpen } = goTo(['retail']);
    expect(router.navigate).not.toHaveBeenCalled();
    expect(isOpen()).toBeTrue();
  });

  it('el vivo se abre con el stream de la industria de la tienda (listenForStore)', () => {
    const sse = {
      listenForStore: jasmine.createSpy('listenForStore').and.returnValue(true),
      canStream: jasmine.createSpy('canStream'),
      listen: jasmine.createSpy('listen'),
    };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: AuthFacade, useValue: auth(['manufacturing']) },
        { provide: ProductionSseService, useValue: sse },
        { provide: ScheduledOrdersApiService, useValue: { getDetail: () => of(null) } },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
      ],
    });
    TestBed.overrideComponent(ScheduleDetailModalComponent, { set: { template: '', imports: [] } });
    TestBed.createComponent(ScheduleDetailModalComponent);
    expect(sse.listenForStore).toHaveBeenCalledTimes(1);
    // Nunca el stream de restaurante por defecto (403 MODULE_INDUSTRY_001 en manufactura).
    expect(sse.listen).not.toHaveBeenCalled();
  });
});

describe('QUI-1001 — ProductionListPageComponent (Insumos del día)', () => {
  const open = (industries: string[]) => {
    const router = jasmine.createSpyObj('Router', ['navigate']);
    router.navigate.and.resolveTo(true);
    const productionOrderId = signal<number | null>(null);
    const showProduction = signal(false);
    const self = { auth: auth(industries), router, productionOrderId, showProduction };
    ProductionListPageComponent.prototype.openProduction.call(self as any, { id: 7 } as any);
    return { router, productionOrderId, showProduction };
  };

  it('solo manufactura: no abre el modal de Producción (403) y va al detalle de Planta', () => {
    const { router, showProduction } = open(['manufacturing']);
    expect(showProduction()).toBeFalse();
    expect(router.navigate).toHaveBeenCalledWith(['/admin/manufacturing/orders', 7]);
  });

  it('restaurante: abre el modal de siempre, sin navegar', () => {
    for (const industries of [['restaurant'], ['restaurant', 'manufacturing']]) {
      const { router, showProduction, productionOrderId } = open(industries);
      expect(showProduction()).toBeTrue();
      expect(productionOrderId()).toBe(7);
      expect(router.navigate).not.toHaveBeenCalled();
    }
  });

  it('sin industria de producción no abre ni navega', () => {
    const { router, showProduction } = open(['service']);
    expect(showProduction()).toBeFalse();
    expect(router.navigate).not.toHaveBeenCalled();
  });
});

describe('QUI-1001 — AgendaPageComponent', () => {
  it('el vivo se abre con el stream de la industria de la tienda (listenForStore)', () => {
    const sse = {
      listenForStore: jasmine.createSpy('listenForStore').and.returnValue(true),
      listen: jasmine.createSpy('listen'),
    };
    TestBed.resetTestingModule();
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: AuthFacade, useValue: { ...auth(['manufacturing']), hasPermission: () => true } },
        { provide: ProductionSseService, useValue: sse },
        {
          provide: ScheduledOrdersApiService,
          useValue: { getAvailability: () => of([]), getAgenda: () => of([]) },
        },
        {
          provide: AgendaPreferencesService,
          useValue: { preference: () => ({ view: 'week', status: 'all' }), save: () => undefined },
        },
        { provide: StoreSettingsFacade, useValue: { timezone: signal('America/Bogota') } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['error']) },
      ],
    });
    TestBed.overrideComponent(AgendaPageComponent, { set: { template: '', imports: [] } });
    TestBed.createComponent(AgendaPageComponent);
    expect(sse.listenForStore).toHaveBeenCalledTimes(1);
    expect(sse.listen).not.toHaveBeenCalled();
  });
});
