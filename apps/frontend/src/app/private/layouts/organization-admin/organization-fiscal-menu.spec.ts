import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { Route, Router } from '@angular/router';
import { BehaviorSubject, firstValueFrom, of, take } from 'rxjs';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';

import { ORG_FISCAL_MENU_CHILDREN } from './organization-admin-layout.component';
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
import { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import { orgAdminRoutes } from '../../../routes/private/org_admin.routes';
import {
  resolveFiscalScope,
  type FiscalArea,
  type FiscalStatusBlock,
  type FiscalStatusState,
} from '../../../core/models/fiscal-status.model';

/**
 * F6 · Panel de la organización (odd/tasks/fiscales-F6-panel-organizacion.md).
 *
 * Runs the organization «Fiscal» group through the real `MenuFilterService`
 * and the real auth selectors (ORG_ADMIN), and compares it with the group as it
 * was before F6 (literal copy below) for every seed role that reaches the
 * organization panel (DT-33: después ⊇ antes).
 */

const F6_LABELS = [
  'Operación fiscal',
  'Facturación',
  'Impuestos de venta',
  'Contabilidad',
  'Cartera',
  'Nómina',
  'Asistente fiscal',
];

/** The org «Fiscal» children before F6 (organization-admin-layout @ develop 8805c8e09). */
const BEFORE_F6_CHILDREN: MenuItem[] = [
  {
    label: 'Operación fiscal',
    icon: 'clipboard-list',
    route: '/admin/fiscal',
    panelUiKey: 'fiscal_operations',
    panelUiOptOut: true,
    requiredFiscalScope: 'ORGANIZATION',
  },
  {
    label: 'Activar facturación electrónica',
    icon: 'zap',
    route: '/admin/invoicing/activation',
    panelUiKey: 'invoicing',
    panelUiOptOut: true,
    requiredFiscalScope: 'ORGANIZATION',
    hiddenWhenFiscalAreaActive: 'invoicing',
  },
  {
    label: 'Facturación',
    icon: 'receipt',
    route: '/admin/invoicing',
    panelUiKey: 'invoicing',
    panelUiOptOut: true,
    requiredFiscalScope: 'ORGANIZATION',
    requiresFiscalArea: 'invoicing',
    fiscalReadFallback: {
      permission: 'organization:invoicing:received:read',
      route: '/admin/invoicing/received-documents',
    },
  },
  {
    label: 'Contabilidad',
    icon: 'book-open',
    route: '/admin/accounting',
    panelUiKey: 'accounting',
    panelUiOptOut: true,
    requiredFiscalScope: 'ORGANIZATION',
    requiresFiscalArea: 'accounting',
  },
  {
    label: 'Nómina',
    icon: 'banknote',
    route: '/admin/payroll',
    panelUiKey: 'payroll',
    panelUiOptOut: true,
    requiredFiscalScope: 'ORGANIZATION',
    requiresFiscalArea: 'payroll',
  },
];

/**
 * Entries of the old group that now live inside «Facturación»:
 * - «Activar facturación electrónica»: same equivalence F3 applied in the
 *   store; its URL answers to the `invoicing` key, now always reachable from
 *   «Facturación» (and the wizard, DT-86).
 * - «Documentos recibidos»: the old read fallback relabeled «Facturación» to
 *   its received-documents route, which is the «Buzón de facturas» tab of
 *   «Facturación».
 */
const REPLACED_BY: Record<string, string> = {
  'Activar facturación electrónica': 'Facturación',
  'Documentos recibidos': 'Facturación',
};

/** Every exact `organization:*` permission the fiscal entries read (seed names). */
const ORG_FISCAL_PERMISSIONS = [
  'organization:fiscal:dashboard:read',
  'organization:fiscal:supervise',
  'organization:fiscal:obligations:read',
  'organization:fiscal:declarations:read',
  'organization:fiscal:close:read',
  'organization:fiscal:evidence:read',
  'organization:fiscal:history:read',
  'organization:fiscal:rules:read',
  'organization:invoicing:read',
  'organization:invoicing:resolutions:read',
  'organization:invoicing:dian:read',
  'organization:invoicing:received:read',
  'organization:taxes:read',
  'organization:accounting:chart_of_accounts:read',
  'organization:accounting:journal_entries:read',
  'organization:accounting:fiscal_periods:read',
  'organization:accounting:account_mappings:read',
  'organization:accounts_receivable:read',
  'organization:accounts_payable:read',
  'organization:payroll:read',
  'organization:payroll:settings:read',
  'organization:payroll:reports:read',
  'organization:settings:fiscal_status:write',
];

/** permissions-roles.seed.ts `fiscalSupervisorPermissions` (23, exact). */
const FISCAL_SUPERVISOR_PERMISSIONS = [
  'organization:invoicing:read',
  'organization:invoicing:resolutions:read',
  'organization:invoicing:received:read',
  'organization:fiscal:supervise',
  'organization:fiscal:dashboard:read',
  'organization:fiscal:obligations:read',
  'organization:fiscal:declarations:read',
  'organization:fiscal:close:read',
  'organization:fiscal:evidence:read',
  'organization:fiscal:history:read',
  'organization:fiscal:rules:read',
  'store:fiscal:dashboard:read',
  'store:fiscal:obligations:read',
  'store:fiscal:declarations:read',
  'store:fiscal:close:read',
  'store:fiscal:evidence:read',
  'store:fiscal:history:read',
  'store:fiscal:rules:read',
  'invoicing:received:read',
  'organization:withholding:read',
  'organization:payroll:read',
  'organization:payroll:settings:read',
  'organization:payroll:reports:read',
];

/** role-panel-defaults.util.ts `ORG_ADMIN.fiscal_supervisor`. */
const FISCAL_SUPERVISOR_KEYS = [
  'dashboard',
  'accounting',
  'payroll',
  'fiscal_operations',
  'fiscal_dashboard',
  'fiscal_obligations',
  'fiscal_declarations',
  'fiscal_close',
  'fiscal_audit',
  'fiscal_evidence',
  'fiscal_history',
  'fiscal_rules',
  'reports',
];

/** default-panel-ui.service.ts ORG_ADMIN keys relevant to the fiscal group. */
const OWNER_KEYS = ['dashboard', 'invoicing', 'accounting', 'cartera_dashboard', 'payroll', 'fiscal_operations', 'taxes', 'settings'];

interface RoleCase {
  name: string;
  owner: boolean;
  roles: string[];
  permissions: string[];
  keys: string[];
}

const ROLES: RoleCase[] = [
  { name: 'owner', owner: true, roles: ['owner'], permissions: ORG_FISCAL_PERMISSIONS, keys: OWNER_KEYS },
  {
    name: 'super_admin',
    owner: false,
    roles: ['super_admin'],
    permissions: ORG_FISCAL_PERMISSIONS,
    keys: OWNER_KEYS,
  },
  {
    name: 'fiscal_supervisor',
    owner: false,
    roles: ['fiscal_supervisor'],
    permissions: FISCAL_SUPERVISOR_PERMISSIONS,
    keys: FISCAL_SUPERVISOR_KEYS,
  },
];

function fiscalStatus(seed: Partial<Record<FiscalArea, FiscalStatusState>>): FiscalStatusBlock {
  const area = (state: FiscalStatusState = 'INACTIVE') => ({
    state,
    wizard: {
      selected_areas: [],
      step_sequence: [],
      current_step: null,
      completed_steps: [],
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

const STATES: ReadonlyArray<{ name: string; block: () => FiscalStatusBlock | null }> = [
  { name: 'sin fiscal_status', block: () => null },
  { name: 'áreas INACTIVE', block: () => fiscalStatus({}) },
  { name: 'solo facturación activa', block: () => fiscalStatus({ invoicing: 'ACTIVE' }) },
  {
    name: 'todo activo',
    block: () => fiscalStatus({ invoicing: 'ACTIVE', accounting: 'LOCKED', payroll: 'ACTIVE' }),
  },
];

type Scope = 'STORE' | 'ORGANIZATION';

describe('ORG_ADMIN «Fiscal» — panel de la organización (F6)', () => {
  let service: MenuFilterService;
  let visibleModules$: BehaviorSubject<string[]>;
  let activeAreas$: BehaviorSubject<FiscalArea[]>;
  let permissions$: BehaviorSubject<string[]>;
  let rawPanelUi$: BehaviorSubject<Record<string, boolean>>;
  let organization$: BehaviorSubject<{ operating_scope: string; fiscal_scope: string }>;
  let owner: boolean;
  let roles: string[];
  let userKeys: string[];
  let orgStatus: FiscalStatusBlock | null;
  let httpMock: HttpTestingController;
  const activeAreas = signal<FiscalArea[]>([]);
  const status = signal<FiscalStatusBlock | null>(null);
  const rawPanelUi = signal<Record<string, boolean>>({});
  const fiscalScope = signal<Scope>('ORGANIZATION');
  const selectedAppType = signal<string | null>('ORG_ADMIN');
  const operatingScope = signal<Scope>('ORGANIZATION');
  const gate = {
    mode: signal<'audit' | 'enforce'>('audit'),
    industries: signal<string[] | null>(null),
    orgPanelUi: signal<Record<string, boolean> | null>(null),
    currentPlan: signal<unknown>(null),
    report: jasmine.createSpy('report'),
    currentApp: () => 'ORG_ADMIN' as const,
    ensureLoaded: () => Promise.resolve(),
  };

  const rootState = () =>
    ({
      auth: {
        user: {
          organizations: {
            ...organization$.value,
            organization_settings: { settings: { fiscal_status: orgStatus } },
          },
        },
        user_settings: {
          app_type: 'ORG_ADMIN',
          config: {
            panel_ui: { ORG_ADMIN: Object.fromEntries(userKeys.map((key) => [key, true])) },
          },
        },
        store_settings: {},
      },
    }) as never;

  const publish = () => {
    const root = rootState();
    const raw = selectCurrentAppPanelUi(root) as Record<string, boolean>;
    const active = selectActiveFiscalAreas(root) as FiscalArea[];
    rawPanelUi.set(raw);
    rawPanelUi$.next(raw);
    status.set(selectFiscalStatus(root));
    activeAreas.set(active);
    activeAreas$.next(active);
    fiscalScope.set(resolveFiscalScope(organization$.value));
    operatingScope.set(organization$.value.operating_scope === 'ORGANIZATION' ? 'ORGANIZATION' : 'STORE');
    visibleModules$.next(selectVisibleModules(root));
  };

  const setRole = (role: RoleCase) => {
    owner = role.owner;
    roles = role.roles;
    userKeys = role.keys;
    permissions$.next(role.permissions);
    publish();
  };

  const setOrg = (scope: Scope, block: FiscalStatusBlock | null) => {
    organization$.next({ operating_scope: scope, fiscal_scope: scope });
    orgStatus = block;
    publish();
  };

  beforeEach(() => {
    visibleModules$ = new BehaviorSubject<string[]>([]);
    activeAreas$ = new BehaviorSubject<FiscalArea[]>([]);
    permissions$ = new BehaviorSubject<string[]>([]);
    rawPanelUi$ = new BehaviorSubject<Record<string, boolean>>({});
    organization$ = new BehaviorSubject({ operating_scope: 'ORGANIZATION', fiscal_scope: 'ORGANIZATION' });
    owner = true;
    roles = ['owner'];
    userKeys = OWNER_KEYS;
    orgStatus = null;
    selectedAppType.set('ORG_ADMIN');
    publish();
    const authFacade = {
      getVisibleModules$: () => visibleModules$.asObservable(),
      userStoreType$: of('physical'),
      userIndustries$: of(['retail']),
      storeSettings$: of({}),
      userOrganization$: organization$.asObservable(),
      activeFiscalAreas$: activeAreas$.asObservable(),
      currentAppPanelUi$: rawPanelUi$.asObservable(),
      userPermissions$: permissions$.asObservable(),
      fiscalScope,
      operatingScope,
      activeFiscalAreas: activeAreas,
      fiscalStatus: status,
      storeSettings: signal({}),
      userIndustries: signal(['retail']),
      userStoreType: signal<string | null>('physical'),
      currentAppPanelUi: rawPanelUi,
      selectedAppType,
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
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['info', 'warning', 'error']) },
        { provide: IndustryPaywallService, useValue: jasmine.createSpyObj('IndustryPaywallService', ['show']) },
        { provide: Router, useValue: { navigateByUrl: () => Promise.resolve(true), navigated: false } },
        provideHttpClient(),
        provideHttpClientTesting(),
      ],
    });
    service = TestBed.inject(MenuFilterService);
    httpMock = TestBed.inject(HttpTestingController);
  });

  const fiscalLabels = async (children: MenuItem[]): Promise<string[]> => {
    const tree: MenuItem[] = [{ label: 'Fiscal', icon: 'landmark', children: [...children] }];
    const result = await firstValueFrom(service.filterMenuItems(tree).pipe(take(1)));
    return (result.find((item) => item.label === 'Fiscal')?.children ?? []).map((item) => item.label);
  };

  it('F6-R1: ORGANIZATION + áreas INACTIVE → los 7 ítems, sin candados, en este orden', async () => {
    setOrg('ORGANIZATION', fiscalStatus({}));
    expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).toEqual(F6_LABELS);
  });

  it('F6-R1: ningún ítem lleva compuertas de alcance, área, etapa ni respaldo de lectura', () => {
    expect(ORG_FISCAL_MENU_CHILDREN.map((item) => item.label)).toEqual(F6_LABELS);
    for (const item of ORG_FISCAL_MENU_CHILDREN) {
      expect(item.requiredFiscalScope).withContext(item.label).toBeUndefined();
      expect(item.requiresFiscalArea).withContext(item.label).toBeUndefined();
      expect(item.hiddenWhenFiscalAreaActive).withContext(item.label).toBeUndefined();
      expect(item.fiscalReadFallback).withContext(item.label).toBeUndefined();
    }
    expect(ORG_FISCAL_MENU_CHILDREN.map((item) => item.route)).toEqual([
      '/admin/fiscal',
      '/admin/invoicing',
      '/admin/taxes',
      '/admin/accounting',
      '/admin/cartera',
      '/admin/payroll',
      '/admin/fiscal/wizard',
    ]);
  });

  it('F6-R1/F6-R2 + C6: el owner ve los 7 en cualquier estado del asistente (con la configuración completa, sin «Asistente fiscal»), en ORGANIZATION y en STORE', async () => {
    const complete = (name: string) => name === 'todo activo' || name === 'solo facturación activa';
    for (const state of STATES) {
      // ORGANIZATION: manda el estado fiscal de la organización.
      setOrg('ORGANIZATION', state.block());
      expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN))
        .withContext(`ORGANIZATION · ${state.name}`)
        .toEqual(complete(state.name) ? F6_LABELS.filter((label) => label !== 'Asistente fiscal') : F6_LABELS);
    }
    // ORGANIZATION nunca pide el estado por tienda.
    httpMock.expectNone((req) => req.url.endsWith('/organization/settings/fiscal-status'));
    for (const state of STATES) {
      // STORE, mientras no llega el estado de las tiendas: no se pinta (H6: no aparece y desaparece).
      setOrg('STORE', state.block());
      expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN))
        .withContext(`STORE · ${state.name}`)
        .toEqual(F6_LABELS.filter((label) => label !== 'Asistente fiscal'));
    }
  });

  describe('C6 (H8): «Asistente fiscal» en la organización con alcance STORE', () => {
    const COMPLETE = () => fiscalStatus({ invoicing: 'ACTIVE', accounting: 'LOCKED', payroll: 'ACTIVE' });
    const storeStatuses = (...blocks: FiscalStatusBlock[]) => ({
      success: true,
      data: {
        organization_id: 1,
        store_id: null,
        fiscal_scope: 'STORE',
        fiscal_status: fiscalStatus({}),
        store_statuses: blocks.map((block, index) => ({ store_id: index + 1, store_name: `Tienda ${index + 1}`, fiscal_status: block })),
      },
    });
    const statusRequest = () =>
      httpMock.expectOne((req) => req.method === 'GET' && req.url.endsWith('/organization/settings/fiscal-status'));

    afterEach(() => httpMock.verify());

    it('todas las tiendas con la configuración completa → sale del menú', async () => {
      setOrg('STORE', COMPLETE());
      // H6: while the statuses are unknown the entry is not painted (no appear-then-vanish).
      expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).not.toContain('Asistente fiscal');
      statusRequest().flush(storeStatuses(COMPLETE(), fiscalStatus({ invoicing: 'ACTIVE' })));
      expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).toEqual(F6_LABELS.filter((label) => label !== 'Asistente fiscal'));
    });

    it('una tienda incompleta (INACTIVE o WIP) → sigue en el menú', async () => {
      setOrg('STORE', COMPLETE());
      await fiscalLabels(ORG_FISCAL_MENU_CHILDREN);
      statusRequest().flush(storeStatuses(COMPLETE(), fiscalStatus({ invoicing: 'ACTIVE', accounting: 'WIP' })));
      expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).toEqual(F6_LABELS);
    });

    it('sin tiendas activas → sigue en el menú', async () => {
      setOrg('STORE', null);
      await fiscalLabels(ORG_FISCAL_MENU_CHILDREN);
      statusRequest().flush(storeStatuses());
      expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).toEqual(F6_LABELS);
    });

    it('la lectura falla → sigue en el menú y no reintenta en bucle', async () => {
      setOrg('STORE', null);
      await fiscalLabels(ORG_FISCAL_MENU_CHILDREN);
      statusRequest().flush({ message: 'boom' }, { status: 500, statusText: 'Server Error' });
      expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).toEqual(F6_LABELS);
      httpMock.expectNone((req) => req.url.endsWith('/organization/settings/fiscal-status'));
    });

    it('el menú abierto se actualiza solo cuando llega el estado de las tiendas', async () => {
      setOrg('STORE', null);
      const emissions: string[][] = [];
      const tree: MenuItem[] = [{ label: 'Fiscal', icon: 'landmark', children: [...ORG_FISCAL_MENU_CHILDREN] }];
      const sub = service.filterMenuItems(tree).subscribe((items) =>
        emissions.push((items.find((item) => item.label === 'Fiscal')?.children ?? []).map((item) => item.label)),
      );
      TestBed.tick();
      expect(emissions.at(-1)).not.toContain('Asistente fiscal');
      statusRequest().flush(storeStatuses(COMPLETE(), fiscalStatus({ invoicing: 'ACTIVE', accounting: 'WIP' })));
      TestBed.tick();
      expect(emissions.at(-1)).toContain('Asistente fiscal');
      sub.unsubscribe();
    });

    it('un rol sin lectura del estado fiscal de la organización no dispara la lectura', async () => {
      setOrg('STORE', null);
      setRole({ name: 'gestor', owner: false, roles: ['employee'], permissions: ['organization:settings:fiscal_status:write'], keys: [] });
      expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).toEqual(['Asistente fiscal']);
      httpMock.expectNone((req) => req.url.endsWith('/organization/settings/fiscal-status'));
    });

    it('panel de tienda (STORE_ADMIN): sigue leyendo el estado de la propia tienda, sin pedir el de la organización', async () => {
      selectedAppType.set('STORE_ADMIN');
      setOrg('STORE', null);
      status.set(COMPLETE());
      expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).not.toContain('Asistente fiscal');
      httpMock.expectNone((req) => req.url.endsWith('/organization/settings/fiscal-status'));
    });
  });

  it('C6: «Asistente fiscal» lleva hiddenWhenFiscalSetupComplete y sigue en /admin/fiscal/wizard', () => {
    const wizard = ORG_FISCAL_MENU_CHILDREN.find((item) => item.label === 'Asistente fiscal');
    expect(wizard?.route).toBe('/admin/fiscal/wizard');
    expect(wizard?.hiddenWhenFiscalSetupComplete).toBe(true);
    expect(wizard?.hiddenWhenFiscalAreaActive).toBeUndefined();
  });

  it('F6-R3: «Asistente fiscal» solo para quien gestiona lo fiscal (owner, rol de confianza o permiso exacto)', async () => {
    setOrg('ORGANIZATION', fiscalStatus({}));
    setRole({ name: 'gestor', owner: false, roles: ['employee'], permissions: ['organization:settings:fiscal_status:write'], keys: [] });
    expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).toEqual(['Asistente fiscal']);
    setRole(ROLES[2]); // fiscal_supervisor: lee, no gestiona
    expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).not.toContain('Asistente fiscal');
  });

  it('F6-R10: un usuario de la organización sin permisos fiscales no ve ningún ítem fiscal', async () => {
    for (const scope of ['ORGANIZATION', 'STORE'] as const) {
      for (const state of STATES) {
        setOrg(scope, state.block());
        setRole({
          name: 'sin permisos fiscales',
          owner: false,
          roles: ['employee'],
          permissions: ['organization:users:read', 'organization:stores:read'],
          keys: ['dashboard', 'users', 'stores'],
        });
        expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN))
          .withContext(`${scope} · ${state.name}`)
          .toEqual([]);
      }
    }
  });

  it('F6-R10 (DT-33): ningún rol del seed pierde un ítem que hoy ve (después ⊇ antes)', async () => {
    for (const role of ROLES) {
      for (const scope of ['ORGANIZATION', 'STORE'] as const) {
        for (const state of STATES) {
          setOrg(scope, state.block());
          setRole(role);
          const before = (await fiscalLabels(BEFORE_F6_CHILDREN)).map((label) => REPLACED_BY[label] ?? label);
          const after = await fiscalLabels(ORG_FISCAL_MENU_CHILDREN);
          for (const label of before) {
            expect(after).withContext(`${role.name} · ${scope} · ${state.name}`).toContain(label);
          }
        }
      }
    }
  });

  it('F6-R10: fiscal_supervisor conserva Contabilidad por su panel_ui aunque no tenga permisos contables (DT-33)', async () => {
    setOrg('ORGANIZATION', fiscalStatus({ invoicing: 'ACTIVE', accounting: 'LOCKED', payroll: 'ACTIVE' }));
    setRole(ROLES[2]);
    expect(await fiscalLabels(ORG_FISCAL_MENU_CHILDREN)).toEqual([
      'Operación fiscal',
      'Facturación',
      'Contabilidad',
      'Nómina',
    ]);
  });

  it('QUI-1113: Cartera es un módulo propio del grupo Fiscal con las claves cartera_* y permisos de CxC/CxP', () => {
    const cartera = ORG_FISCAL_MENU_CHILDREN.find((item) => item.label === 'Cartera');
    expect(cartera?.route).toBe('/admin/cartera');
    expect(cartera?.panelUiKey).toBe('cartera_dashboard');
    expect(cartera?.permissionAnyOf).toEqual([
      'organization:accounts_receivable:read',
      'organization:accounts_payable:read',
    ]);
  });

  it('QUI-1113: los enlaces viejos de accounting/cartera redirigen a /admin/cartera', async () => {
    const adminChildren = orgAdminRoutes.find((route) => route.path === 'admin')?.children ?? [];
    const accounting = adminChildren.find((route) => route.path === 'accounting');
    const children = (await accounting?.loadChildren?.()) as Route[];
    const root = children.find((route) => route.path === '')?.children ?? [];
    expect(root.find((r) => r.path === 'cartera')?.redirectTo).toBe('/admin/cartera');
    expect(root.find((r) => r.path === 'cartera/:child')?.redirectTo).toBe('/admin/cartera/:child');
    expect(root.some((r) => r.path === 'cartera' && r.children)).toBeFalse();
  });

  it('F6-R9 (R10 · DT-58): el panel de la organización no ofrece Vex fiscal (ni menú ni ruta)', () => {
    const labels = ORG_FISCAL_MENU_CHILDREN.map((item) => `${item.label} ${item.route ?? ''}`.toLowerCase());
    expect(labels.some((text) => text.includes('vex'))).toBeFalse();
    const adminChildren = orgAdminRoutes.find((route) => route.path === 'admin')?.children ?? [];
    const paths = adminChildren.map((route) => route.path ?? '');
    expect(paths.some((path) => /vex|ai-chat|agent/.test(path))).toBeFalse();
  });

  it('F6-R4/F6-R8: /admin/taxes existe en la organización con el proveedor de API de la organización', () => {
    const adminChildren = orgAdminRoutes.find((route) => route.path === 'admin')?.children ?? [];
    const taxes = adminChildren.find((route) => route.path === 'taxes');
    expect(taxes).toBeDefined();
    expect(taxes?.loadComponent).toBeDefined();
    const config = (taxes?.providers ?? []).find(
      (provider) => (provider as { useValue?: { basePath?: string } }).useValue?.basePath,
    ) as { useValue: { basePath: string; readOnly: boolean } } | undefined;
    // F7-R18: since F7 the organization writes tax categories.
    expect(config?.useValue).toEqual(
      jasmine.objectContaining({ basePath: '/organization/taxes', readOnly: false }),
    );
  });
});
