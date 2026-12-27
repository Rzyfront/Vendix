import { Route, Routes } from '@angular/router';
import { apiPartnerRoutes } from './api_partner.routes';
import { orgAdminRoutes } from './org_admin.routes';
import { storeAdminRoutes } from './store_admin.routes';
import { storeDeliveryRoutes } from './store_delivery.routes';
import { superAdminRoutes } from './super_admin.routes';

/**
 * QUI-1229: el tamaño de la interfaz solo rige mientras vive una pantalla raíz
 * del panel que llama `UiScaleService.applyWhile`. Toda pantalla de primer
 * nivel de las apps internas debe llamarlo; si no, al entrar a ella la
 * interfaz salta a 100 % (pasó con Vex, que vive fuera del layout de tienda).
 *
 * Excepción a propósito: las vistas previas que se cargan dentro de un iframe
 * del editor y deben verse al tamaño real de la tienda en línea.
 */
const UNSCALED_PREVIEWS = new Set([
  'admin/apps/landing/preview-frame',
  'admin/apps/page-preview/:kind',
]);

const APPS: Record<string, Routes> = {
  STORE_ADMIN: storeAdminRoutes,
  ORG_ADMIN: orgAdminRoutes,
  SUPER_ADMIN: superAdminRoutes,
  STORE_DELIVERY: storeDeliveryRoutes,
  API_PARTNER_ADMIN: apiPartnerRoutes,
};

async function componentOf(route: Route): Promise<unknown> {
  if (route.component) return route.component;
  const loaded = await (route.loadComponent as () => Promise<unknown>)();
  return (loaded as { default?: unknown })?.default ?? loaded;
}

describe('Tamaño de la interfaz · pantallas raíz del panel', () => {
  for (const [app, routes] of Object.entries(APPS)) {
    it(`${app}: cada pantalla raíz activa la escala`, async () => {
      const roots = (routes as Route[]).filter(
        (route) => route.component || route.loadComponent,
      );
      expect(roots.length).toBeGreaterThan(0);
      for (const route of roots) {
        const label = route.path ?? '(matcher)';
        const component = (await componentOf(route)) as { name: string };
        const source = String(component);
        if (UNSCALED_PREVIEWS.has(route.path ?? '')) {
          expect(source).withContext(`${label} es vista previa`).not.toContain('.applyWhile(');
        } else {
          expect(source)
            .withContext(`${label} → ${component.name}`)
            .toContain('.applyWhile(');
          // QUI-1395: lectura y listas rige en las mismas pantallas.
          expect(source.match(/\.applyWhile\(/g)?.length)
            .withContext(`${label} → ${component.name}`)
            .toBe(2);
        }
      }
    });
  }
});
