import type { IconName } from '../components/icon/icons.registry';

/**
 * QUI-1152 — schedule of a service line saved inside its note.
 *
 * The POS stores the schedule of a service line as `[BOOKING:{...}]` inside
 * `order_items.notes` (`pos-payment.service`). It is internal data: a person sees
 * the text somebody wrote and the schedule as short pills (date, time,
 * professional, people), never the JSON. The receipt strips the same marker
 * (`stripBookingMarker`, backend).
 *
 * The JSON is scanned with balanced braces and string escapes, so free text
 * inside it (`"notes":"a}]b"`) never cuts the marker and leaves JSON visible.
 * Mirror of backend `common/utils/booking-note-marker.util.ts`.
 */
const MARKER_OPEN = '[BOOKING:';
/** Legacy reading for a marker whose JSON is not balanced. */
const LEGACY_BODY = /\{.*?\}\]/y;

interface BookingMarkerSpan {
  start: number;
  end: number;
  json: string;
}

export interface BookingNote {
  date: string | null;
  /** Return date of a multi-day booking; only the live booking carries it. */
  end_date?: string | null;
  start_time: string | null;
  end_time: string | null;
  provider_name: string | null;
  station_name: string | null;
  pax_adults: number | null;
  pax_children: number | null;
  /** Status of the live booking, already in Spanish; the marker has none. */
  status_label?: string | null;
}

/**
 * Booking of a line as the store has it now: after rescheduling, changing the
 * professional or cancelling, only `bookings` changes; the marker in the note
 * keeps the values of the sale.
 */
export interface LiveBooking {
  date: string;
  end_date?: string | null;
  start_time: string;
  end_time: string;
  /** Display name of the professional; empty or null when nobody is assigned. */
  provider_name: string | null;
  status_label?: string | null;
  pax_adults?: number | null;
  pax_children?: number | null;
}

export interface BookingNotePillOptions {
  /**
   * The row already shows the start date and time (its «Cita» chip): the time
   * pill and a single-day date pill would repeat it. A multi-day range stays.
   */
  startShown?: boolean;
}

export type BookingNotePillKey = 'date' | 'time' | 'provider' | 'station' | 'people';

export interface BookingNotePill {
  key: BookingNotePillKey;
  icon: IconName;
  label: string;
  hint: string;
}

/** Text a person wrote in the note, without the schedule marker; null when there is none. */
export function bookingNoteText(notes: string | null | undefined): string | null {
  const text = notes ?? '';
  let rest = '';
  let from = 0;
  for (const span of bookingMarkerSpans(text)) {
    rest += text.slice(from, span.start);
    from = span.end;
  }
  rest = (rest + text.slice(from)).trim();
  return rest || null;
}

/** Schedule saved in the note (first readable marker); null without one. */
export function parseBookingNote(notes: string | null | undefined): BookingNote | null {
  if (!notes || !notes.includes(MARKER_OPEN)) return null;
  for (const span of bookingMarkerSpans(notes)) {
    let raw: unknown;
    try {
      raw = JSON.parse(span.json);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const data = raw as Record<string, unknown>;
    return {
      date: dateOf(data['date']),
      start_time: textOf(data['start_time']),
      end_time: textOf(data['end_time']),
      provider_name: textOf(data['provider_name']),
      station_name: textOf(data['station_name']),
      pax_adults: countOf(data['pax_adults']),
      pax_children: countOf(data['pax_children']),
    };
  }
  return null;
}

/**
 * Schedule to show for a line. The live booking wins (date, time, professional
 * and status in force after rescheduling, reassigning or cancelling); the
 * marker saved in the note is only the fallback: for a line without an
 * unambiguous booking, and for what the booking does not store (station, and
 * group size when the booking has none).
 */
export function currentBookingNote(
  live: LiveBooking | null,
  marker: BookingNote | null,
): BookingNote | null {
  if (!live) return marker;
  const livePax = live.pax_adults != null || live.pax_children != null;
  return {
    date: dateOf(live.date),
    end_date: dateOf(live.end_date),
    start_time: textOf(live.start_time),
    end_time: textOf(live.end_time),
    provider_name: textOf(live.provider_name),
    station_name: marker?.station_name ?? null,
    pax_adults: livePax ? countOf(live.pax_adults) : (marker?.pax_adults ?? null),
    pax_children: livePax ? countOf(live.pax_children) : (marker?.pax_children ?? null),
    status_label: textOf(live.status_label),
  };
}

/**
 * Short pills of a schedule, each with its tooltip: date, time, professional,
 * station and people. Only the data the schedule carries.
 */
export function bookingNotePills(
  note: BookingNote | null,
  formatDate: (date: string) => string,
  options: BookingNotePillOptions = {},
): BookingNotePill[] {
  if (!note) return [];
  const pills: BookingNotePill[] = [];
  const status = note.status_label ? `. Estado: ${note.status_label}` : '';
  if (note.date && isIsoDate(note.date)) {
    const date = formatDate(note.date);
    const endDate =
      note.end_date && isIsoDate(note.end_date) && note.end_date.slice(0, 10) !== note.date.slice(0, 10)
        ? formatDate(note.end_date)
        : '';
    if (date && endDate) {
      pills.push({
        key: 'date',
        icon: 'calendar',
        label: `${date} – ${endDate}`,
        hint: `Fechas de la reserva: del ${date} al ${endDate}${status}`,
      });
    } else if (date && !options.startShown) {
      pills.push({ key: 'date', icon: 'calendar', label: date, hint: `Fecha de la reserva: ${date}${status}` });
    }
  }
  const start = options.startShown ? null : timeOf(note.start_time);
  // A date-only booking (tours of one or more days) has no chosen time: no «00:00» pill.
  if (start && !isTimelessBooking(note.start_time, note.end_time)) {
    const end = timeOf(note.end_time);
    pills.push({
      key: 'time',
      icon: 'clock',
      label: end ? `${start} – ${end}` : start,
      hint: end ? `Hora de la reserva: de ${start} a ${end}` : `Hora de la reserva: ${start}`,
    });
  }
  if (note.provider_name) {
    pills.push({
      key: 'provider',
      icon: 'user',
      label: note.provider_name,
      hint: `Profesional: ${note.provider_name}`,
    });
  }
  if (note.station_name) {
    pills.push({
      key: 'station',
      icon: 'map-pin',
      label: note.station_name,
      hint: `Estación: ${note.station_name}`,
    });
  }
  const adults = note.pax_adults ?? 0;
  const children = note.pax_children ?? 0;
  const people = adults + children;
  if (people > 0) {
    const parts: string[] = [];
    if (adults) parts.push(`${adults} ${adults === 1 ? 'adulto' : 'adultos'}`);
    if (children) parts.push(`${children} ${children === 1 ? 'niño' : 'niños'}`);
    pills.push({
      key: 'people',
      icon: 'users',
      label: `${people} ${people === 1 ? 'persona' : 'personas'}`,
      hint: `Personas: ${parts.join(' y ')}`,
    });
  }
  return pills;
}

/**
 * A date-only booking (service of one or more days, free booking) has no chosen
 * time: the server saves 00:00 and the end lands on 00:00 too. Such a booking
 * shows its date only, never «00:00». An arrival time (08:00) is a real time.
 * Mirror of backend `common/utils/booking-note-marker.util.ts`.
 */
export function isTimelessBooking(
  start: string | null | undefined,
  end: string | null | undefined,
): boolean {
  const from = timeOf(start ?? null);
  const to = timeOf(end ?? null);
  return from === '00:00' && (!to || to === '00:00');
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
    spans.push({ start, end, json: text.slice(body, end - 1) });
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

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function dateOf(value: unknown): string | null {
  const text = textOf(value);
  return text && isIsoDate(text) ? text : null;
}

function isIsoDate(value: string): boolean {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

function countOf(value: unknown): number | null {
  if (value == null || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** «09:00» from «09:00» or «09:00:00»; null for anything else. */
function timeOf(value: string | null): string | null {
  const match = value?.match(/^(\d{1,2}:\d{2})/);
  return match ? match[1] : null;
}
