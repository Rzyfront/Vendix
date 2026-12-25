import { signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { ActivatedRoute, Router, convertToParamMap, provideRouter } from '@angular/router';
import { of } from 'rxjs';

import { AuthFacade, TenantFacade } from '../../../core/store';
import { ConfigFacade } from '../../../core/store/config';
import { AuthService } from '../../../core/services/auth.service';
import { StoreAvailabilityService } from '../../../core/services/store-availability.service';
import { AuthModalComponent } from '../../../private/layouts/store-ecommerce/components/auth-modal/auth-modal.component';
import { ContextualLoginComponent } from '../../../public/auth/components/contextual-login/contextual-login.component';
import { LegalService } from '../../../public/ecommerce/services/legal.service';
import { PlanIntentService } from '../../../core/services/plan-intent.service';
import { SessionLimitPromptService } from '../../../core/services/session-limit-prompt.service';
import { CurrencyFormatService } from '../../pipes/currency/currency.pipe';
import { ToastService } from '../toast/toast.service';

/**
 * QUI-1264 — como persona que falló la contraseña cinco veces, en el panel o en
 * la tienda en línea, quiero un aviso que me diga qué hacer y me lleve a
 * «¿Olvidaste tu contraseña?», sin revelar si la cuenta existe.
 */
describe('Aviso de ingreso bloqueado (QUI-1264)', () => {
  const COPY =
    'Ingreso bloqueado por exceso de intentos fallidos. Si existe una cuenta con estos datos, enviamos un correo con los pasos para desbloquearla. Revisa también tu carpeta de spam.';
  const LOCKED = {
    statusCode: 423,
    error_code: 'AUTH_ACCOUNT_LOCKED_001',
    message: COPY,
  };

  let authError: ReturnType<typeof signal<unknown>>;
  let toast: jasmine.SpyObj<ToastService>;
  let facade: Record<string, unknown>;

  beforeEach(() => {
    authError = signal<unknown>(null);
    toast = jasmine.createSpyObj('ToastService', ['error', 'success', 'warning']);
    facade = {
      authError,
      authLoading: signal(false),
      isAuthenticated: signal(false),
      passwordResetEmailSent: signal(false),
      setAuthError: (error: unknown) => authError.set(error),
      clearPasswordResetState: jasmine.createSpy('clearPasswordResetState'),
    };
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        { provide: CurrencyFormatService, useValue: {} },
        { provide: AuthFacade, useValue: facade },
        { provide: ToastService, useValue: toast },
        { provide: ConfigFacade, useValue: { appConfig: signal(null) } },
        { provide: TenantFacade, useValue: {} },
        { provide: AuthService, useValue: {} },
        { provide: StoreAvailabilityService, useValue: {} },
        { provide: LegalService, useValue: {} },
        { provide: PlanIntentService, useValue: { captureFromQuery: () => undefined } },
        { provide: SessionLimitPromptService, useValue: {} },
        {
          provide: ActivatedRoute,
          useValue: {
            snapshot: { queryParamMap: convertToParamMap({}) },
            queryParamMap: of(convertToParamMap({})),
          },
        },
      ],
    });
  });

  const dialogText = () =>
    (document.body.textContent ?? '').replace(/\s+/g, ' ');

  function clickButton(label: string): void {
    const button = Array.from(
      document.querySelectorAll<HTMLButtonElement>('app-login-locked-modal button'),
    ).find((b) => b.textContent?.trim() === label);
    expect(button).withContext(label).toBeDefined();
    button!.click();
  }

  async function settle(fixture: ComponentFixture<unknown>): Promise<void> {
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
  }

  async function panel() {
    const fixture = TestBed.createComponent(ContextualLoginComponent);
    fixture.componentInstance.loginForm.patchValue({ email: 'ana@x.com' });
    await settle(fixture);
    return fixture;
  }

  async function store() {
    const fixture = TestBed.createComponent(AuthModalComponent);
    fixture.componentRef.setInput('isOpen', true);
    await settle(fixture);
    fixture.componentInstance.authForm.patchValue({ email: 'ana@x.com' });
    await settle(fixture);
    return fixture;
  }

  for (const [name, open] of [
    ['panel', panel],
    ['tienda en línea', store],
  ] as const) {
    it(`${name}: muestra el texto anónimo, sin el correo, y sin toast`, async () => {
      const fixture = await open();
      authError.set(LOCKED);
      await settle(fixture);

      expect(fixture.componentInstance.loginLockedOpen()).toBeTrue();
      expect(fixture.componentInstance.rateLimitOpen()).toBeFalse();
      expect(dialogText()).toContain(COPY);
      expect(
        document.querySelector('app-login-locked-modal')!.textContent,
      ).not.toContain('ana@x.com');
      expect(toast.error).not.toHaveBeenCalled();
      fixture.destroy();
    });

    it(`${name}: cerrar deja el formulario listo y otro intento lo vuelve a mostrar`, async () => {
      const fixture = await open();
      authError.set(LOCKED);
      await settle(fixture);
      clickButton('Entendido');
      await settle(fixture);
      expect(fixture.componentInstance.loginLockedOpen()).toBeFalse();
      expect(authError()).toBeNull();

      authError.set({ ...LOCKED });
      await settle(fixture);
      expect(fixture.componentInstance.loginLockedOpen()).toBeTrue();
      fixture.destroy();
    });
  }

  it('panel: «¿Olvidaste tu contraseña?» lleva a la recuperación', async () => {
    const fixture = await panel();
    const navigate = spyOn(TestBed.inject(Router), 'navigate').and.resolveTo(true);
    authError.set(LOCKED);
    await settle(fixture);
    clickButton('¿Olvidaste tu contraseña?');
    expect(navigate).toHaveBeenCalledWith(['/auth/forgot-owner-password']);
    fixture.destroy();
  });

  it('tienda en línea: «¿Olvidaste tu contraseña?» abre la recuperación en el mismo modal', async () => {
    const fixture = await store();
    authError.set(LOCKED);
    await settle(fixture);
    clickButton('¿Olvidaste tu contraseña?');
    expect(fixture.componentInstance.mode()).toBe('forgot');
    expect(fixture.componentInstance.loginLockedOpen()).toBeFalse();
    fixture.destroy();
  });
});
