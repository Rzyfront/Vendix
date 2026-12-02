/**
 * Customer-facing text of a booked appointment («jue 17 dic · 8:00 a. m. – 12:00 p. m.»).
 * `date` may be a plain `YYYY-MM-DD` or the ISO string of a `@db.Date` column; it is read
 * as a calendar day in UTC so the day never shifts with the browser timezone.
 * Without a start time (a service booked by date) only the date is shown.
 */
export function formatBookingSchedule(
  date: string | Date | null | undefined,
  startTime?: string | null,
  endTime?: string | null,
): string {
  const day = formatBookingDay(date);
  if (!day) return '';
  const start = formatClock(startTime);
  if (!start) return day;
  const end = formatClock(endTime);
  return `${day} · ${end ? `${start} – ${end}` : start}`;
}

function formatBookingDay(date: string | Date | null | undefined): string {
  if (!date) return '';
  const iso = typeof date === 'string' ? date.slice(0, 10) : date.toISOString().slice(0, 10);
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return '';
  const part = (type: Intl.DateTimeFormatPartTypes, options: Intl.DateTimeFormatOptions): string =>
    new Intl.DateTimeFormat('es-CO', { ...options, timeZone: 'UTC' })
      .formatToParts(parsed)
      .find((p) => p.type === type)?.value.replace(/\./g, '') ?? '';
  return [
    part('weekday', { weekday: 'short' }),
    part('day', { day: 'numeric' }),
    part('month', { month: 'short' }),
  ].join(' ');
}

function formatClock(value: string | null | undefined): string {
  const match = /^(\d{1,2}):(\d{2})/.exec(value ?? '');
  if (!match) return '';
  const hours = Number(match[1]);
  return `${hours % 12 || 12}:${match[2]} ${hours >= 12 ? 'p. m.' : 'a. m.'}`;
}

/** Appointments chosen in the booking flow (`pending_bookings`), keyed `${product_id}:${variant_id ?? 'base'}`. */
export type PendingBookings = Record<
  string,
  { date?: string; start_time?: string; end_time?: string } | undefined
>;

/** Current pending selection saved by the booking flow; empty when missing or unreadable. */
export function readPendingBookings(): PendingBookings {
  try {
    const raw = sessionStorage.getItem('pending_bookings');
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? (parsed as PendingBookings) : {};
  } catch {
    return {};
  }
}

/**
 * Schedule text of the appointment chosen in the booking flow for a cart line, if any.
 * `dateOnlyService` false drops an entry without a start time (only a service booked
 * by date travels without one, same rule as the checkout).
 */
export function pendingBookingSchedule(
  productId: number,
  variantId: number | null | undefined,
  bookings: PendingBookings = readPendingBookings(),
  dateOnlyService = true,
): string | null {
  const booking = bookings[`${productId}:${variantId ?? 'base'}`];
  if (!booking?.date) return null;
  if (!booking.start_time && !dateOnlyService) return null;
  return formatBookingSchedule(booking.date, booking.start_time, booking.end_time) || null;
}
