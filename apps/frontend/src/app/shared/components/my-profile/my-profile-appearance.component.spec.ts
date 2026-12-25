import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Actions } from '@ngrx/effects';
import { Observable, Subject, of, throwError } from 'rxjs';

import { AuthService } from '../../../core/services/auth.service';
import { ThemeService } from '../../../core/services/theme.service';
import { UiScaleService } from '../../../core/services/ui-scale.service';
import * as AuthActions from '../../../core/store/auth/auth.actions';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { GlobalFacade } from '../../../core/store/global.facade';
import { StoreSettingsFacade } from '../../../core/store/store-settings/store-settings.facade';
import { ToastService } from '../toast/toast.service';
import { MyProfileAppearanceComponent } from './my-profile-appearance.component';
import { MyProfileModulesComponent } from './my-profile-modules.component';

describe('QUI-1394 · «Apariencia» de Mi perfil', () => {
  const stored = {
    app_type: 'STORE_ADMIN',
    config: {
      panel_ui: { STORE_ADMIN: { pos: true, orders: false } },
      reading: { page_size: 50 },
      preferences: {
        language: 'es',
        theme_mode: 'dark',
        theme: 'aura',
        ui_scale: 'medium',
        agenda_show_cancelled: { calendario: true },
      },
    },
  };
  let updateUserSettings: jasmine.Spy;
  let getSettings: jasmine.Spy<() => Observable<unknown>>;
  let setDefaultPanelUi: jasmine.Spy;
  let theme: jasmine.SpyObj<ThemeService>;
  let actions: Subject<unknown>;

  async function setup({
    owner = false,
    appType = 'STORE_ADMIN',
    vex = false,
    defaults = {} as Record<string, boolean>,
    storeModules = {} as Record<string, boolean>,
    firstRead = null as Observable<unknown> | null,
  } = {}) {
    const read = of({ data: { ...stored, default_panel_ui: { STORE_ADMIN: defaults } } });
    getSettings = jasmine.createSpy('getSettings').and.returnValue(read);
    if (firstRead) getSettings.and.returnValues(firstRead, read);
    setDefaultPanelUi = jasmine.createSpy('setDefaultPanelUi');
    updateUserSettings = jasmine.createSpy('updateUserSettings');
    actions = new Subject();
    theme = jasmine.createSpyObj('ThemeService', {
      snapshotTheme: undefined,
      restoreTheme: Promise.resolve(),
      clearThemeSnapshot: undefined,
      applyMode: undefined,
      applyStylePreset: Promise.resolve(),
    });
    TestBed.configureTestingModule({
      imports: [MyProfileAppearanceComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: Actions, useFactory: () => new Actions(actions as never) },
        { provide: AuthService, useValue: { getSettings } },
        {
          provide: AuthFacade,
          useValue: {
            ownerFlag: signal(owner),
            adminFlag: signal(false),
            userSettings: signal({ app_type: appType }),
            userIndustries: signal([]),
            storeSettings: signal({ panel_ui: { STORE_ADMIN: storeModules } }),
            setDefaultPanelUi,
            updateUserSettings,
          },
        },
        { provide: GlobalFacade, useValue: { userContext: signal(null) } },
        { provide: StoreSettingsFacade, useValue: { vexEnabled: signal(vex) } },
        { provide: ToastService, useValue: { error: () => undefined } },
        { provide: ThemeService, useValue: theme },
      ],
    });
    const scale = TestBed.inject(UiScaleService);
    scale.setSaved('medium');
    const fixture = TestBed.createComponent(MyProfileAppearanceComponent);
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const pick = async (id: string) => {
      el.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!.click();
      await fixture.whenStable();
    };
    const button = (text: string) =>
      Array.from(el.querySelectorAll('button')).find((b) => b.textContent?.trim() === text);
    /** Lo que hace el effect de auth cuando responde el servidor. */
    const answer = async (config: object | null) => {
      if (config) scale.setSaved((config as typeof stored.config).preferences.ui_scale);
      else scale.cancelPreview();
      actions.next(
        config
          ? AuthActions.updateUserSettingsSuccess({ user_settings: { config } })
          : AuthActions.updateUserSettingsFailure({ error: 'x' }),
      );
      await fixture.whenStable();
      await Promise.resolve();
      await fixture.whenStable();
    };
    return { fixture, page: fixture.componentInstance, scale, el, pick, button, answer };
  }

  it('muestra lo guardado y nada por guardar', async () => {
    const { page, el, button } = await setup();
    const pressed = Array.from(el.querySelectorAll('fieldset [aria-pressed="true"]')).map((b) => b.getAttribute('data-testid'));
    expect(pressed).toEqual(['theme-mode-dark', 'theme-style-aura', 'ui-scale-medium']);
    expect(page.hasUnsavedChanges()).toBeFalse();
    expect(button('Guardar cambios')!.disabled).toBeTrue();
  });

  it('los cinco tamaños van de menor a mayor', async () => {
    const { el } = await setup();
    const shown = Array.from(
      el.querySelectorAll('[data-testid^="ui-scale-"]:not([data-testid="ui-scale-reset"])'),
    ).map((b) => b.textContent?.replace('Aa', '').trim());
    expect(shown).toEqual(['Más pequeño', 'Compacto', 'Mediano', 'Normal', 'Grande']);
  });

  it('elegir se ve al instante sin guardar; salir sin guardar lo revierte', async () => {
    const { fixture, page, scale, pick } = await setup();
    await pick('ui-scale-small');
    await pick('theme-mode-light');
    expect(scale.level()).toBe('small');
    expect(theme.applyMode).toHaveBeenCalledOnceWith('light');
    expect(page.hasUnsavedChanges()).toBeTrue();
    expect(updateUserSettings).not.toHaveBeenCalled();
    fixture.destroy();
    expect(scale.level()).toBe('medium');
    expect(theme.restoreTheme).toHaveBeenCalled();
  });

  it('«Restablecer» vuelve a compacto', async () => {
    const { scale, pick, el } = await setup();
    await pick('ui-scale-reset');
    expect(scale.level()).toBe('compact');
    expect(el.querySelector<HTMLButtonElement>('[data-testid="ui-scale-reset"]')!.disabled).toBeTrue();
  });

  it('guardar conserva las demás preferencias y los módulos de quien no los edita', async () => {
    const { page, scale, pick, button, answer } = await setup();
    await pick('ui-scale-normal');
    button('Guardar cambios')!.click();
    const config = { ...stored.config, preferences: { ...stored.config.preferences, ui_scale: 'normal' } };
    expect(updateUserSettings).toHaveBeenCalledOnceWith({ config });
    // Ya va en camino: salir no lo pierde ni pregunta.
    expect(page.hasUnsavedChanges()).toBeFalse();

    await answer(config);
    expect(scale.level()).toBe('normal');
    expect(page.hasUnsavedChanges()).toBeFalse();
    expect(button('Guardar cambios')!.disabled).toBeTrue();
  });

  it('si el servidor no lo guardó, lo elegido sigue en pantalla y pendiente', async () => {
    const { page, scale, pick, button, answer } = await setup();
    await pick('ui-scale-normal');
    button('Guardar cambios')!.click();
    await answer(null);
    expect(scale.level()).toBe('normal');
    expect(page.hasUnsavedChanges()).toBeTrue();
    expect(button('Guardar cambios')!.disabled).toBeFalse();
  });

  // El servidor responde HTTP 200 con `success: false` si falla por dentro.
  const failures: [string, Observable<unknown>][] = [
    ['HTTP 200 con success: false', of({ success: false, message: 'x', data: null })],
    ['error de red', throwError(() => new Error('x'))],
  ];
  for (const [name, failure] of failures) {
    it(`si no se pueden leer las preferencias (${name}), ofrece reintentar y no deja guardar`, async () => {
      const { fixture, page, el, button } = await setup({ owner: true, firstRead: failure });
      expect(el.textContent).toContain('No pudimos cargar tus preferencias.');
      expect(button('Guardar cambios')).toBeUndefined();
      expect(el.querySelector('app-my-profile-modules')).toBeNull();
      expect(setDefaultPanelUi).not.toHaveBeenCalled();

      button('Reintentar')!.click();
      await fixture.whenStable();
      expect(el.textContent).not.toContain('No pudimos cargar');
      expect(el.querySelector('[data-testid="theme-mode-dark"]')!.getAttribute('aria-pressed')).toBe('true');
      expect(page.hasUnsavedChanges()).toBeFalse();
    });

    it(`si falla la lectura al guardar (${name}), no guarda nada y conserva lo elegido`, async () => {
      const { fixture, page, el, pick, button } = await setup({ owner: true });
      await pick('theme-mode-light');
      const works = getSettings();
      getSettings.and.returnValue(failure);
      button('Guardar cambios')!.click();
      await fixture.whenStable();
      expect(updateUserSettings).not.toHaveBeenCalled();
      expect(el.querySelector('[role="alert"]')!.textContent).toContain('No pudimos cargar tus preferencias.');
      expect(page.hasUnsavedChanges()).toBeTrue();
      expect(el.querySelector('[data-testid="theme-mode-light"]')!.getAttribute('aria-pressed')).toBe('true');

      getSettings.and.returnValue(works);
      button('Reintentar')!.click();
      await fixture.whenStable();
      const { config } = updateUserSettings.calls.mostRecent().args[0];
      expect(config.preferences.theme_mode).toBe('light');
      expect(config.preferences.agenda_show_cancelled).toEqual({ calendario: true });
      expect(config.panel_ui.STORE_ADMIN.pos).toBeTrue();
      expect(el.querySelector('[role="alert"]')).toBeNull();
    });
  }

  it('el tamaño cambiado desde la foto no se pisa al guardar el tema', async () => {
    const { scale, pick, button } = await setup();
    await pick('ui-scale-large');
    scale.setPending('small');
    await pick('theme-style-glass');
    button('Guardar cambios')!.click();
    const { preferences } = updateUserSettings.calls.mostRecent().args[0].config;
    expect(preferences.theme).toBe('glass');
    expect(preferences.ui_scale).toBe('medium');
  });

  it('el dueño guarda sus módulos junto con lo demás; «Descartar» los devuelve', async () => {
    const { fixture, page, button } = await setup({ owner: true });
    const modules = fixture.debugElement.query((d) => d.componentInstance instanceof MyProfileModulesComponent)
      .componentInstance as MyProfileModulesComponent;
    const change = (next: Record<string, boolean>) =>
      (modules as unknown as { onChange(next: Record<string, boolean>): void }).onChange(next);

    change({ orders: true });
    await fixture.whenStable();
    expect(page.hasUnsavedChanges()).toBeTrue();
    button('Descartar')!.click();
    await fixture.whenStable();
    expect(page.hasUnsavedChanges()).toBeFalse();

    change({ orders: true });
    await fixture.whenStable();
    button('Guardar cambios')!.click();
    const { panel_ui } = updateUserSettings.calls.mostRecent().args[0].config;
    expect(panel_ui.STORE_ADMIN.pos).toBeTrue();
    expect(panel_ui.STORE_ADMIN.orders).toBeTrue();
    expect(panel_ui.ORG_ADMIN).toBeUndefined();
  });

  it('un módulo nuevo se puede guardar, salvo que la tienda lo oculte', async () => {
    const defaults = { products: true };
    expect((await setup({ owner: true, defaults })).button('Guardar cambios')!.disabled).toBeFalse();
    TestBed.resetTestingModule();
    const hidden = await setup({ owner: true, defaults, storeModules: { products: false } });
    expect(hidden.button('Guardar cambios')!.disabled).toBeTrue();
  });

  it('no deja guardar vacío el menú de un panel que ya no está en pantalla', async () => {
    const { fixture, el, pick, button } = await setup({ owner: true });
    const modules = fixture.debugElement.query((d) => d.componentInstance instanceof MyProfileModulesComponent)
      .componentInstance as unknown as { onChange(next: Record<string, boolean>): void };
    await pick('modules-panel-ORG_ADMIN');
    modules.onChange({ stores: false });
    await pick('modules-panel-STORE_ADMIN');
    modules.onChange({ orders: true });
    await fixture.whenStable();
    expect(el.textContent).toContain('Deja al menos un módulo encendido en Organización.');
    expect(button('Guardar cambios')!.disabled).toBeTrue();

    await pick('modules-panel-ORG_ADMIN');
    expect(el.textContent).toContain('Deja al menos un módulo encendido.');
    modules.onChange({ stores: true });
    await fixture.whenStable();
    expect(button('Guardar cambios')!.disabled).toBeFalse();
  });

  it('el súper administrador no ve módulos; la voz es de quien puede usar a Vex', async () => {
    const admin = await setup({ owner: true, appType: 'VENDIX_ADMIN', vex: true });
    expect(admin.el.querySelector('app-my-profile-modules')).toBeNull();
    expect(admin.page['hasVoice']()).toBeFalse();
    TestBed.resetTestingModule();
    expect((await setup({ owner: true, vex: true })).page['hasVoice']()).toBeTrue();
    TestBed.resetTestingModule();
    expect((await setup({ vex: true })).page['hasVoice']()).toBeFalse();
  });
});
