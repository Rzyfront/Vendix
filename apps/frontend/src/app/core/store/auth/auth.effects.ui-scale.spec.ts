import { signal } from '@angular/core';
import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { provideMockActions } from '@ngrx/effects/testing';
import { Action } from '@ngrx/store';
import { provideMockStore } from '@ngrx/store/testing';
import { Subject, of } from 'rxjs';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { VENDIX_BRAND_COLORS } from '../../constants/vendix-brand-colors';
import { AppConfigService } from '../../services/app-config.service';
import { AuthService } from '../../services/auth.service';
import { ManifestService } from '../../services/manifest.service';
import { NavigationService } from '../../services/navigation.service';
import { OnboardingWizardService } from '../../services/onboarding-wizard.service';
import { PlanIntentRedirectService } from '../../services/plan-intent-redirect.service';
import { ThemeService } from '../../services/theme.service';
import { TokenRefreshTimerService } from '../../services/token-refresh-timer.service';
import { ReadingPreferencesService } from '../../services/reading-preferences.service';
import { UiScaleService } from '../../services/ui-scale.service';
import { ConfigFacade } from '../config';
import { TenantFacade } from '../tenant';
import * as AuthActions from './auth.actions';
import { AuthEffects } from './auth.effects';
import { AuthFacade } from './auth.facade';

describe('AuthEffects — tamaño de la interfaz guardado en la cuenta (QUI-1229)', () => {
  function setup(
    authService: Partial<AuthService> = {},
    { isVendixDomain = true, applyBranding = (): void => undefined, domainConfig = null as unknown } = {},
  ) {
    localStorage.removeItem('vendix_auth_state');
    const actions$ = new Subject<Action>();
    TestBed.configureTestingModule({
      providers: [
        AuthEffects,
        provideHttpClient(),
        provideMockActions(() => actions$),
        provideMockStore(),
        { provide: AuthService, useValue: authService },
        { provide: Router, useValue: {} },
        { provide: ToastService, useValue: { error: () => undefined } },
        {
          provide: TenantFacade,
          useValue: { isVendixDomain$: of(isVendixDomain), domainConfig$: of(domainConfig) },
        },
        { provide: NavigationService, useValue: {} },
        { provide: ConfigFacade, useValue: {} },
        { provide: AuthFacade, useValue: { user: signal(null) } },
        { provide: AppConfigService, useValue: {} },
        { provide: ThemeService, useValue: { applyThemePreferences: () => undefined, applyBranding } },
        { provide: ManifestService, useValue: { applyManifest: () => undefined } },
        { provide: OnboardingWizardService, useValue: {} },
        { provide: TokenRefreshTimerService, useValue: {} },
        { provide: PlanIntentRedirectService, useValue: {} },
      ],
    });
    return {
      actions$,
      scale: TestBed.inject(UiScaleService),
      effects: TestBed.inject(AuthEffects),
    };
  }

  it('al iniciar sesión aplica el de ese usuario, y sin preferencia el predeterminado', () => {
    const { actions$, scale, effects } = setup();
    const sub = effects.applyThemeEffect$.subscribe();
    const login = (preferences: Record<string, unknown>) =>
      actions$.next({
        type: AuthActions.loginSuccess.type,
        user_settings: { config: { preferences } },
      } as Action);

    login({ theme_mode: 'dark', ui_scale: 'small' });
    expect(scale.level()).toBe('small');
    // «Muy grande», retirado, entra como «Grande».
    login({ theme_mode: 'dark', ui_scale: 'xlarge' });
    expect(scale.level()).toBe('large');
    login({ theme_mode: 'dark' });
    expect(scale.level()).toBe('compact');
    sub.unsubscribe();
  });

  it('al guardar un ajuste de la tienda, el fondo y los textos siguen siendo los de la paleta', () => {
    const applyBranding = jasmine.createSpy('applyBranding');
    const { actions$, effects } = setup({}, { isVendixDomain: false, applyBranding });
    const sub = effects.applyBrandingFromStoreSettings$.subscribe();

    actions$.next({
      type: AuthActions.updateStoreSettingsSuccess.type,
      store_settings: { app: { primary_color: '#123456', secondary_color: '#654321' } },
    } as Action);

    expect(applyBranding.calls.mostRecent().args[0].colors).toEqual({
      primary: '#123456',
      secondary: '#654321',
      accent: VENDIX_BRAND_COLORS.accent,
      background: VENDIX_BRAND_COLORS.background,
      surface: VENDIX_BRAND_COLORS.surface,
      text: {
        primary: VENDIX_BRAND_COLORS.text,
        secondary: VENDIX_BRAND_COLORS.textSecondary,
        muted: VENDIX_BRAND_COLORS.textMuted,
      },
    });
    sub.unsubscribe();
  });

  it('al guardar un ajuste, el fondo y los textos propios del dominio se conservan', () => {
    const applyBranding = jasmine.createSpy('applyBranding');
    const { actions$, effects } = setup({}, {
      isVendixDomain: false,
      applyBranding,
      domainConfig: {
        customConfig: { branding: { background_color: '#F4F4F4', text_color: '#222222' } },
      },
    });
    const sub = effects.applyBrandingFromStoreSettings$.subscribe();

    actions$.next({
      type: AuthActions.updateStoreSettingsSuccess.type,
      store_settings: { app: { primary_color: '#123456', secondary_color: '#654321' } },
    } as Action);

    const { colors } = applyBranding.calls.mostRecent().args[0];
    expect(colors.primary).toBe('#123456');
    expect(colors.background).toBe('#F4F4F4');
    expect(colors.text.primary).toBe('#222222');
    expect(colors.surface).toBe(VENDIX_BRAND_COLORS.surface);
    sub.unsubscribe();
  });

  it('QUI-1395: al iniciar sesión llegan sus listas, hora, contraste y movimiento', () => {
    const { actions$, effects } = setup();
    const reading = TestBed.inject(ReadingPreferencesService);
    const sub = effects.applyThemeEffect$.subscribe();
    const login = (config: Record<string, unknown>) =>
      actions$.next({ type: AuthActions.loginSuccess.type, user_settings: { config } } as Action);

    login({ reading: { page_size: 50, density: 'compact' } });
    expect(reading.preferences().page_size).toBe(50);
    expect(reading.preferences().density).toBe('compact');
    login({ preferences: { theme_mode: 'dark' } });
    expect(reading.isFactory()).toBeTrue();
    sub.unsubscribe();
  });

  it('el tamaño en vista previa queda solo si el servidor confirma el guardado', () => {
    const { actions$, scale, effects } = setup();
    const subs = [
      effects.applyThemeEffect$.subscribe(),
      effects.updateUserSettingsFailure$.subscribe(),
    ];
    scale.setSaved('medium');

    scale.setPreview('normal');
    actions$.next(AuthActions.updateUserSettingsFailure({ error: 'sin conexión' }));
    expect(scale.level()).withContext('falló: vuelve al guardado').toBe('medium');

    scale.setPreview('normal');
    actions$.next(
      AuthActions.updateUserSettingsSuccess({
        user_settings: { config: { preferences: { ui_scale: 'normal' } } },
      }),
    );
    expect(scale.level()).withContext('confirmado').toBe('normal');
    subs.forEach((sub) => sub.unsubscribe());
  });
  it('varios guardados seguidos van en orden: el último toque es el que queda', () => {
    const replies: Subject<unknown>[] = [];
    const updateSettings = jasmine
      .createSpy('updateSettings')
      .and.callFake(() => {
        const reply = new Subject<unknown>();
        replies.push(reply);
        return reply;
      });
    const { actions$, scale, effects } = setup({ updateSettings } as Partial<AuthService>);
    const saved: unknown[] = [];
    const subs = [
      effects.applyThemeEffect$.subscribe(),
      effects.updateUserSettings$.subscribe((action) => {
        actions$.next(action as Action);
        saved.push((action as { user_settings?: { config: { preferences: { ui_scale: string } } } })
          .user_settings?.config.preferences.ui_scale);
      }),
    ];
    const save = (ui_scale: string) =>
      actions$.next(
        AuthActions.updateUserSettings({
          user_settings: { config: { preferences: { ui_scale } } },
          silent: true,
        }),
      );
    const reply = (index: number, ui_scale: string) => {
      replies[index].next({ success: true, data: { config: { preferences: { ui_scale } } } });
      replies[index].complete();
    };
    scale.setSaved('compact');

    scale.setPending('medium');
    save('medium');
    scale.setPending('normal');
    save('normal');
    // El segundo espera al primero: no puede responder antes y quedar pisado.
    expect(updateSettings).toHaveBeenCalledTimes(1);
    reply(0, 'medium');
    expect(scale.level()).withContext('el guardado viejo no borra el toque nuevo').toBe('normal');
    expect(updateSettings).toHaveBeenCalledTimes(2);
    reply(1, 'normal');
    expect(saved).toEqual(['medium', 'normal']);
    expect(scale.level()).toBe('normal');
    subs.forEach((sub) => sub.unsubscribe());
  });
});
