import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormsModule } from '@angular/forms';

import { parseApiError } from '../../../../../core/utils/parse-api-error';
import {
  ButtonComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  type SelectorOption,
  ToggleComponent,
} from '../../../../../shared/components';
import { type McpConnectionCreated, McpService, type McpSettings } from './mcp.service';

const DEFAULT_DAYS = 90;
const EXPIRY: SelectorOption[] = [
  { value: 7, label: '7 días' },
  { value: 30, label: '30 días' },
  { value: 90, label: '90 días' },
  { value: 365, label: '1 año' },
];

/** «Conectar»: name, what it allows, expiry, acceptance and password. */
@Component({
  selector: 'app-mcp-create-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    FormsModule,
    ButtonComponent,
    InputComponent,
    ModalComponent,
    SelectorComponent,
    ToggleComponent,
  ],
  template: `
    <app-modal [(isOpen)]="isOpen" title="Conectar una inteligencia artificial" size="md">
      <div class="flex flex-col gap-4">
        <app-input
          label="Nombre"
          [required]="true"
          [maxlength]="120"
          placeholder="Ej.: Claude de Laura"
          [ngModel]="name()"
          (ngModelChange)="name.set($event ?? '')"
        />
        <div>
          <p class="text-xs font-semibold text-text-primary">Qué permite</p>
          <p class="mt-1 text-sm text-text-primary">
            {{ canPropose() ? 'Consultar lo que tú puedes ver y proponer cambios.' : 'Solo consultar lo que tú puedes ver.' }}
          </p>
        </div>
        @if (changesEnabled()) {
          <div class="flex items-center gap-4">
            <div class="min-w-0 flex-1">
              <p class="text-sm font-semibold text-text-primary">También proponer cambios</p>
              <p class="text-xs text-text-secondary">También de la configuración. Tú apruebas cada uno en Vendix</p>
            </div>
            <app-toggle
              ariaLabel="También proponer cambios"
              [checked]="canPropose()"
              (toggled)="canPropose.set($event)"
            />
          </div>
        } @else {
          <p class="text-xs text-text-secondary" data-testid="mcp-changes-off">
            Para que también proponga cambios, quien administra la tienda los enciende en «Cambios por aprobar».
          </p>
        }
        <div class="flex items-center gap-4">
          <div class="min-w-0 flex-1">
            <p class="text-sm font-semibold text-text-primary">Mostrar datos personales</p>
            <p class="text-xs text-text-secondary">Contacto, documentos y salarios</p>
          </div>
          <app-toggle
            ariaLabel="Mostrar datos personales"
            [checked]="personalData()"
            (toggled)="personalData.set($event)"
          />
        </div>
        <app-selector
          label="Vence en"
          [options]="expiry"
          [ngModel]="days()"
          (ngModelChange)="days.set($event)"
        />
        <app-input
          label="Tu contraseña de Vendix"
          type="password"
          [required]="true"
          [ngModel]="password()"
          (ngModelChange)="password.set($event ?? '')"
        />
        <label class="flex min-h-11 cursor-pointer items-start gap-3 text-sm text-text-primary">
          <input
            type="checkbox"
            class="mt-0.5 h-5 w-5 shrink-0 accent-primary"
            data-testid="mcp-consent"
            [checked]="accepted()"
            (change)="accepted.set(!accepted())"
          />
          <span>{{ consent()?.text }}</span>
        </label>
        @if (error()) {
          <p class="text-sm text-error" role="alert">{{ error() }}</p>
        }
      </div>
      <div slot="footer" class="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="outline" (clicked)="isOpen.set(false)">Cancelar</app-button>
        <app-button [loading]="busy()" [disabled]="!canSubmit()" (clicked)="submit()">
          Crear llave
        </app-button>
      </div>
    </app-modal>
  `,
})
export class McpCreateModalComponent {
  private readonly api = inject(McpService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model(false);
  readonly consent = input<McpSettings['consent']>();
  readonly changesEnabled = input(false);
  readonly created = output<McpConnectionCreated>();

  protected readonly expiry = EXPIRY;
  readonly name = signal('');
  readonly personalData = signal(false);
  readonly canPropose = signal(false);
  readonly days = signal(DEFAULT_DAYS);
  readonly password = signal('');
  readonly accepted = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly canSubmit = computed(
    () => !!this.name().trim() && !!this.password() && this.accepted() && !this.busy(),
  );

  constructor() {
    // On opening and on closing: the password does not stay in memory.
    effect(() => {
      this.isOpen();
      untracked(() => this.reset());
    });
  }

  submit(): void {
    const consent = this.consent();
    if (!this.canSubmit() || !consent) return;
    this.busy.set(true);
    this.error.set('');
    this.api
      .create({
        name: this.name().trim(),
        personal_data: this.personalData(),
        can_propose: this.changesEnabled() && this.canPropose(),
        expires_in_days: Number(this.days()),
        password: this.password(),
        consent_version: consent.version,
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (connection) => {
          this.busy.set(false);
          this.isOpen.set(false);
          this.created.emit(connection);
        },
        error: (error: unknown) => {
          this.busy.set(false);
          this.error.set(parseApiError(error).userMessage);
        },
      });
  }

  private reset(): void {
    this.name.set('');
    this.personalData.set(false);
    this.canPropose.set(false);
    this.days.set(DEFAULT_DAYS);
    this.password.set('');
    this.accepted.set(false);
    this.error.set('');
  }
}
