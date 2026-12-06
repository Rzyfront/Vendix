import { Component, computed, input, output, signal } from '@angular/core';
import { CurrencyPipe } from '../../pipes/currency/currency.pipe';
import { IconComponent } from '../icon/icon.component';
import { readBookingPriceEdit, type BookingPriceEdit } from '../../utils/booking-price-edit.util';

/**
 * QUI-1165 — «Editar precio» of a booking made from the agenda: the same edit the POS cart
 * line offers (final price + optional audit reason). The host shows it only when
 * `canOverrideBookingPrice` allows it; the server checks the rule again.
 */
@Component({
  selector: 'app-booking-price-edit',
  standalone: true,
  imports: [CurrencyPipe, IconComponent],
  template: `
    <div class="space-y-1.5 text-xs" data-testid="booking-price-edit">
      @if (!editing()) {
        <div class="flex items-center justify-between gap-2">
          <span class="text-text-secondary">{{ edit() ? 'Precio editado' : 'Precio' }}</span>
          <span class="font-extrabold text-text-primary" data-testid="booking-price-value">{{ shownPrice() | currency }}</span>
        </div>
        @if (edit()?.price_override_reason; as reason) {
          <p class="text-[11px] text-text-secondary">Motivo: {{ reason }}</p>
        }
        <div class="flex flex-wrap items-center gap-3">
          <button
            type="button"
            class="inline-flex items-center gap-1 text-[11px] font-semibold text-primary hover:underline"
            data-testid="booking-price-edit-open"
            (click)="start()"
          >
            <app-icon name="pencil" [size]="12"></app-icon>
            Editar precio
          </button>
          @if (edit()) {
            <button
              type="button"
              class="inline-flex items-center gap-1 text-[11px] font-semibold text-text-secondary hover:underline"
              data-testid="booking-price-edit-reset"
              (click)="reset()"
            >
              <app-icon name="rotate-ccw" [size]="12"></app-icon>
              Quitar edición
            </button>
          }
        </div>
      } @else {
        <label class="block text-[11px] font-semibold text-text-secondary">
          Precio final
          <input
            type="number"
            min="0"
            step="0.01"
            inputmode="decimal"
            data-testid="booking-price-edit-input"
            class="mt-1 w-full px-3 py-1.5 rounded-xl border border-border bg-surface text-xs focus:outline-none focus:ring-2 focus:ring-primary"
            [value]="draftPrice()"
            (input)="draftPrice.set(valueOf($event))"
          />
        </label>
        <label class="block text-[11px] font-semibold text-text-secondary">
          Motivo del cambio (opcional)
          <input
            type="text"
            maxlength="500"
            placeholder="Ej. precio negociado con el cliente"
            data-testid="booking-price-edit-reason"
            class="mt-1 w-full px-3 py-1.5 rounded-xl border border-border bg-surface text-xs focus:outline-none focus:ring-2 focus:ring-primary"
            [value]="draftReason()"
            (input)="draftReason.set(valueOf($event))"
          />
        </label>
        @if (error(); as message) {
          <p class="text-[11px] text-red-600" data-testid="booking-price-edit-error">{{ message }}</p>
        }
        <div class="flex items-center justify-end gap-3">
          <button
            type="button"
            class="text-[11px] font-semibold text-text-secondary hover:underline"
            (click)="cancel()"
          >
            Cancelar
          </button>
          <button
            type="button"
            class="inline-flex items-center gap-1 text-[11px] font-semibold text-primary hover:underline"
            data-testid="booking-price-edit-apply"
            (click)="apply()"
          >
            <app-icon name="check" [size]="12"></app-icon>
            Aplicar
          </button>
        </div>
      }
    </div>
  `,
})
export class BookingPriceEditComponent {
  /** Price the booking charges without an edit (taxes included): quote or catalog. */
  readonly price = input.required<number>();
  /** Current edit, owned by the host; null charges `price`. */
  readonly edit = input<BookingPriceEdit | null>(null);
  readonly editChange = output<BookingPriceEdit | null>();

  readonly editing = signal(false);
  readonly draftPrice = signal('');
  readonly draftReason = signal('');
  readonly error = signal<string | null>(null);

  readonly shownPrice = computed(() => this.edit()?.final_unit_price ?? this.price());

  start(): void {
    this.draftPrice.set(String(this.shownPrice()));
    this.draftReason.set(this.edit()?.price_override_reason ?? '');
    this.error.set(null);
    this.editing.set(true);
  }

  cancel(): void {
    this.error.set(null);
    this.editing.set(false);
  }

  apply(): void {
    const result = readBookingPriceEdit(this.draftPrice(), this.draftReason(), this.price());
    if (!result.ok) {
      this.error.set(result.error);
      return;
    }
    this.error.set(null);
    this.editing.set(false);
    this.editChange.emit(result.edit);
  }

  reset(): void {
    this.editChange.emit(null);
  }

  valueOf(event: Event): string {
    return (event.target as HTMLInputElement | null)?.value ?? '';
  }
}
