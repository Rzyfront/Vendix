import { providerDisplayName } from '../../../../../../shared/utils/provider-display-name';
import { Booking } from '../../interfaces/reservation.interface';
import {
  CalendarLayoutBox,
  CalendarLayoutOptions,
  DEFAULT_CALENDAR_LAYOUT,
  layoutCalendarItems,
} from './calendar-item-layout.util';

/**
 * One "casilla" of the calendar grid: the bookings drawn with the same start
 * AND end on a day. Same-span bookings render as one stack of rows with the
 * "+N más" toggle; bookings with other spans are separate items of the
 * overlap layout (`calendar-item-layout.util.ts`).
 */
export interface BookingStackGroup {
  /** `HH:mm-HH:mm`: unique per day column. */
  key: string;
  /** Normalized "HH:mm" start shared by the group. */
  startKey: string;
  /** Normalized "HH:mm" end shared by the group ("24:00" = end of day). */
  endKey: string;
  /** Group members, oldest first. */
  bookings: Booking[];
}

/** Part of a booking drawn on the day ("HH:mm"). */
export type BookingSpanOf = (booking: Booking) => { start: string; end: string };

const rawSpan: BookingSpanOf = (booking) => ({
  start: String(booking?.start_time ?? ''),
  end: String(booking?.end_time ?? ''),
});

/**
 * Groups bookings by the span drawn on the day, groups sorted by start then
 * end. `spanOf` returns that span (e.g. "00:00" start on the end day of an
 * overnight booking, from `bookingDaySpan`); it defaults to the raw times.
 */
export function groupBookingsBySpan(
  bookings: Booking[] | null | undefined,
  spanOf: BookingSpanOf = rawSpan,
): BookingStackGroup[] {
  const list = Array.isArray(bookings) ? bookings : [];
  const bySpan = new Map<string, { startKey: string; endKey: string; bookings: Booking[] }>();
  for (const booking of list) {
    const span = spanOf(booking);
    const startKey = String(span?.start ?? '').slice(0, 5);
    const endKey = String(span?.end ?? '').slice(0, 5);
    const key = `${startKey}-${endKey}`;
    const group = bySpan.get(key);
    if (group) group.bookings.push(booking);
    else bySpan.set(key, { startKey, endKey, bookings: [booking] });
  }
  return [...bySpan.entries()]
    .map(([key, group]) => ({
      key,
      startKey: group.startKey,
      endKey: group.endKey,
      bookings: [...group.bookings].sort((a, b) => (a?.id ?? 0) - (b?.id ?? 0)),
    }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** "First Last" of the customer's profile, or '' without a customer. */
export function bookingProfileName(booking: Booking | null | undefined): string {
  const first = booking?.customer?.first_name?.trim() ?? '';
  const last = booking?.customer?.last_name?.trim() ?? '';
  return `${first} ${last}`.trim();
}

/**
 * Name shown for the booking: the one typed at a guest booking first, then the
 * customer's profile, or 'Sin cliente'.
 */
export function bookingCustomerName(booking: Booking | null | undefined): string {
  return bookingDisplayName(booking) || 'Sin cliente';
}

/** Same as `bookingCustomerName` but '' instead of 'Sin cliente'. */
export function bookingDisplayName(booking: Booking | null | undefined): string {
  return booking?.contact_name?.trim() || bookingProfileName(booking);
}

/** Phone typed at a guest booking first, then the profile's; '' when none. */
export function bookingCustomerPhone(booking: Booking | null | undefined): string {
  return booking?.contact_phone?.trim() || booking?.customer?.phone?.trim() || '';
}

const sameText = (a?: string | null, b?: string | null) =>
  (a ?? '').toLowerCase().replace(/\s+/g, ' ').trim() === (b ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const samePhone = (a?: string | null, b?: string | null) =>
  (a ?? '').replace(/\D/g, '') === (b ?? '').replace(/\D/g, '');

/**
 * Profile data that differs from what was typed at the guest booking, as
 * "Label: profile value" lines (empty when it matches or nothing was typed).
 * The admin reviews it and updates the profile by hand if needed.
 */
export function bookingContactDifferences(booking: Booking | null | undefined): string[] {
  const customer = booking?.customer;
  if (!booking || !customer) return [];
  const diffs: string[] = [];
  if (booking.contact_name?.trim() && !sameText(booking.contact_name, bookingProfileName(booking))) {
    diffs.push(`Nombre en la ficha: ${bookingProfileName(booking) || 'sin nombre'}`);
  }
  if (booking.contact_phone?.trim() && !samePhone(booking.contact_phone, customer.phone)) {
    diffs.push(`Teléfono en la ficha: ${customer.phone?.trim() || 'sin teléfono'}`);
  }
  if (booking.contact_email?.trim() && !sameText(booking.contact_email, customer.email)) {
    diffs.push(`Correo en la ficha: ${customer.email?.trim() || 'sin correo'}`);
  }
  return diffs;
}

/** Provider display name, or '' when the booking has no provider. */
export function bookingProviderName(booking: Booking | null | undefined): string {
  return providerDisplayName(booking?.provider);
}

/** Fixed pixel metrics of a view's booking boxes (must match its SCSS). */
export interface StackMetrics {
  /** Height of one `.stack-row`. */
  rowPx: number;
  /** Height of the `.stack-more` toggle ("+N más" / "Ver menos"). */
  togglePx: number;
  /** Flex gap between rows and the toggle. */
  gapPx: number;
  /**
   * Text band of a single `.booking-block` (status, time, service). Only
   * decides how far an item on top is indented to keep that text readable;
   * the "nothing fully covered" guarantee does not depend on it.
   */
  blockHeaderPx: number;
}

/** Pixels a stack needs to show `visibleRows` rows plus its optional toggle. */
export function stackRequiredPx(
  visibleRows: number,
  hasToggle: boolean,
  metrics: Pick<StackMetrics, 'rowPx' | 'togglePx' | 'gapPx'>,
): number {
  const rows = Math.max(visibleRows, 0);
  const rowsPx = rows * metrics.rowPx + Math.max(rows - 1, 0) * metrics.gapPx;
  if (!hasToggle) return rowsPx;
  return rowsPx + (rows > 0 ? metrics.gapPx : 0) + metrics.togglePx;
}

/** A booking group with its final box in the day column (% of the column). */
export interface PlacedBookingGroup extends CalendarLayoutBox {
  group: BookingStackGroup;
  /** Real start of the group on this day. */
  top: number;
  /**
   * Real span, or the stack's rows when they need more room. At the bottom of
   * the column it may run past it (the view grows by `placedOverflowPx`).
   */
  height: number;
}

/** What `placeBookingGroups` needs to know about one view's day column. */
export interface PlaceBookingGroupsOptions {
  /** Rendered column height in pixels (rows × row height). */
  columnPx: number;
  /** Pixel metrics of the view's boxes. */
  metrics: StackMetrics;
  /** Time-based box (%) of one booking on this day. */
  boxOf: (booking: Booking) => { top: number; height: number };
  /** Full duration of one booking in minutes (multi-day aware). */
  durationOf: (booking: Booking) => number;
  /** Rows the stack currently shows (collapsed or expanded). */
  visibleRows: (group: BookingStackGroup) => number;
  /** Whether the stack shows its "+N más" / "Ver menos" toggle. */
  hasToggle: (group: BookingStackGroup) => boolean;
  /** Indents of the overlap layout (defaults to `DEFAULT_CALENDAR_LAYOUT`). */
  layout?: CalendarLayoutOptions;
}

const COLUMN_PERCENT = 100;

/**
 * QUI-971 (ronda 4): shared by the Day and Week views. Each group keeps its
 * real start; a stack is as tall as the larger of its span and its rows.
 * QUI-971 (ronda 5, P1-1): never capped at the column's bottom, so no row and
 * no "+N más" hides in an inner scroll; the view grows by `placedOverflowPx`
 * so the rows that run past the last slot stay visible. Then the overlap
 * layout puts shorter groups on top of longer ones, indented to the right.
 * Result is sorted bottom to top (paint order).
 */
export function placeBookingGroups(
  groups: BookingStackGroup[],
  options: PlaceBookingGroupsOptions,
): PlacedBookingGroup[] {
  const { columnPx, metrics } = options;
  const pxToPercent = (px: number) => (columnPx > 0 ? (px / columnPx) * COLUMN_PERCENT : 0);
  const inputs = groups.map((group) => {
    const box = options.boxOf(group.bookings[0]);
    const isStack = group.bookings.length > 1;
    const contentHeight = isStack
      ? pxToPercent(stackRequiredPx(options.visibleRows(group), options.hasToggle(group), metrics))
      : 0;
    const height = Math.max(box.height, contentHeight);
    return {
      key: group.key,
      group,
      top: box.top,
      height: Math.max(height, 0),
      durationMinutes: Math.max(...group.bookings.map((booking) => options.durationOf(booking) || 0)),
      headerHeight: isStack ? contentHeight : pxToPercent(metrics.blockHeaderPx),
    };
  });
  return layoutCalendarItems(inputs, options.layout ?? DEFAULT_CALENDAR_LAYOUT)
    .map(({ group, top, height, left, width, layer, overlapsBelow }) => ({
      group,
      top,
      height,
      left,
      width,
      layer,
      overlapsBelow,
    }))
    .sort((a, b) => a.layer - b.layer);
}

/**
 * QUI-971 (ronda 5, P1-1): pixels the placed boxes run past the bottom of the
 * column (0 when everything fits). The view adds them below the grid so a
 * stack in the last slot shows all its rows and its "+N más".
 */
export function placedOverflowPx(
  placed: ReadonlyArray<Pick<PlacedBookingGroup, 'top' | 'height'>>,
  columnPx: number,
): number {
  if (!(columnPx > 0)) return 0;
  const bottom = Math.max(COLUMN_PERCENT, ...placed.map((box) => box.top + Math.max(box.height, 0)));
  return Math.ceil(((bottom - COLUMN_PERCENT) / COLUMN_PERCENT) * columnPx);
}
