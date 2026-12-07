import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  ButtonComponent,
  IconComponent,
  ModalComponent,
  SpinnerComponent,
  ToastService,
} from '../../../../../../shared/components';
import { extractApiErrorMessage } from '../../../../../../core/utils/api-error-handler';
import { StoreSettingsFacade } from '../../../../../../core/store/store-settings/store-settings.facade';
import { storeToday } from '../../../../../../shared/utils/date.util';
import { ScheduledOrdersApiService } from '../../services/scheduled-orders-api.service';
import { FulfillmentDay, FulfillmentSlot } from '../../interfaces/scheduled-order.interface';
import { addDays, dayMonth, weekdayShort } from '../../utils/ymd.util';

/** Hard cap of the availability range the backend accepts. */
const MAX_RANGE_DAYS = 62;
const NOTES_MAX = 500;

/**
 * QUI-1012 — «Programar entrega» from the order detail for a sale made without
 * a schedule. Same rules as the POS picker: the store's days, slots, lead time
 * and capacity come from `availability`, and the server re-validates the slot
 * under the store lock when saving. The delivery type follows the order's
 * shipping method (pickup or home delivery), as in the POS.
 */
@Component({
  selector: 'app-schedule-existing-order-modal',
  standalone: true,
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ModalComponent, ButtonComponent, SpinnerComponent, IconComponent],
  template: `
    <app-modal
      [isOpen]="true"
      (isOpenChange)="!$event && closed.emit()"
      [title]="'Programar entrega · ' + orderNumber()"
      subtitle="Elige el día y la franja de entrega"
      size="md"
      [fullScreenOnMobile]="true"
    >
      @if (loading()) {
        <div class="flex justify-center py-10"><app-spinner /></div>
      } @else {
        <div class="flex flex-col gap-4">
          <div
            class="flex items-center gap-2 rounded-lg border border-border bg-surface-secondary px-3 py-2 text-sm text-text-primary"
            data-testid="schedule-existing-fulfillment-type"
          >
            <app-icon [name]="isHomeDelivery() ? 'truck' : 'store'" [size]="16" class="shrink-0 text-primary" />
            <span>{{ isHomeDelivery() ? 'Entrega a domicilio' : 'Recoge en la tienda' }}</span>
          </div>

          @if (saleClosed()) {
            <div
              class="flex items-start gap-2 rounded-lg border border-border bg-surface-secondary px-3 py-2 text-sm text-text-secondary"
              data-testid="schedule-existing-closed-notice"
            >
              <app-icon name="info" [size]="16" class="mt-0.5 shrink-0 text-primary" />
              <span>
                La venta ya está cobrada y cerrada: al programarla se reabre y se finaliza al
                entregarla, con «Finalizar». El pago no cambia. Lo ya descontado del inventario
                queda apartado y no se vuelve a descontar ni a costear; un preparado aún sin
                descontar se descuenta al iniciar su producción.
              </span>
            </div>
          }

          @if (kitchenActive()) {
            <div
              class="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-text-primary"
              data-testid="schedule-existing-kitchen-notice"
            >
              <app-icon name="alert-triangle" [size]="16" class="mt-0.5 shrink-0 text-warning" />
              <span>
                Hay platos de esta orden en la pantalla de cocina. Programar no los retira: avisa a
                cocina si deben prepararse para la nueva fecha.
              </span>
            </div>
          }

          @if (!days().length) {
            <p class="text-sm text-text-secondary">No hay días disponibles para programar.</p>
          }

          <div class="flex gap-2 overflow-x-auto pb-1" role="listbox" aria-label="Día">
            @for (day of days(); track day.date) {
              <button
                type="button"
                role="option"
                class="flex min-w-16 flex-col items-center rounded-xl border px-3 py-2 text-xs font-semibold"
                [class]="pickClass(day.date === selectedDate(), !hasFreeSlot(day))"
                [attr.aria-selected]="day.date === selectedDate()"
                (click)="selectDate(day.date)"
              >
                <span class="capitalize">{{ weekday(day.date) }}</span>
                <span class="text-sm font-bold">{{ dayLabel(day.date) }}</span>
              </button>
            }
          </div>

          @if (selectedDay(); as day) {
            @if (day.blocked_reason) {
              <p class="text-sm text-text-secondary">
                Día cerrado{{ day.exception_reason ? ': ' + day.exception_reason : '' }}.
              </p>
            } @else if (!day.slots.length) {
              <p class="text-sm text-text-secondary">No hay franjas configuradas este día.</p>
            } @else {
              <div class="grid grid-cols-2 gap-2 sm:grid-cols-3">
                @for (slot of day.slots; track slot.start) {
                  <button
                    type="button"
                    class="rounded-xl border px-3 py-2 text-sm font-semibold disabled:cursor-not-allowed disabled:opacity-40"
                    [class]="pickClass(slot.start === selectedSlot()?.start, false)"
                    [disabled]="!slot.available"
                    [attr.aria-pressed]="slot.start === selectedSlot()?.start"
                    (click)="selectedSlot.set(slot)"
                  >
                    {{ slot.local_start }}–{{ slot.local_end }}
                    <span class="block text-xs font-normal text-text-secondary">
                      {{ slotHint(slot) }}
                    </span>
                  </button>
                }
              </div>
            }
          }

          <label class="flex flex-col gap-1 text-sm font-medium text-text-primary">
            Nota de la entrega (opcional)
            <textarea
              class="min-h-20 rounded-lg border border-border bg-surface px-3 py-2 text-sm font-normal text-text-primary focus:border-primary focus:outline-none"
              [maxLength]="notesMax"
              [value]="notes()"
              (input)="notes.set($any($event.target).value)"
              placeholder="Ej.: recoge un familiar, timbre dañado…"
              data-testid="schedule-existing-notes"
            ></textarea>
          </label>
        </div>
      }

      <div slot="footer" class="flex justify-end gap-2">
        <app-button variant="outline" (clicked)="closed.emit()">Cancelar</app-button>
        <app-button
          variant="primary"
          [disabled]="!selectedSlot() || saving()"
          [loading]="saving()"
          (clicked)="save()"
          data-testid="schedule-existing-save"
        >
          Programar
        </app-button>
      </div>
    </app-modal>
  `,
})
export class ScheduleExistingOrderModalComponent {
  private readonly api = inject(ScheduledOrdersApiService);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly toast = inject(ToastService);
  private readonly destroyRef = inject(DestroyRef);

  readonly orderId = input.required<number>();
  readonly orderNumber = input<string>('');
  /** `orders.delivery_type`: home delivery is delivered, anything else is picked up. */
  readonly deliveryType = input<string | null | undefined>(null);
  /** The sale is already paid and closed (`finished`): it reopens until delivery. */
  readonly saleClosed = input(false);
  /** Some dish is still on the kitchen screen (KDS) for now. */
  readonly kitchenActive = input(false);
  readonly closed = output<void>();
  readonly scheduled = output<void>();

  readonly notesMax = NOTES_MAX;
  readonly days = signal<FulfillmentDay[]>([]);
  readonly loading = signal(true);
  readonly saving = signal(false);
  readonly notes = signal('');
  readonly selectedDate = signal<string | null>(null);
  readonly selectedSlot = signal<FulfillmentSlot | null>(null);
  readonly selectedDay = computed(
    () => this.days().find((day) => day.date === this.selectedDate()) ?? null,
  );
  readonly isHomeDelivery = computed(() => this.deliveryType() === 'home_delivery');

  constructor() {
    const config = this.settings.settings()?.scheduled_orders;
    const ahead = Math.min(Math.max(config?.max_days_ahead ?? 14, 0), MAX_RANGE_DAYS - 1);
    const today = storeToday(this.settings.timezone());
    this.api
      .getAvailability(today, addDays(today, ahead))
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (days) => {
          this.days.set(days);
          const first = days.find((day) => this.hasFreeSlot(day)) ?? days[0];
          this.selectedDate.set(first?.date ?? null);
          this.loading.set(false);
        },
        error: (err) => {
          this.loading.set(false);
          this.toast.error(extractApiErrorMessage(err) || 'No se pudo leer la disponibilidad');
        },
      });
  }

  /** Selected / unselected chip classes (brand tint, tokens). */
  pickClass(selected: boolean, muted: boolean): string {
    const tone = selected
      ? 'border-primary/25 bg-primary/10 text-primary-on-tint'
      : 'border-border bg-surface text-text-primary';
    return muted ? `${tone} opacity-50` : tone;
  }

  hasFreeSlot(day: FulfillmentDay): boolean {
    return !day.blocked_reason && day.slots.some((slot) => slot.available);
  }

  /** Why a slot cannot be picked, in the cashier's words. */
  slotHint(slot: FulfillmentSlot): string {
    if (slot.available) {
      const left = slot.capacity - slot.taken;
      return left === 1 ? 'Queda 1 cupo' : `Quedan ${left} cupos`;
    }
    switch (slot.blocked_reason) {
      case 'lead_time':
        return 'Sin anticipación';
      case 'too_far':
        return 'Muy lejos';
      default:
        return 'Sin cupo';
    }
  }

  selectDate(date: string): void {
    this.selectedDate.set(date);
    this.selectedSlot.set(null);
  }

  weekday(ymd: string): string {
    return weekdayShort(ymd);
  }

  dayLabel(ymd: string): string {
    return dayMonth(ymd);
  }

  save(): void {
    const slot = this.selectedSlot();
    if (!slot || this.saving()) return;
    const notes = this.notes().trim();
    this.saving.set(true);
    this.api
      .scheduleExistingOrder(this.orderId(), {
        start: slot.start,
        end: slot.end,
        ...(notes ? { notes } : {}),
      })
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: () => {
          this.saving.set(false);
          this.toast.success('Entrega programada');
          this.scheduled.emit();
        },
        error: (err) => {
          this.saving.set(false);
          this.toast.error(extractApiErrorMessage(err));
        },
      });
  }
}
