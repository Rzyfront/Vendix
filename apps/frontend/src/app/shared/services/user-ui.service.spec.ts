import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';
import { UserUiService } from './user-ui.service';

@Component({ standalone: true, template: '' })
class StubPageComponent {}

describe('QUI-1214 · UserUiService: «Mi perfil» vive en la URL', () => {
  let service: UserUiService;
  let router: Router;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideRouter([{ path: 'admin/pos', component: StubPageComponent }]),
      ],
    });
    router = TestBed.inject(Router);
    service = TestBed.inject(UserUiService);
    await router.navigateByUrl('/admin/pos?mesa=4');
  });

  it('abrir pone ?mi-perfil=perfil sin perder la página ni sus params', async () => {
    expect(service.isProfileOpen()).toBeFalse();
    service.openProfile();
    await new Promise((r) => setTimeout(r));
    expect(router.url).toBe('/admin/pos?mesa=4&mi-perfil=perfil');
    expect(service.isProfileOpen()).toBeTrue();
    expect(service.requestedSection()).toBe('perfil');
    expect(service.currentPath()).toBe('/admin/pos');
  });

  it('cambiar de pestaña actualiza la URL reemplazando la entrada del historial', async () => {
    service.openProfile();
    await new Promise((r) => setTimeout(r));
    const navigate = spyOn(router, 'navigate').and.callThrough();
    service.selectSection('notificaciones');
    await new Promise((r) => setTimeout(r));
    expect(navigate.calls.mostRecent().args[1]?.replaceUrl).toBeTrue();
    expect(router.url).toBe('/admin/pos?mesa=4&mi-perfil=notificaciones');
    expect(service.requestedSection()).toBe('notificaciones');
  });

  it('openSettings (antes «Configuración de usuario») abre Preferencias', async () => {
    service.openSettings();
    await new Promise((r) => setTimeout(r));
    expect(router.url).toBe('/admin/pos?mesa=4&mi-perfil=preferencias');
  });

  it('cerrar quita solo ?mi-perfil', async () => {
    service.openProfile('preferencias');
    await new Promise((r) => setTimeout(r));
    service.closeProfile();
    await new Promise((r) => setTimeout(r));
    expect(router.url).toBe('/admin/pos?mesa=4');
    expect(service.isProfileOpen()).toBeFalse();
  });

  it('un enlace directo con ?mi-perfil abre la pestaña pedida', async () => {
    await router.navigateByUrl('/admin/pos?mi-perfil=preferencias');
    expect(service.isProfileOpen()).toBeTrue();
    expect(service.requestedSection()).toBe('preferencias');
  });
});
