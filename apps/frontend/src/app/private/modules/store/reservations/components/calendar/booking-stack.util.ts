import { providerDisplayName } from '../../../../../../shared/utils/provider-display-name';
import { Booking } from '../../interfaces/reservation.interface';

/**
 * One "casilla" of the calendar grid: all bookings sharing the same
 * start time on a day. QUI-971 renders multi-booking groups as a
 * vertical stack so same-hour appointments never hide each other.
 */
export interface BookingStackGroup {
  /** Normalized "HH:mm" start shared by the group. */
  startKey: string;
  /** Group members, oldest first. */
  bookings: Booking[];
}

/** Groups bookings by start time ("HH:mm"), groups sorted by start. */
export function groupBookingsByStart(
  bookings: Booking[] | null | undefined,
): BookingStackGroup[] {
  const list = Array.isArray(bookings) ? bookings : [];
  const byStart = new Map<string, Booking[]>();
  for (const booking of list) {
    const key = String(booking?.start_time ?? '').slice(0, 5);
    const group = byStart.get(key);
    if (group) group.push(booking);
    else byStart.set(key, [booking]);
  }
  return [...byStart.entries()]
    .map(([startKey, group]) => ({
      startKey,
      bookings: [...group].sort((a, b) => (a?.id ?? 0) - (b?.id ?? 0)),
    }))
    .sort((a, b) => (a.startKey < b.startKey ? -1 : a.startKey > b.startKey ? 1 : 0));
}

/** "First Last" or 'Sin cliente' when the booking has no customer. */
export function bookingCustomerName(booking: Booking | null | undefined): string {
  const first = booking?.customer?.first_name?.trim() ?? '';
  const last = booking?.customer?.last_name?.trim() ?? '';
  const full = `${first} ${last}`.trim();
  return full || 'Sin cliente';
}

/** Provider display name, or '' when the booking has no provider. */
export function bookingProviderName(booking: Booking | null | undefined): string {
  return providerDisplayName(booking?.provider);
}

/** Fixed pixel metrics of a rendered stack (must match the view's SCSS). */
export interface StackMetrics {
  /** Height of one `.stack-row`. */
  rowPx: number;
  /** Height of the `.stack-more` toggle ("+N más" / "Ver menos"). */
  togglePx: number;
  /** Flex gap between rows and the toggle. */
  gapPx: number;
}

/** Pixels a stack needs to show `visibleRows` rows plus its optional toggle. */
export function stackRequiredPx(
  visibleRows: number,
  hasToggle: boolean,
  metrics: StackMetrics,
): number {
  const rows = Math.max(visibleRows, 0);
  const rowsPx = rows * metrics.rowPx + Math.max(rows - 1, 0) * metrics.gapPx;
  if (!hasToggle) return rowsPx;
  return rowsPx + (rows > 0 ? metrics.gapPx : 0) + metrics.togglePx;
}

/** One group's natural geometry (percent of the column) before layout. */
export interface GroupLayoutInput {
  /** Top from the group's start time. */
  top: number;
  /** Height from the group's longest booking. */
  height: number;
  /** Height its content needs (rows + toggle); 0 for single bookings. */
  requiredHeight: number;
}

/** Final box of a group (percent of the column). */
export interface GroupLayoutBox {
  top: number;
  height: number;
}

const LAYOUT_EPSILON = 1e-6;

/**
 * QUI-971: lays out one day column in time order so no group covers
 * another. Each group is as tall as the larger of its duration and its
 * content (stacked rows + "+N más"); a group whose start falls inside the
 * previous box is pushed just below it (plus `gap`). Groups that don't
 * overlap keep their time-based top and duration-based height.
 *
 * `items` must be sorted by natural top (as `groupBookingsByStart` does);
 * the result keeps the input order.
 */
export function layoutGroupColumn(items: GroupLayoutInput[], gap = 0): GroupLayoutBox[] {
  let previousBottom = Number.NEGATIVE_INFINITY;
  return items.map((item) => {
    const height = Math.max(item.height, item.requiredHeight);
    const overlaps = item.top < previousBottom - LAYOUT_EPSILON;
    const top = overlaps ? previousBottom + gap : item.top;
    previousBottom = top + height;
    return { top, height };
  });
}
