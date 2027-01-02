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
import { ButtonComponent, InputComponent, ModalComponent } from '../../../../../shared/components';
import { type McpConnection, McpService } from './mcp.service';

/** QUI-1550 · «Cambiar modo»: only consult, or also propose changes. */
@Component({
  selector: 'app-mcp-mode-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, ButtonComponent, InputComponent, ModalComponent],
  template: `
    <app-modal
      [isOpen]="!!connection()"
      (isOpenChange)="!$event && connection.set(null)"
      title="Cambiar modo"
      [subtitle]="connection()?.name ?? ''"
      size="md"
    >
      <div class="flex flex-col gap-4">
        <div role="radiogroup" aria-label="Qué puede hacer" class="flex flex-col gap-2">
          <label class="flex min-h-11 cursor-pointer items-start gap-3 rounded-xl border border-border p-3">
            <input
              type="radio"
              name="mcp-mode"
              class="mt-0.5 h-5 w-5 shrink-0 accent-primary"
              data-testid="mcp-mode-read"
              [checked]="!canPropose()"
              (change)="canPropose.set(false)"
            />
            <span>
              <span class="block text-sm font-semibold text-text-primary">Solo consultar</span>
              <span class="block text-xs text-text-secondary">
                Lee la tienda. Lo que esté por aprobar se cancela.
              </span>
            </span>
          </label>
          <label
            class="flex min-h-11 items-start gap-3 rounded-xl border border-border p-3"
            [class.cursor-pointer]="!blocked()"
            [class.opacity-60]="blocked()"
          >
            <input
              type="radio"
              name="mcp-mode"
              class="mt-0.5 h-5 w-5 shrink-0 accent-primary"
              data-testid="mcp-mode-propose"
              [checked]="canPropose()"
              [disabled]="!!blocked()"
              (change)="canPropose.set(true)"
            />
            <span>
              <span class="block text-sm font-semibold text-text-primary">
                Consultar y proponer cambios
              </span>
              <span class="block text-xs text-text-secondary">
                También de la configuración. Tú apruebas cada uno en Vendix. Contraseñas y llaves se
                escriben solo en el panel.
              </span>
            </span>
          </label>
        </div>
        @if (blocked(); as reason) {
          <p class="text-xs text-text-secondary" data-testid="mcp-mode-blocked">{{ reason }}</p>
        }
        @if (needsPassword()) {
          <app-input
            label="Tu contraseña de Vendix"
            type="password"
            [required]="true"
            [ngModel]="password()"
            (ngModelChange)="password.set($event ?? '')"
          />
        }
        @if (error()) {
          <p class="text-sm text-error" role="alert">{{ error() }}</p>
        }
      </div>
      <div slot="footer" class="flex w-full flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <app-button variant="outline" (clicked)="connection.set(null)">Cancelar</app-button>
        <app-button [loading]="busy()" [disabled]="!canSubmit()" (clicked)="submit()">
          Guardar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class McpModeModalComponent {
  private readonly api = inject(McpService);
  private readonly destroyRef = inject(DestroyRef);

  /** The one being changed; `null` closes it. */
  readonly connection = model<McpConnection | null>(null);
  readonly changesEnabled = input(false);
  readonly changed = output<McpConnection>();

  readonly canPropose = signal(false);
  readonly password = signal('');
  protected readonly busy = signal(false);
  protected readonly error = signal('');

  /** Why it cannot start proposing, in the words of the person. */
  protected readonly blocked = computed(() => {
    const row = this.connection();
    if (!row || row.can_propose) return '';
    if (!row.is_mine) return 'Solo su dueño puede permitirle proponer cambios.';
    return this.changesEnabled()
      ? ''
      : 'Esta tienda tiene apagados los cambios. Quien la administra los enciende en «Cambios por aprobar».';
  });
  private readonly differs = computed(() => {
    const row = this.connection();
    return !!row && row.can_propose !== this.canPropose();
  });
  protected readonly needsPassword = computed(() => this.differs() && this.canPropose());
  protected readonly canSubmit = computed(
    () => this.differs() && !this.busy() && (!this.needsPassword() || !!this.password()),
  );

  constructor() {
    // On opening and on closing: the password does not stay in memory.
    effect(() => {
      const row = this.connection();
      untracked(() => {
        this.canPropose.set(!!row?.can_propose);
        this.password.set('');
        this.error.set('');
      });
    });
  }

  submit(): void {
    const row = this.connection();
    if (!row || !this.canSubmit()) return;
    this.busy.set(true);
    this.error.set('');
    this.api
      .setMode(row.id, this.canPropose(), this.needsPassword() ? this.password() : undefined)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (connection) => {
          this.busy.set(false);
          this.connection.set(null);
          this.changed.emit(connection);
        },
        error: (error: unknown) => {
          this.busy.set(false);
          this.error.set(parseApiError(error).userMessage);
        },
      });
  }
}
