import { Component, computed, input, model, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';

import { FiscalPeriod } from '../../interfaces/accounting.interface';
import { ButtonComponent, ModalComponent } from '../../../../../../shared/components/index';

/** C1 (Parte C) — mínimo de caracteres del motivo (el backend exige lo mismo). */
export const REOPEN_REASON_MIN_LENGTH = 20;

/** C1 (Parte C) — «Reabrir»: pide un motivo de al menos 20 caracteres. */
@Component({
  selector: 'vendix-reopen-period-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, FormsModule],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="'Reabrir mes' + (period() ? ' · ' + period()!.name : '')"
      size="md"
    >
      <div class="p-4 space-y-3">
        <p class="text-sm text-text-secondary">
          Indica por qué reabres este mes. El motivo queda en el historial de Operación fiscal.
        </p>
        <textarea
          class="w-full rounded-md border border-border bg-[var(--color-surface)] text-text-primary px-3 py-2 text-sm"
          rows="4"
          aria-label="Motivo de la reapertura"
          data-testid="reopen-reason"
          [ngModel]="reason()"
          (ngModelChange)="reason.set($event)"
        ></textarea>
        <p
          class="text-xs"
          [class]="isValid() ? 'text-text-secondary' : 'text-error'"
          data-testid="reopen-counter"
        >
          Mínimo {{ minLength }} caracteres ({{ trimmedLength() }}/{{ minLength }})
        </p>
        @if (errorMessage()) {
          <p class="text-sm text-error" data-testid="reopen-error">{{ errorMessage() }}</p>
        }
      </div>
      <div slot="footer">
        <div
          class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border"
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
  readonly period = input<FiscalPeriod | null>(null);
  readonly loading = input(false);
  readonly errorMessage = input<string | null>(null);

  readonly confirmed = output<string>();

  readonly minLength = REOPEN_REASON_MIN_LENGTH;
  readonly reason = signal('');
  readonly trimmedLength = computed(() => this.reason().trim().length);
  readonly isValid = computed(() => this.trimmedLength() >= REOPEN_REASON_MIN_LENGTH);

  confirm(): void {
    if (!this.isValid() || this.loading()) return;
    this.confirmed.emit(this.reason().trim());
  }

  reset(): void {
    this.reason.set('');
  }
}
