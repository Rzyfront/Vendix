import { provideZonelessChangeDetection, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { Router, provideRouter } from '@angular/router';

import { AiUsageStatusService } from '../../../../../../core/services/ai-usage-status.service';
import { AuthService } from '../../../../../../core/services/auth.service';
import { EnvironmentContextService } from '../../../../../../core/services/environment-context.service';
import { EnvironmentSwitchService } from '../../../../../../core/services/environment-switch.service';
import { MenuFilterService } from '../../../../../../core/services/menu-filter.service';
import { ReadingPreferencesService } from '../../../../../../core/services/reading-preferences.service';
import { StartMenuService } from '../../../../../../core/services/start-menu.service';
import { UiScaleService } from '../../../../../../core/services/ui-scale.service';
import { VexPreferencesService } from '../../../../../../core/services/vex-preferences.service';
import { AuthFacade } from '../../../../../../core/store/auth/auth.facade';
import { GlobalFacade } from '../../../../../../core/store/global.facade';
import {
  aiPool,
  aiWindow,
} from '../../../../../../shared/components/ai-usage/ai-usage.fixtures';
import { FullscreenService } from '../../../../../../shared/services/fullscreen.service';
import { UserUiService } from '../../../../../../shared/services/user-ui.service';
import { VexUserMenuComponent } from './vex-user-menu.component';

describe('QUI-1476 · menú de usuario en Vex', () => {
  const canManagePlan = signal(true);
  const getSettings = jasmine.createSpy('getSettings');
  let logout: jasmine.Spy;
  let userUi: jasmine.SpyObj<UserUiService>;
  let fixture: ComponentFixture<VexUserMenuComponent>;
  let el: HTMLElement;

  const menu = () => el.querySelector<HTMLElement>('[data-testid="vex-user-menu"]');
  const trigger = () => el.querySelector<HTMLElement>('[data-testid="vex-user-trigger"]')!;
  const options = () => Array.from(menu()!.querySelectorAll('button')).map((b) => b.textContent!.trim());
  const choose = (label: string) =>
    Array.from(menu()!.querySelectorAll('button')).find((b) => b.textContent!.trim() === label)!.click();
  async function open(): Promise<void> {
    trigger().click();
    await fixture.whenStable();
  }

  beforeEach(async () => {
    canManagePlan.set(true);
    logout = jasmine.createSpy('logout');
    userUi = jasmine.createSpyObj<UserUiService>('UserUiService', ['openProfile', 'canLeave']);
    userUi.canLeave.and.resolveTo(true);
    TestBed.configureTestingModule({
      imports: [VexUserMenuComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        {
          provide: AuthFacade,
          useValue: {
            user: signal(null),
            userStoreName: signal('Tienda Demo'),
            hasNewModules: signal(false),
            newModuleCount: signal(0),
            selectedAppType: signal('STORE_ADMIN'),
            refreshUser: () => undefined,
            logout,
          },
        },
        {
          provide: GlobalFacade,
          useValue: {
            getUserContext: () => ({
              user: { first_name: 'Ana', last_name: 'Pérez', email: 'ana@demo.co', roles: ['owner'] },
            }),
          },
        },
        { provide: AuthService, useValue: { getSettings } },
        { provide: MenuFilterService, useValue: {} },
        { provide: EnvironmentSwitchService, useValue: {} },
        { provide: EnvironmentContextService, useValue: {} },
        { provide: StartMenuService, useValue: {} },
        { provide: ReadingPreferencesService, useValue: {} },
        { provide: VexPreferencesService, useValue: {} },
        { provide: FullscreenService, useValue: {} },
        { provide: UiScaleService, useValue: { level: signal('normal') } },
        { provide: UserUiService, useValue: userUi },
        {
          provide: AiUsageStatusService,
          useValue: {
            pool: signal(aiPool([aiWindow('window', 38), aiWindow('week', 42)])),
            loaded: () => true,
            failed: () => false,
            ensure: () => Promise.resolve(),
            canManagePlan,
          },
        },
      ],
    });
    fixture = TestBed.createComponent(VexUserMenuComponent);
    el = fixture.nativeElement as HTMLElement;
    document.body.appendChild(el);
    await fixture.whenStable();
  });
  afterEach(() => el.remove());

  it('muestra a la persona y abre uso de IA y las cuatro opciones', async () => {
    expect(trigger().textContent).toContain('Ana Pérez');
    expect(trigger().textContent).toContain('Tienda Demo');
    expect(menu()).toBeNull();
    await open();
    expect(options()).toEqual(['Mi perfil', 'Apariencia', 'Mi suscripción', 'Cerrar sesión']);
    expect(menu()!.querySelectorAll('[data-window]').length).toBe(1);
    expect(menu()!.querySelector('a')!.getAttribute('href')).toBe('/admin/ai-usage');
    expect(getSettings).not.toHaveBeenCalled();
  });

  it('contraído queda solo la foto, con su nombre para lectores, y el mismo menú', async () => {
    fixture.componentRef.setInput('collapsed', true);
    await fixture.whenStable();
    expect(trigger().textContent!.trim()).toBe('AP');
    expect(trigger().getAttribute('aria-label')).toBe('Menú de Ana Pérez');
    await open();
    expect(options().length).toBe(4);
  });

  it('quien no administra el plan no ve «Mi suscripción»', async () => {
    canManagePlan.set(false);
    await open();
    expect(options()).toEqual(['Mi perfil', 'Apariencia', 'Cerrar sesión']);
  });

  it('cada opción hace lo suyo y cierra el menú', async () => {
    const navigate = spyOn(TestBed.inject(Router), 'navigateByUrl').and.resolveTo(true);
    await open();
    choose('Apariencia');
    await fixture.whenStable();
    expect(userUi.openProfile).toHaveBeenCalledWith('apariencia');
    expect(menu()).toBeNull();
    await open();
    choose('Mi suscripción');
    expect(navigate).toHaveBeenCalledWith('/admin/subscription');
    await open();
    choose('Cerrar sesión');
    await fixture.whenStable();
    expect(logout).toHaveBeenCalled();
  });

  it('Escape y tocar afuera lo cierran', async () => {
    await open();
    menu()!.querySelector('button')!.focus();
    menu()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    await open();
    document.body.click();
    await fixture.whenStable();
    expect(menu()).toBeNull();
  });
});
