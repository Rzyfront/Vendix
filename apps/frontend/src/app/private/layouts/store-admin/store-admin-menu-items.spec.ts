import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { Router } from '@angular/router';
import { BehaviorSubject, firstValueFrom, of, take } from 'rxjs';
import { STORE_ADMIN_MENU_ITEMS } from './store-admin-menu-items';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import {
  selectActiveFiscalAreas,
  selectCurrentAppPanelUi,
  selectFiscalStatus,
  selectVisibleModules,
} from '../../../core/store/auth/auth.selectors';
import { AccessGateService } from '../../../core/services/access-gate.service';
import { SubscriptionAccessService } from '../../../core/services/subscription-access.service';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { IndustryPaywallService } from '../../../core/services/industry-paywall.service';
import { panelUiGuard } from '../../../core/guards/panel-ui.guard';
import { fiscalManagementGuard } from '../../../core/guards/fiscal-management.guard';
import { moduleTabPermissionGuard } from '../../../shared/components/module-tabs-shell/module-tab-permission.guard';
import {
  ModuleTab,
  canOpenModuleTab,
} from '../../../shared/components/module-tabs-shell/module-tab.model';
import { invoicingRoutes } from '../../modules/store/invoicing/invoicing.routes';
import { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import { STORE_MODULE_BY_KEY } from '../../../shared/constants/store-module-catalog.constant';
import {
  resolveFiscalScope,
  type FiscalArea,
  type FiscalStatusBlock,
  type FiscalStatusState,
  type FiscalWizardStepId,
} from '../../../core/models/fiscal-status.model';

/**
 * F3 · Finanzas siempre visible en la tienda (odd/tasks/fiscales-F3-menu-rutas-tienda.md).
 *
 * Runs the real STORE_ADMIN tree through the real `MenuFilterService`, the real
 * `panelUiGuard` and the real auth selectors: the visible keys come from
 * `selectVisibleModules` over an NgRx auth state with a real `fiscal_status`
 * (no simulated `visibleModules$`).
 *
 * Expectation that changes with F3 (R1 · Q1/DT-37; R6 · Q33/DT-66): the Fase 0
 * spec (#1612) expected a store without fiscal setup (Oria) NOT to see
 * «Operación fiscal» nor «Impuestos». Rafael's rule R1 says they show ALWAYS,
 * in any plan and wizard state, so the store now sees them; the setup offer
 * moves to a band inside Operación fiscal (F3-R4). It is not a regression.
 */

const FINANZAS_ORDER = [
  'Cajas',
  'Gastos',
  'Impuestos de venta',
  'Operación fiscal',
  'Facturación',
  'Contabilidad',
  'Cartera',
  'Nómina',
  'Asistente fiscal',
];

/** Keys an owner sees (subset relevant to the moved entries). */
const OWNER_KEYS = [
  'settings_cash_registers',
  'expenses',
  'taxes',
  'fiscal_operations',
  'invoicing',
  'accounting',
  'cartera_dashboard',
  'payroll',
  'settings',
  'settings_general',
  'marketing_social_sales',
  'help',
  'help_support',
];

type AreaSeed = { state: FiscalStatusState; completed?: FiscalWizardStepId[] };

function fiscalStatus(seed: Partial<Record<FiscalArea, AreaSeed>>): FiscalStatusBlock {
  const area = (value?: AreaSeed) => ({
    state: value?.state ?? 'INACTIVE',
    wizard: {
      selected_areas: [],
      step_sequence: [],
      current_step: null,
      completed_steps: value?.completed ?? [],
      step_refs: {},
      step_data: {},
      started_at: null,
      updated_at: null,
    },
    detector_signals: {},
    locked_reasons: [],
    activated_at: null,
    locked_at: null,
    updated_at: null,
  });
  return {
    invoicing: area(seed.invoicing),
    accounting: area(seed.accounting),
    payroll: area(seed.payroll),
  } as FiscalStatusBlock;
}

const DONE: FiscalWizardStepId[] = ['area_selection', 'legal_data', 'default_taxes'];
const ALL_ACTIVE = (): FiscalStatusBlock =>
  fiscalStatus({
    invoicing: { state: 'ACTIVE', completed: DONE },
    accounting: { state: 'LOCKED', completed: DONE },
    payroll: { state: 'ACTIVE', completed: DONE },
  });

/** Fiscal states every case runs through (plan and wizard state never hide). */
const FISCAL_STATES: ReadonlyArray<{ name: string; block: () => FiscalStatusBlock | null; complete?: boolean }> = [
  { name: 'sin fiscal_status', block: () => null },
  { name: 'todo INACTIVE (Oria)', block: () => fiscalStatus({}) },
  {
    name: 'wizard a medias',
    block: () => fiscalStatus({ invoicing: { state: 'WIP', completed: ['area_selection', 'legal_data'] } }),
  },
  { name: 'solo facturación activa', block: () => fiscalStatus({ invoicing: { state: 'ACTIVE' } }), complete: true },
  { name: 'todo activo (Pollo Árabe)', block: ALL_ACTIVE, complete: true },
];

type Organization = { operating_scope: string; fiscal_scope: string };

describe('STORE_ADMIN menu — Finanzas siempre visible en la tienda (F3)', () => {
  let service: MenuFilterService;
  let visibleModules$: BehaviorSubject<string[]>;
  let activeAreas$: BehaviorSubject<FiscalArea[]>;
  let settings$: BehaviorSubject<Record<string, unknown>>;
  let permissions$: BehaviorSubject<string[]>;
  let rawPanelUi$: BehaviorSubject<Record<string, boolean>>;
  let organization$: BehaviorSubject<Organization>;
  let owner: boolean;
  let roles: string[];
  let userKeys: string[];
  let storeStatus: FiscalStatusBlock | null;
  let orgStatus: FiscalStatusBlock | null;
  let toast: jasmine.SpyObj<ToastService>;
  let navigateByUrl: jasmine.Spy;
  let createUrlTree: jasmine.Spy;
  const activeAreas = signal<FiscalArea[]>([]);
  const status = signal<FiscalStatusBlock | null>(null);
  const rawPanelUi = signal<Record<string, boolean>>({});
  const appType = signal<string | null>('STORE_ADMIN');
  const fiscalScope = signal<'STORE' | 'ORGANIZATION'>('STORE');
  const operatingScope = signal<'STORE' | 'ORGANIZATION'>('STORE');
  const gate = {
    mode: signal<'audit' | 'enforce'>('audit'),
    industries: signal<string[] | null>(null),
    orgPanelUi: signal<Record<string, boolean> | null>(null),
    currentPlan: signal<unknown>(null),
    report: jasmine.createSpy('report'),
    currentApp: () => 'STORE_ADMIN' as const,
    ensureLoaded: () => Promise.resolve(),
  };

  /** The NgRx auth state the real selectors read. */
  const rootState = () => {
    const app = appType() ?? 'STORE_ADMIN';
    return {
      auth: {
        user: {
          organizations: {
            ...organization$.value,
            organization_settings: { settings: { fiscal_status: orgStatus } },
          },
        },
        user_settings: {
          app_type: app,
          config: { panel_ui: { [app]: Object.fromEntries(userKeys.map((key) => [key, true])) } },
        },
        store_settings: { fiscal_status: storeStatus },
      },
    } as never;
  };

  /** Publishes what the real selectors return, to the observables and signals together. */
  const publish = () => {
    const root = rootState();
    const raw = selectCurrentAppPanelUi(root) as Record<string, boolean>;
    const active = selectActiveFiscalAreas(root) as FiscalArea[];
    rawPanelUi.set(raw);
    rawPanelUi$.next(raw);
    status.set(selectFiscalStatus(root));
    activeAreas.set(active);
    activeAreas$.next(active);
    settings$.next({ fiscal_status: storeStatus });
    fiscalScope.set(resolveFiscalScope(organization$.value));
    operatingScope.set(organization$.value.operating_scope === 'ORGANIZATION' ? 'ORGANIZATION' : 'STORE');
    visibleModules$.next(selectVisibleModules(root));
  };

  const storeSettings = signal<Record<string, unknown>>({});
  const setUserKeys = (keys: string[]) => {
    userKeys = keys;
    publish();
  };

  const setFiscal = (block: FiscalStatusBlock | null) => {
    storeStatus = block;
    publish();
  };

  const setOrganizationScope = (scope: 'STORE' | 'ORGANIZATION', block: FiscalStatusBlock | null = null) => {
    organization$.next({ operating_scope: scope, fiscal_scope: scope });
    orgStatus = block;
    publish();
  };

  beforeEach(() => {
    visibleModules$ = new BehaviorSubject<string[]>([]);
    activeAreas$ = new BehaviorSubject<FiscalArea[]>([]);
    settings$ = new BehaviorSubject<Record<string, unknown>>({});
    permissions$ = new BehaviorSubject<string[]>([]);
    rawPanelUi$ = new BehaviorSubject<Record<string, boolean>>({});
    organization$ = new BehaviorSubject<Organization>({ operating_scope: 'STORE', fiscal_scope: 'STORE' });
    toast = jasmine.createSpyObj('ToastService', ['info', 'warning', 'error', 'success']);
    navigateByUrl = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    createUrlTree = jasmine.createSpy('createUrlTree').and.callFake((commands: string[]) => commands.join('/'));
    owner = true;
    roles = ['owner'];
    userKeys = OWNER_KEYS;
    storeStatus = null;
    orgStatus = null;
    appType.set('STORE_ADMIN');
    gate.mode.set('audit');
    gate.currentPlan.set(null);
    publish();
    const authFacade = {
      getVisibleModules$: () => visibleModules$.asObservable(),
      userStoreType$: of('physical'),
      userIndustries$: of(['retail']),
      storeSettings$: settings$.asObservable(),
      userOrganization$: organization$.asObservable(),
      activeFiscalAreas$: activeAreas$.asObservable(),
      currentAppPanelUi$: rawPanelUi$.asObservable(),
      userPermissions$: permissions$.asObservable(),
      fiscalScope,
      operatingScope,
      activeFiscalAreas: activeAreas,
      fiscalStatus: status,
      storeSettings,
      userIndustries: signal(['retail']),
      userStoreType: signal<string | null>('physical'),
      currentAppPanelUi: rawPanelUi,
      selectedAppType: appType,
      storeHasPqrs: signal(false),
      hasPermission: (permission: string) => permissions$.value.includes(permission),
      isModuleVisible: (key: string) => visibleModules$.value.includes(key),
      hasAnyRole: (list: string[]) => list.some((role) => roles.includes(role)),
      hasAnyPermission: () => true,
      isOwner: () => owner,
      isAdmin: () => true,
    };
    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        { provide: AuthFacade, useValue: authFacade },
        { provide: AccessGateService, useValue: gate },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
        { provide: ToastService, useValue: toast },
        { provide: IndustryPaywallService, useValue: jasmine.createSpyObj('IndustryPaywallService', ['show']) },
        { provide: Router, useValue: { navigateByUrl, createUrlTree, navigated: false } },
      ],
    });
    service = TestBed.inject(MenuFilterService);
  });

  const filtered = (): Promise<MenuItem[]> =>
    firstValueFrom(service.filterMenuItems([...STORE_ADMIN_MENU_ITEMS]).pipe(take(1)));

  const finanzas = async (): Promise<MenuItem[]> =>
    (await filtered()).find((item) => item.label === 'Finanzas')?.children ?? [];

  const childLabels = async (): Promise<string[]> => (await finanzas()).map((child) => child.label);

  const runGuard = (url: string): Promise<boolean> =>
    TestBed.runInInjectionContext(() =>
      Promise.resolve(panelUiGuard({} as never, { url } as never) as Promise<boolean>),
    );

  const finanzasItem = (label: string): MenuItem =>
    STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Finanzas')!.children!.find(
      (child) => child.label === label,
    )!;

  describe('estructura', () => {
    const labels = STORE_ADMIN_MENU_ITEMS.map((item) => item.label);
    const group = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Finanzas');
    const configuracion = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Configuración');

    it('Gastos, Impuestos e Integraciones dejan el primer nivel; Fiscal pasa a llamarse Finanzas', () => {
      expect(labels).not.toContain('Gastos');
      expect(labels).not.toContain('Impuestos de venta');
      expect(labels).not.toContain('Integraciones');
      expect(labels).not.toContain('Fiscal');
      expect(labels).toContain('Finanzas');
      expect(labels).toContain('Ayuda');
    });

    it('F3 (§5): Finanzas en el orden del diseño, con «Asistente fiscal» al final y sin entrada de activación', () => {
      expect(group?.children?.map((child) => child.label)).toEqual(FINANZAS_ORDER);
      expect(group?.panelUiKey).toBeUndefined();
      const wizard = finanzasItem('Asistente fiscal');
      expect(wizard.route).toBe('/admin/fiscal/wizard');
      expect(wizard.icon).toBe('list-checks');
      // C6 (Parte C): sale del menú con la configuración completa; la ruta no cambia.
      expect(wizard.hiddenWhenFiscalSetupComplete).toBe(true);
      expect(wizard.hiddenWhenFiscalAreaActive).toBeUndefined();
    });

    it('F3 (S1): ningún ítem de Finanzas se esconde por área o etapa fiscal', () => {
      for (const child of group?.children ?? []) {
        expect(child.requiresFiscalArea).withContext(child.label).toBeUndefined();
        expect(child.hiddenWhenFiscalAreaActive).withContext(child.label).toBeUndefined();
      }
    });

    it('QUI-1228: Cajas deja Configuración con la misma key y dirección', () => {
      const cajas = finanzasItem('Cajas');
      expect(cajas.route).toBe('/admin/cash-registers');
      expect(cajas.panelUiKey).toBe('settings_cash_registers');
      expect(configuracion?.children?.some((child) => child.route === cajas.route)).toBe(false);
    });

    it('Conectores (antes Canales) vive en Configuración con su key de siempre', () => {
      const conectores = configuracion?.children?.find((child) => child.label === 'Conectores');
      expect(conectores?.route).toBe('/admin/integrations/connectors');
      expect(conectores?.panelUiKey).toBe('marketing_social_sales');
    });
  });

  describe('selector real del menú (F3-R1, F3-R3, F3-R12)', () => {
    for (const state of FISCAL_STATES) {
      it(`dueño, ${state.name}: todos los módulos de Finanzas y «Asistente fiscal», sin candados`, async () => {
        setFiscal(state.block());
        const children = await finanzas();
        // C6 (Parte C): con la configuración completa «Asistente fiscal» sale del menú.
        const expected = state.complete ? FINANZAS_ORDER.filter((label) => label !== 'Asistente fiscal') : FINANZAS_ORDER;
        expect(children.map((child) => child.label)).toEqual(expected);
        expect(children.some((child) => child._locked)).toBe(false);
      });
    }

    // Expectativa actualizada (antes, #1612: «STORE + todo INACTIVE + sin pasos
    // (Oria): entra al asistente y a activar; sin Operación fiscal ni
    // Impuestos»). Cambia por decisión de Rafael, no por regresión: R1 (Regla 1)
    // «se ven SIEMPRE, en CUALQUIER plan y sin importar el estado del
    // asistente», con Q1/DT-37 (el menú se abre tras la seguridad y las
    // correcciones de FQ) y Q33/DT-66 (el ofrecimiento es una banda leve dentro
    // del módulo, siempre visible, sin opción de ocultarla).
    it('STORE + todo INACTIVE + sin pasos (Oria): ve Operación fiscal e Impuestos, además del asistente (R1 · Q1/DT-37)', async () => {
      setFiscal(fiscalStatus({}));
      const children = await finanzas();
      const labels = children.map((child) => child.label);
      expect(labels).toContain('Operación fiscal');
      expect(labels).toContain('Impuestos de venta');
      expect(labels).toContain('Asistente fiscal');
      expect(labels).not.toContain('Activar facturación electrónica');
      expect(children.map((child) => child.route)).toEqual([
        '/admin/cash-registers',
        '/admin/expenses',
        '/admin/taxes',
        '/admin/fiscal',
        '/admin/invoicing',
        '/admin/accounting',
        '/admin/cartera',
        '/admin/payroll',
        '/admin/fiscal/wizard',
      ]);
    });

    it('el selector real deja las keys fiscales con las tres áreas INACTIVE (antes las restaba)', () => {
      setFiscal(fiscalStatus({}));
      for (const key of ['invoicing', 'accounting', 'payroll', 'taxes', 'fiscal_operations']) {
        expect(visibleModules$.value).withContext(key).toContain(key);
      }
    });

    it('plan básico (QUI-1092, R3): el plan no esconde ningún módulo, también con la compuerta encendida', async () => {
      gate.currentPlan.set({ code: 'vendix-basico', name: 'Vendix Básico', cycle: 'monthly' });
      setFiscal(fiscalStatus({}));
      expect(await childLabels()).toEqual(FINANZAS_ORDER);
      gate.mode.set('enforce');
      expect(await childLabels()).toEqual(FINANZAS_ORDER);
    });

    it('C6: Pollo Árabe (todo activo, configuración completa): los mismos módulos y sin «Asistente fiscal»', async () => {
      setFiscal(ALL_ACTIVE());
      const labels = await childLabels();
      expect(labels).toEqual([
        'Cajas',
        'Gastos',
        'Impuestos de venta',
        'Operación fiscal',
        'Facturación',
        'Contabilidad',
        'Cartera',
        'Nómina',
      ]);
      expect(labels).not.toContain('Asistente fiscal');
    });

    it('C6: una sola área activa con otra en WIP, o con señal pendiente, mantiene «Asistente fiscal»', async () => {
      setFiscal(fiscalStatus({ invoicing: { state: 'ACTIVE', completed: DONE }, accounting: { state: 'WIP' } }));
      expect(await childLabels()).toContain('Asistente fiscal');
    });

    it('panel_ui sigue mandando: un rol con solo expenses ve Finanzas > Gastos', async () => {
      setUserKeys(['expenses']);
      setFiscal(fiscalStatus({}));
      expect(await childLabels()).toEqual(['Gastos']);
    });

    it('Conectores y Historial de cargas siguen sus keys en Configuración', async () => {
      const configuracion = async () =>
        (await filtered()).find((item) => item.label === 'Configuración')?.children?.map((child) => child.label);
      expect(await configuracion()).toContain('Conectores');
      expect(await configuracion()).toContain('Historial de cargas');
      setUserKeys(OWNER_KEYS.filter((key) => key !== 'marketing_social_sales' && key !== 'settings_general'));
      expect(await configuracion()).not.toContain('Conectores');
      expect(await configuracion()).not.toContain('Historial de cargas');
    });

    it('las entradas de configuración no suplantan al módulo de su key (Configuración, Facturación)', () => {
      setFiscal(fiscalStatus({}));
      const tree = [...STORE_ADMIN_MENU_ITEMS];
      expect(service.findItemByModuleKey(tree, 'settings')?.label).toBe('Configuración');
      expect(service.findItemByModuleKey(tree, 'invoicing')?.label).toBe('Facturación');
      expect(service.diagnoseModule('invoicing', tree).visible).toBe(true);
    });
  });

  describe('permisos del rol (F3-R3, F3-R5)', () => {
    it('vendedor del seed (employee) sin permisos fiscales: no ve Finanzas en ningún estado', async () => {
      owner = false;
      roles = ['employee'];
      setUserKeys(['pos', 'products', 'orders', 'orders_sales', 'customers', 'restaurant_ops_tables']);
      for (const state of FISCAL_STATES) {
        setFiscal(state.block());
        expect(await childLabels()).withContext(state.name).toEqual([]);
      }
      expect(service.diagnose(finanzasItem('Contabilidad')).blockedBy).toBe('user_panel_ui');
    });

    it('vendedor: por URL llega a «No tienes acceso a esta sección», no a la oferta', async () => {
      owner = false;
      roles = ['employee'];
      setUserKeys(['pos', 'products', 'orders', 'orders_sales', 'customers']);
      setFiscal(fiscalStatus({}));
      const cases: Array<[string, string]> = [
        ['/admin/accounting', 'Contabilidad'],
        ['/admin/payroll/runs', 'Nómina'],
        ['/admin/invoicing', 'Facturación'],
        ['/admin/taxes', 'Impuestos de venta'],
        ['/admin/fiscal', 'Operación fiscal'],
      ];
      for (const [url, section] of cases) {
        navigateByUrl.calls.reset();
        expect(await runGuard(url)).withContext(url).toBe(false);
        expect(navigateByUrl).withContext(url).toHaveBeenCalledWith('/admin/no-access', { state: { section } });
      }
      expect(toast.info).not.toHaveBeenCalled();
    });

    it('C5 (r2 H5): el permiso de un reporte homónimo no abre por URL un módulo que su panel cierra', async () => {
      // «Analíticas › Inventario» y «Reportes › Contabilidad» toman por etiqueta
      // la clave del módulo; su permissionAnyOf (store:analytics:read…) no debe
      // ocultar el veredicto de panel_ui del módulo en el guard de URL.
      owner = false;
      roles = ['employee'];
      setUserKeys(['pos', 'orders', 'orders_sales']);
      setFiscal(fiscalStatus({}));
      permissions$.next([]);
      for (const url of ['/admin/inventory/pop', '/admin/accounting']) {
        navigateByUrl.calls.reset();
        expect(await runGuard(url)).withContext(url).toBe(false);
      }
    });

    it('C5 (H14): el contador ve Reportes sin «Financiero» ni «Nómina», que le responderían 403; con su permiso aparecen', async () => {
      const reportLabels = async (): Promise<string[]> =>
        ((await filtered()).find((item) => item.label === 'Reportes')?.children ?? []).map((child) => child.label);
      owner = false;
      roles = ['accountant'];
      setUserKeys(['reports', 'accounting', 'taxes', 'fiscal_operations']);
      setFiscal(ALL_ACTIVE());
      const accountant = ['store:accounting:reports:read', 'store:reports:read', 'reports:financial:read'];
      permissions$.next(accountant);
      // C5 (H5): todo lo demás de Reportes llama a store/analytics/* (store:analytics:read),
      // que el contador no tiene: solo le queda «Contabilidad».
      expect(await reportLabels()).toEqual(['Contabilidad']);

      // store/analytics/* pide store:analytics:read; store/reports/payroll/* pide store:payroll:read.
      permissions$.next([...accountant, 'store:analytics:read', 'store:payroll:read']);
      expect(await reportLabels()).toEqual([
        'Resumen', 'Ventas', 'Inventario', 'Productos', 'Compras', 'Clientes', 'Reseñas',
        'Financiero', 'Pagos', 'Contabilidad', 'Nómina',
      ]);

      // El dueño los sigue viendo sin permisos explícitos.
      owner = true;
      permissions$.next([]);
      expect(await reportLabels()).toEqual(jasmine.arrayContaining(['Financiero', 'Pagos', 'Nómina']));
    });

    it('C5 (H5): «Reportes › Pagos» se oculta sin store:analytics:read y aparece con él', async () => {
      const reportLabels = async (): Promise<string[]> =>
        ((await filtered()).find((item) => item.label === 'Reportes')?.children ?? []).map((child) => child.label);
      owner = false;
      roles = ['accountant'];
      setUserKeys(['reports']);
      permissions$.next(['store:reports:read']);
      expect(await reportLabels()).not.toContain('Pagos');
      permissions$.next(['store:reports:read', 'store:analytics:read']);
      expect(await reportLabels()).toContain('Pagos');
    });

    it('QUI-1375: «Reportes › Asistencia» existe solo con la función encendida y permiso', async () => {
      const reportLabels = async (): Promise<string[]> =>
        ((await filtered()).find((item) => item.label === 'Reportes')?.children ?? []).map((child) => child.label);
      setUserKeys(['reports']);
      permissions$.next(['store:attendance:read']);
      owner = false;
      storeSettings.set({});
      expect(await reportLabels()).not.toContain('Asistencia');
      storeSettings.set({ attendance: { enabled: true } });
      expect(await reportLabels()).toContain('Asistencia');
      permissions$.next(['store:analytics:read']);
      expect(await reportLabels()).not.toContain('Asistencia');
      storeSettings.set({});
    });

    it('C5 (H5): cada entrada de Reportes y Analíticas pide el permiso del endpoint que llama su página', () => {
      // Endpoint → @Permissions del controlador backend:
      //   store/analytics/** y store/manufacturing/reports/** → store:analytics:read
      //   store/accounting/reports/**                        → store:accounting:reports:read
      //   store/reports/payroll/**                           → store:payroll:read
      //   store/attendance/**                                → store:attendance:read
      //   store/hospitality/reports/**                       → store:lodging:reports:read
      //   store/hospitality/night-audit                      → store:lodging:night_audit:close
      const analytics = ['store:analytics:read'];
      const expected: Record<string, Record<string, string[]>> = {
        Analíticas: {
          Resumen: analytics, Ventas: analytics, Inventario: analytics, Productos: analytics,
          Compras: analytics, Clientes: analytics, Reseñas: analytics, Financiero: analytics,
          Pagos: analytics, Despachos: analytics,
        },
        Reportes: {
          Resumen: analytics, Ventas: analytics, Inventario: analytics, Productos: analytics,
          Compras: analytics, Clientes: analytics, Reseñas: analytics, Financiero: analytics,
          Pagos: analytics,
          Contabilidad: ['store:accounting:reports:read'],
          Nómina: ['store:payroll:read'],
          Asistencia: ['store:attendance:read'],
          Despachos: analytics,
          Hotelería: ['store:lodging:reports:read', 'store:lodging:night_audit:close'],
        },
      };
      for (const [group, children] of Object.entries(expected)) {
        const items = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === group)!.children!;
        expect(items.map((child) => child.label)).withContext(group).toEqual(Object.keys(children));
        for (const child of items) {
          expect(child.permissionAnyOf).withContext(`${group} › ${child.label}`).toEqual(children[child.label]);
        }
      }
    });

    it('sin permiso fiscal ni propiedad no ve «Asistente fiscal»; con el permiso lo ve también con áreas activas', async () => {
      owner = false;
      roles = [];
      for (const state of FISCAL_STATES) {
        permissions$.next([]);
        setFiscal(state.block());
        expect(await childLabels()).withContext(state.name).not.toContain('Asistente fiscal');
        permissions$.next(['store:settings:fiscal_status:write']);
        setFiscal(state.block());
        // C6: con la configuración completa el ítem sale del menú aun con el permiso.
        if (state.complete) {
          expect(await childLabels()).withContext(state.name).not.toContain('Asistente fiscal');
        } else {
          expect(await childLabels()).withContext(state.name).toContain('Asistente fiscal');
        }
      }
    });

    it('los roles de confianza de fiscalManagementGuard ven «Asistente fiscal» sin el permiso explícito', async () => {
      owner = false;
      for (const role of ['super_admin', 'STORE_OWNER', 'ORG_OWNER']) {
        roles = [role];
        // C6: el rol de confianza lo ve mientras la configuración no esté completa.
        setFiscal(fiscalStatus({ invoicing: { state: 'ACTIVE' }, accounting: { state: 'WIP' } }));
        expect(await childLabels()).withContext(role).toContain('Asistente fiscal');
      }
    });

    describe('el permiso fiscal es del ámbito de la app, no intercambiable', () => {
      const runWizardGuard = (): boolean =>
        TestBed.runInInjectionContext(() => fiscalManagementGuard({} as never, {} as never) as boolean);

      beforeEach(() => {
        owner = false;
        roles = ['admin'];
      });

      it('admin de tienda con solo el permiso fiscal de organización no ve ni abre el asistente; vuelve a Operación fiscal', async () => {
        permissions$.next(['invoicing:write', 'organization:settings:fiscal_status:write']);
        setFiscal(fiscalStatus({}));
        expect(await childLabels()).not.toContain('Asistente fiscal');
        expect(runWizardGuard()).toBe(false);
        expect(navigateByUrl).toHaveBeenCalledWith('/admin/fiscal');
      });

      it('admin de tienda con el permiso fiscal de tienda ve y abre el asistente', async () => {
        permissions$.next(['store:settings:fiscal_status:write']);
        setFiscal(fiscalStatus({}));
        expect(await childLabels()).toContain('Asistente fiscal');
        expect(runWizardGuard()).toBe(true);
      });

      // F6 (R2, R3 · DT-37): the organization panel has no wizard-stage gate,
      // so the other Finanzas entries no longer depend on the stage there; what
      // this case pins is unchanged: only the organization permission opens the
      // wizard in the organization panel.
      it('en el panel de organización vale el permiso de organización y no el de tienda (F6: sin compuerta de etapa)', async () => {
        appType.set('ORG_ADMIN');
        permissions$.next(['store:settings:fiscal_status:write']);
        setFiscal(fiscalStatus({}));
        expect(await childLabels()).not.toContain('Asistente fiscal');
        expect(runWizardGuard()).toBe(false);

        permissions$.next(['organization:settings:fiscal_status:write']);
        setFiscal(fiscalStatus({}));
        expect(await childLabels()).toContain('Asistente fiscal');
        expect(runWizardGuard()).toBe(true);
      });
    });

    describe('solo invoicing:received:read (F3-R2, F3-R5 · S8.3)', () => {
      const shell = invoicingRoutes.find((route) => route.path === '' && route.data?.['moduleTabs']);
      const tabs = (shell?.data?.['moduleTabs'] ?? []) as ModuleTab[];
      const runTabGuard = (url: string) =>
        TestBed.runInInjectionContext(() =>
          moduleTabPermissionGuard({ parent: { data: shell!.data } } as never, { url } as never),
        );

      beforeEach(() => {
        owner = false;
        roles = [];
        permissions$.next(['invoicing:received:read']);
        setUserKeys(['invoicing']);
      });

      it('ve Facturación en cualquier estado, con el buzón y las solicitudes de factura', async () => {
        for (const state of FISCAL_STATES) {
          setFiscal(state.block());
          expect(await childLabels()).withContext(state.name).toEqual(['Facturación']);
        }
        const auth = TestBed.inject(AuthFacade);
        // «Solicitudes de factura» declares no permission: its backend
        // (invoice-data-requests.controller.ts) requires none (P2-1, DT-33).
        expect(tabs.filter((tab) => canOpenModuleTab(tab, auth)).map((tab) => tab.id)).toEqual([
          'received-documents',
          'invoice-data-requests',
        ]);
      });

      it('«Solicitudes de factura» no exige permiso: abre sin invoicing:read, por clic y por URL', () => {
        permissions$.next([]);
        const auth = TestBed.inject(AuthFacade);
        const requests = tabs.find((tab) => tab.id === 'invoice-data-requests')!;
        expect(requests.permission).toBeUndefined();
        expect(canOpenModuleTab(requests, auth)).toBe(true);
        expect(runTabGuard('/admin/invoicing/invoice-data-requests')).toBe(true);
      });

      it('una pestaña sin su permiso lleva a la que sí puede abrir; la suya abre', () => {
        setFiscal(fiscalStatus({}));
        expect(runTabGuard('/admin/invoicing/invoices')).toBe('/admin/invoicing/received-documents' as never);
        expect(runTabGuard('/admin/invoicing/dian-config')).toBe('/admin/invoicing/received-documents' as never);
        expect(runTabGuard('/admin/invoicing/received-documents')).toBe(true);
      });

      it('sin permisos de Facturación, una pestaña cerrada lleva a «Solicitudes de factura»', () => {
        permissions$.next([]);
        expect(runTabGuard('/admin/invoicing/invoices')).toBe('/admin/invoicing/invoice-data-requests' as never);
        expect(navigateByUrl).not.toHaveBeenCalled();
      });

      it('sin ninguna pestaña posible llega a «No tienes acceso a esta sección»', () => {
        permissions$.next([]);
        const closedShell = {
          moduleTitle: 'Facturación',
          moduleTabs: tabs.filter((tab) => tab.permission),
        };
        const result = TestBed.runInInjectionContext(() =>
          moduleTabPermissionGuard(
            { parent: { data: closedShell } } as never,
            { url: '/admin/invoicing/invoices' } as never,
          ),
        );
        expect(result).toBe(false);
        expect(navigateByUrl).toHaveBeenCalledWith('/admin/no-access', { state: { section: 'Facturación' } });
      });

      it('el dueño ve todas las pestañas de Facturación', () => {
        owner = true;
        permissions$.next([]);
        const auth = TestBed.inject(AuthFacade);
        expect(tabs.every((tab) => canOpenModuleTab(tab, auth))).toBe(true);
        expect(tabs.map((tab) => tab.id)).toContain('support-documents');
        expect(tabs.map((tab) => tab.id)).toContain('resolutions');
        expect(tabs.map((tab) => tab.id)).toContain('dian-config');
      });
    });
  });

  describe('URL directa (F3-R2, F3-R3, F3-R8)', () => {
    const FISCAL_URLS = [
      '/admin/taxes',
      '/admin/fiscal',
      '/admin/fiscal/dashboard',
      '/admin/fiscal/wizard',
      '/admin/accounting',
      '/admin/accounting/journal-entries?page=2',
      '/admin/payroll',
      '/admin/invoicing',
      '/admin/invoicing/invoices',
      '/admin/invoicing/resolutions',
      '/admin/invoicing/support-documents',
      '/admin/invoicing/received-documents',
      '/admin/invoicing/dian-config',
      '/admin/invoicing/activation',
    ];

    it('el dueño abre toda URL fiscal en cualquier estado, sin aviso de etapa', async () => {
      for (const state of FISCAL_STATES) {
        setFiscal(state.block());
        for (const url of FISCAL_URLS) {
          expect(service.fiscalStageBlockForUrl(url)).withContext(`${state.name} ${url}`).toBeNull();
          expect(await runGuard(url)).withContext(`${state.name} ${url}`).toBe(true);
        }
      }
      expect(toast.info).not.toHaveBeenCalled();
      expect(navigateByUrl).not.toHaveBeenCalled();
    });

    it('/admin/invoicing/activation responde a la key invoicing, como Facturación', () => {
      expect(service.resolveKeysForRoute('/admin/invoicing/activation')).toEqual(['invoicing']);
    });

    it('un no dueño con las keys fiscales en su panel abre sus URL con las áreas INACTIVE', async () => {
      owner = false;
      roles = [];
      permissions$.next(['invoicing:read', 'store:settings:fiscal_status:write']);
      // `/admin/invoicing/resolutions` answers to its own key (role panel_ui, DT-1).
      setUserKeys([...OWNER_KEYS, 'invoicing_resolutions']);
      setFiscal(fiscalStatus({}));
      for (const url of ['/admin/fiscal', '/admin/taxes', '/admin/accounting', '/admin/payroll', '/admin/invoicing/resolutions', '/admin/fiscal/wizard']) {
        expect(await runGuard(url)).withContext(url).toBe(true);
      }
      expect(toast.info).not.toHaveBeenCalled();
    });

    it('un no dueño con invoicing apagado en su panel no entra a Facturación por URL', async () => {
      owner = false;
      roles = [];
      permissions$.next(['invoicing:write', 'store:settings:fiscal_status:write']);
      setUserKeys(OWNER_KEYS.filter((key) => key !== 'invoicing'));
      setFiscal(ALL_ACTIVE());
      expect(await childLabels()).not.toContain('Facturación');
      expect(await runGuard('/admin/invoicing')).toBe(false);
      expect(await runGuard('/admin/invoicing/activation')).toBe(false);

      setUserKeys(OWNER_KEYS);
      expect(await runGuard('/admin/invoicing')).toBe(true);
    });
  });

  describe('diagnose y Vexi (F3-R10, F3-R11)', () => {
    it('ningún ítem de Finanzas se reporta oculto por área o alcance fiscal en la tienda STORE', () => {
      for (const state of FISCAL_STATES) {
        setFiscal(state.block());
        for (const label of FINANZAS_ORDER) {
          const verdict = service.diagnose(finanzasItem(label));
          // C6: «Asistente fiscal» sale con la configuración completa.
          const hiddenByC6 = label === 'Asistente fiscal' && state.complete === true;
          expect(verdict.visible).withContext(`${state.name} ${label}`).toBe(!hiddenByC6);
          expect(verdict.detail).withContext(`${state.name} ${label}`).not.toContain('aparece cuando');
        }
      }
    });

    // Vexi (vexi-ui-command / vexi-ui-context) asks by catalog key, without the
    // menu tree: `diagnoseModule(key)` builds the item from the catalog, and
    // navigation goes through `applyRouteGate(route, true, 'vexi')`.
    const VEXI_FISCAL_KEYS = ['taxes', 'fiscal_operations', 'invoicing', 'accounting', 'payroll'];

    it('Vexi: diagnoseModule(key) y applyRouteGate abren los módulos fiscales en cualquier estado', () => {
      for (const key of VEXI_FISCAL_KEYS) {
        expect(STORE_MODULE_BY_KEY[key]).withContext(key).toBeDefined();
      }
      for (const state of FISCAL_STATES) {
        setFiscal(state.block());
        for (const key of VEXI_FISCAL_KEYS) {
          const verdict = service.diagnoseModule(key);
          expect(verdict.visible).withContext(`${state.name} ${key}`).toBe(true);
          expect(verdict.detail).withContext(`${state.name} ${key}`).not.toContain('aparece cuando');
          const route = STORE_MODULE_BY_KEY[key].route!;
          expect(service.applyRouteGate(route, true, 'vexi')).withContext(`${state.name} ${route}`).toBe(true);
        }
      }
    });

    it('Vexi: un rol sin la key recibe la causa real de su panel, no la etapa fiscal', () => {
      owner = false;
      roles = [];
      setUserKeys(['pos']);
      setFiscal(fiscalStatus({}));
      for (const key of VEXI_FISCAL_KEYS) {
        const verdict = service.diagnoseModule(key);
        expect(verdict.visible).withContext(key).toBe(false);
        expect(verdict.blockedBy).withContext(key).toBe('user_panel_ui');
        expect(verdict.detail).withContext(key).not.toMatch(/\b(fiscal_area|fiscal_scope|panel_ui|STORE_ADMIN)\b/);
      }
    });

    it('un rol sin la key ve la causa real (su panel), sin ids internos en el texto', () => {
      owner = false;
      roles = [];
      setUserKeys(['pos']);
      setFiscal(fiscalStatus({}));
      for (const label of ['Impuestos de venta', 'Operación fiscal', 'Facturación', 'Contabilidad', 'Nómina']) {
        const verdict = service.diagnose(finanzasItem(label));
        expect(verdict.blockedBy).withContext(label).toBe('user_panel_ui');
        expect(verdict.detail).withContext(label).not.toMatch(/\b(fiscal_area|fiscal_scope|panel_ui|STORE_ADMIN)\b/);
      }
    });
  });

  describe('tienda bajo ORGANIZATION: igual que hoy hasta F3b (F3-R7, DT-32)', () => {
    beforeEach(() => setOrganizationScope('ORGANIZATION', fiscalStatus({})));

    it('el dueño ve solo Cajas y Gastos mientras la organización no completa sus etapas', async () => {
      expect(await childLabels()).toEqual(['Cajas', 'Gastos']);
    });

    it('Impuestos aparece cuando la organización completa esa etapa', async () => {
      setOrganizationScope('ORGANIZATION', fiscalStatus({ invoicing: { state: 'WIP', completed: ['default_taxes'] } }));
      expect(await childLabels()).toEqual(['Cajas', 'Gastos', 'Impuestos de venta']);
    });

    it('el lector con invoicing:received:read conserva «Documentos recibidos»', async () => {
      owner = false;
      roles = [];
      permissions$.next(['invoicing:received:read']);
      setUserKeys(['invoicing']);
      const children = await finanzas();
      expect(children.map((child) => child.label)).toEqual(['Documentos recibidos']);
      expect(children[0].route).toBe('/admin/invoicing/received-documents');
    });

    it('las URL fiscales siguen cerradas, también para el dueño', async () => {
      for (const url of ['/admin/taxes', '/admin/fiscal', '/admin/accounting', '/admin/invoicing/invoices', '/admin/payroll']) {
        expect(service.fiscalStageBlockForUrl(url)).withContext(url).not.toBeNull();
        navigateByUrl.calls.reset();
        expect(await runGuard(url)).withContext(url).toBe(false);
      }
      expect(service.fiscalStageBlockForUrl('/admin/fiscal/wizard')).toBeNull();
    });
  });

  /**
   * F3-R6 (DT-33): no seed role loses a Finanzas entry it sees today. `BEFORE`
   * is what each role saw before F3 in each fiscal state (develop at #1616,
   * same seed presets: users.seed.ts panel_ui, role-panel-defaults.util.ts for
   * fiscal_supervisor, which has no seed user, and permissions-roles.seed.ts);
   * after F3 its list must contain it. The read-only inbox, labelled
   * «Documentos recibidos» before, is the Facturación entry now (step 7).
   *
   * Permissions are the seed role filters evaluated over the seed catalog,
   * narrowed to what the menu and the Facturación tabs read. manager gets
   * `invoicing:*` (except received connections/events/match) through the
   * catch-all branch of `managerPermissions`, admin through `adminPermissions`.
   *
   * Tabs: before F3 the shell showed every tab, but a tab only worked when its
   * backend accepted the role. `beforeTabs` lists the tabs that worked; after
   * F3 the role must still see them wherever it sees Facturación.
   */
  describe('diferencial por rol del seed (antes ⊆ después)', () => {
    const SEED_INVOICING_PERMISSIONS = [
      'store:settings:fiscal_status:read', 'store:settings:fiscal_status:write',
      'organization:settings:fiscal_status:read', 'organization:settings:fiscal_status:write',
      'invoicing:read', 'invoicing:write', 'invoicing:delete',
      'invoicing:received:read', 'invoicing:received:import', 'invoicing:received:review',
      'invoicing:profiles:read', 'invoicing:profiles:write', 'invoicing:profiles:delete',
      'invoicing:profiles:set_default',
    ];
    /** permissions-roles.seed.ts `fiscalSupervisorPermissions`, complete (23). */
    const FISCAL_SUPERVISOR_PERMISSIONS = [
      'invoicing:received:read',
      'organization:invoicing:read', 'organization:invoicing:resolutions:read',
      'organization:invoicing:received:read', 'organization:fiscal:supervise',
      'organization:withholding:read',
      'organization:payroll:read', 'organization:payroll:settings:read', 'organization:payroll:reports:read',
      'store:fiscal:dashboard:read', 'store:fiscal:obligations:read', 'store:fiscal:declarations:read',
      'store:fiscal:close:read', 'store:fiscal:evidence:read', 'store:fiscal:history:read',
      'store:fiscal:rules:read',
      'organization:fiscal:dashboard:read', 'organization:fiscal:obligations:read',
      'organization:fiscal:declarations:read', 'organization:fiscal:close:read',
      'organization:fiscal:evidence:read', 'organization:fiscal:history:read',
      'organization:fiscal:rules:read',
    ];
    /** role-panel-defaults.util.ts `STORE_ADMIN.fiscal_supervisor`. */
    const FISCAL_SUPERVISOR_KEYS = [
      'invoicing', 'invoicing_invoices', 'invoicing_resolutions', 'invoicing_dian_config',
      'accounting', 'accounting_journal_entries', 'accounting_fiscal_periods', 'accounting_chart_of_accounts',
      'accounting_account_mappings', 'accounting_flows_dashboard', 'accounting_withholding_tax',
      'accounting_exogenous', 'cartera_dashboard', 'cartera_receivables', 'cartera_payables', 'cartera_aging',
      'payroll', 'payroll_employees', 'payroll_runs', 'payroll_settlements', 'payroll_novelties',
      'payroll_pila', 'payroll_advances', 'payroll_settings', 'taxes', 'taxes_ica',
      'fiscal_operations', 'fiscal_dashboard', 'fiscal_obligations', 'fiscal_declarations', 'fiscal_close',
      'fiscal_audit', 'fiscal_evidence', 'fiscal_history', 'fiscal_rules', 'reports',
      'help', 'help_support', 'help_center', 'help_videos',
    ];
    const ALL_TABS = [
      'invoices', 'received-documents', 'support-documents', 'invoice-data-requests',
      'resolutions', 'profiles', 'dian-config',
    ];
    const SEED_STORE_KEYS = [
      'dashboard', 'pos', 'products', 'ecommerce', 'orders', 'orders_sales', 'orders_purchase_orders',
      'inventory', 'customers', 'marketing', 'analytics', 'settings', 'settings_general',
    ];
    type RoleFixture = {
      role: string;
      owner: boolean;
      keys: string[];
      permissions: string[];
      before: Record<'null' | 'inactive' | 'invoicing' | 'active', string[]>;
      /** Facturación tabs that worked before F3 (its backend accepted the role). */
      beforeTabs?: string[];
      /** Exact Finanzas list after F3, in every state (only where asserted). */
      after?: string[];
      /** Exact Facturación tabs after F3 (only where asserted). */
      afterTabs?: string[];
    };
    const SETUP = ['Asistente fiscal', 'Activar facturación electrónica'];
    const ROLES: RoleFixture[] = [
      {
        role: 'owner',
        owner: true,
        keys: OWNER_KEYS,
        permissions: [],
        before: {
          null: ['Gastos', ...SETUP],
          inactive: ['Gastos', ...SETUP],
          invoicing: ['Gastos', 'Impuestos de venta', 'Operación fiscal', 'Facturación'],
          active: ['Gastos', 'Impuestos de venta', 'Operación fiscal', 'Facturación', 'Contabilidad', 'Nómina'],
        },
      },
      {
        role: 'admin',
        owner: false,
        keys: SEED_STORE_KEYS,
        permissions: SEED_INVOICING_PERMISSIONS,
        before: { null: ['Asistente fiscal'], inactive: ['Asistente fiscal'], invoicing: [], active: [] },
        beforeTabs: ALL_TABS,
      },
      {
        role: 'manager',
        owner: false,
        keys: SEED_STORE_KEYS,
        permissions: SEED_INVOICING_PERMISSIONS,
        before: { null: ['Asistente fiscal'], inactive: ['Asistente fiscal'], invoicing: [], active: [] },
        beforeTabs: ALL_TABS,
      },
      {
        // The seed role F3 changes the most: every fiscal key in its panel
        // and no `invoicing:read`. Before, the inactive-area filter left it the
        // read-only inbox only; now it sees its modules in every state.
        role: 'fiscal_supervisor',
        owner: false,
        keys: FISCAL_SUPERVISOR_KEYS,
        permissions: FISCAL_SUPERVISOR_PERMISSIONS,
        before: {
          null: ['Documentos recibidos'],
          inactive: ['Documentos recibidos'],
          invoicing: ['Impuestos de venta', 'Operación fiscal', 'Facturación'],
          active: ['Impuestos de venta', 'Operación fiscal', 'Facturación', 'Contabilidad', 'Nómina'],
        },
        beforeTabs: ['received-documents', 'invoice-data-requests'],
        after: ['Impuestos de venta', 'Operación fiscal', 'Facturación', 'Contabilidad', 'Cartera', 'Nómina'],
        // The tabs whose backend asks for `invoicing:read` would answer 403.
        afterTabs: ['received-documents', 'invoice-data-requests'],
      },
      {
        role: 'supervisor',
        owner: false,
        keys: ['dashboard', 'pos', 'products', 'orders', 'orders_sales', 'inventory', 'customers', 'settings'],
        permissions: [],
        before: { null: [], inactive: [], invoicing: [], active: [] },
      },
      {
        role: 'employee',
        owner: false,
        keys: ['pos', 'products', 'orders', 'orders_sales', 'customers', 'restaurant_ops_tables'],
        permissions: [],
        before: { null: [], inactive: [], invoicing: [], active: [] },
      },
      {
        role: 'lector de documentos recibidos',
        owner: false,
        keys: ['invoicing'],
        permissions: ['invoicing:received:read'],
        before: {
          null: ['Documentos recibidos'],
          inactive: ['Documentos recibidos'],
          invoicing: ['Facturación'],
          active: ['Facturación'],
        },
        beforeTabs: ['received-documents', 'invoice-data-requests'],
      },
    ];
    const invoicingShell = invoicingRoutes.find((route) => route.path === '' && route.data?.['moduleTabs']);
    const invoicingTabs = (invoicingShell?.data?.['moduleTabs'] ?? []) as ModuleTab[];
    const STATES: Array<[keyof RoleFixture['before'], () => FiscalStatusBlock | null]> = [
      ['null', () => null],
      ['inactive', () => fiscalStatus({})],
      ['invoicing', () => fiscalStatus({ invoicing: { state: 'ACTIVE' } })],
      ['active', ALL_ACTIVE],
    ];

    for (const fixture of ROLES) {
      it(`${fixture.role}: no pierde ningún ítem de Finanzas`, async () => {
        owner = fixture.owner;
        roles = [fixture.role];
        permissions$.next(fixture.permissions);
        setUserKeys(fixture.keys);
        for (const [name, block] of STATES) {
          setFiscal(block());
          const after = await childLabels();
          // Same surfaces under the F3 names: the setup entry «Activar
          // facturación electrónica» and the read-only «Documentos recibidos»
          // are reached through Facturación now (its alias and its tabs).
          const renamed: Record<string, string> = {
            'Activar facturación electrónica': 'Facturación',
            'Documentos recibidos': 'Facturación',
          };
          const expected = fixture.before[name].map((label) => renamed[label] ?? label);
          for (const label of expected) {
            expect(after).withContext(`${fixture.role} · ${name}`).toContain(label);
          }
          if (fixture.after) {
            expect(after).withContext(`${fixture.role} · ${name}`).toEqual(fixture.after);
          }
          // Facturación tabs: wherever the role sees Facturación, every tab
          // that worked before is still there, by click and by URL.
          if (after.includes('Facturación') && fixture.beforeTabs) {
            const auth = TestBed.inject(AuthFacade);
            const visibleTabs = invoicingTabs.filter((tab) => canOpenModuleTab(tab, auth)).map((tab) => tab.id);
            for (const tab of fixture.beforeTabs) {
              expect(visibleTabs).withContext(`${fixture.role} · ${name} · pestaña ${tab}`).toContain(tab);
            }
            if (fixture.afterTabs) {
              expect(visibleTabs).withContext(`${fixture.role} · ${name} · pestañas`).toEqual(fixture.afterTabs);
            }
          }
        }
      });
    }
  });
});

describe('Administración (flujos-documental S6): entradas del sidebar', () => {
  it('Flujos y Documentos son grupos de primer nivel con su key, su icono y sus hijos (P5.7)', () => {
    const flows = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Flujos');
    const documents = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Documentos');
    expect(flows).toEqual(jasmine.objectContaining({ panelUiKey: 'flows', icon: 'git-branch' }));
    expect(documents).toEqual(
      jasmine.objectContaining({ panelUiKey: 'documents', icon: 'folder-open' }),
    );
    // Parents are groups: navigation lives in each child.
    expect(flows?.route).toBeUndefined();
    expect(documents?.route).toBeUndefined();
    // P7: + Uso del plan, Auditoría, Exportación y Ayuda.
    expect(flows?.children?.length).toBe(12);
    expect(flows?.children?.map((child) => child.route)).toEqual(
      jasmine.arrayContaining([
        '/admin/workflows/usage',
        '/admin/workflows/audit',
        '/admin/workflows/exports',
        '/admin/workflows/help',
      ]),
    );
    expect(documents?.children?.length).toBe(6);
    expect(flows?.children?.map((child) => child.route)).toContain('/admin/workflows');
    expect(documents?.children?.map((child) => child.route)).toContain('/admin/documents');
  });
});

describe('Órdenes: Agenda reúne Reservas, Pedidos programados y Equipo de Servicio (agenda-unificada F1)', () => {
  const orders = () => STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Órdenes');

  it('una sola entrada «Agenda»; ni «Programación» ni «Equipo de Servicio» quedan sueltas', () => {
    const children = orders()?.children ?? [];
    const labels = children.map((child) => child.label);
    const routes = children.map((child) => child.route);
    expect(labels.filter((label) => label === 'Agenda').length).toBe(1);
    for (const gone of ['Programación', 'Equipo de Servicio', 'Reservas', 'Pedidos programados']) {
      expect(labels).withContext(gone).not.toContain(gone);
    }
    for (const gone of ['/admin/orders/scheduling', '/admin/reservations/schedules', '/admin/reservations', '/admin/scheduled-orders']) {
      expect(routes).withContext(gone).not.toContain(gone);
    }
    expect(children.find((child) => child.label === 'Agenda')).toEqual(
      jasmine.objectContaining({
        route: '/admin/orders/agenda',
        panelUiAnyOf: ['orders_reservations', 'orders_scheduled'],
      }),
    );
  });

  it('conserva «Solicitudes de pago» y «Estaciones de Servicio»', () => {
    const routes = orders()?.children?.map((child) => child.route) ?? [];
    expect(routes).toContain('/admin/reservations/payment-requests');
    expect(routes).toContain('/admin/services/stations');
  });
});
