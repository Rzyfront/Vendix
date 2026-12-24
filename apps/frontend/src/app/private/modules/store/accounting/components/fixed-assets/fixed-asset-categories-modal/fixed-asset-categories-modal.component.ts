import {Component, input, output, inject, signal, computed, DestroyRef} from '@angular/core';
import { takeUntilDestroyed, toObservable, toSignal } from '@angular/core/rxjs-interop';
import { switchMap } from 'rxjs';

import { ReactiveFormsModule, FormBuilder, Validators } from '@angular/forms';

import { AccountingService } from '../../../services/accounting.service';
import { FixedAssetCategory } from '../../../interfaces/accounting.interface';
import { AccountCodeSelectComponent } from '../../../../products/components/account-code-select.component';
import { extractApiErrorMessage } from '../../../../../../../core/utils';
import { AccountMappingDefaultsService } from '../../../../../../../shared/services/account-mapping-defaults.service';
import {
  DEFAULT_MAPPING_KEYS,
  accountCodeNameLabel,
  defaultAccountBlockedTextFor,
  defaultAccountLabel,
  defaultAccountLabelClass,
  type AccountHint,
  defaultAccountProblemFor,
  inheritedHintFor,
} from '../../../../../../../shared/utils/account-mapping-defaults.util';
import {
  ACCUMULATED_DEPRECIATION_ACCOUNT_PREFIXES,
  DEPRECIATION_EXPENSE_ACCOUNT_PREFIXES,
  FIXED_ASSET_COST_ACCOUNT_PREFIXES,
} from '../../../../../../../shared/utils/account-prefixes';
import {
  ModalComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  SelectorComponent,
  ToastService,
} from '../../../../../../../shared/components/index';

@Component({
  selector: 'vendix-fixed-asset-categories-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    IconComponent,
    InputComponent,
    SelectorComponent,
    AccountCodeSelectComponent,
],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      title="Categorías de Activos Fijos"
      size="lg"
    >
      <div class="p-4 space-y-4 max-h-[70vh] overflow-y-auto">

        <!-- Category List -->
        @if (categories().length === 0 && !show_form) {
          <div class="flex flex-col items-center justify-center py-8 text-text-secondary">
            <app-icon name="tag" [size]="40"></app-icon>
            <p class="mt-3 text-sm">No hay categorías creadas</p>
          </div>
        } @else {
          <div class="divide-y divide-border">
            @for (cat of categories(); track cat.id) {
              <div class="flex items-center justify-between py-3 px-2 hover:bg-[var(--color-surface-secondary)] rounded-lg">
                <div class="min-w-0 flex-1">
                  <div class="flex items-center gap-2">
                    <span class="text-sm font-medium text-text-primary">{{ cat.name }}</span>
                    @if (!cat.is_active) {
                      <span class="text-[10px] font-bold uppercase px-1.5 py-0.5 rounded bg-[var(--color-surface-secondary)] text-text-secondary">Inactivo</span>
                    }
                  </div>
                  <div class="flex items-center gap-3 mt-0.5 text-xs text-text-secondary">
                    <span>{{ cat.default_useful_life_months }} meses</span>
                    <span>{{ cat.default_depreciation_method === 'straight_line' ? 'Línea Recta' : 'Saldo Decreciente' }}</span>
                    <span>Residual: {{ cat.default_salvage_percentage }}%</span>
                  </div>
                  <div class="flex flex-wrap items-center gap-x-3 mt-0.5 text-xs text-text-secondary">
                    <span [class]="accountClass(cat.asset_account_code, assetProblem())">Activo: {{ accountLabel(cat.asset_account_code, defaultAssetAccount(), assetBlockedText()) }}</span>
                    <span [class]="accountClass(cat.expense_account_code, expenseProblem())">Gasto: {{ accountLabel(cat.expense_account_code, defaultExpenseAccount(), expenseBlockedText()) }}</span>
                    <span [class]="accountClass(cat.depreciation_account_code, depreciationProblem())">Dep. acumulada: {{ accountLabel(cat.depreciation_account_code, defaultDepreciationAccount(), depreciationBlockedText()) }}</span>
                  </div>
                </div>
                <div class="flex items-center gap-1 ml-2">
                  <button (click)="editCategory(cat)"
                          class="p-1.5 hover:bg-[var(--color-surface-secondary)] rounded text-text-secondary hover:text-[var(--color-primary)]">
                    <app-icon name="edit" [size]="14"></app-icon>
                  </button>
                  <button (click)="deleteCategory(cat)"
                          class="p-1.5 hover:bg-error-light rounded text-text-secondary hover:text-error">
                    <app-icon name="trash-2" [size]="14"></app-icon>
                  </button>
                </div>
              </div>
            }
          </div>
        }

        <!-- Create/Edit Form -->
        @if (show_form) {
          <div class="p-4 bg-[var(--color-surface-secondary)] rounded-lg space-y-3 border border-border">
            <h4 class="text-sm font-semibold text-text-primary">
              {{ editing_category ? 'Editar Categoria' : 'Nueva Categoria' }}
            </h4>
            <form [formGroup]="form">
              <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
                <app-input
                  label="Nombre"
                  formControlName="name"
                  [control]="form.get('name')"
                  [required]="true"
                  placeholder="Ej: Equipos de Computo"
                ></app-input>

                <app-input
                  label="Vida Util (meses)"
                  formControlName="default_useful_life_months"
                  [control]="form.get('default_useful_life_months')"
                  [required]="true"
                  type="number"
                  placeholder="60"
                ></app-input>

                <app-selector
                  label="Método Depreciación"
                  formControlName="default_depreciation_method"
                  [options]="method_options"
                  [required]="true"
                ></app-selector>

                <app-input
                  label="Porcentaje Residual (%)"
                  formControlName="default_salvage_percentage"
                  [control]="form.get('default_salvage_percentage')"
                  [required]="true"
                  type="number"
                  placeholder="10"
                ></app-input>

                <div>
                <app-account-code-select
                  formControlName="expense_account_code"
                  label="Cuenta de gasto por depreciación (opcional)"
                  placeholder="Por defecto (mapeo)"
                  ariaLabel="Cuenta de gasto por depreciación de la categoría"
                  [allowedPrefixes]="depreciationExpensePrefixes"
                  [inheritedAccount]="defaultExpenseAccount()"
                  helperText="Subcuenta de gasto por depreciación o amortización (5160, 5165, 5260, 5265) o de costos indirectos (73); vacía, se usa el mapeo por defecto."
                ></app-account-code-select>
                @if (expenseProblem(); as problem) {
                  <p class="mt-1 text-xs text-error" role="alert">{{ problem }}</p>
                }
                </div>

                <div>
                <app-account-code-select
                  formControlName="asset_account_code"
                  label="Cuenta del activo (opcional)"
                  placeholder="Por defecto (mapeo)"
                  ariaLabel="Cuenta del activo de la categoría"
                  [allowedPrefixes]="assetCostPrefixes"
                  [inheritedAccount]="defaultAssetAccount()"
                  helperText="Subcuenta de propiedades, planta y equipo (150 a 158); vacía, la baja usa el mapeo por defecto."
                ></app-account-code-select>
                @if (assetProblem(); as problem) {
                  <p class="mt-1 text-xs text-error" role="alert">{{ problem }}</p>
                }
                </div>

                <div>
                <app-account-code-select
                  formControlName="depreciation_account_code"
                  label="Cuenta de depreciación acumulada (opcional)"
                  placeholder="Por defecto (mapeo)"
                  ariaLabel="Cuenta de depreciación acumulada de la categoría"
                  [allowedPrefixes]="accumulatedDepreciationPrefixes"
                  [inheritedAccount]="defaultDepreciationAccount()"
                  helperText="Subcuenta 1592xx o 1597xx, también usada al dar de baja el activo; vacía, se usa el mapeo por defecto."
                ></app-account-code-select>
                @if (depreciationProblem(); as problem) {
                  <p class="mt-1 text-xs text-error" role="alert">{{ problem }}</p>
                }
                </div>
              </div>

              <div class="flex justify-end gap-2 mt-3">
                <app-button variant="outline" size="sm" (clicked)="cancelForm()">Cancelar</app-button>
                <app-button variant="primary" size="sm" (clicked)="saveCategory()"
                            [disabled]="form.invalid || is_submitting()"
                            [loading]="is_submitting()">
                  {{ editing_category ? 'Actualizar' : 'Crear' }}
                </app-button>
              </div>
            </form>
          </div>
        }
      </div>

      <div slot="footer">
        <div class="flex items-center justify-between gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border">
          @if (!show_form) {
            <app-button variant="primary" size="sm" (clicked)="showCreateForm()">
              <app-icon name="plus" [size]="14" slot="icon" ></app-icon>
              Nueva Categoría
            </app-button>
          } @else {
            <div></div>
          }
          <app-button variant="outline" (clicked)="onClose()">Cerrar</app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class FixedAssetCategoriesModalComponent {
  private destroyRef = inject(DestroyRef);
  /** Same rules as the backend (FIXED_ASSET_*_ACCOUNT_RULE). */
  readonly depreciationExpensePrefixes = DEPRECIATION_EXPENSE_ACCOUNT_PREFIXES;
  readonly accumulatedDepreciationPrefixes = ACCUMULATED_DEPRECIATION_ACCOUNT_PREFIXES;
  /** 150–158, the same range as FIXED_ASSET_COST_ACCOUNT_RULE (15 without any 159). */
  readonly assetCostPrefixes = FIXED_ASSET_COST_ACCOUNT_PREFIXES;
  readonly isOpen = input(false);
  readonly isOpenChange = output<boolean>();
  readonly categories = input<FixedAssetCategory[]>([]);
  readonly categoriesChanged = output<void>();

  private readonly mappingDefaults = inject(AccountMappingDefaultsService);
  private readonly mappingRows = toSignal(this.mappingDefaults.storeRows(), { initialValue: [] });
  /** L46 — la cuenta que el motor usa por cada selector cuando la categoría no tiene la suya. */
  readonly defaultExpenseAccount = computed(() =>
    inheritedHintFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.depreciationExpense),
  );
  readonly defaultAssetAccount = computed(() =>
    inheritedHintFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.assetCost),
  );
  readonly defaultDepreciationAccount = computed(() =>
    inheritedHintFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.accumulatedDepreciation),
  );
  readonly expenseProblem = computed(() =>
    defaultAccountProblemFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.depreciationExpense),
  );
  readonly assetProblem = computed(() =>
    defaultAccountProblemFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.assetCost),
  );
  readonly depreciationProblem = computed(() =>
    defaultAccountProblemFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.accumulatedDepreciation),
  );
  readonly expenseBlockedText = computed(() =>
    defaultAccountBlockedTextFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.depreciationExpense),
  );
  readonly assetBlockedText = computed(() =>
    defaultAccountBlockedTextFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.assetCost),
  );
  readonly depreciationBlockedText = computed(() =>
    defaultAccountBlockedTextFor(this.mappingRows(), DEFAULT_MAPPING_KEYS.accumulatedDepreciation),
  );
  /** Nombre del plan de cada cuenta de la lista, para mostrar «código · nombre». */
  private readonly accountNames = toSignal(
    toObservable(
      computed(() =>
        this.categories().flatMap((c) => [
          c.asset_account_code,
          c.expense_account_code,
          c.depreciation_account_code,
        ]),
      ),
    ).pipe(switchMap((codes) => this.mappingDefaults.namesByCode(codes))),
    { initialValue: {} as Record<string, string> },
  );

  /** «152805 · Equipo», o «Por defecto: 152405 · Equipo de oficina» sin cuenta propia. */
  accountLabel(
    code: string | null | undefined,
    inherited?: AccountHint | null,
    blockedText: string | null = null,
  ): string {
    const trimmed = code?.trim() ?? '';
    if (!trimmed) return defaultAccountLabel(inherited, blockedText);
    return accountCodeNameLabel(trimmed, this.accountNames()[trimmed]);
  }

  /** Rojo solo si la categoría usa la cuenta por defecto y esa cuenta no sirve. */
  readonly accountClass = defaultAccountLabelClass;

  private fb = inject(FormBuilder);
  private accounting_service = inject(AccountingService);
  private toast_service = inject(ToastService);

  show_form = false;
  editing_category: FixedAssetCategory | null = null;
  is_submitting = signal(false);

  method_options = [
    { value: 'straight_line', label: 'Línea Recta' },
    { value: 'declining_balance', label: 'Saldo Decreciente' },
  ];

  form = this.fb.group({
    name: ['', [Validators.required]],
    default_useful_life_months: [60, [Validators.required, Validators.min(1)]],
    default_depreciation_method: ['straight_line' as string, [Validators.required]],
    default_salvage_percentage: [10, [Validators.required, Validators.min(0), Validators.max(100)]],
    expense_account_code: [null as string | null],
    asset_account_code: [null as string | null],
    depreciation_account_code: [null as string | null],
  });

  showCreateForm(): void {
    this.editing_category = null;
    this.form.reset({
      name: '',
      default_useful_life_months: 60,
      default_depreciation_method: 'straight_line',
      default_salvage_percentage: 10,
      expense_account_code: null,
      asset_account_code: null,
      depreciation_account_code: null,
    });
    this.show_form = true;
  }

  editCategory(cat: FixedAssetCategory): void {
    this.editing_category = cat;
    this.form.patchValue({
      name: cat.name,
      default_useful_life_months: cat.default_useful_life_months,
      default_depreciation_method: cat.default_depreciation_method,
      default_salvage_percentage: cat.default_salvage_percentage,
      expense_account_code: cat.expense_account_code ?? null,
      asset_account_code: cat.asset_account_code ?? null,
      depreciation_account_code: cat.depreciation_account_code ?? null,
    });
    this.show_form = true;
  }

  cancelForm(): void {
    this.show_form = false;
    this.editing_category = null;
  }

  saveCategory(): void {
    if (this.form.invalid) return;
    this.is_submitting.set(true);

    const values = this.form.getRawValue();
    const dto: any = {
      name: values.name,
      default_useful_life_months: Number(values.default_useful_life_months),
      default_depreciation_method: values.default_depreciation_method,
      default_salvage_percentage: Number(values.default_salvage_percentage),
      // Vacía ⇒ null: la categoría vuelve al mapeo por defecto.
      expense_account_code: values.expense_account_code || null,
      asset_account_code: values.asset_account_code || null,
      depreciation_account_code: values.depreciation_account_code || null,
    };

    const request$ = this.editing_category
      ? this.accounting_service.updateFixedAssetCategory(this.editing_category.id, dto)
      : this.accounting_service.createFixedAssetCategory(dto);

    request$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.toast_service.show({
          variant: 'success',
          description: this.editing_category ? 'Categoría actualizada' : 'Categoría creada',
        });
        this.is_submitting.set(false);
        this.show_form = false;
        this.editing_category = null;
        this.categoriesChanged.emit();
      },
      error: (err) => {
        this.toast_service.show({
          variant: 'error',
          description: extractApiErrorMessage(err) || 'Error al guardar la categoría',
        });
        this.is_submitting.set(false);
      },
    });
  }

  deleteCategory(cat: FixedAssetCategory): void {
    if (!confirm(`¿Eliminar la categoría "${cat.name}"? Los activos asociados no serán eliminados.`)) return;

    this.accounting_service.deleteFixedAssetCategory(cat.id).pipe(takeUntilDestroyed(this.destroyRef)).subscribe({
      next: () => {
        this.toast_service.show({ variant: 'success', description: 'Categoría eliminada' });
        this.categoriesChanged.emit();
      },
      error: () => {
        this.toast_service.show({ variant: 'error', description: 'Error al eliminar la categoría' });
      },
    });
  }

  onClose(): void {
    this.isOpenChange.emit(false);
    this.show_form = false;
    this.editing_category = null;
  }
}
