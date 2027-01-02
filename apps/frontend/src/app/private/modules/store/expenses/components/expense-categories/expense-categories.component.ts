import { Component, ElementRef, computed, inject, input, output, signal, viewChild } from '@angular/core';
import { FormBuilder, Validators, ReactiveFormsModule } from '@angular/forms';
import { Store } from '@ngrx/store';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { Actions, ofType } from '@ngrx/effects';
import { TableAction, TableColumn } from '../../../../../../shared/components/table/table.component';
import { ResponsiveDataViewComponent, ItemListCardConfig } from '../../../../../../shared/components/index';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { AccountCodeSelectComponent } from '../../../products/components/account-code-select.component';
import {
  createExpenseCategory,
  createExpenseCategorySuccess,
  deleteExpenseCategory,
  deleteExpenseCategorySuccess,
  updateExpenseCategory,
  updateExpenseCategorySuccess,
} from '../../state/actions/expenses.actions';
import { selectExpenseCategories, selectExpenseCategoriesLoading } from '../../state/selectors/expenses.selectors';
import { ExpenseCategory } from '../../interfaces/expense.interface';
import { expenseCategoryAccountLabel } from './expense-category-account-label.util';
import { AccountMappingDefaultsService } from '../../../../../../shared/services/account-mapping-defaults.service';
import { DEFAULT_MAPPING_KEYS, defaultAccountBlockedTextFor, defaultAccountLabelClass, defaultAccountProblemFor, inheritedHintFor } from '../../../../../../shared/utils/account-mapping-defaults.util';
import { EXPENSE_CATEGORY_ACCOUNT_PREFIXES } from '../../../../../../shared/utils/account-prefixes';

@Component({
  selector: 'vendix-expense-categories',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ResponsiveDataViewComponent,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    AccountCodeSelectComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      title="Gestión de Categorías"
      size="lg"
    >
      <div class="space-y-6 p-4">
        
        <!-- Create Form -->
        <div #formCard class="p-4 bg-surface border border-border rounded-lg">
          <h3 class="text-sm font-medium text-text-secondary mb-2">
            {{ editingId() ? 'Editar categoría' : 'Nueva categoría' }}
          </h3>
          <form [formGroup]="categoryForm" (ngSubmit)="onSubmit()" class="flex flex-col gap-3">
          <div class="flex flex-col md:flex-row gap-4 items-start">
            <div class="flex-1 w-full">
              <app-input
                label="Nombre"
                formControlName="name"
                [control]="categoryForm.get('name')"
                placeholder="Ej: Oficina"
                [required]="true"
                customWrapperClass="!mt-0"
              ></app-input>
            </div>
            <div class="flex-1 w-full">
               <app-input
                label="Descripción"
                formControlName="description"
                [control]="categoryForm.get('description')"
                placeholder="Opcional"
                customWrapperClass="!mt-0"
              ></app-input>
            </div>
          </div>
            <div class="w-full">
              <app-account-code-select
                formControlName="account_code"
                label="Cuenta contable (opcional)"
                placeholder="Por defecto (mapeo)"
                ariaLabel="Cuenta contable de la categoría"
                [allowedPrefixes]="expenseAccountClasses"
                [inheritedAccount]="defaultAccount()"
                helperText="Subcuenta de gasto o costo (clases 5, 6 o 7, sin 54 ni 59) de esta categoría; vacía, usa la cuenta por defecto de Mapeos."
              ></app-account-code-select>
              @if (defaultAccountProblem(); as problem) {
                <p class="mt-1 text-xs text-error" role="alert">{{ problem }}</p>
              }
            </div>
            <div class="flex justify-end gap-2">
              @if (editingId()) {
                <app-button variant="outline" (clicked)="cancelEdit()">
                  Cancelar
                </app-button>
              }
              <app-button
                variant="primary"
                (clicked)="onSubmit()"
                [disabled]="categoryForm.invalid || (loading() || false)"
                class="whitespace-nowrap">
                {{ editingId() ? 'Guardar' : 'Agregar' }}
              </app-button>
            </div>
          </form>
        </div>

        <!-- Categories Table -->
        <div class="overflow-hidden">
          <app-responsive-data-view
            [data]="rows()"
            [columns]="columns"
            [actions]="rowActions"
            rowLabelKey="name"
            [cardConfig]="cardConfig"
            [loading]="loading() || false"
            emptyMessage="No hay categorías"
            emptyIcon="tag">
          </app-responsive-data-view>
        </div>
      </div>

      <!-- Footer -->
      <div slot="footer">
        <div class="flex items-center justify-end gap-3 p-3 bg-gray-50 rounded-b-xl border-t border-gray-100">
          <app-button 
            variant="outline" 
            (clicked)="onClose()">
            Cerrar
          </app-button>
        </div>
      </div>
    </app-modal>
  `
})
export class ExpenseCategoriesComponent {
  readonly isOpen = input<boolean>(false);
  readonly isOpenChange = output<boolean>();

  private fb = inject(FormBuilder);
  private store = inject(Store);
  private actions$ = inject(Actions);

  /** Same rule as the backend (EXPENSE_CATEGORY_ACCOUNT_RULE): classes 5, 6, 7 without 54 (impuesto de renta) and 59 (ganancias y pérdidas). */
  readonly expenseAccountClasses: readonly string[] = EXPENSE_CATEGORY_ACCOUNT_PREFIXES;

  private readonly mappingDefaults = inject(AccountMappingDefaultsService);
  private readonly mappingRows = toSignal(this.mappingDefaults.storeRows(), { initialValue: [] });
  /** L46 — cuenta que el motor usa cuando la categoría no tiene la suya. */
  readonly defaultAccount = computed(() =>
    inheritedHintFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.expense),
  );

  readonly defaultAccountProblem = computed(() =>
    defaultAccountProblemFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.expense),
  );

  private readonly defaultAccountBlockedText = computed(() =>
    defaultAccountBlockedTextFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.expense),
  );

  readonly categories = toSignal(this.store.select(selectExpenseCategories), { initialValue: [] });
  readonly loading = toSignal(this.store.select(selectExpenseCategoriesLoading), { initialValue: false });

  /** r6 H9 — rows with «513530 · Arrendamientos» (or «Por defecto») for the table and cards. */
  readonly rows = computed(() =>
    (this.categories() || []).map((c) => ({ ...c, account_display: expenseCategoryAccountLabel(c, this.defaultAccount(), this.defaultAccountBlockedText()) })),
  );

  /** Rojo solo si la categoría usa la cuenta por defecto y esa cuenta no sirve. */
  private readonly accountClass = (_label: string, category: ExpenseCategory): string =>
    defaultAccountLabelClass(category.account_code, this.defaultAccountProblem());

  // r5 H13 — typed form (vendix-angular-forms): `name` is a string.
  readonly categoryForm = this.fb.nonNullable.group({
    name: ['', [Validators.required, Validators.minLength(3)]],
    description: [''],
    account_code: this.fb.control<string | null>(null),
  });

  /** Category being edited; null while the form creates a new one. */
  readonly editingId = signal<number | null>(null);

  private readonly formCard = viewChild<ElementRef<HTMLElement>>('formCard');

  readonly columns: TableColumn[] = [
    { key: 'name', label: 'Nombre', sortable: true, priority: 1 },
    { key: 'description', label: 'Descripción', priority: 2 },
    { key: 'account_display', label: 'Cuenta contable', priority: 2, cellClass: this.accountClass },
  ];

  readonly rowActions: TableAction[] = [
    {
      label: 'Editar',
      icon: 'pencil',
      opensDetail: true,
      action: (row: ExpenseCategory) => this.editCategory(row),
    },
    {
      label: 'Eliminar',
      icon: 'trash-2',
      variant: 'danger',
      action: (row: ExpenseCategory) => this.deleteCategory(row.id),
    },
  ];

  cardConfig: ItemListCardConfig = {
    titleKey: 'name',
    subtitleKey: 'description',
    detailKeys: [
      { key: 'account_display', label: 'Cuenta contable', defaultValue: 'Por defecto', valueClass: this.accountClass },
    ],
  };

  constructor() {
    // Leave edit mode only once the backend accepted the save: a rejected
    // account (e.g. ACC_ENTITY_ACCOUNT_001) keeps what the user typed.
    this.actions$
      .pipe(
        ofType(createExpenseCategorySuccess, updateExpenseCategorySuccess),
        takeUntilDestroyed(),
      )
      .subscribe(() => this.cancelEdit());

    // r9 H8: deleting the category being edited leaves create mode (saving
    // would update a category that no longer exists).
    this.actions$
      .pipe(ofType(deleteExpenseCategorySuccess), takeUntilDestroyed())
      .subscribe(({ id }) => {
        if (this.editingId() === id) this.cancelEdit();
      });
  }

  onSubmit() {
    if (this.categoryForm.invalid) return;
    const value = this.categoryForm.getRawValue();
    const category = {
      name: value.name,
      description: value.description,
      account_code: value.account_code || null,
    };
    const id = this.editingId();
    if (id) {
      this.store.dispatch(updateExpenseCategory({ id, category }));
    } else {
      this.store.dispatch(createExpenseCategory({ category }));
    }
  }

  editCategory(row: ExpenseCategory) {
    this.editingId.set(row.id);
    this.categoryForm.reset({
      name: row.name,
      description: row.description ?? '',
      account_code: row.account_code ?? null,
    });
    this.focusForm();
  }

  /** L49 — al editar (sobre todo en móvil, donde el formulario queda fuera de pantalla) lo lleva a la vista y le da foco. */
  private focusForm(): void {
    const card = this.formCard()?.nativeElement;
    if (!card) return;
    card.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    card.querySelector<HTMLElement>('input')?.focus({ preventScroll: true });
  }

  cancelEdit() {
    this.editingId.set(null);
    this.categoryForm.reset({ name: '', description: '', account_code: null });
  }

  deleteCategory(id: number) {
    if (confirm('¿Estás seguro de que deseas eliminar esta categoría?')) {
      this.store.dispatch(deleteExpenseCategory({ id }));
    }
  }

  onClose() {
    this.isOpenChange.emit(false);
  }
}
