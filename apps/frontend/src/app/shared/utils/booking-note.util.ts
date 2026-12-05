import type { IconName } from '../components/icon/icons.registry';

/**
 * QUI-1152 — schedule of a service line saved inside its note.
 *
 * The POS stores the schedule of a service line as `[BOOKING:{...}]` inside
 * `order_items.notes` (`pos-payment.service`). It is internal data: a person sees
 * the text somebody wrote and the schedule as short pills (date, time,
 * professional, people), never the JSON. The receipt strips the same marker
 * (`stripBookingMarker`, backend).
 */
const BOOKING_MARKER = /\[BOOKING:(\{.*?\})\]/g;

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
  const text = (notes ?? '').replace(BOOKING_MARKER, '').trim();
  return text || null;
}

/** Schedule saved in the note (first readable marker); null without one. */
export function parseBookingNote(notes: string | null | undefined): BookingNote | null {
  if (!notes || !notes.includes('[BOOKING:')) return null;
  for (const match of notes.matchAll(BOOKING_MARKER)) {
    let raw: unknown;
    try {
      raw = JSON.parse(match[1]);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object') continue;
    const data = raw as Record<string, unknown>;
    return {
      date: textOf(data['date']),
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
  if (note.date) {
    const date = formatDate(note.date);
    pills.push({ key: 'date', icon: 'calendar', label: date, hint: `Fecha de la reserva: ${date}` });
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

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

function countOf(value: unknown): number | null {
  const n = Number(value);
  return value != null && Number.isFinite(n) && n >= 0 ? n : null;
}

/** «09:00» from «09:00» or «09:00:00»; null for anything else. */
function timeOf(value: string | null): string | null {
  const match = value?.match(/^(\d{1,2}:\d{2})/);
  return match ? match[1] : null;
}
