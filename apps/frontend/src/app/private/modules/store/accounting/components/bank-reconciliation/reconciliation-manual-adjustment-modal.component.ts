import { Component, computed, input, output, signal } from '@angular/core';
import { DatePipe } from '@angular/common';
import { FormsModule } from '@angular/forms';
import {
  AccountSelectComponent,
  ButtonComponent,
  InputComponent,
  ModalComponent,
} from '../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { MatchOption } from './reconciliation-match-modal.component';

/** QUI-1330 (E3) — ajuste de un movimiento que nadie reconoció. */
@Component({
  selector: 'vendix-reconciliation-manual-adjustment-modal',
  standalone: true,
  imports: [
    AccountSelectComponent,
    ButtonComponent,
    CurrencyPipe,
    DatePipe,
    FormsModule,
    InputComponent,
    ModalComponent,
  ],
  template: `
    <app-modal
      [isOpen]="true"
      (isOpenChange)="closed.emit()"
      (cancel)="closed.emit()"
      size="md"
      title="Registrar ajuste"
    >
      @let chosen = target();
      <div class="space-y-4">
        <div
          class="flex items-center justify-between gap-3 rounded-xl border border-primary/25 bg-primary/10 px-3 py-2"
        >
          <span class="min-w-0">
            <span class="block truncate text-sm text-text-primary">{{
              chosen.title
            }}</span>
            <span class="block text-xs text-text-secondary">{{
              chosen.date | date: 'dd/MM/yyyy' : 'UTC'
            }}</span>
          </span>
          <span
            class="whitespace-nowrap text-sm font-bold"
            [class]="chosen.type === 'credit' ? 'text-success' : 'text-error'"
            >{{ chosen.type === 'credit' ? '+' : '-'
            }}{{ chosen.amount | currency: decimals() }}</span
          >
        </div>
        @if (notice(); as text) {
          <p class="text-sm font-semibold text-text-primary" data-testid="manual-notice">
            {{ text }}
          </p>
        }
        <div>
          <p class="mb-1 text-sm font-medium text-text-primary">
            Cuenta contable
          </p>
          <app-account-select
            ariaLabel="Cuenta contable"
            [ngModel]="account()"
            (ngModelChange)="account.set($event)"
          ></app-account-select>
        </div>
        <app-input
          label="Descripción (opcional)"
          [ngModel]="description()"
          (ngModelChange)="description.set($event ?? '')"
        ></app-input>
      </div>
      <div slot="footer" class="flex justify-end gap-3">
        <app-button variant="outline" (clicked)="closed.emit()"
          >Cancelar</app-button
        >
        <app-button
          variant="primary"
          [disabled]="busy() || !ready()"
          (clicked)="confirm()"
          >Contabilizar</app-button
        >
      </div>
    </app-modal>
  `,
})
export class ReconciliationManualAdjustmentModalComponent {
  readonly target = input.required<MatchOption>();
  /** Un gasto ya registrado por el mismo valor: evita repetirlo. */
  readonly notice = input<string>();
  readonly busy = input(false);
  readonly confirmed = output<{ account_id: number; description?: string }>();
  readonly closed = output<void>();

  readonly account = signal<number | null>(null);
  readonly description = signal('');
  readonly ready = computed(
    () => this.account() !== null && this.description().trim().length <= 200,
  );
  readonly decimals = computed(() =>
    Number.isInteger(this.target().amount) ? 0 : 2,
  );

  confirm(): void {
    const account_id = this.account();
    if (this.busy() || !this.ready() || account_id === null) return;
    const description = this.description().trim();
    this.confirmed.emit({ account_id, ...(description && { description }) });
  }
}
