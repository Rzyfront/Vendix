import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ActivatedRouteSnapshot, Router, RouterStateSnapshot, UrlTree, convertToParamMap, provideRouter } from '@angular/router';
import { firstValueFrom, of } from 'rxjs';

import { AccessGateService } from '../../../../../core/services/access-gate.service';
import { MenuFilterService } from '../../../../../core/services/menu-filter.service';
import { SubscriptionAccessService } from '../../../../../core/services/subscription-access.service';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import type { MenuItem } from '../../../../../shared/components/sidebar/sidebar.component';
import { ToastService } from '../../../../../shared/components/toast/toast.service';
import { STORE_ADMIN_MENU_ITEMS } from '../../../../layouts/store-admin/store-admin-menu-items';
import { SETTINGS_ENTRIES, SETTINGS_SECTIONS } from './settings-catalog';
import { settingsCenterGuard } from './settings-center.guard';
import { type SettingsAccess, SettingsCenterService } from './settings-center.service';
import { settingsTabOf, settingsTabRoute } from './settings-link';
import { movedSettingsUrl } from './settings-moved.guard';

/**
 * QUI-1228 · Access by role, over the real sidebar tree and the real filter.
 *
 * The panels are hand copies of `ROLE_DEFAULT_PANEL_UI_KEYS.STORE_ADMIN`
 * (apps/backend/src/common/utils/role-panel-defaults.util.ts), narrowed to the
 * keys Configuración reads.
 */
interface Person {
  role: string;
  panel?: Record<string, boolean>;
  permissions?: string[];
  industries?: string[];
  storePanel?: Record<string, boolean>;
  kitchenMode?: 'physical' | 'virtual' | 'hybrid';
  /** De quién es la identidad fiscal; por defecto, de la tienda. */
  fiscalScope?: 'STORE' | 'ORGANIZATION';
  /** Lo que ocultó en «Mi panel». */
  hidden?: { modules: string[]; submodules: Record<string, string[]> };
}

const on = (...keys: string[]): Record<string, boolean> =>
  Object.fromEntries(keys.map((key) => [key, true]));

const MANAGER = on(
  'products', 'settings_price_tiers', 'ecommerce', 'orders', 'orders_reservations', 'payments', 'dispatch',
  'settings_shipping', 'inventory', 'inventory_locations', 'inventory_suppliers', 'customers', 'marketing',
  'marketing_email_templates', 'marketing_social_sales', 'settings', 'settings_general', 'settings_payments',
  'settings_appearance', 'settings_security', 'settings_domains', 'settings_cash_registers',
  'settings_print_formats', 'settings_templates', 'restaurant_ops', 'restaurant_ops_kds', 'manufacturing',
  'manufacturing_settings', 'memberships', 'memberships_access',
);
const ADMIN: Record<string, boolean> = {
  ...MANAGER,
  ...on('settings_roles', 'settings_users', 'settings_legal_documents', 'invoicing', 'accounting', 'payroll', 'taxes'),
};
const CASHIER = on('pos', 'orders', 'orders_sales', 'orders_reservations', 'dispatch', 'products', 'customers');
const SUPERVISOR = on(
  'products', 'settings_price_tiers', 'orders', 'orders_reservations', 'dispatch', 'inventory', 'inventory_locations',
  'customers', 'restaurant_ops', 'restaurant_ops_kds',
);
const ACCOUNTANT = on('invoicing', 'accounting', 'taxes', 'payroll', 'reports');

function setUp(person: Person): { center: SettingsCenterService; menuFilter: MenuFilterService } {
  const { role, panel = {}, permissions = [], industries = ['retail'], storePanel = {}, fiscalScope = 'STORE', hidden, kitchenMode } = person;
  const isOwner = role === 'owner';
  const settings = {
    general: { industries },
    panel_ui: { STORE_ADMIN: storePanel },
    ...(kitchenMode ? { restaurant: { kitchen_mode: kitchenMode } } : {}),
  };
  const areas = ['invoicing', 'accounting', 'payroll'];
  const visible = Object.keys(isOwner ? ADMIN : panel).filter((key) => isOwner || panel[key]);
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [
      provideRouter([]),
      {
        provide: AuthFacade,
        useValue: {
          getVisibleModules$: () => of(visible.filter((key) => storePanel[key] !== false)),
          userSettings: signal({ config: hidden ? { panel_hidden: { STORE_ADMIN: hidden } } : {} }),
          userStoreType$: of('hybrid'),
          userIndustries$: of(industries),
          storeSettings$: of(settings),
          userOrganization$: of({ operating_scope: 'STORE', fiscal_scope: fiscalScope }),
          activeFiscalAreas$: of(areas),
          currentAppPanelUi$: of(panel),
          userPermissions$: of(permissions),
          fiscalScope: signal(fiscalScope),
          operatingScope: signal('STORE'),
          activeFiscalAreas: signal(areas),
          fiscalStatus: signal(null),
          storeSettings: signal(settings),
          userIndustries: signal(industries),
          userStoreType: signal('hybrid'),
          currentAppPanelUi: signal(panel),
          selectedAppType: signal('STORE_ADMIN'),
          hasPermission: (permission: string) => permissions.includes(permission),
          isModuleVisible: (key: string) => visible.includes(key),
          hasAnyRole: (list: string[]) => list.includes(role),
          hasAnyPermission: (list: string[]) => list.some((permission) => permissions.includes(permission)),
          isOwner: () => isOwner,
          isAdmin: () => role === 'admin',
          isRestaurant: () => industries.includes('restaurant'),
          isHospitality: () => industries.includes('hospitality'),
          isGym: () => industries.includes('gym'),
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
      { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['info']) },
    ],
  });
  return { center: TestBed.inject(SettingsCenterService), menuFilter: TestBed.inject(MenuFilterService) };
}

const accessOf = (person: Person): Promise<SettingsAccess> => setUp(person).center.loadAccess();
const sectionIds = (access: SettingsAccess): string[] => access.sections.map((section) => section.id);
const entryIds = (access: SettingsAccess): string[] => access.entries.map((entry) => entry.id);
const groupIds = (access: SettingsAccess): string[] =>
  access.sections.flatMap((section) => section.groups.map((group) => group.id));
const routes = (items: readonly MenuItem[]): string[] =>
  items.flatMap((item) => [...(item.route ? [item.route] : []), ...routes(item.children ?? [])]);

const PAYMENT_METHODS = 'store:payment_methods:manage';
const CHANNELS = 'store:social_sales:read';

const PEOPLE: Record<string, Person> = {
  dueño: { role: 'owner', panel: {}, industries: ['restaurant', 'hospitality'] },
  administrador: { role: 'admin', panel: ADMIN, permissions: ['invoicing:read', 'store:payments:view', 'store:templates:read', PAYMENT_METHODS, CHANNELS] },
  'administrador sin panel de configuración': { role: 'admin', panel: { ...ADMIN, settings: false } },
  gerente: { role: 'manager', panel: MANAGER, permissions: ['store:payments:view', PAYMENT_METHODS, CHANNELS], industries: ['restaurant'] },
  supervisor: { role: 'supervisor', panel: SUPERVISOR, industries: ['restaurant'] },
  cajero: { role: 'cashier', panel: CASHIER },
  contador: { role: 'accountant', panel: ACCOUNTANT, permissions: ['invoicing:read'] },
  'solo usuarios': { role: 'employee', panel: on('settings', 'settings_users'), permissions: ['store:users:update'] },
};

describe('Lista única de ajustes', () => {
  it('ningún ajuste, grupo ni sección se repite', () => {
    const ids = SETTINGS_ENTRIES.map((entry) => entry.id);
    expect(ids.length).toBe(new Set(ids).size);
    const names = SETTINGS_ENTRIES.map((entry) => entry.name);
    expect(names.length).toBe(new Set(names).size);
    const groups = SETTINGS_SECTIONS.flatMap((section) => section.groups.map((group) => group.id));
    expect(groups.length).toBe(new Set(groups).size);
    const sections = SETTINGS_SECTIONS.map((section) => section.id);
    expect(sections.length).toBe(new Set(sections).size);
  });

  it('cada ajuste tiene dirección y una entrada real del menú que decide su acceso', () => {
    const menu = new Set(routes(STORE_ADMIN_MENU_ITEMS));
    for (const { id, group } of SETTINGS_ENTRIES) {
      expect(menu.has(group.menu)).withContext(`${id} → ${group.menu}`).toBeTrue();
      expect(group.route.startsWith('/admin/')).withContext(id).toBeTrue();
    }
  });

  it('cubre todas las opciones de Configuración de hoy; Apariencia se retira (P6)', () => {
    const today = routes(STORE_ADMIN_MENU_ITEMS.find((item) => item.label === 'Configuración')!.children!);
    const covered = new Set(SETTINGS_ENTRIES.map((entry) => entry.group.menu));
    expect(today.filter((route) => !covered.has(route) && route !== '/admin/settings/appearance')).toEqual([]);
  });
});

describe('Acceso a Configuración por rol', () => {
  for (const [name, person] of Object.entries(PEOPLE)) {
    it(`${name}: nada de lo que ve está fuera de su menú, y no pierde ninguna opción`, async () => {
      const { center, menuFilter } = setUp(person);
      const access = await center.loadAccess();
      const menu = await firstValueFrom(menuFilter.filterMenuItems([...STORE_ADMIN_MENU_ITEMS]));
      const visible = new Set(routes(menu));
      for (const { id, group } of access.entries) {
        expect(visible.has(group.menu)).withContext(id).toBeTrue();
        expect(menuFilter.canOpenFiscalRoute(group.route, 'store')).withContext(id).toBeTrue();
      }
      const own = routes(menu.find((item) => item.label === 'Configuración')?.children ?? []);
      const shown = new Set(access.entries.map((entry) => entry.group.menu));
      const lost = own.filter(
        (route) =>
          route !== '/admin/settings/appearance' &&
          !shown.has(route) &&
          menuFilter.canOpenFiscalRoute(route, 'store'),
      );
      expect(lost).toEqual([]);
    });
  }

  it('una dirección vieja nunca lleva a nadie a un lugar que no puede abrir', async () => {
    for (const [name, person] of Object.entries(PEOPLE)) {
      const { sections } = await accessOf(person);
      const router = TestBed.inject(Router);
      const pages = new Set(
        sections.flatMap((section) => section.groups.map((group) => settingsTabRoute(section.id, settingsTabOf(group).id))),
      );
      for (const { group } of SETTINGS_ENTRIES.filter((entry) => entry.group.route.startsWith('/admin/settings/'))) {
        const url = movedSettingsUrl(router.createUrlTree([group.route], { fragment: group.fragment }), sections, router);
        const path = url && router.serializeUrl(url).split(/[?#]/)[0];
        expect(!path || pages.has(path) || (path === '/admin/configuracion' && sections.length > 0))
          .withContext(`${name}: ${group.id} → ${path}`)
          .toBeTrue();
      }
    }
  });

  it('el dueño conserva Datos, Usuarios y Módulos aunque los hayan apagado', async () => {
    const access = await accessOf({
      role: 'owner',
      panel: { settings: false, settings_general: false, settings_users: false },
      storePanel: { settings: false, settings_general: false, settings_users: false },
    });
    expect(groupIds(access)).toEqual(jasmine.arrayContaining(['datos', 'usuarios', 'modulos', 'modulo-apps']));
  });

  it('QUI-1392 · ocultar algo en «Mi panel» lo saca del menú, pero no de Configuración', async () => {
    type Hidden = NonNullable<Person['hidden']>;
    const whole: Hidden = { modules: ['settings', 'finance'], submodules: {} };
    const inside: Hidden = {
      modules: [],
      submodules: { settings: ['settings_general', 'settings_roles', 'settings_payments'] },
    };
    // Al dueño el menú nunca le quita «Configuración» entera.
    const cases: [string, Hidden[]][] = [['administrador', [whole, inside]], ['dueño', [inside]]];
    for (const [name, hiddenSets] of cases) {
      const before = await accessOf(PEOPLE[name]);
      expect(groupIds(before)).withContext(name).toEqual(jasmine.arrayContaining(['datos', 'roles', 'metodos-pago']));
      for (const hidden of hiddenSets) {
        const { center, menuFilter } = setUp({ ...PEOPLE[name], hidden });
        const menu = await firstValueFrom(menuFilter.filterMenuItems([...STORE_ADMIN_MENU_ITEMS]));
        expect(routes(menu)).withContext(name).not.toContain('/admin/settings/roles');
        const access = await center.loadAccess();
        expect(groupIds(access)).withContext(name).toEqual(groupIds(before));
        expect(entryIds(access)).withContext(name).toEqual(entryIds(before));
      }
    }
  });

  it('el administrador no ve lo exclusivo del dueño', async () => {
    const access = await accessOf(PEOPLE['administrador']);
    expect(groupIds(access)).toContain('modulos');
    expect(groupIds(access)).toContain('agentes');
    expect(groupIds(access)).not.toContain('modulo-apps');
  });

  it('el gerente ve lo suyo, sin Usuarios, Roles ni Inteligencia artificial', async () => {
    const access = await accessOf(PEOPLE['gerente']);
    expect(sectionIds(access)).toEqual(jasmine.arrayContaining(['negocio', 'ventas', 'caja', 'pagos', 'industria']));
    expect(sectionIds(access)).not.toContain('ia');
    for (const hidden of ['usuarios', 'roles', 'dian', 'documentos-legales']) {
      expect(groupIds(access)).withContext(hidden).not.toContain(hidden);
    }
  });

  it('cajero, supervisor, contador y quien la tiene apagada no ven nada, ni enlaces a sus módulos', async () => {
    for (const name of ['cajero', 'supervisor', 'contador', 'administrador sin panel de configuración']) {
      const access = await accessOf(PEOPLE[name]);
      expect(access.sections).withContext(name).toEqual([]);
      expect(access.entries).withContext(name).toEqual([]);
    }
  });

  it('T37.6 · quien solo maneja Usuarios no ve Métodos de pago; con su permiso, sí', async () => {
    const person = PEOPLE['solo usuarios'];
    const access = await accessOf(person);
    expect(groupIds(access)).toEqual(['usuarios']);
    expect(entryIds(access)).toEqual(['usuarios']);
    const permissions = [...person.permissions!, PAYMENT_METHODS];
    expect(groupIds(await accessOf({ ...person, permissions }))).toEqual(['usuarios', 'metodos-pago']);
  });

  it('T37.6 · dueño, administrador y gerente conservan Métodos de pago', async () => {
    for (const name of ['dueño', 'administrador', 'gerente']) {
      expect(groupIds(await accessOf(PEOPLE[name]))).withContext(name).toContain('metodos-pago');
    }
  });

  describe('Impresoras (Vendix Print)', () => {
    const read = ['store:vendix_print:read'];
    const withPrinters = (name: string, extra: Partial<Person> = {}): Person => {
      const person = PEOPLE[name];
      return { ...person, ...extra, permissions: [...(person.permissions ?? []), ...read] };
    };

    it('dueño, administrador y gerente la ven en Plantillas, junto a lo de siempre', async () => {
      for (const name of ['dueño', 'administrador', 'gerente']) {
        const before = groupIds(await accessOf(PEOPLE[name])).filter((id) => id !== 'impresoras');
        const after = groupIds(await accessOf(withPrinters(name)));
        expect(after).withContext(name).toContain('impresoras');
        expect(after.filter((id) => id !== 'impresoras')).withContext(name).toEqual(before);
      }
    });

    it('va justo después de Impresión', async () => {
      const { sections } = await accessOf(PEOPLE['dueño']);
      expect(sections.find(({ id }) => id === 'plantillas')?.groups.map(({ label }) => label)).toEqual([
        'Impresión', 'Impresoras', 'Correo', 'WhatsApp',
      ]);
    });

    it('sin Configuración o sin Plantillas la conserva, sin abrirle nada más', async () => {
      const only = await accessOf(withPrinters('administrador sin panel de configuración'));
      expect(groupIds(only)).toEqual(['impresoras']);
      expect(entryIds(only)).toEqual(['impresoras']);
      const store = await accessOf(withPrinters('gerente', { storePanel: { settings: false } }));
      expect(entryIds(store)).toEqual(['impresoras']);

      const panel = { ...ADMIN, settings_templates: false };
      const { sections } = await accessOf(withPrinters('administrador', { panel }));
      expect(sections.find(({ id }) => id === 'plantillas')?.groups.map(({ id }) => id)).toEqual(['impresoras']);
    });

    it('quien solo imprime no la ve', async () => {
      for (const name of ['administrador', 'gerente', 'cajero', 'supervisor']) {
        const person = { ...PEOPLE[name], permissions: ['store:vendix_print:print'] };
        expect(entryIds(await accessOf(person))).withContext(name).not.toContain('impresoras');
      }
    });

    it('la clave vieja de un panel guardado no cambia nada', async () => {
      for (const saved of [true, false]) {
        const panel = { ...ADMIN, tools_vendix_print: saved };
        expect(groupIds(await accessOf(withPrinters('administrador', { panel })))).toContain('impresoras');
        expect(groupIds(await accessOf({ ...PEOPLE['administrador'], panel }))).not.toContain('impresoras');
      }
    });
  });

  it('Cajas se encuentra en el buscador, pero no es una sección (P5)', async () => {
    const person: Person = { role: 'employee', panel: on('settings', 'settings_cash_registers') };
    const access = await accessOf({ ...person, permissions: [PAYMENT_METHODS] });
    expect(entryIds(access)).toContain('cajas');
    expect(groupIds(access)).toEqual(['metodos-pago']);
  });

  it('una opción apagada para toda la tienda desaparece para el administrador', async () => {
    const person = PEOPLE['administrador'];
    const access = await accessOf({ ...person, storePanel: { settings_users: false } });
    expect(groupIds(await accessOf(person))).toContain('usuarios');
    expect(groupIds(access)).not.toContain('usuarios');
  });

  it('cada tienda ve solo los ajustes de sus industrias', async () => {
    const industry = async (...industries: string[]) => groupIds(await accessOf({ role: 'owner', industries }));
    const retail = await industry('retail');
    for (const hidden of [
      'restaurante', 'cocina', 'tiempos-cocina', 'hoteleria', 'gimnasio', 'manufactura', 'servicios-exentos',
      'pedidos-programados', 'adiciones', 'reservas', 'equipo-servicio',
    ]) {
      expect(retail).withContext(hidden).not.toContain(hidden);
    }
    // It also sets the promised time of any order, so it is not of one industry.
    expect(retail).toContain('tiempos-pedido');
    const both = await industry('restaurant', 'hospitality');
    expect(both).toEqual(jasmine.arrayContaining(['restaurante', 'cocina', 'tiempos-cocina', 'hoteleria', 'correos-huesped']));
    expect(both).not.toContain('gimnasio');
    expect(await industry('gym')).toContain('gimnasio');
    expect(both).toEqual(jasmine.arrayContaining(['servicios-exentos', 'pedidos-programados', 'adiciones']));
    expect(await industry('manufacturing')).toContain('pedidos-programados');

    expect(retail).toEqual(jasmine.arrayContaining(['despachos', 'reparto']));
    for (const hidden of ['reservas', 'equipo-servicio', 'reparto']) {
      expect(both).withContext(hidden).not.toContain(hidden);
    }
    const service = await industry('service');
    expect(service).toEqual(jasmine.arrayContaining(['reservas', 'equipo-servicio']));
    expect(service).not.toContain('despachos');
    expect(await industry('restaurant', 'retail')).toContain('despachos');
  });

  it('un restaurante abre Despachos y sus platos, sin el resto del módulo de despacho', async () => {
    const open = async (...industries: string[]) => accessOf({ role: 'owner', industries });
    const restaurant = await open('restaurant');
    expect(groupIds(restaurant)).toEqual(jasmine.arrayContaining(['despachos', 'despacho-platos']));
    expect(groupIds(restaurant)).not.toContain('reparto');
    expect(groupIds(restaurant)).not.toContain('envios');
    // Destino de «Cambiar en Industria → Despachos».
    expect(entryIds(restaurant)).toContain('tiquete-despacho');
    const industria = restaurant.sections.find((section) => section.id === 'industria')!;
    expect(settingsTabRoute('industria', settingsTabOf(industria.groups.find((g) => g.id === 'despachos')!).id))
      .toContain('despachos');

    const retail = groupIds(await open('retail'));
    expect(retail).toContain('despachos');
    expect(retail).not.toContain('despacho-platos');

    const gym = groupIds(await open('gym'));
    expect(gym).not.toContain('despachos');
    expect(gym).not.toContain('despacho-platos');
  });

  it('QUI-1514 · qué incluir en la comanda está en «Cocina» si se imprime; en Virtual no (QUI-1518)', async () => {
    const kitchen = async (kitchenMode?: Person['kitchenMode'], industries = ['restaurant']) =>
      groupIds(await accessOf({ role: 'owner', industries, kitchenMode }));

    const physical = await kitchen('physical');
    expect(physical).toEqual(jasmine.arrayContaining(['cocina', 'comanda-en-papel']));
    expect(physical).not.toContain('pantallas-cocina');
    expect(await kitchen('hybrid')).toEqual(jasmine.arrayContaining(['comanda-en-papel', 'pantallas-cocina']));
    for (const mode of [undefined, 'virtual'] as const) {
      const withScreen = await kitchen(mode);
      expect(withScreen).withContext(`${mode}`).toContain('pantallas-cocina');
      expect(withScreen).withContext(`${mode}`).not.toContain('comanda-en-papel');
    }
    expect(await kitchen('physical', ['retail'])).not.toContain('comanda-en-papel');

    const manager = (permissions: string[]) =>
      accessOf({ role: 'manager', panel: MANAGER, industries: ['restaurant'], kitchenMode: 'physical', permissions });
    expect(groupIds(await manager([]))).not.toContain('comanda-en-papel');
    expect(entryIds(await manager(['store:settings:update']))).toContain('comanda-sin-preparar');
  });

  it('la tarjeta de Industria nombra las industrias activas', async () => {
    const hint = async (...industries: string[]) =>
      (await accessOf({ role: 'owner', industries })).sections.find((section) => section.id === 'industria')?.hint;
    expect(await hint('restaurant', 'hospitality')).toBe('Restaurante · Hotelería');
    expect(await hint('gym')).toBe('Gimnasio');
    expect(await hint('retail')).toBe('Lo propio de tu negocio');
  });

  it('la validación automática y el correo piden el permiso de su pantalla', async () => {
    const panel = { ...ADMIN, customers_inbox: true };
    const without = groupIds(await accessOf({ role: 'admin', panel }));
    expect(without).not.toContain('validacion-pagos');
    expect(without).not.toContain('correo');
    const permissions = ['store:payments:view', 'store:settings:update'];
    expect(groupIds(await accessOf({ role: 'admin', panel, permissions }))).toContain('validacion-pagos');
  });

  it('datos fiscales y perfiles de cotización piden su módulo y el permiso de su pantalla', async () => {
    const panel = { ...ADMIN, orders_quotations: true, fiscal_operations: true };
    const permissions = ['store:settings:fiscal_data:read', 'store:quotations:read'];
    const both = ['datos-fiscales', 'cotizaciones'];
    expect(groupIds(await accessOf({ role: 'admin', panel, permissions }))).toEqual(jasmine.arrayContaining(both));
    for (const person of [{ panel }, { panel: ADMIN, permissions }]) {
      const access = groupIds(await accessOf({ role: 'admin', ...person }));
      for (const id of both) expect(access).withContext(id).not.toContain(id);
    }
  });

  it('QUI-1441 · el RNT se puede escribir aunque la identidad fiscal sea de la organización', async () => {
    const panel = { ...ADMIN, fiscal_operations: true };
    const permissions = ['store:settings:fiscal_data:read'];
    for (const fiscalScope of ['STORE', 'ORGANIZATION'] as const) {
      const access = await accessOf({ role: 'admin', panel, permissions, fiscalScope });
      expect(entryIds(access)).withContext(fiscalScope).toContain('rnt');
      expect(entryIds(access).includes('datos-fiscales')).withContext(fiscalScope).toBe(fiscalScope === 'STORE');
    }
    expect(entryIds(await accessOf({ role: 'owner', fiscalScope: 'ORGANIZATION' }))).toContain('rnt');
    expect(entryIds(await accessOf({ role: 'admin', panel }))).not.toContain('rnt');
  });

  it('la recepción de documentos pide el permiso de su buzón', async () => {
    const received = async (permissions: string[]) =>
      entryIds(await accessOf({ role: 'admin', panel: ADMIN, permissions })).includes('recepcion-documentos');
    expect(await received(['invoicing:read'])).toBeFalse();
    expect(await received(['invoicing:received:read'])).toBeTrue();
  });

  it('consultar el acceso no cambia el árbol del menú que leen los guards', async () => {
    const { center, menuFilter } = setUp(PEOPLE['administrador']);
    const sidebar: MenuItem[] = [{ label: 'Apps', icon: 'app-window', children: [] }];
    menuFilter.registerMenuTree(sidebar);
    await center.loadAccess();
    TestBed.tick();
    expect(menuFilter.currentMenuTree()).toBe(sidebar);
  });

  it('las señales llegan a lo mismo que la carga para los guards', async () => {
    const { center } = setUp(PEOPLE['gerente']);
    const loaded = await center.loadAccess();
    TestBed.tick();
    expect(center.sections()).toEqual(loaded.sections);
    expect(center.entries()).toEqual(loaded.entries);
  });
});

describe('settingsCenterGuard', () => {
  const open = async (person: Person, section?: string): Promise<string | true> => {
    setUp(person);
    const route = { paramMap: convertToParamMap(section ? { section } : {}), data: {} } as unknown as ActivatedRouteSnapshot;
    const result = await TestBed.runInInjectionContext(() => settingsCenterGuard(route, {} as RouterStateSnapshot));
    return result === true ? true : TestBed.inject(Router).serializeUrl(result as UrlTree);
  };

  it('abre la portada y las secciones de quien las tiene', async () => {
    expect(await open(PEOPLE['administrador'])).toBeTrue();
    expect(await open(PEOPLE['administrador'], 'ventas')).toBeTrue();
  });

  it('QUI-1392 · quien ocultó Configuración en «Mi panel» la abre por enlace directo', async () => {
    const hidden = { modules: ['settings'], submodules: {} };
    expect(await open({ ...PEOPLE['administrador'], hidden })).toBeTrue();
    expect(await open({ ...PEOPLE['administrador'], hidden }, 'negocio')).toBeTrue();
  });

  it('quien solo tiene Impresoras entra a Plantillas y a ninguna otra sección', async () => {
    const person = { ...PEOPLE['administrador sin panel de configuración'], permissions: ['store:vendix_print:read'] };
    expect(await open(person, 'plantillas')).toBeTrue();
    expect(await open(person, 'ventas')).toBe('/admin/configuracion');
  });

  it('quien solo puede conectar su IA entra a Conectores y a ninguna otra sección', async () => {
    const person = { ...PEOPLE['cajero'], permissions: ['store:integrations:mcp'] };
    expect(groupIds(await accessOf(person))).toEqual(['conexion-ia']);
    expect(await open(person, 'conectores')).toBeTrue();
    expect(await open(person, 'ventas')).toBe('/admin/configuracion');
  });

  it('por enlace directo, una sección ajena o inexistente vuelve a la portada', async () => {
    expect(await open(PEOPLE['solo usuarios'], 'ventas')).toBe('/admin/configuracion');
    expect(await open(PEOPLE['administrador'], 'no-existe')).toBe('/admin/configuracion');
  });

  it('sin Configuración, sale a su primer módulo con un aviso', async () => {
    expect(await open(PEOPLE['cajero'], 'ventas')).toBe('/admin/pos');
    expect(TestBed.inject(ToastService).info).toHaveBeenCalled();
  });
});
