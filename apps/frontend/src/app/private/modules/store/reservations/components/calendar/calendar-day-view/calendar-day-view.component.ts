import { ProviderNamePipe } from '../../../../../../../shared/pipes/provider-name/provider-name.pipe';
import {
  Component,
  DestroyRef,
  ElementRef,
  afterRenderEffect,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

import { IconComponent } from '../../../../../../../shared/components';
import { Booking, BookingStatus } from '../../../interfaces/reservation.interface';
import { isBookingExpired as checkBookingExpired } from '../booking-expired.util';
import {
  ORDER_CANCELLED_LABEL,
  isBookingOfCancelledOrder,
} from '../../../utils/booking-order-cancelled.util';
import { bookingDaySpan, bookingDurationMinutes, localDayKey } from '../booking-day-span.util';
import {
  BookingStackGroup,
  PlacedBookingGroup,
  StackMetrics,
  bookingCustomerName,
  bookingDisplayName,
  bookingProviderName,
  groupBookingsBySpan,
  placeBookingGroups,
  placedOverflowPx,
} from '../booking-stack.util';
import { StoreSettingsFacade } from '../../../../../../../core/store/store-settings/store-settings.facade';
import {
  clampBlockHeight,
  clampBlockTop,
  generateTimeSlots,
  providerSpansForDates,
  ProviderScheduleBlock,
  resolveCalendarRange,
} from '../calendar-range.util';
import { CalendarGridAutoScroll } from '../calendar-scroll.util';
import { panelClock } from '../../../../../../../shared/utils/panel-reading.util';

/**
 * A free slot = a time range where the provider has capacity and no booking.
 * Same shape as the week-view's overlay so the two components stay
 * interchangeable in the wizard (reservation-form-modal uses both).
 */
export interface FreeSlot {
  /** "HH:mm" */
  start: string;
  /** "HH:mm" */
  end: string;
}

/**
 * QUI-971: single source of the Day view's pixel metrics. The component
 * binds the row and stack sizes to the host as CSS custom properties
 * (`--cal-*`), read by the SCSS, so the TS layout and the rendered rows
 * never drift. `blockHeaderPx` is the status + time + service band of a
 * block (readability only).
 */
const DAY_VIEW_ROW_PX = 60;
const DAY_VIEW_STACK_METRICS: StackMetrics = { rowPx: 24, togglePx: 20, gapPx: 2, blockHeaderPx: 56 };

@Component({
  selector: 'app-calendar-day-view',
  standalone: true,
  imports: [ProviderNamePipe, IconComponent],
  templateUrl: './calendar-day-view.component.html',
  styleUrls: ['./calendar-day-view.component.scss'],
  host: {
    'data-ui-dense': '',
    style: '--ui-scale: 1',
    '[style.--cal-row-px]': 'cssVars.rowPx',
    '[style.--cal-stack-row-px]': 'cssVars.stackRowPx',
    '[style.--cal-stack-toggle-px]': 'cssVars.stackTogglePx',
    '[style.--cal-stack-gap-px]': 'cssVars.stackGapPx',
    // QUI-977 P1-1 — in the agenda the host must not scroll: the container's
    // `.calendar-content` is the only scroller, so the sticky date header
    // stays in view. The booking wizard (no autoScroll) keeps its own scroll.
    '[class.agenda-scroll]': 'autoScroll()',
  },
})
export class CalendarDayViewComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly gridScroll = new CalendarGridAutoScroll();

  readonly bookings = input.required<Booking[]>();
  /**
   * Optional free-slot overlay (green blocks). When provided, the user can
   * click a free slot to pick that time. Empty array (or omitted) means the
   * wizard is driving availability outside this view.
   */
  readonly freeSlots = input<FreeSlot[]>([]);
  /**
   * Optional unavailable-slot overlay (red blocks). Rendered BELOW bookings
   * and free slots — represents times the provider does NOT work this day
   * (outside their schedule blocks, including lunch breaks). The blocks are
   * NOT clickable themselves; clicks bubble to the day-column which computes
   * the snap, then the wizard's validation fires the "fuera de horario" toast.
   */
  readonly unavailableSlots = input<FreeSlot[]>([]);
  readonly currentDate = input.required<Date>();
  /**
   * QUI-977 — weekly blocks of providers with their own schedule. A block
   * outside the store hours widens the grid. Default `[]` keeps callers
   * that don't pass it unchanged.
   */
  readonly providerSchedules = input<ProviderScheduleBlock[]>([]);
  /**
   * QUI-977 — when true (agenda calendar), the grid opens at the current
   * time or the store opening. Off by default so embedded uses (booking
   * wizard) keep their scroll untouched.
   */
  readonly autoScroll = input(false);

  /**
   * Duration of one slot in minutes. Drives the grid's time-divider lines
   * and the click-to-pick snap. Defaults to 30 so any caller that doesn't
   * pass it keeps the legacy hardcoded behavior. Callers should pass the
   * active product's `service_duration_minutes` so a 45-min service snaps
   * to :00/:15/:30/:45 and a 20-min service snaps to :00/:20/:40 instead
   * of forcing :00/:30.
   */
  readonly slotMinutes = input<number>(30);

  readonly slotClicked = output<{ time: string }>();
  readonly bookingClicked = output<Booking>();
  readonly bookingDropped = output<{ bookingId: number; newDate: string; newStartTime: string; newEndTime: string }>();

  /**
   * QUI-977 — visible grid range from the store's `business_hours` for the
   * selected weekday, expanded to fit every booking and snapped to
   * `slotMinutes`. Falls back to the legacy 07:00–22:00 when the store has
   * no usable hours.
   */
  private readonly viewRange = computed(() =>
    resolveCalendarRange(
      this.settings.pos()?.business_hours,
      [this.currentDate()],
      [
        ...this.bookings().map((b) => bookingDaySpan(b, localDayKey(this.currentDate()))),
        ...providerSpansForDates(this.providerSchedules(), [this.currentDate()]),
      ],
      this.slotMinutes(),
    ),
  );

  private get rangeStart(): number {
    return this.viewRange().start;
  }

  private get rangeEnd(): number {
    return this.viewRange().end;
  }

  private get rangeTotal(): number {
    return this.viewRange().end - this.viewRange().start;
  }

  private currentTimeSignal = signal(new Date());

  /** QUI-971: pixel metrics exposed to the SCSS (see `DAY_VIEW_*`). */
  protected readonly cssVars = {
    rowPx: `${DAY_VIEW_ROW_PX}px`,
    stackRowPx: `${DAY_VIEW_STACK_METRICS.rowPx}px`,
    stackTogglePx: `${DAY_VIEW_STACK_METRICS.togglePx}px`,
    stackGapPx: `${DAY_VIEW_STACK_METRICS.gapPx}px`,
  };

  /** QUI-971: expanded stack keys (`HH:mm-HH:mm`) showing all rows. */
  private readonly expandedStacks = signal<Set<string>>(new Set());
  private readonly STACK_VISIBLE_ROWS = 4;

  readonly timeSlots = computed<string[]>(() =>
    generateTimeSlots(this.viewRange().start, this.viewRange().end, this.slotMinutes()),
  );

  constructor() {
    const interval = setInterval(() => {
      this.currentTimeSignal.set(new Date());
    }, 60_000);
    this.destroyRef.onDestroy(() => clearInterval(interval));

    // QUI-977 — open the day at the current time (when it is today and
    // inside the range) or at the store opening, once per day shown.
    afterRenderEffect(() => {
      if (!this.autoScroll()) return;
      const date = this.currentDate();
      this.gridScroll.anchor(this.host.nativeElement, {
        key: localDayKey(date),
        range: this.viewRange(),
        dates: [date],
        businessHours: this.settings.pos()?.business_hours,
        stepMinutes: this.slotMinutes(),
        bodySelector: '.day-view-body',
        headerSelector: '.day-view-header',
      });
    });
  }

  readonly statusLabels: Record<string, string> = {
    pending: 'Pendiente',
    confirmed: 'Confirmada',
    in_progress: 'En progreso',
    completed: 'Completada',
    cancelled: 'Cancelada',
    no_show: 'No asistió',
  };

  readonly isToday = computed(() => {
    const d = this.currentDate();
    const today = new Date();
    return (
      d.getFullYear() === today.getFullYear() &&
      d.getMonth() === today.getMonth() &&
      d.getDate() === today.getDate()
    );
  });

  readonly currentTimePercent = computed(() => {
    const now = this.currentTimeSignal();
    const minutes = now.getHours() * 60 + now.getMinutes();
    if (minutes < this.rangeStart || minutes > this.rangeEnd) return -1;
    return ((minutes - this.rangeStart) / this.rangeTotal) * 100;
  });

  /**
   * Past-time slots for the SELECTED day. Only populated when the day IS
   * today (otherwise the wizard always shows the full future schedule).
   *
   * We chunk the elapsed range into `slotMinutes`-sized blocks that match
   * the day-grid granularity, then filter out any chunk that overlaps with
   * an existing `freeSlots`, `unavailableSlots` or `bookings` row so the
   * past overlay never double-paints on top of those (the booking block or
   * pending-stripe already paints the truth for that span).
   *
   * Why we add this on top of `unavailableSlots`: a time that *was* open
   * but already passed is conceptually different from "the store never
   * opens at this hour". Painting both with the same red loses that
   * distinction. The past overlay uses a muted, semi-transparent striped
   * fill so it reads as "history you can't book" rather than "store closed".
   */
  readonly pastSlots = computed<FreeSlot[]>(() => {
    if (!this.isToday()) return [];
    const now = this.currentTimeSignal();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    if (nowMin <= this.rangeStart) return [];
    const step = this.slotMinutes();
    const cap = Math.min(nowMin, this.rangeEnd);
    const out: FreeSlot[] = [];
    for (let t = this.rangeStart; t + step <= cap; t += step) {
      const start = this.minutesToTimeLocal(t);
      const end = this.minutesToTimeLocal(t + step);
      if (this.overlapsAny(start, end)) continue;
      out.push({ start, end });
    }
    return out;
  });

  private overlapsAny(start: string, end: string): boolean {
    const s = this.parseTimeToMinutes(start);
    const e = this.parseTimeToMinutes(end);
    const inAny = (a: string, b: string) => {
      const am = this.parseTimeToMinutes(a);
      const bm = this.parseTimeToMinutes(b);
      return Math.max(s, am) < Math.min(e, bm);
    };
    for (const f of this.freeSlots()) if (inAny(f.start, f.end)) return true;
    for (const u of this.unavailableSlots()) if (inAny(u.start, u.end)) return true;
    for (const b of this.bookings()) {
      const span = bookingDaySpan(b, localDayKey(this.currentDate()));
      if (inAny(span.start, span.end)) return true;
    }
    return false;
  }

  private minutesToTimeLocal(minutes: number): string {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  readonly dateLabel = computed(() => {
    const d = this.currentDate();
    const days = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    const months = [
      'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
      'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
    ];
    return `${days[d.getDay()]} ${d.getDate()} de ${months[d.getMonth()]}`;
  });

  /**
   * QUI-971: bookings grouped by the span drawn today (start AND end), so
   * same-span appointments render as one stack with "+N más".
   */
  readonly bookingGroups = computed<BookingStackGroup[]>(() => {
    const day = localDayKey(this.currentDate());
    // The span drawn today (00:00 start on an overnight booking's end day).
    return groupBookingsBySpan(this.bookings(), (b) => bookingDaySpan(b, day));
  });

  /**
   * QUI-971 (ronda 4): every group at its real time; when groups overlap the
   * shorter one is painted on top of the longer one and indented to the
   * right, so nothing is fully covered (`placeBookingGroups`). Bottom to top.
   */
  readonly placedGroups = computed<PlacedBookingGroup[]>(() =>
    placeBookingGroups(this.bookingGroups(), {
      columnPx: this.timeSlots().length * DAY_VIEW_ROW_PX,
      metrics: DAY_VIEW_STACK_METRICS,
      boxOf: (booking) => ({ top: this.getBlockTop(booking), height: this.getBlockHeight(booking) }),
      durationOf: (booking) => bookingDurationMinutes(booking),
      visibleRows: (group) => this.visibleStackBookings(group).length,
      hasToggle: (group) => this.stackHiddenCount(group) > 0 || this.isStackExpanded(group.key),
    }),
  );

  /**
   * QUI-971 (ronda 5, P1-1): pixels a stack in the last slot runs past the
   * grid. The body grows by them so every row and "+N más" stays visible.
   */
  readonly gridOverflowPx = computed<number>(() =>
    placedOverflowPx(this.placedGroups(), this.timeSlots().length * DAY_VIEW_ROW_PX),
  );

  isStackExpanded(groupKey: string): boolean {
    return this.expandedStacks().has(groupKey);
  }

  toggleStackExpanded(groupKey: string, event: MouseEvent): void {
    event.stopPropagation();
    this.expandedStacks.update((prev) => {
      const next = new Set(prev);
      if (next.has(groupKey)) next.delete(groupKey);
      else next.add(groupKey);
      return next;
    });
  }

  visibleStackBookings(group: BookingStackGroup): Booking[] {
    if (this.isStackExpanded(group.key)) return group.bookings;
    return group.bookings.slice(0, this.STACK_VISIBLE_ROWS);
  }

  stackHiddenCount(group: BookingStackGroup): number {
    if (this.isStackExpanded(group.key)) return 0;
    return Math.max(group.bookings.length - this.STACK_VISIBLE_ROWS, 0);
  }

  /** Hover text of a booking: time range · customer · provider. */
  bookingTitle(booking: Booking): string {
    const provider = this.providerName(booking);
    return (
      (this.isOrderCancelled(booking) ? `${ORDER_CANCELLED_LABEL} · ` : '') +
      this.formatTimeRange(booking.start_time, booking.end_time) +
      ' · ' +
      this.customerName(booking) +
      (provider ? ' · ' + provider : '')
    );
  }

  customerName(booking: Booking): string {
    return bookingCustomerName(booking);
  }

  /** Typed guest name first, then the profile's; '' without a customer. */
  displayName(booking: Booking): string {
    return bookingDisplayName(booking);
  }

  providerName(booking: Booking): string {
    return bookingProviderName(booking);
  }

  getBlockTop(booking: Booking): number {
    const span = bookingDaySpan(booking, localDayKey(this.currentDate()));
    return this.blockGeometry(span.start, span.end).top;
  }

  getBlockHeight(booking: Booking): number {
    const span = bookingDaySpan(booking, localDayKey(this.currentDate()));
    return this.blockGeometry(span.start, span.end).height;
  }

  /**
   * A booking is "expired" when it's in a pre-service state AND its
   * `end_time` is already in the past. Painted red to flag the no-show
   * visually. The DB status stays as-is so the operator can still
   * confirm, no-show or cancel. Driven by `currentTimeSignal` (refreshes
   * every 60s) so the visual transitions without a page reload.
   *
   * Delegates to the shared `isBookingExpired()` util which handles the
   * multiple date/time shapes the backend can serialize.
   */
  isBookingExpired(booking: Booking): boolean {
    return checkBookingExpired(booking, this.currentTimeSignal());
  }

  /** QUI-1151: label of a live booking whose order was cancelled. */
  readonly orderCancelledLabel = ORDER_CANCELLED_LABEL;

  /**
   * QUI-1151: the booking is alive but its order was cancelled; it no longer
   * occupies the slot, so it is painted struck through with «Orden cancelada».
   */
  isOrderCancelled(booking: Booking): boolean {
    return isBookingOfCancelledOrder(booking);
  }

  getFreeSlotTop(slot: FreeSlot): number {
    return this.blockGeometry(slot.start, slot.end).top;
  }

  getFreeSlotHeight(slot: FreeSlot): number {
    const height = this.blockGeometry(slot.start, slot.end).height;
    // Ensure even 15-min slots remain clickable — but keep fully-clipped
    // overlays invisible instead of painting an edge sliver.
    return height <= 0 ? 0 : Math.max(height, 1.2);
  }

  private blockGeometry(startTime: string, endTime: string): { top: number; height: number } {
    const startMinutes = this.parseTimeToMinutes(startTime);
    const endMinutes = this.parseTimeToMinutes(endTime);
    const rawTop = ((startMinutes - this.rangeStart) / this.rangeTotal) * 100;
    const rawHeight = ((endMinutes - startMinutes) / this.rangeTotal) * 100;
    return {
      top: clampBlockTop(rawTop, rawHeight),
      height: clampBlockHeight(rawTop, rawHeight),
    };
  }

  onBookingClick(event: MouseEvent, booking: Booking): void {
    event.stopPropagation();
    this.bookingClicked.emit(booking);
  }

  onFreeSlotClick(event: MouseEvent, slot: FreeSlot): void {
    event.stopPropagation();
    // Emit the slot's start time as the picked time. The parent decides
    // whether to advance the wizard, open a confirmation, etc.
    this.slotClicked.emit({ time: slot.start });
  }

  onColumnClick(event: MouseEvent): void {
    const target = event.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const y = event.clientY - rect.top;
    const percent = y / rect.height;
    const step = this.slotMinutes();
    const minutes = Math.round((percent * this.rangeTotal + this.rangeStart) / step) * step;
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    const time = `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
    this.slotClicked.emit({ time });
  }

  formatTime(time: string): string {
    const [hours, minutes] = time.split(':').map(Number);
    const ampm = hours % 24 >= 12 ? 'PM' : 'AM'; // "24:00" (end of day) = 12:00 AM
    const h = hours % 12 || 12;
    return panelClock(time, `${h}:${minutes.toString().padStart(2, '0')} ${ampm}`);
  }

  formatTimeRange(start: string, end: string): string {
    return `${this.formatTime(start)} - ${this.formatTime(end)}`;
  }

  getStatusColor(status: string): string {
    const colors: Record<string, string> = {
      pending: '#f59e0b',
      confirmed: 'var(--color-primary)',
      in_progress: '#3b82f6',
      completed: '#10b981',
      cancelled: '#ef4444',
      no_show: '#9ca3af',
    };
    return colors[status] || '#9ca3af';
  }

  /**
   * Dark-tone status colors designed to read well on the unified yellow
   * `.booking-block` background (`#fef3c7`). Used by the centered status
   * label so each reservation's state is unmistakable at a glance, instead
   * of relying only on the small corner badge.
   */
  getStatusTextColor(status: string): string {
    const colors: Record<string, string> = {
      pending: '#92400e',     // dark amber
      confirmed: '#166534',   // dark green
      in_progress: '#1e40af', // dark blue
      completed: '#065f46',   // darker green
      cancelled: '#991b1b',   // dark red
      no_show: '#4b5563',     // dark gray
    };
    return colors[status] || '#4b5563';
  }

  private parseTimeToMinutes(time: string): number {
    const [h, m] = time.split(':').map(Number);
    return h * 60 + m;
  }

}