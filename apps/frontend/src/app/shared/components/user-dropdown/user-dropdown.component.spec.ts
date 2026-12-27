import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BehaviorSubject, of } from 'rxjs';

import { UserDropdownComponent } from './user-dropdown.component';
import { UserMenuShortcutService } from './user-menu-shortcut.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { AuthService } from '../../../core/services/auth.service';
import { GlobalFacade } from '../../../core/store/global.facade';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { EnvironmentContextService } from '../../../core/services/environment-context.service';
import { StartMenuService } from '../../../core/services/start-menu.service';
import { FullscreenService } from '../../services/fullscreen.service';
import { UserUiService } from '../../services/user-ui.service';
import { MenuFilterService } from '../../../core/services/menu-filter.service';
import { VexPreferencesService } from '../../../core/services/vex-preferences.service';
import { ReadingPreferencesService } from '../../../core/services/reading-preferences.service';
import { UiScaleService } from '../../../core/services/ui-scale.service';

describe('QUI-1214 · desplegable del usuario', () => {
  let fixture: ComponentFixture<UserDropdownComponent>;
  let userUi: jasmine.SpyObj<UserUiService>;
  let canSwitchToOrganization: boolean;
  let canSwitchToStore: boolean;
  const newModuleCount = signal(0);
  const userSettings = signal<any>(null);
  const selectedAppType = signal('STORE_ADMIN');
  const opensUsers = signal(true);
  let canOpenFiscalRoute: jasmine.Spy;
  let updateUserSettings: jasmine.Spy;
  let accountSettings: unknown;
  let syncReading: jasmine.Spy;
  let accountLoaded: jasmine.Spy;
  let performEnvironmentSwitch: jasmine.Spy;
  let logout: jasmine.Spy;

  async function render(): Promise<HTMLElement> {
    userUi = jasmine.createSpyObj<UserUiService>('UserUiService', ['openProfile', 'canLeave']);
    userUi.canLeave.and.resolveTo(true);
    await TestBed.configureTestingModule({
      imports: [UserDropdownComponent],
      providers: [
        {
          provide: AuthFacade,
          useValue: {
            hasNewModules: signal(false),
            newModuleCount,
            selectedAppType,
            getUserSettings: () => ({ app_type: 'STORE_ADMIN' }),
            setDefaultPanelUi: () => undefined,
            refreshUser: () => undefined,
            logout,
            userSettings,
            updateUserSettings,
          },
        },
        { provide: AuthService, useValue: { getSettings: () => of(accountSettings) } },
        { provide: MenuFilterService, useValue: { canOpenFiscalRoute } },
        { provide: StartMenuService, useValue: { accountLoaded } },
        { provide: ReadingPreferencesService, useValue: { beginSync: () => syncReading } },
        { provide: VexPreferencesService, useValue: { beginSync: () => () => undefined } },
        {
          provide: GlobalFacade,
          useValue: {
            getUserContext: () => ({
              user: { first_name: 'Ana', last_name: 'Pérez', email: 'ana@x.co', roles: ['owner'], stores: [{ slug: 'centro' }] },
            }),
          },
        },
        { provide: EnvironmentSwitchService, useValue: { performEnvironmentSwitch } },
        {
          provide: EnvironmentContextService,
          useValue: {
            canSwitchToOrganization: () => canSwitchToOrganization,
            canSwitchToStore: () => canSwitchToStore,
          },
        },
        {
          provide: FullscreenService,
          useValue: {
            isFullscreen: new BehaviorSubject(false),
            isFullscreenSupported: () => true,
          },
        },
        { provide: UserUiService, useValue: userUi },
      ],
    }).compileComponents();
    fixture = TestBed.createComponent(UserDropdownComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    return fixture.nativeElement as HTMLElement;
  }

  function labels(host: HTMLElement): string[] {
    return Array.from(host.querySelectorAll('.dropdown-item .item-label')).map(
      (el) => el.textContent?.trim() ?? '',
    );
  }

  beforeEach(() => {
    canSwitchToOrganization = false;
    canSwitchToStore = false;
    newModuleCount.set(0);
    userSettings.set(null);
    selectedAppType.set('STORE_ADMIN');
    opensUsers.set(true);
    canOpenFiscalRoute = jasmine.createSpy('canOpenFiscalRoute').and.callFake(() => opensUsers());
    performEnvironmentSwitch = jasmine.createSpy('performEnvironmentSwitch').and.resolveTo(true);
    logout = jasmine.createSpy('logout');
    updateUserSettings = jasmine.createSpy('updateUserSettings');
    accountSettings = {};
    syncReading = jasmine.createSpy('syncReading');
    accountLoaded = jasmine.createSpy('accountLoaded');
    localStorage.removeItem('vendix_auth_state');
  });

  it('en la tienda muestra solo Mi perfil, Pantalla completa, Administrar organización y Cerrar sesión', async () => {
    canSwitchToOrganization = true;
    const host = await render();
    expect(labels(host)).toEqual([
      'Mi perfil',
      'Pantalla completa',
      'Administrar organización',
      'Cerrar sesión',
    ]);
  });

  it('QUI-1395: al cargar trae inicio y lectura elegidos en otro equipo', async () => {
    const reading = { page_size: 50, time_format: '24h' };
    accountSettings = { config: { reading, start_menu: { STORE_ADMIN: { home: '/admin/pos', favorites: [] } } } };
    await render();
    expect(syncReading).toHaveBeenCalledOnceWith(reading);
    expect(accountLoaded).toHaveBeenCalledOnceWith({ home: '/admin/pos', favorites: [] });
  });

  it('QUI-1395: sin ajustes en la cuenta no toca los de este equipo', async () => {
    await render();
    expect(syncReading).not.toHaveBeenCalled();
  });

  it('en la organización cambia a «Ir a tienda»', async () => {
    canSwitchToStore = true;
    const host = await render();
    expect(labels(host)).toEqual([
      'Mi perfil',
      'Pantalla completa',
      'Ir a tienda',
      'Cerrar sesión',
    ]);
  });

  it('ya no ofrece «Configuración de usuario» ni «Mis notificaciones»', async () => {
    const host = await render();
    const text = host.textContent ?? '';
    expect(text).not.toContain('Configuración de usuario');
    expect(text).not.toContain('Mis notificaciones');
  });

  it('«Mi perfil» abre la vista de la persona', async () => {
    const host = await render();
    const item = Array.from(host.querySelectorAll<HTMLButtonElement>('.dropdown-item')).find(
      (b) => b.textContent?.includes('Mi perfil'),
    );
    item!.click();
    expect(userUi.openProfile).toHaveBeenCalledOnceWith();
  });

  it('cambiar de panel o cerrar sesión respeta «Seguir editando» de Mi perfil', async () => {
    canSwitchToOrganization = true;
    canSwitchToStore = true;
    const host = await render();
    const pick = async (label: string) => {
      Array.from(host.querySelectorAll<HTMLButtonElement>('.dropdown-item'))
        .find((b) => b.textContent?.includes(label))!
        .click();
      await fixture.whenStable();
    };
    const exits = async () => {
      await pick('Administrar organización');
      await pick('Ir a tienda');
      await pick('Cerrar sesión');
    };

    userUi.canLeave.and.resolveTo(false);
    await exits();
    expect(userUi.canLeave).toHaveBeenCalledTimes(3);
    expect(performEnvironmentSwitch).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();

    userUi.canLeave.and.resolveTo(true);
    await exits();
    expect(performEnvironmentSwitch.calls.allArgs()).toEqual([['ORG_ADMIN'], ['STORE_ADMIN', 'centro']]);
    expect(logout).toHaveBeenCalledTimes(1);
  });

  describe('aviso de módulos nuevos', () => {
    const notice = (host: HTMLElement) =>
      host.querySelector('.new-modules-banner')?.textContent?.replace(/\s+/g, ' ').trim();

    it('manda a donde se activan, no a Apariencia; el contador sigue en «Mi perfil»', async () => {
      newModuleCount.set(2);
      const host = await render();
      const profileItem = Array.from(host.querySelectorAll('.dropdown-item')).find((b) =>
        b.textContent?.includes('Mi perfil'),
      );
      expect(profileItem?.querySelector('.settings-sync-badge')?.textContent?.trim()).toBe('2');
      expect(notice(host)).toBe(
        'Tienes 2 módulos nuevos disponibles. Actívalos en Configuración › Equipo y acceso › Usuarios › Gestionar › Módulos.',
      );
      expect(canOpenFiscalRoute).toHaveBeenCalledWith('/admin/settings/users', 'store');
    });

    it('a quien no puede abrir Usuarios solo le dice cuántos hay', async () => {
      newModuleCount.set(1);
      opensUsers.set(false);
      const host = await render();
      expect(notice(host)).toBe('Tienes 1 módulo nuevo disponible.');
      opensUsers.set(true);
      await fixture.whenStable();
      expect(notice(host)).toContain('Usuarios › Gestionar › Módulos');
    });

    it('fuera del panel de la tienda esa pantalla no existe: no la nombra', async () => {
      newModuleCount.set(3);
      for (const panel of ['ORG_ADMIN', 'VENDIX_ADMIN']) {
        selectedAppType.set(panel);
        const host = await render();
        expect(notice(host)).withContext(panel).toBe('Tienes 3 módulos nuevos disponibles.');
        TestBed.resetTestingModule();
      }
    });
  });

  describe('opción que publica un módulo (asistencia)', () => {
    const entry = {
      label: 'Marcar entrada',
      ariaLabel: 'Asistencia. Marcar entrada',
      icon: 'log-in',
      pending: 'Falta marcar tu entrada' as string | null,
      action: () => undefined as void,
    };
    const option = (host: HTMLElement) =>
      host.querySelectorAll<HTMLButtonElement>('.dropdown-item')[1];
    const triggers = (host: HTMLElement) =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('.user-trigger'));

    async function renderWith(over: Partial<typeof entry> = {}) {
      const host = await render();
      const { shortcut } = TestBed.inject(UserMenuShortcutService);
      shortcut.set({ ...entry, ...over });
      await fixture.whenStable();
      return { host, shortcut };
    }

    it('sin nada publicado el menú queda igual, sin punto', async () => {
      const host = await render();
      expect(labels(host)).toEqual(['Mi perfil', 'Pantalla completa', 'Cerrar sesión']);
      expect(host.querySelector('.pending-dot, .item-pending-dot')).toBeNull();
      expect(triggers(host).map((t) => t.getAttribute('aria-label'))).toEqual([
        'Menú de usuario',
        'Menú de usuario',
      ]);
    });

    it('sale debajo de «Mi perfil»; al tocarla cierra el menú, abre y deja el foco en la foto', async () => {
      const action = jasmine.createSpy('action');
      const { host } = await renderWith({ action });
      expect(labels(host)).toEqual([
        'Mi perfil',
        'Marcar entrada',
        'Pantalla completa',
        'Cerrar sesión',
      ]);
      expect(option(host).getAttribute('aria-label')).toBe('Asistencia. Marcar entrada');
      fixture.componentInstance.isOpen.set(true);
      await fixture.whenStable();
      let focused: Element | null = null;
      action.and.callFake(() => (focused = document.activeElement));
      option(host).click();
      expect(action).toHaveBeenCalledTimes(1);
      expect(triggers(host)).toContain(focused as unknown as HTMLButtonElement);
      expect(fixture.componentInstance.isOpen()).toBeFalse();
    });

    it('con algo por marcar hay un punto en la foto, anunciado y aparte del de módulos nuevos', async () => {
      const { host, shortcut } = await renderWith();
      expect(host.querySelectorAll('.pending-dot').length).toBe(2);
      expect(host.querySelector('.settings-badge')).toBeNull();
      for (const trigger of triggers(host)) {
        expect(trigger.getAttribute('aria-label')).toBe('Menú de usuario. Falta marcar tu entrada');
      }
      shortcut.set({ ...entry, label: 'Salida 1:34 p. m.', pending: null });
      await fixture.whenStable();
      expect(labels(host)[1]).toBe('Salida 1:34 p. m.');
      expect(host.querySelector('.pending-dot, .item-pending-dot')).toBeNull();
      expect(triggers(host)[0].getAttribute('aria-label')).toBe('Menú de usuario');
    });

    it('si el texto cambia con el menú abierto, es el mismo botón: no pierde el foco', async () => {
      const { host, shortcut } = await renderWith();
      const before = option(host);
      shortcut.set({ ...entry, label: 'Marcar salida' });
      await fixture.whenStable();
      expect(option(host)).toBe(before);
      expect(before.textContent).toContain('Marcar salida');
    });

    it('Escape cierra y devuelve el foco a la foto', async () => {
      const { host } = await renderWith();
      const menu = host.querySelector<HTMLElement>('.dropdown-menu')!;
      menu.style.transition = 'none';
      // La opción anima también la visibilidad que hereda: sin esto sigue oculta
      // hasta el primer cuadro y no recibe el foco.
      option(host).style.transition = 'none';
      fixture.componentInstance.isOpen.set(true);
      await fixture.whenStable();
      option(host).focus();
      expect(document.activeElement).toBe(option(host));
      option(host).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(fixture.componentInstance.isOpen()).toBeFalse();
      expect(triggers(host)).toContain(document.activeElement as HTMLButtonElement);
    });
  });

  describe('QUI-1229 · fila «Tamaño» (− / +)', () => {
    const settings = (ui_scale?: string) => ({
      app_type: 'STORE_ADMIN',
      config: {
        panel_ui: { STORE_ADMIN: { pos: true } },
        preferences: { theme_mode: 'dark', theme: 'aura', ...(ui_scale ? { ui_scale } : {}) },
      },
    });

    async function renderWith(saved?: string) {
      userSettings.set(settings(saved));
      const host = await render();
      const scale = TestBed.inject(UiScaleService);
      scale.setSaved(saved);
      await fixture.whenStable();
      const q = (id: string) => host.querySelector(`[data-testid="${id}"]`) as HTMLElement;
      return {
        host,
        scale,
        minus: () => q('ui-scale-decrease') as HTMLButtonElement,
        plus: () => q('ui-scale-increase') as HTMLButtonElement,
        value: () => q('ui-scale-value').textContent?.trim(),
        row: () => q('user-dropdown-ui-scale'),
      };
    }

    beforeEach(() => jasmine.clock().install());
    afterEach(() => {
      jasmine.clock().uninstall();
      document.documentElement.removeAttribute('data-ui-scale');
    });

    it('muestra «Tamaño» con el nivel actual entre − y +, accesible con teclado', async () => {
      const { row, minus, plus, value } = await renderWith();
      expect(row().textContent).toContain('Tamaño');
      expect(row().getAttribute('role')).toBe('group');
      expect(value()).toBe('Compacto');
      for (const button of [minus(), plus()]) {
        expect(button.tagName).toBe('BUTTON');
        expect(button.type).toBe('button');
        expect(button.getAttribute('aria-label')).toContain('tamaño de la interfaz');
        expect(button.disabled).toBeFalse();
      }
      // No es una opción más del menú: no lo cierra.
      expect(labels(row().closest('.dropdown-menu') as HTMLElement)).not.toContain('Tamaño');
    });

    it('+ cambia al instante, deja el menú abierto y guarda en la cuenta sin tocar lo demás', async () => {
      const { scale, plus, value } = await renderWith();
      fixture.componentInstance.isOpen.set(true);
      plus().click();
      await fixture.whenStable();
      expect(scale.level()).toBe('medium');
      expect(value()).toBe('Mediano');
      expect(fixture.componentInstance.isOpen()).toBeTrue();
      expect(updateUserSettings).not.toHaveBeenCalled();
      jasmine.clock().tick(400);
      expect(updateUserSettings).toHaveBeenCalledOnceWith(
        {
          config: {
            ...settings().config,
            preferences: { ...settings().config.preferences, ui_scale: 'medium' },
          },
        },
        { silent: true },
      );
    });

    it('varios toques seguidos hacen un solo guardado; + se deshabilita en «Grande» y el foco pasa a −', async () => {
      const { scale, plus, minus, value } = await renderWith();
      // Se verifica la intención (llamar focus) sin depender de que el menú
      // ya sea visible: en Chrome headless la transición no avanza.
      const focusMinus = spyOn(minus(), 'focus');
      plus().click();
      plus().click();
      expect(focusMinus).not.toHaveBeenCalled();
      plus().click();
      await fixture.whenStable();
      expect(scale.level()).toBe('large');
      expect(value()).toBe('Grande');
      expect(plus().disabled).toBeTrue();
      expect(minus().disabled).toBeFalse();
      expect(focusMinus).toHaveBeenCalledTimes(1);
      jasmine.clock().tick(400);
      expect(updateUserSettings).toHaveBeenCalledTimes(1);
      expect(updateUserSettings.calls.mostRecent().args[0].config.preferences.ui_scale).toBe('large');
    });

    it('con ratón o toque el foco no salta al otro botón', async () => {
      const { plus, minus } = await renderWith('normal');
      const focusMinus = spyOn(minus(), 'focus');
      plus().dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }));
      expect(plus().disabled).toBeFalse();
      expect(focusMinus).not.toHaveBeenCalled();
    });

    it('un toque hecho mientras el guardado anterior está en vuelo no se pierde', async () => {
      const { scale, plus, value } = await renderWith('compact');
      plus().click();
      jasmine.clock().tick(400);
      expect(updateUserSettings.calls.mostRecent().args[0].config.preferences.ui_scale).toBe('medium');
      // Segundo toque antes de que responda el primero.
      plus().click();
      // Llega la respuesta del primero (Mediano): no borra el Normal elegido.
      userSettings.set(settings('medium'));
      scale.setSaved('medium');
      await fixture.whenStable();
      expect(scale.level()).toBe('normal');
      expect(value()).toBe('Normal');
      jasmine.clock().tick(400);
      expect(updateUserSettings).toHaveBeenCalledTimes(2);
      expect(updateUserSettings.calls.mostRecent().args[0].config.preferences.ui_scale).toBe('normal');
      userSettings.set(settings('normal'));
      scale.setSaved('normal');
      expect(scale.level()).toBe('normal');
    });

    it('si vuelve al nivel de antes mientras otro guardado está en vuelo, también se envía', async () => {
      const { scale, plus, minus } = await renderWith('compact');
      plus().click();
      jasmine.clock().tick(400);
      minus().click();
      jasmine.clock().tick(400);
      expect(updateUserSettings).toHaveBeenCalledTimes(2);
      expect(updateUserSettings.calls.mostRecent().args[0].config.preferences.ui_scale).toBe('compact');
      // Llega tarde el Mediano: la pantalla sigue en lo último elegido.
      scale.setSaved('medium');
      expect(scale.level()).toBe('compact');
    });

    it('− llega a «Más pequeño» y ahí se deshabilita', async () => {
      const { scale, minus, plus, value } = await renderWith('compact');
      minus().click();
      await fixture.whenStable();
      expect(scale.level()).toBe('small');
      expect(value()).toBe('Más pequeño');
      expect(minus().disabled).toBeTrue();
      expect(plus().disabled).toBeFalse();
      minus().click();
      expect(scale.level()).toBe('small');
    });

    it('un «Muy grande» guardado antes se muestra como «Grande», con + deshabilitado', async () => {
      const { plus, value } = await renderWith('xlarge');
      expect(value()).toBe('Grande');
      expect(plus().disabled).toBeTrue();
    });

    it('si vuelve al nivel guardado antes de enviar, no guarda nada', async () => {
      const { scale, plus, minus } = await renderWith('compact');
      plus().click();
      minus().click();
      jasmine.clock().tick(400);
      expect(updateUserSettings).not.toHaveBeenCalled();
      expect(scale.level()).toBe('compact');
    });

    it('un cambio sin enviar se guarda si el menú desaparece', async () => {
      await renderWith('compact');
      fixture.componentInstance.changeUiScale(1);
      fixture.destroy();
      expect(updateUserSettings).toHaveBeenCalledTimes(1);
    });
  });
});
