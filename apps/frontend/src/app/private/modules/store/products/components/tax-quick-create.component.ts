import { Component, input, model, output, inject, signal, effect, DestroyRef } from '@angular/core';
import {
  FormBuilder,
  FormGroup,
  ReactiveFormsModule,
  Validators,
} from '@angular/forms';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  ModalComponent,
  ButtonComponent,
  InputComponent,
  TextareaComponent,
  SelectorComponent,
  SelectorOption,
  IconComponent,
  ToastService,
} from '../../../../../shared/components';
import { TaxesService } from '../services/taxes.service';
import { TaxCategory } from '../interfaces';
import type { TaxPrefill } from '../utils/fiscal-category.util';
import {
  TAX_FISCAL_TYPE_OPTIONS,
  WITHHOLDINGS_ROUTE,
} from '../../taxes/interfaces/tax-category.interface';
import { RouterLink } from '@angular/router';

@Component({
  selector: 'app-tax-quick-create',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    TextareaComponent,
    SelectorComponent,
    IconComponent,
    RouterLink,
  ],
  template: `
    <app-modal
      [size]="'md'"
      [title]="'Nuevo impuesto de venta'"
      [isOpen]="isOpen()"
      (closed)="onCancel()"
    >
      <form [formGroup]="taxCategoryForm" class="space-y-4">
        <app-input
          label="Nombre de la Categoría"
          placeholder="Ej. IVA, IVA Reducido"
          formControlName="name"
          [error]="getErrorMessage('name')"
          [required]="true"
        >
        </app-input>

        <app-selector
          label="Tipo de cálculo"
          [options]="typeOptions"
          formControlName="type"
          placeholder="Seleccionar tipo"
          [required]="true"
        >
        </app-selector>

        <app-selector
          label="Clasificación fiscal"
          [options]="fiscalTypeOptions"
          formControlName="tax_type"
          placeholder="Seleccionar clasificación"
          [required]="true"
        >
        </app-selector>
        <!-- Pestaña nueva: navegar en la misma perdería el producto en edición. -->
        <p
          class="flex items-start gap-1.5 text-xs text-text-secondary"
          data-testid="withholdings-notice"
        >
          <app-icon name="info" [size]="14" class="mt-0.5 shrink-0"></app-icon>
          <span
            >Las retenciones se configuran en
            <a
              [routerLink]="withholdingsRoute"
              target="_blank"
              rel="noopener"
              class="font-medium text-primary hover:underline"
              >Contabilidad → Retenciones y declaraciones</a
            ></span
          >
        </p>

        <app-input
          label="Tasa"
          type="number"
          placeholder="Ej. 19"
          formControlName="rate"
          [error]="getErrorMessage('rate')"
          suffix="%"
          [required]="true"
        >
        </app-input>

        <app-textarea
          label="Descripción"
          placeholder="Descripción de la categoría de impuesto (opcional)"
          formControlName="description"
          [rows]="3"
          [control]="taxCategoryForm.get('description')"
        >
        </app-textarea>
      </form>

      <div
        class="flex justify-end items-center pt-4 border-t border-gray-200 space-x-3"
      >
        <app-button
          variant="outline"
          (clicked)="onCancel()"
          [disabled]="isSubmitting()"
        >
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          (clicked)="onSubmit()"
          [loading]="isSubmitting()"
          [disabled]="taxCategoryForm.invalid"
        >
          Crear impuesto de venta
        </app-button>
      </div>
    </app-modal>
  `,
})
export class TaxQuickCreateComponent {
  private fb = inject(FormBuilder);
  private taxesService = inject(TaxesService);
  private toastService = inject(ToastService);
  private destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  /** Datos sugeridos al abrir (categoría fiscal, QUI-1208); siguen editables. */
  readonly prefill = input<TaxPrefill | null>(null);
  readonly created = output<TaxCategory>();
  readonly cancel = output<void>();

  readonly isSubmitting = signal(false);
  readonly withholdingsRoute = WITHHOLDINGS_ROUTE;

  typeOptions: SelectorOption[] = [
    { value: 'percentage', label: 'Porcentaje' },
    { value: 'fixed', label: 'Fijo' },
  ];

  // Fiscal classification (tax_type): routes the tax to its PUC account,
  // declaration and DIAN scheme. Distinct from the calculation method above.
  fiscalTypeOptions: SelectorOption[] = TAX_FISCAL_TYPE_OPTIONS;

  taxCategoryForm: FormGroup;

  constructor() {
    this.taxCategoryForm = this.fb.group({
      name: [
        '',
        [
          Validators.required,
          Validators.minLength(2),
          Validators.maxLength(255),
        ],
      ],
      type: ['percentage', [Validators.required]],
      tax_type: ['iva', [Validators.required]],
      rate: [0, [Validators.required, Validators.min(0), Validators.max(100)]],
      description: ['', [Validators.maxLength(500)]],
    });

    // Reset form when modal opens
    effect(() => {
      if (this.isOpen()) {
        const prefill = this.prefill();
        this.taxCategoryForm.reset({
          name: prefill?.name ?? '',
          type: 'percentage',
          tax_type: prefill?.tax_type ?? 'iva',
          rate: prefill?.rate ?? 0,
          description: '',
        });
      }
    });
  }

  onCancel() {
    this.taxCategoryForm.reset();
    this.isOpen.set(false);
    this.cancel.emit();
  }

  onSubmit() {
    if (this.taxCategoryForm.invalid) return;

    this.isSubmitting.set(true);
    const taxCategoryData = this.taxCategoryForm.value;

    this.taxesService.createTaxCategory(taxCategoryData)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (taxCategory) => {
          this.toastService.success('Categoría de impuesto creada exitosamente');
          this.created.emit(taxCategory);
          this.isSubmitting.set(false);
          this.taxCategoryForm.reset();
          this.isOpen.set(false);
        },
        error: (error) => {
          console.error('Error creando categoría de impuesto:', error);
          this.toastService.error('Error al crear categoría de impuesto');
          this.isSubmitting.set(false);
        },
      });
  }

  getErrorMessage(fieldName: string): string {
    const field = this.taxCategoryForm.get(fieldName);
    if (!field || !field.errors || !field.touched) {
      return '';
    }
    if (field.errors['required']) return 'Este campo es requerido';
    if (field.errors['minlength']) return 'Mínimo 2 caracteres requeridos';
    if (field.errors['maxlength']) return 'Máximo caracteres permitidos';
    if (field.errors['min']) return `Valor mínimo: ${field.errors['min'].min}`;
    if (field.errors['max']) return `Valor máximo: ${field.errors['max'].max}`;
    return 'Entrada inválida';
  }
}