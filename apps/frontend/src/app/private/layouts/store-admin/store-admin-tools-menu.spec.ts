import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { type Route, Router, provideRouter } from '@angular/router';
import { firstValueFrom, of, take } from 'rxjs';

import { AccessGateService } from '../../../core/services/access-gate.service';
import { IndustryPaywallService } from '../../../core/services/industry-paywall.service';
import {
  MenuFilterService,
  PANEL_UI_NO_ACCESS_ROUTE,
} from '../../../core/services/menu-filter.service';
import { SubscriptionAccessService } from '../../../core/services/subscription-access.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { resolveStoreModule } from '../../../shared/constants/store-module-catalog.constant';
import { storeAdminRoutes } from '../../../routes/private/store_admin.routes';
import { PRINTERS_ROUTE } from '../../modules/store/settings/center/settings-center.constant';
import { STORE_ADMIN_MENU_ITEMS } from './store-admin-menu-items';

@Component({ standalone: true, template: '' })
class StubPageComponent {}

const setUp = (
  permissions: string[],
  panelUi: Record<string, boolean>,
  storePanel: Record<string, boolean> = {},
  isAdmin = false,
): MenuFilterService => {
  const settings = { panel_ui: { STORE_ADMIN: storePanel } };
  const keys = Object.keys(panelUi).filter((key) => panelUi[key]);
  const organization = { operating_scope: 'STORE', fiscal_scope: 'STORE' };
  TestBed.configureTestingModule({
    providers: [
      {
        provide: AuthFacade,
        useValue: {
          getVisibleModules$: () => of(keys),
          userStoreType$: of('physical'),
          userIndustries$: of(['retail']),
          storeSettings$: of(settings),
          userOrganization$: of(organization),
          activeFiscalAreas$: of([]),
          currentAppPanelUi$: of(panelUi),
          userPermissions$: of(permissions),
          fiscalScope: signal('STORE'),
          operatingScope: signal('STORE'),
          activeFiscalAreas: signal([]),
          fiscalStatus: signal(null),
          storeSettings: signal(settings),
          userIndustries: signal(['retail']),
          userStoreType: signal('physical'),
          currentAppPanelUi: signal(panelUi),
          selectedAppType: signal('STORE_ADMIN'),
          storeHasPqrs: signal(false),
          hasPermission: (p: string) => permissions.includes(p),
          hasAnyPermission: (list: string[]) => list.some((p) => permissions.includes(p)),
          hasAnyRole: () => false,
          isModuleVisible: (key: string) => keys.includes(key),
          isOwner: () => false,
          isAdmin: () => isAdmin,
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

const menuOf = (filter: MenuFilterService) =>
  firstValueFrom(filter.filterMenuItems([...STORE_ADMIN_MENU_ITEMS]).pipe(take(1)));
const settingsOf = async (filter: MenuFilterService): Promise<string[] | undefined> =>
  (await menuOf(filter))
    .find((item) => item.label === 'Configuración')
    ?.children?.map((child) => child.label);

/** Vendix Print vive en Configuración → Plantillas → Impresoras, no en un módulo. */
describe('STORE_ADMIN menu — Impresoras (Vendix Print)', () => {
  const READ = ['store:vendix_print:read'];

  it('el menú ya no tiene Herramientas, tampoco con un panel guardado que traiga su clave', async () => {
    for (const saved of [true, false]) {
      const menu = await menuOf(setUp(READ, { pos: true, tools_vendix_print: saved }));
      expect(menu.map((item) => item.label)).not.toContain('Herramientas');
      expect(menu.map((item) => item.label)).toContain('Punto de Venta');
      TestBed.resetTestingModule();
    }
  });

  it('quien configura las impresoras las tiene en Configuración', async () => {
    expect(await settingsOf(setUp(READ, { pos: true }))).toContain('Impresoras');
  });

  it('con Configuración apagada, a la persona o a la tienda, conserva solo Impresoras', async () => {
    const off = { settings: false };
    for (const [panel, store] of [[{ pos: true, ...off }, {}], [{ pos: true }, off]]) {
      const filter = setUp(READ, panel, store);
      expect(await settingsOf(filter)).toEqual(['Impresoras']);
      const tree = [...STORE_ADMIN_MENU_ITEMS];
      expect(filter.closedByOptOutPanel(PRINTERS_ROUTE, tree)).toBeFalse();
      expect(filter.closedByOptOutPanel('/admin/settings/users', tree)).toBeTrue();
      TestBed.resetTestingModule();
    }
  });

  it('quien solo imprime no la ve, aunque su panel traiga encendida la clave vieja', async () => {
    const panel = { pos: true, settings: false, tools_vendix_print: true };
    expect(await settingsOf(setUp(['store:vendix_print:print'], panel))).toBeUndefined();
  });

  it('el asistente la encuentra por su nombre nuevo y el viejo, y solo la ofrece con el permiso', () => {
    const printers = resolveStoreModule('Vendix Print')!;
    expect(printers.route).toBe(PRINTERS_ROUTE);
    expect(resolveStoreModule('impresoras')).toBe(printers);
    expect(setUp(READ, { settings: false }).diagnoseModule(printers.key).visible).toBeTrue();
    TestBed.resetTestingModule();
    const denied = setUp(['store:vendix_print:print'], { pos: true, tools_vendix_print: true });
    expect(denied.diagnoseModule(printers.key).blockedBy).toBe('permission');
    expect(denied.administrationPermissionBlockForUrl(PRINTERS_ROUTE)).not.toBeNull();
  });

  it('con todo lo demás apagado, entra a Impresoras en vez de a «sin acceso»', () => {
    const landing = (permissions: string[], panel: Record<string, boolean>) => {
      const route = setUp(permissions, panel).firstActiveModuleRoute([...STORE_ADMIN_MENU_ITEMS]);
      TestBed.resetTestingModule();
      return route;
    };
    expect(landing(READ, { settings: false })).toBe(PRINTERS_ROUTE);
    expect(landing(['store:vendix_print:print'], { settings: false })).toBe(PANEL_UI_NO_ACCESS_ROUTE);
    // Con un módulo encendido, ese sigue siendo su página de llegada.
    expect(landing(READ, { pos: true, settings: false })).toBe('/admin/pos');
  });
});

describe('STORE_ADMIN menu — Conectores para quien solo puede conectar su IA (QUI-1385)', () => {
  const ROUTE = '/admin/integrations/connectors';
  const MCP = ['store:integrations:mcp'];
  const CASHIER = { pos: true, settings: false };
  const tree = [...STORE_ADMIN_MENU_ITEMS];

  it('con el permiso lo encuentra en Configuración y abre por enlace, sin nada más', async () => {
    const filter = setUp(MCP, CASHIER);
    expect(await settingsOf(filter)).toEqual(['Conectores']);
    expect(filter.closedByOptOutPanel(ROUTE, tree)).toBeFalse();
    expect(filter.diagnoseModule('marketing_social_sales', tree).visible).toBeTrue();
    expect(filter.closedByOptOutPanel('/admin/settings/users', tree)).toBeTrue();
  });

  it('sin el permiso sigue cerrado', async () => {
    const filter = setUp([], CASHIER);
    expect(await settingsOf(filter)).toBeUndefined();
    expect(filter.closedByOptOutPanel(ROUTE, tree)).toBeTrue();
    expect(filter.diagnoseModule('marketing_social_sales', tree).blockedBy).toBe('user_panel_ui');
  });

  it('si la tienda lo apagó para todos, el permiso no lo abre', async () => {
    const filter = setUp(MCP, CASHIER, { marketing_social_sales: false });
    expect(await settingsOf(filter)).toBeUndefined();
    expect(filter.diagnoseModule('marketing_social_sales', tree).blockedBy).toBe('store_panel_ui');
  });

  it('un administrador que lo ocultó no lo recupera', () => {
    const filter = setUp(MCP, CASHIER, {}, true);
    expect(filter.diagnoseModule('marketing_social_sales', tree).blockedBy).toBe('user_panel_ui');
  });

  it('nunca es la página de llegada si hay otra', () => {
    expect(setUp(MCP, CASHIER).firstActiveModuleRoute(tree)).toBe('/admin/pos');
  });
});

describe('Dirección vieja de Vendix Print', () => {
  const admin = (storeAdminRoutes as Route[]).find((route) => route.path === 'admin' && route.children)!;

  for (const old of ['/admin/tools', '/admin/tools/vendix-print']) {
    it(`${old} lleva a Impresoras y conserva parámetros y fragmento`, async () => {
      // Las rutas reales de `admin`, en su orden y sin sus páginas ni guards.
      const children = admin.children!.map((route) =>
        route.redirectTo !== undefined
          ? { path: route.path, pathMatch: route.pathMatch, redirectTo: route.redirectTo }
          : route.path === 'configuracion'
            ? { path: 'configuracion/:section/:page', component: StubPageComponent }
            : route.matcher
              ? { matcher: route.matcher, component: StubPageComponent }
              : { path: route.path, component: StubPageComponent },
      ) as Route[];
      TestBed.configureTestingModule({ providers: [provideRouter([{ path: 'admin', children }])] });
      const router = TestBed.inject(Router);
      await router.navigateByUrl(`${old}?origen=correo#equipos`);
      expect(router.url).toBe(`${PRINTERS_ROUTE}?origen=correo#equipos`);
    });
  }
});
