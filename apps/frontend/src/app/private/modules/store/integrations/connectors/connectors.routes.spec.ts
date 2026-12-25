import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, type Routes, provideRouter } from '@angular/router';

import { storeAdminRoutes } from '../../../../../routes/private/store_admin.routes';
import { resolveStoreModule } from '../../../../../shared/constants/store-module-catalog.constant';
import { SETTINGS_CENTER_ROUTES } from '../../settings/center/settings-center.routes';

@Component({ standalone: true, template: '' })
class BlankPage {}

/** Same paths and redirects, without guards nor screens. */
const bare = (routes: Routes): Routes =>
  routes.map(({ path, pathMatch, redirectTo }) =>
    redirectTo === undefined
      ? { path: path === ':section' ? ':section/:page' : path, pathMatch, component: BlankPage }
      : { path, pathMatch, redirectTo },
  );

const childrenOf = (routes: Routes, path: string): Routes => {
  for (const route of routes) {
    if (route.path === path && route.children) return route.children;
    const inside = childrenOf(route.children ?? [], path);
    if (inside.length) return inside;
  }
  return [];
};

describe('Conectores · enlaces de cuando se llamaba «Canales» (QUI-1384)', () => {
  const integrations = childrenOf(storeAdminRoutes, 'integrations');
  const settings = SETTINGS_CENTER_ROUTES[0].children ?? [];

  const LINKS: Record<string, string> = {
    '/admin/integrations': '/admin/integrations/connectors',
    '/admin/integrations/channels': '/admin/integrations/connectors',
    '/admin/integrations/channels?a=1': '/admin/integrations/connectors?a=1',
    '/admin/configuracion/canales/canales?ajuste=canales': '/admin/configuracion/conectores/conexiones?ajuste=canales',
    '/admin/configuracion/canales/correo': '/admin/configuracion/conectores/correo',
  };

  for (const [before, now] of Object.entries(LINKS)) {
    it(`${before} abre ${now}`, async () => {
      TestBed.configureTestingModule({
        providers: [
          provideZonelessChangeDetection(),
          provideRouter([
            { path: 'admin/integrations', children: bare(integrations) },
            { path: 'admin/configuracion', children: bare(settings) },
          ]),
        ],
      });
      const router = TestBed.inject(Router);
      await router.navigateByUrl(before);
      expect(router.url).toBe(now);
    });
  }

  it('Vex: «canales» sigue llevando ahí; «conectores» pregunta, porque Flujos tiene los suyos', () => {
    expect(resolveStoreModule('Canales')?.route).toBe('/admin/integrations/connectors');
    expect(resolveStoreModule('flows_connectors')?.route).toBe('/admin/workflows/connectors');
    expect(resolveStoreModule('Conectores')).toBeNull();
  });
});
