import { TestBed } from '@angular/core/testing';
import { Route, Router, provideRouter } from '@angular/router';
import { storeAdminRoutes } from './store_admin.routes';

/**
 * QUI-1214: «Mis notificaciones» moved into «Mi perfil». The old URL (also the
 * one notification e-mails link to) lands on the panel with the Notificaciones
 * tab open; the landing guard keeps the query param (see panel-ui.guard.spec).
 */
describe('QUI-1214 · enlace viejo de Mis notificaciones', () => {
  it('/admin/my-notifications redirige a /admin?mi-perfil=notificaciones', () => {
    TestBed.configureTestingModule({ providers: [provideRouter([])] });
    const admin = (storeAdminRoutes as Route[]).find((r) => r.path === 'admin' && r.children);
    const route = admin!.children!.find((r) => r.path === 'my-notifications');

    expect(route?.loadComponent).toBeUndefined();
    expect(typeof route?.redirectTo).toBe('function');
    const target = TestBed.runInInjectionContext(() =>
      (route!.redirectTo as () => ReturnType<Router['createUrlTree']>)(),
    );
    expect(TestBed.inject(Router).serializeUrl(target)).toBe('/admin?mi-perfil=notificaciones');
  });
});
