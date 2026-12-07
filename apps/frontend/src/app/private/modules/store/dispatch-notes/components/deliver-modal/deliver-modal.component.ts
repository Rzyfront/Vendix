import {
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

import { ReactiveFormsModule, FormGroup, FormBuilder, Validators } from '@angular/forms';
import {
  ModalComponent,
  ButtonComponent,
  InputComponent,
  TextareaComponent,
  IconComponent,
} from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { DispatchNote } from '../../interfaces/dispatch-note.interface';
import {
  isShippingDispatchNote,
  ROUTE_DRIVER_PREVAILS_HINT,
} from '../../utils/dispatch-shipping.util';
import { isActiveRouteStop } from '../../utils/active-route-stop.util';

/** Body of `POST /store/dispatch-notes/:id/deliver` built by this modal. */
export interface DeliverDispatchNotePayload {
  actual_delivery_date: string;
  notes?: string;
  courier_name?: string;
}

@Component({
  selector: 'app-deliver-modal',
  standalone: true,
  imports: [
    ReactiveFormsModule,
    ModalComponent,
    ButtonComponent,
    InputComponent,
    TextareaComponent,
    IconComponent
],
  template: `
    <app-modal
      [isOpen]="isOpen()"
      (isOpenChange)="isOpenChange.emit($event)"
      (cancel)="onClose()"
      title="Marcar como Entregada"
      size="md"
    >
      <!-- Header icon -->
      <div slot="header" class="flex items-center justify-center w-10 h-10 rounded-full bg-emerald-100">
        <app-icon name="truck" [size]="20" class="text-emerald-600"></app-icon>
      </div>

      <!-- Body -->
      <div class="space-y-5">
        <!-- Summary Card -->
        <div class="rounded-xl bg-[var(--color-background)] border border-[var(--color-border)] p-4 space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-[var(--fs-sm)] text-[var(--color-text-secondary)]">Remisión</span>
            <span class="text-[var(--fs-base)] font-[var(--fw-semibold)] text-[var(--color-text-primary)]">
              {{ dispatchNote().dispatch_number }}
            </span>
          </div>
          <div class="flex items-center justify-between">
            <span class="text-[var(--fs-sm)] text-[var(--color-text-secondary)]">Cliente</span>
            <span class="text-[var(--fs-sm)] text-[var(--color-text-primary)]">
              {{ dispatchNote().customer_name }}
            </span>
          </div>
          <div class="flex items-center justify-between">
            <span class="text-[var(--fs-sm)] text-[var(--color-text-secondary)]">Items</span>
            <span class="text-[var(--fs-sm)] text-[var(--color-text-primary)]">
              {{ dispatchNote().dispatch_note_items?.length || 0 }}
            </span>
          </div>
          <div class="flex items-center justify-between pt-2 border-t border-[var(--color-border)]">
            <span class="text-[var(--fs-sm)] font-[var(--fw-medium)] text-[var(--color-text-secondary)]">Total</span>
            <span class="text-[var(--fs-base)] font-[var(--fw-semibold)] text-[var(--color-text-primary)]">
              {{ formatCurrency(dispatchNote().grand_total) }}
            </span>
          </div>
        </div>

        <!-- Irreversible warning (delivering directly, without a route) -->
        @if (!hasActiveRoute()) {
          <div class="rounded-xl border border-amber-300 bg-amber-50 p-3 flex gap-2.5">
            <app-icon name="alert-triangle" [size]="18" class="text-amber-600 flex-shrink-0 mt-0.5"></app-icon>
            <div class="space-y-1">
              <p class="text-[var(--fs-sm)] font-[var(--fw-semibold)] text-amber-800">
                Esta acción no se puede deshacer
              </p>
              <p class="text-[var(--fs-xs)] text-amber-700 leading-snug">
                Vas a entregar esta remisión directamente, sin ruta. La mercancía sale de
                bodega: se descuenta el stock y se registra el costo de venta (COGS).
              </p>
            </div>
          </div>
        }

        <!-- Form -->
        <form [formGroup]="form" class="space-y-4">
          <app-input
            label="Fecha de entrega"
            type="date"
            formControlName="actual_delivery_date"
            [control]="form.get('actual_delivery_date')"
          ></app-input>

          @if (isShipping()) {
            <app-input
              label="Domiciliario (opcional)"
              formControlName="courier_name"
              placeholder="Ej. Juan Pérez"
              [control]="form.get('courier_name')"
              [maxlength]="255"
              [helperText]="courierHint()"
            ></app-input>
          }

          <app-textarea
            label="Notas de entrega"
            formControlName="notes"
            placeholder="Notas de entrega, observaciones del despacho..."
            [rows]="3"
          ></app-textarea>
        </form>

        <!-- Info text -->
        <p class="text-[var(--fs-xs)] text-[var(--color-text-secondary)] flex items-center gap-1.5">
          <app-icon name="user" [size]="14" class="text-[var(--color-text-muted)]"></app-icon>
          La entrega será registrada a nombre del usuario actual.
        </p>
      </div>

      <!-- Footer -->
      <div slot="footer">
        <div class="flex items-center justify-end gap-3">
          <app-button variant="outline" (clicked)="onClose()">
            Cancelar
          </app-button>
          <app-button
            variant="primary"
            iconName="truck"
            (clicked)="onConfirm()"
          >
            Confirmar Entrega
          </app-button>
        </div>
      </div>
    </app-modal>
  `,
})
export class DeliverModalComponent {
  private fb = inject(FormBuilder);
  private currencyService = inject(CurrencyFormatService);

  readonly isOpen = input<boolean>(false);
  readonly isOpenChange = output<boolean>();
  readonly dispatchNote = input.required<DispatchNote>();
  readonly delivered = output<DeliverDispatchNotePayload>();

  /**
   * True when the remisión is currently assigned to a dispatch route (a stop
   * whose status is not `released` and that carries a route). When false, the
   * delivery happens directly from the remisión and is irreversible, so the
   * modal surfaces an amber warning.
   */
  readonly hasActiveRoute = computed<boolean>(() =>
    (this.dispatchNote().dispatch_route_stops ?? []).some(
      (s) => isActiveRouteStop(s) && !!s.route,
    ),
  );

  /**
   * QUI-1023: with a route, the route driver is who the reports credit
   * (ADR-01); the free-text courier only applies to direct deliveries.
   */
  readonly courierHint = computed<string>(() =>
    this.hasActiveRoute()
      ? ROUTE_DRIVER_PREVAILS_HINT
      : 'Quién lleva el despacho. Se imprime en el tiquete y en la remisión.',
  );

  /**
   * QUI-1023 (34B): the courier field only exists for shipment remisiones
   * (envío/domicilio). Pickup or no-shipping remisiones deliver as before.
   */
  readonly isShipping = computed<boolean>(() =>
    isShippingDispatchNote(this.dispatchNote()),
  );

  form: FormGroup = this.fb.group({
    actual_delivery_date: [this.getTodayDate()],
    notes: [''],
    courier_name: ['', [Validators.maxLength(255)]],
  });

  private getTodayDate(): string {
    const now = new Date();
    const year = now.getFullYear();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  formatCurrency(value: any): string {
    return this.currencyService.format(Number(value) || 0);
  }

  onConfirm(): void {
    const { actual_delivery_date, notes, courier_name } = this.form.value;
    const payload: DeliverDispatchNotePayload = {
      actual_delivery_date,
    };
    if (notes?.trim()) {
      payload.notes = notes.trim();
    }
    // QUI-1023: empty courier = not sent (the backend keeps whatever it had);
    // never sent for a remisión that is not a shipment.
    const courier = (courier_name ?? '').trim();
    if (courier && this.isShipping()) {
      payload.courier_name = courier;
    }
    this.delivered.emit(payload);
  }

  onClose(): void {
    this.form.reset({
      actual_delivery_date: this.getTodayDate(),
      notes: '',
      courier_name: '',
    });
    this.isOpenChange.emit(false);
  }
}
