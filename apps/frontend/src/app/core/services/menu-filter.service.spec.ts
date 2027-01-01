import { TestBed } from '@angular/core/testing';
import { signal, type WritableSignal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import {
  MenuFilterService,
  DEFAULT_ON_PANEL_KEYS,
  ADMINISTRATION_PERMISSION_ROUTES,
  PANEL_UI_NO_ACCESS_ROUTE,
} from './menu-filter.service';
import { AuthFacade } from '../store/auth/auth.facade';
import { SubscriptionAccessService } from './subscription-access.service';
import { MenuItem } from '../../shared/components/sidebar/sidebar.component';
import {
  MODULE_ROUTES,
  STORE_MODULE_CATALOG,
  resolveStoreModule,
} from '../../shared/constants/store-module-catalog.constant';
import { APP_MODULES } from '../../shared/constants/app-modules.constant';
import { getModulesHiddenByIndustries } from '../../shared/constants/industry-modules.constant';
import { BehaviorSubject, type Observable, firstValueFrom, map, of, take } from 'rxjs';
import { Router } from '@angular/router';
import { AccessGateService } from './access-gate.service';
import { IndustryPaywallService } from './industry-paywall.service';
import { ToastService } from '../../shared/components/toast/toast.service';
import { panelUiGuard } from '../guards/panel-ui.guard';
import { DashboardAccessExtension } from './dashboard-access-extension.service';
import { STORE_ADMIN_MENU_ITEMS } from '../../private/layouts/store-admin/store-admin-menu-items';
import { MODULE_INDUSTRIES, isIndustryAlwaysEnforced } from '../../shared/constants/module-industries';

/** Access gate stub (apps-f4): audit mode, industries from the session. */
function accessGateStub() {
  return {
    mode: signal<'audit' | 'enforce'>('audit'),
    industries: signal<string[] | null>(null),
    orgPanelUi: signal<Record<string, boolean> | null>(null),
    report: jasmine.createSpy('report'),
    currentApp: () => 'STORE_ADMIN' as const,
    currentPlan: signal<any>(null),
  };
}

/**
 * Collects every key in the STORE_ADMIN tree, parents and children alike.
 */
function allStoreAdminKeys(): string[] {
  const keys: string[] = [];
  const walk = (modules: typeof APP_MODULES.STORE_ADMIN) => {
    for (const module of modules) {
      keys.push(module.key);
      if (module.children?.length) walk(module.children);
    }
  };
  walk(APP_MODULES.STORE_ADMIN);
  return keys;
}

describe('store module catalog', () => {
  it('no deja rutas huérfanas: toda key de MODULE_ROUTES existe en APP_MODULES.STORE_ADMIN', () => {
    const known = new Set(allStoreAdminKeys());
    const orphans = Object.keys(MODULE_ROUTES).filter((key) => !known.has(key));
    expect(orphans)
      .withContext(
        `MODULE_ROUTES declara rutas para keys que ya no existen en APP_MODULES: ${orphans.join(', ')}`,
      )
      .toEqual([]);
  });

  it('no deja módulos inalcanzables: toda key de APP_MODULES.STORE_ADMIN tiene ruta', () => {
    const missing = allStoreAdminKeys().filter((key) => !MODULE_ROUTES[key]);
    expect(missing)
      .withContext(
        `Estos módulos existen en el editor de panel pero Vexi no sabría a dónde llevar al usuario: ${missing.join(', ')}`,
      )
      .toEqual([]);
  });

  it('toda entrada del catálogo trae label, ruta absoluta y descripción', () => {
    for (const entry of STORE_MODULE_CATALOG) {
      expect(entry.label.length).toBeGreaterThan(0);
      expect(entry.description.length).toBeGreaterThan(0);
      expect(entry.route.startsWith('/admin/'))
        .withContext(`"${entry.key}" apunta a "${entry.route}"`)
        .toBe(true);
    }
  });

  it('resuelve texto libre a un módulo, y devuelve null cuando es ambiguo', () => {
    expect(resolveStoreModule('inventory_pop')?.key).toBe('inventory_pop');
    expect(resolveStoreModule('Punto de Compra')?.key).toBe('inventory_pop');
    // Sin tildes ni mayúsculas.
    expect(resolveStoreModule('punto de venta')?.key).toBe('pos');
    // "Inventario" es subcadena de "Analíticas de Inventario", pero el label
    // exacto gana antes de llegar a la etapa de subcadenas: el usuario que
    // dice "inventario" quiere el módulo, no su pestaña de analíticas.
    expect(resolveStoreModule('inventario')?.key).toBe('inventory');
    // Sin label exacto y con varias coincidencias parciales, prefiere no
    // adivinar: "fiscal" toca siete módulos distintos.
    expect(resolveStoreModule('fiscal')).toBeNull();
    expect(resolveStoreModule('   ')).toBeNull();
  });
});

describe('MenuFilterService.diagnose', () => {
  let service: MenuFilterService;
  let authFacade: {
    fiscalScope: ReturnType<typeof signal<string>>;
    operatingScope: ReturnType<typeof signal<string>>;
    activeFiscalAreas: ReturnType<typeof signal<string[]>>;
    fiscalStatus: ReturnType<typeof signal<any>>;
    storeSettings: ReturnType<typeof signal<any>>;
    userIndustries: ReturnType<typeof signal<string[]>>;
    userStoreType: ReturnType<typeof signal<string | null>>;
    currentAppPanelUi: ReturnType<typeof signal<Record<string, boolean> | null>>;
    isModuleVisible: jasmine.Spy;
    hasPermission: jasmine.Spy;
    hasAnyRole: jasmine.Spy;
    hasAnyPermission: jasmine.Spy;
    isOwner: jasmine.Spy;
    isAdmin: jasmine.Spy;
    getVisibleModules$: jasmine.Spy;
    userStoreType$: unknown;
    userIndustries$: unknown;
    storeSettings$: unknown;
    userOrganization$: unknown;
    activeFiscalAreas$: unknown;
  };

  const item = (over: Partial<MenuItem> = {}): MenuItem =>
    ({ label: 'Inventario', icon: '', ...over }) as MenuItem;

  beforeEach(() => {
    authFacade = {
      fiscalScope: signal('STORE'),
      operatingScope: signal('STORE'),
      activeFiscalAreas: signal<string[]>([]),
      fiscalStatus: signal<any>(null),
      storeSettings: signal<any>(null),
      userIndustries: signal<string[]>(['retail']),
      userStoreType: signal<string | null>('physical'),
      currentAppPanelUi: signal<Record<string, boolean> | null>(null),
      isModuleVisible: jasmine.createSpy('isModuleVisible').and.returnValue(true),
      hasPermission: jasmine.createSpy('hasPermission').and.returnValue(true),
      hasAnyRole: jasmine.createSpy('hasAnyRole').and.returnValue(true),
      hasAnyPermission: jasmine.createSpy('hasAnyPermission').and.returnValue(true),
      isOwner: jasmine.createSpy('isOwner').and.returnValue(true),
      isAdmin: jasmine.createSpy('isAdmin').and.returnValue(true),
      getVisibleModules$: jasmine.createSpy('getVisibleModules$'),
      userStoreType$: null,
      userIndustries$: null,
      storeSettings$: null,
      userOrganization$: null,
      activeFiscalAreas$: null,
    };

    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: accessGateStub() },
        {
          provide: SubscriptionAccessService,
          useValue: { canUseAI: () => () => true },
        },
      ],
    });
    service = TestBed.inject(MenuFilterService);
  });

  it('reporta visible cuando ninguna capa bloquea', () => {
    const result = service.diagnose(item());
    expect(result.visible).toBe(true);
    expect(result.blockedBy).toBeNull();
  });

  it('culpa al panel del usuario cuando su mapa oculta el módulo', () => {
    // El owner ignora la capa user_panel_ui (C.1(2)): forzamos un usuario
    // SIN rol de owner para que el bloqueo siga siendo user_panel_ui.
    authFacade.isOwner.and.returnValue(false);
    authFacade.isModuleVisible.and.returnValue(false);
    const result = service.diagnose(item());
    expect(result.visible).toBe(false);
    expect(result.blockedBy).toBe('user_panel_ui');
    expect(result.fixPath).toBe('/admin/settings/general');
  });

  it('el apagado a nivel tienda gana sobre el del usuario', () => {
    authFacade.storeSettings.set({
      panel_ui: { STORE_ADMIN: { inventory: false } },
    });
    authFacade.isModuleVisible.and.returnValue(false);
    const result = service.diagnose(item());
    expect(result.blockedBy).toBe('store_panel_ui');
    expect(result.fixPath).toBe('/admin/settings/general/negocio?ajuste=modulos-tienda');
  });

  it('detecta el bloqueo por store_type', () => {
    authFacade.userStoreType.set('online');
    const result = service.diagnose(item({ label: 'Punto de Venta' }));
    expect(result.visible).toBe(false);
    expect(result.blockedBy).toBe('store_type');
  });

  it('F3 (R1): en la tienda STORE el área fiscal inactiva ya no oculta el módulo', () => {
    const result = service.diagnose(
      item({ label: 'Facturación', requiresFiscalArea: 'invoicing' } as any),
    );
    expect(result.visible).toBe(true);
    expect(result.blockedBy).toBeNull();
  });

  it('detecta el bloqueo por área fiscal no activada bajo alcance fiscal ORGANIZATION (temporal hasta F3b)', () => {
    authFacade.fiscalScope.set('ORGANIZATION');
    const result = service.diagnose(
      item({ label: 'Facturación', requiresFiscalArea: 'invoicing' } as any),
    );
    expect(result.visible).toBe(false);
    expect(result.blockedBy).toBe('fiscal_area');
    expect(result.fixPath).toBe('/admin/fiscal/activation');
  });

  it('explica la entrada de Usuarios sin permiso en lugar de solo ocultarla', () => {
    authFacade.hasPermission.and.returnValue(false);
    authFacade.isOwner.and.returnValue(false);
    authFacade.isAdmin.and.returnValue(false);
    const result = service.diagnose(
      item({ label: 'Usuarios', route: '/admin/settings/users' }),
    );
    expect(result.visible).toBe(false);
    expect(result.blockedBy).toBe('permission');
    expect(result.fixPath).toBeNull();
  });

  it('V8: «Órdenes de Venta» y «Órdenes de Compra» siguen obedeciendo su módulo', () => {
    authFacade.isOwner.and.returnValue(false);
    const orders = STORE_ADMIN_MENU_ITEMS.find((entry) => entry.label === 'Órdenes')!;
    for (const [label, key] of [
      ['Órdenes de Venta', 'orders_sales'],
      ['Órdenes de Compra', 'orders_purchase_orders'],
    ]) {
      const entry = orders.children!.find((child) => child.label === label)!;
      authFacade.isModuleVisible.and.returnValue(true);
      expect(service.isMenuItemVisible(entry)).withContext(label).toBeTrue();
      authFacade.isModuleVisible.and.callFake((module: string) => module !== key);
      expect(service.diagnose(entry).blockedBy).withContext(label).toBe('user_panel_ui');
    }
  });

  it('isMenuItemVisible es la proyección booleana de diagnose', () => {
    // Mismo motivo: con `isOwner=true` el filtro ignora user_panel_ui, así
    // que para verificar la proyección booleana del bloqueo necesitamos un
    // actor sin owner.
    authFacade.isOwner.and.returnValue(false);
    authFacade.isModuleVisible.and.returnValue(false);
    const menuItem = item();
    expect(service.isMenuItemVisible(menuItem)).toBe(
      service.diagnose(menuItem).visible,
    );
    expect(service.isMenuItemVisible(menuItem)).toBe(false);
  });

  it('diagnoseModule resuelve por key usando el catálogo', () => {
    // Forzamos no-owner por la misma razón (C.1(2)).
    authFacade.isOwner.and.returnValue(false);
    authFacade.isModuleVisible.and.returnValue(false);
    const result = service.diagnoseModule('inventory_pop');
    expect(result.visible).toBe(false);
    expect(result.blockedBy).toBe('user_panel_ui');
  });

  it('C6: hiddenWhenFiscalSetupComplete hides the item only when the fiscal setup is complete (synchronous, no extra load)', () => {
    const wizard = item({ label: 'Asistente fiscal', route: '/admin/fiscal/wizard', hiddenWhenFiscalSetupComplete: true });
    const area = (state: string) => ({ state, detector_signals: {}, wizard: { completed_steps: [] } });
    const block = (invoicing: string, accounting: string, payroll: string) => ({
      invoicing: area(invoicing), accounting: area(accounting), payroll: area(payroll),
    });

    authFacade.fiscalStatus.set(null);
    expect(service.diagnose(wizard).visible).toBe(true);

    authFacade.fiscalStatus.set(block('ACTIVE', 'WIP', 'INACTIVE'));
    expect(service.diagnose(wizard).visible).toBe(true);

    authFacade.fiscalStatus.set(block('ACTIVE', 'LOCKED', 'INACTIVE'));
    const hidden = service.diagnose(wizard);
    expect(hidden.visible).toBe(false);
    expect(hidden.blockedBy).toBe('fiscal_area');
    expect(hidden.fixPath).toBe('/admin/fiscal');

    // Sin la bandera, el mismo estado no oculta nada.
    expect(service.diagnose(item({ label: 'Asistente fiscal', route: '/admin/fiscal/wizard' })).visible).toBe(true);
  });
});

describe('MenuFilterService · C6 (H8): configuración fiscal completa en el panel de organización', () => {
  let service: MenuFilterService;
  let httpMock: HttpTestingController;
  const fiscalScope = signal<'STORE' | 'ORGANIZATION'>('STORE');
  const fiscalStatus = signal<unknown>(null);
  const area = (state: string) => ({ state, detector_signals: {}, wizard: { completed_steps: [] } });
  const block = (invoicing: string, accounting: string, payroll: string) => ({
    invoicing: area(invoicing), accounting: area(accounting), payroll: area(payroll),
  });
  const wizard = {
    label: 'Asistente fiscal',
    icon: '',
    route: '/admin/fiscal/wizard',
    hiddenWhenFiscalSetupComplete: true,
  } as MenuItem;
  const isStatusUrl = (req: { url: string }) => req.url.endsWith('/organization/settings/fiscal-status');

  beforeEach(() => {
    fiscalScope.set('STORE');
    fiscalStatus.set(null);
    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        {
          provide: AuthFacade,
          useValue: {
            fiscalScope,
            operatingScope: signal('STORE'),
            activeFiscalAreas: signal<string[]>([]),
            fiscalStatus,
            storeSettings: signal<unknown>(null),
            userIndustries: signal<string[]>(['retail']),
            userStoreType: signal<string | null>(null),
            currentAppPanelUi: signal<Record<string, boolean> | null>(null),
            selectedAppType: signal<string | null>('ORG_ADMIN'),
            isModuleVisible: () => true,
            hasPermission: () => true,
            hasAnyRole: () => true,
            hasAnyPermission: () => true,
            isOwner: () => true,
            isAdmin: () => true,
          },
        },
        { provide: AccessGateService, useValue: { ...accessGateStub(), currentApp: () => 'ORG_ADMIN' as const } },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(MenuFilterService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  afterEach(() => httpMock.verify());

  it('STORE: mientras llegan los estados no se pinta (no aparece y desaparece)', () => {
    expect(service.diagnose(wizard).visible).toBe(false);
    httpMock.expectOne(isStatusUrl).flush({
      data: {
        fiscal_scope: 'STORE',
        store_statuses: [
          { store_id: 1, store_name: 'A', fiscal_status: block('ACTIVE', 'WIP', 'INACTIVE') },
        ],
      },
    });
    expect(service.diagnose(wizard).visible).toBe(true);
  });

  it('STORE: si la lectura falla, el asistente se muestra (conservador)', () => {
    expect(service.diagnose(wizard).visible).toBe(false);
    httpMock.expectOne(isStatusUrl).flush('fail', { status: 403, statusText: 'Forbidden' });
    expect(service.diagnose(wizard).visible).toBe(true);
  });

  it('STORE: tras parchear el estado fiscal se vuelven a leer los estados de las tiendas', () => {
    service.diagnose(wizard);
    httpMock.expectOne(isStatusUrl).flush({
      data: {
        fiscal_scope: 'STORE',
        store_statuses: [
          { store_id: 1, store_name: 'A', fiscal_status: block('ACTIVE', 'WIP', 'INACTIVE') },
        ],
      },
    });
    expect(service.diagnose(wizard).visible).toBe(true);
    TestBed.tick();
    fiscalStatus.set(block('ACTIVE', 'LOCKED', 'INACTIVE'));
    TestBed.tick();
    service.diagnose(wizard);
    httpMock.expectOne(isStatusUrl).flush({
      data: {
        fiscal_scope: 'STORE',
        store_statuses: [
          { store_id: 1, store_name: 'A', fiscal_status: block('ACTIVE', 'LOCKED', 'INACTIVE') },
        ],
      },
    });
    expect(service.diagnose(wizard).visible).toBe(false);
  });

  it('STORE: diagnose lo oculta solo cuando TODAS las tiendas tienen la configuración completa', () => {
    service.diagnose(wizard);
    httpMock.expectOne(isStatusUrl).flush({
      data: {
        fiscal_scope: 'STORE',
        store_statuses: [
          { store_id: 1, store_name: 'A', fiscal_status: block('ACTIVE', 'LOCKED', 'INACTIVE') },
          { store_id: 2, store_name: 'B', fiscal_status: block('ACTIVE', 'INACTIVE', 'INACTIVE') },
        ],
      },
    });
    const hidden = service.diagnose(wizard);
    expect(hidden.visible).toBe(false);
    expect(hidden.fixPath).toBe('/admin/fiscal');
  });

  it('STORE: una tienda en WIP lo mantiene', () => {
    service.diagnose(wizard);
    httpMock.expectOne(isStatusUrl).flush({
      data: {
        fiscal_scope: 'STORE',
        store_statuses: [
          { store_id: 1, store_name: 'A', fiscal_status: block('ACTIVE', 'LOCKED', 'INACTIVE') },
          { store_id: 2, store_name: 'B', fiscal_status: block('ACTIVE', 'WIP', 'INACTIVE') },
        ],
      },
    });
    expect(service.diagnose(wizard).visible).toBe(true);
  });

  it('ORGANIZATION: usa el estado fiscal de la organización y no pide el de las tiendas', () => {
    fiscalScope.set('ORGANIZATION');
    fiscalStatus.set(block('ACTIVE', 'INACTIVE', 'INACTIVE'));
    expect(service.diagnose(wizard).visible).toBe(false);
    fiscalStatus.set(block('WIP', 'INACTIVE', 'INACTIVE'));
    expect(service.diagnose(wizard).visible).toBe(true);
    httpMock.expectNone(isStatusUrl);
  });
});

describe('gating de contratos por industria (A.2, ADR-02)', () => {
  it('toda industria sin construction oculta orders_contracts', () => {
    for (const industries of [
      ['retail'],
      ['restaurant'],
      ['manufacturing'],
      ['service'],
      ['gym'],
    ]) {
      expect(getModulesHiddenByIndustries(industries))
        .withContext(`industrias [${industries.join(',')}]`)
        .toContain('orders_contracts');
    }
  });

  it('construction (sola o multi-industria) conserva orders_contracts', () => {
    expect(getModulesHiddenByIndustries(['construction'])).not.toContain(
      'orders_contracts',
    );
    expect(
      getModulesHiddenByIndustries(['retail', 'construction']),
    ).not.toContain('orders_contracts');
  });

  it('sin industrias no oculta nada (fallback defensivo existente)', () => {
    expect(getModulesHiddenByIndustries([])).toEqual([]);
    expect(getModulesHiddenByIndustries(null)).toEqual([]);
  });
});

describe('gating de hotelería por industria (H0.1)', () => {
  const HOSPITALITY_KEYS = [
    'hospitality',
    'hospitality_rooms',
    'hospitality_reservations',
    'hospitality_rates',
  ];

  it('hospitality sola ve Hotelería y no la agenda de citas', () => {
    const hidden = getModulesHiddenByIndustries(['hospitality']);
    for (const key of HOSPITALITY_KEYS) {
      expect(hidden).withContext(key).not.toContain(key);
    }
    expect(hidden).toContain('orders_reservations');
    expect(hidden).toContain('restaurant_ops');
  });

  it('hospitality + restaurant ve Hotelería y Mesas', () => {
    const hidden = getModulesHiddenByIndustries(['hospitality', 'restaurant']);
    for (const key of [...HOSPITALITY_KEYS, 'restaurant_ops', 'restaurant_ops_tables']) {
      expect(hidden).withContext(key).not.toContain(key);
    }
  });

  it('toda industria sin hospitality oculta Hotelería', () => {
    for (const industries of [
      ['retail'],
      ['restaurant'],
      ['manufacturing'],
      ['service'],
      ['gym'],
      ['construction'],
    ]) {
      const hidden = getModulesHiddenByIndustries(industries);
      for (const key of HOSPITALITY_KEYS) {
        expect(hidden)
          .withContext(`industrias [${industries.join(',')}] → ${key}`)
          .toContain(key);
      }
    }
  });

  it('las keys de hotelería existen en APP_MODULES y MODULE_ROUTES', () => {
    const keys = allStoreAdminKeys();
    for (const key of HOSPITALITY_KEYS) {
      expect(keys).withContext(key).toContain(key);
      expect(MODULE_ROUTES[key]).withContext(key).toMatch(/^\/admin\/hospitality\//);
    }
  });
});

describe('gating de manufactura por industria', () => {
  const MANUFACTURING_KEYS = [
    'manufacturing',
    'manufacturing_formulas',
    'manufacturing_orders',
    'manufacturing_settings',
  ];

  it('manufacturing sola ve Producción y sigue ocultando restaurant_ops', () => {
    const hidden = getModulesHiddenByIndustries(['manufacturing']);
    for (const key of MANUFACTURING_KEYS) {
      expect(hidden).withContext(key).not.toContain(key);
    }
    expect(hidden).toContain('restaurant_ops');
  });

  it('toda industria sin manufacturing oculta las keys de manufactura (en restaurante, Producción se ve con la suya)', () => {
    for (const industries of [
      ['retail'],
      ['restaurant'],
      ['service'],
      ['gym'],
      ['construction'],
      ['hospitality'],
    ]) {
      const hidden = getModulesHiddenByIndustries(industries);
      for (const key of MANUFACTURING_KEYS) {
        expect(hidden)
          .withContext(`industrias [${industries.join(',')}] → ${key}`)
          .toContain(key);
      }
    }
  });

  it('las keys de manufactura existen en APP_MODULES y MODULE_ROUTES', () => {
    const keys = allStoreAdminKeys();
    for (const key of MANUFACTURING_KEYS) {
      expect(keys).withContext(key).toContain(key);
      expect(MODULE_ROUTES[key]).withContext(key).toMatch(/^\/admin\/manufacturing\//);
    }
  });
});

describe('MenuFilterService.firstActiveModuleRoute (QUI-860)', () => {
  let service: MenuFilterService;
  let authFacade: {
    fiscalScope: ReturnType<typeof signal<string>>;
    operatingScope: ReturnType<typeof signal<string>>;
    fiscalStatus: ReturnType<typeof signal<any>>;
    activeFiscalAreas: ReturnType<typeof signal<string[]>>;
    storeSettings: ReturnType<typeof signal<any>>;
    userIndustries: ReturnType<typeof signal<string[]>>;
    userStoreType: ReturnType<typeof signal<string | null>>;
    currentAppPanelUi: ReturnType<typeof signal<Record<string, boolean> | null>>;
    isModuleVisible: jasmine.Spy;
    hasPermission: jasmine.Spy;
    hasAnyRole: jasmine.Spy;
    hasAnyPermission: jasmine.Spy;
    isOwner: jasmine.Spy;
    isAdmin: jasmine.Spy;
    getVisibleModules$: jasmine.Spy;
    selectedAppType: ReturnType<typeof signal<string | null>>;
    userStoreType$: unknown;
    userIndustries$: unknown;
    storeSettings$: unknown;
    userOrganization$: unknown;
    activeFiscalAreas$: unknown;
    currentAppPanelUi$: unknown;
    userPermissions$: unknown;
    userSettings: ReturnType<typeof signal<any>>;
  };

  beforeEach(() => {
    authFacade = {
      fiscalScope: signal('STORE'),
      operatingScope: signal('STORE'),
      fiscalStatus: signal<any>(null),
      activeFiscalAreas: signal<string[]>([]),
      storeSettings: signal<any>(null),
      userIndustries: signal<string[]>(['retail']),
      userStoreType: signal<string | null>('physical'),
      currentAppPanelUi: signal<Record<string, boolean> | null>(null),
      isModuleVisible: jasmine.createSpy('isModuleVisible').and.returnValue(false),
      hasPermission: jasmine.createSpy('hasPermission').and.returnValue(true),
      hasAnyRole: jasmine.createSpy('hasAnyRole').and.returnValue(false),
      hasAnyPermission: jasmine.createSpy('hasAnyPermission').and.returnValue(false),
      isOwner: jasmine.createSpy('isOwner').and.returnValue(false),
      isAdmin: jasmine.createSpy('isAdmin').and.returnValue(false),
      getVisibleModules$: jasmine.createSpy('getVisibleModules$').and.returnValue(of(['pos', 'products'])),
      // QUI-1099: el árbol en frío es el del sidebar, que incluye el
      // «Asistente fiscal» (lee el app type para su permiso).
      selectedAppType: signal<string | null>('STORE_ADMIN'),
      userStoreType$: of('physical'),
      userIndustries$: of(['retail']),
      storeSettings$: of(null),
      userOrganization$: of(null),
      activeFiscalAreas$: of([]),
      currentAppPanelUi$: of(null),
      userPermissions$: of([]),
      userSettings: signal<any>(null),
    };

    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: accessGateStub() },
        {
          provide: SubscriptionAccessService,
          useValue: { canUseAI: () => () => true },
        },
      ],
    });
    service = TestBed.inject(MenuFilterService);
  });

  it('QUI-967: sin permisos de indicadores pero con un panel principal visible, ve y entra al Panel Principal', () => {
    authFacade.isModuleVisible.and.callFake(
      (key: string) => key === 'dashboard' || key === 'pos',
    );
    TestBed.inject(DashboardAccessExtension).register(() => true);
    expect(service.firstActiveModuleRoute([])).toBe('/admin/dashboard');
    const diagnosis = service.diagnose({
      label: 'Panel Principal',
      route: '/admin/dashboard',
      icon: '',
    } as any);
    expect(diagnosis.visible).toBeTrue();
  });

  it('un usuario operativo cajero con pos activo es enrutado a /admin/pos', () => {
    authFacade.isModuleVisible.and.callFake((key: string) => key === 'pos');
    const route = service.firstActiveModuleRoute([]);
    expect(route).toBe('/admin/pos');
  });

  it('un usuario operativo con dashboard: true en panel_ui pero sin permisos omite el dashboard y es enrutado a /admin/pos', () => {
    // Simular que el usuario tiene 'dashboard' y 'pos' en panel_ui, pero sin permisos para dashboard
    authFacade.isModuleVisible.and.callFake(
      (key: string) => key === 'dashboard' || key === 'pos',
    );
    const route = service.firstActiveModuleRoute([]);
    expect(route).toBe('/admin/pos');
  });

  it('diagnose para /admin/dashboard devuelve visible: false con blockedBy: permission si no tiene acceso', () => {
    // panel_ui lo muestra: el bloqueo debe venir del permiso, no de panel_ui.
    authFacade.isModuleVisible.and.returnValue(true);
    authFacade.isOwner.and.returnValue(false);
    authFacade.isAdmin.and.returnValue(false);
    authFacade.hasAnyRole.and.returnValue(false);
    authFacade.hasAnyPermission.and.returnValue(false);
    const diagnosis = service.diagnose({
      label: 'Panel Principal',
      route: '/admin/dashboard',
      icon: '',
    } as any);
    expect(diagnosis.visible).toBeFalse();
    expect(diagnosis.blockedBy).toBe('permission');
  });

  it('un usuario operativo con solo pedidos es enrutado a la primera ruta de pedidos visible', () => {
    authFacade.isModuleVisible.and.callFake(
      (key: string) => key === 'orders' || key === 'orders_sales',
    );
    const route = service.firstActiveModuleRoute([]);
    expect(route).toBe('/admin/orders/sales');
  });

  it('un usuario sin ningún módulo visible es llevado a /admin/no-access', () => {
    // Con el permiso de Impresoras o el de conectar su IA entraría ahí (store-admin-tools-menu.spec.ts).
    authFacade.hasPermission.and.callFake(
      (permission: string) => !['store:vendix_print:read', 'store:integrations:mcp'].includes(permission),
    );
    authFacade.isModuleVisible.and.returnValue(false);
    // Opt-out entries (Importación inteligente) show by permission: with none, nothing is left.
    authFacade.hasPermission.and.returnValue(false);
    const route = service.firstActiveModuleRoute([]);
    expect(route).toBe('/admin/no-access');
  });

  it('QUI-1392: lo que la persona oculta sale de su menú y de su entrada, no de lo que puede ver', async () => {
    const visible = ['pos', 'products', 'orders', 'orders_sales'];
    authFacade.isModuleVisible.and.callFake((key: string) => visible.includes(key));
    authFacade.userSettings.set({ config: { panel_hidden: { STORE_ADMIN: { modules: ['pos'], submodules: {} } } } });
    const menu: MenuItem[] = [
      { orderKey: 'pos', label: 'Punto de Venta', route: '/admin/pos', icon: '' },
      { orderKey: 'products', label: 'Productos', route: '/admin/products', icon: '' },
    ];
    const keys = async (tree: Observable<MenuItem[]>) => (await firstValueFrom(tree)).map((item) => item.orderKey);
    expect(await keys(service.availableTree$(menu))).toContain('pos');
    expect(await keys(service.filteredTree$(menu))).not.toContain('pos');
    expect(service.firstActiveModuleRoute([])).not.toBe('/admin/pos');

    // Mostrar no abre nada: lo que el negocio apagó sigue afuera aunque nadie lo oculte.
    visible.splice(visible.indexOf('products'), 1);
    authFacade.userSettings.set({ config: {} });
    expect(service.diagnose(menu[1]).visible).toBeFalse();
  });

  it('un propietario (owner) siempre tiene acceso al panel y no cae a /admin/no-access', () => {
    authFacade.isOwner.and.returnValue(true);
    authFacade.isModuleVisible.and.returnValue(false);
    const route = service.firstActiveModuleRoute([]);
    expect(route).not.toBe('/admin/no-access');
  });
});

describe('MenuFilterService.registerMenuTree — QUI-773 (orden registrado vs carga en frío)', () => {
  let service: MenuFilterService;
  let warnSpy: jasmine.Spy;

  const posNode: MenuItem = {
    label: 'Punto de Venta',
    icon: '',
    route: '/admin/pos',
    panelUiKey: 'pos',
  };
  const ordersNode: MenuItem = {
    label: 'Órdenes',
    icon: '',
    route: '/admin/orders/sales',
    panelUiKey: 'orders_sales',
  };

  beforeEach(() => {
    const authFacade = {
      fiscalScope: signal('STORE'),
      operatingScope: signal('STORE'),
      activeFiscalAreas: signal<string[]>([]),
      storeSettings: signal<any>(null),
      userIndustries: signal<string[]>(['retail']),
      userStoreType: signal<string | null>('physical'),
      currentAppPanelUi: signal<Record<string, boolean> | null>(null),
      // Sidebar en frío: «Punto de Venta» va antes que «Órdenes».
      isModuleVisible: jasmine
        .createSpy('isModuleVisible')
        .and.callFake((key: string) =>
          ['pos', 'orders', 'orders_sales'].includes(key),
        ),
      hasPermission: jasmine.createSpy('hasPermission').and.returnValue(true),
      hasAnyRole: jasmine.createSpy('hasAnyRole').and.returnValue(false),
      hasAnyPermission: jasmine.createSpy('hasAnyPermission').and.returnValue(false),
      isOwner: jasmine.createSpy('isOwner').and.returnValue(false),
      isAdmin: jasmine.createSpy('isAdmin').and.returnValue(false),
      getVisibleModules$: jasmine.createSpy('getVisibleModules$'),
    };

    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: accessGateStub() },
        {
          provide: SubscriptionAccessService,
          useValue: { canUseAI: () => () => true },
        },
      ],
    });
    service = TestBed.inject(MenuFilterService);
    warnSpy = spyOn(console, 'warn');
  });

  it('advierte una vez con ambas rutas si el primer ítem visible difiere de la carga en frío', () => {
    service.registerMenuTree([ordersNode, posNode]);

    expect(service.menuOrderDivergence([ordersNode, posNode])).toEqual({
      sidebar: '/admin/orders/sales',
      cold: '/admin/pos',
    });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const message = warnSpy.calls.mostRecent().args[0] as string;
    expect(message).toContain('[MenuFilterService] QUI-773');
    expect(message).toContain('/admin/orders/sales');
    expect(message).toContain('/admin/pos');
    // Diagnóstico, no fix: el árbol registrado sigue mandando.
    expect(service.currentMenuTree()).toEqual([ordersNode, posNode]);
  });

  it('no advierte si el primer ítem visible coincide con la carga en frío', () => {
    service.registerMenuTree([posNode, ordersNode]);

    expect(service.menuOrderDivergence([posNode, ordersNode])).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('no repite la advertencia al re-registrar el mismo árbol divergente', () => {
    service.registerMenuTree([ordersNode, posNode]);
    service.registerMenuTree([ordersNode, posNode]);
    service.registerMenuTree([ordersNode, posNode]);

    expect(warnSpy).toHaveBeenCalledTimes(1);
  });
});

/**
 * F3 (R1 · DT-32): the read-only fallback and the area gates only apply to a
 * store under an ORGANIZATION fiscal scope (temporary until F3b) and to the
 * organization panel. A store that owns its fiscal scope sees the full
 * Facturación module in any state.
 */
describe('MenuFilterService — QUI-1099 (carga en frío entra al primer módulo del menú lateral)', () => {
  let service: MenuFilterService;
  let warnSpy: jasmine.Spy;
  const storeSettings = signal<any>(null);

  beforeEach(() => {
    storeSettings.set(null);
    // Restaurante con Mesas y Órdenes activos. Sin orden guardado, se
    // entra a «Órdenes» antes que a «Restaurante» (`LANDING_MODULES`).
    const visible = new Set([
      'restaurant_ops',
      'restaurant_ops_tables',
      'orders',
      'orders_sales',
    ]);
    const authFacade = {
      fiscalScope: signal('STORE'),
      operatingScope: signal('STORE'),
      activeFiscalAreas: signal<string[]>([]),
      storeSettings,
      userIndustries: signal<string[]>(['restaurant']),
      userStoreType: signal<string | null>('physical'),
      currentAppPanelUi: signal<Record<string, boolean> | null>(null),
      isModuleVisible: jasmine
        .createSpy('isModuleVisible')
        .and.callFake((key: string) => visible.has(key)),
      selectedAppType: signal<string | null>('STORE_ADMIN'),
      hasPermission: jasmine.createSpy('hasPermission').and.returnValue(true),
      hasAnyRole: jasmine.createSpy('hasAnyRole').and.returnValue(false),
      hasAnyPermission: jasmine.createSpy('hasAnyPermission').and.returnValue(false),
      isOwner: jasmine.createSpy('isOwner').and.returnValue(false),
      isAdmin: jasmine.createSpy('isAdmin').and.returnValue(false),
      getVisibleModules$: jasmine.createSpy('getVisibleModules$'),
    };

    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: accessGateStub() },
        {
          provide: SubscriptionAccessService,
          useValue: { canUseAI: () => () => true },
        },
      ],
    });
    service = TestBed.inject(MenuFilterService);
    warnSpy = spyOn(console, 'warn');
  });

  it('sin layout montado, el destino es el primer módulo visible del menú lateral, no el del catálogo', () => {
    const coldTarget = service.firstActiveModuleRoute(service.currentMenuTree());

    expect(coldTarget).toBe('/admin/orders/sales');
    // Mismo destino que da el sidebar real una vez montado.
    expect(coldTarget).toBe(
      service.firstActiveModuleRoute([...STORE_ADMIN_MENU_ITEMS]),
    );
    // Un caller que pasa un árbol vacío cae al mismo árbol del sidebar.
    expect(service.firstActiveModuleRoute([])).toBe('/admin/orders/sales');
  });

  it('si la tienda sube Restaurante, el destino es el primer módulo de ese menú (QUI-1392)', () => {
    storeSettings.set({
      panel_order: { STORE_ADMIN: { modules: ['restaurant_ops', 'orders'], submodules: {} } },
    });
    expect(service.firstActiveModuleRoute([])).toBe('/admin/restaurant-ops/tables');
  });

  it('el aviso de desarrollo de QUI-773 no salta al registrar el árbol del sidebar', () => {
    service.registerMenuTree([...STORE_ADMIN_MENU_ITEMS]);

    expect(service.menuOrderDivergence([...STORE_ADMIN_MENU_ITEMS])).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('no reordena el catálogo de «Módulos del Panel»: Órdenes sigue antes que Restaurante', () => {
    const keys = APP_MODULES.STORE_ADMIN.map((m) => m.key);
    expect(keys.indexOf('orders')).toBeLessThan(keys.indexOf('restaurant_ops'));
  });
});

describe('MenuFilterService fiscal read fallback for received documents', () => {
  let service: MenuFilterService;
  let visibleModules$: BehaviorSubject<string[]>;
  let panelUi$: BehaviorSubject<Record<string, boolean>>;
  let permissions$: BehaviorSubject<string[]>;
  let settings$: BehaviorSubject<Record<string, any>>;
  let activeAreas$: BehaviorSubject<string[]>;
  let organization$: BehaviorSubject<Record<string, string>>;
  let settingsState: WritableSignal<Record<string, any>>;
  let panelUiState: WritableSignal<Record<string, boolean>>;
  let fiscalScope: WritableSignal<string>;
  let userSettings: WritableSignal<any>;
  /** Moves the filter (organization$) and diagnose (fiscalScope) together. */
  const setScope = (scope: 'STORE' | 'ORGANIZATION') => {
    organization$.next({ operating_scope: scope, fiscal_scope: scope });
    fiscalScope.set(scope);
  };

  const buildTree = (scope: 'STORE' | 'ORGANIZATION' = 'STORE'): MenuItem[] => [{
    label: 'Fiscal', icon: 'landmark', children: [
      { label: 'Operación fiscal', icon: 'clipboard-list', route: '/admin/fiscal', requiredFiscalScope: scope },
      {
        label: 'Facturación', icon: 'file-text', route: '/admin/invoicing',
        requiredFiscalScope: scope, requiresFiscalArea: 'invoicing',
        fiscalReadFallback: {
          permission: scope === 'STORE' ? 'invoicing:received:read' : 'organization:invoicing:received:read',
          route: '/admin/invoicing/received-documents',
        },
      },
      { label: 'Contabilidad', icon: 'book-open', route: '/admin/accounting', requiredFiscalScope: scope, requiresFiscalArea: 'accounting' },
    ],
  }];

  beforeEach(() => {
    visibleModules$ = new BehaviorSubject<string[]>(['fiscal_operations']); // inactive selector removed invoicing but activation remains.
    panelUi$ = new BehaviorSubject<Record<string, boolean>>({ invoicing: true, accounting: true, fiscal_operations: true });
    permissions$ = new BehaviorSubject<string[]>(['invoicing:received:read']);
    settings$ = new BehaviorSubject<Record<string, any>>({});
    activeAreas$ = new BehaviorSubject<string[]>([]);
    // Store under an ORGANIZATION fiscal scope: where the fallback still lives.
    organization$ = new BehaviorSubject<Record<string, string>>({ operating_scope: 'STORE', fiscal_scope: 'ORGANIZATION' });
    fiscalScope = signal<string>('ORGANIZATION');
    settingsState = signal<Record<string, any>>({});
    userSettings = signal<any>(null);
    panelUiState = signal<Record<string, boolean>>({ invoicing: true, accounting: true, fiscal_operations: true });
    const authFacade = {
      getVisibleModules$: () => visibleModules$.asObservable(),
      userStoreType$: of('physical'), userIndustries$: of(['retail']), storeSettings$: settings$.asObservable(),
      userOrganization$: organization$.asObservable(), activeFiscalAreas$: activeAreas$.asObservable(),
      currentAppPanelUi$: panelUi$.asObservable(), userPermissions$: permissions$.asObservable(),
      fiscalScope, operatingScope: signal('STORE'), activeFiscalAreas: signal<string[]>([]),
      storeSettings: settingsState, userSettings, userIndustries: signal(['retail']), userStoreType: signal<string | null>('physical'),
      currentAppPanelUi: panelUiState,
      storeHasPqrs: signal(false),
      hasPermission: (permission: string) => permissions$.value.includes(permission), hasAnyRole: () => true, hasAnyPermission: () => true,
      isOwner: () => true, isAdmin: () => true,
    };
    TestBed.configureTestingModule({ providers: [
      MenuFilterService, { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: accessGateStub() },
      { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
    ] });
    service = TestBed.inject(MenuFilterService);
  });

  const filteredOnce = async (scope: 'STORE' | 'ORGANIZATION' = 'STORE') => {
    return firstValueFrom(service.filterMenuItems(buildTree(scope)).pipe(take(1)));
  };

  it('QUI-1392: ordena lo visible (persona, tienda, recomendado) y nunca muestra lo oculto', async () => {
    const entry = (label: string, orderKey: string): MenuItem => ({ label, icon: 'x', route: `/admin/${orderKey}`, orderKey });
    const tree = [entry('Productos', 'products'), entry('Punto de Venta', 'pos'), entry('Órdenes', 'orders')];
    visibleModules$.next(['orders', 'products']);
    const seen: string[][] = [];
    const subscription = service.filterMenuItems(tree).subscribe((items) => seen.push(items.map((item) => item.label)));
    const last = async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      return seen[seen.length - 1];
    };
    const saved = (modules: string[]) => ({ panel_order: { STORE_ADMIN: { modules, submodules: {} } } });

    expect(await last()).toEqual(['Órdenes', 'Productos']);
    settingsState.set(saved(['pos', 'products', 'orders']));
    expect(await last()).toEqual(['Productos', 'Órdenes']);
    userSettings.set({ config: saved(['orders', 'products']) });
    expect(await last()).toEqual(['Órdenes', 'Productos']);
    subscription.unsubscribe();
  });

  it('shows only a received-documents route when fiscal area is inactive and the exact reader permission is present', async () => {
    const result = await filteredOnce();
    // Operación fiscal belongs to the store's own fiscal scope, so only the inbox remains.
    expect(result[0]?.children?.map((child) => child.route)).toEqual(['/admin/invoicing/received-documents']);
    expect(service.diagnose(buildTree()[0].children![1]).visible).toBe(true);
    expect(service.isMenuItemVisible(buildTree()[0].children![1])).toBe(true);
    expect(result[0].children?.[0]).toEqual(jasmine.objectContaining({ label: 'Documentos recibidos', panelUiKey: 'invoicing', _fiscalReadFallbackActive: true, panelUiOptOut: false }) as any);
    expect(result[0].children?.[0]?.requiresFiscalArea).toBeUndefined();
    expect(result[0].children?.[0]?.requiredFiscalScope).toBeUndefined();
  });

  it('hides the fallback when permission is absent, even if panel_ui is enabled', async () => {
    permissions$.next([]);
    const result = await filteredOnce();
    expect(result[0]?.children?.map((child) => child.route)).toBeUndefined();
    expect(service.diagnose(buildTree()[0].children![1]).blockedBy).toBe('permission');
  });

  it('requires raw per-user panel_ui true and preserves the store-wide ceiling', async () => {
    panelUi$.next({ invoicing: false, accounting: true, fiscal_operations: true });
    panelUiState.set({ invoicing: false, accounting: true, fiscal_operations: true });
    expect((await filteredOnce())[0]?.children?.map((child) => child.route)).toBeUndefined();
    expect(service.diagnose(buildTree()[0].children![1]).blockedBy).toBe('user_panel_ui');

    panelUi$.next({ invoicing: true, accounting: true, fiscal_operations: true });
    panelUiState.set({ invoicing: true, accounting: true, fiscal_operations: true });
    settingsState.set({ panel_ui: { STORE_ADMIN: { invoicing: false } } });
    settings$.next({ panel_ui: { STORE_ADMIN: { invoicing: false } } });
    expect((await filteredOnce())[0]?.children?.map((child) => child.route)).toBeUndefined();
    expect(service.diagnose(buildTree()[0].children![1]).blockedBy).toBe('store_panel_ui');
  });

  it('F3: the store that owns its fiscal scope gets the full Facturación route in any state; the wrong scope gets the inbox', async () => {
    setScope('STORE');
    visibleModules$.next(['invoicing', 'fiscal_operations', 'accounting']);
    for (const areas of [[], ['invoicing']]) {
      activeAreas$.next(areas);
      expect((await filteredOnce())[0]?.children?.map((child) => child.route))
        .withContext(areas.join() || 'inactive')
        .toEqual(['/admin/fiscal', '/admin/invoicing', '/admin/accounting']);
    }
    expect(service.diagnose(buildTree()[0].children![1]).visible).toBe(true);

    visibleModules$.next(['fiscal_operations']);
    activeAreas$.next([]);
    setScope('ORGANIZATION');
    expect((await filteredOnce('STORE'))[0]?.children?.map((child) => child.route)).toEqual(['/admin/invoicing/received-documents']);
    visibleModules$.next(['fiscal_operations']);
    permissions$.next(['organization:invoicing:received:read']);
    expect((await filteredOnce('ORGANIZATION'))[0]?.children?.map((child) => child.route)).toEqual(['/admin/fiscal', '/admin/invoicing/received-documents']);
  });

  it('names the org admin read-only inbox «Documentos recibidos», not «Facturación»', async () => {
    organization$.next({ operating_scope: 'ORGANIZATION', fiscal_scope: 'ORGANIZATION' });
    permissions$.next(['organization:invoicing:received:read']);
    // Same shape as the org admin layout entry (explicit `panelUiKey`).
    const tree = buildTree('ORGANIZATION');
    tree[0].children![1] = { ...tree[0].children![1], panelUiKey: 'invoicing', panelUiOptOut: true };
    const children = (await firstValueFrom(service.filterMenuItems(tree).pipe(take(1))))[0]?.children ?? [];
    const inbox = children.find((child) => child.route === '/admin/invoicing/received-documents');
    expect(inbox).toEqual(jasmine.objectContaining({ label: 'Documentos recibidos', panelUiKey: 'invoicing', _fiscalReadFallbackActive: true }) as any);
    expect(children.map((child) => child.label)).not.toContain('Facturación');
  });

  it('keeps a fiscal group that has only its read-only received-document child', async () => {
    const tree: MenuItem[] = [{ label: 'Fiscal', icon: 'landmark', children: [buildTree()[0].children![1]] }];
    const result = await firstValueFrom(service.filterMenuItems(tree).pipe(take(1)));
    expect(result.length).toBe(1);
    expect(result[0].children?.map((child) => child.route)).toEqual(['/admin/invoicing/received-documents']);
  });

  it('reacts when read permission is revoked and never reveals another inactive fiscal module', async () => {
    const observed: string[][] = [];
    const subscription = service.filterMenuItems(buildTree()).subscribe((tree) => observed.push(tree[0]?.children?.map((child) => child.route!) ?? []));
    await firstValueFrom(service.filterMenuItems(buildTree()).pipe(take(1)));
    permissions$.next([]);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(observed[observed.length - 1]).toEqual([]);
    expect(observed.some((routes) => routes.includes('/admin/accounting'))).toBe(false);
    subscription.unsubscribe();
  });

  it('hiddenWhenFiscalAreaActive (organization panel, unchanged until F6): shows the activation entry while the area is WIP and hides it once ACTIVE', async () => {
    const activation: MenuItem = {
      label: 'Activar facturación electrónica', icon: 'zap', route: '/admin/invoicing/activation',
      panelUiOptOut: true, requiredFiscalScope: 'ORGANIZATION', hiddenWhenFiscalAreaActive: 'invoicing',
    };
    const tree: MenuItem[] = [{ label: 'Fiscal', icon: 'landmark', children: [activation] }];
    const routes = async () => (await firstValueFrom(service.filterMenuItems(tree).pipe(take(1))))[0]?.children?.map((c) => c.route);
    // `diagnose` lee la señal y el filtro el observable: ambos deben moverse juntos.
    const facade = TestBed.inject(AuthFacade) as unknown as { activeFiscalAreas: { set(v: string[]): void } };
    const setAreas = (areas: string[]) => { activeAreas$.next(areas); facade.activeFiscalAreas.set(areas); };

    setAreas([]);
    expect(await routes()).toEqual(['/admin/invoicing/activation']);
    expect(service.diagnose(activation).visible).toBe(true);

    setAreas(['invoicing']);
    expect(await routes()).toBeUndefined();
    expect(service.diagnose(activation).visible).toBe(false);

    setAreas(['payroll']);
    expect(await routes()).toEqual(['/admin/invoicing/activation']);
  });

  it('H0.5: an panelUiOptOut group with every child hidden is not rendered', async () => {
    const tree: MenuItem[] = [{
      label: 'Configuración', icon: 'settings', panelUiOptOut: true,
      children: [{ label: 'General', icon: 'circle', route: '/admin/settings/general' }],
    }];
    const labels = async () => (await firstValueFrom(service.filterMenuItems(tree).pipe(take(1)))).map((i) => i.label);

    // Receptionist preset: settings_general is off → no empty "Configuración".
    expect(await labels()).toEqual([]);

    // Control: with the child visible the group still shows.
    visibleModules$.next(['fiscal_operations', 'settings', 'settings_general']);
    expect(await labels()).toEqual(['Configuración']);
  });
});

/**
 * apps-module T0/T7/T9. Bandeja, Pipeline, Tareas y Segmentos dejan
 * `alwaysVisible` y pasan a tener key opt-out; la entrada «Todas las apps»
 * existe solo con `store_settings.apps.enabled` y el permiso de lectura.
 */
describe('MenuFilterService — apps-module (keys opt-out y catálogo Apps)', () => {
  let service: MenuFilterService;
  let visibleModules$: BehaviorSubject<string[]>;
  let panelUi$: BehaviorSubject<Record<string, boolean>>;
  let settings$: BehaviorSubject<Record<string, any>>;
  let settingsState: WritableSignal<Record<string, any>>;
  let panelUiState: WritableSignal<Record<string, boolean>>;
  let permissions: string[];
  let owner: boolean;

  const clientes = (): MenuItem[] => [{
    label: 'Clientes', icon: 'users', children: [
      { label: 'Todos los Clientes', icon: 'circle', route: '/admin/customers/all' },
      { label: 'Bandeja', icon: 'inbox', route: '/admin/customers/inbox', panelUiKey: 'customers_inbox' },
      { label: 'Pipeline', icon: 'trending-up', route: '/admin/customers/pipeline', panelUiKey: 'customers_pipeline' },
      { label: 'Tareas', icon: 'check-square', route: '/admin/customers/tasks', panelUiKey: 'customers_tasks' },
      { label: 'Segmentos', icon: 'users', route: '/admin/customers/segments', panelUiKey: 'customers_segments' },
    ],
  }];
  const appsGroup = (): MenuItem[] => [{
    label: 'Apps', icon: 'app-window', children: [
      { label: 'Todas las apps', icon: 'layout-grid', route: '/admin/apps', panelUiKey: 'apps' },
      { label: 'Tienda en línea', icon: 'shopping-bag', route: '/admin/ecommerce' },
    ],
  }];
  const routes = async (tree: MenuItem[]) =>
    (await firstValueFrom(service.filterMenuItems(tree).pipe(take(1))))
      .flatMap((i) => (i.children ?? [i]).map((c) => c.route));
  const setSettings = (value: Record<string, any>) => {
    settings$.next(value);
    settingsState.set(value);
  };
  const setUserPanel = (value: Record<string, boolean>) => {
    panelUi$.next(value);
    panelUiState.set(value);
  };

  beforeEach(() => {
    // Usuario cuyo panel_ui guardado es anterior a las keys nuevas.
    visibleModules$ = new BehaviorSubject<string[]>(['customers', 'customers_all', 'ecommerce']);
    panelUi$ = new BehaviorSubject<Record<string, boolean>>({ customers: true, customers_all: true, ecommerce: true });
    settings$ = new BehaviorSubject<Record<string, any>>({ general: { store_type: 'hybrid' } });
    settingsState = signal<Record<string, any>>({ general: { store_type: 'hybrid' } });
    panelUiState = signal<Record<string, boolean>>({ customers: true, customers_all: true, ecommerce: true });
    permissions = [
      'store:crm_inbox:read', 'store:crm_pipeline:read', 'store:crm_tasks:manage', 'store:customers:read',
    ];
    owner = false;
    const authFacade = {
      getVisibleModules$: () => visibleModules$.asObservable(),
      userStoreType$: of('hybrid'), userIndustries$: of(['retail']), storeSettings$: settings$.asObservable(),
      userOrganization$: of({ operating_scope: 'STORE', fiscal_scope: 'STORE' }), activeFiscalAreas$: of([]),
      currentAppPanelUi$: panelUi$.asObservable(), userPermissions$: of([]),
      fiscalScope: signal('STORE'), operatingScope: signal('STORE'), activeFiscalAreas: signal<string[]>([]),
      storeSettings: settingsState, userIndustries: signal(['retail']), userStoreType: signal<string | null>('hybrid'),
      currentAppPanelUi: panelUiState,
      isModuleVisible: (key: string) => panelUiState()[key] === true,
      hasPermission: (permission: string) => permissions.includes(permission),
      hasAnyRole: () => false, hasAnyPermission: () => false,
      isOwner: () => owner, isAdmin: () => false,
    };
    TestBed.configureTestingModule({ providers: [
      MenuFilterService, { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: accessGateStub() },
      { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
    ] });
    service = TestBed.inject(MenuFilterService);
  });

  it('las cuatro entradas del CRM tienen key registrada en APP_MODULES y MODULE_ROUTES', () => {
    const known = new Set(allStoreAdminKeys());
    for (const key of ['customers_inbox', 'customers_pipeline', 'customers_tasks', 'customers_segments', 'apps']) {
      expect(known.has(key)).withContext(key).toBe(true);
      expect(MODULE_ROUTES[key]).withContext(key).toBeDefined();
      expect(DEFAULT_ON_PANEL_KEYS).toContain(key);
    }
  });

  it('apps-f2 S1: /admin/apps/ecommerce lo gobierna `ecommerce`; el resto de /admin/apps/:kind, `apps`', () => {
    expect(service.resolveKeysForRoute('/admin/apps/ecommerce')).toEqual(['ecommerce']);
    expect(service.resolveKeysForRoute('/admin/apps/booking')).toEqual(['apps']);
    expect(service.resolveKeysForRoute('/admin/apps/landing')).toEqual(['customers_crm']);
    expect(service.resolveKeysForRoute('/admin/apps')).toEqual(['apps']);
    // /admin/ecommerce intacta, y Vexi/el catálogo siguen con la ruta canónica.
    expect(service.resolveKeysForRoute('/admin/ecommerce')).toEqual(['ecommerce']);
    expect(MODULE_ROUTES['ecommerce']).toBe('/admin/ecommerce');
  });

  it('QUI-680: el asistente fiscal y su panel de activación resuelven a `settings`, no a `fiscal_operations`', () => {
    for (const url of ['/admin/fiscal/wizard', '/admin/fiscal/activation']) {
      expect(service.resolveKeysForRoute(url)).withContext(url).toEqual(['settings']);
      expect(service.resolveGateKeysForRoute(url)).withContext(url).toEqual(['settings']);
    }
    // Las pestañas operativas no se vuelven `settings`.
    expect(service.resolveKeysForRoute('/admin/fiscal/dashboard')).toEqual(['fiscal_dashboard']);
    expect(service.resolveGateKeysForRoute('/admin/fiscal/dashboard')).not.toContain('settings');
  });

  it('QUI-993: la ruta de Adiciones resuelve a su key de submódulo, no a la de Productos', () => {
    expect(service.resolveKeysForRoute('/admin/products/option-groups')).toContain(
      'products_option_groups',
    );
  });

  it('T0: un panel_ui guardado sin las keys nuevas sigue viendo Bandeja, Pipeline, Tareas y Segmentos', async () => {
    expect(await routes(clientes())).toEqual([
      '/admin/customers/all', '/admin/customers/inbox', '/admin/customers/pipeline',
      '/admin/customers/tasks', '/admin/customers/segments',
    ]);
    expect(service.diagnose(clientes()[0].children![1]).visible).toBe(true);
  });

  it('T0: la compuerta de permisos sigue mandando', async () => {
    permissions = ['store:customers:read'];
    expect(await routes(clientes())).toEqual(['/admin/customers/all', '/admin/customers/segments']);
    expect(service.diagnose(clientes()[0].children![1]).blockedBy).toBe('permission');
  });

  it('diagnose no culpa a un permiso en módulos fuera del CRM (pedidos programados apagados)', () => {
    setUserPanel({ customers: true, orders_scheduled: true });
    const scheduled: MenuItem = {
      label: 'Pedidos programados', icon: 'calendar', route: '/admin/scheduled-orders', panelUiKey: 'orders_scheduled',
    };
    expect(service.diagnose(scheduled).blockedBy).not.toBe('permission');
  });

  it('T0: ahora se pueden ocultar por usuario y por tienda', async () => {
    setUserPanel({ customers: true, customers_all: true, customers_inbox: false });
    expect(await routes(clientes())).not.toContain('/admin/customers/inbox');
    expect(service.diagnose(clientes()[0].children![1]).blockedBy).toBe('user_panel_ui');

    setUserPanel({ customers: true, customers_all: true });
    setSettings({ general: { store_type: 'hybrid' }, panel_ui: { STORE_ADMIN: { customers_pipeline: false } } });
    expect(await routes(clientes())).not.toContain('/admin/customers/pipeline');
    expect(await routes(clientes())).toContain('/admin/customers/inbox');
  });

  it('T7: sin el flag, «Todas las apps» no aparece ni es destino de redirección', async () => {
    owner = true;
    expect(await routes(appsGroup())).toEqual(['/admin/ecommerce']);
    expect(service.diagnose(appsGroup()[0].children![0]).visible).toBe(false);
  });

  it('T7: con el flag, el owner ve el catálogo; sin store:apps:read, no', async () => {
    setSettings({ general: { store_type: 'hybrid' }, apps: { enabled: true } });
    expect(await routes(appsGroup())).toEqual(['/admin/ecommerce']);

    owner = true;
    expect(await routes(appsGroup())).toEqual(['/admin/apps', '/admin/ecommerce']);

    owner = false;
    permissions = ['store:apps:read'];
    expect(await routes(appsGroup())).toEqual(['/admin/apps', '/admin/ecommerce']);
  });

  it('T7: Tienda en línea dentro de Apps conserva el filtro por tipo de tienda', async () => {
    owner = true;
    setSettings({ general: { store_type: 'physical' }, apps: { enabled: true } });
    expect(await routes(appsGroup())).toEqual(['/admin/apps']);
  });

  it('no cambia ninguna etiqueta existente del mapa por texto', () => {
    expect(service.getModuleKey('Tienda en línea')).toBe('ecommerce');
    expect(service.getModuleKey('Landing de captación')).toBe('customers_crm');
    expect(service.getModuleKey('CRM')).toBe('customers_crm');
  });
});

/**
 * apps-f4 S4: `canSeeKey = user ∧ store ∧ industry` and `applyAccessGate`.
 * Audit mode never changes the pre-F4 verdict; it only reports. The flag
 * (`enforce`) blocks on the industry layer, owner included.
 */
describe('MenuFilterService.canSeeKey / applyAccessGate (apps-f4 S4)', () => {
  let service: MenuFilterService;
  let gate: ReturnType<typeof accessGateStub>;
  let owner: boolean;
  let userKeys: string[];
  let storeSettings: WritableSignal<any>;
  let industries: WritableSignal<string[]>;

  beforeEach(() => {
    owner = false;
    userKeys = ['restaurant_ops_recipes', 'pos', 'inventory'];
    storeSettings = signal<any>(null);
    industries = signal<string[]>(['retail']);
    gate = accessGateStub();
    const authFacade = {
      isOwner: () => owner,
      isModuleVisible: (key: string) => userKeys.includes(key),
      currentAppPanelUi: signal<Record<string, boolean> | null>(null),
      storeSettings,
      userIndustries: industries,
      fiscalScope: signal('STORE'),
      operatingScope: signal('STORE'),
      activeFiscalAreas: signal<string[]>([]),
      userStoreType: signal<string | null>('physical'),
    };
    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: gate },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
      ],
    });
    service = TestBed.inject(MenuFilterService);
  });

  it('capa industria: recetas en una tienda retail queda negada por industria', () => {
    expect(service.canSeeKey('restaurant_ops_recipes')).toEqual(
      jasmine.objectContaining({ allowed: false, layer: 'industry' }),
    );
    industries.set(['retail', 'restaurant']);
    expect(service.canSeeKey('restaurant_ops_recipes').allowed).toBeTrue();
  });

  it('QUI-1001: pedidos programados y adiciones quedan negados por industria en retail y se ven en restaurante', () => {
    userKeys = ['orders_scheduled', 'products_option_groups'];
    for (const key of ['orders_scheduled', 'products_option_groups']) {
      expect(service.canSeeKey(key))
        .withContext(key)
        .toEqual(jasmine.objectContaining({ allowed: false, layer: 'industry' }));
      // "Ocultar siempre": the industry rule ignores the audit mode.
      expect(isIndustryAlwaysEnforced(key)).withContext(key).toBeTrue();
    }
    industries.set(['restaurant']);
    expect(service.canSeeKey('orders_scheduled').allowed).toBeTrue();
    expect(service.canSeeKey('products_option_groups').allowed).toBeTrue();
  });

  it('QUI-1001: industryAllowsModule (selector POS, bloque del checkout, ajustes) sigue la capa industria del menú', () => {
    const keys = [
      'orders_scheduled',
      'products_option_groups',
      'restaurant_ops_production',
      'restaurant_ops_kds',
    ];
    // Ni el panel del usuario ni el de la tienda cuentan: un cajero sin la
    // key en su panel igual ve el selector si la tienda es restaurante.
    userKeys = [];
    storeSettings.set({ panel_ui: { STORE_ADMIN: { orders_scheduled: false } } });
    for (const industry of [['retail'], ['service'], []]) {
      industries.set(industry);
      for (const key of keys) {
        expect(service.industryAllowsModule(key)).withContext(`${industry} ${key}`).toBeFalse();
      }
    }
    // Pedidos programados también para manufactura; adiciones, Producción y KDS no.
    industries.set(['manufacturing']);
    expect(service.industryAllowsModule('orders_scheduled')).toBeTrue();
    for (const key of ['products_option_groups', 'restaurant_ops_production', 'restaurant_ops_kds']) {
      expect(service.industryAllowsModule(key)).withContext(`manufacturing ${key}`).toBeFalse();
    }
    for (const industry of [['restaurant'], ['retail', 'restaurant']]) {
      industries.set(industry);
      for (const key of keys) {
        expect(service.industryAllowsModule(key)).withContext(`${industry} ${key}`).toBeTrue();
      }
    }
    // Same source as canSeeKey: the industries the access gate loaded win.
    gate.industries.set(['retail']);
    expect(service.industryAllowsModule('orders_scheduled')).toBeFalse();
  });

  it('QUI-1001: en modo auditoría el sidebar oculta y la URL bloquea Adiciones y Pedidos programados fuera de restaurante, owner incluido', () => {
    owner = true;
    expect(gate.mode()).toBe('audit');
    for (const key of ['orders_scheduled', 'products_option_groups']) {
      expect(service.applyAccessGate([key], true, 'sidebar')).withContext(key).toBeFalse();
      expect(service.applyAccessGate([key], true, 'url')).withContext(key).toBeFalse();
      expect(service.isIndustryLocked([key])).withContext(key).toBeTrue();
    }
    expect(service.resolveGateKeysForRoute('/admin/products/option-groups')).toContain(
      'products_option_groups',
    );
    expect(service.resolveGateKeysForRoute('/admin/scheduled-orders/production')).toContain(
      'orders_scheduled',
    );

    industries.set(['restaurant']);
    for (const key of ['orders_scheduled', 'products_option_groups']) {
      expect(service.applyAccessGate([key], true, 'sidebar')).withContext(key).toBeTrue();
      expect(service.applyAccessGate([key], true, 'url')).withContext(key).toBeTrue();
    }
  });

  it('capa usuario: un no-owner sin la key en su panel queda negado por usuario', () => {
    userKeys = [];
    expect(service.canSeeKey('pos').layer).toBe('user');
  });

  it('capa tienda: store_panel_ui en false niega aunque el usuario la tenga', () => {
    storeSettings.set({ panel_ui: { STORE_ADMIN: { pos: false } } });
    expect(service.canSeeKey('pos').layer).toBe('store');
  });

  it('owner: pasa usuario y tienda en la URL, pero ya no salta la industria', () => {
    owner = true;
    userKeys = [];
    storeSettings.set({ panel_ui: { STORE_ADMIN: { pos: false } } });
    expect(service.canSeeKey('pos', 'url').allowed).toBeTrue();
    expect(service.canSeeKey('restaurant_ops_recipes', 'url').layer).toBe('industry');
  });

  it('usa las industrias del backend cuando ya cargaron', () => {
    gate.industries.set(['restaurant']);
    expect(service.canSeeKey('restaurant_ops_recipes').allowed).toBeTrue();
  });

  it('auditoría: deja pasar y registra would_block con la key y la capa', () => {
    const allowed = service.applyAccessGate(
      ['restaurant_ops_recipes'], true, 'url', '/admin/restaurant-ops/recipes',
    );
    expect(allowed).toBeTrue();
    expect(gate.report).toHaveBeenCalledOnceWith({
      key: 'restaurant_ops_recipes',
      decision: 'would_block',
      layer: 'industry',
      surface: 'url',
      route: '/admin/restaurant-ops/recipes',
    });
  });

  it('auditoría en sidebar registra would_hide; una capa no-industria nunca bloquea', () => {
    gate.mode.set('enforce');
    userKeys = [];
    expect(service.applyAccessGate(['pos'], true, 'sidebar')).toBeTrue();
    expect(gate.report).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ key: 'pos', decision: 'would_hide', layer: 'user' }),
    );
  });

  it('flag encendido: bloquea por industria (owner incluido) y registra blocked', () => {
    gate.mode.set('enforce');
    owner = true;
    expect(service.applyAccessGate(['restaurant_ops_recipes'], true, 'url')).toBeFalse();
    expect(gate.report).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ decision: 'blocked', layer: 'industry' }),
    );
  });

  it('nunca amplía: un veredicto pre-F4 negado sigue negado y no registra', () => {
    expect(service.applyAccessGate(['pos'], false, 'url')).toBeFalse();
    expect(gate.report).not.toHaveBeenCalled();
  });

  it('aviso de industria nombra la industria real', () => {
    expect(service.industryBlockMessage(['restaurant_ops_recipes'])).toBe(
      'No disponible en tu industria. Este módulo aplica solo a tiendas de restaurante.',
    );
    expect(service.industryBlockMessage(['orders_service_stations'])).toBe(
      'No disponible en tu industria. Este módulo aplica solo a tiendas de servicios u hotelería.',
    );
  });

  it('B1: un ítem panelUiOptOut sigue resolviéndose por su label en los caminos pre-F4', () => {
    // Pre-F4 «Contabilidad» de Reportes (sin key) mapeaba a `accounting` y,
    // por ir antes que Fiscal, era el ítem que el guard diagnosticaba.
    const tree: MenuItem[] = [
      {
        label: 'Reportes', icon: '',
        children: [{
          label: 'Contabilidad', icon: '', route: '/admin/reports/accounting',
          panelUiKey: 'reports_accounting', panelUiOptOut: true,
        }],
      },
      {
        label: 'Fiscal', icon: '',
        children: [{
          label: 'Contabilidad', icon: '', route: '/admin/accounting',
          panelUiKey: 'accounting', requiredFiscalScope: 'STORE',
        }],
      },
    ];
    const found = service.findItemByModuleKey(tree, 'accounting');
    expect(found?.route).toBe('/admin/reports/accounting');
    userKeys = [];
    expect(service.diagnose(found!).blockedBy).toBe('user_panel_ui');
  });

  it('applyRouteGate resuelve la key de una ruta nueva solo-auditoría', () => {
    expect(service.resolveGateKeysForRoute('/admin/restaurant-ops/recipes')).toContain(
      'restaurant_ops_recipes',
    );
    expect(service.applyRouteGate('/admin/restaurant-ops/recipes', true, 'vexi')).toBeTrue();
    expect(gate.report).toHaveBeenCalledWith(
      jasmine.objectContaining({ decision: 'would_block', surface: 'vexi' }),
    );
  });
});

/**
 * flujos-documental S6: `flows` and `documents` enforce their industry rule
 * whatever the gate mode. The sidebar keeps them visible with a lock; the URL
 * is blocked. Every other key keeps following the audit/enforce mode.
 */
describe('MenuFilterService — industria siempre aplicada (flujos-documental S6)', () => {
  let service: MenuFilterService;
  let gate: ReturnType<typeof accessGateStub>;
  let industries: WritableSignal<string[]>;

  beforeEach(() => {
    industries = signal<string[]>(['retail']);
    gate = accessGateStub();
    const authFacade = {
      isOwner: () => true,
      isModuleVisible: () => true,
      currentAppPanelUi: signal<Record<string, boolean> | null>(null),
      storeSettings: signal<any>(null),
      userIndustries: industries,
      fiscalScope: signal('STORE'),
      operatingScope: signal('STORE'),
      activeFiscalAreas: signal<string[]>([]),
      userStoreType: signal<string | null>('physical'),
    };
    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: gate },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
      ],
    });
    service = TestBed.inject(MenuFilterService);
  });

  it('sin la industria administration, la URL se bloquea aunque el gate esté en auditoría', () => {
    expect(gate.mode()).toBe('audit');
    for (const key of ['flows', 'documents']) {
      gate.report.calls.reset();
      expect(service.applyAccessGate([key], true, 'url', `/admin/${key}`)).toBeFalse();
      expect(gate.report).toHaveBeenCalledOnceWith(
        jasmine.objectContaining({ key, decision: 'blocked', layer: 'industry', surface: 'url' }),
      );
    }
  });

  it('sin la industria administration, sidebar y Apps ocultan el módulo (sin candado)', () => {
    gate.report.calls.reset();
    expect(service.applyAccessGate(['flows'], true, 'sidebar')).toBeFalse();
    expect(gate.report).toHaveBeenCalledOnceWith(
      jasmine.objectContaining({ key: 'flows', decision: 'hidden', surface: 'sidebar' }),
    );
    expect(service.applyAccessGate(['documents'], true, 'apps_card')).toBeFalse();
    // The URL guard still knows the industry closes it (paywall on direct URL).
    expect(service.isIndustryLocked(['flows'])).toBeTrue();
    expect(service.isIndustryLocked(['documents'])).toBeTrue();
  });

  it('con la industria administration (sola o combinada) no hay bloqueo ni candado', () => {
    for (const set of [['administration'], ['retail', 'administration']]) {
      industries.set(set);
      expect(service.applyAccessGate(['flows'], true, 'url')).toBeTrue();
      expect(service.isIndustryLocked(['flows', 'documents'])).toBeFalse();
    }
  });

  it('usa las industrias del backend cuando ya cargaron', () => {
    gate.industries.set(['administration']);
    expect(service.isIndustryLocked(['flows'])).toBeFalse();
    gate.industries.set(['restaurant']);
    expect(service.isIndustryLocked(['flows'])).toBeTrue();
  });

  it('las demás keys conservan su comportamiento: auditoría deja pasar y no hay candado', () => {
    expect(service.applyAccessGate(['restaurant_ops_recipes'], true, 'url')).toBeTrue();
    expect(service.isIndustryLocked(['restaurant_ops_recipes'])).toBeFalse();
    expect(service.isIndustryLocked([])).toBeFalse();
  });

  it('las demás keys con el flag encendido siguen ocultándose en el sidebar', () => {
    gate.mode.set('enforce');
    expect(service.applyAccessGate(['restaurant_ops_recipes'], true, 'sidebar')).toBeFalse();
  });

  it('las rutas de Flujos y Documentos resuelven su key', () => {
    expect(service.resolveGateKeysForRoute('/admin/workflows')).toContain('flows');
    expect(service.resolveGateKeysForRoute('/admin/workflows/instances/12')).toContain('flows');
    expect(service.resolveGateKeysForRoute('/admin/documents')).toContain('documents');
  });
});

/**
 * planes-matriz-accesos: 4th layer `plan` in `canSeeKey` and its effect on the
 * four surfaces (sidebar, url, apps_card, vexi). The plan never hides: sidebar
 * and Apps keep the module with a lock; URL and Vexi refuse only with the plan
 * flag on. Audit (default) lets everything through and records would_block.
 */
describe('MenuFilterService — QUI-1092: ningún plan esconde ni bloquea módulos', () => {
  let service: MenuFilterService;
  let gate: ReturnType<typeof accessGateStub>;

  beforeEach(() => {
    gate = accessGateStub();
    gate.currentPlan.set({ code: 'vendix-impulsa', name: 'Vendix Impulsa', cycle: 'monthly' });
    const authFacade = {
      isOwner: () => true,
      isModuleVisible: () => true,
      currentAppPanelUi: signal<Record<string, boolean> | null>(null),
      storeSettings: signal<any>(null),
      userIndustries: signal<string[]>(['retail']),
      fiscalScope: signal('STORE'),
      operatingScope: signal('STORE'),
      activeFiscalAreas: signal<string[]>([]),
      userStoreType: signal<string | null>('physical'),
    };
    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: gate },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
      ],
    });
    service = TestBed.inject(MenuFilterService);
  });

  it('con un plan básico los módulos que antes vendía Empresarial Pro pasan en las 4 superficies, sin capa plan', () => {
    const formerlyGated = [
      'invoicing',
      'accounting',
      'accounting_journal_entries',
      'taxes_ica',
      'cartera_receivables',
      'payroll',
      'payroll_runs',
      'fiscal_operations',
    ];
    for (const key of formerlyGated) {
      const verdict = service.canSeeKey(key);
      expect(verdict.layer).withContext(key).not.toBe('plan');
      expect(verdict.allowed).withContext(key).toBeTrue();
      for (const surface of ['sidebar', 'url', 'apps_card', 'vexi'] as const) {
        expect(service.applyAccessGate([key], true, surface)).withContext(`${key} ${surface}`).toBeTrue();
      }
    }
    expect(gate.report.calls.allArgs().some(([event]) => event.layer === 'plan')).toBeFalse();
  });

  it('ya no expone la capa plan (candados ni paywall de módulo)', () => {
    const api = service as unknown as Record<string, unknown>;
    for (const retired of ['planDeniesKey', 'planLockForKeys', 'planLockForRoute', 'isPlanLocked']) {
      expect(api[retired]).withContext(retired).toBeUndefined();
    }
  });
});

describe('MenuFilterService — hijos de Flujos y Documentos (P5.7)', () => {
  let service: MenuFilterService;
  let panelUiState: WritableSignal<Record<string, boolean>>;
  let panelUi$: BehaviorSubject<Record<string, boolean>>;
  let settingsState: WritableSignal<Record<string, any>>;
  let settings$: BehaviorSubject<Record<string, any>>;
  let industries: WritableSignal<string[]>;
  let permissions: string[];
  let owner: boolean;

  const EXPECTED: Record<string, { label: string; route: string; key: string }[]> = {
    Flujos: [
      { label: 'Todos los flujos', route: '/admin/workflows', key: 'flows_list' },
      { label: 'Mis tareas', route: '/admin/workflows/inbox', key: 'flows_inbox' },
      { label: 'Tablero general', route: '/admin/workflows/board', key: 'flows_board' },
      { label: 'Analítica IA', route: '/admin/workflows/insights', key: 'flows_insights' },
      { label: 'Galería de plantillas', route: '/admin/workflows/templates', key: 'flows_templates' },
      { label: 'Registros', route: '/admin/workflows/records', key: 'flows_records' },
      { label: 'Conectores', route: '/admin/workflows/connectors', key: 'flows_connectors' },
      { label: 'Integraciones', route: '/admin/workflows/integrations', key: 'flows_integrations' },
      { label: 'Uso del plan', route: '/admin/workflows/usage', key: 'flows_usage' },
      { label: 'Auditoría', route: '/admin/workflows/audit', key: 'flows_audit' },
      { label: 'Exportación', route: '/admin/workflows/exports', key: 'flows_exports' },
      { label: 'Ayuda', route: '/admin/workflows/help', key: 'flows_help' },
    ],
    Documentos: [
      { label: 'Expedientes', route: '/admin/documents', key: 'documents_dossiers' },
      { label: 'Búsqueda', route: '/admin/documents/search', key: 'documents_search' },
      { label: 'Carpetas', route: '/admin/documents/folders', key: 'documents_folders' },
      { label: 'Por vencer', route: '/admin/documents/expiring', key: 'documents_expiring' },
      { label: 'Retención', route: '/admin/documents/retention', key: 'documents_retention' },
      { label: 'Plantillas de documentos', route: '/admin/documents/templates', key: 'documents_templates' },
    ],
  };
  const ALL_CHILDREN = [...EXPECTED['Flujos'], ...EXPECTED['Documentos']];

  /** The two real groups of the STORE_ADMIN sidebar. */
  const adminTree = (): MenuItem[] =>
    STORE_ADMIN_MENU_ITEMS.filter((item) => item.label === 'Flujos' || item.label === 'Documentos').map(
      (item) => ({ ...item, children: item.children?.map((child) => ({ ...child })) }),
    );
  const childItem = (route: string): MenuItem =>
    adminTree().flatMap((group) => group.children ?? []).find((child) => child.route === route)!;
  const filtered = async () => firstValueFrom(service.filterMenuItems(adminTree()).pipe(take(1)));
  const childRoutes = async () => (await filtered()).flatMap((group) => (group.children ?? []).map((c) => c.route));
  const setUserPanel = (value: Record<string, boolean>) => {
    panelUi$.next(value);
    panelUiState.set(value);
  };
  const setSettings = (value: Record<string, any>) => {
    settings$.next(value);
    settingsState.set(value);
  };

  beforeEach(() => {
    // A user whose stored panel_ui predates the child keys.
    panelUiState = signal<Record<string, boolean>>({ flows: true, documents: true });
    panelUi$ = new BehaviorSubject<Record<string, boolean>>({ flows: true, documents: true });
    settingsState = signal<Record<string, any>>({ general: { store_type: 'hybrid' } });
    settings$ = new BehaviorSubject<Record<string, any>>({ general: { store_type: 'hybrid' } });
    industries = signal<string[]>(['administration']);
    permissions = [];
    owner = true;
    const visibleModules$ = new BehaviorSubject<string[]>(['flows', 'documents', 'settings']);
    const authFacade = {
      getVisibleModules$: () => visibleModules$.asObservable(),
      userStoreType$: of('hybrid'), userIndustries$: of(['administration']), storeSettings$: settings$.asObservable(),
      userOrganization$: of({ operating_scope: 'STORE', fiscal_scope: 'STORE' }), activeFiscalAreas$: of([]),
      currentAppPanelUi$: panelUi$.asObservable(), userPermissions$: of([]),
      fiscalScope: signal('STORE'), operatingScope: signal('STORE'), activeFiscalAreas: signal<string[]>([]),
      storeSettings: settingsState, userIndustries: industries, userStoreType: signal<string | null>('hybrid'),
      currentAppPanelUi: panelUiState,
      isModuleVisible: (key: string) => panelUiState()[key] === true,
      hasPermission: (permission: string) => permissions.includes(permission),
      hasAnyRole: () => false, hasAnyPermission: () => false,
      isOwner: () => owner, isAdmin: () => false,
    };
    TestBed.configureTestingModule({ providers: [
      MenuFilterService,
      { provide: AuthFacade, useValue: authFacade },
      { provide: AccessGateService, useValue: accessGateStub() },
      { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
    ] });
    service = TestBed.inject(MenuFilterService);
  });

  it('el Sidebar real tiene Flujos y Documentos como padres con todos sus hijos, en orden', () => {
    for (const [label, children] of Object.entries(EXPECTED)) {
      const group = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === label)!;
      expect(group.route).withContext(label).toBeUndefined();
      expect(group.children?.map((c) => ({ label: c.label, route: c.route, key: c.panelUiKey })))
        .withContext(label)
        .toEqual(children);
    }
  });

  it('cada hijo tiene key en APP_MODULES, ruta, industria siempre aplicada, default opt-out y permiso', () => {
    const known = new Set(allStoreAdminKeys());
    for (const child of ALL_CHILDREN) {
      expect(known.has(child.key)).withContext(child.key).toBe(true);
      expect(MODULE_ROUTES[child.key]).withContext(child.key).toBe(child.route);
      expect(MODULE_INDUSTRIES[child.key]).withContext(child.key).toEqual(['administration']);
      expect(isIndustryAlwaysEnforced(child.key)).withContext(child.key).toBe(true);
      expect(DEFAULT_ON_PANEL_KEYS).withContext(child.key).toContain(child.key);
      expect(ADMINISTRATION_PERMISSION_ROUTES[child.route]?.length).withContext(child.route).toBeGreaterThan(0);
    }
  });

  it('el owner de una tienda Administración ve todos los hijos, sin candado, con un panel_ui previo a las keys', async () => {
    const groups = await filtered();
    expect(groups.map((g) => g.label)).toEqual(['Documentos', 'Flujos']);
    expect(await childRoutes()).toEqual(
      [...EXPECTED['Documentos'], ...EXPECTED['Flujos']].map((c) => c.route),
    );
    expect(groups.flatMap((g) => [g, ...(g.children ?? [])]).some((i) => i._planLocked)).toBe(false);
  });

  for (const child of ALL_CHILDREN) {
    it(`${child.label} (${child.route}): un rol sin su permiso no lo ve; con el permiso, sí`, async () => {
      owner = false;
      permissions = [];
      expect(await childRoutes()).not.toContain(child.route);
      expect(service.diagnose(childItem(child.route)).blockedBy).toBe('permission');
      expect(service.administrationPermissionBlockForUrl(child.route)?.blockedBy).toBe('permission');

      permissions = [ADMINISTRATION_PERMISSION_ROUTES[child.route][0]];
      expect(await childRoutes()).toContain(child.route);
      expect(service.diagnose(childItem(child.route)).visible).toBe(true);
      expect(service.administrationPermissionBlockForUrl(`${child.route}?tab=1`)).toBeNull();
    });
  }

  it('T37.6 · Métodos de pago: solo con su permiso, también por URL; el dueño siempre', async () => {
    const route = '/admin/settings/payments';
    const sees = async () => {
      const group = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Configuración')!;
      const only = { ...group, children: group.children!.filter((child) => child.route === route) };
      const menu = await firstValueFrom(service.filterMenuItems([only]).pipe(take(1)));
      return menu.flatMap((item) => item.children ?? []).some((child) => child.route === route);
    };
    setUserPanel({ settings: true });
    expect(await sees()).withContext('dueño').toBeTrue();
    expect(service.administrationPermissionBlockForUrl(route)).toBeNull();

    owner = false;
    permissions = ['store:settings:read', 'store:settings:write', 'store:users:update'];
    expect(await sees()).withContext('sin permiso').toBeFalse();
    expect(service.administrationPermissionBlockForUrl(route)?.blockedBy).toBe('permission');

    permissions = ['store:payment_methods:manage'];
    expect(await sees()).withContext('con permiso').toBeTrue();
    expect(service.administrationPermissionBlockForUrl(route)).toBeNull();
  });

  it('un rol con solo tareas ve «Mis tareas» y «Ayuda» (P7.7) y abre por URL la solicitud de una tarea', async () => {
    owner = false;
    permissions = ['store:workflows:task'];
    expect(await childRoutes()).toEqual(['/admin/workflows/inbox', '/admin/workflows/help']);
    expect(service.administrationPermissionBlockForUrl('/admin/workflows/instances/12')).toBeNull();
    expect(service.administrationPermissionBlockForUrl('/admin/workflows/connectors')).not.toBeNull();
  });

  it('P7: lectura ve «Uso del plan» y «Ayuda»; «Auditoría» y «Exportación» exigen administrar', async () => {
    owner = false;
    permissions = ['store:workflows:read'];
    let routes = await childRoutes();
    expect(routes).toContain('/admin/workflows/usage');
    expect(routes).toContain('/admin/workflows/help');
    expect(routes).not.toContain('/admin/workflows/audit');
    expect(routes).not.toContain('/admin/workflows/exports');
    expect(service.administrationPermissionBlockForUrl('/admin/workflows/audit')).not.toBeNull();

    permissions = ['store:workflows:read', 'store:workflows:manage'];
    routes = await childRoutes();
    expect(routes).toContain('/admin/workflows/audit');
    expect(routes).toContain('/admin/workflows/exports');
    expect(service.administrationPermissionBlockForUrl('/admin/workflows/exports')).toBeNull();
  });

  it('una tienda sin la industria no ve los grupos Flujos ni Documentos (se ocultan, sin candado)', async () => {
    industries.set(['retail']);
    const groups = await filtered();
    expect(groups.map((g) => g.label)).toEqual([]);
    expect(service.isIndustryLocked(service.resolveGateKeysForRoute('/admin/workflows/board'))).toBe(true);
  });

  it('apagar un hijo en el panel del usuario oculta solo ese hijo', async () => {
    owner = false;
    permissions = ['store:workflows:read', 'store:workflows:task', 'store:documents:read'];
    setUserPanel({ flows: true, documents: true, flows_board: false });
    const routes = await childRoutes();
    expect(routes).not.toContain('/admin/workflows/board');
    expect(routes).toContain('/admin/workflows/inbox');
    expect(service.diagnose(childItem('/admin/workflows/board')).blockedBy).toBe('user_panel_ui');
  });

  it('apagar el padre en la tienda cierra el grupo entero, también por URL', async () => {
    setSettings({ general: { store_type: 'hybrid' }, panel_ui: { STORE_ADMIN: { documents: false } } });
    expect((await filtered()).map((g) => g.label)).toEqual(['Flujos']);
    expect(service.resolveKeysForRoute('/admin/documents/search')).toContain('documents');
  });
});

describe('MenuFilterService — Órdenes: Agenda (agenda-unificada F1)', () => {
  let service: MenuFilterService;
  let panelUiState: WritableSignal<Record<string, boolean>>;
  let panelUi$: BehaviorSubject<Record<string, boolean>>;
  let settingsState: WritableSignal<Record<string, any>>;
  let settings$: BehaviorSubject<Record<string, any>>;
  let industries: WritableSignal<string[]>;
  let visibleModules$: BehaviorSubject<string[]>;
  let owner: boolean;

  const NEW_ROUTES = ['/admin/orders/agenda'];
  const ordersTree = (): MenuItem[] =>
    STORE_ADMIN_MENU_ITEMS.filter((item) => item.label === 'Órdenes').map((item) => ({
      ...item,
      children: item.children?.map((child) => ({ ...child })),
    }));
  const childRoutes = async () =>
    (await firstValueFrom(service.filterMenuItems(ordersTree()).pipe(take(1)))).flatMap((g) =>
      (g.children ?? []).map((c) => c.route),
    );
  const setStore = (storeIndustries: string[], extra: Record<string, any> = {}) => {
    const value = { general: { store_type: 'hybrid', industries: storeIndustries }, ...extra };
    industries.set(storeIndustries);
    settings$.next(value);
    settingsState.set(value);
  };
  const setUserPanel = (value: Record<string, boolean>) => {
    panelUi$.next(value);
    panelUiState.set(value);
    visibleModules$.next(Object.keys(value).filter((key) => value[key]));
  };

  beforeEach(() => {
    const panel = { orders: true, orders_sales: true, orders_reservations: true, orders_scheduled: true };
    panelUiState = signal<Record<string, boolean>>(panel);
    panelUi$ = new BehaviorSubject<Record<string, boolean>>(panel);
    settingsState = signal<Record<string, any>>({});
    settings$ = new BehaviorSubject<Record<string, any>>({});
    industries = signal<string[]>(['retail']);
    owner = false;
    visibleModules$ = new BehaviorSubject<string[]>(Object.keys(panel));
    const authFacade = {
      getVisibleModules$: () => visibleModules$.asObservable(),
      userStoreType$: of('hybrid'), userIndustries$: of(['retail']), storeSettings$: settings$.asObservable(),
      userOrganization$: of({ operating_scope: 'STORE', fiscal_scope: 'STORE' }), activeFiscalAreas$: of([]),
      currentAppPanelUi$: panelUi$.asObservable(), userPermissions$: of([]),
      fiscalScope: signal('STORE'), operatingScope: signal('STORE'), activeFiscalAreas: signal<string[]>([]),
      storeSettings: settingsState, userIndustries: industries, userStoreType: signal<string | null>('hybrid'),
      currentAppPanelUi: panelUiState,
      isModuleVisible: (key: string) => panelUiState()[key] === true,
      hasPermission: () => false,
      hasAnyRole: () => false, hasAnyPermission: () => false,
      isOwner: () => owner, isAdmin: () => false,
      isRestaurant: () => industries().includes('restaurant'),
    };
    TestBed.configureTestingModule({ providers: [
      MenuFilterService,
      { provide: AuthFacade, useValue: authFacade },
      { provide: AccessGateService, useValue: accessGateStub() },
      { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
    ] });
    service = TestBed.inject(MenuFilterService);
  });

  it('el Sidebar real tiene una sola entrada «Agenda» en lugar de Reservas, Pedidos programados, Programación y Equipo de Servicio', () => {
    const orders = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Órdenes')!;
    const labels = orders.children!.map((c) => c.label);
    for (const gone of ['Reservas', 'Pedidos programados', 'Programación', 'Equipo de Servicio']) {
      expect(labels).withContext(gone).not.toContain(gone);
    }
    const entry = orders.children!.find((c) => c.route === '/admin/orders/agenda')!;
    expect(entry.label).toBe('Agenda');
    expect(entry.panelUiAnyOf).toEqual(['orders_reservations', 'orders_scheduled']);
    expect(orders.children!.map((c) => c.route)).not.toContain('/admin/reservations/schedules');
  });

  it('una tienda de servicios ve Agenda por las reservas', async () => {
    setStore(['service']);
    const routes = await childRoutes();
    for (const route of NEW_ROUTES) expect(routes).withContext(route).toContain(route);
  });

  it('un restaurante los ve solo con los pedidos programados activos en la tienda', async () => {
    setStore(['restaurant']);
    service.scheduledOrdersEnabled.set(false);
    let routes = await childRoutes();
    for (const route of NEW_ROUTES) expect(routes).withContext(route).not.toContain(route);

    service.scheduledOrdersEnabled.set(true);
    routes = await childRoutes();
    for (const route of NEW_ROUTES) expect(routes).withContext(route).toContain(route);
  });

  it('una tienda retail no los ve aunque el panel y el ajuste los tengan, owner incluido', async () => {
    owner = true;
    setStore(['retail']);
    service.scheduledOrdersEnabled.set(true);
    const routes = await childRoutes();
    for (const route of NEW_ROUTES) expect(routes).withContext(route).not.toContain(route);
    expect(routes).toContain('/admin/orders/sales');
  });

  it('apagar las reservas en el panel del usuario no abre la entrada por la otra key cerrada', async () => {
    setStore(['service']);
    setUserPanel({ orders: true, orders_sales: true, orders_reservations: false, orders_scheduled: true });
    const routes = await childRoutes();
    for (const route of NEW_ROUTES) expect(routes).withContext(route).not.toContain(route);
  });

  it('la URL de Agenda la gobiernan las dos keys (OR), no solo «orders»', () => {
    for (const route of NEW_ROUTES) {
      // El índice pre-F4 no la cierra por una sola key (la cierra agendaAccessGuard).
      expect(service.resolveKeysForRoute(route)).withContext(route).toEqual([]);
      expect(service.resolveGateKeysForRoute(route).sort()).withContext(route).toEqual(
        ['orders_reservations', 'orders_scheduled'],
      );
    }
  });

  it('openAnyOfKeys: reservas apagadas en el panel del usuario → la Agenda no abre por URL', () => {
    setStore(['service']);
    setUserPanel({ orders: true, orders_sales: true, orders_reservations: false, orders_scheduled: true });
    expect(service.openAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual([]);
  });

  it('openAnyOfKeys: reservas apagadas para toda la tienda → cerrada también', () => {
    setStore(['service'], { panel_ui: { STORE_ADMIN: { orders_reservations: false } } });
    expect(service.openAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual([]);
  });

  it('openAnyOfKeys: industria mixta con reservas apagadas → entra solo con pedidos', () => {
    setStore(['service', 'restaurant'], { scheduled_orders: { enabled: true } });
    setUserPanel({ orders: true, orders_sales: true, orders_reservations: false, orders_scheduled: true });
    expect(service.openAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual(['orders_scheduled']);
    // Sin el ajuste de pedidos (ni hidratado ni en la sesión): nada.
    setStore(['service', 'restaurant']);
    expect(service.openAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual([]);
  });

  it('openAnyOfKeys: con las dos abiertas entran ambas; el owner salta el panel pero no la industria de pedidos', () => {
    setStore(['service', 'restaurant'], { scheduled_orders: { enabled: true } });
    expect(service.openAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual([
      'orders_reservations',
      'orders_scheduled',
    ]);
    owner = true;
    setUserPanel({ orders: true });
    setStore(['service'], { scheduled_orders: { enabled: true } });
    // Pedidos programados aplica su industria siempre (ENFORCED_INDUSTRY_KEYS).
    expect(service.openAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual(['orders_reservations']);
  });

  it('N1: manufactura con el ajuste encendido ve pedidos en Agenda (misma industria que orders_scheduled, #1274)', async () => {
    setStore(['manufacturing'], { scheduled_orders: { enabled: true } });
    expect(service.candidateAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual([
      'orders_reservations',
      'orders_scheduled',
    ]);
    expect(service.openAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual(['orders_scheduled']);
    const routes = await childRoutes();
    expect(routes).toContain('/admin/orders/agenda');
    // Restaurante con el mismo ajuste también.
    setStore(['restaurant'], { scheduled_orders: { enabled: true } });
    expect(service.openAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual(['orders_scheduled']);
  });

  it('N1b: fuera de restaurante y manufactura el ajuste encendido no abre pedidos (QUI-1001)', async () => {
    setStore(['retail'], { scheduled_orders: { enabled: true } });
    expect(service.candidateAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual(['orders_reservations']);
    expect(service.openAnyOfKeys(['orders_reservations', 'orders_scheduled'])).toEqual([]);
    const routes = await childRoutes();
    expect(routes).not.toContain('/admin/orders/agenda');
  });
});


describe('MenuFilterService — Configuración → Plantillas (QUI-1199)', () => {
  let service: MenuFilterService;
  let userPanel: WritableSignal<Record<string, boolean>>;
  let userPanel$: BehaviorSubject<Record<string, boolean>>;
  let settingsState: WritableSignal<Record<string, any>>;
  let settings$: BehaviorSubject<Record<string, any>>;
  let permissions: string[];
  let owner: boolean;

  const PRIVILEGED: Record<string, boolean> = {
    settings: true,
    settings_print_formats: true,
    marketing: true,
    customers: true,
  };
  const OLD_ROUTES = [
    '/admin/settings/print-formats',
    '/admin/marketing/email-templates',
    '/admin/customers/whatsapp-templates',
  ];
  const settingsGroup = (): MenuItem => {
    const group = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Configuración')!;
    return { ...group, children: group.children?.map((child) => ({ ...child })) };
  };
  const templatesItem = (): MenuItem =>
    settingsGroup().children!.find((child) => child.route === '/admin/settings/templates')!;
  const entryVisible = async (): Promise<boolean> => {
    const tree = await firstValueFrom(
      service.filterMenuItems([{ ...settingsGroup(), children: [templatesItem()] }]).pipe(take(1)),
    );
    return (tree[0]?.children ?? []).some((child) => child.route === '/admin/settings/templates');
  };
  const setUserPanel = (value: Record<string, boolean>) => {
    userPanel$.next(value);
    userPanel.set(value);
  };
  const setStorePanel = (value: Record<string, boolean>) => {
    const next = { general: { store_type: 'hybrid' }, panel_ui: { STORE_ADMIN: value } };
    settings$.next(next);
    settingsState.set(next);
  };

  beforeEach(() => {
    // A privileged user: the backend fills the defaults (groups and the old
    // entries) in their map.
    userPanel = signal<Record<string, boolean>>(PRIVILEGED);
    userPanel$ = new BehaviorSubject<Record<string, boolean>>(userPanel());
    settingsState = signal<Record<string, any>>({ general: { store_type: 'hybrid' } });
    settings$ = new BehaviorSubject<Record<string, any>>(settingsState());
    permissions = [];
    owner = false;
    const authFacade = {
      getVisibleModules$: () =>
        userPanel$.pipe(map((panel) => Object.keys(panel).filter((key) => panel[key] === true))),
      userStoreType$: of('hybrid'), userIndustries$: of(['retail']), storeSettings$: settings$.asObservable(),
      userOrganization$: of({ operating_scope: 'STORE', fiscal_scope: 'STORE' }), activeFiscalAreas$: of([]),
      currentAppPanelUi$: userPanel$.asObservable(),
      userPermissions$: of([]).pipe(map(() => permissions)),
      fiscalScope: signal('STORE'), operatingScope: signal('STORE'), activeFiscalAreas: signal<string[]>([]),
      storeSettings: settingsState, userIndustries: signal(['retail']), userStoreType: signal<string | null>('hybrid'),
      currentAppPanelUi: userPanel,
      isModuleVisible: (key: string) => userPanel()[key] === true,
      hasPermission: (permission: string) => permissions.includes(permission),
      hasAnyRole: () => false, hasAnyPermission: () => false,
      isOwner: () => owner, isAdmin: () => false,
    };
    TestBed.configureTestingModule({ providers: [
      MenuFilterService,
      { provide: AuthFacade, useValue: authFacade },
      { provide: AccessGateService, useValue: accessGateStub() },
      { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
    ] });
    service = TestBed.inject(MenuFilterService);
  });

  it('el Sidebar real tiene una sola entrada «Plantillas» en Configuración y ya no las tres viejas', () => {
    const item = templatesItem();
    expect(item.label).toBe('Plantillas');
    expect(item.icon).toBe('layout-template');
    expect(item.panelUiKey).toBe('settings_templates');
    // Read of any tab opens the entry: module or channel read, the extra reads
    // the old APIs accepted (r1 H7) and managing, which also reads (r6 H10).
    expect([...(item.permissionAnyOf ?? [])].sort()).toEqual([
      'invoicing:read',
      'store:crm_campaigns:send',
      'store:email_templates:read',
      'store:email_templates:write',
      'store:settings:read',
      'store:settings:update',
      'store:social_sales:manage',
      'store:social_sales:read',
      'store:templates:manage',
      'store:templates:read',
    ]);
    const routes: string[] = [];
    const walk = (items: readonly MenuItem[]) =>
      items.forEach((entry) => {
        if (entry.route) routes.push(entry.route);
        walk(entry.children ?? []);
      });
    walk(STORE_ADMIN_MENU_ITEMS);
    for (const route of OLD_ROUTES) expect(routes).withContext(route).not.toContain(route);
    const documents = STORE_ADMIN_MENU_ITEMS.find((entry) => entry.label === 'Documentos')!;
    expect(documents.children?.find((c) => c.route === '/admin/documents/templates')?.label).toBe(
      'Plantillas de documentos',
    );
  });

  it('la key es opt-out, está en APP_MODULES, tiene ruta e industria «all»', () => {
    expect(DEFAULT_ON_PANEL_KEYS).toContain('settings_templates');
    expect(allStoreAdminKeys()).toContain('settings_templates');
    expect(MODULE_ROUTES['settings_templates']).toBe('/admin/settings/templates');
    expect(MODULE_INDUSTRIES['settings_templates']).toBe('all');
    expect(service.resolveKeysForRoute('/admin/settings/templates/email/4')).toEqual(['settings_templates']);
  });

  it('el owner ve la entrada y las tres pestañas', async () => {
    owner = true;
    setUserPanel({});
    expect(service.openTemplatesChannels()).toEqual(['print', 'email', 'whatsapp']);
    expect(await entryVisible()).toBe(true);
  });

  it('cada pestaña exige el permiso del módulo o el viejo de su canal', async () => {
    permissions = ['store:email_templates:read'];
    expect(service.openTemplatesChannels()).toEqual(['email']);
    expect(await entryVisible()).toBe(true);

    permissions = ['store:social_sales:read'];
    expect(service.openTemplatesChannels()).toEqual(['whatsapp']);

    permissions = ['store:settings:read'];
    expect(service.openTemplatesChannels()).toEqual(['print']);

    permissions = ['store:templates:read'];
    expect(service.openTemplatesChannels()).toEqual(['print', 'email', 'whatsapp']);
  });

  it('sin ningún permiso de plantillas la entrada no aparece y diagnose lo explica', async () => {
    permissions = ['store:orders:read'];
    expect(service.openTemplatesChannels()).toEqual([]);
    expect(await entryVisible()).toBe(false);
    const verdict = service.diagnose(templatesItem());
    expect(verdict.visible).toBe(false);
    expect(verdict.blockedBy).toBe('permission');
  });

  it('D4: la pestaña de impresión conserva la regla vieja (opt-in por cualquiera de sus tres keys)', () => {
    permissions = ['store:templates:read'];
    setUserPanel({ marketing: true, customers: true });
    expect(service.openTemplatesChannels()).toEqual(['email', 'whatsapp']);
    setUserPanel({ marketing: true, customers: true, settings_general: true });
    expect(service.openTemplatesChannels()).toEqual(['print', 'email', 'whatsapp']);
  });

  it('D4: correo y WhatsApp exigen además su grupo viejo (Marketing, Clientes), como en el sidebar', () => {
    permissions = ['store:templates:read'];
    setUserPanel({ settings_print_formats: true, customers: true });
    expect(service.openTemplatesChannels()).toEqual(['print', 'whatsapp']);
    setUserPanel({ settings_print_formats: true, marketing: true });
    expect(service.openTemplatesChannels()).toEqual(['print', 'email']);
  });

  it('D4: una entrada vieja oculta en la tienda o en el usuario oculta su pestaña', () => {
    permissions = ['store:templates:read'];
    setStorePanel({ marketing_email_templates: false });
    expect(service.openTemplatesChannels()).toEqual(['print', 'whatsapp']);
    setStorePanel({});
    setUserPanel({ ...PRIVILEGED, customers_segments: false });
    expect(service.openTemplatesChannels()).toEqual(['print', 'email']);
  });

  it('un usuario sin módulos visibles no recibe la entrada aunque tenga los permisos', async () => {
    permissions = ['store:templates:read'];
    setUserPanel({});
    expect(service.openTemplatesChannels()).toEqual([]);
    expect(await entryVisible()).toBe(false);
  });

  it('D4: si la tienda ocultó las tres entradas viejas, el módulo tampoco aparece', async () => {
    permissions = ['store:templates:read'];
    setStorePanel({
      settings_print_formats: false,
      settings_general: false,
      settings: false,
      marketing_email_templates: false,
      customers_segments: false,
    });
    expect(service.openTemplatesChannels()).toEqual([]);
    expect(await entryVisible()).toBe(false);
  });

  it('la tienda o el usuario pueden ocultar el módulo con su propia key', async () => {
    permissions = ['store:templates:read'];
    expect(await entryVisible()).toBe(true);
    setUserPanel({ ...PRIVILEGED, settings_templates: false });
    expect(await entryVisible()).toBe(false);
    setUserPanel(PRIVILEGED);
    setStorePanel({ settings_templates: false });
    expect(await entryVisible()).toBe(false);
  });

  it('isPanelPathVisible exige cada nivel de la ruta del sidebar', () => {
    setUserPanel({ marketing: true });
    expect(service.isPanelPathVisible([['settings_print_formats', 'settings_general', 'settings']])).toBe(false);
    expect(service.isPanelPathVisible([['marketing'], ['marketing_email_templates']])).toBe(true);
    expect(service.isPanelPathVisible([['customers'], ['customers_segments']])).toBe(false);
    setStorePanel({ marketing_email_templates: false });
    expect(service.isPanelPathVisible([['marketing'], ['marketing_email_templates']])).toBe(false);
  });
});

/**
 * QUI-1213: the entries that skipped panel_ui (apps-f4 `accessAuditOnly`,
 * before that `alwaysVisible`) are opt-out now. «Configuración» switched off
 * for a user (or for the whole store) disappears from the menu and its links
 * close; the owner keeps Configuración → General and Usuarios.
 */
describe('MenuFilterService — QUI-1213: módulos bloqueados se ocultan de verdad', () => {
  let service: MenuFilterService;
  let visibleModules$: BehaviorSubject<string[]>;
  let panelUi$: BehaviorSubject<Record<string, boolean>>;
  let settings$: BehaviorSubject<Record<string, any>>;
  let settingsState: WritableSignal<Record<string, any>>;
  let panelUiState: WritableSignal<Record<string, boolean>>;
  let owner: boolean;

  const realEntry = (label: string): MenuItem => {
    const entry = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === label);
    if (!entry) throw new Error(`STORE_ADMIN_MENU_ITEMS has no «${label}»`);
    return entry;
  };
  const tree = (): MenuItem[] => [realEntry('Analíticas'), realEntry('Configuración')];
  const filtered = async (): Promise<MenuItem[]> =>
    firstValueFrom(service.filterMenuItems(tree()).pipe(take(1)));
  const labels = async () => (await filtered()).map((item) => item.label);
  const childLabels = async (group: string) =>
    (await filtered()).find((item) => item.label === group)?.children?.map((c) => c.label) ?? [];

  /** What the «Módulos del Panel» editor saves: every key, explicit. */
  const setUserPanel = (value: Record<string, boolean>) => {
    panelUi$.next(value);
    panelUiState.set(value);
    visibleModules$.next(Object.keys(value).filter((key) => value[key] === true));
  };
  const setStorePanel = (value: Record<string, boolean>) => {
    const next = { general: { store_type: 'hybrid' }, panel_ui: { STORE_ADMIN: value } };
    settings$.next(next);
    settingsState.set(next);
  };

  /** A cashier whose admin left Configuración and Analíticas on. */
  const allowed: Record<string, boolean> = {
    analytics: true,
    analytics_overview: true,
    analytics_sales: true,
    settings: true,
    settings_general: true,
    settings_users: true,
    settings_security: true,
    marketing_social_sales: true,
  };
  /**
   * Same user after the admin switched «Configuración» off: the editor
   * cascades the parent onto its children, but «Conectores»
   * (`marketing_social_sales`, a Marketing key) stays on and «Agentes IA»
   * (`settings_ai_agents`) is not in the editor at all.
   */
  const settingsBlocked: Record<string, boolean> = {
    ...allowed,
    settings: false,
    settings_general: false,
    settings_users: false,
    settings_security: false,
  };

  let userPermissions$: BehaviorSubject<string[]>;

  beforeEach(() => {
    // Permissions of a store admin (seed).
    userPermissions$ = new BehaviorSubject(['store:analytics:read', 'store:security:read']);
    visibleModules$ = new BehaviorSubject<string[]>([]);
    panelUi$ = new BehaviorSubject<Record<string, boolean>>({});
    settings$ = new BehaviorSubject<Record<string, any>>({ general: { store_type: 'hybrid' } });
    settingsState = signal<Record<string, any>>({ general: { store_type: 'hybrid' } });
    panelUiState = signal<Record<string, boolean>>({});
    owner = false;
    const authFacade = {
      getVisibleModules$: () => visibleModules$.asObservable(),
      userStoreType$: of('hybrid'), userIndustries$: of(['retail']), storeSettings$: settings$.asObservable(),
      userOrganization$: of({ operating_scope: 'STORE', fiscal_scope: 'STORE' }), activeFiscalAreas$: of([]),
      // A store admin holds store:analytics:read (seed), so the Analíticas
      // children's `permissionAnyOf` (C5 r2 H5) never decides here.
      currentAppPanelUi$: panelUi$.asObservable(), userPermissions$: userPermissions$.asObservable(),
      fiscalScope: signal('STORE'), operatingScope: signal('STORE'), activeFiscalAreas: signal<string[]>([]), fiscalStatus: signal(null),
      storeSettings: settingsState, userIndustries: signal(['retail']), userStoreType: signal<string | null>('hybrid'),
      currentAppPanelUi: panelUiState,
      selectedAppType: signal<string | null>('STORE_ADMIN'),
      isModuleVisible: (key: string) => panelUiState()[key] === true,
      // A store admin: may manage users and AI agents (role gates of the
      // children), so only panel_ui decides what they see. Not the printers, which
      // stay with their permission alone (`store-admin-tools-menu.spec.ts`).
      hasPermission: (permission: string) => permission !== 'store:vendix_print:read',
      hasAnyRole: () => false, hasAnyPermission: () => false,
      isOwner: () => owner, isAdmin: () => true,
    };
    TestBed.configureTestingModule({ providers: [
      MenuFilterService, { provide: AuthFacade, useValue: authFacade },
      { provide: AccessGateService, useValue: accessGateStub() },
      { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
    ] });
    service = TestBed.inject(MenuFilterService);
  });

  it('«Configuración» lleva su key real, opt-out, y la excepción del dueño explícita', () => {
    const settings = realEntry('Configuración');
    expect(settings.panelUiKey).toBe('settings');
    expect(settings.panelUiOptOut).toBeTrue();
    expect(settings.ownerAlwaysVisible).toBeTrue();
    const ownerChildren = (settings.children ?? [])
      .filter((child) => child.ownerAlwaysVisible)
      .map((child) => child.label);
    expect(ownerChildren).toEqual(['General', 'Usuarios']);
  });

  it('Configuración bloqueada al usuario: no aparece en el menú', async () => {
    setUserPanel(settingsBlocked);
    expect(await labels()).toEqual(['Analíticas']);
  });

  it('Seguridad (QUI-1228): sin su permiso no se ofrece; lo demás sigue igual', async () => {
    setUserPanel(allowed);
    const before = await childLabels('Configuración');
    userPermissions$.next(['store:analytics:read']);
    expect(before).toContain('Seguridad');
    expect(await childLabels('Configuración')).toEqual(before.filter((label) => label !== 'Seguridad'));
  });

  it('Configuración permitida: sigue visible con sus hijos activos', async () => {
    setUserPanel(allowed);
    expect(await labels()).toEqual(['Analíticas', 'Configuración']);
    expect(await childLabels('Configuración')).toEqual(
      jasmine.arrayContaining(['General', 'Usuarios', 'Seguridad', 'Conectores', 'Agentes IA']),
    );
  });

  it('Usuarios abre a un administrador salvo que a él o a la tienda se la apaguen; al dueño, siempre', () => {
    const opens = () => service.canOpenFiscalRoute('/admin/settings/users', 'store');
    setUserPanel(allowed);
    expect(opens()).toBeTrue();
    setUserPanel({ ...allowed, settings_users: false });
    expect(opens()).toBeFalse();
    setUserPanel(settingsBlocked);
    expect(opens()).toBeFalse();
    setUserPanel(allowed);
    setStorePanel({ settings: false });
    expect(opens()).toBeFalse();
    owner = true;
    expect(opens()).toBeTrue();
  });

  it('Configuración apagada para toda la tienda: el usuario tampoco la ve', async () => {
    setUserPanel(allowed);
    setStorePanel({ settings: false });
    expect(await labels()).toEqual(['Analíticas']);
  });

  it('otro módulo marcado (Analíticas → Ventas) bloqueado se oculta; el permitido sigue', async () => {
    setUserPanel({ ...allowed, analytics_sales: false });
    const children = await childLabels('Analíticas');
    expect(children).not.toContain('Ventas');
    expect(children).toContain('Resumen');
    // A key the stored map does not carry is shown as on by the editor: it stays visible.
    expect(children).toContain('Inventario');
  });

  it('el dueño conserva Configuración → General y Usuarios aunque su panel o la tienda la apaguen', async () => {
    owner = true;
    setUserPanel(settingsBlocked);
    setStorePanel({ settings: false, settings_general: false, settings_users: false });
    expect(await labels()).toContain('Configuración');
    expect(await childLabels('Configuración')).toEqual(jasmine.arrayContaining(['General', 'Usuarios']));
    expect(await childLabels('Configuración')).not.toContain('Seguridad');
  });

  it('enlace directo: las rutas de Configuración se cierran cuando está bloqueada', () => {
    setUserPanel(settingsBlocked);
    for (const url of [
      '/admin/settings/general',
      '/admin/settings/users',
      '/admin/settings/ai-agents',
      '/admin/integrations/connectors',
      '/admin/settings/users?tab=roles',
    ]) {
      expect(service.closedByOptOutPanel(url, tree())).withContext(url).toBeTrue();
    }
    expect(service.closedByOptOutPanel('/admin/analytics/sales', tree())).toBeFalse();
    expect(service.closedByOptOutPanel('/admin/pos', tree())).toBeFalse();
  });

  it('enlace directo: Configuración permitida abre y otro módulo marcado bloqueado se cierra', () => {
    setUserPanel({ ...allowed, analytics_sales: false });
    expect(service.closedByOptOutPanel('/admin/settings/users', tree())).toBeFalse();
    expect(service.closedByOptOutPanel('/admin/analytics/sales', tree())).toBeTrue();
    expect(service.closedByOptOutPanel('/admin/analytics/overview', tree())).toBeFalse();
  });

  it('el primer módulo activo nunca es una entrada cerrada (sin bucle en el guard)', () => {
    setUserPanel(settingsBlocked);
    const configFirst = [realEntry('Configuración'), realEntry('Analíticas')];
    expect(service.firstActiveModuleRoute(configFirst)).toBe('/admin/analytics/overview');
  });

  it('QUI-1392: con todo Finanzas apagado, «Asistente fiscal» no deja el módulo en el menú', async () => {
    const finance = [realEntry('Finanzas')];
    const key = (child: MenuItem) => child.panelUiKey ?? child.orderKey!;
    const others = finance[0].children!.filter((child) => child.label !== 'Asistente fiscal').map(key);
    const off = (keys: string[]) => Object.fromEntries(keys.map((name) => [name, false]));
    const shown = async () => {
      const groups = await firstValueFrom(service.filterMenuItems(finance).pipe(take(1)));
      return groups.flatMap((group) => group.children!.map((child) => child.label));
    };
    owner = true;
    setUserPanel({ settings: true });
    // Con uno solo encendido, el asistente sigue donde estaba.
    setStorePanel(off(others.filter((name) => name !== 'expenses')));
    expect(await shown()).toContain('Asistente fiscal');
    setStorePanel(off(others));
    expect(await shown()).toEqual([]);
    expect(service.firstActiveModuleRoute(finance)).not.toBe('/admin/fiscal/wizard');
    // Salir del menú no cierra el enlace.
    expect(service.closedByOptOutPanel('/admin/fiscal/wizard', finance)).toBeFalse();
  });

  describe('QUI-1228: Cajas pasa de Configuración a Finanzas sin cambiar quién la ve', () => {
    const ROUTE = '/admin/cash-registers';
    /** The entry as it was before the move: a plain child of Configuración. */
    const treeBefore = (): MenuItem[] => {
      const settings = realEntry('Configuración');
      const finanzas = realEntry('Finanzas');
      return [
        { ...finanzas, children: finanzas.children!.filter((child) => child.route !== ROUTE) },
        {
          ...settings,
          children: [
            ...settings.children!,
            { label: 'Caja Registradora', icon: 'circle', route: ROUTE },
          ],
        },
      ];
    };
    const treeNow = (): MenuItem[] => [realEntry('Finanzas'), realEntry('Configuración')];
    const verdict = async (items: MenuItem[]) => {
      const groups = await firstValueFrom(service.filterMenuItems(items).pipe(take(1)));
      return {
        inMenu: groups.some((group) => group.children?.some((child) => child.route === ROUTE)),
        // Same steps as `panelUiGuard` for the panel layers.
        opensByUrl:
          owner ||
          (!service.closedByOptOutPanel(ROUTE, items) &&
            service.diagnoseModule('settings_cash_registers', items).visible),
      };
    };
    const panel = (settings?: boolean, cash?: boolean): Record<string, boolean> => ({
      ...(settings === undefined ? {} : { settings }),
      ...(cash === undefined ? {} : { settings_cash_registers: cash }),
    });

    it('menú y enlace directo dan lo mismo que antes en todas las combinaciones', async () => {
      const values = [undefined, true, false];
      let shown = 0;
      let hidden = 0;
      for (const isOwner of [false, true])
        for (const storeType of ['hybrid', 'online'])
          for (const userSettings of values)
            for (const userCash of values)
              for (const storeSettings of values)
                for (const storeCash of values) {
                  owner = isOwner;
                  setUserPanel(panel(userSettings, userCash));
                  const store = {
                    general: { store_type: storeType },
                    panel_ui: { STORE_ADMIN: panel(storeSettings, storeCash) },
                  };
                  settings$.next(store);
                  settingsState.set(store);
                  const before = await verdict(treeBefore());
                  const now = await verdict(treeNow());
                  expect(now)
                    .withContext(JSON.stringify({ isOwner, storeType, userSettings, userCash, storeSettings, storeCash }))
                    .toEqual(before);
                  if (now.inMenu) shown++;
                  else hidden++;
                }
      expect(shown).toBeGreaterThan(0);
      expect(hidden).toBeGreaterThan(0);
    });

    it('Vexi encuentra el módulo por su nombre nuevo y por el viejo', () => {
      expect(resolveStoreModule('Cajas')?.key).toBe('settings_cash_registers');
      expect(resolveStoreModule('Caja Registradora')?.key).toBe('settings_cash_registers');
      expect(resolveStoreModule('caja')?.key).toBe('settings_cash_registers');
    });

    it('quien solo tiene Cajas la ve en Finanzas, sin ningún otro módulo del grupo', async () => {
      setUserPanel({ settings: true, settings_cash_registers: true });
      const groups = await firstValueFrom(service.filterMenuItems([realEntry('Finanzas')]).pipe(take(1)));
      expect(groups.map((group) => group.children?.map((child) => child.label))).toEqual([['Cajas']]);
    });

    it('con Configuración apagada no aparece, no abre por enlace y no es el primer módulo', async () => {
      setUserPanel({ settings: false, settings_cash_registers: true });
      expect(await verdict(treeNow())).toEqual({ inMenu: false, opensByUrl: false });
      expect(service.firstActiveModuleRoute(treeNow())).toBe(PANEL_UI_NO_ACCESS_ROUTE);
    });
  });
});

/**
 * u5-05 (§14.2, §2.6): como dueño de una tienda que ya existe, quiero ver
 * «Importación inteligente» en Configuración sin que nadie migre mi panel, y
 * que apagarla la quite de verdad.
 */
describe('MenuFilterService — Importación inteligente (u5-05)', () => {
  const NEW_ROUTE = '/admin/settings/imports/new';
  const HISTORY_ROUTE = '/admin/settings/imports/history';
  let service: MenuFilterService;
  let userPanel: ReturnType<typeof signal<Record<string, boolean>>>;
  let userPanel$: BehaviorSubject<Record<string, boolean>>;
  let settingsState: ReturnType<typeof signal<Record<string, any>>>;
  let settings$: BehaviorSubject<Record<string, any>>;
  let newKeys: string[];
  let permissions: string[];

  const settingsMenu = (): MenuItem[] => {
    const group = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Configuración')!;
    return [{ ...group, children: group.children?.map((child) => ({ ...child })) }];
  };
  const verdict = () => service.diagnoseModule('settings_imports', service.currentMenuTree());
  const visibleRoutes = async (): Promise<(string | undefined)[]> => {
    const tree = await firstValueFrom(service.filterMenuItems(settingsMenu()).pipe(take(1)));
    return (tree[0]?.children ?? []).map((child) => child.route);
  };
  const setUserPanel = (value: Record<string, boolean>) => {
    userPanel$.next(value);
    userPanel.set(value);
  };
  const setStorePanel = (value: Record<string, boolean>) => {
    const next = { general: { store_type: 'hybrid' }, panel_ui: { STORE_ADMIN: value } };
    settings$.next(next);
    settingsState.set(next);
  };

  beforeEach(() => {
    userPanel = signal<Record<string, boolean>>({ settings: true, settings_general: true });
    userPanel$ = new BehaviorSubject<Record<string, boolean>>(userPanel());
    settingsState = signal<Record<string, any>>({ general: { store_type: 'hybrid' } });
    settings$ = new BehaviorSubject<Record<string, any>>(settingsState());
    newKeys = [];
    permissions = ['store:imports:use'];
    const authFacade = {
      getVisibleModules$: () =>
        userPanel$.pipe(map((panel) => Object.keys(panel).filter((key) => panel[key] === true))),
      userStoreType$: of('hybrid'), userIndustries$: of(['retail']), storeSettings$: settings$.asObservable(),
      userOrganization$: of({ operating_scope: 'STORE', fiscal_scope: 'STORE' }), activeFiscalAreas$: of([]),
      currentAppPanelUi$: userPanel$.asObservable(),
      userPermissions$: of([]).pipe(map(() => permissions)),
      fiscalScope: signal('STORE'), operatingScope: signal('STORE'), activeFiscalAreas: signal<string[]>([]),
      storeSettings: settingsState, userIndustries: signal(['retail']), userStoreType: signal<string | null>('hybrid'),
      currentAppPanelUi: userPanel, newModuleKeys: () => newKeys,
      fiscalStatus: signal<any>(null), selectedAppType: signal<string | null>('STORE_ADMIN'),
      isModuleVisible: (key: string) => userPanel()[key] === true,
      hasPermission: (permission: string) => permissions.includes(permission),
      hasAnyRole: () => false, hasAnyPermission: () => false,
      isOwner: () => false, isAdmin: () => false,
    };
    TestBed.configureTestingModule({ providers: [
      MenuFilterService,
      { provide: AuthFacade, useValue: authFacade },
      { provide: AccessGateService, useValue: { ...accessGateStub(), ensureLoaded: async () => undefined } },
      { provide: ToastService, useValue: { info: () => undefined } },
      { provide: IndustryPaywallService, useValue: { show: () => undefined } },
      { provide: Router, useValue: { url: '/', navigateByUrl: async () => true } },
      { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
    ] });
    service = TestBed.inject(MenuFilterService);
  });

  it('el ítem lleva su nombre nuevo, panelUiKey explícito y los permisos del importador', () => {
    const items = settingsMenu()[0].children!;
    const item = items.find((child) => child.label === 'Importación inteligente')!;
    expect(item.route).toBe(NEW_ROUTE);
    expect(item.panelUiKey).toBe('settings_imports');
    expect(item.permissionAnyOf).toEqual(['store:imports:use', 'store:imports:read']);
    expect(items.some((child) => child.label === 'Importador')).toBe(false);
  });

  it('la etiqueta nueva conserva las tres llaves de antes y la vieja ya no existe', () => {
    expect(service.getModuleKey('Importación inteligente')).toEqual(['settings_imports', 'settings_general', 'settings']);
    expect(service.getModuleKey('Importador')).toBeUndefined();
  });

  for (const key of ['settings_imports', 'settings_general', 'settings']) {
    it(`la marca «nuevo» sale con la llave ${key}`, () => {
      expect(service.isNewModule('Importación inteligente')).toBe(false);
      newKeys = [key];
      expect(service.isNewModule('Importación inteligente')).toBe(true);
      expect(service.getNewKeyForLabel('Importación inteligente')).toBe(key);
    });

    it(`una etiqueta sin llave propia se ve con solo ${key} encendida`, async () => {
      setUserPanel({ settings: true, settings_imports: false, settings_general: false, [key]: true });
      const [group] = settingsMenu();
      const bare = { label: 'Importación inteligente', icon: 'circle', route: NEW_ROUTE } as MenuItem;
      const tree = await firstValueFrom(service.filterMenuItems([{ ...group, children: [bare] }]).pipe(take(1)));
      expect((tree[0]?.children ?? []).map((child) => child.label)).toEqual(['Importación inteligente']);
    });
  }

  it('una tienda existente con solo settings_general en su panel ve el ítem y puede entrar', async () => {
    expect(await visibleRoutes()).toContain(NEW_ROUTE);
    expect(service.resolveKeysForRoute(NEW_ROUTE)).toEqual(['settings_imports']);
    // Same call as `panelUiGuard` on a cold direct URL.
    expect(verdict().visible).toBe(true);
    expect(DEFAULT_ON_PANEL_KEYS).toContain('settings_imports');
  });

  it('con settings_imports apagado, en el usuario o en la tienda, no aparece ni se diagnostica visible', async () => {
    setUserPanel({ settings: true, settings_general: true, settings_imports: false });
    expect(await visibleRoutes()).not.toContain(NEW_ROUTE);
    expect(verdict().blockedBy).toBe('user_panel_ui');
    setUserPanel({ settings: true, settings_general: true });
    setStorePanel({ settings_imports: false });
    expect(await visibleRoutes()).not.toContain(NEW_ROUTE);
    expect(verdict().blockedBy).toBe('store_panel_ui');
  });

  it('sin permiso de importar ni de ver importaciones no aparece, aunque sea opt-out', async () => {
    permissions = ['store:bulk_uploads:read'];
    expect(await visibleRoutes()).not.toContain(NEW_ROUTE);
    permissions = ['store:imports:read'];
    expect(await visibleRoutes()).toContain(NEW_ROUTE);
  });

  it('«Historial de cargas» abre el historial único y sigue a settings_general', async () => {
    permissions = ['store:bulk_uploads:read'];
    expect(await visibleRoutes()).toContain(HISTORY_ROUTE);
    setUserPanel({ settings: true, settings_general: false });
    expect(await visibleRoutes()).not.toContain(HISTORY_ROUTE);
  });

  it('el historial abre con cualquiera de las dos llaves; el resto del importador, solo con la suya', () => {
    expect(service.resolveKeysForRoute(HISTORY_ROUTE)).toEqual(['settings_imports', 'settings_general']);
    expect(service.routeAcceptsAnyKey(HISTORY_ROUTE)).toBe(true);
    expect(service.routeAcceptsAnyKey(NEW_ROUTE)).toBe(false);
  });

  describe('panelUiGuard con el filtro real', () => {
    const enters = (url: string) =>
      TestBed.runInInjectionContext(() => panelUiGuard({} as any, { url } as any)) as Promise<boolean>;
    const RUN_ROUTE = '/admin/settings/imports/7f3c';

    it('una tienda existente entra a las tres pantallas, con el panel guardado de antes o con el nuevo', async () => {
      for (const panel of [
        { settings: true, settings_general: true },
        { settings: true, settings_general: true, settings_imports: true },
      ] as Record<string, boolean>[]) {
        setUserPanel(panel);
        for (const url of [NEW_ROUTE, HISTORY_ROUTE, RUN_ROUTE]) {
          expect(await enters(url)).withContext(`${url} ${JSON.stringify(panel)}`).toBe(true);
        }
      }
    });

    it('con el importador apagado solo queda abierto el historial', async () => {
      setUserPanel({ settings: true, settings_general: true, settings_imports: false });
      expect(await enters(NEW_ROUTE)).toBe(false);
      expect(await enters(RUN_ROUTE)).toBe(false);
      expect(await enters(HISTORY_ROUTE)).toBe(true);
      setUserPanel({ settings: true, settings_general: false, settings_imports: false });
      expect(await enters(HISTORY_ROUTE)).toBe(false);
    });

    it('quien solo lee las cargas viejas entra al historial', async () => {
      permissions = ['store:bulk_uploads:read'];
      expect(await enters(HISTORY_ROUTE)).toBe(true);
    });
  });

  describe('Fidelidad, según la ofrezca Vendix (QUI-1492)', () => {
    const offered = signal(false);
    const marketing = async () => {
      const group = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Marketing')!;
      const tree = await firstValueFrom(service.filterMenuItems([group]).pipe(take(1)));
      return (tree[0]?.children ?? []).map((child) => child.label);
    };
    const why = () => service.diagnoseModule('marketing_loyalty', [...STORE_ADMIN_MENU_ITEMS]);

    beforeEach(() => {
      offered.set(false);
      Object.assign(TestBed.inject(AccessGateService), { loyaltyAvailable: offered });
      setUserPanel({ marketing: true, marketing_coupons: true, marketing_loyalty: true });
    });

    it('sin ofrecerla no aparece ni se nombra, aunque la persona la tenga encendida', async () => {
      expect(await marketing()).toEqual(['Cupones']);
      expect(why()).toEqual(jasmine.objectContaining({ visible: false, unlisted: true, fixPath: null }));
    });

    it('ofrecida, aparece junto a Cupones y respeta el interruptor de la persona', async () => {
      offered.set(true);
      expect(await marketing()).toEqual(['Cupones', 'Fidelidad']);
      expect(why().visible).toBeTrue();
      setUserPanel({ marketing: true, marketing_coupons: true });
      expect(await marketing()).toEqual(['Cupones']);
      expect(why().unlisted).toBeUndefined();
    });
  });

  it('la llave está en el editor de módulos, el catálogo y las industrias', () => {
    expect(allStoreAdminKeys()).toContain('settings_imports');
    expect(MODULE_ROUTES['settings_imports']).toBe('/admin/settings/imports');
    expect(MODULE_INDUSTRIES['settings_imports']).toBe('all');
  });
});
