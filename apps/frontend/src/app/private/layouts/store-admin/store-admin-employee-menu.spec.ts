import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { Router } from '@angular/router';
import { BehaviorSubject, firstValueFrom, of, take } from 'rxjs';

import { STORE_ADMIN_MENU_ITEMS } from './store-admin-menu-items';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { AccessGateService } from '../../../core/services/access-gate.service';
import { SubscriptionAccessService } from '../../../core/services/subscription-access.service';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { IndustryPaywallService } from '../../../core/services/industry-paywall.service';
import { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import type { FiscalArea } from '../../../core/models/fiscal-status.model';

/**
 * H10 (Parte C) — the real employee menu for Analíticas, Reportes and the
 * fiscal entries.
 *
 * Pins what an employee sees with its CURRENT system permissions after C5 (H5)
 * put `permissionAnyOf` on Analíticas and Reportes: the employee has no
 * `store:analytics:read`, `store:accounting:reports:read` nor
 * `store:payroll:read`, and its panel_ui lists no analytics/reports/accounting/
 * payroll key, so none of those entries shows.
 *
 * Hand copies (backend-only sources, not importable from the Karma build):
 * `employeePermissions` filter and `EMPLOYEE_OPERATION_GAPS_F2` in
 * apps/backend/prisma/seeds/permissions-roles.seed.ts, and `STORE_ADMIN.employee`
 * in apps/backend/src/common/utils/role-panel-defaults.util.ts. Keep them in
 * sync; the permission list is narrowed to what the menu reads plus the
 * permissions whose ABSENCE matters here.
 */
const EMPLOYEE_PANEL_KEYS = [
  'pos', 'orders', 'orders_sales', 'orders_reservations', 'dispatch',
  'orders_dispatch_notes', 'products', 'products_list', 'products_categories',
  'products_brands', 'products_option_groups', 'customers', 'customers_all',
  'help', 'help_support', 'help_center', 'help_videos', 'flows',
];

const EMPLOYEE_PERMISSIONS = [
  'store:workflows:start', 'store:workflows:task', 'store:orders:create', 'store:orders:read',
  'store:orders:order_flow:create', 'store:orders:order_flow:read', 'store:payments:process',
  'store:products:read', 'store:categories:read', 'store:brands:read', 'store:customers:read',
  'store:coupons:read', 'store:coupons:validate', 'store:addresses:read', 'store:taxes:read',
  'store:cash_registers:read', 'store:cash_registers:open_session',
  'store:cash_registers:close_session', 'store:cash_registers:movements',
  'store:reservations:read', 'store:reservations:write', 'store:reservations:create',
  'store:reservations:queue:read', 'store:dispatch_notes:create', 'store:dispatch_notes:read',
  'store:dispatch_notes:print', 'store:reviews:read', 'store:customers:history:read',
  'store:crm_inbox:read', 'store:crm_inbox:manage', 'store:crm_tasks:manage',
  'store:crm_pipeline:read', 'store:crm_pipeline:manage', 'store:inventory:stock_levels:read',
  'store:promotions:read', 'store:product_options:read', 'store:wallets:read',
];

describe('STORE_ADMIN menu — el menú real del employee (H10)', () => {
  let service: MenuFilterService;

  beforeEach(() => {
    const keys$ = new BehaviorSubject<string[]>(EMPLOYEE_PANEL_KEYS);
    const panelUi = Object.fromEntries(EMPLOYEE_PANEL_KEYS.map((key) => [key, true]));
    const organization = { operating_scope: 'STORE', fiscal_scope: 'STORE' };
    const activeAreas: FiscalArea[] = ['invoicing', 'accounting'];
    const authFacade = {
      getVisibleModules$: () => keys$.asObservable(),
      userStoreType$: of('physical'),
      userIndustries$: of(['retail']),
      storeSettings$: of({}),
      userOrganization$: of(organization),
      activeFiscalAreas$: of(activeAreas),
      currentAppPanelUi$: of(panelUi),
      userPermissions$: of(EMPLOYEE_PERMISSIONS),
      fiscalScope: signal('STORE'),
      operatingScope: signal('STORE'),
      activeFiscalAreas: signal(activeAreas),
      fiscalStatus: signal(null),
      storeSettings: signal({}),
      userIndustries: signal(['retail']),
      userStoreType: signal<string | null>('physical'),
      currentAppPanelUi: signal(panelUi),
      selectedAppType: signal<string | null>('STORE_ADMIN'),
      storeHasPqrs: signal(false),
      hasPermission: (permission: string) => EMPLOYEE_PERMISSIONS.includes(permission),
      isModuleVisible: (key: string) => EMPLOYEE_PANEL_KEYS.includes(key),
      hasAnyRole: (list: string[]) => list.includes('employee'),
      hasAnyPermission: (list: string[]) => list.some((p) => EMPLOYEE_PERMISSIONS.includes(p)),
      isOwner: () => false,
      isAdmin: () => false,
    };
    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        { provide: AuthFacade, useValue: authFacade },
        {
          provide: AccessGateService,
          useValue: {
            mode: signal('audit'),
            industries: signal<string[] | null>(null),
            orgPanelUi: signal<Record<string, boolean> | null>(null),
            currentPlan: signal<unknown>(null),
            report: jasmine.createSpy('report'),
            currentApp: () => 'STORE_ADMIN' as const,
            ensureLoaded: () => Promise.resolve(),
          },
        },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['info', 'warning', 'error', 'success']) },
        { provide: IndustryPaywallService, useValue: jasmine.createSpyObj('IndustryPaywallService', ['show']) },
        { provide: Router, useValue: { navigateByUrl: () => Promise.resolve(true), createUrlTree: (c: string[]) => c.join('/'), navigated: false } },
      ],
    });
    service = TestBed.inject(MenuFilterService);
  });

  const visibleTree = (): Promise<MenuItem[]> =>
    firstValueFrom(service.filterMenuItems([...STORE_ADMIN_MENU_ITEMS]).pipe(take(1)));

  const allLabels = (items: MenuItem[]): string[] =>
    items.flatMap((item) => [item.label, ...allLabels(item.children ?? [])]);

  const childrenOf = (items: MenuItem[], label: string): string[] =>
    (items.find((item) => item.label === label)?.children ?? []).map((child) => child.label);

  it('el employee no tiene store:analytics:read ni los permisos de reportes contables y nómina', () => {
    for (const missing of ['store:analytics:read', 'store:accounting:reports:read', 'store:payroll:read']) {
      expect(EMPLOYEE_PERMISSIONS).withContext(missing).not.toContain(missing);
    }
  });

  it('no ve Analíticas ni Reportes, ni sus hijos Contabilidad, Nómina y Financiero', async () => {
    const tree = await visibleTree();
    expect(tree.map((item) => item.label)).not.toContain('Analíticas');
    expect(tree.map((item) => item.label)).not.toContain('Reportes');
    const labels = allLabels(tree);
    for (const hidden of ['Contabilidad', 'Nómina', 'Financiero']) {
      expect(labels).withContext(hidden).not.toContain(hidden);
    }
  });

  it('el menú de primer nivel que ve es el operativo de su panel', async () => {
    expect((await visibleTree()).map((item) => item.label)).toEqual([
      'Punto de Venta', 'Órdenes', 'Productos', 'Clientes', 'Despacho', 'Ayuda',
    ]);
  });
});
