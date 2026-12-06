import { Component, model, inject, signal, DestroyRef } from '@angular/core';

import {
  FormBuilder,
  FormGroup,
  Validators,
  ReactiveFormsModule,
} from '@angular/forms';
import { Store } from '@ngrx/store';
import { Actions, ofType } from '@ngrx/effects';
import { Observable } from 'rxjs';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  createEmployee,
  createEmployeeSuccess,
  createEmployeeFailure,
} from '../../../state/actions/payroll.actions';
import { selectEmployeesLoading } from '../../../state/selectors/payroll.selectors';
import {
  AvailableUser,
  CreateEmployeeDto,
  ExistingEmployeePayload,
} from '../../../interfaces/payroll.interface';
import { PayrollService } from '../../../services/payroll.service';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';
import { toLocalDateString } from '../../../../../../../shared/utils/date.util';

@Component({
  selector: 'vendix-employee-create',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
  ],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      (cancel)="onClose()"
      title="Nuevo Empleado"
      size="lg"
    >
      <div class="p-4">
        <form
          [formGroup]="employeeForm"
          (ngSubmit)="onSubmit()"
          class="space-y-6"
        >
          <!-- Link User (optional) -->
          <div class="mb-2">
            <h3
              class="text-sm font-semibold text-text-primary mb-3 uppercase tracking-wide"
            >
              Vincular con Usuario
            </h3>
            <app-selector
              label="Usuario del sistema (opcional)"
              formControlName="user_id"
              [options]="availableUsers()"
              placeholder="Seleccionar usuario..."
            ></app-selector>
            <p class="text-xs text-text-secondary mt-1">
              Al seleccionar un usuario, se autocompletaran los datos
              personales.
            </p>
          </div>

          <!-- Personal Data -->
          <div>
            <h3
              class="text-sm font-semibold text-text-primary mb-3 uppercase tracking-wide"
            >
              Datos Personales
            </h3>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-input
                label="Nombre"
                formControlName="first_name"
                [control]="employeeForm.get('first_name')"
                placeholder="Nombre del empleado"
                [required]="true"
              ></app-input>

              <app-input
                label="Apellido"
                formControlName="last_name"
                [control]="employeeForm.get('last_name')"
                placeholder="Apellido del empleado"
                [required]="true"
              ></app-input>

              <app-selector
                label="Tipo de Documento"
                formControlName="document_type"
                [options]="documentTypeOptions"
                [required]="true"
              ></app-selector>

              <app-input
                label="Número de Documento"
                formControlName="document_number"
                [control]="employeeForm.get('document_number')"
                placeholder="Ej: 1234567890"
                [required]="true"
              ></app-input>

              <app-input
                label="Fecha de nacimiento"
                type="date"
                formControlName="birth_date"
                [control]="employeeForm.get('birth_date')"
              ></app-input>

              <app-selector
                label="Género"
                formControlName="gender"
                [options]="genderOptions"
                placeholder="Seleccione..."
              ></app-selector>
            </div>
          </div>

          <!-- Employment Data -->
          <div>
            <h3
              class="text-sm font-semibold text-text-primary mb-3 uppercase tracking-wide"
            >
              Datos Laborales
            </h3>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-input
                label="Fecha de Ingreso"
                type="date"
                formControlName="hire_date"
                [control]="employeeForm.get('hire_date')"
                [required]="true"
              ></app-input>

              <app-selector
                label="Tipo de Contrato"
                formControlName="contract_type"
                [options]="contractTypeOptions"
                [required]="true"
              ></app-selector>

              <app-input
                label="Fecha fin de contrato"
                type="date"
                formControlName="contract_end_date"
                [control]="employeeForm.get('contract_end_date')"
              ></app-input>

              <app-selector
                label="Tipo de salario"
                formControlName="salary_type"
                [options]="salaryTypeOptions"
                [required]="true"
              ></app-selector>

              <app-input
                label="Cargo"
                formControlName="position"
                [control]="employeeForm.get('position')"
                placeholder="Ej: Vendedor"
              ></app-input>

              <app-input
                label="Departamento"
                formControlName="department"
                [control]="employeeForm.get('department')"
                placeholder="Ej: Ventas"
              ></app-input>

              <app-selector
                label="Centro de Costo"
                formControlName="cost_center_id"
                [options]="costCenterOptions()"
              ></app-selector>
            </div>
          </div>

          <!-- Compensation -->
          <div>
            <h3
              class="text-sm font-semibold text-text-primary mb-3 uppercase tracking-wide"
            >
              Compensación
            </h3>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-input
                label="Salario Base"
                [currency]="true"
                formControlName="base_salary"
                [control]="employeeForm.get('base_salary')"
                [required]="true"
                [prefixIcon]="true"
              >
                <span slot="prefix-icon" class="text-text-secondary">$</span>
              </app-input>

              <app-selector
                label="Frecuencia de Pago"
                formControlName="payment_frequency"
                [options]="paymentFrequencyOptions"
                [required]="true"
              ></app-selector>

              <app-input
                label="Banco"
                formControlName="bank_name"
                [control]="employeeForm.get('bank_name')"
                placeholder="Ej: Bancolombia"
              ></app-input>

              <app-input
                label="Número de Cuenta"
                formControlName="bank_account_number"
                [control]="employeeForm.get('bank_account_number')"
                placeholder="Ej: 123-456-789"
              ></app-input>
            </div>
          </div>

          <!-- Social Security -->
          <div>
            <h3
              class="text-sm font-semibold text-text-primary mb-3 uppercase tracking-wide"
            >
              Seguridad Social
            </h3>
            <div class="grid grid-cols-1 md:grid-cols-2 gap-4">
              <app-input
                label="EPS (Salud)"
                formControlName="health_provider"
                [control]="employeeForm.get('health_provider')"
                placeholder="Ej: Sura EPS"
              ></app-input>

              <app-input
                label="Fondo de Pensión"
                formControlName="pension_fund"
                [control]="employeeForm.get('pension_fund')"
                placeholder="Ej: Proteccion"
              ></app-input>

              <app-selector
                label="Nivel de Riesgo ARL"
                formControlName="arl_risk_level"
                [options]="arlRiskLevelOptions"
              ></app-selector>

              <app-input
                label="Fondo de Cesantías"
                formControlName="severance_fund"
                [control]="employeeForm.get('severance_fund')"
                placeholder="Ej: Porvenir"
              ></app-input>

              <app-input
                label="Caja de Compensación"
                formControlName="compensation_fund"
                [control]="employeeForm.get('compensation_fund')"
                placeholder="Ej: Compensar"
              ></app-input>
            </div>
          </div>
        </form>
      </div>

      <!-- Footer -->
      <div slot="footer">
        <div
          class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border"
        >
          <app-button variant="outline" (clicked)="onClose()">
            Cancelar
          </app-button>

          <app-button
            variant="primary"
            (clicked)="onSubmit()"
            [disabled]="employeeForm.invalid || submitting()"
            [loading]="submitting()"
          >
            Guardar Empleado
          </app-button>
        </div>
      </div>
    </app-modal>

    <app-modal
      [isOpen]="associateConfirmOpen()"
      (isOpenChange)="associateConfirmOpen.set($event)"
      (cancel)="onAssociateCancel()"
      title="Empleado ya existe en la organización"
      size="sm"
    >
      <div class="p-4 space-y-3">
        <p class="text-sm text-text-primary">
          El empleado <strong>{{ existingEmployee()?.full_name }}</strong>
          (documento {{ existingEmployee()?.document_number }}) ya está
          registrado en la organización
          @if (existingEmployee()?.primary_store_name) {
            con tienda primaria
            <strong>{{ existingEmployee()?.primary_store_name }}</strong>.
          } @else {
            .
          }
        </p>
        <p class="text-sm text-text-secondary">
          ¿Confirmas asociarlo también a esta tienda? Los datos de nómina y
          contrato existentes se mantienen.
        </p>
      </div>

      <div slot="footer">
        <div
          class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border"
        >
          <app-button variant="outline" (clicked)="onAssociateCancel()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            (clicked)="onAssociateConfirm()"
            [disabled]="submitting()"
            [loading]="submitting()"
          >
            Asociar a esta tienda
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class EmployeeCreateComponent {
  readonly isOpen = model<boolean>(false);

  private payrollService = inject(PayrollService);
  private destroyRef = inject(DestroyRef);
  private actions$ = inject(Actions);

  employeeForm: FormGroup;
  loading$: Observable<boolean>;
  readonly submitting = signal(false);
  readonly availableUsers = signal<SelectorOption[]>([]);
  readonly associateConfirmOpen = signal<boolean>(false);
  readonly existingEmployee = signal<ExistingEmployeePayload | null>(null);
  private pendingDto: CreateEmployeeDto | null = null;
  private availableUsersData: AvailableUser[] = [];

  documentTypeOptions: SelectorOption[] = [
    { label: 'Cédula de Ciudadanía', value: 'CC' },
    { label: 'Cédula de Extranjería', value: 'CE' },
    { label: 'Pasaporte', value: 'PA' },
    { label: 'NIT', value: 'NIT' },
  ];

  contractTypeOptions: SelectorOption[] = [
    { label: 'Indefinido', value: 'indefinite' },
    { label: 'Termino Fijo', value: 'fixed_term' },
    { label: 'Prestación de Servicios', value: 'service' },
    { label: 'Aprendizaje', value: 'apprentice' },
    { label: 'Obra o labor', value: 'obra_labor' },
  ];

  salaryTypeOptions: SelectorOption[] = [
    { label: 'Ordinario', value: 'ordinary' },
    { label: 'Integral', value: 'integral' },
  ];

  genderOptions: SelectorOption[] = [
    { label: 'Masculino', value: 'male' },
    { label: 'Femenino', value: 'female' },
    { label: 'Otro', value: 'other' },
  ];

  paymentFrequencyOptions: SelectorOption[] = [
    { label: 'Mensual', value: 'monthly' },
    { label: 'Quincenal', value: 'biweekly' },
    { label: 'Semanal', value: 'weekly' },
  ];

  arlRiskLevelOptions: SelectorOption[] = [
    { label: 'Nivel I (0.522%)', value: 1 },
    { label: 'Nivel II (1.044%)', value: 2 },
    { label: 'Nivel III (2.436%)', value: 3 },
    { label: 'Nivel IV (4.350%)', value: 4 },
    { label: 'Nivel V (6.960%)', value: 5 },
  ];

  /** FV6 fix1: centros de costo de la tienda, por nombre (nunca id). */
  readonly costCenterOptions = signal<SelectorOption[]>([]);

  constructor(
    private fb: FormBuilder,
    private store: Store,
  ) {
    this.loading$ = this.store.select(selectEmployeesLoading);

    const today = toLocalDateString();

    this.employeeForm = this.fb.group({
      // User link
      user_id: [''],
      // Personal
      first_name: ['', [Validators.required, Validators.minLength(2)]],
      last_name: ['', [Validators.required, Validators.minLength(2)]],
      document_type: ['CC', [Validators.required]],
      document_number: ['', [Validators.required]],
      birth_date: [''],
      gender: [''],
      // Employment
      hire_date: [today, [Validators.required]],
      contract_end_date: [''],
      contract_type: ['indefinite', [Validators.required]],
      salary_type: ['ordinary'],
      position: [''],
      department: [''],
      cost_center_id: [null as number | null],
      // Compensation
      base_salary: [null, [Validators.required, Validators.min(1)]],
      payment_frequency: ['monthly', [Validators.required]],
      bank_name: [''],
      bank_account_number: [''],
      // Social Security
      health_provider: [''],
      pension_fund: [''],
      arl_risk_level: [1],
      severance_fund: [''],
      compensation_fund: [''],
    });

    this.loadAvailableUsers();
    this.loadCostCenters();

    this.employeeForm
      .get('user_id')!
      .valueChanges.pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((value) => {
        this.onUserSelected(value);
      });

    this.actions$
      .pipe(ofType(createEmployeeSuccess), takeUntilDestroyed(this.destroyRef))
      .subscribe(() => {
        this.submitting.set(false);
        this.pendingDto = null;
        this.existingEmployee.set(null);
        this.associateConfirmOpen.set(false);
        this.resetForm();
        this.onClose();
      });

    this.actions$
      .pipe(ofType(createEmployeeFailure), takeUntilDestroyed(this.destroyRef))
      .subscribe((action) => {
        this.submitting.set(false);

        if (
          action.errorCode === 'PAYROLL_ASSOCIATE_CONFIRM_001' &&
          action.existingEmployee &&
          action.pendingDto
        ) {
          this.existingEmployee.set(action.existingEmployee);
          this.pendingDto = action.pendingDto;
          this.associateConfirmOpen.set(true);
        }
      });
  }

  loadAvailableUsers(): void {
    this.payrollService
      .getAvailableUsers()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe((res) => {
        this.availableUsersData = res.data;
        this.availableUsers.set([
          { value: '', label: 'Sin vincular (datos manuales)' },
          ...res.data.map((user) => ({
            value: user.id,
            label: `${user.first_name} ${user.last_name} (${user.email})`,
          })),
        ]);
      });
  }

  onUserSelected(value: any): void {
    if (!value) return;
    const user = this.availableUsersData.find((u) => u.id === value);
    if (user) {
      this.employeeForm.patchValue({
        first_name: user.first_name,
        last_name: user.last_name,
        document_type: user.document_type || 'CC',
        document_number: user.document_number || '',
      });
    }
  }

  onSubmit() {
    if (this.employeeForm.invalid) {
      this.employeeForm.markAllAsTouched();
      return;
    }

    this.submitting.set(true);
    const formValue = this.employeeForm.value;

    const dto: CreateEmployeeDto = {
      first_name: formValue.first_name,
      last_name: formValue.last_name,
      document_type: formValue.document_type,
      document_number: formValue.document_number,
      birth_date: formValue.birth_date || undefined,
      gender: formValue.gender || undefined,
      hire_date: formValue.hire_date,
      contract_end_date: formValue.contract_end_date || undefined,
      contract_type: formValue.contract_type,
      salary_type: formValue.salary_type || undefined,
      position: formValue.position || undefined,
      department: formValue.department || undefined,
      cost_center_id: formValue.cost_center_id ? Number(formValue.cost_center_id) : undefined,
      base_salary: Number(formValue.base_salary),
      payment_frequency: formValue.payment_frequency,
      bank_name: formValue.bank_name || undefined,
      bank_account_number: formValue.bank_account_number || undefined,
      health_provider: formValue.health_provider || undefined,
      pension_fund: formValue.pension_fund || undefined,
      arl_risk_level: formValue.arl_risk_level
        ? Number(formValue.arl_risk_level)
        : undefined,
      severance_fund: formValue.severance_fund || undefined,
      compensation_fund: formValue.compensation_fund || undefined,
      user_id: formValue.user_id || undefined,
    };

    this.store.dispatch(createEmployee({ employee: dto }));
  }

  onAssociateConfirm() {
    if (!this.pendingDto) return;
    this.submitting.set(true);
    this.store.dispatch(
      createEmployee({
        employee: { ...this.pendingDto, associate_if_exists: true },
      }),
    );
  }

  onAssociateCancel() {
    this.associateConfirmOpen.set(false);
    this.existingEmployee.set(null);
    this.pendingDto = null;
  }

  private resetForm(): void {
    this.employeeForm.reset({
      document_type: 'CC',
      contract_type: 'indefinite',
      salary_type: 'ordinary',
      payment_frequency: 'monthly',
      cost_center_id: this.costCenterOptions().find((o) => o.label === 'Administrativo')?.value ?? null,
      hire_date: toLocalDateString(),
      arl_risk_level: 1,
    });
  }

  onClose() {
    this.isOpen.set(false);
  }

  /** FV6 fix1: centros activos de la tienda; el sembrado Administrativo por defecto. */
  private loadCostCenters(): void {
    this.payrollService
      .getCostCenters()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          const centers = res.data ?? [];
          this.costCenterOptions.set(
            centers.map((c) => ({ value: c.id, label: c.name, description: c.puc_group })),
          );
          const control = this.employeeForm.get('cost_center_id');
          if (control && control.value == null) {
            const fallback = centers.find((c) => c.code === 'ADM') ?? centers[0];
            if (fallback) control.setValue(fallback.id);
          }
        },
        error: () => this.costCenterOptions.set([]),
      });
  }

}
