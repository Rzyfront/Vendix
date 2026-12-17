import { provideZonelessChangeDetection, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { AuthService } from '../../../core/services/auth.service';
import { EnvironmentContextService } from '../../../core/services/environment-context.service';
import { EnvironmentSwitchService } from '../../../core/services/environment-switch.service';
import { ThemeService } from '../../../core/services/theme.service';
import { UiScaleService } from '../../../core/services/ui-scale.service';
import { AuthFacade } from '../../../core/store/auth/auth.facade';
import { GlobalFacade } from '../../../core/store/global.facade';
import { DialogService } from '../dialog/dialog.service';
import { ToastService } from '../toast/toast.service';
import { SettingsModalComponent } from './settings-modal.component';

describe('SettingsModalComponent · tamaño de la interfaz', () => {
  const stored = {
    app_type: 'STORE_ADMIN',
    config: {
      panel_ui: { STORE_ADMIN: { pos: true } },
      preferences: {
        language: 'es',
        theme_mode: 'dark',
        theme: 'aura',
        ui_scale: 'large',
        agenda_show_cancelled: { calendario: true },
      },
    },
  };
  let updateUserSettings: jasmine.Spy;

  async function setup() {
    updateUserSettings = jasmine.createSpy('updateUserSettings');
    const theme = jasmine.createSpyObj('ThemeService', {
      snapshotTheme: undefined,
      restoreTheme: Promise.resolve(),
      clearThemeSnapshot: undefined,
    });
    TestBed.configureTestingModule({
      imports: [SettingsModalComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: AuthService, useValue: { getSettings: () => of({ data: stored }) } },
        {
          provide: AuthFacade,
          useValue: {
            isOwner: () => false,
            isAdmin: () => false,
            userIndustries: signal([]),
            storeSettings: signal(null),
            setDefaultPanelUi: () => undefined,
            updateUserSettings,
          },
        },
        { provide: GlobalFacade, useValue: { getUserContext: () => null } },
        { provide: EnvironmentContextService, useValue: {} },
        { provide: EnvironmentSwitchService, useValue: {} },
        { provide: DialogService, useValue: {} },
        { provide: ToastService, useValue: {} },
        { provide: ThemeService, useValue: theme },
      ],
    });
    const scale = TestBed.inject(UiScaleService);
    scale.setSaved('large');
    const fixture = TestBed.createComponent(SettingsModalComponent);
    await fixture.whenStable();
    const button = (id: string) =>
      fixture.nativeElement.querySelector(`[data-testid="ui-scale-${id}"]`) as HTMLButtonElement;
    return { fixture, scale, button };
  }

  it('muestra los cuatro niveles y marca el guardado', async () => {
    const { button } = await setup();
    const labels = ['compact', 'normal', 'large', 'xlarge'].map((l) => button(l).textContent);
    expect(labels.join('|')).toContain('Compacto');
    expect(labels.join('|')).toContain('Muy grande');
    expect(button('large').getAttribute('aria-pressed')).toBe('true');
  });

  it('elegir previsualiza sin guardar; cerrar sin guardar lo revierte', async () => {
    const { fixture, scale, button } = await setup();
    button('xlarge').click();
    await fixture.whenStable();
    expect(scale.level()).toBe('xlarge');
    expect(button('xlarge').getAttribute('aria-pressed')).toBe('true');
    expect(updateUserSettings).not.toHaveBeenCalled();
    fixture.destroy();
    expect(scale.level()).toBe('large');
  });

  it('«Restablecer» vuelve a compacto', async () => {
    const { fixture, scale, button } = await setup();
    button('reset').click();
    await fixture.whenStable();
    expect(scale.level()).toBe('compact');
    expect(button('reset').disabled).toBeTrue();
  });

  it('guardar conserva las demás preferencias y no revierte al cerrar', async () => {
    const { fixture, scale, button } = await setup();
    button('normal').click();
    fixture.componentInstance.onSubmit();
    expect(updateUserSettings).toHaveBeenCalledOnceWith({
      config: {
        ...stored.config,
        preferences: { ...stored.config.preferences, ui_scale: 'normal' },
      },
    });
    fixture.destroy();
    // Sigue en vista previa hasta que responda el servidor (lo fija o lo
    // revierte el effect de auth).
    expect(scale.level()).toBe('normal');
    scale.cancelPreview();
    expect(scale.level()).withContext('el guardado no se adelantó').toBe('large');
  });
});
