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

/** Schedule text of the appointment chosen in the booking flow for a cart line, if any. */
export function pendingBookingSchedule(
  productId: number,
  variantId: number | null | undefined,
): string | null {
  try {
    const raw = sessionStorage.getItem('pending_bookings');
    if (!raw) return null;
    const map = JSON.parse(raw) as Record<
      string,
      { date?: string; start_time?: string; end_time?: string } | undefined
    >;
    const booking = map[`${productId}:${variantId ?? 'base'}`];
    return booking?.date
      ? formatBookingSchedule(booking.date, booking.start_time, booking.end_time) || null
      : null;
  } catch {
    return null;
  }
}
