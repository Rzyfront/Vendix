import { Component, DestroyRef, computed, inject, signal } from '@angular/core';
import { takeUntilDestroyed, toSignal } from '@angular/core/rxjs-interop';
import { FormControl, FormGroup, ReactiveFormsModule, Validators } from '@angular/forms';
import { finalize, startWith } from 'rxjs/operators';

import { PayrollService } from '../../../services/payroll.service';
import {
  CostCenter,
  CostCenterKind,
  CostCenterPayload,
} from '../../../interfaces/payroll.interface';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { IconComponent } from '../../../../../../../shared/components/icon/icon.component';
import { InputComponent } from '../../../../../../../shared/components/input/input.component';
import { ButtonComponent } from '../../../../../../../shared/components/button/button.component';
import { ModalComponent } from '../../../../../../../shared/components/modal/modal.component';
import {
  SelectorComponent,
  SelectorOption,
} from '../../../../../../../shared/components/selector/selector.component';

/** Textos de la tarjeta, en un solo lugar. Nunca muestran ids (DT-68). */
export const COST_CENTER_LABELS = {
  title: 'Centros de costo',
  hint: 'Clasifican la nómina y los asientos. El grupo define a qué cuenta va la nómina de sus empleados.',
  add: 'Nuevo centro de costo',
  edit: 'Editar',
  deactivate: 'Desactivar',
  activate: 'Activar',
  code: 'Código',
  code_placeholder: 'Ej. BOD',
  name: 'Nombre',
  name_placeholder: 'Ej. Bodega',
  kind: 'Grupo de la nómina',
  employees: (n: number) => (n === 1 ? '1 empleado activo' : `${n} empleados activos`),
  inactive: 'Inactivo',
  empty: 'Aún no hay centros de costo.',
  error: 'No se pudieron cargar los centros de costo',
  save: 'Guardar',
  cancel: 'Cancelar',
  created: 'Centro de costo creado',
  updated: 'Centro de costo actualizado',
  in_use: 'Tiene empleados activos: pásalos a otro centro de costo antes de desactivarlo.',
} as const;

export const COST_CENTER_KIND_OPTIONS: SelectorOption[] = [
  { value: 'administrative', label: 'Administrativo (51 · gastos de administración)' },
  { value: 'sales', label: 'Ventas (52 · gastos de ventas)' },
  { value: 'operational', label: 'Operativo (72 · costo de producción)' },
];

interface CostCenterFormControls {
  code: FormControl<string>;
  name: FormControl<string>;
  kind: FormControl<CostCenterKind>;
}

/**
 * FV6 fix1 (P-FV6.1 = A): administración de los centros de costo de la
 * tienda dentro de Nómina > Configuración. Crear y editar (código, nombre y
 * grupo); un centro no se borra: se desactiva, y no se puede desactivar si
 * tiene empleados activos. Cada cambio queda auditado en el backend.
 */
@Component({
  selector: 'vendix-cost-centers-card',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    IconComponent,
    InputComponent,
    ButtonComponent,
    ModalComponent,
    SelectorComponent,
  ],
  template: `
    <section class="rounded-xl overflow-hidden mt-4 border border-border bg-[var(--color-surface)] shadow-[0_2px_8px_rgba(0,0,0,0.07)]" data-testid="cost-centers-card">
      <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-3 md:px-5 md:py-4 border-b border-border">
        <div class="flex items-center gap-2.5">
          <div class="w-9 h-9 rounded-[10px] flex items-center justify-center flex-shrink-0 bg-[var(--color-primary-light)] text-[var(--color-primary)]">
            <app-icon name="layers" [size]="18" />
          </div>
          <div>
            <h3 class="text-sm font-semibold text-text-primary">{{ labels.title }}</h3>
            <p class="text-xs text-text-secondary">{{ labels.hint }}</p>
          </div>
        </div>
        <app-button variant="outline" size="sm" data-testid="cost-center-add" (clicked)="openCreate()">
          <app-icon name="plus" [size]="14" slot="icon"></app-icon>
          {{ labels.add }}
        </app-button>
      </div>

      <div class="p-3 md:p-4">
        @if (loading()) {
          <div class="flex justify-center py-6">
            <div class="w-5 h-5 border-2 border-primary-600 border-t-transparent rounded-full animate-spin"></div>
          </div>
        } @else if (loadError()) {
          <p class="text-sm text-error py-4 text-center">{{ loadError() }}</p>
        } @else if (centers().length === 0) {
          <p class="text-sm text-text-secondary py-4 text-center">{{ labels.empty }}</p>
        } @else {
          <ul class="divide-y divide-border">
            @for (center of centers(); track center.id) {
              <li class="flex flex-wrap items-center justify-between gap-2 py-2.5" data-testid="cost-center-row">
                <div class="min-w-0">
                  <div class="flex items-center gap-2">
                    <span class="font-mono text-xs text-text-secondary">{{ center.code }}</span>
                    <span class="text-sm font-medium text-text-primary">{{ center.name }}</span>
                    @if (!center.is_active) {
                      <span class="rounded bg-[var(--color-surface-secondary)] px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-text-muted">
                        {{ labels.inactive }}
                      </span>
                    }
                  </div>
                  <p class="text-xs text-text-secondary">
                    {{ center.puc_group }} · {{ labels.employees(center.active_employees) }}
                  </p>
                </div>
                <div class="flex items-center gap-1.5">
                  <app-button variant="ghost" size="sm" (clicked)="openEdit(center)">
                    <app-icon name="pencil" [size]="14" slot="icon"></app-icon>
                    {{ labels.edit }}
                  </app-button>
                  <app-button
                    variant="ghost"
                    size="sm"
                    [disabled]="saving() || (center.is_active && center.active_employees > 0)"
                    [title]="center.is_active && center.active_employees > 0 ? labels.in_use : ''"
                    (clicked)="toggleActive(center)"
                  >
                    <app-icon name="power" [size]="14" slot="icon"></app-icon>
                    {{ center.is_active ? labels.deactivate : labels.activate }}
                  </app-button>
                </div>
              </li>
            }
          </ul>
        }
      </div>
    </section>

    <app-modal
      [(isOpen)]="modalOpen"
      [title]="editing() ? labels.edit + ' · ' + editing()!.name : labels.add"
      size="sm"
    >
      <form [formGroup]="form" class="flex flex-col gap-3" (ngSubmit)="save()">
        <app-input
          [label]="labels.code"
          formControlName="code"
          [control]="form.controls.code"
          [placeholder]="labels.code_placeholder"
          [maxlength]="20"
          [required]="true"
        ></app-input>
        <app-input
          [label]="labels.name"
          formControlName="name"
          [control]="form.controls.name"
          [placeholder]="labels.name_placeholder"
          [maxlength]="100"
          [required]="true"
        ></app-input>
        <app-selector
          [label]="labels.kind"
          formControlName="kind"
          [options]="kindOptions"
        ></app-selector>
      </form>
      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" size="sm" (clicked)="modalOpen.set(false)">{{ labels.cancel }}</app-button>
        <app-button
          variant="primary"
          size="sm"
          data-testid="cost-center-save"
          [disabled]="!canSave()"
          [loading]="saving()"
          (clicked)="save()"
        >
          {{ labels.save }}
        </app-button>
      </div>
    </app-modal>
  `,
})
export class CostCentersCardComponent {
  private readonly payroll = inject(PayrollService);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  protected readonly labels = COST_CENTER_LABELS;
  protected readonly kindOptions = COST_CENTER_KIND_OPTIONS;

  readonly centers = signal<CostCenter[]>([]);
  readonly loading = signal(false);
  readonly loadError = signal<string | null>(null);
  readonly saving = signal(false);
  readonly modalOpen = signal(false);
  readonly editing = signal<CostCenter | null>(null);

  readonly form = new FormGroup<CostCenterFormControls>({
    code: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required, Validators.maxLength(20), Validators.pattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/)],
    }),
    name: new FormControl('', {
      nonNullable: true,
      validators: [Validators.required, Validators.minLength(2), Validators.maxLength(100)],
    }),
    kind: new FormControl<CostCenterKind>('administrative', { nonNullable: true }),
  });

  private readonly formStatus = toSignal(
    this.form.statusChanges.pipe(startWith(this.form.status)),
    { initialValue: this.form.status },
  );
  readonly canSave = computed(() => this.formStatus() === 'VALID' && !this.saving());

  constructor() {
    this.load();
  }

  load(): void {
    this.loading.set(true);
    this.loadError.set(null);
    this.payroll
      .getCostCenters(true)
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.loading.set(false)),
      )
      .subscribe({
        next: (res) => this.centers.set(res.data ?? []),
        error: (err) => this.loadError.set(err?.error?.message || this.labels.error),
      });
  }

  openCreate(): void {
    this.editing.set(null);
    this.form.reset({ code: '', name: '', kind: 'administrative' });
    this.modalOpen.set(true);
  }

  openEdit(center: CostCenter): void {
    this.editing.set(center);
    this.form.reset({ code: center.code, name: center.name, kind: center.kind });
    this.modalOpen.set(true);
  }

  save(): void {
    if (!this.canSave()) return;
    const value = this.form.getRawValue();
    const payload: CostCenterPayload = {
      code: value.code.trim().toUpperCase(),
      name: value.name.trim(),
      kind: value.kind,
    };
    const current = this.editing();
    const request = current
      ? this.payroll.updateCostCenter(current.id, payload)
      : this.payroll.createCostCenter(payload);
    this.persist(request, current ? this.labels.updated : this.labels.created, () =>
      this.modalOpen.set(false),
    );
  }

  toggleActive(center: CostCenter): void {
    if (center.is_active && center.active_employees > 0) {
      this.toast.error(this.labels.in_use);
      return;
    }
    this.persist(
      this.payroll.updateCostCenter(center.id, { is_active: !center.is_active }),
      this.labels.updated,
    );
  }

  private persist(
    request: ReturnType<PayrollService['updateCostCenter']>,
    message: string,
    done?: () => void,
  ): void {
    this.saving.set(true);
    request
      .pipe(
        takeUntilDestroyed(this.destroyRef),
        finalize(() => this.saving.set(false)),
      )
      .subscribe({
        next: () => {
          this.toast.success(message);
          done?.();
          this.load();
        },
        error: (err) => this.toast.error(err?.error?.message || this.labels.error),
      });
  }
}
