import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { parseApiError } from '../../../../../../core/utils/parse-api-error';
import { Expense, ExpenseReceipt } from '../../interfaces/expense.interface';
import { ExpensesService } from '../../services/expenses.service';
import {
  ExpenseReceiptCardComponent,
  ExpenseReceiptTone,
} from './expense-receipt-card.component';
import { RECEIPT_GONE_CODE } from './expense-receipt-error.util';

/** QUI-1369 — comprobante en el detalle del gasto: qué hay, o que falta. */
@Component({
  selector: 'vendix-expense-receipt-section',
  standalone: true,
  imports: [ButtonComponent, ExpenseReceiptCardComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'block' },
  template: `
    <vendix-expense-receipt-card
      [tone]="tone()"
      [name]="title()"
      [hint]="hint()"
      [kind]="receipt()?.kind ?? 'other'"
      [thumbUrl]="receipt()?.kind === 'image' ? receipt()!.url : null"
    >
      @if (hasReceipt() && !gone()) {
        <app-button variant="primary" size="sm" class="shrink-0" (clicked)="view.emit()">
          Ver comprobante
        </app-button>
      }
    </vendix-expense-receipt-card>
  `,
})
export class ExpenseReceiptSectionComponent {
  private readonly expenses = inject(ExpensesService);

  readonly expense = input.required<Expense>();

  /** Pide abrir el visor (va fuera del modal del gasto: dentro quedaría recortado). */
  readonly view = output<void>();

  readonly receipt = signal<ExpenseReceipt | null>(null);
  /** Hay comprobante registrado, pero su archivo ya no existe. */
  readonly gone = signal(false);
  private readonly expenseId = computed(() => this.expense().id);
  private readonly receiptKey = computed(() => this.expense().receipt_url || null);

  readonly hasReceipt = computed(() => !!this.receiptKey());
  readonly tone = computed<ExpenseReceiptTone>(() => {
    if (!this.hasReceipt()) return 'missing';
    return this.gone() ? 'warning' : 'attached';
  });
  readonly title = computed(() => {
    if (!this.hasReceipt()) return 'Falta el comprobante';
    if (this.gone()) return 'El archivo ya no está disponible';
    return this.receipt()?.name ?? 'Comprobante adjunto';
  });
  readonly hint = computed(() => {
    const canUpload = this.expense().state === 'pending';
    if (!this.hasReceipt()) {
      return canUpload
        ? 'Súbelo abajo para dejar el soporte del gasto.'
        : 'Este gasto no tiene un soporte adjunto.';
    }
    if (this.gone()) return canUpload ? 'Súbelo de nuevo abajo.' : '';
    return { image: 'Imagen', pdf: 'PDF', other: '' }[this.receipt()?.kind ?? 'other'];
  });

  constructor() {
    // Solo para la miniatura, el nombre y el tipo: si falla por la conexión,
    // «Ver comprobante» sigue ahí y el visor explica y deja reintentar.
    effect((onCleanup) => {
      const id = this.expenseId();
      const key = this.receiptKey();
      untracked(() => {
        this.receipt.set(null);
        this.gone.set(false);
      });
      if (!key) return;
      const request = this.expenses.getReceipt(id).subscribe({
        next: ({ data }) => this.receipt.set(data),
        error: (err: unknown) =>
          this.gone.set(parseApiError(err).errorCode === RECEIPT_GONE_CODE),
      });
      onCleanup(() => request.unsubscribe());
    });
  }
}
