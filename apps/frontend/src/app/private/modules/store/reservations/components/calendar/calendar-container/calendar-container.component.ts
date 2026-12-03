import {Component, ElementRef, signal, computed, effect, inject, input, output, untracked, viewChild, DestroyRef} from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';

import { ReservationsService } from '../../../services/reservations.service';
import {
  Booking,
  CalendarViewMode,
  ProviderSchedule,
} from '../../../interfaces/reservation.interface';
import { ToastService, SpinnerComponent } from '../../../../../../../shared/components';
import { CalendarToolbarComponent } from '../calendar-toolbar/calendar-toolbar.component';
import { CalendarMonthViewComponent } from '../calendar-month-view/calendar-month-view.component';
import { CalendarWeekViewComponent } from '../calendar-week-view/calendar-week-view.component';
import { CalendarDayViewComponent } from '../calendar-day-view/calendar-day-view.component';
import { catchError, finalize, forkJoin, map, of, switchMap } from 'rxjs';

/**
 * Mirrors `FreeSlot` from `calendar-week-view.component.ts`. Defined locally
 * to avoid a circular import between the two components.
 */
interface FreeSlot {
  start: string;
  end: string;
}

@Component({
  selector: 'app-calendar-container',
  standalone: true,
  imports: [
    CalendarToolbarComponent,
    CalendarMonthViewComponent,
    CalendarWeekViewComponent,
    CalendarDayViewComponent,
    SpinnerComponent
],
  templateUrl: './calendar-container.component.html',
  styleUrls: ['./calendar-container.component.scss'],
})
export class CalendarContainerComponent {
  private destroyRef = inject(DestroyRef);
  private reservationsService = inject(ReservationsService);
  private toastService = inject(ToastService);

  readonly refreshTrigger = input(0);

  /** Shared scroll container of the three views (week/day auto-scroll it). */
  private readonly calendarContent = viewChild<ElementRef<HTMLElement>>('calendarContent');

  viewMode = signal<CalendarViewMode>('week');
  currentDate = signal<Date>(new Date());
  bookingsByDate = signal<Record<string, Booking[]>>({});
  freeSlotsByDate = signal<Record<string, FreeSlot[]>>({});
  loading = signal(false);
  selectedServiceId = signal<number | null>(null);

  /**
   * QUI-977 — weekly blocks of active providers with their own schedule
   * (providers on the store hours add nothing beyond `business_hours`).
   * Loaded once; the week/day grids widen to fit them.
   */
  providerSchedules = signal<ProviderSchedule[]>([]);

  /**
   * Bookable services catalog, loaded once. Used to derive the active
   * service's duration so the week-view can snap clicks to the right
   * granularity. Mirrors the pattern used by `reservation-form-modal`.
   */
  services = signal<Array<{ id: number; name: string; service_duration_minutes?: number }>>([]);

  /**
   * Duration in minutes of the currently-selected service. Defaults to 30
   * (the legacy hardcoded value) when no service is selected, when its
   * duration isn't configured, or while the catalog is still loading —
   * so the calendar keeps behaving correctly during the initial render.
   */
  readonly selectedServiceDuration = computed(() => {
    const id = this.selectedServiceId();
    if (id == null) return 30;
    return this.services().find((s) => s.id === id)?.service_duration_minutes ?? 30;
  });

  // Outputs for parent to handle modals
  readonly slotClicked = output<{ date: string; time: string }>();
  readonly bookingClicked = output<Booking>();
  readonly bookingDropped = output<{ bookingId: number; newDate: string; newStartTime: string; newEndTime: string }>();
  readonly createNew = output<void>();
  /**
   * Range the user is looking at (`YYYY-MM-DD`): the day, the Monday–Sunday
   * week or the calendar month of the active view. Emitted on every change so
   * the parent can default the report export to it (QUI-975, H1).
   */
  readonly visibleRangeChange = output<{ from: string; to: string }>();

  readonly visibleRange = computed(() => {
    const d = this.currentDate();
    if (this.viewMode() === 'month') {
      return {
        from: this.formatDate(new Date(d.getFullYear(), d.getMonth(), 1)),
        to: this.formatDate(new Date(d.getFullYear(), d.getMonth() + 1, 0)),
      };
    }
    const { dateFrom, dateTo } = this.getDateRange();
    return { from: dateFrom, to: dateTo };
  });

  constructor() {
    effect(() => {
      // Re-fetch when viewMode, currentDate, selectedServiceId, or refreshTrigger changes
      const _mode = this.viewMode();
      const _date = this.currentDate();
      const _service = this.selectedServiceId();
      const _refresh = this.refreshTrigger();
      untracked(() => this.loadCalendarData());
    });

    effect(() => {
      const range = this.visibleRange();
      untracked(() => this.visibleRangeChange.emit(range));
    });

    // Load the services catalog once so the calendar can snap clicks to
    // the active service's duration. Fire-and-forget; if it fails we keep
    // the 30-min default behavior.
    this.reservationsService
      .getBookableServices()
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (services) => this.services.set(services ?? []),
        error: () => {
          // Silent: calendar defaults to 30-min snap. Other features work.
        },
      });

    this.loadProviderSchedules();
  }

  /**
   * Fetches the own weekly schedule of each active provider that does not
   * work the store hours. Fire-and-forget: on any error the grid keeps the
   * store-hours range (bookings still widen it).
   */
  private loadProviderSchedules(): void {
    this.reservationsService
      .getProviders()
      .pipe(
        map((providers) =>
          (providers ?? []).filter((p) => p.is_active && p.uses_store_hours === false),
        ),
        switchMap((providers) =>
          providers.length
            ? forkJoin(
                providers.map((p) =>
                  this.reservationsService
                    .getProviderSchedule(p.id)
                    .pipe(catchError(() => of<ProviderSchedule[]>([]))),
                ),
              )
            : of<ProviderSchedule[][]>([]),
        ),
        catchError(() => of<ProviderSchedule[][]>([])),
        takeUntilDestroyed(this.destroyRef),
      )
      .subscribe((lists) => this.providerSchedules.set(lists.flat()));
  }

  loadCalendarData(): void {
    const { dateFrom, dateTo } = this.getDateRange();
    this.loading.set(true);

    const serviceId = this.selectedServiceId() ?? undefined;

    // Fetch busy bookings AND free slots in parallel. We don't fail the whole
    // load if `getAvailability` errors — a missing free-slots overlay is far
    // less disruptive than a blank calendar. Bookings still load.
    this.reservationsService
      .getCalendar(dateFrom, dateTo, serviceId)
      .pipe(takeUntilDestroyed(this.destroyRef))
      .subscribe({
        next: (data) => this.bookingsByDate.set(data),
        error: () => this.toastService.error('Error al cargar calendario'),
      });

    if (serviceId) {
      this.reservationsService
        .getAvailability(serviceId, dateFrom, dateTo)
        .pipe(finalize(() => this.loading.set(false)))
        .pipe(takeUntilDestroyed(this.destroyRef))
        .subscribe({
          next: (slots) => this.freeSlotsByDate.set(this.groupSlotsByDate(slots)),
          error: () => {
            // Silent failure: keep busy bookings visible, just no green overlay.
            this.freeSlotsByDate.set({});
          },
        });
    } else {
      // No service selected → no availability concept → empty overlay.
      this.freeSlotsByDate.set({});
      this.loading.set(false);
    }
  }

  /**
   * Group a flat `AvailabilitySlot[]` (one entry per provider × date) into a
   * `Record<date, FreeSlot[]>` indexed by `YYYY-MM-DD`. Each availability
   * slot's `start_time` / `end_time` already encode the booking duration, so
   * we just pass them through.
   */
  private groupSlotsByDate(
    slots: Array<{ date: string; start_time: string; end_time: string }>,
  ): Record<string, FreeSlot[]> {
    const out: Record<string, FreeSlot[]> = {};
    for (const slot of slots ?? []) {
      if (!slot?.date || !slot?.start_time || !slot?.end_time) continue;
      (out[slot.date] ??= []).push({
        start: slot.start_time.substring(0, 5),
        end: slot.end_time.substring(0, 5),
      });
    }
    return out;
  }

  onNavigate(direction: 'prev' | 'next' | 'today'): void {
    const current = new Date(this.currentDate());

    if (direction === 'today') {
      this.currentDate.set(new Date());
      return;
    }

    const delta = direction === 'prev' ? -1 : 1;

    switch (this.viewMode()) {
      case 'month':
        current.setMonth(current.getMonth() + delta);
        break;
      case 'week':
        current.setDate(current.getDate() + (7 * delta));
        break;
      case 'day':
        current.setDate(current.getDate() + delta);
        break;
    }

    this.currentDate.set(current);
  }

  onViewModeChange(mode: CalendarViewMode): void {
    // QUI-977 N-1 — the month grid opens at the top, not at the position the
    // week/day auto-scroll left in the shared `.calendar-content`.
    if (mode === 'month' && this.viewMode() !== 'month') {
      const content = this.calendarContent()?.nativeElement;
      if (content) content.scrollTop = 0;
    }
    this.viewMode.set(mode);
  }

  onDateClicked(dateStr: string): void {
    this.currentDate.set(new Date(dateStr + 'T12:00:00'));
    this.viewMode.set('day');
  }

  onSlotClicked(event: { date: string; time: string }): void {
    this.slotClicked.emit(event);
  }

  onBookingClicked(booking: Booking): void {
    this.bookingClicked.emit(booking);
  }

  onBookingDropped(event: { bookingId: number; newDate: string; newStartTime: string; newEndTime: string }): void {
    this.bookingDropped.emit(event);
  }

  onServiceFilterChange(serviceId: number | null): void {
    this.selectedServiceId.set(serviceId);
  }

  formatDate(d: Date): string {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  private getDateRange(): { dateFrom: string; dateTo: string } {
    const d = this.currentDate();

    switch (this.viewMode()) {
      case 'month': {
        const start = new Date(d.getFullYear(), d.getMonth(), 1);
        const end = new Date(d.getFullYear(), d.getMonth() + 1, 0);
        // Extend to full weeks
        start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
        end.setDate(end.getDate() + (7 - end.getDay()) % 7);
        return {
          dateFrom: this.formatDate(start),
          dateTo: this.formatDate(end),
        };
      }
      case 'week': {
        const start = new Date(d);
        start.setDate(d.getDate() - ((d.getDay() + 6) % 7)); // Monday
        const end = new Date(start);
        end.setDate(start.getDate() + 6); // Sunday
        return {
          dateFrom: this.formatDate(start),
          dateTo: this.formatDate(end),
        };
      }
      case 'day':
        return {
          dateFrom: this.formatDate(d),
          dateTo: this.formatDate(d),
        };
    }
  }
}
