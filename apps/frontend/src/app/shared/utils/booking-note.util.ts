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
  start_time: string | null;
  end_time: string | null;
  provider_name: string | null;
  station_name: string | null;
  pax_adults: number | null;
  pax_children: number | null;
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
 * Short pills of a schedule, each with its tooltip: date, time, professional,
 * station and people. Only the data the schedule carries.
 */
export function bookingNotePills(
  note: BookingNote | null,
  formatDate: (date: string) => string,
): BookingNotePill[] {
  if (!note) return [];
  const pills: BookingNotePill[] = [];
  if (note.date && isIsoDate(note.date)) {
    const date = formatDate(note.date);
    if (date) {
      pills.push({ key: 'date', icon: 'calendar', label: date, hint: `Fecha de la reserva: ${date}` });
    }
  }
  const start = timeOf(note.start_time);
  if (start) {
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
