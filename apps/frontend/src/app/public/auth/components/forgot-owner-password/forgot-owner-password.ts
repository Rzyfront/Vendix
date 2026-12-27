import {Component, OnInit, inject, signal, DestroyRef, effect} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { Actions, ofType } from '@ngrx/effects';
import { take } from 'rxjs/operators';
import { DOCUMENT } from '@angular/common';
import { Meta, Title } from '@angular/platform-browser';
import { applyMarketingPageMetadata, MARKETING_PAGES } from '../../../marketing-page-metadata';

import { RouterModule, Router } from '@angular/router';
import {
  FormBuilder,
  FormGroup,
  Validators,
  ReactiveFormsModule,
} from '@angular/forms';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import * as AuthActions from '../../../../core/store/auth/auth.actions';
import { ConfigFacade } from '../../../../core/store/config';
import { DomainConfig } from '../../../../core/models/domain-config.interface';
import { ToastService } from '../../../../shared/components/toast/toast.service';
import { extractApiErrorMessage } from '../../../../core/utils/api-error-handler';
import { CardComponent } from '../../../../shared/components/card/card.component';
import { InputComponent } from '../../../../shared/components/input/input.component';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { IconComponent } from '../../../../shared/components/icon/icon.component';

@Component({
  selector: 'app-forgot-owner-password',
  standalone: true,
  imports: [
    RouterModule,
    ReactiveFormsModule,
    CardComponent,
    InputComponent,
    ButtonComponent,
    IconComponent
],
  template: `
    <!-- Container: Mobile-first con padding reducido en móvil -->
    <div
      class="min-h-screen flex items-center justify-center p-4 sm:p-6 lg:p-8 bg-gradient-to-br from-[var(--color-background)] to-[rgba(126,215,165,0.1)]"
    >
      <!-- Content wrapper: full-width en mobile, max-width en desktop -->
      <div class="w-full max-w-sm space-y-6">
        <!-- Header: Tamaños reducidos en mobile -->
        <div class="text-center">
          <!-- Logo más pequeño en mobile -->
          <div class="mx-auto flex items-center justify-center gap-2 mb-3">
            <div
              class="w-9 h-9 sm:w-10 sm:h-10 bg-[var(--color-primary)] rounded-xl flex items-center justify-center"
            >
              <app-icon name="key" [size]="20" color="var(--dark-on-primary, white)"></app-icon>
            </div>
            <h1 class="text-lg sm:text-xl font-semibold text-[var(--color-text-primary)]">
              Vendix
            </h1>
          </div>

          <!-- Título responsive -->
          <h2 class="text-xl sm:text-2xl font-bold text-[var(--color-text-primary)]">
            Recuperar Contraseña
          </h2>
          <p class="mt-2 mb-2 text-sm text-[var(--color-text-secondary)] px-2">
            Ingresa tu email para recibir instrucciones. El V-link de tu tienda u organización es opcional.
          </p>
        </div>

        <!-- Card con form y padding responsive -->
        <app-card class="!mt-6 sm:!mt-8" shadow="md" [animateOnLoad]="true" [responsivePadding]="true">
          <form
            [formGroup]="forgotPasswordForm"
            (ngSubmit)="onSubmit()"
            class="space-y-5"
          >
            <!-- Error alert (compacto) -->
            @if (error()) {
              <div class="rounded-lg bg-red-50 p-3 border border-red-200">
                <div class="flex items-start gap-2">
                  <app-icon
                    name="alert-circle"
                    [size]="18"
                    class="text-red-500 flex-shrink-0 mt-0.5"
                  ></app-icon>
                  <p class="text-sm text-red-700">{{ error() }}</p>
                </div>
              </div>
            }

            <!-- Inputs con gap reducido -->
            <div class="space-y-4">
              <app-input
                label="V-link (opcional)"
                formControlName="vlink"
                [control]="forgotPasswordForm.get('vlink')"
                type="text"
                size="md"
                placeholder="mi-tienda"
              ></app-input>

              <app-input
                label="Email"
                formControlName="email"
                [control]="forgotPasswordForm.get('email')"
                type="email"
                size="md"
                placeholder="tu@correo.com"
              ></app-input>
            </div>

            <!-- Submit button -->
            <app-button
              type="submit"
              variant="primary"
              size="md"
              [disabled]="!forgotPasswordForm.valid || isLoading()"
              [loading]="isLoading()"
              [fullWidth]="true"
              [showTextWhileLoading]="true"
            >
              @if (isLoading()) {
                Enviando...
              } @else {
                Enviar Instrucciones
              }
            </app-button>

            <!-- Back link -->
            <div class="text-center pt-2">
              <a
                routerLink="/auth/login"
                class="text-sm font-medium text-[var(--color-primary)] hover:underline"
              >
                ← Volver a Iniciar Sesión
              </a>
            </div>
          </form>
        </app-card>
      </div>
    </div>
  `,
  styleUrls: [],
})
export class ForgotOwnerPasswordComponent implements OnInit {
  // SEO-TECH-04: noindex y sin canonical a la portada en el host comercial (en tiendas no toca nada).
  private readonly restoreMarketingMetadata = applyMarketingPageMetadata(
    inject(DOCUMENT),
    inject(Title),
    inject(Meta),
    MARKETING_PAGES.forgotPassword,
  );
  private readonly marketingMetadataCleanup = inject(DestroyRef).onDestroy(
    this.restoreMarketingMetadata,
  );

  private destroyRef = inject(DestroyRef);
  forgotPasswordForm: FormGroup;
  readonly isLoading = signal(false);
  readonly error = signal<string | null>(null);

  private toast = inject(ToastService);
  private actions$ = inject(Actions);
  private configFacade = inject(ConfigFacade);

  constructor(
    private fb: FormBuilder,
    private authFacade: AuthFacade,
    private router: Router,
  ) {
    this.forgotPasswordForm = this.fb.group({
      // QUI-943: optional, like the staff login. The backend accepts the
      // organization or the store V-link, or resolves the account by email.
      vlink: [''],
      email: ['', [Validators.required, Validators.email]],
    });

    // Prefill the V-link of the store/organization whose login sent the user
    // here, so a store employee never has to guess their organization slug.
    effect(() => {
      const vlink = this.contextVlink(this.configFacade.appConfig()?.domainConfig);
      const control = this.forgotPasswordForm.get('vlink');
      if (vlink && control && control.pristine && !control.value) {
        control.setValue(vlink);
      }
    });
  }

  private contextVlink(domainConfig: DomainConfig | undefined): string {
    if (!domainConfig?.environment) return '';
    if (domainConfig.environment.startsWith('STORE_')) {
      return domainConfig.store_slug || '';
    }
    if (domainConfig.environment.startsWith('ORG_')) {
      return domainConfig.organization_slug || '';
    }
    return '';
  }

  ngOnInit(): void {
    // Subscribe to error changes to display them on screen
    this.authFacade.error$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe((error) => {
      if (error) {
        const errorMessage =
          typeof error === 'string' ? error : extractApiErrorMessage(error);
        this.error.set(errorMessage);
      } else {
        this.error.set(null);
      }
    });

    this.authFacade.loading$
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((isLoading) => this.isLoading.set(isLoading));
  }

  onSubmit(): void {
    if (this.forgotPasswordForm.valid) {
      this.error.set(null); // Clear any previous errors
      const { vlink, email } = this.forgotPasswordForm.value;

      // QUI-943: react to the request's own outcome. The previous code
      // subscribed to `error$`, whose synchronous `null` emission showed the
      // success toast before the request finished and called
      // `errorSubscription.unsubscribe()` before the const existed
      // (ReferenceError). Failures are toasted by `failureToast$` and shown
      // inline through `error$`, so only success is handled here.
      this.actions$
        .pipe(
          ofType(
            AuthActions.forgotOwnerPasswordSuccess,
            AuthActions.forgotOwnerPasswordFailure,
          ),
          take(1),
          takeUntilDestroyed(this.destroyRef),
        )
        .subscribe((action) => {
          if (action.type !== AuthActions.forgotOwnerPasswordSuccess.type) {
            return;
          }
          this.toast.success(
            'Si los datos son correctos, recibirás un email con instrucciones.',
          );
          this.router.navigate(['/auth/login']);
        });

      this.authFacade.forgotOwnerPassword(vlink?.trim() || undefined, email);
    } else {
      this.forgotPasswordForm.markAllAsTouched();
    }
  }
}
