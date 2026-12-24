import {
  Component,
  input,
  output,
  DestroyRef,
  inject,
  signal,
  computed,
} from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { startWith } from 'rxjs/operators';

import {
  FormControl,
  FormGroup,
  Validators,
  ReactiveFormsModule,
} from '@angular/forms';

import { PayrollService } from '../../../services/payroll.service';
import {
  Employee,
  CreateSettlementDto,
} from '../../../interfaces/payroll.interface';
import {
  isPresentableApiMessage,
  parseApiError,
} from '../../../../../../../core/utils/parse-api-error';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';

interface SettlementFormControls {
  employee_id: FormControl<number | null>;
  termination_date: FormControl<string>;
  termination_reason: FormControl<string>;
  pending_salary_days: FormControl<number | null>;
  vacation_days_taken: FormControl<number | null>;
  notes: FormControl<string>;
}

@Component({
  selector: 'app-settlement-create',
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
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      title="Nueva Liquidación"
      size="md"
    >
      <div class="p-4">
        <form [formGroup]="form" (ngSubmit)="onSubmit()" class="space-y-4">
          <app-selector
            label="Empleado"
            formControlName="employee_id"
            [options]="employeeOptions()"
            [required]="true"
            placeholder="Seleccionar empleado..."
          ></app-selector>

          <app-input
            label="Fecha de Terminación"
            type="date"
            formControlName="termination_date"
            [control]="form.get('termination_date')"
            [required]="true"
          ></app-input>

          <app-selector
            label="Motivo de Terminación"
            formControlName="termination_reason"
            [options]="reasonOptions"
            [required]="true"
          ></app-selector>

          <app-input
            label="Días de Salario Pendiente"
            type="number"
            [min]="0"
            formControlName="pending_salary_days"
            [control]="form.get('pending_salary_days')"
            placeholder="Opcional"
          ></app-input>

          <app-input
            label="Días de Vacaciones ya Disfrutados"
            type="number"
            [min]="0"
            formControlName="vacation_days_taken"
            [control]="form.get('vacation_days_taken')"
            placeholder="Opcional"
            helperText="Días hábiles disfrutados o pagados en todo el contrato. Si lo dejas vacío, se restan los registrados en la nómina de Vendix."
          ></app-input>

          <div>
            <label class="block text-sm font-medium text-text-primary mb-1"
              >Notas</label
            >
            <textarea
              formControlName="notes"
              rows="3"
              class="w-full rounded-lg border border-border bg-[var(--color-surface)] px-3 py-2 text-sm
                     text-text-primary placeholder-text-secondary focus:border-primary-600
                     focus:outline-none focus:ring-1 focus:ring-primary-600 resize-none"
              placeholder="Observaciones opcionales..."
            ></textarea>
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
            [disabled]="!formValid() || submitting()"
            [loading]="submitting()"
          >
            Crear Liquidación
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class SettlementCreateComponent {
  isOpen = input(false);
  isOpenChange = output<boolean>();
  created = output<void>();

  private payrollService = inject(PayrollService);
  private toastService = inject(ToastService);
  private destroyRef = inject(DestroyRef);
  readonly submitting = signal(false);
  readonly employeeOptions = signal<SelectorOption[]>([]);

  readonly reasonOptions: SelectorOption[] = [
    { label: 'Renuncia Voluntaria', value: 'voluntary_resignation' },
    { label: 'Despido con Justa Causa', value: 'just_cause' },
    { label: 'Despido sin Justa Causa', value: 'without_just_cause' },
    { label: 'Mutuo Acuerdo', value: 'mutual_agreement' },
    { label: 'Vencimiento Contrato', value: 'contract_expiry' },
    { label: 'Jubilación', value: 'retirement' },
    { label: 'Muerte del Trabajador', value: 'death' },
  ];

  readonly form = new FormGroup<SettlementFormControls>({
    employee_id: new FormControl<number | null>(null, [Validators.required]),
    termination_date: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required],
    }),
    termination_reason: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required],
    }),
    pending_salary_days: new FormControl<number | null>(null, [
      Validators.min(0),
    ]),
    vacation_days_taken: new FormControl<number | null>(null, [
      Validators.min(0),
    ]),
    notes: new FormControl('', { nonNullable: true }),
  });

  /** Estado del form puenteado a signal (form.status no es reactivo en computed). */
  private readonly formStatus = toSignal(
    this.form.statusChanges.pipe(startWith(this.form.status)),
    { initialValue: this.form.status },
  );
  readonly formValid = computed(() => this.formStatus() === 'VALID');

  constructor() {
    this.loadEmployees();

    this.destroyRef.onDestroy(() => {});
  }

  private loadEmployees(): void {
    this.payrollService
      .getEmployees({ status: 'active', limit: 500 })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          this.employeeOptions.set(
            (res.data || []).map((emp: Employee) => ({
              label: `${emp.first_name} ${emp.last_name} (${emp.document_number})`,
              value: emp.id,
            })),
          );
        },
      });
  }

  onSubmit(): void {
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }

    this.submitting.set(true);
    const val = this.form.getRawValue();

    const dto: CreateSettlementDto = {
      employee_id: Number(val.employee_id),
      termination_date: val.termination_date,
      termination_reason: val.termination_reason,
      notes: val.notes || undefined,
      pending_salary_days: val.pending_salary_days ?? undefined,
      vacation_days_taken: this.optionalNumber(val.vacation_days_taken),
    };

    this.payrollService
      .createSettlement(dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.toastService.show({
            variant: 'success',
            description: 'Liquidación creada y calculada',
          });
          this.submitting.set(false);
          this.form.reset();
          this.created.emit();
          this.onClose();
        },
        error: (error: unknown) => {
          const { devMessage, userMessage } = parseApiError(error);
          this.toastService.show({
            variant: 'error',
            description: isPresentableApiMessage(devMessage)
              ? userMessage
              : 'Error al crear la liquidación',
          });
          this.submitting.set(false);
        },
      });
  }

  /** El input numérico entrega texto y deja '' al borrarlo: eso es «sin dato», no cero. */
  private optionalNumber(value: number | string | null): number | undefined {
    return value === null || value === '' ? undefined : Number(value);
  }

  onClose(): void {
    this.isOpenChange.emit(false);
  }
}
