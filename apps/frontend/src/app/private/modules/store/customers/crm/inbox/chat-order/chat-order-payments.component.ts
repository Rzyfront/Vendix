import { Component, computed, input, output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  IconComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
} from '../../../../../../../shared/components';
import { CurrencyPipe } from '../../../../../../../shared/pipes/currency/currency.pipe';
import {
  ChatOrderPaymentRow,
  partialAmount,
  paymentAmounts,
  paymentMismatch,
  paymentsIssue,
} from './chat-order-lines.utils';

/** How the customer will pay: one method, or several that add up to the total. */
@Component({
  selector: 'app-crm-chat-order-payments',
  standalone: true,
  imports: [FormsModule, IconComponent, InputComponent, SelectorComponent, CurrencyPipe],
  template: `
    <div class="flex flex-col gap-2">
      @for (row of rows(); track $index; let i = $index, last = $last) {
        <div class="flex items-center gap-2" data-testid="payment-row">
          <app-selector
            class="min-w-0 flex-1"
            size="sm"
            placeholder="Elige el método"
            [options]="options()"
            [ngModel]="row.method_id"
            (ngModelChange)="setMethod(i, $event)"
          ></app-selector>
          @if (rows().length > 1) {
            @if (last) {
              <span
                class="w-28 shrink-0 text-right text-sm font-semibold text-[var(--color-text-primary)]"
                data-testid="payment-rest"
                >{{ amounts()[i] | currency }}</span
              >
            } @else {
              <app-input
                class="w-28 shrink-0"
                size="sm"
                placeholder="Valor"
                [currency]="true"
                [ngModel]="row.amount"
                (ngModelChange)="setAmount(i, $event)"
              ></app-input>
            }
            <button
              type="button"
              class="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg text-[var(--color-text-secondary)] hover:bg-error/10 hover:text-error"
              aria-label="Quitar este pago"
              (click)="remove(i)"
            >
              <app-icon name="x" [size]="16"></app-icon>
            </button>
          }
        </div>
      }
      @if (partial(); as amount) {
        <div class="flex flex-wrap items-center gap-x-3 text-xs text-[var(--color-text-primary)]" role="status" data-testid="payment-partial">
          <span class="min-w-0 break-words">Abono de {{ amount | currency }}. El resto queda por acordar.</span>
          <button
            type="button"
            class="inline-flex min-h-10 items-center px-1 font-semibold text-primary hover:underline sm:min-h-8"
            data-testid="payment-whole"
            (click)="payWhole()"
          >
            Pagará el total
          </button>
        </div>
      }
      @if (mismatch(); as last) {
        <div class="flex flex-wrap items-center gap-x-3 text-xs text-warning" role="status" data-testid="payment-mismatch">
          <span class="min-w-0 break-words">
            Los pagos no suman el total:
            @if (last.rest > last.said) {
              faltan {{ last.rest - last.said | currency }}.
            } @else {
              sobran {{ last.said - last.rest | currency }}.
            }
            El último era de {{ last.said | currency }} y quedaría en {{ last.rest | currency }}.
          </span>
          <button
            type="button"
            class="inline-flex min-h-10 items-center px-1 font-semibold text-primary hover:underline sm:min-h-8"
            data-testid="payment-take-rest"
            (click)="takeRest()"
          >
            Dejar en {{ last.rest | currency }}
          </button>
        </div>
      }
      @if (issue(); as text) {
        <p class="text-xs font-semibold text-warning" role="alert" data-testid="payments-issue">{{ text }}</p>
      }
      @if (rows().length < maxRows() && options().length > rows().length) {
        <button
          type="button"
          class="inline-flex min-h-10 items-center gap-1 self-start text-xs font-semibold text-primary hover:underline sm:min-h-8"
          data-testid="split-payment"
          (click)="split()"
        >
          <app-icon name="plus" [size]="12"></app-icon>
          Dividir en varios pagos
        </button>
      }
    </div>
  `,
})
export class ChatOrderPaymentsComponent {
  readonly rows = input.required<ChatOrderPaymentRow[]>();
  readonly total = input(0);
  readonly options = input<SelectorOption[]>([]);
  readonly maxRows = input(5);
  readonly rowsChange = output<ChatOrderPaymentRow[]>();

  protected readonly amounts = computed(() => paymentAmounts(this.rows(), this.total()));
  protected readonly partial = computed(() => partialAmount(this.rows(), this.total()));
  protected readonly mismatch = computed(() => paymentMismatch(this.rows(), this.total()));
  protected readonly issue = computed(() => paymentsIssue(this.rows(), this.total()));

  protected setMethod(index: number, value: string | number | null): void {
    const id = value === null || value === '' ? null : Number(value);
    this.patch(index, { method_id: id });
  }

  protected setAmount(index: number, value: string | number | null): void {
    const amount = Number(value ?? 0);
    this.patch(index, { amount: Number.isFinite(amount) && amount > 0 ? amount : null });
  }

  protected split(): void {
    this.rowsChange.emit([...this.rows(), { method_id: null, amount: null }]);
  }

  protected remove(index: number): void {
    const rows = this.rows().filter((_, i) => i !== index);
    // The only one left is for the whole total again.
    this.rowsChange.emit(rows.length === 1 ? [{ ...rows[0], amount: null }] : rows);
  }

  protected payWhole(): void {
    this.patch(0, { amount: null });
  }

  /** The last payment is, from now on, whatever is left of the total. */
  protected takeRest(): void {
    this.patch(this.rows().length - 1, { amount: null });
  }

  private patch(index: number, change: Partial<ChatOrderPaymentRow>): void {
    this.rowsChange.emit(this.rows().map((row, i) => (i === index ? { ...row, ...change } : row)));
  }
}
