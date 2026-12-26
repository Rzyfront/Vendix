import { Component, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { ChildrenOutletContexts, Route, Router, Routes, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { apiPartnerRoutes } from '../../../routes/private/api_partner.routes';
import { orgAdminRoutes } from '../../../routes/private/org_admin.routes';
import { storeAdminRoutes } from '../../../routes/private/store_admin.routes';
import { superAdminRoutes } from '../../../routes/private/super_admin.routes';
import { UserUiService } from '../../services/user-ui.service';
import { MY_PROFILE_ROUTE, legacyMyProfileLinkGuard, myProfileMatcher } from './my-profile.routes';

@Component({ template: 'pantalla' })
class ScreenComponent {}

let mounted = 0;
let unsaved = false;

@Component({ template: 'mi perfil' })
class PageStub {
  constructor() {
    mounted++;
  }
  canLeave(): boolean {
    return !unsaved;
  }
}

describe('QUI-1394 · ruta de «Mi perfil»', () => {
  let router: Router;
  let harness: RouterTestingHarness;

  beforeEach(async () => {
    mounted = 0;
    unsaved = false;
    const children: Routes = [
      { path: '', pathMatch: 'full', redirectTo: 'pos' },
      { path: 'pos', component: ScreenComponent },
      { path: 'otra', component: ScreenComponent },
      { ...MY_PROFILE_ROUTE, loadComponent: undefined, component: PageStub },
      { path: 'my-notifications', redirectTo: 'mi-perfil/notificaciones' },
      { path: '**', redirectTo: 'pos' },
    ];
    const panel = { canActivateChild: [legacyMyProfileLinkGuard], children };
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          { path: 'admin', ...panel },
          { path: 'super-admin', ...panel },
        ]),
      ],
    });
    router = TestBed.inject(Router);
    harness = await RouterTestingHarness.create('/admin/pos');
  });

  it('un enlace viejo abre su sección, en cualquier pantalla y panel', async () => {
    for (const [from, to] of [
      ['/admin/pos?mi-perfil=perfil', '/admin/mi-perfil/datos'],
      ['/admin/pos?mesa=4&mi-perfil=preferencias', '/admin/mi-perfil/apariencia'],
      ['/admin?mi-perfil=notificaciones', '/admin/mi-perfil/notificaciones'],
      ['/super-admin/pos?mi-perfil=preferencias', '/super-admin/mi-perfil/apariencia'],
      ['/admin/my-notifications', '/admin/mi-perfil/notificaciones'],
    ]) {
      await router.navigateByUrl('/admin/otra');
      await router.navigateByUrl(from);
      expect(router.url).withContext(from).toBe(to);
    }
  });

  it('cambiar de sección conserva la página y pregunta si hay algo sin guardar', async () => {
    await harness.navigateByUrl('/admin/mi-perfil');
    await harness.navigateByUrl('/admin/mi-perfil/seguridad');
    expect(mounted).toBe(1);

    unsaved = true;
    await router.navigateByUrl('/admin/mi-perfil/apariencia');
    expect(router.url).toBe('/admin/mi-perfil/seguridad');
    await router.navigateByUrl('/admin/pos');
    expect(router.url).toBe('/admin/mi-perfil/seguridad');
  });

  it('cambiar de panel, con la vista ya desmontada, no rompe la salida', async () => {
    await harness.navigateByUrl('/admin/mi-perfil/datos');
    // What `RouteManagerService.suspendOutlet()` causes before navigating.
    TestBed.inject(ChildrenOutletContexts).getContext('primary')!.outlet!.deactivate();
    expect(await router.navigateByUrl('/admin/pos')).toBeTrue();
    expect(router.url).toBe('/admin/pos');
  });

  it('la foto y los atajos la abren en el panel donde está la persona', async () => {
    const service = TestBed.inject(UserUiService);
    service.openProfile();
    await harness.fixture.whenStable();
    expect(router.url).toBe('/admin/mi-perfil');

    await router.navigateByUrl('/super-admin/pos');
    service.openProfile('seguridad');
    await harness.fixture.whenStable();
    expect(router.url).toBe('/super-admin/mi-perfil/seguridad');
  });

  it('abrirla estando ya en ella no agrega un paso para «Atrás»', async () => {
    const navigate = spyOn(router, 'navigate').and.callThrough();
    const service = TestBed.inject(UserUiService);
    await router.navigateByUrl('/admin/pos');
    service.openProfile('seguridad');
    await harness.fixture.whenStable();
    expect(navigate.calls.mostRecent().args[1]).toEqual({ replaceUrl: false });
    service.openProfile();
    await harness.fixture.whenStable();
    expect(navigate.calls.mostRecent().args[1]).toEqual({ replaceUrl: true });
    expect(router.url).toBe('/admin/mi-perfil');
  });

  it('está en los cuatro paneles, antes de cualquier comodín, con los enlaces viejos', () => {
    const panels: [string, Routes, string][] = [
      ['tienda', storeAdminRoutes, 'admin'],
      ['organización', orgAdminRoutes, 'admin'],
      ['aliados', apiPartnerRoutes, 'admin'],
      ['súper administrador', superAdminRoutes, 'super-admin'],
    ];
    for (const [name, routes, path] of panels) {
      const root = (routes as Route[]).find((route) => route.path === path && route.children)!;
      const at = root.children!.findIndex((route) => route.matcher === myProfileMatcher);
      const wildcard = root.children!.findIndex((route) => route.path === '**');
      expect(at).withContext(name).toBeGreaterThan(-1);
      if (wildcard >= 0) expect(at).withContext(name).toBeLessThan(wildcard);
      expect(root.canActivateChild?.[0]).withContext(name).toBe(legacyMyProfileLinkGuard);
    }
  });

  it('el enlace de los correos de avisos abre Notificaciones', () => {
    const admin = (storeAdminRoutes as Route[]).find((r) => r.path === 'admin' && r.children);
    const route = admin!.children!.find((r) => r.path === 'my-notifications');
    expect(route?.redirectTo).toBe('mi-perfil/notificaciones');
  });
});
