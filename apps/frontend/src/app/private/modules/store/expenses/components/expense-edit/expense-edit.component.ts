import {Component, computed, inject, signal, effect, input, linkedSignal, output, DestroyRef} from '@angular/core';
import {
  FormBuilder,
  FormGroup,
  Validators,
  ReactiveFormsModule,
  FormsModule,
} from '@angular/forms';
import { Store } from '@ngrx/store';
import { WorkflowEntityLinkComponent } from '../../../workflows/components/workflow-entity-link/workflow-entity-link.component';
import { map } from 'rxjs';
import {toSignal, takeUntilDestroyed} from '@angular/core/rxjs-interop';
import {
  updateExpense,
  approveExpense,
  rejectExpense,
  payExpense,
  cancelExpense,
  refundExpense,
  deleteExpense,
} from '../../state/actions/expenses.actions';
import { ExpensesService } from '../../services/expenses.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import {
  selectActiveExpenseCategories,
  selectExpensesLoading,
} from '../../state/selectors/expenses.selectors';
import {
  Expense,
  ExpenseCategory,
  PayExpenseDto,
  cashSessionOption,
} from '../../interfaces/expense.interface';
import { toUTCDateString } from '../../../../../../shared/utils/date.util';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../shared/components/selector/selector.component';
import { TextareaComponent } from '../../../../../../shared/components/textarea/textarea.component';
import { FileUploadDropzoneComponent } from '../../../../../../shared/components/file-upload-dropzone/file-upload-dropzone.component';
import { ExpensePaymentSourceComponent } from '../expense-payment-source/expense-payment-source.component';
import { ExpenseReceiptModalComponent } from '../expense-receipt/expense-receipt-modal.component';
import { ExpenseReceiptSectionComponent } from '../expense-receipt/expense-receipt-section.component';
import { AccountingEntriesPanelComponent } from '../../../accounting/components/journal-entries/accounting-entries-panel/accounting-entries-panel.component';
import { PanelDatePipe } from '../../../../../../shared/pipes/panel-date.pipe';

@Component({
  selector: 'vendix-expense-edit',
  standalone: true,
  imports: [
    PanelDatePipe,
    AccountingEntriesPanelComponent,
    ReactiveFormsModule,
    FormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    TextareaComponent,
    FileUploadDropzoneComponent,
    ExpenseReceiptModalComponent,
    ExpenseReceiptSectionComponent,
    ExpensePaymentSourceComponent,
    WorkflowEntityLinkComponent,
],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      title="Editar Gasto"
      size="md"
      >
      <!-- State Badge in header -->
      @if (expense()) {
        <span
          slot="header-end"
          [class]="getStateBadgeClass(expense()!.state)"
          class="px-2 py-0.5 rounded-full text-xs font-medium shrink-0"
          >
          {{ getStateLabel(expense()!.state) }}
        </span>
      }
    
      <div class="p-4">
        @if (expense(); as e) {
          <div class="mb-3">
            <app-workflow-entity-link entityType="expense" [entityId]="e.id" [refreshKey]="e" [(pending)]="approvalPending" />
          </div>
        }
        <!-- Refund Info -->
        @if (expense()?.state === 'refunded') {
          <div
            class="mb-4 p-3 bg-orange-50 rounded-lg border border-orange-200 w-full"
            >
            <p class="text-sm text-orange-800">
              <strong>Reembolsado:</strong>
              {{ expense()!.refunded_at | panelDate: 'short' }}
            </p>
            @if (expense()!.refunded_by_user) {
              <p class="text-sm text-orange-700">
                <strong>Por:</strong> {{ expense()!.refunded_by_user!.first_name }}
                {{ expense()!.refunded_by_user!.last_name }}
              </p>
            }
            @if (expense()!.refund_reason) {
              <p
                class="text-sm text-orange-700 mt-1"
                >
                <strong>Motivo:</strong> {{ expense()!.refund_reason }}
              </p>
            }
          </div>
        }
    
        @if (paidFrom(); as origin) {
          <p class="mb-4 text-sm text-text-secondary">
            <strong class="text-text-primary">Se pagó con:</strong> {{ origin }}
          </p>
        }

        <form
          [formGroup]="expenseForm"
          (ngSubmit)="onSubmit()"
          class="space-y-4"
          >
          <!-- Description -->
          <app-input
            label="Descripción"
            formControlName="description"
            [control]="expenseForm.get('description')"
            [required]="true"
          ></app-input>
    
          <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
            <!-- Amount -->
            <app-input
              label="Monto"
              [currency]="true"
              formControlName="amount"
              [control]="expenseForm.get('amount')"
              [required]="true"
              [prefixIcon]="true"
              >
              <span slot="prefix-icon" class="text-text-secondary">$</span>
            </app-input>
    
            <!-- Date -->
            <app-input
              label="Fecha"
              type="date"
              formControlName="expense_date"
              [control]="expenseForm.get('expense_date')"
              [required]="true"
            ></app-input>
          </div>
    
          <!-- Category -->
          <app-selector
            label="Categoría"
            formControlName="category_id"
            [options]="categoryOptions() || []"
            placeholder="Seleccione una categoría"
          ></app-selector>
    
          <!-- Notes -->
          <app-textarea
            label="Notas Adicionales"
            formControlName="notes"
            [control]="expenseForm.get('notes')"
            placeholder="Detalles adicionales..."
            [rows]="3"
          ></app-textarea>
    
          <!-- Receipt -->
          <div class="space-y-2">
            <!-- Solo con el detalle abierto: el enlace es temporal -->
            @if (isOpen() && expense(); as e) {
              <vendix-expense-receipt-section [expense]="e" (view)="receiptOpen.set(true)" />
            }
            <!-- Upload new receipt (only for pending) -->
            @if (expense()?.state === 'pending') {
              <app-file-upload-dropzone
                class="block"
                [label]="expense()?.receipt_url ? 'Reemplazar comprobante' : 'Subir comprobante'"
                helperText="Imágenes o PDF"
                accept="image/*,application/pdf"
                (fileSelected)="onFileSelected($event)"
                (fileRemoved)="onFileRemoved()"
              ></app-file-upload-dropzone>
            }
          </div>
        </form>
    
        <!-- Action buttons (state transitions) -->
        @if (expense()) {
          @if (
            expense()!.state === 'pending' ||
            expense()!.state === 'approved' ||
            expense()!.state === 'rejected' ||
            expense()!.state === 'paid'
            ) {
            <div
              class="mt-5 pt-4 border-t border-border space-y-2"
              >
              <span
                class="text-xs font-medium text-text-secondary uppercase tracking-wide"
                >Acciones</span
                >
                <!-- Pending: Approve / Reject -->
                @if (expense()!.state === 'pending') {
                  <div
                    class="grid grid-cols-2 gap-2"
                    >
                    <app-button
                      variant="success"
                      size="sm"
                      [fullWidth]="true"
                      (clicked)="onApprove()"
                      [loading]="loading() || false"
                      [disabled]="approvalPending()"
                      [ariaLabel]="approvalPending() ? 'Pendiente de aprobación' : ''"
                      >
                      Aprobar
                    </app-button>
                    <app-button
                      variant="danger"
                      size="sm"
                      [fullWidth]="true"
                      (clicked)="onReject()"
                      [loading]="loading() || false"
                      >
                      Rechazar
                    </app-button>
                  </div>
                }
                <!-- Pending: Cancel + Delete -->
                @if (expense()!.state === 'pending') {
                  <div
                    class="grid grid-cols-2 gap-2"
                    >
                    <app-button
                      variant="outline-warning"
                      size="sm"
                      [fullWidth]="true"
                      (clicked)="onCancel()"
                      [loading]="loading() || false"
                      >
                      Cancelar Gasto
                    </app-button>
                    <app-button
                      variant="outline-danger"
                      size="sm"
                      [fullWidth]="true"
                      (clicked)="onDelete()"
                      [loading]="loading() || false"
                      >
                      Eliminar
                    </app-button>
                  </div>
                }
                <!-- Approved: Pay + Cancel -->
                @if (expense()!.state === 'approved') {
                  <div
                    class="grid grid-cols-2 gap-2"
                    >
                    <app-button
                      variant="success"
                      size="sm"
                      [fullWidth]="true"
                      (clicked)="showPay.set(true)"
                      [loading]="loading() || false"
                      [disabled]="showPay()"
                      >
                      Marcar Pagado
                    </app-button>
                    <app-button
                      variant="outline-warning"
                      size="sm"
                      [fullWidth]="true"
                      (clicked)="onCancel()"
                      [loading]="loading() || false"
                      >
                      Cancelar
                    </app-button>
                  </div>
                  @if (showPay()) {
                    <vendix-expense-payment-source [(value)]="paymentSource" />
                    <div class="flex justify-end gap-2">
                      <app-button variant="outline" size="sm" (clicked)="showPay.set(false)">
                        Volver
                      </app-button>
                      <app-button
                        variant="primary"
                        size="sm"
                        (clicked)="onPay()"
                        [disabled]="!paymentSource()"
                        [loading]="loading() || false"
                        >
                        Confirmar pago
                      </app-button>
                    </div>
                  }
                }
                <!-- Rejected: Delete only -->
                @if (expense()!.state === 'rejected') {
                  <div class="flex justify-end">
                    <app-button
                      variant="outline-danger"
                      size="sm"
                      (clicked)="onDelete()"
                      [loading]="loading() || false"
                      >
                      Eliminar
                    </app-button>
                  </div>
                }
                <!-- Paid: Refund -->
                @if (expense()!.state === 'paid') {
                  <div class="flex justify-end">
                    <app-button
                      variant="outline-warning"
                      size="sm"
                      (clicked)="openRefund()"
                      [loading]="loading() || false"
                      >
                      Reembolsar
                    </app-button>
                  </div>
                }
                <!-- Refund Confirmation Modal -->
                @if (showRefundModal()) {
                  <div
                    class="mt-3 p-3 bg-orange-50 rounded-lg border border-orange-200"
                    >
                    <p class="text-sm text-orange-800 mb-2">
                      Confirme el motivo del reembolso:
                    </p>
                    @if (expense()!.payment_source === 'cash') {
                      <p class="text-xs text-orange-700 mb-2">
                        El dinero vuelve a la caja. Si la tienda usa cajas, debe haber una abierta.
                      </p>
                      @if (refundSessions().length > 0) {
                        <div class="mb-2">
                          <app-selector
                            label="Caja que recibe el dinero"
                            placeholder="La misma de la que salió"
                            helpText="Si esa caja ya cerró, elige otra."
                            [options]="refundSessions()"
                            [ngModel]="refundSessionId()"
                            (ngModelChange)="refundSessionId.set($event ? +$event : null)"
                            [ngModelOptions]="{ standalone: true }"
                          ></app-selector>
                        </div>
                      }
                    }
                    <textarea
                      [ngModel]="refundReason()"
                      (ngModelChange)="refundReason.set($event)"
                      [ngModelOptions]="{ standalone: true }"
                      class="w-full p-2 text-sm border border-orange-300 rounded focus:outline-none focus:ring-2 focus:ring-orange-400"
                      placeholder="Ingrese el motivo del reembolso..."
                      rows="2"
                    ></textarea>
                    <div class="flex justify-end gap-2 mt-2">
                      <app-button
                        variant="outline"
                        size="sm"
                        (clicked)="showRefundModal.set(false)"
                        >
                        Cancelar
                      </app-button>
                      <app-button
                        variant="danger"
                        size="sm"
                        (clicked)="onRefund()"
                        [disabled]="!refundReason().trim()"
                        [loading]="loading() || false"
                        >
                        Confirmar Reembolso
                      </app-button>
                    </div>
                  </div>
                }
              </div>
            }
          }
        </div>
    
        <!-- Footer: solo controles del modal -->
        <!-- FT1 · RT1.3: asientos contables del documento -->
        <div class="px-4 pb-4">
          <vendix-accounting-entries-panel documentType="expense" [documentId]="expense()?.id" />
        </div>
        <div slot="footer">
          <div
            class="flex items-center justify-end gap-2 p-3 bg-gray-50 rounded-b-xl border-t border-gray-100"
            >
            <app-button variant="outline" size="sm" (clicked)="onClose()">
              Cerrar
            </app-button>
    
            @if (expense()?.state === 'pending') {
              <app-button
                variant="primary"
                size="sm"
                (clicked)="onSubmit()"
                [disabled]="expenseForm.invalid || loading() || false"
                [loading]="loading() || false"
                >
                Actualizar Gasto
              </app-button>
            }
          </div>
        </div>
      </app-modal>

      <vendix-expense-receipt-modal
        [(isOpen)]="receiptOpen"
        [expenseId]="expense()?.id ?? null"
      />
    `,
})
export class ExpenseEditComponent {
  private destroyRef = inject(DestroyRef);
  readonly isOpen = input<boolean>(false);
  readonly expense = input<Expense | null>(null);
  readonly isOpenChange = output<boolean>();
  /** An approval gate holds this expense: Aprobar stays disabled. */
  readonly approvalPending = signal(false);

  private expensesService = inject(ExpensesService);
  private fb = inject(FormBuilder);
  private store = inject(Store);
  private toastService = inject(ToastService);

  readonly loading = toSignal(this.store.select(selectExpensesLoading), { initialValue: false });
  readonly categoryOptions = toSignal(
    this.store.select(selectActiveExpenseCategories).pipe(
      map((categories) =>
        categories.map((cat) => ({
          label: cat.name,
          value: cat.id,
        })),
      ),
    ),
    { initialValue: [] as { label: string; value: number }[] }
  );

  /** Visor del comprobante; se cierra junto con el detalle. */
  readonly receiptOpen = linkedSignal({ source: this.isOpen, computation: () => false });
  readonly receiptFile = signal<File | null>(null);
  readonly submitting = signal(false);
  readonly showRefundModal = signal(false);
  readonly refundReason = signal('');
  /** Cajas para elegir: solo si hay varias abiertas y ninguna es de la persona. */
  readonly refundSessions = signal<SelectorOption[]>([]);
  readonly refundSessionId = signal<number | null>(null);
  /** Pregunta «¿De dónde salió el dinero?»; se cierra con el detalle o al cambiar de gasto. */
  readonly showPay = linkedSignal({
    source: () => `${this.isOpen()}-${this.expense()?.id}`,
    computation: () => false,
  });
  readonly paymentSource = linkedSignal<boolean, PayExpenseDto | null>({
    source: this.showPay,
    computation: () => null,
  });
  /** De dónde salió el dinero de un gasto ya pagado; vacío si no se preguntó. */
  readonly paidFrom = computed(() => {
    const expense = this.expense();
    switch (expense?.payment_source) {
      case 'cash':
        return 'Dinero de la caja';
      case 'bank':
        return expense.bank_account ? `Banco (${expense.bank_account.name})` : 'Banco';
      case 'other':
        return 'Otro medio';
      default:
        return null;
    }
  });

  expenseForm: FormGroup = this.fb.group({
    description: ['', [Validators.required, Validators.minLength(3)]],
    amount: [null, [Validators.required, Validators.min(0.01)]],
    category_id: [null],
    expense_date: ['', [Validators.required]],
    notes: [''],
  });

  constructor() {
    effect(() => {
      const expense = this.expense();
      if (expense) {
        this.patchForm(expense);
        if (expense.state !== 'pending') {
          this.expenseForm.disable();
        } else {
          this.expenseForm.enable();
        }
      }
    });
  }

  private patchForm(expense: Expense) {
    let dateStr = '';
    if (expense.expense_date) {
      const d = new Date(expense.expense_date);
      dateStr = toUTCDateString(d);
    }

    this.expenseForm.patchValue({
      description: expense.description,
      amount: expense.amount,
      category_id: expense.category_id,
      expense_date: dateStr,
      notes: expense.notes,
    });
  }

  onFileSelected(file: File): void {
    this.receiptFile.set(file);
  }

  onFileRemoved(): void {
    this.receiptFile.set(null);
  }

  onSubmit() {
    const expense = this.expense();
    if (
      this.expenseForm.invalid ||
      !expense ||
      expense.state !== 'pending'
    ) {
      this.expenseForm.markAllAsTouched();
      return;
    }

    this.submitting.set(true);
    const formValue = this.expenseForm.value;
    const categoryId = formValue.category_id
      ? Number(formValue.category_id)
      : undefined;
    // Send YYYY-MM-DD as string directly (aligned with canonical pattern of
    // dispatch-notes). Backend DTO uses @IsDateString and converts with
    // `new Date(string)` → UTC midnight. See skills/vendix-date-timezone.
    const expenseDate = formValue.expense_date;

    const dispatchUpdate = (receiptUrl?: string) => {
      this.store.dispatch(
        updateExpense({
          id: expense.id,
          expense: {
            description: formValue.description,
            amount: Number(formValue.amount),
            category_id: categoryId,
            expense_date: expenseDate,
            notes: formValue.notes,
            ...(receiptUrl && { receipt_url: receiptUrl }),
          },
        }),
      );
      this.submitting.set(false);
      this.receiptFile.set(null);
      this.onClose();
    };

    const currentFile = this.receiptFile();
    if (currentFile) {
      this.expensesService.uploadReceipt(currentFile).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (result: { key: string; url: string }) =>
          dispatchUpdate(result.key),
        error: () => {
          this.toastService.warning('No se pudo subir el recibo; los cambios se guardarán sin él');
          this.submitting.set(false);
          dispatchUpdate();
        },
      });
    } else {
      dispatchUpdate();
    }
  }

  onApprove(): void {
    const expense = this.expense();
    if (expense) {
      this.store.dispatch(approveExpense({ id: expense.id }));
      this.onClose();
    }
  }

  onReject(): void {
    const expense = this.expense();
    if (expense) {
      this.store.dispatch(rejectExpense({ id: expense.id }));
      this.onClose();
    }
  }

  onPay(): void {
    const expense = this.expense();
    const payment = this.paymentSource();
    if (expense && payment) {
      this.store.dispatch(payExpense({ id: expense.id, payment }));
      this.onClose();
    }
  }

  onCancel(): void {
    const expense = this.expense();
    if (expense) {
      this.store.dispatch(cancelExpense({ id: expense.id }));
      this.onClose();
    }
  }

  onDelete(): void {
    const expense = this.expense();
    if (expense) {
      this.store.dispatch(deleteExpense({ id: expense.id }));
      this.onClose();
    }
  }

  openRefund(): void {
    this.refundSessions.set([]);
    this.refundSessionId.set(null);
    this.showRefundModal.set(true);
    if (this.expense()?.payment_source !== 'cash') return;
    this.expensesService
      .getPaymentSources()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: ({ data: { cash } }) => {
          const choose =
            cash.sessions.length > 1 && !cash.sessions.some((s) => s.is_own);
          this.refundSessions.set(
            choose ? cash.sessions.map(cashSessionOption) : [],
          );
        },
        // Sin la lista se reembolsa igual: el servidor decide la caja o avisa.
        error: () => this.refundSessions.set([]),
      });
  }

  onRefund(): void {
    const expense = this.expense();
    const cash_session_id = this.refundSessionId();
    const reason = this.refundReason().trim();
    if (expense && reason) {
      this.store.dispatch(
        refundExpense({
          id: expense.id,
          reason,
          ...(cash_session_id && { cash_session_id }),
        }),
      );
      this.showRefundModal.set(false);
      this.refundReason.set('');
      this.onClose();
    }
  }

  onClose() {
    this.isOpenChange.emit(false);
  }

  getStateLabel(state: string): string {
    const labels: Record<string, string> = {
      pending: 'Pendiente',
      approved: 'Aprobado',
      rejected: 'Rechazado',
      paid: 'Pagado',
      cancelled: 'Cancelado',
      refunded: 'Reembolsado',
    };
    return labels[state] || state;
  }

  getStateBadgeClass(state: string): string {
    const classes: Record<string, string> = {
      pending: 'bg-yellow-100 text-yellow-800',
      approved: 'bg-green-100 text-green-800',
      rejected: 'bg-red-100 text-red-800',
      paid: 'bg-blue-100 text-blue-800',
      cancelled: 'bg-gray-100 text-gray-800',
      refunded: 'bg-orange-100 text-orange-800',
    };
    return classes[state] || 'bg-gray-100 text-gray-800';
  }
}
