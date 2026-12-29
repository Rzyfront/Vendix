import { Component, output, provideZonelessChangeDetection, signal } from '@angular/core';
import { DeferBlockState, TestBed } from '@angular/core/testing';
import { NgTemplateOutlet } from '@angular/common';
import { Router, RouterLink, provideRouter } from '@angular/router';
import { RouterTestingHarness } from '@angular/router/testing';

import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { GlobalFacade } from '../../../core/store/global.facade';
import { PanelHistoryService } from '../../services/panel-history.service';
import { UserUiService } from '../../services/user-ui.service';
import { DialogService, UNSAVED_CHANGES_DIALOG } from '../dialog/dialog.service';
import { MyProfilePageComponent } from './my-profile-page.component';
import { MY_PROFILE_ROUTE } from './my-profile.routes';

let unsaved = false;

@Component({ selector: 'app-my-profile-data', template: 'DATOS' })
class DataStub {
  hasUnsavedChanges = () => unsaved;
}
@Component({ selector: 'app-my-profile-security', template: 'SEGURIDAD' })
class SecurityStub {
  hasUnsavedChanges = () => false;
}
@Component({ selector: 'app-my-profile-appearance', template: 'APARIENCIA' })
class AppearanceStub {
  hasUnsavedChanges = () => false;
}
@Component({ selector: 'app-my-profile-start-menu', template: 'INICIO Y MENÚ' })
class StartMenuStub {}
@Component({ selector: 'app-my-profile-reading', template: 'LECTURA Y LISTAS' })
class ReadingStub {}
@Component({ selector: 'app-my-notifications', template: 'NOTIFICACIONES' })
class NotificationsStub {
  hasUnsavedChanges = () => false;
}
@Component({ selector: 'app-my-attendance', template: 'ASISTENCIA' })
class AttendanceStub {}
@Component({ selector: 'app-icon', inputs: ['name', 'size'], template: '' })
class IconStub {}
@Component({ selector: 'app-spinner', inputs: ['size'], template: '' })
class SpinnerStub {}
@Component({ selector: 'app-user-avatar', inputs: ['src', 'initials', 'alt'], template: '' })
class AvatarStub {
  readonly loadError = output<string>();
}

describe('QUI-1394 · vista «Mi perfil»', () => {
  let harness: RouterTestingHarness;
  let router: Router;
  let back: jasmine.Spy;
  let confirm: jasmine.Spy;
  let logout: jasmine.Spy;
  const authenticated = signal(true);
  /** Turning the tablet, or making the window wider or narrower. */
  let resize: (wide: boolean) => Promise<void>;

  async function open(
    url: string,
    { wide = true, appType = 'STORE_ADMIN', attendance = false, role = 'manager' } = {},
  ) {
    let notify: () => void = () => undefined;
    const media = {
      matches: wide,
      addEventListener: (_type: string, listener: () => void) => (notify = listener),
      removeEventListener: () => undefined,
    };
    spyOn(window, 'matchMedia').and.returnValue(media as unknown as MediaQueryList);
    resize = async (matches) => {
      media.matches = matches;
      notify();
      await harness.fixture.whenStable();
    };
    back = jasmine.createSpy('back');
    confirm = jasmine.createSpy('confirm').and.resolveTo(false);
    logout = jasmine.createSpy('logout');
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([
          {
            path: 'admin',
            children: [{ ...MY_PROFILE_ROUTE, loadComponent: undefined, component: MyProfilePageComponent }],
          },
        ]),
        {
          provide: AuthFacade,
          useValue: {
            userSettings: signal({ app_type: appType }),
            storeSettings: signal({ attendance: { enabled: attendance } }),
            user: signal({ first_name: 'Ana', last_name: 'Gómez', email: 'ana@tienda.co' }),
            isAuthenticated: authenticated,
            refreshUser: () => undefined,
            logout,
          },
        },
        {
          provide: GlobalFacade,
          useValue: {
            userContext: signal({ user: { roles: [role] }, store: { name: 'Café Central' } }),
          },
        },
        { provide: PanelHistoryService, useValue: { back } },
        { provide: DialogService, useValue: { confirm } },
      ],
    }).overrideComponent(MyProfilePageComponent, {
      set: {
        imports: [
          NgTemplateOutlet,
          RouterLink,
          IconStub,
          SpinnerStub,
          AvatarStub,
          DataStub,
          SecurityStub,
          AppearanceStub,
          StartMenuStub,
          ReadingStub,
          NotificationsStub,
          AttendanceStub,
        ],
      },
    });
    router = TestBed.inject(Router);
    harness = await RouterTestingHarness.create(url);
    await harness.fixture.whenStable();
    return harness.routeNativeElement as HTMLElement;
  }

  const links = (host: HTMLElement) =>
    Array.from(host.querySelectorAll('nav a')).map((a) => a.getAttribute('data-testid')?.replace('my-profile-link-', ''));
  const body = (host: HTMLElement) => host.querySelector('section');

  /** What the browser does when the tab closes or reloads: true = it asks. */
  const asksOnUnload = () => {
    // Called by hand: a real `beforeunload` makes Karma end the run.
    const event = new Event('beforeunload', { cancelable: true });
    (harness.routeDebugElement!.componentInstance as MyProfilePageComponent)['warnOnUnload'](event);
    return event.defaultPrevented;
  };

  beforeEach(() => {
    unsaved = false;
    authenticated.set(true);
  });

  it('dice el rol y dónde, también para quien administra', async () => {
    const host = await open('/admin/mi-perfil/datos', { role: 'admin' });
    expect(host.querySelector('nav')?.textContent).toContain('Administrador · Café Central');
  });

  it('en computador muestra quién es, sus secciones y abre Mis datos', async () => {
    const host = await open('/admin/mi-perfil', { attendance: true });
    expect(host.querySelector('nav')?.textContent).toContain('Ana Gómez');
    expect(host.querySelector('nav')?.textContent).toContain('Gerente de Café Central');
    expect(links(host)).toEqual(['datos', 'seguridad', 'notificaciones', 'panel', 'apariencia', 'impresion', 'asistencia']);
    expect(body(host)?.textContent).toContain('DATOS');
    expect(body(host)?.textContent).toContain('Solo para ti');
    expect(host.querySelector('[aria-current="page"]')?.textContent).toContain('Mis datos');
  });

  it('la organización y el súper administrador no ven Notificaciones ni Mi asistencia', async () => {
    const host = await open('/admin/mi-perfil/notificaciones', { appType: 'ORG_ADMIN', attendance: true });
    expect(links(host)).toEqual(['datos', 'seguridad', 'panel', 'apariencia']);
    expect(body(host)?.textContent).toContain('DATOS');
  });

  it('cada sección abre con su enlace', async () => {
    const host = await open('/admin/mi-perfil/seguridad');
    expect(body(host)?.textContent).toContain('SEGURIDAD');
    await harness.navigateByUrl('/admin/mi-perfil/apariencia');
    const [block] = await harness.fixture.getDeferBlocks();
    await block?.render(DeferBlockState.Complete);
    expect(body(harness.routeNativeElement as HTMLElement)?.textContent).toContain('APARIENCIA');
  });

  for (const [appType, wide] of [
    ['STORE_ADMIN', true],
    ['STORE_ADMIN', false],
    ['ORG_ADMIN', true],
    ['VENDIX_ADMIN', false],
  ] as const) {
    it(`«Inicio y menú» y «Lectura y listas» están en Apariencia: ${appType}, ${wide ? 'computador' : 'celular'}`, async () => {
      const host = await open('/admin/mi-perfil', { appType, wide });
      const link = host.querySelector<HTMLAnchorElement>('[data-testid="my-profile-link-apariencia"]')!;
      expect(link.textContent).toContain('voz y menú');
      link.click();
      await harness.fixture.whenStable();
      const [block] = await harness.fixture.getDeferBlocks();
      await block.render(DeferBlockState.Complete);
      expect(body(host)?.textContent).toContain('INICIO Y MENÚ');
      expect(host.querySelectorAll('app-my-profile-reading').length).toBe(1);
      expect(body(host)?.textContent).toContain('APARIENCIA');
    });
  }

  it('no enlaza a la configuración del negocio', async () => {
    const host = await open('/admin/mi-perfil');
    const hrefs = Array.from(host.querySelectorAll('a')).map((a) => a.getAttribute('href') ?? '');
    expect(hrefs.length).toBeGreaterThan(0);
    expect(hrefs.every((href) => href.startsWith('/admin/mi-perfil/'))).toBeTrue();
  });

  it('en celular es una lista; la sección abierta vuelve a ella', async () => {
    const host = await open('/admin/mi-perfil', { wide: false });
    expect(body(host)).toBeNull();
    expect(host.querySelector('nav')?.textContent).toContain('Contraseña y dispositivos abiertos');
    expect(host.querySelector('nav')?.textContent).toContain('Dispositivo, correo y WhatsApp');
    // «Atrás» trata lo que lleva role=tab como la misma pantalla: la lista no lo lleva.
    expect(host.querySelector('nav [role="tab"], nav [data-tab-id]')).toBeNull();
    host.querySelector<HTMLButtonElement>('[data-testid="my-profile-back"]')!.click();
    expect(back).toHaveBeenCalledWith('/admin');

    await harness.navigateByUrl('/admin/mi-perfil/seguridad');
    expect(host.querySelector('nav')).toBeNull();
    host.querySelector<HTMLButtonElement>('[data-testid="my-profile-back"]')!.click();
    expect(back).toHaveBeenCalledWith('/admin/mi-perfil');
  });

  it('con cambios sin guardar pregunta antes de cambiar de sección o cerrar sesión', async () => {
    const host = await open('/admin/mi-perfil/datos');
    unsaved = true;
    await router.navigateByUrl('/admin/mi-perfil/seguridad');
    expect(confirm).toHaveBeenCalledOnceWith(jasmine.anything(), UNSAVED_CHANGES_DIALOG);
    expect(router.url).toBe('/admin/mi-perfil/datos');

    host.querySelector<HTMLButtonElement>('[data-testid="my-profile-logout"]')!.click();
    await harness.fixture.whenStable();
    expect(logout).not.toHaveBeenCalled();

    confirm.and.resolveTo(true);
    await router.navigateByUrl('/admin/mi-perfil/seguridad');
    expect(router.url).toBe('/admin/mi-perfil/seguridad');
  });

  it('al girar la tableta sigue la misma sección, con lo que se estaba escribiendo', async () => {
    const host = await open('/admin/mi-perfil');
    expect(router.url).toBe('/admin/mi-perfil/datos');
    const form = host.querySelector('app-my-profile-data');
    expect(form).not.toBeNull();
    unsaved = true;

    await resize(false);
    expect(host.querySelector('app-my-profile-data')).toBe(form);
    expect(host.querySelector('nav')).toBeNull();
    await resize(true);
    expect(host.querySelector('app-my-profile-data')).toBe(form);
    expect(confirm).not.toHaveBeenCalled();
  });

  it('de la lista en vertical a horizontal abre Mis datos, y ya no se pierde al volver', async () => {
    const host = await open('/admin/mi-perfil', { wide: false });
    expect(router.url).toBe('/admin/mi-perfil');
    await resize(true);
    expect(router.url).toBe('/admin/mi-perfil/datos');
    await resize(false);
    expect(body(host)?.textContent).toContain('DATOS');
  });

  it('las salidas desde la foto preguntan mientras la vista está abierta', async () => {
    await open('/admin/mi-perfil/datos');
    const userUi = TestBed.inject(UserUiService);
    expect(await userUi.canLeave()).toBeTrue();
    expect(confirm).not.toHaveBeenCalled();

    unsaved = true;
    expect(await userUi.canLeave()).toBeFalse();
    expect(confirm).toHaveBeenCalledTimes(1);

    harness.fixture.destroy();
    expect(await userUi.canLeave()).toBeTrue();
    expect(confirm).toHaveBeenCalledTimes(1);
  });

  it('con la sesión cerrada el navegador no vuelve a preguntar', async () => {
    const host = await open('/admin/mi-perfil/datos');
    unsaved = true;
    expect(asksOnUnload()).toBeTrue();
    // Desde la foto: la sesión termina y luego se recarga la página.
    authenticated.set(false);
    expect(asksOnUnload()).toBeFalse();

    // Con el botón de la vista, desde que la persona acepta.
    authenticated.set(true);
    confirm.and.resolveTo(true);
    host.querySelector<HTMLButtonElement>('[data-testid="my-profile-logout"]')!.click();
    await harness.fixture.whenStable();
    expect(logout).toHaveBeenCalledTimes(1);
    expect(asksOnUnload()).toBeFalse();
  });
});
