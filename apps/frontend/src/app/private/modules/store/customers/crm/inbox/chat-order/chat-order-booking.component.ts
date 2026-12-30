import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import {
  ButtonComponent,
  InputComponent,
  SelectorComponent,
  SelectorOption,
} from '../../../../../../../shared/components';
import { BookingSchedulerModalComponent } from '../../../../../../../shared/components/booking-scheduler-modal/booking-scheduler-modal.component';
import type { PosCustomer } from '../../../../pos/models/customer.model';
import { ReservationsService } from '../../../../reservations/services/reservations.service';
import type { SchedulerBookingPayload } from '../../../../reservations/utils/scheduler-booking.util';
import { isDateOnlyBookingService } from '../../../../reservations/utils/service-duration.util';
import {
  ChatBookingForm,
  dayLabel,
  editBooking,
  hourLabel,
  isPackageBooking,
  nearestHours,
  needsCalendar,
  scheduleBooking,
} from './chat-order-booking.utils';
import type { ChatBookingOptions } from './chat-order.interface';

const HOURS_SHOWN = 8;

/**
 * QUI-1516 · Reservation read from the messages: everything is corrected here,
 * and the free hours and the calendar are the ones of the agenda.
 */
@Component({
  selector: 'app-crm-chat-order-booking',
  standalone: true,
  imports: [
    FormsModule,
    ButtonComponent,
    InputComponent,
    SelectorComponent,
    BookingSchedulerModalComponent,
  ],
  template: `
    <div class="flex flex-col gap-3">
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <app-selector
          label="Servicio"
          size="sm"
          placeholder="Elige el servicio"
          data-testid="booking-service"
          [options]="serviceOptions()"
          [ngModel]="form().product_id"
          (ngModelChange)="edit({ product_id: idOf($event) })"
        ></app-selector>
        @if (variantOptions().length) {
          <app-selector
            label="Opción"
            size="sm"
            placeholder="Elige la opción"
            data-testid="booking-variant"
            [options]="variantOptions()"
            [ngModel]="form().variant_id"
            (ngModelChange)="edit({ variant_id: idOf($event) })"
          ></app-selector>
        }
        @if (!calendarOnly()) {
          <app-input
            type="date"
            label="Fecha"
            size="sm"
            data-testid="booking-date"
            [min]="today()"
            [helperText]="day()"
            [ngModel]="form().date"
            (ngModelChange)="edit({ date: $event || '' })"
          ></app-input>
          @if (!dateOnly()) {
            <app-input
              type="time"
              label="Hora"
              size="sm"
              data-testid="booking-time"
              [ngModel]="form().time"
              (ngModelChange)="edit({ time: ($event || '').slice(0, 5) })"
            ></app-input>
          }
          <app-input
            type="number"
            label="Personas (opcional)"
            size="sm"
            data-testid="booking-people"
            [min]="1"
            [max]="999"
            [ngModel]="form().people"
            (ngModelChange)="edit({ people: peopleOf($event) })"
          ></app-input>
        }
        @if (options().tables.length) {
          <app-selector
            label="Mesa (opcional)"
            size="sm"
            placeholder="Sin mesa"
            data-testid="booking-table"
            [options]="tableOptions()"
            [ngModel]="form().table_id ?? 0"
            (ngModelChange)="edit({ table_id: idOf($event) })"
          ></app-selector>
        }
      </div>

      @if (calendarOnly()) {
        <p class="text-sm text-[var(--color-text-primary)]" data-testid="booking-scheduled">
          @if (form().scheduled) {
            {{ said() }}
          } @else {
            Este servicio se reserva desde el calendario{{ said() ? ': el cliente pidió ' + said() : '' }}.
          }
        </p>
      } @else if (hours().length) {
        <div>
          <p class="mb-1 text-xs text-[var(--color-text-secondary)]">Horas libres ese día</p>
          <div class="flex flex-wrap gap-2">
            @for (free of hours(); track free) {
              <button
                type="button"
                class="min-h-10 rounded-lg border px-3 text-sm font-semibold"
                [class]="
                  free === form().time
                    ? 'border-primary bg-primary/10 text-primary'
                    : 'border-[var(--color-border)] text-[var(--color-text-primary)] hover:border-primary'
                "
                data-testid="booking-hour"
                [attr.aria-pressed]="free === form().time"
                (click)="edit({ time: free })"
              >
                {{ hour(free) }}
              </button>
            }
          </div>
        </div>
      }
      @if (busy(); as text) {
        <p class="text-xs text-warning" role="status" data-testid="booking-busy">{{ text }}</p>
      }
      @if (tableNotice(); as text) {
        <p class="text-xs text-warning" role="status" data-testid="booking-table-notice">{{ text }}</p>
      }

      <div>
        <app-button
          variant="outline"
          size="sm"
          data-testid="booking-calendar"
          [disabled]="!service() || (variantOptions().length > 0 && !form().variant_id)"
          (clicked)="openCalendar()"
        >
          Elegir en el calendario
        </app-button>
      </div>

      <app-input
        class="block"
        label="Nota de la reserva (opcional)"
        size="sm"
        data-testid="booking-note"
        [maxlength]="400"
        [ngModel]="form().note"
        (ngModelChange)="edit({ note: $event ?? '' })"
      ></app-input>
    </div>

    @if (calendar(); as prefill) {
      @defer (on immediate) {
        <app-booking-scheduler-modal
          [product]="service()"
          [productVariantId]="form().variant_id"
          [existingBooking]="prefill"
          [posCustomer]="customer()"
          (scheduled)="onScheduled($event)"
          (cancelled)="calendar.set(null)"
        ></app-booking-scheduler-modal>
      }
    }
  `,
})
export class ChatOrderBookingComponent {
  private readonly reservations = inject(ReservationsService);

  readonly form = input.required<ChatBookingForm>();
  readonly options = input.required<ChatBookingOptions>();
  /** Today in the store. */
  readonly today = input('');
  readonly customer = input<PosCustomer | null>(null);

  readonly formChange = output<ChatBookingForm>();
  /** Another customer was chosen inside the calendar. */
  readonly customerPicked = output<number>();
  /** The day or the hour chosen is not free in the agenda. */
  readonly busyChange = output<boolean>();

  protected readonly service = computed(
    () => this.options().services.find(({ id }) => id === this.form().product_id) ?? null,
  );
  protected readonly serviceOptions = computed<SelectorOption[]>(() =>
    this.options().services.map(({ id, name }) => ({ value: id, label: name })),
  );
  protected readonly variantOptions = computed<SelectorOption[]>(() =>
    (this.service()?.product_variants ?? []).map(({ id, name }) => ({ value: id, label: name })),
  );
  protected readonly tableOptions = computed<SelectorOption[]>(() => [
    { value: 0, label: 'Sin mesa' },
    ...this.options().tables.map(({ id, name, zone, capacity }) => ({
      value: id,
      label: [name, zone, capacity ? `${capacity} personas` : null].filter(Boolean).join(' · '),
    })),
  ]);
  protected readonly dateOnly = computed(() => isDateOnlyBookingService(this.service()));
  protected readonly calendarOnly = computed(() => needsCalendar(this.form(), this.service()));
  protected readonly day = computed(() => dayLabel(this.form().date));
  /** What was read, so that it is not lost before opening the calendar. */
  protected readonly said = computed(() => {
    const { date, time, people } = this.form();
    return [
      date ? dayLabel(date) : null,
      time ? hourLabel(time) : null,
      people ? `${people} personas` : null,
    ]
      .filter(Boolean)
      .join(', ');
  });
  protected readonly tableNotice = computed(() => {
    const { table_id, people, date } = this.form();
    const table = this.options().tables.find(({ id }) => id === table_id);
    if (!table) return null;
    const small =
      people && table.capacity && table.capacity < people
        ? `${table.name} es para ${table.capacity} personas. `
        : '';
    const later =
      date && date > this.today() ? `${table.name} queda marcada como reservada desde ya, no solo ese día.` : '';
    return `${small}${later}`.trim() || null;
  });

  /** Free hours of the day; null while they are unknown. */
  private readonly free = signal<string[] | null>(null);
  protected readonly hours = computed(() => nearestHours(this.free() ?? [], this.form().time, HOURS_SHOWN));
  protected readonly busy = computed(() => {
    const free = this.free();
    const { time } = this.form();
    if (!free || this.calendarOnly() || this.dateOnly()) return null;
    if (!free.length) return 'La agenda no tiene horas libres ese día: elige otra fecha.';
    return time && !free.includes(time) ? `${hourLabel(time)} no aparece libre ese día: elige otra hora.` : null;
  });
  /** What the calendar opens with; fixed while it is open. */
  protected readonly calendar = signal<Record<string, unknown> | null>(null);
  private readonly query = computed(
    () => {
      const service = this.service();
      const { date, variant_id } = this.form();
      if (!service || !date || date < this.today() || this.dateOnly() || this.calendarOnly()) return null;
      if (service.product_variants.length && !variant_id) return null;
      return { service: service.id, variant: variant_id ?? undefined, date };
    },
    { equal: (a, b) => a?.service === b?.service && a?.variant === b?.variant && a?.date === b?.date },
  );

  constructor() {
    effect(() => this.busyChange.emit(this.busy() !== null));
    effect((onCleanup) => {
      const query = this.query();
      this.free.set(null);
      if (!query) return;
      const request = this.reservations
        .getAvailability(query.service, query.date, query.date, undefined, query.variant)
        .subscribe({
          next: (slots) =>
            this.free.set(
              slots.filter((slot) => !slot.is_booked).map((slot) => slot.start_time.slice(0, 5)),
            ),
          // Without the hours the reservation is still created: the agenda validates it.
          error: () => this.free.set(null),
        });
      onCleanup(() => request.unsubscribe());
    });
  }

  protected readonly hour = hourLabel;

  protected idOf(value: string | number | null): number | null {
    return Number(value) > 0 ? Number(value) : null;
  }

  protected peopleOf(value: string | number | null): number | null {
    const people = Math.trunc(Number(value));
    return people > 0 ? Math.min(people, 999) : null;
  }

  protected edit(change: Partial<ChatBookingForm>): void {
    const form = this.form();
    const same = (Object.keys(change) as Array<keyof ChatBookingForm>).every((key) => change[key] === form[key]);
    if (!same) this.formChange.emit(editBooking(form, change));
  }

  protected openCalendar(): void {
    const { date, time, note, people, scheduled } = this.form();
    this.calendar.set({
      ...scheduled,
      ...(date && date >= this.today() ? { date } : {}),
      ...(time ? { start_time: time } : {}),
      ...(note ? { notes: note } : {}),
      ...(people && isPackageBooking(this.form(), this.service())
        ? { pax_adults: scheduled?.pax_adults ?? people }
        : {}),
    });
  }

  protected onScheduled(payload: SchedulerBookingPayload): void {
    this.calendar.set(null);
    this.formChange.emit(scheduleBooking(this.form(), payload));
    const customer = Number(payload.customer_id);
    if (customer > 0 && customer !== this.customer()?.id) this.customerPicked.emit(customer);
  }
}
