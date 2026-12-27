import { Component, computed, input, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  ModalComponent,
  TextareaComponent,
} from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { ReconciliationPendingItem } from '../../interfaces/accounting.interface';

/**
 * QUI-1330 (E4) — pide el texto que deja constancia de un cierre con
 * pendientes o de una reapertura.
 */
@Component({
  selector: 'vendix-reconciliation-note-modal',
  standalone: true,
  imports: [
    ButtonComponent,
    CurrencyPipe,
    DatePipe,
    FormsModule,
    ModalComponent,
    TextareaComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      (isOpenChange)="closed.emit()"
      (cancel)="closed.emit()"
      size="md"
      [title]="title()"
    >
      <div class="space-y-3">
        @if (message()) {
          <p class="text-sm text-text-secondary">{{ message() }}</p>
        }
        @if (pending().length > 0) {
          <ul
            class="max-h-56 divide-y divide-border overflow-y-auto rounded-xl border border-border"
            aria-label="Pendientes"
          >
            @for (item of pending(); track $index) {
              <li
                class="flex items-center justify-between gap-3 px-3 py-2"
                data-testid="pending-item"
              >
                <span class="min-w-0">
                  <span class="block truncate text-sm text-text-primary">{{
                    item.label || item.description
                  }}</span>
                  <span class="block text-xs text-text-secondary">{{
                    item.date | date: 'dd/MM/yyyy' : 'UTC'
                  }}</span>
                </span>
                <span
                  class="whitespace-nowrap text-sm font-semibold"
                  [class]="item.amount < 0 ? 'text-error' : 'text-success'"
                  >{{ item.amount < 0 ? '-' : '+'
                  }}{{ abs(item.amount) | currency: decimals(item.amount) }}</span
                >
              </li>
            }
          </ul>
        }
        <app-textarea
          [label]="label()"
          [rows]="3"
          [required]="true"
          [ngModel]="text()"
          (ngModelChange)="text.set($event ?? '')"
          [error]="tooLong() ? 'Máximo ' + maxLength() + ' caracteres' : undefined"
        ></app-textarea>
      </div>
      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" (clicked)="closed.emit()"
          >Cancelar</app-button
        >
        <app-button
          variant="primary"
          [disabled]="busy() || !ready()"
          (clicked)="confirm()"
          >{{ confirmLabel() }}</app-button
        >
      </div>
    </app-modal>
  `,
})
export class ReconciliationNoteModalComponent {
  readonly title = input.required<string>();
  readonly label = input.required<string>();
  readonly confirmLabel = input.required<string>();
  readonly message = input('');
  readonly pending = input<ReconciliationPendingItem[]>([]);
  readonly minLength = input(1);
  readonly maxLength = input(1000);
  readonly busy = input(false);
  readonly confirmed = output<string>();
  readonly closed = output<void>();

  readonly text = signal('');
  private readonly length = computed(() => this.text().trim().length);
  readonly tooLong = computed(() => this.length() > this.maxLength());
  readonly ready = computed(
    () => this.length() >= this.minLength() && !this.tooLong(),
  );

  confirm(): void {
    if (this.busy() || !this.ready()) return;
    this.confirmed.emit(this.text().trim());
  }

  abs(value: number): number {
    return Math.abs(value);
  }

  decimals(value: number): number {
    return Number.isInteger(value) ? 0 : 2;
  }
}
