import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { firstValueFrom, of } from 'rxjs';

import { AccessGateService } from '../../../core/services/access-gate.service';
import { IndustryPaywallService } from '../../../core/services/industry-paywall.service';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { SubscriptionAccessService } from '../../../core/services/subscription-access.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { ToastService } from '../../../shared/components/toast/toast.service';
import type { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import { APP_MODULES } from '../../../shared/constants/app-modules.constant';
import { STORE_INDUSTRIES } from '../../../shared/constants/industry-modules.constant';
import { applyAppsMenu } from './apps-menu.util';
import { STORE_ADMIN_MENU_ITEMS } from './store-admin-menu-items';

/**
 * T99: the default order of the menu changed for every store, and the screen
 * each person starts in did not. Real tree through the real `MenuFilterService`.
 *
 * Panel keys are hand copies of `ROLE_DEFAULT_PANEL_UI_KEYS` and
 * `ROLE_PANEL_UI_PRESETS` (backend), without what does not decide the menu order
 * nor the first screen.
 */
interface Person {
  role: string;
  panel: readonly string[] | 'all';
  permissions?: readonly string[];
}

const HELP = ['help', 'help_support', 'help_center', 'help_videos'];
const FISCAL = [
  'invoicing', 'accounting', 'cartera_dashboard', 'cartera_receivables', 'taxes', 'taxes_ica',
  'fiscal_operations', 'fiscal_dashboard', 'reports', ...HELP,
];

const PEOPLE = {
  dueño: { role: 'owner', panel: 'all' },
  administrador: { role: 'admin', panel: 'all' },
  cajero: {
    role: 'cashier',
    panel: [
      'pos', 'orders', 'orders_sales', 'orders_quotations', 'orders_layaway', 'orders_reservations', 'dispatch',
      'orders_dispatch_notes', 'products', 'products_list', 'customers', 'customers_all', 'customers_reviews',
      'marketing', 'marketing_coupons', 'restaurant_ops', 'restaurant_ops_tables', 'flows', ...HELP,
    ],
    permissions: ['store:workflows:start', 'store:workflows:task', 'store:crm_inbox:read'],
  },
  mesero: {
    role: 'waiter',
    panel: [
      'pos', 'orders', 'orders_sales', 'orders_reservations', 'restaurant_ops', 'restaurant_ops_tables',
      'restaurant_ops_kds', 'restaurant_ops_menus', ...HELP,
    ],
  },
  cocinero: {
    role: 'kitchen',
    panel: ['restaurant_ops', 'restaurant_ops_kds', 'restaurant_ops_production', 'restaurant_ops_recipes', ...HELP],
  },
  recepción: {
    role: 'receptionist',
    panel: [
      'hospitality', 'hospitality_rooms', 'hospitality_reservations', 'pos', 'orders', 'orders_sales', 'customers',
      'customers_all',
    ],
    permissions: ['store:payment_requests:read', 'store:customers:read', 'store:lodging:night_audit:close'],
  },
  contador: {
    role: 'accountant',
    panel: FISCAL,
    permissions: ['store:accounting:reports:read', 'store:settings:fiscal_status:read', 'invoicing:read'],
  },
  'supervisor fiscal': {
    role: 'fiscal_supervisor',
    panel: [...FISCAL, 'payroll', 'payroll_employees'],
    permissions: ['store:accounting:reports:read', 'store:payroll:read', 'invoicing:read'],
  },
  // Without Punto de Venta nor Órdenes, the place of the industry module decides.
  'mesero sin caja': {
    role: 'waiter',
    panel: ['restaurant_ops', 'restaurant_ops_tables', 'products', 'products_list', 'customers', 'customers_all'],
  },
  'recepción sin caja': {
    role: 'receptionist',
    panel: ['hospitality', 'hospitality_rooms', 'hospitality_reservations', 'customers', 'customers_all'],
  },
  'entrenador': {
    role: 'employee',
    panel: ['memberships', 'memberships_access', 'memberships_members', 'customers', 'customers_all', 'inventory', 'inventory_pop'],
  },
  'jefe de planta': {
    role: 'plant_manager',
    panel: ['manufacturing', 'manufacturing_formulas', 'manufacturing_orders', 'products', 'products_list', 'inventory', 'inventory_pop'],
  },
  'mercadeo y contabilidad': {
    role: 'employee',
    panel: ['marketing', 'marketing_coupons', 'accounting', 'invoicing', 'ecommerce'],
  },
  archivo: {
    role: 'employee',
    panel: ['reports', 'reports_dispatch', 'analytics', 'analytics_sales', 'documents', 'flows', ...HELP],
    permissions: ['store:documents:read', 'store:workflows:read'],
  },
} satisfies Record<string, Person>;

const entries = (items: readonly MenuItem[]): MenuItem[] =>
  items.flatMap((item) => [item, ...entries(item.children ?? [])]);
const MENU_ENTRIES = entries(STORE_ADMIN_MENU_ITEMS);
const ALL_KEYS = [
  ...new Set([
    ...APP_MODULES.STORE_ADMIN.flatMap((module) => [module, ...(module.children ?? [])]).map(({ key }) => key),
    ...MENU_ENTRIES.flatMap((item) => [item.orderKey ?? [], item.panelUiKey ?? [], ...(item.panelUiAnyOf ?? [])].flat()),
  ]),
];
const ALL_PERMISSIONS = MENU_ENTRIES.flatMap((item) => [
  ...(item.permissionAnyOf ?? []),
  ...(item.fiscalSetupPermissions ?? []),
]);

const setUp = (
  person: Person,
  industries: readonly string[],
  { store = {}, config = {} }: { store?: object; config?: object } = {},
): MenuFilterService => {
  const full = person.panel === 'all';
  const visible = person.panel === 'all' ? ALL_KEYS : [...person.panel];
  const panel: Record<string, boolean> = Object.fromEntries(visible.map((key) => [key, true]));
  const holds = (permission: string) => full || !!person.permissions?.includes(permission);
  const settings = { general: { industries, store_type: 'hybrid' }, ...store };
  const organization = { operating_scope: 'STORE', fiscal_scope: 'STORE' };
  const permissions = full ? ALL_PERMISSIONS : [...(person.permissions ?? [])];
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthFacade,
        useValue: {
          getVisibleModules$: () => of(visible),
          userStoreType$: of('hybrid'),
          userIndustries$: of(industries),
          storeSettings$: of(settings),
          userOrganization$: of(organization),
          activeFiscalAreas$: of(['invoicing', 'accounting', 'payroll']),
          currentAppPanelUi$: of(panel),
          userPermissions$: of(permissions),
          fiscalScope: signal('STORE'),
          operatingScope: signal('STORE'),
          activeFiscalAreas: signal(['invoicing', 'accounting', 'payroll']),
          fiscalStatus: signal(null),
          storeSettings: signal(settings),
          userSettings: signal({ config }),
          userIndustries: signal(industries),
          userStoreType: signal('hybrid'),
          currentAppPanelUi: signal(panel),
          selectedAppType: signal('STORE_ADMIN'),
          storeHasPqrs: signal(false),
          hasPermission: holds,
          hasAnyPermission: (list: string[]) => list.some(holds),
          hasAnyRole: (list: string[]) => list.includes(person.role),
          isModuleVisible: (key: string) => full || panel[key] === true,
          isOwner: () => person.role === 'owner',
          isAdmin: () => person.role === 'admin',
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
      { provide: IndustryPaywallService, useValue: {} },
      { provide: Router, useValue: { navigated: false } },
    ],
  });
  return TestBed.inject(MenuFilterService);
};

const EVERY_INDUSTRY = [...STORE_INDUSTRIES];
/** All the industries together, and each one alone. */
const STORES: Readonly<Record<string, readonly string[]>> = {
  todas: EVERY_INDUSTRY,
  ...Object.fromEntries(STORE_INDUSTRIES.map((industry) => [industry, [industry]])),
};

type Saved = Parameters<typeof setUp>[2];
const orderOf = (...modules: string[]) => ({ panel_order: { STORE_ADMIN: { modules, submodules: {} } } });

const landingOf = (person: Person, industries: readonly string[], saved?: Saved): string => {
  const service = setUp(person, industries, saved);
  return service.firstActiveModuleRoute(service.currentMenuTree());
};
const menuOf = (person: Person, industries: readonly string[], saved?: Saved, apps = false): Promise<MenuItem[]> =>
  firstValueFrom(setUp(person, industries, saved).filterMenuItems(applyAppsMenu([...STORE_ADMIN_MENU_ITEMS], apps)));

/** The order Rafael set (T99, `menu-orden-rafael.jpg`). */
const NEW_ORDER = [
  'dashboard', 'pos', 'orders', 'products', 'customers', 'inventory', 'dispatch', 'finance', 'ecommerce', 'marketing',
  'memberships', 'manufacturing', 'hospitality', 'restaurant_ops', 'documents', 'flows', 'reports', 'analytics',
  'help', 'settings',
];
/** The default one until T99. */
const OLD_ORDER = [
  'dashboard', 'pos', 'orders', 'restaurant_ops', 'manufacturing', 'memberships', 'hospitality', 'products',
  'customers', 'inventory', 'dispatch', 'ecommerce', 'marketing', 'finance', 'reports', 'analytics', 'documents',
  'flows', 'help', 'settings',
];

describe('T99 · el menú de todas las tiendas sigue el nuevo orden por defecto', () => {
  it('con todas las industrias se lee como en la imagen, con Apps o con Tienda en línea', async () => {
    for (const [apps, name] of [[true, 'Apps'], [false, 'Tienda en línea']] as const) {
      const menu = await menuOf(PEOPLE.dueño, EVERY_INDUSTRY, undefined, apps);
      expect(menu.map((item) => item.label)).toEqual([
        'Panel Principal', 'Punto de Venta', 'Órdenes', 'Productos', 'Clientes', 'Inventario', 'Despacho', 'Finanzas',
        name, 'Marketing', 'Zona Fit', 'Producción', 'Hotelería', 'Restaurante', 'Documentos',
        'Flujos', 'Reportes', 'Analíticas', 'Ayuda', 'Configuración',
      ]);
    }
  });

  it('cada persona ve los mismos módulos y submódulos que antes, solo cambia su lugar', async () => {
    const shape = (menu: MenuItem[]) =>
      menu.map((item) => [item.orderKey, ...(item.children ?? []).map((child) => child.orderKey)].join(' ')).sort();
    for (const [name, person] of Object.entries(PEOPLE)) {
      for (const [store, industries] of Object.entries(STORES)) {
        const now = await menuOf(person, industries);
        const before = await menuOf(person, industries, { store: orderOf(...OLD_ORDER) });
        const context = `${name} · ${store}`;
        expect(shape(now)).withContext(context).toEqual(shape(before));
        const keys = now.map((item) => item.orderKey ?? '');
        expect(keys).withContext(context).toEqual(NEW_ORDER.filter((key) => keys.includes(key)));
        const oldKeys = before.map((item) => item.orderKey ?? '');
        expect(oldKeys).withContext(context).toEqual(OLD_ORDER.filter((key) => keys.includes(key)));
      }
    }
  });
});

describe('QUI-1532 · «Producción» reúne Manufactura y la producción de Restaurante', () => {
  const PRODUCTION = ['Órdenes de producción', 'Fórmulas', 'Plantas'];
  const labels = (menu: MenuItem[], module: string) =>
    menu.find((item) => item.label === module)?.children?.map((child) => child.label);

  it('restaurante, manufactura o ambas ven el mismo módulo; las demás industrias, ninguno', async () => {
    for (const industries of [['restaurant'], ['manufacturing'], ['restaurant', 'manufacturing']]) {
      const menu = await menuOf(PEOPLE.dueño, industries);
      expect(labels(menu, 'Producción')).withContext(industries.join()).toEqual(PRODUCTION);
      expect(menu.some((item) => item.label === 'Manufactura')).toBeFalse();
    }
    expect(labels(await menuOf(PEOPLE.dueño, ['retail']), 'Producción')).toBeUndefined();
  });

  it('Restaurante conserva lo suyo, sin Producción', async () => {
    const inside = labels(await menuOf(PEOPLE.dueño, ['restaurant']), 'Restaurante');
    expect(inside).not.toContain('Producción');
    expect(inside).toEqual(jasmine.arrayContaining(['Mesas', 'Recetas']));
  });

  it('el cocinero sigue viendo sus órdenes y no recibe pantallas que no tenía', async () => {
    expect(labels(await menuOf(PEOPLE.cocinero, ['restaurant']), 'Producción')).toEqual(['Órdenes de producción']);
  });
});

/**
 * Screen each person starts in, measured on develop before T99 (commit
 * 5d47bdc6d3): `usual`, and the industries where it is another one.
 */
const TODAY: Record<keyof typeof PEOPLE, { usual: string; except: Record<string, string> }> = {
  dueño: { usual: '/admin/dashboard', except: {} },
  administrador: { usual: '/admin/dashboard', except: {} },
  cajero: { usual: '/admin/pos', except: {} },
  mesero: { usual: '/admin/pos', except: {} },
  cocinero: { usual: '/admin/help/support', except: { todas: '/admin/restaurant-ops/kds', restaurant: '/admin/restaurant-ops/kds' } },
  recepción: { usual: '/admin/pos', except: {} },
  contador: { usual: '/admin/taxes', except: {} },
  'supervisor fiscal': { usual: '/admin/taxes', except: {} },
  'mesero sin caja': { usual: '/admin/products', except: { todas: '/admin/restaurant-ops/tables', restaurant: '/admin/restaurant-ops/tables' } },
  'recepción sin caja': { usual: '/admin/customers/all', except: { todas: '/admin/hospitality/front-desk', hospitality: '/admin/hospitality/front-desk' } },
  entrenador: { usual: '/admin/customers/all', except: { todas: '/admin/memberships/access', gym: '/admin/memberships/access' } },
  // QUI-1532: «Órdenes de producción» is the first screen of «Producción».
  'jefe de planta': { usual: '/admin/products', except: { todas: '/admin/manufacturing/orders', manufacturing: '/admin/manufacturing/orders' } },
  'mercadeo y contabilidad': { usual: '/admin/ecommerce', except: {} },
  archivo: { usual: '/admin/reports/overview', except: {} },
};

describe('T99 · la pantalla con la que entra cada persona no cambia', () => {
  for (const name of Object.keys(PEOPLE) as (keyof typeof PEOPLE)[]) {
    it(`${name} entra donde entraba, en cada industria`, () => {
      for (const [store, industries] of Object.entries(STORES)) {
        const { usual, except } = TODAY[name];
        expect(landingOf(PEOPLE[name], industries)).withContext(store).toBe(except[store] ?? usual);
      }
    });
  }

  it('con un orden guardado entra al primero de ese orden; el de la persona manda sobre el de la tienda', () => {
    const store = orderOf('products', ...OLD_ORDER.filter((key) => key !== 'products'));
    const config = orderOf('orders', ...OLD_ORDER.filter((key) => key !== 'orders'));
    expect(landingOf(PEOPLE.cajero, ['restaurant'], { store })).toBe('/admin/products');
    expect(landingOf(PEOPLE.cajero, ['restaurant'], { store, config })).toBe('/admin/orders/sales');
    // Saved exactly as recommended now: from then on, their menu decides.
    expect(landingOf(PEOPLE['mesero sin caja'], ['restaurant'], { config: orderOf(...NEW_ORDER) })).toBe('/admin/products');
  });

  it('quien solo ordenó por dentro de un módulo sigue entrando donde entraba', () => {
    const config = { panel_order: { STORE_ADMIN: { modules: [], submodules: { products: ['products_brands'] } } } };
    expect(landingOf(PEOPLE['mesero sin caja'], ['restaurant'], { config })).toBe('/admin/restaurant-ops/tables');
  });
});
