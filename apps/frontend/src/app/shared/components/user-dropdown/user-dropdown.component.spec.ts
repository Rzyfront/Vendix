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

describe('QUI-1214 · desplegable del usuario', () => {
  let fixture: ComponentFixture<UserDropdownComponent>;
  let userUi: jasmine.SpyObj<UserUiService>;
  let canSwitchToOrganization: boolean;
  let canSwitchToStore: boolean;
  const newModuleCount = signal(0);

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
});
