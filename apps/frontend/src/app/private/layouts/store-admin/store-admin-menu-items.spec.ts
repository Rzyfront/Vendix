import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { Router } from '@angular/router';
import { BehaviorSubject, firstValueFrom, of, take } from 'rxjs';
import { STORE_ADMIN_MENU_ITEMS } from './store-admin-menu-items';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { FISCAL_AREA_PANEL_UI_MAP } from '../../../core/store/auth/auth.selectors';
import { AccessGateService } from '../../../core/services/access-gate.service';
import { SubscriptionAccessService } from '../../../core/services/subscription-access.service';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { IndustryPaywallService } from '../../../core/services/industry-paywall.service';
import { panelUiGuard } from '../../../core/guards/panel-ui.guard';
import { fiscalManagementGuard } from '../../../core/guards/fiscal-management.guard';
import { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import type {
  FiscalArea,
  FiscalStatusBlock,
  FiscalStatusState,
  FiscalWizardStepId,
} from '../../../core/models/fiscal-status.model';

/**
 * Finanzas regrouping (menu-min): Gastos and Impuestos move under the former
 * "Fiscal" group, renamed Finanzas; Canales moves into Configuración. Each
 * fiscal child appears only when its stage of the fiscal wizard is complete,
 * in the sidebar and by URL. Runs the real tree through the real filter.
 */

const FINANZAS_ORDER = [
  'Gastos',
  'Impuestos',
  'Operación fiscal',
  'Asistente fiscal',
  'Activar facturación electrónica',
  'Facturación',
  'Contabilidad',
  'Nómina',
];

/** Keys an owner sees (subset relevant to the moved entries). */
const OWNER_KEYS = [
  'expenses',
  'taxes',
  'fiscal_operations',
  'invoicing',
  'accounting',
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

describe('STORE_ADMIN menu — Finanzas por etapa del wizard fiscal', () => {
  let service: MenuFilterService;
  let visibleModules$: BehaviorSubject<string[]>;
  let activeAreas$: BehaviorSubject<FiscalArea[]>;
  let settings$: BehaviorSubject<Record<string, unknown>>;
  let permissions$: BehaviorSubject<string[]>;
  let rawPanelUi$: BehaviorSubject<Record<string, boolean>>;
  let owner: boolean;
  let roles: string[];
  let userKeys: string[];
  let toast: jasmine.SpyObj<ToastService>;
  let navigateByUrl: jasmine.Spy;
  const activeAreas = signal<FiscalArea[]>([]);
  const status = signal<FiscalStatusBlock | null>(null);
  const rawPanelUi = signal<Record<string, boolean>>({});
  const appType = signal<string | null>('STORE_ADMIN');

  /**
   * Like the real `selectVisibleModules`: the user's keys minus the fiscal
   * keys of every inactive area. The raw per-app map keeps them all.
   */
  const publishKeys = () => {
    const active = activeAreas();
    const disabled = new Set(
      (Object.keys(FISCAL_AREA_PANEL_UI_MAP) as FiscalArea[])
        .filter((area) => !active.includes(area))
        .flatMap((area) => FISCAL_AREA_PANEL_UI_MAP[area]),
    );
    const raw = Object.fromEntries(userKeys.map((key) => [key, true]));
    rawPanelUi.set(raw);
    rawPanelUi$.next(raw);
    visibleModules$.next(userKeys.filter((key) => !disabled.has(key)));
  };

  const setUserKeys = (keys: string[]) => {
    userKeys = keys;
    publishKeys();
  };

  /** Moves the observable (sidebar) and the signals (diagnose, URL) together. */
  const setFiscal = (block: FiscalStatusBlock | null) => {
    const active = block
      ? (Object.keys(block) as FiscalArea[]).filter(
          (area) => block[area].state === 'ACTIVE' || block[area].state === 'LOCKED',
        )
      : [];
    status.set(block);
    activeAreas.set(active);
    activeAreas$.next(active);
    settings$.next({ fiscal_status: block });
    publishKeys();
  };

  beforeEach(() => {
    visibleModules$ = new BehaviorSubject<string[]>(OWNER_KEYS);
    activeAreas$ = new BehaviorSubject<FiscalArea[]>([]);
    settings$ = new BehaviorSubject<Record<string, unknown>>({});
    permissions$ = new BehaviorSubject<string[]>([]);
    rawPanelUi$ = new BehaviorSubject<Record<string, boolean>>({});
    toast = jasmine.createSpyObj('ToastService', ['info', 'warning', 'error', 'success']);
    navigateByUrl = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    owner = true;
    roles = ['owner'];
    userKeys = OWNER_KEYS;
    activeAreas.set([]);
    status.set(null);
    appType.set('STORE_ADMIN');
    publishKeys();
    const authFacade = {
      getVisibleModules$: () => visibleModules$.asObservable(),
      userStoreType$: of('physical'),
      userIndustries$: of(['retail']),
      storeSettings$: settings$.asObservable(),
      userOrganization$: of({ operating_scope: 'STORE', fiscal_scope: 'STORE' }),
      activeFiscalAreas$: activeAreas$.asObservable(),
      currentAppPanelUi$: rawPanelUi$.asObservable(),
      userPermissions$: permissions$.asObservable(),
      fiscalScope: signal('STORE'),
      operatingScope: signal('STORE'),
      activeFiscalAreas: activeAreas,
      fiscalStatus: status,
      storeSettings: signal({}),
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
        {
          provide: AccessGateService,
          useValue: {
            mode: signal<'audit' | 'enforce'>('audit'),
            industries: signal<string[] | null>(null),
            orgPanelUi: signal<Record<string, boolean> | null>(null),
            currentPlan: signal(null),
            report: jasmine.createSpy('report'),
            currentApp: () => 'STORE_ADMIN' as const,
            ensureLoaded: () => Promise.resolve(),
          },
        },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
        { provide: ToastService, useValue: toast },
        { provide: IndustryPaywallService, useValue: jasmine.createSpyObj('IndustryPaywallService', ['show']) },
        { provide: Router, useValue: { navigateByUrl: navigateByUrl, navigated: false } },
      ],
    });
    service = TestBed.inject(MenuFilterService);
  });

  const filtered = (): Promise<MenuItem[]> =>
    firstValueFrom(service.filterMenuItems([...STORE_ADMIN_MENU_ITEMS]).pipe(take(1)));

  const childLabels = (tree: MenuItem[], group: string): string[] | undefined =>
    tree.find((item) => item.label === group)?.children?.map((child) => child.label);

  describe('estructura', () => {
    const labels = STORE_ADMIN_MENU_ITEMS.map((item) => item.label);
    const finanzas = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Finanzas');
    const configuracion = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Configuración');

    it('Gastos, Impuestos e Integraciones dejan el primer nivel; Fiscal pasa a llamarse Finanzas', () => {
      expect(labels).not.toContain('Gastos');
      expect(labels).not.toContain('Impuestos');
      expect(labels).not.toContain('Integraciones');
      expect(labels).not.toContain('Fiscal');
      expect(labels).toContain('Finanzas');
      expect(labels).toContain('Ayuda');
    });

    it('Finanzas abre en Gastos y conserva los hijos fiscales en su orden', () => {
      expect(finanzas?.children?.map((child) => child.label)).toEqual(FINANZAS_ORDER);
      // Same key resolution as before: no group key (shown when a child is).
      expect(finanzas?.panelUiKey).toBeUndefined();
    });

    it('Canales vive en Configuración con su key de siempre', () => {
      const canales = configuracion?.children?.find((child) => child.label === 'Canales');
      expect(canales?.route).toBe('/admin/integrations/channels');
      expect(canales?.panelUiKey).toBe('marketing_social_sales');
    });
  });

  describe('sidebar', () => {
    it('sin configuración fiscal: solo Gastos y las entradas al asistente y a activar facturación', async () => {
      setFiscal(null);
      expect(childLabels(await filtered(), 'Finanzas')).toEqual([
        'Gastos',
        'Asistente fiscal',
        'Activar facturación electrónica',
      ]);
    });

    it('STORE + todo INACTIVE + sin pasos (Oria): entra al asistente y a activar; sin Operación fiscal ni Impuestos', async () => {
      setFiscal(fiscalStatus({}));
      const finanzas = (await filtered()).find((item) => item.label === 'Finanzas');
      const labels = finanzas?.children?.map((child) => child.label);
      expect(labels).toEqual(['Gastos', 'Asistente fiscal', 'Activar facturación electrónica']);
      expect(labels).not.toContain('Operación fiscal');
      expect(labels).not.toContain('Impuestos');
      expect(finanzas?.children?.map((child) => child.route)).toEqual([
        '/admin/expenses',
        '/admin/fiscal/wizard',
        '/admin/invoicing/activation',
      ]);
      const activation = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Finanzas')!
        .children!.find((child) => child.label === 'Activar facturación electrónica')!;
      expect(service.diagnose(activation).visible).toBe(true);
    });

    it('las entradas de configuración no suplantan al módulo de su key (Configuración, Facturación)', () => {
      setFiscal(fiscalStatus({ invoicing: { state: 'ACTIVE' } }));
      const tree = [...STORE_ADMIN_MENU_ITEMS];
      expect(service.findItemByModuleKey(tree, 'settings')?.label).toBe('Configuración');
      expect(service.findItemByModuleKey(tree, 'invoicing')?.label).toBe('Facturación');
      expect(service.diagnoseModule('invoicing', tree).visible).toBe(true);
    });

    it('la bandeja de solo lectura se llama «Documentos recibidos», no «Facturación»', async () => {
      permissions$.next(['invoicing:received:read']);
      setFiscal(fiscalStatus({}));
      const children = (await filtered()).find((item) => item.label === 'Finanzas')?.children ?? [];
      const inbox = children.find((child) => child.route === '/admin/invoicing/received-documents');
      expect(inbox?.label).toBe('Documentos recibidos');
      expect(children.map((child) => child.label)).not.toContain('Facturación');
    });

    it('sin permiso fiscal ni propiedad no ve las entradas de configuración; cada permiso abre la suya', async () => {
      owner = false;
      roles = [];
      setFiscal(fiscalStatus({}));
      expect(childLabels(await filtered(), 'Finanzas')).toEqual(['Gastos']);

      // The activation screen needs invoicing:write (dian-config) AND the
      // fiscal status permission (wizard status, finalize): one alone 403s.
      permissions$.next(['invoicing:write']);
      setFiscal(fiscalStatus({}));
      expect(childLabels(await filtered(), 'Finanzas')).toEqual(['Gastos']);

      permissions$.next(['store:settings:fiscal_status:write']);
      setFiscal(fiscalStatus({}));
      expect(childLabels(await filtered(), 'Finanzas')).toEqual(['Gastos', 'Asistente fiscal']);

      permissions$.next(['invoicing:write', 'store:settings:fiscal_status:write']);
      setFiscal(fiscalStatus({}));
      expect(childLabels(await filtered(), 'Finanzas')).toEqual([
        'Gastos',
        'Asistente fiscal',
        'Activar facturación electrónica',
      ]);
    });

    describe('rol personalizado: el permiso fiscal es del ámbito de la app, no intercambiable', () => {
      const runWizardGuard = (): boolean =>
        TestBed.runInInjectionContext(() => fiscalManagementGuard({} as any, {} as any) as boolean);

      beforeEach(() => {
        owner = false;
        roles = ['admin'];
      });

      it('admin de tienda con solo el permiso fiscal de organización no ve ni abre la configuración fiscal', async () => {
        permissions$.next(['invoicing:write', 'organization:settings:fiscal_status:write']);
        setFiscal(fiscalStatus({}));
        expect(childLabels(await filtered(), 'Finanzas')).toEqual(['Gastos']);
        expect(runWizardGuard()).toBe(false);
        expect(navigateByUrl).toHaveBeenCalledWith('/admin/fiscal');
      });

      it('admin de tienda con el permiso fiscal de tienda (sin el de organización) ve y abre la configuración', async () => {
        permissions$.next(['invoicing:write', 'store:settings:fiscal_status:write']);
        setFiscal(fiscalStatus({}));
        expect(childLabels(await filtered(), 'Finanzas')).toEqual([
          'Gastos',
          'Asistente fiscal',
          'Activar facturación electrónica',
        ]);
        expect(runWizardGuard()).toBe(true);
      });

      it('en el panel de organización vale el permiso de organización y no el de tienda', async () => {
        appType.set('ORG_ADMIN');
        permissions$.next(['store:settings:fiscal_status:write']);
        setFiscal(fiscalStatus({}));
        expect(childLabels(await filtered(), 'Finanzas')).toEqual(['Gastos']);
        expect(runWizardGuard()).toBe(false);

        permissions$.next(['organization:settings:fiscal_status:write']);
        setFiscal(fiscalStatus({}));
        expect(childLabels(await filtered(), 'Finanzas')).toEqual(['Gastos', 'Asistente fiscal']);
        expect(runWizardGuard()).toBe(true);
      });
    });

    it('un rol de confianza con invoicing:write ve también «Activar facturación electrónica»', async () => {
      owner = false;
      roles = ['STORE_OWNER'];
      permissions$.next(['invoicing:write']);
      setFiscal(fiscalStatus({}));
      expect(childLabels(await filtered(), 'Finanzas')).toEqual([
        'Gastos',
        'Asistente fiscal',
        'Activar facturación electrónica',
      ]);
    });

    it('los roles de confianza de fiscalManagementGuard ven «Asistente fiscal» sin el permiso explícito', async () => {
      owner = false;
      for (const role of ['super_admin', 'STORE_OWNER', 'ORG_OWNER']) {
        roles = [role];
        setFiscal(fiscalStatus({}));
        expect(childLabels(await filtered(), 'Finanzas')).withContext(role).toEqual(['Gastos', 'Asistente fiscal']);
      }
    });

    it('contabilidad activa y facturación inactiva: Operación fiscal y la entrada para activar facturación', async () => {
      setFiscal(fiscalStatus({ accounting: { state: 'ACTIVE' } }));
      const labels = childLabels(await filtered(), 'Finanzas');
      expect(labels).toContain('Activar facturación electrónica');
      expect(labels).toContain('Operación fiscal');
      expect(labels).toContain('Contabilidad');
      expect(labels).not.toContain('Asistente fiscal');
      expect(labels).not.toContain('Facturación');
    });

    it('wizard a medias con la etapa Impuestos lista: aparece Impuestos, nada operativo', async () => {
      setFiscal(fiscalStatus({ invoicing: { state: 'WIP', completed: ['area_selection', 'legal_data', 'default_taxes'] } }));
      expect(childLabels(await filtered(), 'Finanzas')).toEqual([
        'Gastos',
        'Impuestos',
        'Asistente fiscal',
        'Activar facturación electrónica',
      ]);
    });

    it('facturación activa: Impuestos, Operación fiscal y Facturación; sin Contabilidad ni Nómina', async () => {
      setFiscal(fiscalStatus({ invoicing: { state: 'ACTIVE' } }));
      expect(childLabels(await filtered(), 'Finanzas')).toEqual([
        'Gastos',
        'Impuestos',
        'Operación fiscal',
        'Facturación',
      ]);
    });

    it('solo nómina activa: Impuestos sigue oculto (nómina no pasa por esa etapa)', async () => {
      setFiscal(fiscalStatus({ payroll: { state: 'ACTIVE' } }));
      expect(childLabels(await filtered(), 'Finanzas')).toEqual([
        'Gastos',
        'Operación fiscal',
        'Activar facturación electrónica',
        'Nómina',
      ]);
    });

    it('todo activo (Pollo Árabe, asistente terminado): los mismos módulos de hoy, sin entradas de configuración', async () => {
      const done: FiscalWizardStepId[] = ['area_selection', 'legal_data', 'default_taxes'];
      setFiscal(fiscalStatus({
        invoicing: { state: 'ACTIVE', completed: done },
        accounting: { state: 'LOCKED', completed: done },
        payroll: { state: 'ACTIVE', completed: done },
      }));
      expect(childLabels(await filtered(), 'Finanzas')).toEqual([
        'Gastos',
        'Impuestos',
        'Operación fiscal',
        'Facturación',
        'Contabilidad',
        'Nómina',
      ]);
    });

    it('Gastos no depende del wizard: un rol con solo expenses ve Finanzas > Gastos', async () => {
      setUserKeys(['expenses']);
      setFiscal(null);
      expect(childLabels(await filtered(), 'Finanzas')).toEqual(['Gastos']);
    });

    it('Canales sigue la key marketing_social_sales dentro de Configuración', async () => {
      expect(childLabels(await filtered(), 'Configuración')).toContain('Canales');
      setUserKeys(OWNER_KEYS.filter((key) => key !== 'marketing_social_sales'));
      expect(childLabels(await filtered(), 'Configuración')).not.toContain('Canales');
    });

    it('QUI-1004: Historial de cargas aparece en Configuración con la key settings_general', async () => {
      expect(childLabels(await filtered(), 'Configuración')).toContain('Historial de cargas');
      setUserKeys(OWNER_KEYS.filter((key) => key !== 'settings_general'));
      expect(childLabels(await filtered(), 'Configuración')).not.toContain('Historial de cargas');
    });

    it('diagnose explica qué etapa falta y manda al wizard', () => {
      setFiscal(null);
      const impuestos = STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Finanzas')!
        .children!.find((child) => child.label === 'Impuestos')!;
      const verdict = service.diagnose(impuestos);
      expect(verdict.visible).toBe(false);
      expect(verdict.blockedBy).toBe('fiscal_area');
      expect(verdict.detail).toContain('«Impuestos»');
      expect(verdict.fixPath).toBe('/admin/fiscal/wizard');
    });
  });

  describe('URL de las entradas de configuración por panelUiGuard (filtro real)', () => {
    const runGuard = (url: string): Promise<boolean> =>
      TestBed.runInInjectionContext(() =>
        Promise.resolve(panelUiGuard({} as any, { url } as any) as Promise<boolean>),
      );

    it('no dueño con invoicing:write y el permiso fiscal, facturación INACTIVE, abre /admin/invoicing/activation', async () => {
      owner = false;
      roles = [];
      permissions$.next(['invoicing:write', 'store:settings:fiscal_status:write']);
      setFiscal(fiscalStatus({}));
      expect(childLabels(await filtered(), 'Finanzas')).toContain('Activar facturación electrónica');

      expect(await runGuard('/admin/invoicing/activation')).toBe(true);
      expect(toast.info).not.toHaveBeenCalled();
      expect(navigateByUrl).not.toHaveBeenCalled();
    });

    it('no dueño con el permiso fiscal abre /admin/fiscal/wizard', async () => {
      owner = false;
      roles = [];
      permissions$.next(['store:settings:fiscal_status:write']);
      setFiscal(fiscalStatus({}));
      expect(childLabels(await filtered(), 'Finanzas')).toContain('Asistente fiscal');

      expect(await runGuard('/admin/fiscal/wizard')).toBe(true);
      expect(toast.info).not.toHaveBeenCalled();
      expect(navigateByUrl).not.toHaveBeenCalled();
    });

    it('cada key de la URL de una entrada nueva pasa diagnoseModule para el no dueño con su permiso', () => {
      owner = false;
      roles = [];
      permissions$.next(['invoicing:write', 'store:settings:fiscal_status:write']);
      setFiscal(fiscalStatus({}));
      const tree = [...STORE_ADMIN_MENU_ITEMS];
      for (const url of ['/admin/invoicing/activation', '/admin/fiscal/wizard']) {
        const keys = service.resolveKeysForRoute(url);
        expect(keys.length).withContext(url).toBeGreaterThan(0);
        for (const key of keys) {
          expect(service.diagnoseModule(key).visible).withContext(`${url} sin árbol: ${key}`).toBe(true);
          expect(service.diagnoseModule(key, tree).visible).withContext(`${url} con árbol: ${key}`).toBe(true);
        }
      }
    });

    it('no dueño con invoicing en su panel pero sin invoicing:write no abre las pantallas de configuración por URL', async () => {
      owner = false;
      roles = [];
      permissions$.next(['store:settings:fiscal_status:write']);
      setFiscal(fiscalStatus({}));
      expect(childLabels(await filtered(), 'Finanzas')).not.toContain('Activar facturación electrónica');
      for (const url of ['/admin/invoicing/activation', '/admin/invoicing/dian-config', '/admin/invoicing/resolutions']) {
        expect(await runGuard(url)).withContext(url).toBe(false);
      }
    });

    it('no dueño de tienda con el permiso fiscal de organización no abre las pantallas de configuración por URL', async () => {
      owner = false;
      roles = ['admin'];
      permissions$.next(['invoicing:write', 'organization:settings:fiscal_status:write']);
      setFiscal(fiscalStatus({}));
      for (const url of ['/admin/invoicing/activation', '/admin/invoicing/dian-config', '/admin/invoicing/resolutions']) {
        expect(await runGuard(url)).withContext(url).toBe(false);
      }
    });

    it('no dueño con solo invoicing:write no abre /admin/invoicing/activation (le falta el permiso fiscal)', async () => {
      owner = false;
      roles = [];
      permissions$.next(['invoicing:write']);
      setFiscal(fiscalStatus({}));
      expect(await runGuard('/admin/invoicing/activation')).toBe(false);
    });

    it('facturación activa (Pollo Árabe): un no dueño con invoicing apagado en su panel ya no entra por URL a /admin/invoicing', async () => {
      owner = false;
      roles = [];
      permissions$.next(['invoicing:write', 'store:settings:fiscal_status:write']);
      setUserKeys(OWNER_KEYS.filter((key) => key !== 'invoicing'));
      setFiscal(fiscalStatus({ invoicing: { state: 'ACTIVE' } }));
      expect(childLabels(await filtered(), 'Finanzas')).not.toContain('Facturación');
      expect(await runGuard('/admin/invoicing')).toBe(false);

      setUserKeys(OWNER_KEYS);
      expect(await runGuard('/admin/invoicing')).toBe(true);
    });

    it('sin la key de Facturación en su panel, la activación sigue cerrada para el no dueño', async () => {
      owner = false;
      roles = [];
      permissions$.next(['invoicing:write', 'store:settings:fiscal_status:write']);
      setUserKeys(OWNER_KEYS.filter((key) => key !== 'invoicing'));
      setFiscal(fiscalStatus({}));
      expect(childLabels(await filtered(), 'Finanzas')).not.toContain('Activar facturación electrónica');
      expect(await runGuard('/admin/invoicing/activation')).toBe(false);
    });
  });

  describe('URL directa', () => {
    const blocked = (url: string) => service.fiscalStageBlockForUrl(url) !== null;

    it('sin configuración bloquea las pantallas operativas y deja abiertas las de configuración', () => {
      setFiscal(null);
      expect(blocked('/admin/taxes')).toBe(true);
      expect(blocked('/admin/fiscal')).toBe(true);
      expect(blocked('/admin/fiscal/dashboard')).toBe(true);
      expect(blocked('/admin/invoicing/invoices')).toBe(true);
      expect(blocked('/admin/accounting/journal-entries?page=2')).toBe(true);
      expect(blocked('/admin/payroll')).toBe(true);

      expect(blocked('/admin/fiscal/wizard')).toBe(false);
      expect(blocked('/admin/fiscal/activation')).toBe(false);
      expect(blocked('/admin/invoicing/activation')).toBe(false);
      expect(blocked('/admin/invoicing/dian-config')).toBe(false);
      expect(blocked('/admin/invoicing/resolutions')).toBe(false);
      expect(blocked('/admin/expenses')).toBe(false);
      // A sibling prefix is not the gated module.
      expect(blocked('/admin/taxesx')).toBe(false);
    });

    it('la bandeja de recibidos abre solo con el permiso de lectura', () => {
      setFiscal(null);
      expect(blocked('/admin/invoicing/received-documents')).toBe(true);
      permissions$.next(['invoicing:received:read']);
      expect(blocked('/admin/invoicing/received-documents/12')).toBe(false);
      expect(blocked('/admin/invoicing/invoices')).toBe(true);
    });

    it('cada etapa completada abre su URL', () => {
      setFiscal(fiscalStatus({ invoicing: { state: 'WIP', completed: ['default_taxes'] } }));
      expect(blocked('/admin/taxes')).toBe(false);
      expect(blocked('/admin/fiscal')).toBe(true);

      setFiscal(fiscalStatus({ accounting: { state: 'ACTIVE' } }));
      expect(blocked('/admin/taxes')).toBe(false);
      expect(blocked('/admin/fiscal/dashboard')).toBe(false);
      expect(blocked('/admin/accounting/journal-entries')).toBe(false);
      expect(blocked('/admin/invoicing/invoices')).toBe(true);
      expect(blocked('/admin/payroll')).toBe(true);
    });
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
