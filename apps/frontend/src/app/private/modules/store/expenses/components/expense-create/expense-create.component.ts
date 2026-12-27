import {Component, ViewChild, inject, signal, input, linkedSignal, output, DestroyRef} from '@angular/core';
import { FormBuilder, FormGroup, Validators, ReactiveFormsModule, FormsModule } from '@angular/forms';
import { Store } from '@ngrx/store';
import { map } from 'rxjs';
import {toSignal, takeUntilDestroyed} from '@angular/core/rxjs-interop';
import { clearFilters, loadExpenseCategories } from '../../state/actions/expenses.actions';
import { selectActiveExpenseCategories } from '../../state/selectors/expenses.selectors';
import { ExpenseCategory, PayExpenseDto } from '../../interfaces/expense.interface';
import { ExpensesService } from '../../services/expenses.service';
import {
  ModalComponent,
  ButtonComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
  TextareaComponent,
  FileUploadDropzoneComponent,
  IconComponent,
  StepsLineComponent,
  StepsLineItem,
  ToastService,
} from '../../../../../../shared/components';
import {
  EXPENSE_SAVED_TOAST_MS,
  ExpenseTargetState,
  EXPENSE_NOT_PAID_PENDING_ENTRY,
  describeExpenseError,
  expenseNotApprovedMessage,
  expenseSavedMessage,
  warnPendingEntry,
} from '../../utils/expense-feedback.util';
import { ExpenseCategoryQuickCreateComponent } from '../expense-category-quick-create.component';
import { ExpensePaymentSourceComponent } from '../expense-payment-source/expense-payment-source.component';
import { ExpenseReceiptCardComponent } from '../expense-receipt/expense-receipt-card.component';
import { CurrencyPipe } from '../../../../../../shared/pipes/currency/currency.pipe';
import { toLocalDateString } from '../../../../../../shared/utils/date.util';
import {
  VexiFillFormResult,
  vexiCollectValidationErrors,
} from '../../../../../../core/services/vexi-ui-host.registry';

/** Field names `ui_fill_form` understands on this form (G1). */
export const EXPENSE_CREATE_FILLABLE_FIELDS = [
  'description',
  'amount',
  'category_id',
  'category',
  'expense_date',
  'notes',
] as const;

@Component({
  selector: 'vendix-expense-create',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    FormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    TextareaComponent,
    FileUploadDropzoneComponent,
    ExpensePaymentSourceComponent,
    IconComponent,
    StepsLineComponent,
    ExpenseCategoryQuickCreateComponent,
    ExpenseReceiptCardComponent,
    CurrencyPipe,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      [title]="currentStep() === 1 ? 'Nuevo Gasto' : 'Confirmar Gasto'"
      size="md"
    >
      <!-- Steps -->
      <app-steps-line
        [steps]="steps"
        [currentStep]="currentStep() - 1"
        size="md"
        primaryColor="var(--color-primary)"
        secondaryColor="var(--color-secondary)"
        class="mb-4 block"
      ></app-steps-line>

      <!-- STEP 1: PREPARAR -->
      @if (currentStep() === 1) {
        <div class="p-4">
          <form [formGroup]="expenseForm" class="space-y-4">

            <!-- Description -->
            <app-input
              label="Descripción"
              formControlName="description"
              [control]="expenseForm.get('description')"
              placeholder="Ej: Pago de servicios públicos"
              [required]="true"
            ></app-input>

            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <!-- Amount -->
              <app-input
                label="Monto"
                formControlName="amount"
                [control]="expenseForm.get('amount')"
                [required]="true"
                [currency]="true"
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

            <!-- Category with quick-create button -->
            <div>
              <label class="block text-sm font-medium text-text-primary mb-1">Categoría</label>
              <div class="flex gap-2 items-end">
                <app-selector
                  class="flex-1"
                  formControlName="category_id"
                  [options]="categoryOptions() || []"
                  placeholder="Seleccione una categoría"
                ></app-selector>
                <button
                  type="button"
                  (click)="showCategoryQuickCreate.set(true)"
                  class="flex items-center justify-center w-10 h-10 rounded-xl border border-border bg-surface hover:bg-primary/5 hover:border-primary text-text-secondary hover:text-primary transition-colors shrink-0"
                  title="Crear categoría"
                >
                  <app-icon name="plus" [size]="18"></app-icon>
                </button>
              </div>
            </div>

            <!-- Notes -->
            <app-textarea
              label="Notas Adicionales"
              formControlName="notes"
              [control]="expenseForm.get('notes')"
              placeholder="Detalles adicionales..."
              [rows]="3"
            ></app-textarea>

            <!-- Receipt Upload -->
            <div class="space-y-2">
              <label class="text-sm font-medium text-text-primary">Comprobante</label>
              <app-file-upload-dropzone
                label="Subir comprobante"
                helperText="Imágenes o PDF"
                accept="image/*,application/pdf"
                (fileSelected)="onFileSelected($event)"
                (fileRemoved)="onFileRemoved()"
              ></app-file-upload-dropzone>
            </div>

          </form>
        </div>

        <!-- Quick Create Category Modal -->
        <vendix-expense-category-quick-create
          [isOpen]="showCategoryQuickCreate()"
          (isOpenChange)="showCategoryQuickCreate.set($event)"
          (created)="onCategoryCreated($event)"
        ></vendix-expense-category-quick-create>
      }

      <!-- STEP 2: CONFIRMAR -->
      @if (currentStep() === 2) {
        <div class="p-4 space-y-4">
          <!-- Summary Card -->
          <div class="rounded-xl border border-border overflow-hidden">
            <!-- Description -->
            <div class="p-4 border-b border-border">
              <p class="text-xs text-text-secondary mb-1">Descripción</p>
              <p class="text-sm font-medium text-text-primary">{{ expenseForm.value.description }}</p>
            </div>

            <!-- Amount + Date -->
            <div class="grid grid-cols-2 divide-x divide-border border-b border-border">
              <div class="p-4">
                <p class="text-xs text-text-secondary mb-1">Monto</p>
                <p class="text-lg font-bold text-primary">{{ expenseForm.value.amount | currency }}</p>
              </div>
              <div class="p-4">
                <p class="text-xs text-text-secondary mb-1">Fecha</p>
                <p class="text-sm font-medium text-text-primary">{{ expenseForm.value.expense_date }}</p>
              </div>
            </div>

            <!-- Category -->
            <div class="p-4 border-b border-border">
              <p class="text-xs text-text-secondary mb-1">Categoría</p>
              <p class="text-sm font-medium text-text-primary">{{ getCategoryName() || 'Sin categoría' }}</p>
            </div>

            <!-- Notes -->
            @if (expenseForm.value.notes) {
              <div class="p-4 border-b border-border">
                <p class="text-xs text-text-secondary mb-1">Notas</p>
                <p class="text-sm text-text-primary">{{ expenseForm.value.notes }}</p>
              </div>
            }

            <!-- Receipt -->
            <div class="p-4">
              <vendix-expense-receipt-card
                [tone]="receiptFile() ? 'attached' : 'missing'"
                [file]="receiptFile()"
                name="Falta el comprobante"
                [hint]="receiptFile() ? 'Listo para guardar con el gasto' : 'Vuelve atrás para adjuntarlo, o guarda sin él.'"
              />
            </div>
          </div>

          <!-- Approve Checkbox -->
          <label class="flex items-start gap-3 p-3 bg-success/5 rounded-xl border border-success/20 cursor-pointer select-none">
            <input
              type="checkbox"
              [ngModel]="confirmApprove()"
              (ngModelChange)="confirmApprove.set($event)"
              class="mt-0.5 w-4 h-4 rounded border-border text-success focus:ring-success"
            />
            <div>
              <p class="text-sm font-medium text-text-primary">Aprobar inmediatamente</p>
              <p class="text-xs text-text-secondary mt-0.5">
                El gasto se creará en estado "aprobado" directamente, omitiendo la revisión.
              </p>
            </div>
          </label>

          <!-- Pay Checkbox (only if approved) -->
          @if (confirmApprove()) {
            <label class="flex items-start gap-3 p-3 bg-primary/5 rounded-xl border border-primary/20 cursor-pointer select-none">
              <input
                type="checkbox"
                [ngModel]="confirmPay()"
                (ngModelChange)="confirmPay.set($event)"
                class="mt-0.5 w-4 h-4 rounded border-border text-primary focus:ring-primary"
              />
              <div>
                <p class="text-sm font-medium text-text-primary">Marcar como pagado</p>
                <p class="text-xs text-text-secondary mt-0.5">
                  Además de aprobar, el gasto se registrará como pagado inmediatamente.
                </p>
              </div>
            </label>
            @if (confirmPay()) {
              <vendix-expense-payment-source [(value)]="paymentSource" />
            }
          }
        </div>
      }

      <!-- Footer -->
      <div
        slot="footer"
        class="flex justify-between gap-3 px-6 py-4 bg-gray-50 rounded-b-xl"
      >
        <div>
          @if (currentStep() > 1) {
            <app-button variant="outline" type="button" (clicked)="goToStep(currentStep() - 1)" customClasses="!rounded-xl">
              <app-icon name="arrow-left" [size]="14" class="mr-1.5" slot="icon" ></app-icon>
              Atrás
            </app-button>
          }
        </div>
        <div class="flex gap-3">
          <app-button
            variant="outline"
            type="button"
            (clicked)="onClose()"
            customClasses="!rounded-xl"
          >
            Cancelar
          </app-button>
          @if (currentStep() < 2) {
            <app-button
              variant="primary"
              type="button"
              (clicked)="goToStep(currentStep() + 1)"
              [disabled]="!canAdvance()"
              customClasses="!rounded-xl font-bold shadow-md shadow-primary-200"
            >
              Continuar
              <app-icon name="arrow-right" [size]="14" class="ml-1.5" slot="icon" ></app-icon>
            </app-button>
          } @else {
            <app-button
              variant="outline"
              type="button"
              (clicked)="onSubmit('pending')"
              [loading]="submitting()"
              [disabled]="submitting()"
              customClasses="!rounded-xl font-bold"
            >
              <app-icon name="file-text" [size]="14" class="mr-1.5" slot="icon" ></app-icon>
              Guardar
            </app-button>
            @if (confirmApprove() && !confirmPay()) {
              <app-button
                variant="primary"
                type="button"
                (clicked)="onSubmit('approved')"
                [loading]="submitting()"
                [disabled]="submitting()"
                customClasses="!rounded-xl font-bold shadow-md shadow-primary-200 active:scale-95 transition-all"
              >
                <app-icon name="check-circle" [size]="14" class="mr-1.5" slot="icon" ></app-icon>
                Guardar y Aprobar
              </app-button>
            }
            @if (confirmApprove() && confirmPay()) {
              <app-button
                variant="primary"
                type="button"
                (clicked)="onSubmit('paid')"
                [loading]="submitting()"
                [disabled]="submitting() || !paymentSource()"
                customClasses="!rounded-xl font-bold shadow-md shadow-primary-200 active:scale-95 transition-all"
              >
                <app-icon name="check-circle" [size]="14" class="mr-1.5" slot="icon" ></app-icon>
                Guardar y Pagar
              </app-button>
            }
          }
        </div>
      </div>
    </app-modal>
  `
})
export class ExpenseCreateComponent {
  private destroyRef = inject(DestroyRef);
  readonly isOpen = input<boolean>(false);
  readonly isOpenChange = output<boolean>();

  private expensesService = inject(ExpensesService);
  private fb = inject(FormBuilder);
  private store = inject(Store);
  private toastService = inject(ToastService);

  private readonly categories = toSignal(this.store.select(selectActiveExpenseCategories), { initialValue: [] as ExpenseCategory[] });
  readonly categoryOptions = toSignal(
    this.store.select(selectActiveExpenseCategories).pipe(
      map(categories => categories.map(cat => ({
        label: cat.name,
        value: cat.id
      })))
    ),
    { initialValue: [] as { label: string; value: number }[] }
  );

  readonly receiptFile = signal<File | null>(null);
  readonly submitting = signal(false);
  readonly confirmApprove = signal(false);
  readonly confirmPay = signal(false);
  readonly showCategoryQuickCreate = signal(false);

  // Steps
  readonly currentStep = signal(1);

  /** De dónde salió el dinero; se vuelve a preguntar si la pregunta se cierra. */
  readonly paymentSource = linkedSignal<boolean, PayExpenseDto | null>({
    source: () =>
      this.confirmApprove() && this.confirmPay() && this.currentStep() === 2,
    computation: () => null,
  });
  steps: StepsLineItem[] = [
    { label: 'PREPARAR', completed: false },
    { label: 'CONFIRMAR', completed: false },
  ];

  @ViewChild('dropzone') dropzoneRef!: FileUploadDropzoneComponent;

  expenseForm: FormGroup = this.fb.group({
    description: ['', [Validators.required, Validators.minLength(3), Validators.maxLength(500)]],
    amount: [null, [Validators.required, Validators.min(0.01), Validators.max(9999999999.99)]],
    category_id: [null],
    expense_date: [toLocalDateString(), [Validators.required]],
    notes: ['']
  });

  // --- Step Navigation ---

  canAdvance(): boolean {
    if (this.currentStep() === 1) {
      return this.expenseForm.valid;
    }
    return true;
  }

  goToStep(step: number): void {
    if (step > this.currentStep() && !this.canAdvance()) {
      this.expenseForm.markAllAsTouched();
      return;
    }
    this.currentStep.set(step);
    this.steps = this.steps.map((s, i) => ({
      ...s,
      completed: i < step - 1,
    }));
  }

  // --- Category Quick Create ---

  getCategoryName(): string {
    const categoryId = this.expenseForm.value.category_id;
    if (!categoryId) return '';
    return this.categories().find(c => c.id === +categoryId)?.name || '';
  }

  onCategoryCreated(category: ExpenseCategory): void {
    this.store.dispatch(loadExpenseCategories());
    this.expenseForm.patchValue({ category_id: category.id });
    this.showCategoryQuickCreate.set(false);
  }

  // --- File Handling ---

  onFileSelected(file: File): void {
    this.receiptFile.set(file);
  }

  onFileRemoved(): void {
    this.receiptFile.set(null);
  }

  // --- Submit ---

  onSubmit(targetState: ExpenseTargetState = 'pending') {
    if (this.expenseForm.invalid) {
      this.expenseForm.markAllAsTouched();
      return;
    }
    const payment = this.paymentSource();
    if (targetState === 'paid' && !payment) {
      this.toastService.warning('Elige de dónde salió el dinero.');
      return;
    }

    this.submitting.set(true);

    const formValue = this.expenseForm.value;
    const categoryId = formValue.category_id ? Number(formValue.category_id) : undefined;
    // Send YYYY-MM-DD as string directly (aligned with canonical pattern of
    // dispatch-notes). Backend DTO uses @IsDateString and converts with
    // `new Date(string)` → UTC midnight. See skills/vendix-date-timezone.
    const expenseDate = formValue.expense_date;

    const createAndFinish = (receiptUrl?: string) => {
      this.expensesService.createExpense({
        description: formValue.description,
        amount: Number(formValue.amount),
        category_id: categoryId,
        expense_date: expenseDate,
        notes: formValue.notes,
        receipt_url: receiptUrl,
      }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (response) => {
          const expenseId = response.data?.id;
          if (!expenseId || targetState === 'pending') {
            this.finishSubmit('pending');
            return;
          }

          // Approve first (required for both 'approved' and 'paid')
          this.expensesService.approveExpense(expenseId, { ownGateNotice: true }).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
            next: (approved) => {
              const entryPending = warnPendingEntry(this.toastService, approved.data);
              if (targetState === 'paid' && entryPending) {
                this.finishSubmit('approved', EXPENSE_NOT_PAID_PENDING_ENTRY);
              } else if (targetState === 'paid' && payment) {
                this.expensesService.payExpense(expenseId, payment).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
                  next: (paid) => {
                    warnPendingEntry(this.toastService, paid.data);
                    this.finishSubmit('paid');
                  },
                  error: (err) =>
                    this.finishSubmit(
                      'approved',
                      'Gasto registrado y aprobado, pero no se pudo marcar como pagado: ' +
                        describeExpenseError(err),
                    ),
                });
              } else {
                this.finishSubmit('approved');
              }
            },
            error: (err) =>
              this.finishSubmit('pending', expenseNotApprovedMessage(err)),
          });
        },
        error: (err) => {
          this.toastService.error(describeExpenseError(err));
          this.submitting.set(false);
        }
      });
    };

    // Upload receipt first if present
    const currentFile = this.receiptFile();
    if (currentFile) {
      this.expensesService.uploadReceipt(currentFile).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
        next: (result: { key: string; url: string }) => createAndFinish(result.key),
        error: () => {
          this.toastService.warning('No se pudo subir el recibo; el gasto se registrará sin él');
          createAndFinish();
        },
      });
    } else {
      createAndFinish();
    }
  }

  private finishSubmit(state: ExpenseTargetState, warning?: string): void {
    if (warning) {
      this.toastService.warning(warning);
    } else {
      this.toastService.success(
        expenseSavedMessage(state),
        undefined,
        EXPENSE_SAVED_TOAST_MS,
      );
    }
    // Recarga lista y totales sin filtros y en la página 1: con un filtro
    // activo el gasto recién guardado podía quedar fuera de la vista.
    this.store.dispatch(clearFilters());
    this.submitting.set(false);
    this.resetForm();
    this.onClose();
  }

  // --- Reset & Close ---

  private resetForm(): void {
    this.expenseForm.reset({
      expense_date: toLocalDateString(),
    });
    this.receiptFile.set(null);
    this.dropzoneRef?.clear();
    this.currentStep.set(1);
    this.confirmApprove.set(false);
    this.confirmPay.set(false);
    this.showCategoryQuickCreate.set(false);
    this.steps = [
      { label: 'PREPARAR', completed: false },
      { label: 'CONFIRMAR', completed: false },
    ];
  }

  onClose() {
    this.isOpenChange.emit(false);
  }

  // --- Vexi fillForm (G1) ---

  /**
   * Fills this form on Vexi's behalf. NEVER submits: the person reviews and
   * saves through the modal's own buttons.
   *
   * `category` accepts a category NAME resolved against the module's own
   * categories (the model speaks names, not ids); `category_id` passes
   * through for callers that already resolved one.
   */
  vexiFillForm(values: Record<string, unknown>): VexiFillFormResult {
    const applied: string[] = [];
    const unknown: string[] = [];

    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null || value === '') continue;
      switch (key) {
        case 'description':
        case 'expense_date':
        case 'notes':
          this.expenseForm.get(key)?.setValue(String(value));
          this.expenseForm.get(key)?.markAsTouched();
          applied.push(key);
          break;
        case 'amount': {
          const amount = Number(value);
          if (!Number.isFinite(amount)) {
            unknown.push(key);
            break;
          }
          this.expenseForm.get('amount')?.setValue(amount);
          this.expenseForm.get('amount')?.markAsTouched();
          applied.push(key);
          break;
        }
        case 'category_id': {
          const id = Number(value);
          if (!Number.isFinite(id)) {
            unknown.push(key);
            break;
          }
          this.expenseForm.get('category_id')?.setValue(id);
          this.expenseForm.get('category_id')?.markAsTouched();
          applied.push(key);
          break;
        }
        case 'category': {
          const match = this.categories().find(
            (c) => c.name.toLowerCase() === String(value).toLowerCase(),
          );
          if (!match) {
            unknown.push(key);
            break;
          }
          this.expenseForm.get('category_id')?.setValue(match.id);
          this.expenseForm.get('category_id')?.markAsTouched();
          applied.push(key);
          break;
        }
        default:
          unknown.push(key);
      }
    }

    this.expenseForm.updateValueAndValidity();
    const validation_errors = vexiCollectValidationErrors(this.expenseForm, {
      description: 'La descripción',
      amount: 'El monto',
      category_id: 'La categoría',
      expense_date: 'La fecha',
      notes: 'Las notas',
    });

    return { applied, unknown, validation_errors, valid: this.expenseForm.valid };
  }
}
