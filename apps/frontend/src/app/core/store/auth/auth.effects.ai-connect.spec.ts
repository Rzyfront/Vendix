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
import { ReadingPreferencesService } from '../../services/reading-preferences.service';
import { ThemeService } from '../../services/theme.service';
import { TokenRefreshTimerService } from '../../services/token-refresh-timer.service';
import { UiScaleService } from '../../services/ui-scale.service';
import { forgetAiConnect, rememberAiConnect } from '../../utils/ai-connect-intent';
import { ConfigFacade } from '../config';
import { TenantFacade } from '../tenant';
import * as AuthActions from './auth.actions';
import { AuthEffects } from './auth.effects';
import { AuthFacade } from './auth.facade';

/**
 * QUI-1385 · Como dueño, si mi IA me pide autorizar y no tengo la sesión
 * abierta, quiero volver a esa pantalla al iniciarla.
 */
describe('AuthEffects — volver a conectar la IA después de iniciar sesión', () => {
  let actions$: Subject<Action>;
  let navigateByUrl: jasmine.Spy;
  let openAfterLogin: jasmine.Spy;

  beforeEach(() => {
    localStorage.removeItem('vendix_auth_state');
    forgetAiConnect();
    actions$ = new Subject<Action>();
    navigateByUrl = jasmine.createSpy('navigateByUrl').and.resolveTo(true);
    openAfterLogin = jasmine.createSpy('openAfterLogin').and.resolveTo(undefined);
    TestBed.configureTestingModule({
      providers: [
        AuthEffects,
        provideMockActions(() => actions$),
        provideMockStore(),
        { provide: AuthService, useValue: {} },
        { provide: Router, useValue: { navigateByUrl } },
        { provide: ToastService, useValue: {} },
        {
          provide: TenantFacade,
          useValue: { isVendixDomain$: of(true), domainConfig$: of(null) },
        },
        {
          provide: NavigationService,
          useValue: { redirectAfterLogin: () => '/admin/dashboard' },
        },
        {
          provide: ConfigFacade,
          useValue: { getCurrentConfig: () => ({ domainConfig: {} }) },
        },
        { provide: AuthFacade, useValue: { user: signal(null) } },
        {
          provide: AppConfigService,
          useValue: { updateEnvironmentForUser: (config: unknown) => config },
        },
        { provide: ThemeService, useValue: {} },
        { provide: UiScaleService, useValue: {} },
        { provide: ReadingPreferencesService, useValue: {} },
        { provide: ManifestService, useValue: {} },
        { provide: OnboardingWizardService, useValue: {} },
        { provide: TokenRefreshTimerService, useValue: { startTimer: () => undefined } },
        { provide: PlanIntentRedirectService, useValue: { openAfterLogin } },
      ],
    });
    TestBed.inject(AuthEffects).loginSuccess$.subscribe();
  });
  afterEach(() => forgetAiConnect());

  /** El efecto espera 150 ms a que el router tenga las rutas del panel. */
  const login = async (type: string) => {
    navigateByUrl.calls.reset();
    actions$.next({ type, roles: ['owner'], updated_environment: 'STORE_ADMIN' } as Action);
    await new Promise((resolve) => setTimeout(resolve, 250));
    return navigateByUrl.calls.allArgs().map(([url]) => url);
  };

  it('vuelve a la solicitud una vez, sin abrir la compra de un plan', async () => {
    rememberAiConnect('abc');
    expect(await login(AuthActions.loginSuccess.type)).toEqual(['/auth/conectar-ia/abc']);
    expect(openAfterLogin).not.toHaveBeenCalled();
    expect(await login(AuthActions.loginSuccess.type)).toEqual(['/admin/dashboard']);
    expect(openAfterLogin).toHaveBeenCalledTimes(1);
  });

  it('un comprador que inicia sesión no va a esa pantalla', async () => {
    rememberAiConnect('abc');
    expect(await login(AuthActions.loginCustomerSuccess.type)).toEqual(['/admin/dashboard']);
  });
});
