import { TestBed } from '@angular/core/testing';
import { signal } from '@angular/core';
import { Route, Routes } from '@angular/router';
import { MenuFilterService } from '../../core/services/menu-filter.service';
import { AccessGateService } from '../../core/services/access-gate.service';
import { SubscriptionAccessService } from '../../core/services/subscription-access.service';
import { AuthFacade } from '../../core/store/auth/auth.facade';
import { MODULE_INDUSTRIES } from '../../shared/constants/module-industries';
import { STORE_ADMIN_MENU_ITEMS } from '../../private/layouts/store-admin/store-admin-menu-items';
import { workflowsRoutes } from '../../private/modules/store/workflows/routes/workflows.routes';
import { documentsRoutes } from '../../private/modules/store/documents/routes/documents.routes';
import { storeAdminRoutes } from './store_admin.routes';
import { orgAdminRoutes } from './org_admin.routes';

/**
 * apps-f4 S3: every admin route resolves at least one panel_ui key, so the
 * access gate (`canSeeKey`) has a rule for it. Fails when a route is added
 * without a key in `MODULE_ROUTES` / `MODULE_GATE_ROUTES` (STORE) or
 * `ORG_MODULE_ROUTES` (ORG).
 *
 * Exempt on purpose: the shell itself (`''`, the redirect entry) and the
 * escape routes the guards must always let through (`no-access`,
 * `onboarding`). Redirects and pure grouping nodes are skipped (their
 * targets and children are covered), `:param`
 * segments are filled, and a `loadChildren` route is covered by its prefix.
 */
const EXEMPT_SEGMENTS = new Set(['', '**', 'no-access', 'onboarding']);

/**
 * Rutas del panel de TIENDA abiertas a todo el personal: no pertenecen a un
 * módulo de `panel_ui`, así que no tienen key a propósito (el guard las deja
 * pasar al no resolver ninguna). «Uso de IA» (QUI-1476) la abre quien use la IA
 * de la tienda. «Mis notificaciones» pasó a «Mi perfil» y su ruta vieja es solo
 * un redirect.
 */
const OPEN_STAFF_URLS = new Set<string>(['/admin/ai-usage']);

function collectUrls(routes: Routes, prefix: string, out: string[]): string[] {
  for (const route of routes as Route[]) {
    if (route.redirectTo !== undefined) continue;
    const path = route.path ?? '';
    const filled = path
      .split('/')
      .map((segment) => (segment.startsWith(':') ? 'x' : segment))
      .join('/');
    const url = filled ? `${prefix}/${filled}` : prefix;
    const lastSegment = path.split('/').pop() ?? '';
    // A pure grouping node (only `children`, no component) is not navigable
    // by itself: its children are checked instead.
    const navigable = Boolean(
      route.component || route.loadComponent || route.loadChildren,
    );
    if (navigable && !EXEMPT_SEGMENTS.has(path) && !EXEMPT_SEGMENTS.has(lastSegment)) {
      out.push(url);
    }
    if (route.children?.length) collectUrls(route.children, url, out);
  }
  return out;
}

function adminUrls(routes: Routes): string[] {
  const urls: string[] = [];
  for (const route of routes as Route[]) {
    if (!route.path?.startsWith('admin')) continue;
    if (route.path !== 'admin') urls.push(`/${route.path}`);
    if (route.children?.length) collectUrls(route.children, `/${route.path}`, urls);
  }
  return [...new Set(urls)];
}

describe('apps-f4 S3: cobertura de rutas del panel con key', () => {
  let service: MenuFilterService;

  beforeEach(() => {
    TestBed.configureTestingModule({
      providers: [
        MenuFilterService,
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => false,
            isModuleVisible: () => true,
            currentAppPanelUi: signal(null),
            storeSettings: signal(null),
            userIndustries: signal(['retail']),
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
          },
        },
        { provide: SubscriptionAccessService, useValue: { canUseAI: () => () => true } },
      ],
    });
    service = TestBed.inject(MenuFilterService);
  });

  it('«Mi perfil» es de la persona: ningún módulo la cierra', () => {
    for (const app of ['STORE_ADMIN', 'ORG_ADMIN'] as const) {
      for (const url of ['/admin/mi-perfil', '/admin/mi-perfil/seguridad']) {
        expect(service.resolveGateKeysForRoute(url, app)).withContext(`${app} ${url}`).toEqual([]);
      }
    }
  });

  it('toda ruta de store_admin.routes.ts resuelve al menos una key con regla de industria', () => {
    const urls = adminUrls(storeAdminRoutes).filter(
      (url) => !OPEN_STAFF_URLS.has(url),
    );
    expect(urls.length).toBeGreaterThan(50);
    const missing = urls.filter(
      (url) => service.resolveGateKeysForRoute(url, 'STORE_ADMIN').length === 0,
    );
    expect(missing).withContext(`Rutas STORE sin key: ${missing.join(', ')}`).toEqual([]);

    const unmapped = urls
      .flatMap((url) => service.resolveGateKeysForRoute(url, 'STORE_ADMIN'))
      .filter((key) => MODULE_INDUSTRIES[key] === undefined);
    expect([...new Set(unmapped)])
      .withContext('Keys sin entrada en MODULE_INDUSTRIES')
      .toEqual([]);
  });

  it('toda ruta de org_admin.routes.ts resuelve al menos una key con regla de industria', () => {
    const urls = adminUrls(orgAdminRoutes);
    expect(urls.length).toBeGreaterThan(10);
    const missing = urls.filter(
      (url) => service.resolveGateKeysForRoute(url, 'ORG_ADMIN').length === 0,
    );
    expect(missing).withContext(`Rutas ORG sin key: ${missing.join(', ')}`).toEqual([]);

    const unmapped = urls
      .flatMap((url) => service.resolveGateKeysForRoute(url, 'ORG_ADMIN'))
      .filter((key) => MODULE_INDUSTRIES[key] === undefined);
    expect([...new Set(unmapped)])
      .withContext('Keys sin entrada en MODULE_INDUSTRIES')
      .toEqual([]);
  });

  it('flujos-documental S6: las rutas de Flujos y Documentos están registradas y resuelven su key', () => {
    const urls = adminUrls(storeAdminRoutes);
    expect(urls).toContain('/admin/workflows');
    expect(urls).toContain('/admin/documents');
    expect(service.resolveGateKeysForRoute('/admin/workflows/instances/12', 'STORE_ADMIN')).toContain('flows');
    expect(service.resolveGateKeysForRoute('/admin/documents', 'STORE_ADMIN')).toContain('documents');
    expect(service.resolveGateKeysForRoute('/admin/workflows/inbox', 'STORE_ADMIN')).toContain('flows');
    expect(service.resolveGateKeysForRoute('/admin/workflows/integrations', 'STORE_ADMIN')).toContain('flows');
    expect(service.resolveGateKeysForRoute('/admin/workflows/12/board', 'STORE_ADMIN')).toContain('flows');
  });

  // P5.7: each sidebar child of Flujos and Documentos is a registered route of
  // its lazy module (no 404) and resolves its own key plus the parent key.
  const ADMINISTRATION_CHILDREN = STORE_ADMIN_MENU_ITEMS.filter(
    (item) => item.label === 'Flujos' || item.label === 'Documentos',
  ).flatMap((group) =>
    (group.children ?? []).map((child) => ({
      parent: group.panelUiKey!,
      route: child.route!,
      key: child.panelUiKey!,
    })),
  );

  it('P7: Flujos y Documentos tienen 18 hijos en el Sidebar', () => {
    expect(ADMINISTRATION_CHILDREN.length).toBe(18);
  });

  for (const child of [
    '/admin/workflows', '/admin/workflows/inbox', '/admin/workflows/board', '/admin/workflows/insights', '/admin/workflows/templates',
    '/admin/workflows/records', '/admin/workflows/connectors', '/admin/workflows/integrations',
    '/admin/workflows/usage', '/admin/workflows/audit', '/admin/workflows/exports', '/admin/workflows/help',
    '/admin/documents', '/admin/documents/search', '/admin/documents/folders', '/admin/documents/expiring',
    '/admin/documents/retention', '/admin/documents/templates',
  ]) {
    it(`P5.7: ${child} está registrada y resuelve la key del hijo y la del padre`, () => {
      const entry = ADMINISTRATION_CHILDREN.find((c) => c.route === child);
      expect(entry).withContext('hijo del Sidebar').toBeDefined();
      const [, , module, ...rest] = child.split('/');
      const lazy = module === 'workflows' ? workflowsRoutes : documentsRoutes;
      const path = rest.join('/');
      const route = lazy.find((r) => r.path === path);
      expect(route?.loadComponent).withContext(`ruta '${path}' del módulo ${module}`).toBeDefined();
      const keys = service.resolveGateKeysForRoute(child, 'STORE_ADMIN');
      expect(keys).toContain(entry!.key);
      expect(keys).toContain(entry!.parent);
      expect(service.resolveKeysForRoute(child)).toContain(entry!.parent);
    });
  }

  it('P5.7: la solicitud abierta desde «Mis tareas» solo la gobierna el padre', () => {
    expect(service.resolveGateKeysForRoute('/admin/workflows/instances/12', 'STORE_ADMIN')).toEqual(['flows']);
  });

  it('una ruta inventada no resuelve key (el test detecta huecos)', () => {
    expect(service.resolveGateKeysForRoute('/admin/zz-no-existe', 'STORE_ADMIN')).toEqual([]);
  });
});
