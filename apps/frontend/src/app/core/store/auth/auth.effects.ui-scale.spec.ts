import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { Router } from '@angular/router';
import { provideMockActions } from '@ngrx/effects/testing';
import { Action } from '@ngrx/store';
import { provideMockStore } from '@ngrx/store/testing';
import { Subject, of } from 'rxjs';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { AppConfigService } from '../../services/app-config.service';
import { AuthService } from '../../services/auth.service';
import { ManifestService } from '../../services/manifest.service';
import { NavigationService } from '../../services/navigation.service';
import { OnboardingWizardService } from '../../services/onboarding-wizard.service';
import { PlanIntentRedirectService } from '../../services/plan-intent-redirect.service';
import { ThemeService } from '../../services/theme.service';
import { TokenRefreshTimerService } from '../../services/token-refresh-timer.service';
import { UiScaleService } from '../../services/ui-scale.service';
import { ConfigFacade } from '../config';
import { TenantFacade } from '../tenant';
import * as AuthActions from './auth.actions';
import { AuthEffects } from './auth.effects';
import { AuthFacade } from './auth.facade';

describe('AuthEffects — tamaño de la interfaz guardado en la cuenta (QUI-1229)', () => {
  function setup() {
    localStorage.removeItem('vendix_auth_state');
    const actions$ = new Subject<Action>();
    TestBed.configureTestingModule({
      providers: [
        AuthEffects,
        provideMockActions(() => actions$),
        provideMockStore(),
        { provide: AuthService, useValue: {} },
        { provide: Router, useValue: {} },
        { provide: ToastService, useValue: { error: () => undefined } },
        {
          provide: TenantFacade,
          useValue: { isVendixDomain$: of(true), domainConfig$: of(null) },
        },
        { provide: NavigationService, useValue: {} },
        { provide: ConfigFacade, useValue: {} },
        { provide: AuthFacade, useValue: { user: signal(null) } },
        { provide: AppConfigService, useValue: {} },
        { provide: ThemeService, useValue: { applyThemePreferences: () => undefined } },
        { provide: ManifestService, useValue: {} },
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
});
