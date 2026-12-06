/**
 * The POS stores the schedule of a service line as `[BOOKING:{...}]` inside
 * `order_items.notes` (frontend `pos-payment.service`). It is internal data: a
 * person never sees it (receipt, order detail of the customer, public order
 * link), and editing the note keeps the schedule (QUI-1152).
 *
 * The JSON is scanned with balanced braces and string escapes, so free text
 * inside it (`"notes":"a}]b"`) never cuts the marker and leaves JSON visible.
 * Mirror of the frontend `shared/utils/booking-note.util.ts`.
 */
const MARKER_OPEN = '[BOOKING:';
/** Legacy reading for a marker whose JSON is not balanced. */
const LEGACY_BODY = /\{.*?\}\]/y;

interface BookingMarkerSpan {
  start: number;
  end: number;
}

/** Text a person wrote in the note, without the schedule marker; undefined when there is none. */
export function stripBookingMarker(notes: string | null | undefined): string | undefined {
  const text = notes ?? '';
  let rest = '';
  let from = 0;
  for (const span of bookingMarkerSpans(text)) {
    rest += text.slice(from, span.start);
    from = span.end;
  }
  rest = (rest + text.slice(from)).trim();
  return rest || undefined;
}

/** Schedule markers saved in the note, in order (empty without one). */
export function bookingMarkersOf(notes: string | null | undefined): string[] {
  const text = notes ?? '';
  return bookingMarkerSpans(text).map((span) => text.slice(span.start, span.end));
}

/**
 * Short schedule line for print, from the first marker of the note:
 * `Reserva 12/12/2026 09:00 · Ana Gómez`. Undefined without a readable one.
 */
export function bookingSummaryOf(notes: string | null | undefined): string | undefined {
  const [marker] = bookingMarkersOf(notes);
  if (!marker) return undefined;
  let data: unknown;
  try {
    data = JSON.parse(marker.slice(MARKER_OPEN.length, -1));
  } catch {
    return undefined;
  }
  if (!data || typeof data !== 'object') return undefined;
  return formatBookingSummary(data as Record<string, unknown>);
}

/**
 * Booking of a line as the order keeps it now (`bookings`): rescheduling or
 * changing the professional only changes this row; the marker keeps the sale.
 */
export interface LiveLineBooking {
  product_id: number;
  product_variant_id?: number | null;
  date: Date | string | null;
  start_time?: string | null;
  end_time?: string | null;
  /** Display name of the professional; empty or null when nobody is assigned. */
  provider_name?: string | null;
}

/** Line of the order, enough to tell which booking is its own. */
export interface BookingLine {
  id: number;
  product_id?: number | null;
  product_variant_id?: number | null;
}

/**
 * QUI-1152 — booking of a line, only when it is unambiguous: the only booking of
 * the same product (and a compatible variant) and it fits no other line of the
 * order. Undefined otherwise, so a line never prints another line's booking.
 * Mirror of the frontend `resolveOrderItemBookings` (order detail).
 */
export function lineLiveBooking<B extends LiveLineBooking>(
  line: BookingLine,
  lines: readonly BookingLine[],
  bookings: readonly B[] | null | undefined,
): B | undefined {
  const candidates = (bookings ?? []).filter((b) => bookingFitsLine(b, line));
  if (candidates.length !== 1) return undefined;
  const [booking] = candidates;
  const shared = lines.some((other) => other.id !== line.id && bookingFitsLine(booking, other));
  return shared ? undefined : booking;
}

/**
 * QUI-1152 — short schedule line of a line for print. The live booking wins
 * (the same the order detail shows after rescheduling or reassigning); the
 * marker saved in the note is the fallback.
 */
export function lineBookingSummary(
  notes: string | null | undefined,
  live: LiveLineBooking | null | undefined,
): string | undefined {
  if (!live) return bookingSummaryOf(notes);
  const date =
    live.date instanceof Date && !Number.isNaN(live.date.getTime())
      ? live.date.toISOString().slice(0, 10)
      : live.date;
  return formatBookingSummary({ ...live, date });
}

/**
 * «Reserva 12/12/2026 09:00 · Ana Gómez». A booking without a chosen time (a
 * date-only service saves 00:00 to 00:00) prints only the date.
 */
function formatBookingSummary(data: Record<string, unknown>): string | undefined {
  const { date, start_time, end_time, provider_name } = data;
  const day = typeof date === 'string' ? /^(\d{4})-(\d{2})-(\d{2})/.exec(date) : null;
  const start = typeof start_time === 'string' ? start_time.slice(0, 5) : '';
  const end = typeof end_time === 'string' ? end_time.slice(0, 5) : '';
  const when = [
    day ? `${day[3]}/${day[2]}/${day[1]}` : '',
    isTimelessBooking(start, end) ? '' : start,
  ]
    .filter(Boolean)
    .join(' ');
  const who = typeof provider_name === 'string' ? provider_name.trim() : '';
  if (!when && !who) return undefined;
  return [when ? `Reserva ${when}` : 'Reserva', who].filter(Boolean).join(' · ');
}

/**
 * A date-only booking (tours of one or more days) has no chosen time: the server
 * saves 00:00 and the end lands on 00:00 too. Mirror of the frontend rule.
 */
function isTimelessBooking(start: string, end: string): boolean {
  return start === '00:00' && (!end || end === '00:00');
}

function bookingFitsLine(booking: LiveLineBooking, line: BookingLine): boolean {
  if (line.product_id == null || booking.product_id !== line.product_id) return false;
  return (
    !line.product_variant_id ||
    !booking.product_variant_id ||
    booking.product_variant_id === line.product_variant_id
  );
}

function bookingMarkerSpans(text: string): BookingMarkerSpan[] {
  const spans: BookingMarkerSpan[] = [];
  let from = 0;
  for (;;) {
    const start = text.indexOf(MARKER_OPEN, from);
    if (start < 0) return spans;
    const body = start + MARKER_OPEN.length;
    const end = markerEnd(text, body);
    if (end < 0) {
      from = body;
      continue;
    }
    spans.push({ start, end });
    from = end;
  }
}

/** Index right after the `]` that closes a marker whose JSON starts at `body`; -1 when there is none. */
function markerEnd(text: string, body: number): number {
  const close = jsonObjectEnd(text, body);
  if (close >= 0 && text[close] === ']') return close + 1;
  LEGACY_BODY.lastIndex = body;
  return LEGACY_BODY.test(text) ? LEGACY_BODY.lastIndex : -1;
}

/** Index right after the `}` that closes the JSON object at `from`; -1 when it is not balanced. */
function jsonObjectEnd(text: string, from: number): number {
  if (text[from] !== '{') return -1;
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') {
      inString = true;
    } else if (ch === '{' || ch === '[') {
      depth++;
    } else if (ch === '}' || ch === ']') {
      depth--;
      if (depth === 0) return ch === '}' ? i + 1 : -1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}
