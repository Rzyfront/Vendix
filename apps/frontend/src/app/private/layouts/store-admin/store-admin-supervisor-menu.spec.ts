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
 * H10 (Parte C) — the real supervisor menu for Analíticas and Reportes.
 *
 * C5 (H5) made those entries ask `permissionAnyOf` (`store:analytics:read`,
 * `store:accounting:reports:read`, `store:payroll:read`) because the pages
 * call endpoints that answer 403 without them. Intent, kept on purpose: a role
 * without the permission does not get the entry, EXCEPT what its own panel_ui
 * explicitly shows (DT-33). The seeded supervisor has NO `store:analytics:read`
 * (SUPERVISOR_READ_GAPS_F2: it also guards bulk XLSX exports), so it sees only
 * the entries its panel_ui lists.
 *
 * The fixtures are hand copies (backend-only sources, not importable from the
 * Karma build; they import Prisma): `supervisorPermissions` filter and
 * `SUPERVISOR_READ_GAPS_F2` in apps/backend/prisma/seeds/permissions-roles.seed.ts,
 * `STORE_ADMIN.supervisor` in apps/backend/src/common/utils/role-panel-defaults.util.ts.
 * Keep them in sync; the lists below are narrowed to what the menu reads plus
 * the permissions whose ABSENCE matters here.
 */
const SUPERVISOR_PANEL_KEYS = [
  'pos', 'products', 'products_list', 'products_categories', 'products_brands',
  'products_option_groups', 'settings_price_tiers', 'orders', 'orders_sales',
  'orders_purchase_orders', 'orders_quotations', 'orders_layaway', 'orders_reservations',
  'dispatch', 'orders_dispatch_notes', 'orders_dispatch_routes', 'inventory', 'inventory_pop',
  'inventory_adjustments', 'inventory_locations', 'inventory_movements', 'customers',
  'customers_all', 'customers_reviews', 'customers_data_collection', 'marketing',
  'marketing_coupons', 'analytics', 'analytics_sales', 'analytics_overview', 'reports',
  'reports_dispatch', 'restaurant_ops', 'restaurant_ops_tables', 'restaurant_ops_kds',
  'restaurant_ops_menus', 'help', 'help_support', 'help_center', 'help_videos', 'help_pqrs',
  'flows',
];

const SUPERVISOR_PERMISSIONS = [
  'store:orders:read', 'store:payments:read', 'store:products:read', 'store:categories:read',
  'store:brands:read', 'store:taxes:read', 'store:customers:read', 'store:customers:history:read',
  'store:dispatch_notes:read', 'store:quotations:read', 'store:layaway:read',
  'store:reservations:read', 'store:reviews:read', 'store:settings:write',
  'payroll:read', 'exogenous:read', 'taxes:ica:read', 'withholding:read',
  'store:accounting:bank_reconciliation:read', 'store:accounting:budgets:read',
  'store:accounting:consolidation:read', 'store:accounting:fixed_assets:read',
];

describe('STORE_ADMIN menu — el menú real del supervisor en Analíticas y Reportes (H10)', () => {
  let service: MenuFilterService;

  beforeEach(() => {
    const keys$ = new BehaviorSubject<string[]>(SUPERVISOR_PANEL_KEYS);
    const panelUi = Object.fromEntries(SUPERVISOR_PANEL_KEYS.map((key) => [key, true]));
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
      userPermissions$: of(SUPERVISOR_PERMISSIONS),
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
      hasPermission: (permission: string) => SUPERVISOR_PERMISSIONS.includes(permission),
      isModuleVisible: (key: string) => SUPERVISOR_PANEL_KEYS.includes(key),
      hasAnyRole: (list: string[]) => list.includes('supervisor'),
      hasAnyPermission: (list: string[]) => list.some((p) => SUPERVISOR_PERMISSIONS.includes(p)),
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

  it('el supervisor no tiene store:analytics:read ni los permisos de reportes contables y nómina', () => {
    for (const missing of ['store:analytics:read', 'store:accounting:reports:read', 'store:payroll:read']) {
      expect(SUPERVISOR_PERMISSIONS).withContext(missing).not.toContain(missing);
    }
  });

  it('Analíticas: solo las entradas que su panel_ui muestra (Resumen, Ventas)', async () => {
    expect(childrenOf(await visibleTree(), 'Analíticas')).toEqual(['Resumen', 'Ventas']);
  });

  it('Reportes: solo Despachos; sin Contabilidad, Nómina, Financiero ni Hotelería', async () => {
    expect(childrenOf(await visibleTree(), 'Reportes')).toEqual(['Despachos']);
  });
});
