import { DOCUMENT } from '@angular/common';
import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { Title } from '@angular/platform-browser';
import { ActivatedRoute, Router } from '@angular/router';
import { Observable } from 'rxjs';
import { AuthFacade } from '../../../../core/store/auth/auth.facade';
import { SessionService } from '../../../../core/services/session.service';
import { forgetAiConnect, rememberAiConnect } from '../../../../core/utils/ai-connect-intent';
import { parseApiError } from '../../../../core/utils/parse-api-error';
import { AlertBannerComponent } from '../../../../shared/components/alert-banner/alert-banner.component';
import { ButtonComponent } from '../../../../shared/components/button/button.component';
import { CardComponent } from '../../../../shared/components/card/card.component';
import { InputComponent } from '../../../../shared/components/input/input.component';
import { SelectorComponent } from '../../../../shared/components/selector/selector.component';
import { SettingToggleComponent } from '../../../../shared/components/setting-toggle/setting-toggle.component';
import { SpinnerComponent } from '../../../../shared/components/spinner/spinner.component';
import { AiConnectRequest, ConnectAiService } from './connect-ai.service';

const EXPIRY_OPTIONS = [
  { value: 7, label: '7 días' },
  { value: 30, label: '30 días' },
  { value: 90, label: '90 días' },
  { value: 365, label: '1 año' },
];

/**
 * QUI-1385 · Como dueño, quiero conectar mi IA iniciando sesión, elegir la
 * tienda y ver qué autorizo, sin copiar llaves.
 */
@Component({
  selector: 'app-connect-ai',
  imports: [
    ReactiveFormsModule,
    AlertBannerComponent,
    ButtonComponent,
    CardComponent,
    InputComponent,
    SelectorComponent,
    SettingToggleComponent,
    SpinnerComponent,
  ],
  template: `
    <main
      class="min-h-screen flex items-center justify-center py-8 px-4 bg-[var(--color-background)]"
    >
      <div class="max-w-md w-full space-y-6">
        <div class="text-center">
          <div
            class="mx-auto h-14 w-14 bg-[var(--color-primary)] rounded-full flex items-center justify-center mb-4"
          >
            <span class="text-white font-bold text-xl">V</span>
          </div>
          <h1 class="text-2xl font-extrabold text-[var(--color-text-primary)]">
            {{ title() }}
          </h1>
        </div>

        @if (request(); as request) {
          <app-card shadow="md" overflow="visible">
            <div
              class="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 mb-5 text-sm text-[var(--color-text-secondary)]"
            >
              <p class="min-w-0 break-words">
                Entraste como
                <strong class="text-[var(--color-text-primary)]">{{
                  request.user.name || request.user.email
                }}</strong>
                @if (request.user.name && request.user.email) {
                  <span class="block text-xs break-all">{{ request.user.email }}</span>
                }
              </p>
              <app-button
                variant="ghost"
                size="sm"
                [disabled]="busy()"
                (clicked)="switchAccount()"
                >Usar otra cuenta</app-button
              >
            </div>
            @if (request.stores.length === 0) {
              <p class="text-sm text-[var(--color-text-secondary)] mb-4">
                No tienes tiendas con esta conexión encendida. Enciéndela en
                Configuración o pídelo a quien administra la tienda.
              </p>
              <app-button
                variant="outline"
                [fullWidth]="true"
                [loading]="busy()"
                (clicked)="cancel()"
                >Volver</app-button
              >
            } @else {
              <form [formGroup]="form" (ngSubmit)="approve()" class="space-y-5">
                @if (!request.program.known) {
                  <app-alert-banner variant="warning" icon="alert-triangle">
                    {{
                      request.program.local
                        ? 'Es un programa de este computador.'
                        : 'Vendix no reconoce este programa.'
                    }}
                    Autoriza solo si tú empezaste la conexión.
                  </app-alert-banner>
                }

                @if (request.stores.length > 1) {
                  <app-selector
                    label="Tienda"
                    formControlName="store_id"
                    placeholder="Elige la tienda"
                    [options]="storeOptions()"
                    [searchable]="request.stores.length > 8"
                  ></app-selector>
                } @else {
                  <p class="text-sm text-[var(--color-text-secondary)]">
                    Tienda
                    <strong class="block text-base text-[var(--color-text-primary)]">{{
                      request.stores[0].name
                    }}</strong>
                  </p>
                }

                <ul class="text-sm space-y-1 text-[var(--color-text-secondary)]">
                  <li>Podrá consultar lo que tú puedes ver en la tienda.</li>
                  @if (canPropose()) {
                    <li>Podrá proponer cambios. Tú apruebas cada uno.</li>
                    <li>No podrá ver contraseñas.</li>
                  } @else {
                    <li>No podrá cambiar nada ni ver contraseñas.</li>
                  }
                </ul>

                @if (changesEnabled()) {
                  <app-setting-toggle
                    formControlName="can_propose"
                    label="También proponer cambios"
                    description="Tú apruebas cada uno en Vendix"
                  ></app-setting-toggle>
                }

                <app-setting-toggle
                  formControlName="personal_data"
                  label="Incluir datos personales"
                  description="Teléfonos, correos, documentos y salarios"
                ></app-setting-toggle>

                <app-selector
                  label="Vence en"
                  formControlName="expires_in_days"
                  [options]="expiryOptions"
                ></app-selector>

                <app-input
                  label="Tu contraseña de Vendix"
                  type="password"
                  formControlName="password"
                  [control]="form.controls.password"
                ></app-input>

                <label
                  class="flex items-start gap-3 text-sm text-[var(--color-text-secondary)] cursor-pointer"
                >
                  <input
                    type="checkbox"
                    formControlName="accepted"
                    class="mt-0.5 h-5 w-5 shrink-0 accent-[var(--color-primary)]"
                  />
                  <span>{{ request.consent.text }}</span>
                </label>

                @if (error()) {
                  <p role="alert" class="text-sm text-[var(--color-destructive)]">
                    {{ error() }}
                  </p>
                }

                <div class="flex gap-3">
                  <app-button
                    class="flex-1"
                    type="button"
                    variant="outline"
                    [fullWidth]="true"
                    [disabled]="busy()"
                    (clicked)="cancel()"
                    >Cancelar</app-button
                  >
                  <app-button
                    class="flex-1"
                    type="submit"
                    [fullWidth]="true"
                    [disabled]="!ready() || busy()"
                    [loading]="busy()"
                    >Autorizar</app-button
                  >
                </div>
                <p class="text-xs text-center text-[var(--color-text-secondary)] break-all">
                  Volverás a {{ request.program.returns_to }}
                </p>
              </form>
            }
          </app-card>
        } @else if (error()) {
          <p role="alert" class="text-center text-[var(--color-text-secondary)]">
            {{ error() }}
          </p>
        } @else {
          <div class="flex justify-center"><app-spinner></app-spinner></div>
        }
      </div>
    </main>
  `,
})
export class ConnectAiComponent {
  private readonly service = inject(ConnectAiService);
  private readonly auth = inject(AuthFacade);
  private readonly session = inject(SessionService);
  private readonly router = inject(Router);
  private readonly destroyRef = inject(DestroyRef);
  private readonly window = inject(DOCUMENT).defaultView;
  private readonly uid = inject(ActivatedRoute).snapshot.paramMap.get('uid') ?? '';

  readonly expiryOptions = EXPIRY_OPTIONS;
  readonly request = signal<AiConnectRequest | null>(null);
  readonly error = signal<string | null>(null);
  readonly busy = signal(false);

  readonly form = new FormGroup({
    store_id: new FormControl<number | null>(null, Validators.required),
    personal_data: new FormControl(false, { nonNullable: true }),
    can_propose: new FormControl(false, { nonNullable: true }),
    expires_in_days: new FormControl(90, { nonNullable: true }),
    password: new FormControl('', {
      nonNullable: true,
      validators: Validators.required,
    }),
    accepted: new FormControl(false, {
      nonNullable: true,
      validators: Validators.requiredTrue,
    }),
  });
  private readonly status = toSignal(this.form.statusChanges, {
    initialValue: this.form.status,
  });

  private readonly storeId = toSignal(this.form.controls.store_id.valueChanges, {
    initialValue: this.form.controls.store_id.value,
  });
  private readonly wantsChanges = toSignal(
    this.form.controls.can_propose.valueChanges,
    { initialValue: this.form.controls.can_propose.value },
  );

  /** Cada tienda decide si deja proponer. */
  readonly changesEnabled = computed(
    () =>
      this.request()?.stores.find(({ id }) => id === Number(this.storeId()))
        ?.changes_enabled ?? false,
  );
  readonly canPropose = computed(
    () => this.changesEnabled() && this.wantsChanges(),
  );
  readonly ready = computed(() => this.status() === 'VALID');
  readonly title = computed(() => {
    const name = this.request()?.program.name;
    return name ? `Conectar ${name}` : 'Conectar una IA';
  });
  readonly storeOptions = computed(() =>
    (this.request()?.stores ?? []).map(({ id, name }) => ({
      value: id,
      label: name,
    })),
  );

  constructor() {
    inject(Title).setTitle('Conectar una IA | Vendix');
    // Dentro de otra página alguien podría disfrazar el botón.
    if (this.embedded()) {
      this.error.set('Abre esta página en su propia ventana.');
      return;
    }
    // Si la sesión falta o venció, se vuelve aquí al iniciarla.
    rememberAiConnect(this.uid);
    if (!this.auth.isAuthenticated()) {
      void this.router.navigateByUrl('/auth/login');
      return;
    }
    this.service
      .load(this.uid)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (request) => {
          if (request.stores.length === 1) {
            this.form.controls.store_id.setValue(request.stores[0].id);
          }
          this.request.set(request);
        },
        error: (error) => {
          if (error?.status !== 401) forgetAiConnect();
          this.fail(error);
        },
      });
  }

  approve(): void {
    const request = this.request();
    const { store_id, personal_data, expires_in_days, password } =
      this.form.getRawValue();
    if (!request || this.form.invalid || store_id === null) return;
    this.leave(
      this.service.approve(this.uid, {
        store_id,
        personal_data,
        can_propose: this.canPropose(),
        expires_in_days: Number(expires_in_days),
        password,
        consent_version: request.consent.version,
      }),
    );
  }

  cancel(): void {
    this.leave(this.service.deny(this.uid));
  }

  /** Cierra esta sesión; al iniciar la otra se vuelve a esta solicitud. */
  switchAccount(): void {
    if (this.busy()) return;
    this.busy.set(true);
    rememberAiConnect(this.uid);
    this.session.terminateSession('explicit', '/auth/login');
  }

  /** Vuelve al programa; el botón sigue ocupado hasta que la página cambia. */
  private leave(decision: Observable<string>): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.error.set(null);
    decision.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: (url) => {
        forgetAiConnect();
        this.go(url);
      },
      error: (error) => {
        // Venció o ya se respondió. Con otro error, la solicitud sigue viva.
        if (error?.status === 410) forgetAiConnect();
        this.busy.set(false);
        this.form.controls.password.reset();
        this.fail(error);
      },
    });
  }

  protected go(url: string): void {
    this.window?.location.assign(url);
  }

  protected embedded(): boolean {
    return !!this.window && this.window.self !== this.window.top;
  }

  private fail(error: unknown): void {
    this.error.set(parseApiError(error).userMessage);
  }
}
