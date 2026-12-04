import { Component, computed, inject, input, model, output } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';

import {
  ButtonComponent,
  InputComponent,
  ModalComponent,
  SelectorComponent,
  type SelectorOption,
} from '../../../../../shared/components/index';
import { toLocalDateString } from '../../../../../shared/utils/date.util';
import type { OrgPayrollRunCreate } from '../services/org-payroll-ops.service';

/**
 * F7b · F7-R12: new payroll run. In ORGANIZATION mode the run is the
 * organization's (one per period): no store is asked. In STORE mode the run
 * belongs to one establishment, which is required.
 */
@Component({
  selector: 'app-org-payroll-run-create-modal',
  standalone: true,
  imports: [ReactiveFormsModule, ModalComponent, ButtonComponent, InputComponent, SelectorComponent],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpen.set($event)"
      (cancel)="onClose()"
      title="Nueva nómina"
      size="md"
    >
      <div class="p-4">
        <form [formGroup]="form" (ngSubmit)="submit()" class="space-y-4">
          @if (requiresStore()) {
            <app-selector
              label="Establecimiento"
              formControlName="store_id"
              [options]="storeOptions()"
              placeholder="Elige el establecimiento de la nómina"
              [required]="true"
            ></app-selector>
          } @else {
            <p class="text-sm text-text-secondary">
              Es la nómina de toda la organización: incluye a todos los empleados activos,
              cada uno en su tienda principal.
            </p>
          }
          <app-selector label="Frecuencia" formControlName="frequency" [options]="frequencies" [required]="true"></app-selector>
          <div class="grid grid-cols-1 gap-4 md:grid-cols-2">
            <app-input label="Inicio del periodo" type="date" formControlName="period_start" [control]="form.controls.period_start" [required]="true"></app-input>
            <app-input label="Fin del periodo" type="date" formControlName="period_end" [control]="form.controls.period_end" [required]="true"></app-input>
          </div>
          <app-input label="Fecha de pago" type="date" formControlName="payment_date" [control]="form.controls.payment_date"></app-input>
        </form>
      </div>
      <div slot="footer">
        <div class="flex items-center justify-end gap-3 p-3 bg-[var(--color-surface-secondary)] rounded-b-xl border-t border-border">
          <app-button variant="outline" (clicked)="onClose()">Cancelar</app-button>
          <app-button variant="primary" (clicked)="submit()" [disabled]="submitting()" [loading]="submitting()">
            Crear nómina
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class OrgPayrollRunCreateModalComponent {
  private readonly fb = inject(FormBuilder);

  readonly isOpen = model<boolean>(false);
  /** fiscal_scope STORE: the run needs its establishment. */
  readonly requiresStore = input(false);
  readonly stores = input<ReadonlyArray<{ id: number; name: string }>>([]);
  readonly submitting = input(false);
  readonly save = output<OrgPayrollRunCreate>();

  readonly storeOptions = computed<SelectorOption[]>(() =>
    this.stores().map((store) => ({ value: store.id, label: store.name })),
  );
  readonly frequencies: SelectorOption[] = [
    { label: 'Mensual', value: 'monthly' },
    { label: 'Quincenal', value: 'biweekly' },
    { label: 'Semanal', value: 'weekly' },
  ];

  readonly form = this.fb.group({
    store_id: this.fb.control<number | null>(null),
    frequency: this.fb.nonNullable.control('monthly', Validators.required),
    period_start: this.fb.nonNullable.control(this.monthEdge(0), Validators.required),
    period_end: this.fb.nonNullable.control(this.monthEdge(1), Validators.required),
    payment_date: this.fb.nonNullable.control(''),
  });

  private monthEdge(next: 0 | 1): string {
    const today = new Date();
    return toLocalDateString(
      next === 0
        ? new Date(today.getFullYear(), today.getMonth(), 1)
        : new Date(today.getFullYear(), today.getMonth() + 1, 0),
    );
  }

  submit(): void {
    const value = this.form.getRawValue();
    if (this.form.invalid || (this.requiresStore() && !value.store_id)) {
      this.form.markAllAsTouched();
      return;
    }
    this.save.emit({
      frequency: value.frequency,
      period_start: value.period_start,
      period_end: value.period_end,
      ...(value.payment_date && { payment_date: value.payment_date }),
      ...(this.requiresStore() && value.store_id && { store_id: Number(value.store_id) }),
    });
  }

  onClose(): void {
    this.isOpen.set(false);
  }
}
