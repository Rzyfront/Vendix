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
 * H16 (Parte C) — the real accountant menu. Runs the real STORE_ADMIN tree
 * through the real `MenuFilterService` with the accountant's seeded panel keys
 * (role-panel-defaults.util.ts) and permissions (migration
 * 20270316091000_accountant_role): no Usuarios, Roles, Suscripción or Pagos,
 * and the accounting and fiscal modules they work in.
 */
const ACCOUNTANT_PANEL_KEYS = [
  'invoicing', 'invoicing_invoices', 'invoicing_resolutions', 'invoicing_dian_config',
  'accounting', 'accounting_journal_entries', 'accounting_fiscal_periods',
  'accounting_chart_of_accounts', 'accounting_account_mappings', 'accounting_flows_dashboard',
  'accounting_withholding_tax', 'accounting_exogenous',
  'cartera_dashboard', 'cartera_receivables', 'cartera_payables', 'cartera_aging',
  'taxes', 'taxes_ica',
  'fiscal_operations', 'fiscal_dashboard', 'fiscal_obligations', 'fiscal_declarations',
  'fiscal_close', 'fiscal_audit', 'fiscal_evidence', 'fiscal_history', 'fiscal_rules',
  'reports', 'help', 'help_support', 'help_center', 'help_videos',
];

// Hand copy of `ACCOUNTANT_PERMISSIONS` (apps/backend/prisma/seeds/permissions-roles.seed.ts,
// same list as migration 20270316091000_accountant_role). It cannot be imported:
// the seed file pulls in Prisma and the backend, which the Karma/Angular build
// does not bundle, and libs/shared-types is not a place for seed data. Keep both in sync.
const ACCOUNTANT_PERMISSIONS = [
  'store:accounting:chart_of_accounts:read', 'store:accounting:fiscal_periods:read',
  'store:accounting:account_mappings:read', 'store:accounting:journal_entries:read',
  'store:accounting:bank_reconciliation:read', 'store:accounting:budgets:read',
  'store:accounting:fixed_assets:read', 'store:accounting:consolidation:read',
  'store:accounting:reports:read',
  'store:reports:read', 'reports:financial:read', 'withholding:read', 'exogenous:read',
  'store:exogenous:config:read', 'taxes:ica:read', 'store:taxes:read',
  'store:fiscal:dashboard:read', 'store:fiscal:obligations:read',
  'store:fiscal:declarations:read', 'store:fiscal:close:read', 'store:fiscal:evidence:read',
  'store:fiscal:history:read', 'store:fiscal:rules:read', 'store:settings:fiscal_status:read',
  'store:settings:fiscal_data:read', 'invoicing:read', 'invoicing:received:read',
  'invoicing:profiles:read', 'store:accounts_receivable:read', 'store:accounts_payable:read',
  'store:accounting:journal_entries:create', 'store:accounting:journal_entries:update',
  'store:accounting:journal_entries:post', 'store:accounting:journal_entries:void',
  'store:accounting:fiscal_periods:create', 'store:accounting:fiscal_periods:update',
  'withholding:write', 'exogenous:write', 'store:exogenous:config:write',
  'store:exogenous:preview', 'organization:exogenous:read', 'organization:exogenous:preview',
  'taxes:ica:report', 'store:fiscal:obligations:write', 'store:fiscal:declarations:write',
  'store:fiscal:close:write', 'store:fiscal:evidence:write', 'store:taxes:create',
  'store:taxes:update',
  'store:products:taxes:approve', 'store:accounting:bank_reconciliation:approve_adjustments',
];

describe('STORE_ADMIN menu — el menú real del contador (H16)', () => {
  let service: MenuFilterService;

  beforeEach(() => {
    const keys$ = new BehaviorSubject<string[]>(ACCOUNTANT_PANEL_KEYS);
    const panelUi = Object.fromEntries(ACCOUNTANT_PANEL_KEYS.map((key) => [key, true]));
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
      userPermissions$: of(ACCOUNTANT_PERMISSIONS),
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
      hasPermission: (permission: string) => ACCOUNTANT_PERMISSIONS.includes(permission),
      isModuleVisible: (key: string) => ACCOUNTANT_PANEL_KEYS.includes(key),
      hasAnyRole: (list: string[]) => list.includes('accountant'),
      hasAnyPermission: (list: string[]) => list.some((p) => ACCOUNTANT_PERMISSIONS.includes(p)),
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

  it('no ve Usuarios, Roles, Suscripción ni Pagos', async () => {
    const labels = allLabels(await visibleTree());
    for (const hidden of ['Usuarios', 'Roles', 'Suscripción', 'Pagos']) {
      expect(labels).withContext(hidden).not.toContain(hidden);
    }
  });

  it('ve Contabilidad, Operación fiscal e Impuestos de venta', async () => {
    const finanzas = (await visibleTree()).find((item) => item.label === 'Finanzas');
    const children = (finanzas?.children ?? []).map((child) => child.label);
    for (const label of ['Contabilidad', 'Operación fiscal', 'Impuestos de venta']) {
      expect(children).withContext(label).toContain(label);
    }
  });
});
