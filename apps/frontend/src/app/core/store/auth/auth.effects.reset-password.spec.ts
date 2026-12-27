import { provideHttpClient } from '@angular/common/http';
import { TestBed } from '@angular/core/testing';
import { HttpErrorResponse } from '@angular/common/http';
import { Router } from '@angular/router';
import { provideMockActions } from '@ngrx/effects/testing';
import { provideMockStore } from '@ngrx/store/testing';
import { Action } from '@ngrx/store';
import { Observable, Subject, of, throwError } from 'rxjs';

import { AuthEffects, RESET_PASSWORD_LINK_INVALID_MESSAGE } from './auth.effects';
import * as AuthActions from './auth.actions';
import { AuthFacade } from './auth.facade';
import { AuthService } from '../../services/auth.service';
import { NavigationService } from '../../services/navigation.service';
import { AppConfigService } from '../../services/app-config.service';
import { ThemeService } from '../../services/theme.service';
import { ManifestService } from '../../services/manifest.service';
import { OnboardingWizardService } from '../../services/onboarding-wizard.service';
import { TokenRefreshTimerService } from '../../services/token-refresh-timer.service';
import { PlanIntentRedirectService } from '../../services/plan-intent-redirect.service';
import { ConfigFacade } from '../config';
import { TenantFacade } from '../tenant';
import { ToastService } from '../../../shared/components/toast/toast.service';
import { extractApiErrorMessage } from '../../utils/api-error-handler';

/**
 * QUI-1044 — como dueño que abre un enlace de recuperación inválido, caducado
 * o ya usado, quiero ver «El enlace no es válido o caducó. Pide uno nuevo.»
 * y quedarme en la pantalla, en vez de «Contraseña restablecida con éxito.»
 * y una redirección al login con la contraseña sin cambiar.
 */
describe('AuthEffects — restablecer contraseña con enlace inválido (QUI-1044)', () => {
  let actions$: Subject<Action>;
  let effects: AuthEffects;
  let resetOwnerPassword: jasmine.Spy;
  let resetCustomerPassword: jasmine.Spy;

  beforeEach(() => {
    actions$ = new Subject<Action>();
    resetOwnerPassword = jasmine.createSpy('resetOwnerPassword');
    resetCustomerPassword = jasmine.createSpy('resetCustomerPassword');

    TestBed.configureTestingModule({
      providers: [
        AuthEffects,
        provideHttpClient(),
        provideMockActions(() => actions$),
        provideMockStore(),
        {
          provide: AuthService,
          useValue: { resetOwnerPassword, resetCustomerPassword },
        },
        {
          provide: Router,
          useValue: { navigateByUrl: jasmine.createSpy('navigateByUrl') },
        },
        {
          provide: ToastService,
          useValue: {
            success: jasmine.createSpy('success'),
            error: jasmine.createSpy('error'),
          },
        },
        {
          provide: TenantFacade,
          useValue: { isVendixDomain$: of(true), domainConfig$: of(null) },
        },
        { provide: NavigationService, useValue: {} },
        { provide: ConfigFacade, useValue: {} },
        { provide: AuthFacade, useValue: {} },
        { provide: AppConfigService, useValue: {} },
        { provide: ThemeService, useValue: {} },
        { provide: ManifestService, useValue: {} },
        { provide: OnboardingWizardService, useValue: {} },
        { provide: TokenRefreshTimerService, useValue: {} },
        { provide: PlanIntentRedirectService, useValue: {} },
      ],
    });
    effects = TestBed.inject(AuthEffects);
  });

  function emittedBy(effect$: Observable<Action>, action: Action): Action[] {
    const emitted: Action[] = [];
    const sub = effect$.subscribe((a) => emitted.push(a));
    actions$.next(action);
    sub.unsubscribe();
    return emitted;
  }

  it('dueño: un 200 con success:false es un fallo con el texto por defecto, nunca el éxito', () => {
    resetOwnerPassword.and.returnValue(
      of({ success: false, message: 'Invalid or expired token' }),
    );

    const emitted = emittedBy(
      effects.resetOwnerPassword$,
      AuthActions.resetOwnerPassword({ token: 'viejo', new_password: 'N#1clave' }),
    );

    expect(emitted.length).toBe(1);
    expect(emitted[0].type).toBe(AuthActions.resetOwnerPasswordFailure.type);
    const { error } = emitted[0] as ReturnType<
      typeof AuthActions.resetOwnerPasswordFailure
    >;
    expect(extractApiErrorMessage(error)).toBe(RESET_PASSWORD_LINK_INVALID_MESSAGE);
  });

  it('dueño: el 400 del backend llega como fallo con su mensaje', () => {
    resetOwnerPassword.and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 400,
            error: {
              statusCode: 400,
              error_code: 'AUTH_RESET_TOKEN_001',
              message: 'El enlace no es válido o caducó. Pide uno nuevo.',
            },
          }),
      ),
    );

    const emitted = emittedBy(
      effects.resetOwnerPassword$,
      AuthActions.resetOwnerPassword({ token: 'viejo', new_password: 'N#1clave' }),
    );

    expect(emitted.length).toBe(1);
    expect(emitted[0].type).toBe(AuthActions.resetOwnerPasswordFailure.type);
    const { error } = emitted[0] as ReturnType<
      typeof AuthActions.resetOwnerPasswordFailure
    >;
    expect(extractApiErrorMessage(error)).toBe(
      'El enlace no es válido o caducó. Pide uno nuevo.',
    );
  });

  it('cliente: un 200 con success:false es un fallo con el texto por defecto', () => {
    resetCustomerPassword.and.returnValue(
      of({ success: false, message: 'Invalid or expired token' }),
    );

    const emitted = emittedBy(
      effects.resetCustomerPassword$,
      AuthActions.resetCustomerPassword({
        token: 'viejo',
        new_password: 'N#1clave',
        store_id: 22,
      }),
    );

    expect(emitted.length).toBe(1);
    expect(emitted[0].type).toBe(AuthActions.resetCustomerPasswordFailure.type);
    const { error } = emitted[0] as ReturnType<
      typeof AuthActions.resetCustomerPasswordFailure
    >;
    expect(extractApiErrorMessage(error)).toBe(RESET_PASSWORD_LINK_INVALID_MESSAGE);
  });
});
