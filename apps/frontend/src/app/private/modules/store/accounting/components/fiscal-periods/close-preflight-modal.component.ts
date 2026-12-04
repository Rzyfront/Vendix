import { Component, computed, input, model, output } from '@angular/core';

import {
  ClosePreflightResult,
  FiscalPeriod,
} from '../../interfaces/accounting.interface';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
} from '../../../../../../shared/components/index';

/** Pre-close checklist: blocking checks in error style, warnings in warning style. */
@Component({
  selector: 'vendix-close-preflight-modal',
  standalone: true,
  imports: [ModalComponent, ButtonComponent, IconComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      [title]="'Cerrar periodo' + (period() ? ' · ' + period()!.name : '')"
      size="md"
    >
      <div class="p-4 space-y-3">
        @if (loading()) {
          <p class="text-sm text-text-secondary">Revisando el periodo...</p>
        } @else if (errorMessage()) {
          <p class="text-sm text-error">{{ errorMessage() }}</p>
        } @else if (result(); as r) {
          @if (r.checks.length === 0) {
            <div class="p-3 rounded-xl border border-success bg-success-light text-sm">
              No hay pendientes. El periodo está listo para cerrarse.
            </div>
          }
          @for (check of r.checks; track check.code) {
            <div
              class="p-3 rounded-xl border flex items-start gap-2"
              [class]="
                check.severity === 'blocking'
                  ? 'border-error bg-error-light'
                  : 'border-warning bg-warning-light'
              "
            >
              <app-icon
                [name]="check.severity === 'blocking' ? 'x-circle' : 'alert-triangle'"
                [size]="18"
                [class]="check.severity === 'blocking' ? 'text-error' : 'text-warning'"
              ></app-icon>
              <div>
                <p class="text-xs font-bold uppercase"
                   [class]="check.severity === 'blocking' ? 'text-error' : 'text-warning'">
                  {{ check.severity === 'blocking' ? 'Debes resolverlo' : 'Advertencia' }}
                </p>
                <p class="text-sm text-text-primary">{{ check.message }}</p>
              </div>
            </div>
          }
        }

        <button
          type="button"
          class="text-sm text-[var(--color-primary)] underline"
          (click)="openGuide.emit()"
        >
          Cómo cerrar el año 2026
        </button>
      </div>
      <div slot="footer">
        <div
          class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border"
        >
          <app-button variant="outline" (clicked)="isOpen.set(false)">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            [disabled]="!canConfirm()"
            (clicked)="confirmed.emit()"
          >
            {{ hasWarnings() ? 'Cerrar de todas formas' : 'Cerrar periodo' }}
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class ClosePreflightModalComponent {
  readonly isOpen = model<boolean>(false);
  readonly period = input<FiscalPeriod | null>(null);
  readonly result = input<ClosePreflightResult | null>(null);
  readonly loading = input(false);
  readonly errorMessage = input<string | null>(null);

  readonly confirmed = output<void>();
  readonly openGuide = output<void>();

  readonly canConfirm = computed(
    () => !this.loading() && !!this.result()?.can_proceed,
  );
  readonly hasWarnings = computed(
    () => (this.result()?.checks.length ?? 0) > 0,
  );
}
