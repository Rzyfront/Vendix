import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { LoadChildrenCallback, Route, Router, Routes, provideRouter } from '@angular/router';

import { storeAdminRoutes } from '../../../../routes/private/store_admin.routes';
import { orgAdminRoutes } from '../../../../routes/private/org_admin.routes';
import {
  FISCAL_CLOSE_FIX_LINK_HINTS,
  FISCAL_CONFIG_LINK_HINTS,
  FiscalChecklistRouteOptions,
  fiscalChecklistRoute,
  fiscalChecklistRouteMap,
} from './fiscal-checklist-route.util';

/**
 * C1 (H9) — every route of the checklist map navigates in the REAL store and
 * organization routers, and the map covers exactly the hints the backend emits.
 *
 * Mirror of the backend (read only, update both sides together):
 * - close checks: `apps/backend/src/domains/fiscal-operations/constants/fiscal-close-checks.ts`
 *   (`fix_link_hint` of `FISCAL_CLOSE_CHECK_DEFINITIONS`);
 * - config checklist: `link_hint` of `FiscalConfigChecklistService`.
 */
const BACKEND_CLOSE_FIX_LINK_HINTS = [
  'dian_invoices',
  'support_documents',
  'payroll_runs',
  'bank_reconciliations',
  'inventory_valuation',
  'tax_declarations',
  'journal_entries',
  'trial_balance',
  'receivables',
  'payables',
  'fiscal_periods',
];

const BACKEND_CONFIG_LINK_HINTS = [
  'settings/fiscal',
  'fiscal/dian',
  'accounting/chart-of-accounts',
  'accounting/periods',
  'taxes',
  'accounting/mappings',
  'fiscal/withholding',
  'invoicing/resolutions',
  'fiscal/uvt',
  'payroll/settings',
];

/** Hints with no screen in the organization panel (no «Ir a arreglar»). */
const ORG_WITHOUT_SCREEN = ['bank_reconciliations', 'inventory_valuation'];

@Component({ standalone: true, template: '' })
class StubPageComponent {}

/** Top-level `/admin/<segment>` the map points to: only those are loaded. */
const MAP_SEGMENTS = new Set(['fiscal', 'taxes', 'invoicing', 'accounting', 'payroll', 'cartera']);

function adminChildren(routes: Routes): Routes {
  const admin = (routes as Route[]).find((route) => route.path === 'admin' && route.children);
  if (!admin?.children) throw new Error('admin node not found');
  return admin.children.filter((route) => MAP_SEGMENTS.has(route.path ?? ''));
}

/**
 * Real route tree with its real lazy `loadChildren` resolved, pages swapped for
 * a stub and guards/providers stripped (they need the session and feature
 * stores; the panel guard is covered by its own spec). Paths, redirects and
 * nesting stay the shipped ones.
 */
async function resolved(routes: Routes): Promise<Routes> {
  const out: Route[] = [];
  for (const route of routes as Route[]) {
    const base: Route = {
      path: route.path,
      pathMatch: route.pathMatch,
      matcher: route.matcher,
      data: route.data,
    };
    if (route.redirectTo !== undefined) {
      out.push({ ...base, redirectTo: route.redirectTo });
      continue;
    }
    let children = route.children;
    if (route.loadChildren) {
      const loaded = await (route.loadChildren as LoadChildrenCallback)();
      children = Array.isArray(loaded) ? (loaded as Routes) : undefined;
    }
    const node: Route = { ...base };
    if (children) node.children = await resolved(children);
    if (route.component || route.loadComponent || (route.loadChildren && !children)) {
      node.component = StubPageComponent;
    }
    out.push(node);
  }
  return out;
}

async function routerFor(routes: Routes): Promise<Router> {
  const children = await resolved(adminChildren(routes));
  TestBed.resetTestingModule();
  TestBed.configureTestingModule({
    providers: [provideRouter([{ path: 'admin', children }])],
  });
  return TestBed.inject(Router);
}

async function expectNavigates(router: Router, url: string): Promise<void> {
  let ok = false;
  let error: unknown = null;
  try {
    ok = await router.navigateByUrl(url);
  } catch (err) {
    error = err;
  }
  expect(error).withContext(`${url}: ${String(error)}`).toBeNull();
  expect(ok).withContext(url).toBeTrue();
  expect(router.url.split('?')[0].startsWith(url)).withContext(`${url} → ${router.url}`).toBeTrue();
}

describe('fiscalChecklistRoute', () => {
  describe('cubre exactamente los hints del backend', () => {
    it('los fix_link_hint del cierre del mes son los del backend', () => {
      expect<string[]>([...FISCAL_CLOSE_FIX_LINK_HINTS].sort()).toEqual([...BACKEND_CLOSE_FIX_LINK_HINTS].sort());
    });

    it('los link_hint del checklist de configuración son los del backend', () => {
      expect<string[]>([...FISCAL_CONFIG_LINK_HINTS].sort()).toEqual([...BACKEND_CONFIG_LINK_HINTS].sort());
    });

    it('el mapa no tiene hints de más ni de menos', () => {
      const expected = [...BACKEND_CLOSE_FIX_LINK_HINTS, ...BACKEND_CONFIG_LINK_HINTS].sort();
      expect(Object.keys(fiscalChecklistRouteMap({ scope: 'store' })).sort()).toEqual(expected);
      expect(Object.keys(fiscalChecklistRouteMap({ scope: 'organization' })).sort()).toEqual(expected);
    });

    it('cada hint del backend tiene ruta en tienda; en organización solo faltan las pantallas que no existen', () => {
      for (const hint of [...BACKEND_CLOSE_FIX_LINK_HINTS, ...BACKEND_CONFIG_LINK_HINTS]) {
        expect(fiscalChecklistRoute(hint, { scope: 'store' })).withContext(`tienda ${hint}`).not.toBeNull();
        const org = fiscalChecklistRoute(hint, { scope: 'organization' });
        if (ORG_WITHOUT_SCREEN.includes(hint)) {
          expect(org).withContext(`organización ${hint}`).toBeNull();
        } else {
          expect(org).withContext(`organización ${hint}`).not.toBeNull();
        }
      }
    });
  });

  describe('cada ruta del mapa navega en el router real', () => {
    const panels: { name: string; routes: Routes; options: FiscalChecklistRouteOptions[] }[] = [
      { name: 'tienda (store_admin)', routes: storeAdminRoutes, options: [{ scope: 'store' }] },
      {
        name: 'organización (org_admin)',
        routes: orgAdminRoutes,
        options: [
          { scope: 'organization' },
          { scope: 'organization', orgDefersToStores: true },
        ],
      },
    ];

    for (const panel of panels) {
      it(`${panel.name}`, async () => {
        const router = await routerFor(panel.routes);
        const urls = new Set<string>();
        for (const options of panel.options) {
          for (const route of Object.values(fiscalChecklistRouteMap(options))) {
            if (route) urls.add(route);
          }
        }
        expect(urls.size).toBeGreaterThan(0);
        for (const url of urls) await expectNavigates(router, url);
      });
    }

    it('una ruta inexistente no navega (el spec sí detecta un renombre)', async () => {
      const router = await routerFor(storeAdminRoutes);
      await expectAsync(router.navigateByUrl('/admin/payroll/no-existe-xyz')).toBeRejected();
    });
  });

  it('fiscal/dian va al asistente de activación; con fiscal_scope STORE a la vista por tienda', () => {
    expect(fiscalChecklistRoute('fiscal/dian', { scope: 'store' })).toBe('/admin/invoicing/activation');
    expect(
      fiscalChecklistRoute('fiscal/dian', { scope: 'organization', orgDefersToStores: true }),
    ).toBe('/admin/invoicing/dian-config');
  });

  it('sin hint o con un hint desconocido no hay destino', () => {
    expect(fiscalChecklistRoute(undefined, { scope: 'store' })).toBeNull();
    expect(fiscalChecklistRoute('desconocido', { scope: 'store' })).toBeNull();
    expect(fiscalChecklistRoute('toString', { scope: 'store' })).toBeNull();
  });
});
