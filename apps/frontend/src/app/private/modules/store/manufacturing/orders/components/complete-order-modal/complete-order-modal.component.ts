import {
  Component,
  computed,
  DestroyRef,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';

import {
  BadgeComponent,
  ButtonComponent,
  IconComponent,
  InputComponent,
  ModalComponent,
  ToastService,
  TooltipComponent,
} from '../../../../../../../shared/components/index';

import {
  CompleteManufacturingOrderDto,
  ManufacturingOrder,
} from '../../../interfaces';
import { ManufacturingOrdersService } from '../../../services';
import { formatProductionQty } from '../../../../restaurant-ops/production/components/production-day-supplies/production-day-supplies.util';

/**
 * Modal "Completar orden": registra la cantidad realmente producida (total o
 * parcial) y, opcionalmente, el lote del producto terminado.
 */
@Component({
  selector: 'app-complete-order-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    InputComponent,
    ButtonComponent,
    IconComponent,
    BadgeComponent,
    TooltipComponent,
  ],
  template: `
    <app-modal
      [(isOpen)]="isOpen"
      size="md"
      title="Completar orden de producción"
      [subtitle]="subtitle()"
    >
      <form [formGroup]="form" (ngSubmit)="submit()" class="space-y-4">
        <app-input
          type="number"
          formControlName="produced_qty"
          label="Cantidad producida"
          step="1"
          [min]="1"
          [required]="true"
          [helperText]="'Pendiente: ' + remaining()"
          tooltipText="Si produces menos, la orden queda parcialmente completada y podrás completar el resto después."
        />

        <div class="rounded-lg border border-[var(--color-border)] p-3 space-y-3">
          <div class="flex flex-wrap items-center gap-2">
            <p class="text-sm font-semibold text-text-primary">Lote del producto terminado</p>
            @if (lotRequired()) {
              <app-tooltip
                content="La planta exige lote: indica los datos del lote que ingresa"
                color="default"
                size="sm"
              >
                <span tabindex="0" data-testid="lot-requirement-pill">
                  <app-badge variant="warning" size="sm">Obligatorio</app-badge>
                </span>
              </app-tooltip>
            } @else {
              <app-tooltip
                content="Déjalo vacío si no manejas lotes"
                color="default"
                size="sm"
              >
                <span tabindex="0" data-testid="lot-requirement-pill">
                  <app-badge variant="neutral" size="sm" badgeStyle="outline">Opcional</app-badge>
                </span>
              </app-tooltip>
            }
          </div>
          <div class="grid grid-cols-1 md:grid-cols-3 gap-3">
            <app-input
              formControlName="batch_number"
              label="Número de lote"
              placeholder="Ej. L-2026-001"
            />
            <app-input
              type="date"
              formControlName="manufacturing_date"
              label="Fabricación"
            />
            <app-input
              type="date"
              formControlName="expiration_date"
              label="Vencimiento"
            />
          </div>
        </div>
      </form>

      <div slot="footer" class="flex flex-col-reverse md:flex-row md:justify-end gap-2">
        <app-button variant="outline" [disabled]="isSubmitting()" (clicked)="close()">
          Cancelar
        </app-button>
        <app-button
          variant="primary"
          [loading]="isSubmitting()"
          [disabled]="isSubmitting()"
          (clicked)="submit()"
        >
          <app-icon name="check" [size]="16" slot="icon" />
          Completar y registrar stock
        </app-button>
      </div>
    </app-modal>
  `,
})
export class CompleteOrderModalComponent {
  private readonly fb = inject(FormBuilder);
  private readonly ordersService = inject(ManufacturingOrdersService);
  private readonly toastService = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly isOpen = model<boolean>(false);
  readonly order = input.required<ManufacturingOrder>();
  readonly lotRequired = input<boolean>(false);

  /** Emite la orden actualizada tras completar. */
  readonly completed = output<ManufacturingOrder>();

  readonly isSubmitting = signal(false);

  /** What is left to produce, as a number rounded to 4 decimals (10 − 7.3 = 2.7): the form default reads it. */
  readonly remainingQty = computed(() => {
    const o = this.order();
    const left = Number(o.planned_qty) - Number(o.produced_qty ?? 0);
    return left > 0 ? Number(left.toFixed(4)) : 0;
  });

  /** The same amount for the helper text, in es-CO ("2,5"): never parse it back. */
  readonly remaining = computed(() => formatProductionQty(this.remainingQty()));

  readonly subtitle = computed(
    () =>
      `${this.order().order_number ?? `#${this.order().id}`} · ${this.order().product?.name ?? ''}`,
  );

  readonly form = this.fb.nonNullable.group({
    produced_qty: this.fb.nonNullable.control<number | null>(null, [
      Validators.required,
      Validators.min(1),
      // El stock se maneja en unidades enteras (unidad mínima).
      Validators.pattern(/^\d+$/),
    ]),
    batch_number: this.fb.nonNullable.control(''),
    manufacturing_date: this.fb.nonNullable.control(''),
    expiration_date: this.fb.nonNullable.control(''),
  });

  constructor() {
    // Al abrir, el valor por defecto es lo que falta por producir.
    effect(() => {
      if (!this.isOpen()) return;
      const remaining = this.remainingQty();
      untracked(() => {
        this.form.reset({
          produced_qty: remaining > 0 ? remaining : null,
          batch_number: '',
          manufacturing_date: '',
          expiration_date: '',
        });
      });
    });
  }

  close(): void {
    this.isOpen.set(false);
  }

  submit(): void {
    if (this.isSubmitting()) return;
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      this.toastService.error('Indica una cantidad producida mayor a 0');
      return;
    }
    const raw = this.form.getRawValue();
    const batch = {
      ...(raw.batch_number.trim() ? { batch_number: raw.batch_number.trim() } : {}),
      ...(raw.manufacturing_date ? { manufacturing_date: raw.manufacturing_date } : {}),
      ...(raw.expiration_date ? { expiration_date: raw.expiration_date } : {}),
    };
    if (this.lotRequired() && Object.keys(batch).length === 0) {
      this.toastService.error('La planta exige lote: completa los datos del lote');
      return;
    }
    const dto: CompleteManufacturingOrderDto = {
      produced_qty: Number(raw.produced_qty),
      ...(Object.keys(batch).length > 0 ? { batch } : {}),
    };

    this.isSubmitting.set(true);
    this.ordersService
      .complete(this.order().id, dto)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (updated) => {
          this.isSubmitting.set(false);
          this.toastService.success(
            updated.status === 'completed'
              ? 'Orden completada: insumos consumidos y producto terminado ingresado'
              : 'Producción parcial registrada: la orden sigue abierta',
          );
          this.isOpen.set(false);
          this.completed.emit(updated);
        },
        error: (error) => {
          this.isSubmitting.set(false);
          this.toastService.error(
            typeof error === 'string' ? error : 'Error al completar la orden',
          );
        },
      });
  }
}
