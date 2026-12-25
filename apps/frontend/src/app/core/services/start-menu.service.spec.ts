import { Component, inject, signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { NEVER, Observable, of } from 'rxjs';

import { ORG_ADMIN_MENU_ITEMS } from '../../private/layouts/organization-admin/organization-admin-menu-items';
import type { MenuItem } from '../../shared/components/sidebar/sidebar.component';
import { ToastService } from '../../shared/components/toast/toast.service';
import { firstActiveModuleRedirectGuard } from '../guards/panel-ui.guard';
import { AuthFacade } from '../store/auth/auth.facade';
import type { StartMenuPreference } from '../utils/start-menu.util';
import { resetStoreScopedCaches } from '../utils/store-scoped-cache';
import { AccessGateService } from './access-gate.service';
import { MenuFilterService } from './menu-filter.service';
import { StartMenuService } from './start-menu.service';
import { SubscriptionAccessService } from './subscription-access.service';

@Component({ template: '' })
class ScreenStub {}

describe('StartMenuService (QUI-1395)', () => {
  const item = (route: string): MenuItem => ({ label: route, icon: 'x', route });
  const settings = signal<unknown>(null);
  let menu$: Observable<MenuItem[]>;
  let refused: number;
  let toast: jasmine.SpyObj<ToastService>;
  let service: StartMenuService;
  let http: HttpTestingController;
  let router: Router;

  const store = (preference: StartMenuPreference) =>
    settings.set({ config: { start_menu: { STORE_ADMIN: preference } } });

  beforeEach(() => {
    settings.set(null);
    refused = 0;
    menu$ = of([item('/admin/dashboard'), item('/admin/pos'), item('/admin/vex')]);
    toast = jasmine.createSpyObj('ToastService', ['error']);
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([
          { path: 'admin', pathMatch: 'full', canActivate: [firstActiveModuleRedirectGuard], component: ScreenStub },
          { path: 'admin/dashboard', component: ScreenStub },
          { path: 'admin/pos', component: ScreenStub },
          { path: 'admin/orders/sales', component: ScreenStub },
          {
            path: 'admin/vex',
            component: ScreenStub,
            // Como `vexAccessGuard`: niega y vuelve a `/admin`.
            canActivate: [
              () => {
                refused++;
                void inject(Router).navigateByUrl('/admin');
                return false;
              },
            ],
          },
        ]),
        { provide: AuthFacade, useValue: { userSettings: settings, startMenuSynced: store } },
        {
          provide: MenuFilterService,
          useValue: {
            currentMenuTree: () => [],
            filteredTree$: () => menu$,
            firstActiveModuleRoute: () => '/admin/dashboard',
          },
        },
        { provide: ToastService, useValue: toast },
      ],
    });
    service = TestBed.inject(StartMenuService);
    http = TestBed.inject(HttpTestingController);
    router = TestBed.inject(Router);
  });

  afterEach(() => http.verify());

  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  describe('al abrir el panel', () => {
    it('sin elegir nada abre la de siempre', async () => {
      await router.navigateByUrl('/admin');
      expect(router.url).toBe('/admin/dashboard');
    });

    it('abre la elegida, conserva los parámetros y vale cada vez que se entra', async () => {
      store({ home: '/admin/pos', favorites: [] });
      for (let i = 0; i < 5; i++) {
        await router.navigateByUrl(`/admin?n=${i}`);
        expect(router.url).toBe(`/admin/pos?n=${i}`);
      }
    });

    it('un enlace directo abre lo suyo', async () => {
      store({ home: '/admin/pos', favorites: [] });
      await router.navigateByUrl('/admin/orders/sales');
      expect(router.url).toBe('/admin/orders/sales');
    });

    it('si el menú ya no la muestra, abre la de siempre sin aviso', async () => {
      store({ home: '/admin/payroll', favorites: [] });
      await router.navigateByUrl('/admin');
      expect(router.url).toBe('/admin/dashboard');
      expect(toast.error).not.toHaveBeenCalled();
    });

    it('si su propio control la devuelve a /admin, no queda en un bucle', async () => {
      store({ home: '/admin/vex', favorites: [] });
      await router.navigateByUrl('/admin');
      await settle();
      expect(router.url).toBe('/admin/dashboard');
      expect(refused).toBe(3);
    });

    it('si el menú no llega a tiempo, abre la de siempre', async () => {
      menu$ = NEVER;
      store({ home: '/admin/pos', favorites: [] });
      expect(await service.homeRoute()).toBeNull();
    });
  });

  describe('al guardar', () => {
    const next = () => http.expectOne((request) => request.url.endsWith('/auth/settings/start-menu'));

    it('se ve al instante y viaja completo', () => {
      store({ home: null, favorites: ['/admin/pos'] });
      service.save({ home: '/admin/pos' });

      expect(service.preference()).toEqual({ home: '/admin/pos', favorites: ['/admin/pos'] });
      const request = next();
      expect(request.request.method).toBe('PUT');
      expect(request.request.body).toEqual({ home: '/admin/pos', favorites: ['/admin/pos'] });
      request.flush({ success: true });
      expect(service.saving()).toBeFalse();
    });

    it('sin cambios no llama al servidor', () => {
      service.save({ home: null, favorites: [] });
      expect(service.saving()).toBeFalse();
    });

    it('dos toques seguidos se guardan en orden', () => {
      service.save({ favorites: ['/admin/pos'] });
      service.save({ favorites: ['/admin/pos', '/admin/dashboard'] });

      const first = next();
      expect(first.request.body.favorites).toEqual(['/admin/pos']);
      first.flush({ success: true });
      const second = next();
      expect(second.request.body.favorites).toEqual(['/admin/pos', '/admin/dashboard']);
      second.flush({ success: true });
      expect(service.preference().favorites.length).toBe(2);
    });

    it('si falla, vuelve a lo guardado y avisa', () => {
      store({ home: '/admin/pos', favorites: [] });
      service.save({ home: null });
      next().flush(null, { status: 500, statusText: 'x' });

      expect(service.preference().home).toBe('/admin/pos');
      expect(toast.error).toHaveBeenCalledTimes(1);
    });

    it('si el último falla, queda el anterior que sí se guardó', () => {
      service.save({ home: '/admin/pos' });
      service.save({ home: '/admin/dashboard' });
      next().flush({ success: true });
      next().flush({ success: false });

      expect(service.preference().home).toBe('/admin/pos');
    });
  });
});

/** Con el `MenuFilterService` real: es único y recuerda el último menú registrado. */
describe('StartMenuService al entrar a una tienda desde la organización (QUI-1395)', () => {
  it('abre la pantalla elegida, no la busca en el menú de la organización', async () => {
    const keys = ['dashboard', 'pos'];
    const panelUi = { dashboard: true, pos: true };
    const organization = { operating_scope: 'STORE', fiscal_scope: 'STORE' };
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            userSettings: signal({
              config: { start_menu: { STORE_ADMIN: { home: '/admin/pos', favorites: [] } } },
            }),
            getVisibleModules$: () => of(keys),
            userStoreType$: of('physical'),
            userIndustries$: of(['retail']),
            storeSettings$: of({}),
            userOrganization$: of(organization),
            activeFiscalAreas$: of([]),
            currentAppPanelUi$: of(panelUi),
            userPermissions$: of([]),
            fiscalScope: signal('STORE'),
            operatingScope: signal('STORE'),
            activeFiscalAreas: signal([]),
            fiscalStatus: signal(null),
            storeSettings: signal({}),
            userIndustries: signal(['retail']),
            userStoreType: signal('physical'),
            currentAppPanelUi: signal(panelUi),
            selectedAppType: signal('STORE_ADMIN'),
            hasPermission: () => false,
            hasAnyPermission: () => false,
            hasAnyRole: () => false,
            isModuleVisible: (key: string) => keys.includes(key),
            isOwner: () => true,
            isAdmin: () => false,
          },
        },
        {
          provide: AccessGateService,
          useValue: {
            mode: signal('audit'),
            industries: signal(null),
            orgPanelUi: signal(null),
            currentPlan: signal(null),
            report: () => undefined,
            currentApp: () => 'STORE_ADMIN',
            ensureLoaded: () => Promise.resolve(),
          },
        },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
        { provide: ToastService, useValue: {} },
      ],
    });
    const menuFilter = TestBed.inject(MenuFilterService);
    const service = TestBed.inject(StartMenuService);

    // El panel de organización registra su menú al montarse.
    menuFilter.filterMenuItems(ORG_ADMIN_MENU_ITEMS);
    expect(await service.homeRoute()).toBeNull();

    // `EnvironmentSwitchService` lo corre antes de navegar a la tienda.
    resetStoreScopedCaches();
    expect(await service.homeRoute()).toBe('/admin/pos');
  });
});
