import { panelClock } from '../../../../../../../shared/utils/panel-reading.util';
import { isBookedPlan } from '../../../../../../../shared/utils/plan-quote.util';
import type { SchedulerBookingPayload } from '../../../../reservations/utils/scheduler-booking.util';
import { isDateOnlyBookingService } from '../../../../reservations/utils/service-duration.util';
import type {
  ChatBookingService,
  ChatOrderDraftReservation,
  CreateChatBookingRequest,
} from './chat-order.interface';

/** QUI-1516 · What the window creates with the messages. */
export type ChatOrderTarget = 'order' | 'booking' | 'both';

/** The server takes 3000: the rest is for what the window adds. */
const MAX_BOOKING_NOTE = 1000;

/** Fields the messages can fill; the person changes any of them. */
type ReadField = 'product_id' | 'date' | 'time' | 'people' | 'table_id' | 'note';

export interface ChatBookingForm {
  product_id: number | null;
  variant_id: number | null;
  date: string;
  time: string;
  people: number | null;
  table_id: number | null;
  note: string;
  /** What only the calendar chooses; it goes away with another service, day or hour. */
  scheduled: ChatBookingSchedule | null;
  /** Changed by the person: another reading never replaces it. */
  touched: ReadonlySet<ReadField>;
}

export type ChatBookingSchedule = Pick<
  CreateChatBookingRequest,
  | 'end_time'
  | 'provider_id'
  | 'station_id'
  | 'service_location_type'
  | 'departure_id'
  | 'pax_adults'
  | 'pax_children'
>;

export function emptyBooking(): ChatBookingForm {
  return {
    product_id: null,
    variant_id: null,
    date: '',
    time: '',
    people: null,
    table_id: null,
    note: '',
    scheduled: null,
    touched: new Set(),
  };
}

/** Applies a change; another service, day or hour drops what the calendar had chosen. */
function patch(form: ChatBookingForm, change: Partial<ChatBookingForm>): ChatBookingForm {
  const next = { ...form, ...change };
  const service = next.product_id !== form.product_id;
  if (service && change.variant_id === undefined) next.variant_id = null;
  const moved =
    service ||
    next.variant_id !== form.variant_id ||
    next.date !== form.date ||
    next.time !== form.time;
  if (moved && change.scheduled === undefined) next.scheduled = null;
  return next;
}

/** A change of the person. */
export function editBooking(form: ChatBookingForm, change: Partial<ChatBookingForm>): ChatBookingForm {
  const touched = new Set([...form.touched, ...(Object.keys(change) as ReadField[])]);
  return { ...patch(form, change), touched };
}

/** Another reading: it only fills what the person did not change. */
export function readBooking(
  form: ChatBookingForm,
  read: ChatOrderDraftReservation | null | undefined,
): ChatBookingForm {
  if (!read) return form;
  const said: Pick<ChatBookingForm, ReadField> = {
    product_id: read.product_id,
    date: read.date ?? '',
    time: read.time ?? '',
    people: read.people,
    table_id: read.table_id,
    note: read.note ?? '',
  };
  const change = Object.fromEntries(
    Object.entries(said).filter(([field]) => !form.touched.has(field as ReadField)),
  ) as Partial<ChatBookingForm>;
  return patch(form, change);
}

const positive = (value: unknown): number | undefined => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : undefined;
};

/** What the person confirmed in the calendar. */
export function scheduleBooking(form: ChatBookingForm, payload: SchedulerBookingPayload): ChatBookingForm {
  const adults = payload.pax_adults;
  const children = payload.pax_children;
  return editBooking(form, {
    product_id: form.product_id,
    date: String(payload.date).slice(0, 10),
    time: payload.timeless ? '' : String(payload.start_time ?? '').slice(0, 5),
    note: payload.notes ?? '',
    ...(adults != null ? { people: Number(adults) + Number(children ?? 0) } : {}),
    scheduled: {
      end_time: payload.timeless ? undefined : String(payload.end_time ?? '').slice(0, 5) || undefined,
      provider_id: positive(payload.provider_id),
      station_id: positive(payload.station_id),
      service_location_type: payload.service_location_type,
      departure_id: positive(payload.departure_id),
      pax_adults: adults != null ? Number(adults) : undefined,
      pax_children: children != null ? Number(children) : undefined,
    },
  });
}

const variantOf = (form: ChatBookingForm, service: ChatBookingService | null) =>
  service?.product_variants.find(({ id }) => id === form.variant_id) ?? null;

/** Group packages count their people by type: only the calendar asks them. */
export function isPackageBooking(form: ChatBookingForm, service: ChatBookingService | null): boolean {
  return isBookedPlan(service, variantOf(form, service));
}

/** Packages and stations have more to choose than a day and an hour. */
export function needsCalendar(form: ChatBookingForm, service: ChatBookingService | null): boolean {
  return service?.requires_station === true || isPackageBooking(form, service);
}

/** First thing missing of the reservation. */
export function bookingIssue(
  form: ChatBookingForm,
  service: ChatBookingService | null,
  today: string,
  /** The agenda says that hour is not free. */
  busy = false,
): string | null {
  if (!service) return 'Elige el servicio de la reserva.';
  if (service.product_variants.length && !variantOf(form, service)) return 'Elige la opción de la reserva.';
  if (needsCalendar(form, service) && !form.scheduled) return 'Elige la reserva en el calendario.';
  if (!form.date) return 'Elige la fecha de la reserva.';
  if (today && form.date < today) return 'La fecha de la reserva ya pasó: elige otra.';
  if (!form.time && !isDateOnlyBookingService(service)) return 'Elige la hora de la reserva.';
  // Nobody would attend it; with a professional chosen in the calendar, the agenda decides.
  if (busy && service.needs_provider && !form.scheduled?.provider_id) {
    return 'Ningún profesional está libre a esa hora: elige otra.';
  }
  // The calendar lets write a longer one.
  if (form.note.length > MAX_BOOKING_NOTE) return `Acorta la nota de la reserva: máximo ${MAX_BOOKING_NOTE} caracteres.`;
  return null;
}

/** Body without what is not chosen. `extra` are notes the window adds. */
export function bookingRequest(
  form: ChatBookingForm,
  service: ChatBookingService,
  extra: ReadonlyArray<string | null>,
): Omit<CreateChatBookingRequest, 'message_ids' | 'client_request_id' | 'confirm_duplicate' | 'customer_id'> {
  const notes = [form.note.trim(), ...extra].filter(Boolean).join(' · ');
  const body = {
    ...form.scheduled,
    product_id: service.id,
    product_variant_id: form.variant_id ?? undefined,
    date: form.date,
    start_time: isDateOnlyBookingService(service) ? undefined : form.time || undefined,
    people: isPackageBooking(form, service) ? undefined : (form.people ?? undefined),
    table_id: form.table_id ?? undefined,
    notes: notes || undefined,
  };
  return Object.fromEntries(
    Object.entries(body).filter(([, value]) => value !== undefined),
  ) as typeof body;
}

/** «viernes, 25 de diciembre» of a `YYYY-MM-DD`, without moving the day. */
export function dayLabel(date: string): string {
  const day = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(day.getTime())) return '';
  return day.toLocaleDateString('es-CO', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
}

const PHRASE_LABELS = [
  ['service', 'Servicio'], ['date', 'Fecha'], ['time', 'Hora'], ['people', 'Personas'],
  ['place', 'Lugar'], ['note', 'Nota'],
] as const;

/** Phrases other than the one that asks for the reservation, with what came from each one. */
export function bookingPhrases(
  read: ChatOrderDraftReservation | null | undefined,
): Array<{ label: string; phrase: string }> {
  const labels = new Map<string, string[]>();
  for (const [field, label] of PHRASE_LABELS) {
    const phrase = read?.phrases?.[field];
    if (!phrase || phrase.includes(read.phrase)) continue;
    labels.set(phrase, [...(labels.get(phrase) ?? []), label]);
  }
  return [...labels].map(([phrase, names]) => ({ label: names.join(', '), phrase }));
}

/** «viernes, 25 de diciembre, 8:00 p. m.» */
export function bookingWhen(booking: { date: string; start_time: string }): string {
  return [dayLabel(booking.date), booking.start_time ? hourLabel(booking.start_time) : null]
    .filter(Boolean)
    .join(', ');
}

/** «8:00 p. m.», or as the store reads the hours. */
export function hourLabel(time: string): string {
  const [hour, minute] = time.split(':');
  if (!minute) return time;
  const value = Number(hour);
  return panelClock(time.slice(0, 5), `${value % 12 || 12}:${minute.slice(0, 2)} ${value < 12 ? 'a. m.' : 'p. m.'}`);
}

const minutesOf = (time: string): number => {
  const [hour, minute] = time.split(':').map(Number);
  return hour * 60 + (minute || 0);
};

/** The free hours closest to the one asked, in the order of the day. */
export function nearestHours(hours: readonly string[], time: string, count: number): string[] {
  const unique = [...new Set(hours.map((hour) => hour.slice(0, 5)))].sort();
  if (!time) return unique.slice(0, count);
  const wanted = minutesOf(time);
  return unique
    .sort((a, b) => Math.abs(minutesOf(a) - wanted) - Math.abs(minutesOf(b) - wanted))
    .slice(0, count)
    .sort();
}
