import { Component, computed, inject, input, model, output, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';

import {
  ButtonComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  type SelectorOption,
} from '../../../../../shared/components/index';
import { toLocalDateString } from '../../../../../shared/utils/date.util';
import type { OrgEmployeeCreate } from '../services/org-payroll-ops.service';

/**
 * F7b · F7-R17: create an employee from the organization. It asks for the
 * PRIMARY STORE (by name) — every employee belongs to one establishment.
 */
@Component({
  selector: 'app-org-employee-form-modal',
  standalone: true,
  imports: [ReactiveFormsModule, ModalComponent, ButtonComponent, InputComponent, SelectorComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      (cancel)="onClose()"
      title="Nuevo empleado"
      size="lg"
    >
      <div class="p-4">
        <form [formGroup]="form" (ngSubmit)="submit()" class="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div class="md:col-span-2">
            <app-selector
              label="Tienda principal"
              formControlName="primary_store_id"
              [options]="storeOptions()"
              placeholder="Elige el establecimiento del empleado"
              [required]="true"
            ></app-selector>
          </div>
          <app-input label="Nombre" formControlName="first_name" [control]="form.controls.first_name" [required]="true"></app-input>
          <app-input label="Apellido" formControlName="last_name" [control]="form.controls.last_name" [required]="true"></app-input>
          <app-selector label="Tipo de documento" formControlName="document_type" [options]="documentTypes" [required]="true"></app-selector>
          <app-input label="Número de documento" formControlName="document_number" [control]="form.controls.document_number" [required]="true"></app-input>
          <app-input label="Fecha de ingreso" type="date" formControlName="hire_date" [control]="form.controls.hire_date" [required]="true"></app-input>
          <app-selector label="Tipo de contrato" formControlName="contract_type" [options]="contractTypes" [required]="true"></app-selector>
          <app-input label="Salario base" type="number" formControlName="base_salary" [control]="form.controls.base_salary" [required]="true"></app-input>
          <app-selector label="Frecuencia de pago" formControlName="payment_frequency" [options]="frequencies" [required]="true"></app-selector>
          <app-input label="Cargo" formControlName="position" [control]="form.controls.position"></app-input>
          <app-input label="Área" formControlName="department" [control]="form.controls.department"></app-input>
        </form>
      </div>
      <div slot="footer">
        <div class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border">
          <app-button variant="outline" (clicked)="onClose()">Cancelar</app-button>
          <app-button variant="primary" (clicked)="submit()" [disabled]="submitting()" [loading]="submitting()">
            Crear empleado
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class OrgEmployeeFormModalComponent {
  private readonly fb = inject(FormBuilder);

  readonly isOpen = model<boolean>(false);
  readonly stores = input<ReadonlyArray<{ id: number; name: string }>>([]);
  readonly submitting = input(false);
  readonly save = output<OrgEmployeeCreate>();

  readonly storeOptions = computed<SelectorOption[]>(() =>
    this.stores().map((store) => ({ value: store.id, label: store.name })),
  );
  readonly attempted = signal(false);

  readonly documentTypes: SelectorOption[] = [
    { label: 'Cédula de ciudadanía', value: 'CC' },
    { label: 'Cédula de extranjería', value: 'CE' },
    { label: 'Pasaporte', value: 'PA' },
    { label: 'NIT', value: 'NIT' },
  ];
  readonly contractTypes: SelectorOption[] = [
    { label: 'Indefinido', value: 'indefinite' },
    { label: 'Término fijo', value: 'fixed_term' },
    { label: 'Prestación de servicios', value: 'service' },
    { label: 'Aprendizaje', value: 'apprentice' },
    { label: 'Obra o labor', value: 'obra_labor' },
  ];
  readonly frequencies: SelectorOption[] = [
    { label: 'Mensual', value: 'monthly' },
    { label: 'Quincenal', value: 'biweekly' },
    { label: 'Semanal', value: 'weekly' },
  ];

  readonly form = this.fb.group({
    primary_store_id: this.fb.control<number | null>(null, Validators.required),
    first_name: this.fb.nonNullable.control('', [Validators.required, Validators.minLength(2)]),
    last_name: this.fb.nonNullable.control('', [Validators.required, Validators.minLength(2)]),
    document_type: this.fb.nonNullable.control('CC', Validators.required),
    document_number: this.fb.nonNullable.control('', Validators.required),
    hire_date: this.fb.nonNullable.control(toLocalDateString(), Validators.required),
    contract_type: this.fb.nonNullable.control('indefinite', Validators.required),
    base_salary: this.fb.control<number | null>(null, [Validators.required, Validators.min(1)]),
    payment_frequency: this.fb.nonNullable.control('monthly', Validators.required),
    position: this.fb.nonNullable.control(''),
    department: this.fb.nonNullable.control(''),
  });

  submit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const value = this.form.getRawValue();
    this.save.emit({
      primary_store_id: Number(value.primary_store_id),
      first_name: value.first_name,
      last_name: value.last_name,
      document_type: value.document_type,
      document_number: value.document_number,
      hire_date: value.hire_date,
      contract_type: value.contract_type,
      base_salary: Number(value.base_salary),
      payment_frequency: value.payment_frequency,
      ...(value.position && { position: value.position }),
      ...(value.department && { department: value.department }),
    });
  }

  onClose(): void {
    this.isOpen.set(false);
  }
}
