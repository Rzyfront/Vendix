import {Component, OnInit, OnDestroy, inject, signal, computed, DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { DOCUMENT } from '@angular/common';
import { Meta, Title } from '@angular/platform-browser';
import { applyMarketingPageMetadata, MARKETING_PAGES } from '../../../marketing-page-metadata';

import { RouterModule, Router, ActivatedRoute } from '@angular/router';
import {
  FormBuilder,
  FormGroup,
  Validators,
  ReactiveFormsModule,
  AbstractControl,
  ValidationErrors,
} from '@angular/forms';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import * as AuthActions from '../../../../core/store/auth/auth.actions';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { tap } from 'rxjs/operators';
import { Actions, ofType } from '@ngrx/effects';
import { extractApiErrorMessage } from '../../../../core/utils/api-error-handler';
import { CardComponent } from '../../../../shared/components/card/card.component';
import { InputComponent } from '../../../../shared/components/input/input.component';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { PasswordRequirementsComponent } from '../../../../shared/components/password-requirements/password-requirements.component';
import { passwordPolicyValidator } from '../../../../core/utils/password-policy';

/**
 * @deprecated Alias de compatibilidad. La política vive en
 * `core/utils/password-policy`; este símbolo se mantiene solo para no romper
 * imports antiguos.
 */
export const passwordStrengthValidator = passwordPolicyValidator;

// Custom validator to check if passwords match
export function passwordsMatchValidator(
  control: AbstractControl,
): ValidationErrors | null {
  const new_password = control.get('new_password');
  const confirmPassword = control.get('confirmPassword');
  return new_password &&
    confirmPassword &&
    new_password.value !== confirmPassword.value
    ? { passwordsMismatch: true }
    : null;
}

@Component({
  selector: 'app-reset-owner-password',
  standalone: true,
  imports: [
    RouterModule,
    ReactiveFormsModule,
    CardComponent,
    InputComponent,
    ButtonComponent,
    PasswordRequirementsComponent
],
  template: `
    <div
      class="min-h-screen flex items-center justify-center py-12 px-4 sm:px-6 lg:px-8 bg-gradient-to-br from-[var(--color-background)] to-[rgba(126, 215, 165, 0.1)]"
      >
      <div class="max-w-sm w-full space-y-8">
        <!-- Header section with logo and title -->
        <div class="text-center my-3">
          <div
            class="mx-auto h-16 w-16 bg-[var(--color-primary)] rounded-full flex items-center justify-center mb-4"
            >
            <span class="text-white font-bold text-xl">V</span>
          </div>
          <h2
            class="mt-6 text-2xl font-extrabold text-[var(--color-text-primary)]"
            >
            Restablecer Contraseña
          </h2>
          @if (!completed()) {
            <p class="mt-2 text-sm text-[var(--color-text-secondary)]">
              Ingresa tu nueva contraseña.
            </p>
          }
        </div>
    
        @if (completed()) {
          <!-- QUI-1264: confirmación en la misma página -->
          <app-card shadow="md" [animateOnLoad]="true">
            <div class="space-y-6 text-center" role="status">
              <p class="text-base font-semibold text-[var(--color-text-primary)]">
                Tu contraseña se cambió
              </p>
              <p class="text-sm text-[var(--color-text-secondary)]">
                Ya puedes ingresar con tu contraseña nueva. Por seguridad cerramos
                las demás sesiones abiertas.
              </p>
              <app-button
                type="button"
                variant="primary"
                size="md"
                [fullWidth]="true"
                (clicked)="goToLogin()"
                >Iniciar sesión</app-button
              >
            </div>
          </app-card>
        } @else {
        <!-- Card with form -->
        <app-card shadow="md" class="mt-20" [animateOnLoad]="true">
          <form
            [formGroup]="resetPasswordForm"
            (ngSubmit)="onSubmit()"
            class="space-y-8"
            >
            <div class="space-y-4">
              <!-- Error message display -->
              @if (errorMessage()) {
                <div
                  class="rounded-md bg-[rgba(239, 68, 68, 0.1)] p-4 border border-[rgba(239, 68, 68, 0.2)]"
                  >
                  <div class="flex">
                    <div class="flex-shrink-0">
                      <svg
                        class="h-5 w-5 text-[var(--color-destructive)]"
                        viewBox="0 0 20 20"
                        fill="currentColor"
                        >
                        <path
                          fill-rule="evenodd"
                          d="M10 18a8 8 0 100-16 8 8 0 000 16zM8.707 7.293a1 1 0 00-1.414 1.414L8.586 10l-1.293 1.293a1 1 0 101.414 1.414L10 11.414l1.293 1.293a1 1 0 001.414-1.414L11.414 10l1.293-1.293a1 1 0 00-1.414-1.414L10 8.586 8.707 7.293z"
                          clip-rule="evenodd"
                          />
                      </svg>
                    </div>
                    <div class="ml-3">
                      <h3
                        class="text-sm font-medium text-[var(--color-destructive)]"
                        >
                        {{ errorMessage() }}
                      </h3>
                      @if (linkInvalid()) {
                        <button
                          type="button"
                          class="mt-2 text-sm font-medium underline text-[var(--color-primary)]"
                          (click)="requestNewLink()"
                        >
                          Pedir un enlace nuevo
                        </button>
                      }
                    </div>
                  </div>
                </div>
              }
    
              <app-input
                label="Nueva Contraseña"
                formControlName="new_password"
                [control]="resetPasswordForm.get('new_password')"
                type="password"
                size="md"
                placeholder="••••••••"
              ></app-input>

              <app-password-requirements
                [control]="resetPasswordForm.get('new_password')"
              ></app-password-requirements>

              <app-input
                label="Confirmar Nueva Contraseña"
                formControlName="confirmPassword"
                [control]="resetPasswordForm.get('confirmPassword')"
                type="password"
                size="md"
                placeholder="••••••••"
              ></app-input>
    
              <!-- Passwords mismatch error -->
              @if (
                resetPasswordForm.hasError('passwordsMismatch') &&
                resetPasswordForm.get('confirmPassword')?.touched
                ) {
                <div
                  class="text-sm text-[var(--color-destructive)]"
                  >
                  Las contraseñas no coinciden.
                </div>
              }
            </div>
    
            <app-button
              type="submit"
              variant="primary"
              size="md"
              [disabled]="!resetPasswordForm.valid || isLoading()"
              [loading]="isLoading()"
              [fullWidth]="true"
              [showTextWhileLoading]="true"
              class="mt-4 w-full"
              >
              @if (isLoading()) {
                Restableciendo contraseña...
              } @else {
                Restablecer Contraseña
              }
            </app-button>
    
            <!-- Back to login link -->
            <div class="flex justify-center mt-4">
              <div class="text-sm">
                <a
                  routerLink="/auth/login"
                  class="font-medium text-[var(--color-primary)] hover:text-[var(--color-secondary)]"
                  >
                  Volver a Iniciar Sesión
                </a>
              </div>
            </div>
          </form>
        </app-card>
        }
      </div>
    </div>
    `,
  styleUrls: [],
})
export class ResetOwnerPasswordComponent implements OnInit, OnDestroy {
  // SEO-TECH-04: noindex y sin canonical a la portada en el host comercial (en tiendas no toca nada).
  private readonly restoreMarketingMetadata = applyMarketingPageMetadata(
    inject(DOCUMENT),
    inject(Title),
    inject(Meta),
    MARKETING_PAGES.resetPassword,
  );
  private readonly marketingMetadataCleanup = inject(DestroyRef).onDestroy(
    this.restoreMarketingMetadata,
  );

  private destroyRef = inject(DestroyRef);
  resetPasswordForm: FormGroup;
  token: string | null = null;

  private toast = inject(ToastService);
  private readonly actions$ = inject(Actions);
  private readonly authFacade = inject(AuthFacade);

  readonly isLoading = this.authFacade.authLoading;
  readonly errorMessage = computed<string | null>(() => {
    const error = this.authFacade.authError();
    if (!error) return null;
    return typeof error === 'string' ? error : extractApiErrorMessage(error);
  });

  /** QUI-1264: la contraseña ya se cambió; la página lo confirma. */
  readonly completed = signal(false);

  /** El enlace venció, ya se usó o fue reemplazado: se ofrece pedir otro. */
  readonly linkInvalid = computed(() => {
    const error = this.authFacade.authError();
    return (
      !!error &&
      typeof error !== 'string' &&
      error.error_code === 'AUTH_RESET_TOKEN_001'
    );
  });

  constructor(
    private fb: FormBuilder,
    private router: Router,
    private route: ActivatedRoute,
  ) {
    this.resetPasswordForm = this.fb.group(
      {
        new_password: ['', [Validators.required, passwordPolicyValidator]],
        confirmPassword: ['', [Validators.required]],
      },
      { validators: passwordsMatchValidator },
    );
  }

  ngOnDestroy(): void {
    // Clear error state when component is destroyed to prevent affecting other components
    this.authFacade.setAuthError(null);
  }

  ngOnInit(): void {
    // Clear any previous error state when component initializes to avoid showing old errors
    this.authFacade.setAuthError(null);

    this.actions$
      .pipe(
        ofType(AuthActions.resetOwnerPasswordSuccess),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe(() => this.completed.set(true));

    this.route.queryParamMap
      .pipe(
        tap((params) => {
          this.token = params.get('token');
          if (!this.token) {
            this.toast.error(
              'Token de restablecimiento no encontrado o inválido.',
            );
            this.router.navigate(['/auth/login']);
          }
        }),
      )
      .pipe(takeUntilDestroyed(this.destroyRef)).subscribe();
  }

  goToLogin(): void {
    this.router.navigate(['/auth/login']);
  }

  requestNewLink(): void {
    this.router.navigate(['/auth/forgot-owner-password']);
  }

  onSubmit(): void {
    // Clear any previous error state before making the request
    this.authFacade.setAuthError(null);

    if (this.resetPasswordForm.valid && this.token) {
      const { new_password } = this.resetPasswordForm.value;
      this.authFacade.resetOwnerPassword(this.token, new_password);
    } else {
      this.resetPasswordForm.markAllAsTouched();
    }
  }
}
