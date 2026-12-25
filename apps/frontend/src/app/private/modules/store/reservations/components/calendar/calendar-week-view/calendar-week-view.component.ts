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

import { Booking } from '../../../interfaces/reservation.interface';
import { isBookingExpired as checkBookingExpired } from '../booking-expired.util';
import {
  ORDER_CANCELLED_LABEL,
  isBookingOfCancelledOrder,
} from '../../../utils/booking-order-cancelled.util';
import { bookingDaySpan, bookingDurationMinutes } from '../booking-day-span.util';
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
 * Sourced from `GET /store/reservations/availability/:productId`.
 * Used to overlay green "available" blocks on top of the busy booking blocks.
 */
export interface FreeSlot {
  /** "HH:mm" */
  start: string;
  /** "HH:mm" */
  end: string;
}

/**
 * QUI-971: single source of the Week view's pixel metrics. The host binds
 * the row and stack sizes as CSS custom properties (`--cal-*`), which the
 * SCSS reads, so the TS layout and the rendered rows never drift.
 * `blockHeaderPx` is the time + service band of a block (readability only).
 */
const WEEK_VIEW_ROW_PX = 48;
const WEEK_VIEW_STACK_METRICS: StackMetrics = { rowPx: 20, togglePx: 18, gapPx: 2, blockHeaderPx: 32 };

interface WeekDay {
  date: string;
  name: string;
  dayNumber: number;
  isToday: boolean;
}

@Component({
  selector: 'app-calendar-week-view',
  standalone: true,
  imports: [ProviderNamePipe],
  templateUrl: './calendar-week-view.component.html',
  styleUrls: ['./calendar-week-view.component.scss'],
  host: {
    'data-ui-dense': '',
    style: '--ui-scale: 1',
    '[style.--cal-row-px]': 'cssVars.rowPx',
    '[style.--cal-stack-row-px]': 'cssVars.stackRowPx',
    '[style.--cal-stack-toggle-px]': 'cssVars.stackTogglePx',
    '[style.--cal-stack-gap-px]': 'cssVars.stackGapPx',
  },
})
export class CalendarWeekViewComponent {
  private readonly destroyRef = inject(DestroyRef);
  private readonly settings = inject(StoreSettingsFacade);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly gridScroll = new CalendarGridAutoScroll();

  readonly bookingsByDate = input.required<Record<string, Booking[]>>();
  /**
   * Optional free-slot overlay per date (`YYYY-MM-DD` → FreeSlot[]).
   * Default `{}` keeps backward compat with callers that only pass bookings.
   */
  readonly freeSlotsByDate = input<Record<string, FreeSlot[]>>({});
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
   * and the click-to-pick snap. Defaults to 30 (the previous hardcoded
   * behavior) so any caller that doesn't pass it keeps working unchanged.
   * Callers should pass the active product's `service_duration_minutes`
   * (or a sensible fallback) so a 45-min service snaps to :00/:15/:30/:45
   * and a 20-min service snaps to :00/:20/:40 instead of forcing :00/:30.
   */
  readonly slotMinutes = input<number>(30);

  readonly slotClicked = output<{ date: string; time: string }>();
  readonly bookingClicked = output<Booking>();
  readonly bookingDropped = output<{ bookingId: number; newDate: string; newStartTime: string; newEndTime: string }>();

  /**
   * QUI-977 — visible grid range from the store's `business_hours` (union
   * across the visible week), expanded to fit every booking and snapped to
   * `slotMinutes`. Falls back to the legacy 07:00–22:00 when the store has
   * no usable hours.
   */
  private readonly viewRange = computed(() =>
    resolveCalendarRange(
      this.settings.pos()?.business_hours,
      this.weekDates(),
      [
        ...Object.entries(this.bookingsByDate()).flatMap(([day, list]) =>
          list.map((b) => bookingDaySpan(b, day)),
        ),
        ...providerSpansForDates(this.providerSchedules(), this.weekDates()),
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

  /** QUI-971: expanded stack keys (`${date}|HH:mm-HH:mm`) showing all rows. */
  private readonly expandedStacks = signal<Set<string>>(new Set());
  private readonly STACK_VISIBLE_ROWS = 4;
  /** QUI-971: pixel metrics exposed to the SCSS (see `WEEK_VIEW_*`). */
  protected readonly cssVars = {
    rowPx: `${WEEK_VIEW_ROW_PX}px`,
    stackRowPx: `${WEEK_VIEW_STACK_METRICS.rowPx}px`,
    stackTogglePx: `${WEEK_VIEW_STACK_METRICS.togglePx}px`,
    stackGapPx: `${WEEK_VIEW_STACK_METRICS.gapPx}px`,
  };

  readonly timeSlots = computed<string[]>(() =>
    generateTimeSlots(this.viewRange().start, this.viewRange().end, this.slotMinutes()),
  );

  constructor() {
    const interval = setInterval(() => {
      this.currentTimeSignal.set(new Date());
    }, 60_000);
    this.destroyRef.onDestroy(() => clearInterval(interval));

    // QUI-977 — open the week at the current time (when it is this week
    // and inside the range) or at the store opening, once per week.
    afterRenderEffect(() => {
      if (!this.autoScroll()) return;
      const dates = this.weekDates();
      this.gridScroll.anchor(this.host.nativeElement, {
        key: this.formatDateStr(dates[0]),
        range: this.viewRange(),
        dates,
        businessHours: this.settings.pos()?.business_hours,
        stepMinutes: this.slotMinutes(),
        bodySelector: '.week-body',
        headerSelector: '.week-header',
      });
    });
  }

  readonly dayNames = ['Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb', 'Dom'];

  readonly weekDates = computed<Date[]>(() => {
    const d = this.currentDate();

    // Find Monday of the current week
    const monday = new Date(d);
    const dayOfWeek = (d.getDay() + 6) % 7; // Monday = 0
    monday.setDate(d.getDate() - dayOfWeek);

    const dates: Date[] = [];
    for (let i = 0; i < 7; i++) {
      const day = new Date(monday);
      day.setDate(monday.getDate() + i);
      dates.push(day);
    }

    return dates;
  });

  readonly weekDays = computed<WeekDay[]>(() => {
    const todayStr = this.formatDateStr(new Date());

    return this.weekDates().map((day, i) => {
      const dateStr = this.formatDateStr(day);

      return {
        date: dateStr,
        name: this.dayNames[i],
        dayNumber: day.getDate(),
        isToday: dateStr === todayStr,
      };
    });
  });

  readonly currentTimePercent = computed(() => {
    const now = this.currentTimeSignal();
    const minutes = now.getHours() * 60 + now.getMinutes();
    if (minutes < this.rangeStart || minutes > this.rangeEnd) return -1;
    return ((minutes - this.rangeStart) / this.rangeTotal) * 100;
  });

  getBookingsForDate(dateStr: string): Booking[] {
    return this.bookingsByDate()[dateStr] || [];
  }

  /**
   * QUI-971: bookings grouped by the span drawn that day (start AND end),
   * so same-span appointments render as one stack with "+N más".
   */
  getBookingGroupsForDate(dateStr: string): BookingStackGroup[] {
    // The span drawn that day (00:00 start on an overnight booking's end day).
    return groupBookingsBySpan(this.getBookingsForDate(dateStr), (b) => bookingDaySpan(b, dateStr));
  }

  /**
   * QUI-971 (ronda 4): per-day overlap layout. Every group at its real time;
   * when groups overlap the shorter one is painted on top of the longer one
   * and indented to the right, so nothing is fully covered. Bottom to top.
   */
  readonly placedGroupsByDate = computed<Record<string, PlacedBookingGroup[]>>(() => {
    const columnPx = this.timeSlots().length * WEEK_VIEW_ROW_PX;
    const result: Record<string, PlacedBookingGroup[]> = {};
    for (const { date } of this.weekDays()) {
      result[date] = placeBookingGroups(this.getBookingGroupsForDate(date), {
        columnPx,
        metrics: WEEK_VIEW_STACK_METRICS,
        boxOf: (booking) => ({
          top: this.getBlockTop(booking, date),
          height: this.getBlockHeight(booking, date),
        }),
        durationOf: (booking) => bookingDurationMinutes(booking),
        visibleRows: (group) => this.visibleStackBookings(date, group).length,
        hasToggle: (group) =>
          this.stackHiddenCount(date, group) > 0 || this.isStackExpanded(date, group.key),
      });
    }
    return result;
  });

  /**
   * QUI-971 (ronda 5, P1-1): pixels the tallest day's stack in the last slot
   * runs past the grid. The body grows by them so every row and "+N más"
   * stays visible.
   */
  readonly gridOverflowPx = computed<number>(() => {
    const columnPx = this.timeSlots().length * WEEK_VIEW_ROW_PX;
    const byDate = this.placedGroupsByDate();
    return Math.max(0, ...Object.values(byDate).map((placed) => placedOverflowPx(placed, columnPx)));
  });

  isStackExpanded(dateStr: string, groupKey: string): boolean {
    return this.expandedStacks().has(`${dateStr}|${groupKey}`);
  }

  toggleStackExpanded(dateStr: string, groupKey: string, event: MouseEvent): void {
    event.stopPropagation();
    const key = `${dateStr}|${groupKey}`;
    this.expandedStacks.update((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  visibleStackBookings(dateStr: string, group: BookingStackGroup): Booking[] {
    if (this.isStackExpanded(dateStr, group.key)) return group.bookings;
    return group.bookings.slice(0, this.STACK_VISIBLE_ROWS);
  }

  stackHiddenCount(dateStr: string, group: BookingStackGroup): number {
    if (this.isStackExpanded(dateStr, group.key)) return 0;
    return Math.max(group.bookings.length - this.STACK_VISIBLE_ROWS, 0);
  }

  /** Hover text of a booking: time range · customer · provider. */
  bookingTitle(booking: Booking): string {
    const provider = this.providerName(booking);
    return (
      (this.isOrderCancelled(booking) ? `${ORDER_CANCELLED_LABEL} · ` : '') +
      `${this.formatTime(booking.start_time)} - ${this.formatTime(booking.end_time)}` +
      ' · ' +
      this.customerName(booking) +
      (provider ? ' · ' + provider : '')
    );
  }

  customerName(booking: Booking): string {
    return bookingCustomerName(booking);
  }

  /** Short name for the week box: first word of the typed guest name or the profile's first name. */
  displayName(booking: Booking): string {
    return booking.contact_name?.trim().split(/\s+/)[0] || booking.customer?.first_name || '';
  }

  providerName(booking: Booking): string {
    return bookingProviderName(booking);
  }

  /**
   * A booking is "expired" when it's in a pre-service state AND its
   * `end_time` is already in the past. The frontend paints these red so
   * the operator can spot no-shows at a glance — without waiting for them
   * to be manually cancelled. The status in the DB stays as-is so the
   * operator can still confirm, no-show or cancel as they see fit.
   *
   * Delegates to `isBookingExpired()` in `booking-expired.util.ts` which
   * handles the multiple date/time shapes the backend can serialize.
   * The comparison uses the component's `currentTimeSignal` (refreshed
   * every 60s), so expired bookings transition visually without a page
   * reload as long as the tab is open.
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

  getFreeSlotsForDate(dateStr: string): FreeSlot[] {
    return this.freeSlotsByDate()[dateStr] || [];
  }

  getBlockTop(booking: Booking, day: string): number {
    const span = bookingDaySpan(booking, day);
    return this.blockGeometry(span.start, span.end).top;
  }

  getBlockHeight(booking: Booking, day: string): number {
    const span = bookingDaySpan(booking, day);
    return this.blockGeometry(span.start, span.end).height;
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

  onFreeSlotClick(event: MouseEvent, dateStr: string, slot: FreeSlot): void {
    event.stopPropagation();
    // Emit the slot's start time as the picked time — the parent decides
    // whether to open the quick-book modal, the wizard, or just select it.
    this.slotClicked.emit({ date: dateStr, time: slot.start });
  }

  onColumnClick(event: MouseEvent, dateStr: string): void {
    const target = event.currentTarget as HTMLElement;
    const rect = target.getBoundingClientRect();
    const y = event.clientY - rect.top;
    const percent = y / rect.height;
    const step = this.slotMinutes();
    const minutes = Math.round((percent * this.rangeTotal + this.rangeStart) / step) * step;
    const hours = Math.floor(minutes / 60);
    const mins = minutes % 60;
    const time = `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
    this.slotClicked.emit({ date: dateStr, time });
  }

  formatTime(time: string): string {
    const [hours, minutes] = time.split(':').map(Number);
    const ampm = hours % 24 >= 12 ? 'PM' : 'AM'; // "24:00" (end of day) = 12:00 AM
    const h = hours % 12 || 12;
    return panelClock(time, `${h}:${minutes.toString().padStart(2, '0')} ${ampm}`);
  }

  private parseTimeToMinutes(time: string): number {
    const [h, m] = time.split(':').map(Number);
    return h * 60 + m;
  }

  private formatDateStr(d: Date): string {
    const year = d.getFullYear();
    const month = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }
}
