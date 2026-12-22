import { Component, ElementRef, ViewChild, TemplateRef, afterNextRender, computed, inject, input, output, signal } from '@angular/core';
import { FormBuilder, Validators, ReactiveFormsModule } from '@angular/forms';
import { Store } from '@ngrx/store';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { Actions, ofType } from '@ngrx/effects';
import { TableColumn } from '../../../../../../shared/components/table/table.component';
import { ResponsiveDataViewComponent, ItemListCardConfig } from '../../../../../../shared/components/index';
import { ModalComponent } from '../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../shared/components/input/input.component';
import { IconComponent } from '../../../../../../shared/components/icon/icon.component';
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
    IconComponent,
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
            [cardConfig]="cardConfig"
            [loading]="loading() || false"
            emptyMessage="No hay categorías"
            emptyIcon="tag">
          </app-responsive-data-view>
        </div>
      
        <ng-template #actionsTemplate let-row>
          <button
            type="button"
            (click)="editCategory(row)"
            class="text-text-secondary hover:text-primary p-1 rounded transition-colors"
            title="Editar"
            aria-label="Editar categoría">
            <app-icon name="pencil" [size]="18"></app-icon>
          </button>
          <button 
            (click)="deleteCategory(row.id)"
            class="text-danger-500 hover:text-danger-700 p-1 rounded hover:bg-danger-50 transition-colors"
            title="Eliminar">
            <svg xmlns="http://www.w3.org/2000/svg" class="h-5 w-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16" />
            </svg>
          </button>
        </ng-template>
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

  @ViewChild('actionsTemplate') actionsTemplate!: TemplateRef<any>;
  @ViewChild('formCard') formCard?: ElementRef<HTMLElement>;

  columns: TableColumn[] = [
    { key: 'name', label: 'Nombre', sortable: true, priority: 1 },
    { key: 'description', label: 'Descripción', priority: 2 },
    { key: 'account_display', label: 'Cuenta contable', priority: 2, cellClass: this.accountClass },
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

    afterNextRender(() => {
      this.columns = [
        ...this.columns,
        { key: 'actions', label: 'Acciones', width: '96px', align: 'center', template: this.actionsTemplate }
      ];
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
    const card = this.formCard?.nativeElement;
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
