import {
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  BadgeComponent,
  IconComponent,
  PaginationComponent,
  SpinnerComponent,
} from '../../../../../../../shared/components';
import type { BadgeVariant } from '../../../../../../../shared/components';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { formatDateOnlyUTC } from '../../../../../../../shared/utils/date.util';
import { CustomerSectionComponent, CustomerSectionEmptyComponent } from '../../../components/customer-section/customer-section.component';
import { ReservationsService } from '../../../../reservations/services/reservations.service';
import type {
  Booking,
  BookingQuery,
} from '../../../../reservations/interfaces/reservation.interface';
import {
  ConsultationHistoryEntry,
  CustomerHistoryService,
} from '../../../services/customer-history.service';
import { initialPageSize } from '../../../../../../../shared/utils/panel-reading.util';
import { PanelClockPipe } from '../../../../../../../shared/pipes/panel-clock.pipe';

const BOOKING_STATUS_LABELS: Record<string, string> = {
  pending: 'Pendiente',
  confirmed: 'Confirmada',
  in_progress: 'En curso',
  arriving: 'Llegando',
  attending: 'En atención',
  completed: 'Completada',
  cancelled: 'Cancelada',
  no_show: 'No asistió',
};

/**
 * «Reservas» tab of the customer profile: compact booking list plus the
 * industry sections moved from the old page (consultation history for
 * `service` stores, Hotelería placeholder for hospitality stores).
 */
@Component({
  selector: 'app-customer-profile-bookings-tab',
  standalone: true,
  imports: [
    PanelClockPipe,
    BadgeComponent,
    IconComponent,
    PaginationComponent,
    SpinnerComponent,
    CustomerSectionComponent,
    CustomerSectionEmptyComponent,
  ],
  template: `
    <div class="flex flex-col gap-4 md:gap-6">
      <app-customer-section title="Reservas" icon="calendar-days">
        @if (!canRead()) {
          <app-customer-section-empty icon="calendar-days" text="No tienes acceso a reservas."></app-customer-section-empty>
        } @else if (loading()) {
          <div class="flex justify-center py-6"><app-spinner></app-spinner></div>
        } @else if (error()) {
          <div class="p-3 rounded-xl border border-error/25 bg-error/10 text-error text-sm">
            {{ error() }}
          </div>
        } @else if (bookings().length === 0) {
          <app-customer-section-empty icon="calendar-days" text="Este cliente aún no tiene reservas."></app-customer-section-empty>
        } @else {
          <ul class="flex flex-col">
            @for (booking of bookings(); track booking.id) {
              <li class="flex items-center justify-between gap-3 border-b border-border py-3 last:border-b-0">
                <div class="min-w-0">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="text-sm font-semibold text-text-primary">{{ booking.booking_number }}</span>
                    <app-badge size="xs" [variant]="statusVariant(booking.status)">
                      {{ statusLabel(booking.status) }}
                    </app-badge>
                  </div>
                  <p class="truncate text-xs text-text-secondary">
                    {{ booking.product?.name || 'Reserva' }}
                    @if (providerName(booking)) {
                      · {{ providerName(booking) }}
                    }
                  </p>
                </div>
                <div class="flex-shrink-0 text-right">
                  <p class="text-sm font-medium text-text-primary">{{ formatDate(booking.date) }}</p>
                  <p class="text-xs text-text-secondary">{{ booking.start_time | panelClock }}</p>
                </div>
              </li>
            }
          </ul>
          @if (totalPages() > 1) {
            <div class="mt-4 flex justify-center">
              <app-pagination
                [currentPage]="page()"
                [totalPages]="totalPages()"
                [total]="total()"
                [limit]="limit"
                infoStyle="page"
                (pageChange)="onPageChange($event)"
              ></app-pagination>
            </div>
          }
        }
      </app-customer-section>

      @if (showHospitalitySection()) {
        <app-customer-section title="Hotelería" icon="bed-double">
          <app-customer-section-empty icon="bed-double" text="Aquí verás las estadías de este huésped."></app-customer-section-empty>
        </app-customer-section>
      }

      @if (showConsultationHistory() && bookingHistory().length > 0) {
        <app-customer-section title="Historia de consultas" icon="clipboard-list">
          @for (entry of bookingHistory(); track entry.id) {
            <div class="flex gap-3 border-b border-border py-3 last:border-b-0">
              <div class="flex flex-col items-center flex-shrink-0">
                <div class="h-3 w-3 rounded-full" [class]="bookingDotClass(entry.status)"></div>
                <div class="mt-1 w-px flex-1 bg-border"></div>
              </div>
              <div class="flex-1 min-w-0">
                <div class="flex items-center justify-between">
                  <span class="truncate text-sm font-semibold text-text-primary">{{ entry.product?.name }}</span>
                  <app-badge size="xs" [variant]="statusVariant(entry.status)">
                    {{ statusLabel(entry.status) }}
                  </app-badge>
                </div>
                <div class="mt-1 text-xs text-text-secondary">
                  {{ formatDate(entry.date) }} · {{ entry.start_time | panelClock }}
                  @if (entry.provider) { · {{ entry.provider.display_name }} }
                </div>
                <div class="flex gap-2 mt-1.5 flex-wrap">
                  @if (entry.has_intake_data) {
                    <span class="flex items-center gap-1 text-xs text-text-secondary">
                      <app-icon name="file-text" [size]="12"></app-icon> Formulario
                    </span>
                  }
                  @if (entry.has_prediagnosis) {
                    <span class="flex items-center gap-1 text-xs text-text-secondary">
                      <app-icon name="brain" [size]="12"></app-icon> Prediagnóstico
                    </span>
                  }
                  @if (entry.notes_count > 0) {
                    <span class="flex items-center gap-1 text-xs text-text-secondary">
                      <app-icon name="clipboard-check" [size]="12"></app-icon> {{ entry.notes_count }} notas
                    </span>
                  }
                </div>
              </div>
            </div>
          }
        </app-customer-section>
      }
    </div>
  `,
})
export class ProfileBookingsTabComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly reservations = inject(ReservationsService);
  private readonly historyService = inject(CustomerHistoryService);
  private readonly auth = inject(AuthFacade);

  readonly customerId = input.required<number>();

  readonly limit = initialPageSize(10);
  readonly bookings = signal<Booking[]>([]);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly page = signal(1);
  readonly total = signal(0);
  readonly totalPages = signal(0);

  readonly bookingHistory = signal<ConsultationHistoryEntry[]>([]);

  readonly canRead = computed(
    () =>
      this.auth.isOwner() || this.auth.hasPermission('store:reservations:read'),
  );

  // Industry sections: only for the store's active industries.
  readonly showHospitalitySection = this.auth.isHospitality;
  readonly showConsultationHistory = computed(() =>
    this.auth.storeIndustries().includes('service'),
  );

  constructor() {
    effect(() => {
      this.customerId();
      const canRead = this.canRead();
      untracked(() => {
        this.page.set(1);
        if (canRead) this.load();
      });
    });

    // Consultation history: cleared on every customer change and only
    // queried when the section is shown (service stores).
    effect(() => {
      const id = this.customerId();
      const show = this.showConsultationHistory();
      untracked(() => {
        this.historySeq++;
        this.bookingHistory.set([]);
        if (show) this.loadBookingHistory(id);
      });
    });
  }

  /** Only the latest page request may write state (H15). */
  private loadSeq = 0;

  load(): void {
    const seq = ++this.loadSeq;
    const query: BookingQuery = {
      customer_id: this.customerId(),
      page: this.page(),
      limit: this.limit,
      sort_by: 'date',
      sort_order: 'desc',
    };
    this.loading.set(true);
    this.error.set(null);
    this.reservations
      .getReservations(query)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (res) => {
          if (seq !== this.loadSeq) return;
          this.bookings.set(res.data ?? []);
          this.total.set(res.meta?.total ?? 0);
          this.totalPages.set(res.meta?.totalPages ?? 0);
          this.loading.set(false);
        },
        error: () => {
          if (seq !== this.loadSeq) return;
          this.bookings.set([]);
          this.error.set('No se pudieron cargar las reservas.');
          this.loading.set(false);
        },
      });
  }

  /** Only the latest consultation history request may write state. */
  private historySeq = 0;

  private loadBookingHistory(customerId: number): void {
    const seq = ++this.historySeq;
    this.historyService
      .getTimeline(customerId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (result) => {
          if (seq === this.historySeq) this.bookingHistory.set(result.data);
        },
        error: () => {
          if (seq === this.historySeq) this.bookingHistory.set([]);
        },
      });
  }

  onPageChange(page: number): void {
    this.page.set(page);
    this.load();
  }

  statusLabel(status: string): string {
    return BOOKING_STATUS_LABELS[status] ?? status;
  }

  statusVariant(status: string): BadgeVariant {
    if (status === 'completed') return 'success';
    if (status === 'confirmed' || status === 'in_progress') return 'info';
    if (status === 'cancelled' || status === 'no_show') return 'error';
    if (status === 'arriving' || status === 'attending') return 'warning';
    return 'neutral';
  }

  bookingDotClass(status: string): string {
    const variant = this.statusVariant(status);
    if (variant === 'success') return 'bg-success';
    if (variant === 'info') return 'bg-info';
    if (variant === 'error') return 'bg-error';
    return 'bg-muted';
  }

  providerName(booking: Booking): string {
    return booking.provider?.display_name ?? '';
  }

  formatDate(value: string | Date | null | undefined): string {
    if (!value) return '';
    try {
      return formatDateOnlyUTC(value);
    } catch {
      return String(value);
    }
  }
}
