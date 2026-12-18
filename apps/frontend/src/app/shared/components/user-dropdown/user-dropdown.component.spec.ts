import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { BehaviorSubject, of } from 'rxjs';

import { UserDropdownComponent } from './user-dropdown.component';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { AuthService } from '../../../core/services/auth.service';
import { GlobalFacade } from '../../../core/store/global.facade';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { EnvironmentContextService } from '../../../core/services/environment-context.service';
import { FullscreenService } from '../../services/fullscreen.service';
import { UserUiService } from '../../services/user-ui.service';
import { UiScaleService } from '../../../core/services/ui-scale.service';

describe('QUI-1214 · desplegable del usuario', () => {
  let fixture: ComponentFixture<UserDropdownComponent>;
  let userUi: jasmine.SpyObj<UserUiService>;
  let canSwitchToOrganization: boolean;
  let canSwitchToStore: boolean;
  const newModuleCount = signal(0);
  const userSettings = signal<any>(null);
  let updateUserSettings: jasmine.Spy;

  async function render(): Promise<HTMLElement> {
    userUi = jasmine.createSpyObj<UserUiService>('UserUiService', [
      'openProfile',
      'openSettings',
    ]);
    await TestBed.configureTestingModule({
      imports: [UserDropdownComponent],
      providers: [
        {
          provide: AuthFacade,
          useValue: {
            hasNewModules: signal(false),
            newModuleCount,
            getUserSettings: () => ({ app_type: 'STORE_ADMIN' }),
            setDefaultPanelUi: () => undefined,
            refreshUser: () => undefined,
            logout: jasmine.createSpy('logout'),
            userSettings,
            updateUserSettings,
          },
        },
        { provide: AuthService, useValue: { getSettings: () => of({}) } },
        {
          provide: GlobalFacade,
          useValue: {
            getUserContext: () => ({
              user: { first_name: 'Ana', last_name: 'Pérez', email: 'ana@x.co', roles: ['owner'] },
            }),
          },
        },
        { provide: EnvironmentSwitchService, useValue: { performEnvironmentSwitch: async () => true } },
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
    updateUserSettings = jasmine.createSpy('updateUserSettings');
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

  it('«Mi perfil» abre la vista única en la pestaña Perfil', async () => {
    const host = await render();
    const item = Array.from(host.querySelectorAll<HTMLButtonElement>('.dropdown-item')).find(
      (b) => b.textContent?.includes('Mi perfil'),
    );
    item!.click();
    expect(userUi.openProfile).toHaveBeenCalledOnceWith();
  });

  it('el contador de módulos nuevos va en «Mi perfil» y el aviso apunta a Preferencias', async () => {
    newModuleCount.set(2);
    const host = await render();
    const profileItem = Array.from(host.querySelectorAll('.dropdown-item')).find((b) =>
      b.textContent?.includes('Mi perfil'),
    );
    expect(profileItem?.querySelector('.settings-sync-badge')?.textContent?.trim()).toBe('2');
    expect(host.querySelector('.new-modules-banner')?.textContent).toContain('Preferencias');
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
      // Con el menú abierto: un botón oculto no recibe el foco.
      fixture.componentInstance.isOpen.set(true);
      await fixture.whenStable();
      plus().focus();
      expect(document.activeElement).toBe(plus());
      plus().click();
      plus().click();
      plus().click();
      await fixture.whenStable();
      expect(scale.level()).toBe('large');
      expect(value()).toBe('Grande');
      expect(plus().disabled).toBeTrue();
      expect(minus().disabled).toBeFalse();
      expect(document.activeElement).toBe(minus());
      jasmine.clock().tick(400);
      expect(updateUserSettings).toHaveBeenCalledTimes(1);
      expect(updateUserSettings.calls.mostRecent().args[0].config.preferences.ui_scale).toBe('large');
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
