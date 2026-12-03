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

/**
 * Groups bookings by start time ("HH:mm"), groups sorted by start.
 *
 * `startOf` returns the start actually drawn on the day (e.g. "00:00" for
 * the end day of an overnight booking clipped by `bookingDaySpan`); it
 * defaults to the raw `start_time`.
 */
export function groupBookingsByStart(
  bookings: Booking[] | null | undefined,
  startOf: (booking: Booking) => string = (booking) => String(booking?.start_time ?? ''),
): BookingStackGroup[] {
  const list = Array.isArray(bookings) ? bookings : [];
  const byStart = new Map<string, Booking[]>();
  for (const booking of list) {
    const key = String(startOf(booking) ?? '').slice(0, 5);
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

/** Tooltip of the "↓ HH:mm" badge on a group pushed below its start. */
export function displacedGroupTitle(startKey: string): string {
  return `Empieza a las ${startKey}; se muestra más abajo para no tapar el apilado anterior`;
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
  /** True when the group is drawn below its start, pushed by a stack above it. */
  displaced: boolean;
}

const LAYOUT_EPSILON = 1e-6;
const COLUMN_PERCENT = 100;

/**
 * QUI-971: lays out one day column so a stack's rows and "+N más" are never
 * covered by the group that follows it.
 *
 * - A group is as tall as the larger of its duration and its content
 *   (stacked rows + toggle; `requiredHeight` is 0 for single bookings).
 * - Only a group that needs more room than its duration (a stack taller
 *   than its time span), or one that was already pushed, pushes the next
 *   one. Bookings that merely overlap by duration (provider A 09:00–13:00,
 *   provider B 10:00–10:30) keep their time-based position, as before.
 * - A pushed group goes just below the pusher (plus `gap`) and is flagged
 *   `displaced`.
 * - No box leaves the column: a box that would end past 100% is moved up
 *   so it ends at 100% (and is at most 100% tall).
 *
 * Groups are processed in order of their computed `top` (stable), so the
 * caller's order never matters; the result keeps the input order.
 */
export function layoutGroupColumn(items: GroupLayoutInput[], gap = 0): GroupLayoutBox[] {
  const order = items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => a.item.top - b.item.top || a.index - b.index);
  const boxes: GroupLayoutBox[] = new Array(items.length);
  let pushBottom = Number.NEGATIVE_INFINITY;
  for (const { item, index } of order) {
    const height = Math.min(Math.max(item.height, item.requiredHeight), COLUMN_PERCENT);
    const pushed = item.top < pushBottom - LAYOUT_EPSILON;
    const wantedTop = pushed ? pushBottom + gap : item.top;
    const top = Math.max(Math.min(wantedTop, COLUMN_PERCENT - height), 0);
    boxes[index] = { top, height, displaced: top > item.top + LAYOUT_EPSILON };
    // Un grupo desplazado no propaga toda su duración: solo el espacio que
    // necesita para que su contenido se lea. Si no necesita más alto que su
    // duración (una cita sencilla), no empuja a la siguiente — así un apilado
    // al principio de la cadena no arrastra a todas las citas del día.
    const overflows = item.requiredHeight > item.height + LAYOUT_EPSILON;
    const propagates = overflows || item.requiredHeight > 0;
    if (propagates) pushBottom = Math.max(pushBottom, top + height);
  }
  return boxes;
}

/** A booking group with its final box in the column (percent). */
export interface PlacedBookingGroup extends GroupLayoutBox {
  group: BookingStackGroup;
}

/** What `placeGroups` needs to know about one view's day column. */
export interface PlaceGroupsOptions {
  /** Rendered column height in pixels (rows × row height). */
  columnPx: number;
  /** Pixel metrics of the view's stack (rows, toggle, gap). */
  metrics: StackMetrics;
  /** Time-based box (percent) of one booking on this day. */
  boxOf: (booking: Booking) => { top: number; height: number };
  /** Rows the stack currently shows (collapsed or expanded). */
  visibleRows: (group: BookingStackGroup) => number;
  /** Whether the stack shows its "+N más" / "Ver menos" toggle. */
  hasToggle: (group: BookingStackGroup) => boolean;
}

/**
 * QUI-971: shared by the Day and Week views. Turns the groups of one day
 * into final, non-covering boxes: natural geometry from the earliest
 * member's start and the longest member's span, content height for stacks,
 * then `layoutGroupColumn`. Result is sorted by final top.
 */
export function placeGroups(
  groups: BookingStackGroup[],
  options: PlaceGroupsOptions,
): PlacedBookingGroup[] {
  const { columnPx, metrics } = options;
  const pxToPercent = (px: number) => (columnPx > 0 ? (px / columnPx) * COLUMN_PERCENT : 0);
  const inputs = groups.map((group) => {
    const memberBoxes = group.bookings.map((booking) => options.boxOf(booking));
    return {
      top: Math.min(...memberBoxes.map((box) => box.top)),
      height: Math.max(...memberBoxes.map((box) => box.height)),
      requiredHeight:
        group.bookings.length > 1
          ? pxToPercent(stackRequiredPx(options.visibleRows(group), options.hasToggle(group), metrics))
          : 0,
    };
  });
  const boxes = layoutGroupColumn(inputs, pxToPercent(metrics.gapPx));
  return groups
    .map((group, i) => ({ group, ...boxes[i] }))
    .sort((a, b) => a.top - b.top);
}
