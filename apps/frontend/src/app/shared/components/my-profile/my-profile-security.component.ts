import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  AbstractControl,
  FormControl,
  FormGroup,
  ReactiveFormsModule,
  ValidationErrors,
  Validators,
} from '@angular/forms';
import { finalize } from 'rxjs';

import { AuthService, OwnSession } from '../../../core/services/auth.service';
import { passwordPolicyValidator } from '../../../core/utils/password-policy';
import { ButtonComponent } from '../button/button.component';
import { DialogService } from '../dialog/dialog.service';
import { IconComponent } from '../icon/icon.component';
import { InputComponent } from '../input/input.component';
import { PasswordRequirementsComponent } from '../password-requirements/password-requirements.component';
import { SpinnerComponent } from '../spinner/spinner.component';
import { ToastService } from '../toast/toast.service';

const MINUTE_MS = 60_000;
/** The last activity is stored once a minute: within this margin it is «Ahora». */
const NOW_MARGIN_MS = 2 * MINUTE_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
const FIRST_SESSIONS = 5;

const DAY_FORMAT = new Intl.DateTimeFormat('es-CO', { day: 'numeric', month: 'short', year: 'numeric' });

/** «Ahora», «Hace 5 min», «Hace 3 h» or the day. */
export function lastSeen(session: OwnSession, now = Date.now()): string {
  const at = new Date(session.lastUsed ?? session.created_at ?? NaN).getTime();
  if (Number.isNaN(at)) return '';
  const ago = now - at;
  if (session.isCurrentSession || ago < NOW_MARGIN_MS) return 'Ahora';
  if (ago < HOUR_MS) return `Hace ${Math.floor(ago / MINUTE_MS)} min`;
  if (ago < DAY_MS) return `Hace ${Math.floor(ago / HOUR_MS)} h`;
  return DAY_FORMAT.format(at);
}

function passwordsMatch(group: AbstractControl): ValidationErrors | null {
  return group.get('new_password')?.value === group.get('confirm_password')?.value
    ? null
    : { passwordMismatch: true };
}

/** «Seguridad»: the person's password and the devices with their session open. */
@Component({
  selector: 'app-my-profile-security',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block space-y-4' },
  imports: [
    ReactiveFormsModule,
    ButtonComponent,
    IconComponent,
    InputComponent,
    PasswordRequirementsComponent,
    SpinnerComponent,
  ],
  template: `
    <section class="rounded-2xl border border-border bg-surface p-4 shadow-sm md:p-6" aria-labelledby="password-title">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <h2 id="password-title" class="text-base font-semibold text-text-primary">Contraseña</h2>
        @if (!editing()) {
          <app-button variant="outline" size="sm" (clicked)="editing.set(true)">Cambiar contraseña</app-button>
        }
      </div>
      @if (editing()) {
        <form class="mt-4 max-w-md space-y-3" [formGroup]="form" (ngSubmit)="changePassword()">
          <app-input
            label="Contraseña actual"
            type="password"
            formControlName="current_password"
            [error]="errorOf('current_password')"
          />
          <app-input
            label="Contraseña nueva"
            type="password"
            formControlName="new_password"
            [error]="errorOf('new_password')"
          />
          <app-input
            label="Repite la contraseña nueva"
            type="password"
            formControlName="confirm_password"
            [error]="errorOf('confirm_password')"
          />
          <app-password-requirements [control]="form.controls.new_password" />
          <p class="text-xs text-text-secondary">
            Tendrás que volver a entrar en todos tus dispositivos, también en este. Puede tardar cerca de una hora:
            si quieres sacar uno ya, ciérralo antes en la lista.
          </p>
          <div class="flex flex-wrap justify-end gap-2 pt-1">
            <app-button variant="outline" [disabled]="saving()" (clicked)="cancel()">Cancelar</app-button>
            <app-button variant="primary" type="submit" [loading]="saving()" [disabled]="form.invalid">
              Guardar contraseña
            </app-button>
          </div>
        </form>
      }
    </section>

    <section class="rounded-2xl border border-border bg-surface shadow-sm" aria-labelledby="devices-title">
      <h2 id="devices-title" class="px-4 pb-2 pt-4 text-base font-semibold text-text-primary md:px-6">
        Dispositivos con tu sesión abierta
      </h2>
      @if (failed()) {
        <div class="flex flex-wrap items-center gap-3 px-4 pb-4 md:px-6" role="alert">
          <p class="min-w-0 flex-1 text-sm text-text-primary">No pudimos cargar tus dispositivos.</p>
          <app-button variant="outline" size="sm" (clicked)="load()">Reintentar</app-button>
        </div>
      } @else if (sessions(); as list) {
        <ul class="divide-y divide-border">
          @for (session of shown(); track session.id) {
            <li class="flex items-center gap-3 px-4 py-3 md:px-6" data-testid="own-session">
              <app-icon
                class="shrink-0 text-text-secondary"
                [name]="session.device.type === 'Desktop' ? 'monitor' : 'smartphone'"
                [size]="20"
              />
              <div class="min-w-0 flex-1">
                <p class="truncate text-sm font-medium text-text-primary">{{ session.deviceName }}</p>
                <p class="text-xs text-text-secondary">{{ lastSeen(session) }}</p>
              </div>
              @if (session.isCurrentSession) {
                <span class="shrink-0 rounded-full bg-primary/10 px-3 py-1 text-xs font-semibold text-primary-on-tint">
                  Esta sesión
                </span>
              } @else {
                <app-button
                  variant="outline"
                  size="sm"
                  [loading]="closing() === session.id"
                  [disabled]="closing() !== null"
                  [ariaLabel]="'Cerrar la sesión de ' + session.deviceName"
                  (clicked)="close(session)"
                >
                  Cerrar
                </app-button>
              }
            </li>
          } @empty {
            <li class="px-4 pb-4 text-sm text-text-secondary md:px-6">
              {{
                passwordChanged()
                  ? 'Tus dispositivos tendrán que volver a entrar con la contraseña nueva, también este. Puede tardar cerca de una hora.'
                  : 'No hay otras sesiones abiertas.'
              }}
            </li>
          }
        </ul>
        @if (list.length > shown().length) {
          <div class="flex justify-center border-t border-border p-2">
            <app-button variant="ghost" size="sm" (clicked)="all.set(true)">
              Ver los {{ list.length }}
            </app-button>
          </div>
        }
      } @else {
        <div class="flex justify-center p-8"><app-spinner size="md" /></div>
      }
    </section>
  `,
})
export class MyProfileSecurityComponent {
  private readonly auth = inject(AuthService);
  private readonly dialog = inject(DialogService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly lastSeen = lastSeen;

  protected readonly editing = signal(false);
  protected readonly saving = signal(false);
  protected readonly form = new FormGroup(
    {
      current_password: new FormControl('', { nonNullable: true, validators: [Validators.required] }),
      new_password: new FormControl('', {
        nonNullable: true,
        validators: [Validators.required, passwordPolicyValidator],
      }),
      confirm_password: new FormControl('', { nonNullable: true, validators: [Validators.required] }),
    },
    { validators: passwordsMatch },
  );

  /** The server closes every session with the change, this one included. */
  protected readonly passwordChanged = signal(false);

  /** `null` until they are read. */
  protected readonly sessions = signal<OwnSession[] | null>(null);
  protected readonly failed = signal(false);
  protected readonly closing = signal<number | null>(null);
  protected readonly all = signal(false);
  /** The current one first; the rest come by last activity. */
  protected readonly shown = computed(() => {
    const list = [...(this.sessions() ?? [])].sort(
      (a, b) => Number(b.isCurrentSession) - Number(a.isCurrentSession),
    );
    return this.all() ? list : list.slice(0, FIRST_SESSIONS);
  });

  constructor() {
    this.load();
  }

  hasUnsavedChanges(): boolean {
    return this.editing() && Object.values(this.form.getRawValue()).some(Boolean);
  }

  protected cancel(): void {
    this.form.reset();
    this.editing.set(false);
  }

  protected errorOf(name: 'current_password' | 'new_password' | 'confirm_password'): string {
    const control = this.form.controls[name];
    if (!control.touched) return '';
    if (control.hasError('required')) return 'Requerido';
    // Worded by the single policy (`core/utils/password-policy`).
    if (control.hasError('passwordPolicy')) return control.getError('passwordPolicy').message;
    return name === 'confirm_password' && this.form.hasError('passwordMismatch')
      ? 'Las contraseñas no coinciden'
      : '';
  }

  protected changePassword(): void {
    if (this.form.invalid || this.saving()) return;
    const { current_password, new_password } = this.form.getRawValue();
    this.saving.set(true);
    this.auth
      .changePassword(current_password, new_password)
      .pipe(
        finalize(() => this.saving.set(false)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: (response: { success?: boolean } | null) => {
          // A wrong current password comes back as HTTP 200 with `success: false`.
          if (response?.success === false) {
            this.passwordFailed();
            return;
          }
          this.cancel();
          this.passwordChanged.set(true);
          this.toast.success('Contraseña actualizada');
          this.load();
        },
        error: () => this.passwordFailed(),
      });
  }

  private passwordFailed(): void {
    this.toast.error('No se pudo cambiar la contraseña. Revisa tu contraseña actual y que la nueva sea distinta.');
  }

  protected load(): void {
    this.failed.set(false);
    this.auth
      .getOwnSessions()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (sessions) => this.sessions.set(sessions),
        error: () => this.failed.set(true),
      });
  }

  protected async close(session: OwnSession): Promise<void> {
    const confirmed = await this.dialog.confirm({
      title: 'Cerrar sesión en este dispositivo',
      message: `${session.deviceName} tendrá que volver a entrar con tu contraseña.`,
      confirmText: 'Cerrar sesión',
      cancelText: 'Cancelar',
      confirmVariant: 'danger',
    });
    if (!confirmed || this.closing() !== null) return;
    this.closing.set(session.id);
    this.auth
      .closeOwnSession(session.id)
      .pipe(
        finalize(() => this.closing.set(null)),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe({
        next: () => {
          this.sessions.update((list) => list?.filter(({ id }) => id !== session.id) ?? null);
          this.toast.success('Sesión cerrada');
        },
        error: () => {
          this.toast.error('No se pudo cerrar esa sesión. Intenta de nuevo.');
          this.load();
        },
      });
  }
}
