import {
  Component,
  computed,
  effect,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { FormsModule } from '@angular/forms';

import { ButtonComponent } from '../button/button.component';
import { ModalComponent } from '../modal/modal.component';

/** C1 (Parte C) — mínimo de caracteres del motivo (el backend exige lo mismo). */
export const REOPEN_REASON_MIN_LENGTH = 20;

/**
 * C1 (Parte C, r1 H17) — roles de SISTEMA que ven «Reabrir» además del dueño.
 * Comparación exacta, igual que `RequestContextService.isOwnerOrAdmin` del
 * backend: un rol personalizado «Admin» no pasa y `ORG_ADMIN` es un app_type.
 */
const REOPEN_ALLOWED_ROLES: readonly string[] = ['owner', 'admin'];

/**
 * C1 (Parte C) — single frontend rule for «Reabrir», shared by the store and
 * organization «Meses contables» pages and Operación fiscal › Cierre.
 */
export function canReopenFiscalPeriods(
  isOwner: boolean,
  roles: readonly unknown[] | null | undefined,
): boolean {
  if (isOwner) return true;
  return (roles ?? []).some((role) => REOPEN_ALLOWED_ROLES.includes(String(role)));
}

/** C1 (H12) — single closed-year text, shared by Meses contables and Operación fiscal (S1, paso 8). */
export const YEAR_LOCKED_TEXT = 'Año cerrado: no se puede reabrir (C. Comercio art. 57)';

/** H21: closed-year notice with the years inside the sentence (no double colon). */
export function yearLockedNotice(years: readonly number[]): string {
  const rest = YEAR_LOCKED_TEXT.replace(/^Año cerrado: /, '');
  return years.length === 1
    ? `Año ${years[0]} cerrado: ${rest}`
    : `Años ${years.join(', ')} cerrados: ${rest}`;
}

/** Años (por fecha de inicio, UTC) de los meses que pertenecen a un año cerrado. */
export function lockedYearsOf(
  periods: readonly { year_locked?: boolean; start_date?: string }[],
): number[] {
  const years = new Set<number>();
  for (const period of periods) {
    if (period.year_locked !== true || !period.start_date) continue;
    const year = new Date(period.start_date).getUTCFullYear();
    if (!Number.isNaN(year)) years.add(year);
  }
  return [...years].sort((a, b) => a - b);
}

/** C1 (Parte C) — «Reabrir»: pide un motivo de al menos 20 caracteres. */
@Component({
  selector: 'vendix-reopen-period-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, FormsModule],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="'Reabrir mes' + (period()?.name ? ' · ' + period()!.name : '')"
      size="md"
    >
      <div class="p-4 space-y-3">
        <p class="text-sm text-text-secondary">
          Indica por qué reabres este mes. El motivo queda en el historial de Operación fiscal.
        </p>
        <textarea
          class="w-full rounded-xl border border-border bg-surface text-text-primary px-3 py-2 text-sm"
          rows="4"
          aria-label="Motivo de la reapertura"
          aria-describedby="reopen-counter"
          data-testid="reopen-reason"
          [ngModel]="reason()"
          (ngModelChange)="onReasonChange($event)"
        ></textarea>
        <p
          id="reopen-counter"
          class="text-xs"
          [class]="showCounterError() ? 'text-error' : 'text-text-secondary'"
          data-testid="reopen-counter"
        >
          Mínimo {{ minLength }} caracteres ({{ trimmedLength() }}/{{ minLength }})
        </p>
        @if (errorMessage()) {
          <p
            class="text-sm text-error"
            role="alert"
            aria-live="assertive"
            data-testid="reopen-error"
          >{{ errorMessage() }}</p>
        }
      </div>
      <div slot="footer">
        <div
          class="flex items-center justify-end gap-3 p-3 bg-surface-secondary rounded-b-xl border-t border-border"
        >
          <app-button variant="outline" (clicked)="isOpen.set(false)">Cancelar</app-button>
          <app-button
            variant="primary"
            [disabled]="!isValid()"
            [loading]="loading()"
            (clicked)="confirm()"
          >
            Reabrir mes
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class ReopenPeriodModalComponent {
  readonly isOpen = model<boolean>(false);
  /** Store `FiscalPeriod` or organization row: only the name is shown. */
  readonly period = input<{ name?: string | null } | null>(null);
  readonly loading = input(false);
  readonly errorMessage = input<string | null>(null);

  readonly confirmed = output<string>();

  readonly minLength = REOPEN_REASON_MIN_LENGTH;
  readonly reason = signal('');
  readonly trimmedLength = computed(() => this.reason().trim().length);
  /** H20: the counter only turns red after the user typed something. */
  readonly touched = signal(false);
  readonly showCounterError = computed(() => this.touched() && !this.isValid());
  readonly isValid = computed(() => this.trimmedLength() >= REOPEN_REASON_MIN_LENGTH);

  constructor() {
    // H11: the modal instance is persistent; every opening (or a new month)
    // starts with an empty reason so it never lands on the wrong month.
    effect(() => {
      if (!this.isOpen()) return;
      this.period();
      untracked(() => this.reset());
    });
  }

  confirm(): void {
    if (!this.isValid() || this.loading()) return;
    this.confirmed.emit(this.reason().trim());
  }

  onReasonChange(value: string): void {
    this.touched.set(true);
    this.reason.set(value);
  }

  reset(): void {
    this.touched.set(false);
    this.reason.set('');
  }
}
