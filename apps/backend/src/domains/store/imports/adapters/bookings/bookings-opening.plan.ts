import { addDaysToDateString, bookingEndDateFor, bookingMinuteSpan, coversSpan, durationEnd, isMultiDaySpan, spansOverlap, toMinutes, type ClockWindow } from '@common/utils/schedule-window.util';
import type { FieldSpec, ImportDecisionKind, ImportRowIssue, ImportStagingRow } from '../../contracts/imports-contract';
import { documentKey, nameKey, phoneKey } from '../../match/import-existing.core';
import { cellText, parseNumberCell } from '../../normalize/value-parsers';
import { BOOKING_SERVICE_CARD, importDecisionKey, type AdvanceRoute, type ImportTargetCard } from '../../staging/staging.types';
import { formatAmount } from '../accounting/opening-balances.plan';

/**
 * Rules of the future bookings (odd/tasks/importador-universal.md §18.3, unit
 * u6-11). Pure: no database. The preview and the load decide with them; the
 * writer (`ReservationsService.create`) has the last word on every hour.
 */

export const BOOKINGS_OPENING_FIELDS: readonly FieldSpec[] = [
  {
    key: 'date',
    label: 'Fecha',
    type: 'date',
    required: true,
    synonyms: ['fecha', 'fecha cita', 'fecha de la cita', 'fecha reserva', 'fecha de reserva', 'fecha de la reserva', 'dia', 'dia de la cita', 'date'],
    examples: ['15/01/2027'],
    description: 'Día de la cita. Las que ya pasaron no se cargan: quedan en tus datos anteriores.',
  },
  {
    key: 'time',
    label: 'Hora',
    type: 'string',
    required: false,
    max_length: 40,
    synonyms: ['hora', 'hora cita', 'hora de la cita', 'hora inicio', 'hora de inicio', 'hora inicial', 'inicio', 'desde', 'time'],
    examples: ['10:00', '2:30 p. m.', '10:00 - 11:00'],
    description: 'Hora en que empieza, en la hora de tu tienda. También puede decir en cuál termina.',
  },
  {
    key: 'end_time',
    label: 'Hora de fin',
    type: 'string',
    required: false,
    max_length: 40,
    synonyms: ['hora fin', 'hora de fin', 'hora final', 'fin', 'hasta', 'termina'],
    examples: ['11:00'],
    description: 'Si no viene, la cita dura lo que dura el servicio.',
  },
  {
    key: 'service',
    label: 'Servicio',
    type: 'reference',
    required: true,
    max_length: 255,
    synonyms: ['servicio', 'nombre del servicio', 'servicio reservado', 'tratamiento', 'procedimiento', 'actividad', 'service'],
    examples: ['Corte de cabello'],
    description: 'Nombre o código de un servicio de Vendix que se agenda.',
  },
  {
    key: 'provider',
    label: 'Responsable',
    type: 'reference',
    required: false,
    max_length: 200,
    synonyms: ['responsable', 'profesional', 'especialista', 'estilista', 'barbero', 'medico', 'doctor', 'terapeuta', 'empleado', 'atendido por', 'atiende', 'agenda de', 'provider'],
    examples: ['Ana Ruiz'],
    description: 'Profesional de Vendix que atiende la cita.',
  },
  {
    key: 'customer_document',
    label: 'Documento del cliente',
    type: 'document',
    required: false,
    max_length: 50,
    synonyms: ['documento', 'documento cliente', 'documento del cliente', 'numero de documento', 'cedula', 'nit', 'identificacion'],
    examples: ['1020304050'],
  },
  {
    key: 'customer_name',
    label: 'Cliente',
    type: 'string',
    required: false,
    max_length: 200,
    synonyms: ['cliente', 'nombre cliente', 'nombre del cliente', 'paciente', 'contacto', 'nombre', 'nombre completo', 'customer'],
    examples: ['Juan Pérez'],
    description: 'Si no es cliente de la tienda, la cita queda a su nombre como contacto.',
  },
  {
    key: 'customer_phone',
    label: 'Teléfono del cliente',
    type: 'phone',
    required: false,
    max_length: 40,
    synonyms: ['telefono', 'telefono cliente', 'telefono del cliente', 'celular', 'movil', 'whatsapp', 'phone'],
    examples: ['3001234567'],
  },
  {
    key: 'customer_email',
    label: 'Correo del cliente',
    type: 'email',
    required: false,
    max_length: 255,
    synonyms: ['correo', 'correo cliente', 'correo del cliente', 'correo electronico', 'email', 'e mail'],
    examples: ['juan@correo.com'],
  },
  {
    key: 'status',
    label: 'Estado',
    type: 'string',
    required: false,
    max_length: 60,
    synonyms: ['estado', 'estado cita', 'estado de la cita', 'estado reserva', 'estado de la reserva', 'status'],
    examples: ['Confirmada', 'Pendiente'],
    description: 'Una cita cancelada o ya atendida no se carga. Sin estado, entra confirmada.',
  },
  {
    key: 'advance',
    label: 'Anticipo',
    type: 'money',
    required: false,
    synonyms: ['anticipo', 'abono', 'abonado', 'valor anticipo', 'sena', 'deposito', 'pago anticipado'],
    examples: ['50.000'],
    description: 'No entra con la cita: se carga aparte como saldo a favor del cliente.',
  },
  {
    key: 'notes',
    label: 'Notas',
    type: 'text',
    required: false,
    synonyms: ['notas', 'nota', 'observaciones', 'observacion', 'comentarios', 'motivo', 'notes'],
  },
];

export const BOOKINGS_DECISION_KINDS = ['relation'] as const satisfies readonly ImportDecisionKind[];
export const LEAVE_OUT = 'leave_out';
const SERVICE_OPTION = 'service:';
/** Asked at a time: the next ones come as these are answered. */
const MAX_CARDS = 30;
const MAX_OPTIONS = 100;
const DEFAULT_MINUTES = 60;

// ─── What the store has ─────────────────────────────────────────────────────

export interface BookableService {
  id: number;
  name: string;
  sku: string | null;
  /** Why it takes no booking of an import; `null` = it does. */
  refused: string | null;
  minutes: number | null;
  /** Booked by date: the hour is optional and this is the one it takes. */
  arrival: string | null;
  /** Several people share one hour of it: the writer counts them. */
  seats: boolean;
  /** Requires a professional: without one in the row, the writer looks for who is free. */
  assigns: boolean;
  /** Professionals that offer it. */
  providers: ReadonlySet<number>;
}

export interface BookingProvider {
  id: number;
  names: readonly string[];
  is_active: boolean;
  /** May hold several bookings at the same time. */
  concurrent: boolean;
}

export interface BookingCustomer {
  /** `null`: a row of this same import, which loads before. */
  id: number | null;
  names: readonly string[];
  /** As the store writes the name; `names` are only to compare. */
  label?: string;
  /** Of a row of this import: the name the sheets of balances know them by. */
  party_name?: string;
  document: string | null;
  phone: string | null;
  email: string | null;
}

/** A booking that takes its hour: of the agenda, or of a row before. */
export interface AgendaEntry {
  date: string;
  end_date: string | null;
  start_time: string;
  end_time: string;
  product_id: number | null;
  provider_id: number | null;
  person: string | null;
  /** «la reserva BKG-20270115-0001», «la fila 3». */
  label: string;
  stored: boolean;
}

/** Finds in one step what several rows ask for: a file may bring thousands of bookings. */
class Lookup<T> {
  private readonly found = new Map<string, T[]>();
  constructor(items: Iterable<T>, keysOf: (item: T) => readonly (string | null)[]) {
    for (const item of items) for (const key of new Set(keysOf(item))) if (key) this.found.set(key, [...(this.found.get(key) ?? []), item]);
  }
  of(key: string | null): readonly T[] {
    return (key && this.found.get(key)) || [];
  }
}

/** The bookings by each day they take. */
export class Agenda {
  private readonly days = new Map<string, AgendaEntry[]>();
  constructor(entries: Iterable<AgendaEntry> = []) {
    for (const entry of entries) this.add(entry);
  }

  add(entry: AgendaEntry): void {
    const last = entry.end_date ?? entry.date;
    for (let day = entry.date; day <= last; day = addDaysToDateString(day, 1)) this.days.set(day, [...(this.days.get(day) ?? []), entry]);
  }

  /** The ones that may touch the days of `entry`. */
  near(entry: Pick<AgendaEntry, 'date' | 'end_date'>): AgendaEntry[] {
    const out = new Set<AgendaEntry>();
    const last = entry.end_date ?? entry.date;
    for (let day = entry.date; day <= last; day = addDaysToDateString(day, 1)) for (const other of this.days.get(day) ?? []) out.add(other);
    return [...out];
  }
}

export class CustomerDirectory {
  readonly by_document: Lookup<BookingCustomer>;
  readonly by_email: Lookup<BookingCustomer>;
  readonly by_phone: Lookup<BookingCustomer>;
  readonly by_name: Lookup<BookingCustomer>;
  constructor(customers: readonly BookingCustomer[]) {
    this.by_document = new Lookup(customers, (c) => [documentKey(c.document)]);
    this.by_email = new Lookup(customers, (c) => [nameKey(c.email)]);
    this.by_phone = new Lookup(customers, (c) => [phoneKey(c.phone)]);
    this.by_name = new Lookup(customers, (c) => c.names.map(nameKey));
  }
}

export class ServiceDirectory {
  private readonly by_name: Lookup<BookableService>;
  private readonly by_sku: Lookup<BookableService>;
  private readonly by_id: ReadonlyMap<string, BookableService>;
  constructor(readonly all: readonly BookableService[]) {
    this.by_name = new Lookup(all, (s) => [nameKey(s.name)]);
    this.by_sku = new Lookup(all, (s) => [nameKey(s.sku)]);
    this.by_id = new Map(all.map((s) => [`${SERVICE_OPTION}${s.id}`, s]));
  }
  /** The ones with that name; without any, the ones with that code. */
  named(name: string): readonly BookableService[] {
    const key = nameKey(name);
    const found = this.by_name.of(key).length > 0 ? this.by_name.of(key) : this.by_sku.of(key);
    // Of an old one switched off and the one that replaced it, the second.
    const open = found.filter((s) => s.refused === null);
    return open.length > 0 ? open : found;
  }
  /** The one an answer of the card chose. */
  chosen(answer: string | undefined): BookableService | null {
    const service = answer ? this.by_id.get(answer) : undefined;
    return service && service.refused === null ? service : null;
  }
}

export interface BookingsCatalog {
  /** Preview only; without it, `apart`. */
  advances?: (row_ref: string) => AdvanceRoute;
  services: ServiceDirectory;
  /** Services other sheets of this import bring ({@link nameKey}); preview only. */
  coming_services: ReadonlySet<string>;
  providers: readonly BookingProvider[];
  customers: CustomerDirectory;
  /** The bookings of the store on those days; the rows that enter are added to it. */
  agenda: Agenda;
  /** In the zone of the store: `YYYY-MM-DD` and `HH:mm`. */
  today: string;
  now: string;
  /** Hours the store opens, by weekday (0 = Sunday); `null` or empty = not known. */
  hours: ReadonlyMap<number, ClockWindow[]> | null;
  /** Whether that professional has the day off; absent = not known. */
  off?: (provider_id: number, date: string) => boolean;
}

// ─── Rows ───────────────────────────────────────────────────────────────────

export interface PlannedBooking {
  /** `null`: the service comes in this same import. */
  product_id: number | null;
  provider_id: number | null;
  customer_id: number | null;
  /** Of the store, or of this same import; `null` when it is only a contact. */
  customer: BookingCustomer | null;
  /** Who books, when it is not a customer. */
  contact: { name: string | null; phone: string | null; email: string | null } | null;
  date: string;
  start_time: string;
  end_time: string;
  status: 'pending' | 'confirmed';
  notes: string | null;
  /**
   * The file says who attends and when: it was already agreed with the
   * customer, so an hour off the grid or the schedule of today also enters.
   * Only the hour of the professional being free is checked.
   */
  agreed: boolean;
  entry: AgendaEntry;
}

export interface BookingOutcome {
  action: 'create' | 'skip' | 'error';
  issues: ImportRowIssue[];
  booking: PlannedBooking | null;
  /** What it brings paid in advance, also when the booking does not enter. */
  advance: number;
  /** Where that money goes, when the booking enters. */
  route?: AdvanceRoute;
}

export interface BookingsPlan {
  /** Its rows, in the order they were decided. */
  sheet: readonly ImportStagingRow[];
  rows: Map<number, BookingOutcome>;
  cards: ImportTargetCard[];
}

const text = (value: unknown): string | null => cellText(value) || null;
const issue = (field: string | undefined, code: string, message: string, severity: 'error' | 'warning' = 'error'): ImportRowIssue => ({
  ...(field ? { field } : {}),
  code,
  message,
  severity,
});
const clock = (minutes: number): string => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
export const shownDay = (date: string): string => date.split('-').reverse().join('/');

/** «10:00», «9:05:00», «2:30 p. m.», «2.30 pm», «14h», «14h30», «9 am». */
const HOUR = String.raw`(\d{1,2})(?:[:h](\d{2})(?::\d{2}(?:\.\d+)?)?|\.(\d{2})(?!\d)| ?(h)(?:oras?|rs?)?)?(?: ?([ap])\.? ?m\.?)?(?: ?hrs?)?`;
/** Before the hour only a date may come: whatever else could be another hour. */
const HOURS = new RegExp(
  String.raw`^(?:(?:\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})(?:t|,? ))?((?:de|desde)(?: las?)? )?${HOUR}(?: ?(?:[-\u2013\u2014/]|(?:a|hasta)(?: las?)?) ?${HOUR})?z?$`,
);

/**
 * «2027-01-15T10:00:00-05:00»: what follows is the zone, not the hour it ends.
 * The hour is the one written, except in UTC, which is not the one of the store.
 */
const ZONED = /^(\d{4}-\d{2}-\d{2}t\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?) ?[+-](\d{2}):?(\d{2})?$/;
/** The same with a space: «10:00:00-05:00» could also be a range. */
const MAYBE_ZONED = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? ?[+-]\d{2}(?::?\d{2})?$/;

interface ReadHour {
  minutes: number;
  /** Neither «a. m.» nor «p. m.», and it could be either. */
  open: boolean;
  half: boolean;
  /** «1h» is also how one writes a duration. */
  bare_h: boolean;
}

function hourOf([hours, colon, dot, alone, half]: readonly (string | undefined)[]): ReadHour | null {
  const minute = colon ?? dot;
  if (hours === undefined || (minute === undefined && !alone && !half)) return null;
  let hour = Number(hours);
  if (half) {
    if (hour < 1 || (hour > 12 && half === 'a')) return null;
    // «14:30 p. m.» is already in 24 hours.
    if (hour <= 12) hour = (hour % 12) + (half === 'p' ? 12 : 0);
  }
  if (hour > 23 || Number(minute ?? 0) > 59) return null;
  return { minutes: hour * 60 + Number(minute ?? 0), open: !half && hour >= 1 && hour <= 12, half: !!half, bare_h: !!alone };
}

/**
 * The hours a cell says, as `HH:mm`: one («10:00», «2:30 p. m.», «14h»,
 * «2027-01-15T10:00», the fraction of a day Excel keeps) or a range («10:00 -
 * 11:00», «de 2:30 pm a 3:30 pm»). `null` = it says none, or it can be read
 * two ways («9», «2:00 - 3:00 pm», «10:00 1h»): an hour is never guessed.
 */
export function parseHours(raw: unknown): { start: string; end: string | null } | null {
  const written = cellText(raw);
  if (/^0?[.,]\d+$/.test(written)) {
    const minutes = Math.round(Number(written.replace(',', '.')) * 1440);
    return minutes < 1440 ? { start: clock(minutes), end: null } : null;
  }
  const said = written.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[\s\u00a0\u202f]+/g, ' ').trim();
  const zoned = ZONED.exec(said);
  if (MAYBE_ZONED.test(said) || (zoned && Number(zoned[2]) === 0 && Number(zoned[3] ?? 0) === 0)) return null;
  const found = HOURS.exec(zoned ? zoned[1] : said);
  if (!found) return null;
  const start = hourOf(found.slice(2, 7));
  if (!start) return null;
  if (found[7] === undefined) return found[1] ? null : { start: clock(start.minutes), end: null };
  const end = hourOf(found.slice(7, 12));
  if (!end || (end.bare_h && !start.bare_h)) return null;
  // «2:00 - 3:00 pm»: the other one may be of the morning or of the afternoon.
  if (start.half !== end.half && (start.open || end.open)) return null;
  return { start: clock(start.minutes), end: clock(end.minutes) };
}

/** The hour of a cell that takes only one: a range is not one. */
export function parseClock(raw: unknown): string | null {
  const read = parseHours(raw);
  return read && read.end === null ? read.start : null;
}

/** From the start of a word: «Desactivada» is not «Activa», nor «Incompleta» «Completa». */
const starts = (words_: string): RegExp => new RegExp(`(?<![a-z0-9ñ])(?:${words_})`);
/** «No atendida» is not «Atendida». */
const unless = (words_: string): RegExp => new RegExp(`(?<!(?:^| )(?:no|sin) (?:fue |ha sido )?)(?<![a-z0-9ñ])(?:${words_})`);
const CANCELLED = unless('cancel|anulad|rechazad|eliminad|borrad|inactiv');
const EXPIRED = unless('vencid|expirad|caducad');
const MISSED = starts('no asist|no[ -]?show|inasist|no se presento|incumplid|ausente');
const ATTENDED = unless('atendid|asistio|asistid|complet|finaliz|realizad|cumplid|terminad|cerrad');
const PENDING = starts('pendient|por confirmar|sin confirmar|no confirmad');
const COMING = starts('confirmad|agendad|programad|reservad|activ|aprobad|aceptad|vigente');
/** «Programada (pago completo)»: it was paid, not attended. */
const PAID = /(?<![a-z0-9ñ])(?:pagad[oa] complet|(?:pago|abono|anticipo) (?:total )?(?:complet|realizad|cancelad))[a-z]*/g;

/** What the status of the previous system means here; `unknown` = none of the known ones. */
export function readStatus(raw: unknown): { status: 'pending' | 'confirmed'; unknown?: true } | { over: string } {
  const whole = nameKey(raw) ?? '';
  const said = whole.replace(PAID, '');
  if (CANCELLED.test(said)) return { over: 'cancelada' };
  if (EXPIRED.test(said)) return { over: 'vencida' };
  if (MISSED.test(said)) return { over: 'sin asistencia' };
  if (ATTENDED.test(said)) return { over: 'ya atendida' };
  if (PENDING.test(said)) return { status: 'pending' };
  const known = whole === '' || (COMING.test(said) && !/(^| )(no|sin) /.test(said));
  return { status: 'confirmed', ...(known ? {} : { unknown: true as const }) };
}

/** A reason that also says the money it brought, so it is not lost in silence. */
export const withAdvance = (message: string, advance: number): string =>
  advance > 0 ? `${message}${/[.!?]$/.test(message) ? '' : '.'} Traía un anticipo de $${formatAmount(advance)}: cárgalo como «Saldos a favor».` : message;

/** What a booking that enters says of the money it brings. */
function advanceMessage(advance: number, route: AdvanceRoute, is_customer: boolean): string {
  const what = `El anticipo de $${formatAmount(advance)}`;
  if (route === 'table') return `${what} va en «Saldos a favor», en esta misma importación: revísalo en esa tabla.`;
  if (route === 'stuck') return `${what} todavía no puede cargar: corrígelo en la tabla «Saldos a favor».`;
  if (route === 'left') return `${what} no se carga: así lo elegiste en la tabla «Saldos a favor».`;
  if (route === 'denied') return `${what} no entra: no tienes permiso para cargar saldos a favor. La cita sí entra; pídele a quien tenga el permiso que cargue el anticipo como «Saldos a favor».`;
  const how = is_customer
    ? 'cárgalo como «Saldos a favor» para que el cliente lo pueda usar.'
    : 'es un saldo a favor, y quien reserva no es cliente. Primero créalo en Clientes y luego cárgalo como «Saldos a favor».';
  return `${what} no entra con la cita: ${how}`;
}

// ─── Services ───────────────────────────────────────────────────────────────

const words = (value: string): string[] => (nameKey(value) ?? '').split(/[^a-z0-9ñ]+/).filter((word) => word.length > 2);

/** The services to choose from, the most alike first. */
function optionsFor(name: string, services: readonly BookableService[]): BookableService[] {
  const wanted = words(name);
  const alike = (service: BookableService) =>
    words(service.name).filter((word) => wanted.some((other) => word.startsWith(other) || other.startsWith(word))).length;
  return services
    .filter((s) => s.refused === null)
    .map((service) => ({ service, score: alike(service) }))
    .sort((a, b) => b.score - a.score || a.service.name.localeCompare(b.service.name))
    .slice(0, MAX_OPTIONS)
    .map(({ service }) => service);
}

export const serviceCardColumn = (name: string): string => `${BOOKING_SERVICE_CARD}${nameKey(name)}`;

function serviceCard(name: string, rows: number, twins: number, services: readonly BookableService[]): ImportTargetCard {
  const options = optionsFor(name, services);
  const citas = rows === 1 ? '1 cita' : `${rows} citas`;
  return {
    kind: 'relation',
    impact: 'low',
    message:
      twins > 1
        ? `Tienes ${twins} servicios llamados «${name}» (${citas}). ¿Cuál es?`
        : `El servicio «${name}» no está en Vendix (${citas}). ¿Cuál es?`,
    options: [
      ...options.map((s) => ({ value: `${SERVICE_OPTION}${s.id}`, label: s.name, ...(s.sku ? { description: s.sku } : {}) })),
      {
        value: LEAVE_OUT,
        label: rows === 1 ? 'No cargar esa cita' : 'No cargar esas citas',
        description: options.length > 0 ? 'Quedan en tus datos anteriores.' : 'Todavía no tienes servicios que se agenden: créalos en Productos y vuelve a revisar.',
      },
    ],
    details: { service: name, rows },
    column: serviceCardColumn(name),
  };
}

// ─── People ─────────────────────────────────────────────────────────────────

const personKey = (customer_id: number | null, name: string | null, phone: string | null): string | null => {
  if (customer_id !== null) return `#${customer_id}`;
  const digits = phoneKey(phone);
  if (digits) return `p:${digits}`;
  const named = nameKey(name);
  return named ? `n:${named}` : null;
};
export const storedPerson = personKey;

/** «Ana» and «Ana Ruiz» may be the same person; «Carlos Ruiz» is another one with the phone of the house. */
const alikeName = (name: string | null, customer: BookingCustomer): boolean => {
  const first = words(name ?? '')[0];
  return first === undefined || customer.names.some((known) => words(known).includes(first));
};

/**
 * The customer a row names: by document, by email, by phone (when the name
 * does not say it is somebody else) or by a name nobody else has. `null` =
 * nobody: the booking keeps the contact.
 */
function customerOf(data: Record<string, unknown>, customers: CustomerDirectory): BookingCustomer | null {
  const document = documentKey(data.customer_document);
  const phone = phoneKey(data.customer_phone);
  const name = text(data.customer_name);
  const one = (found: readonly BookingCustomer[]) => (found.length === 1 ? found[0] : null);
  const byDocument = customers.by_document.of(document);
  if (byDocument.length > 0) return one(byDocument);
  // Somebody with ANOTHER document is another person, whatever else they share.
  const open = (found: readonly BookingCustomer[]) => (document ? found.filter((c) => !documentKey(c.document)) : found);
  const byEmail = open(customers.by_email.of(nameKey(data.customer_email))).filter((c) => alikeName(name, c));
  if (byEmail.length > 0) return one(byEmail);
  const byPhone = open(customers.by_phone.of(phone)).filter((c) => alikeName(name, c));
  if (byPhone.length > 0) return one(byPhone);
  // A namesake with another phone is not taken for the same person.
  return one(open(customers.by_name.of(nameKey(name))).filter((c) => !(phone && phoneKey(c.phone))));
}

// ─── Hours ──────────────────────────────────────────────────────────────────

type Clash = { code: string; field: string; message: string; severity: 'error' | 'warning' };

/**
 * What of the agenda touches this booking: the professional is taken, or it
 * is the same booking again (both keep it out); or the customer has another
 * one then, which is only said: a father may book for himself and his son.
 */
export function clashOf(entry: AgendaEntry, agenda: Agenda, provider: BookingProvider | null): Clash | null {
  const span = bookingMinuteSpan(entry, entry.date);
  const at = (other: AgendaEntry) => `el ${shownDay(other.date)} de ${other.start_time} a ${other.end_time} (${other.label})`;
  const busy = agenda.near(entry).filter((other) => spansOverlap(span, bookingMinuteSpan(other, entry.date)));
  const own = provider && !provider.concurrent ? busy.find((other) => other.provider_id === provider.id) : undefined;
  if (own) return { code: 'provider_busy', field: 'time', severity: 'error', message: `${provider!.names[0]} ya tiene una cita ${at(own)}: no se carga para no dejarle dos a la misma hora.` };
  // Two people of one family book with one name: only with two professionals.
  const same = entry.person === null
    ? []
    : busy.filter((other) => other.person === entry.person && !(entry.provider_id !== null && other.provider_id !== null && entry.provider_id !== other.provider_id));
  const again = same.find((other) => entry.product_id !== null && other.product_id === entry.product_id && other.date === entry.date && other.start_time === entry.start_time);
  if (again) {
    return { code: 'customer_busy', field: 'time', severity: 'error', message: `Este cliente ya tiene esta misma cita ${at(again)}: no se carga para no repetirla. Si son dos personas, escribe el nombre o el responsable de cada una.` };
  }
  return same.length > 0
    ? { code: 'customer_busy', field: 'time', severity: 'warning', message: `Este cliente ya tiene otra cita ${at(same[0])}: revisa que no esté repetida.` }
    : null;
}

/** «1 h», «14 h», «1 h 30 min», «10 min». */
const length = (minutes: number): string =>
  [Math.floor(minutes / 60) > 0 ? `${Math.floor(minutes / 60)} h` : '', minutes % 60 > 0 ? `${minutes % 60} min` : ''].filter(Boolean).join(' ');

/** A booking that lasts more than this many times its service is not one that crosses midnight: its hour was read wrong. */
const TOO_LONG = 3;

/** Hours that can be read well and still look wrong: they enter, and the row says it. */
function oddHours(entry: AgendaEntry, service: BookableService | null, provider: BookingProvider | null, written_end: boolean, { hours, off }: BookingsCatalog): ImportRowIssue[] {
  const { startMin, endMin } = bookingMinuteSpan(entry, entry.date);
  const lasts = endMin - startMin;
  const usual = service?.minutes ?? 0;
  if (written_end && usual > 0 && (lasts > usual * TOO_LONG || lasts * TOO_LONG < usual)) {
    return [issue('time', 'booking_length', `La cita dura ${length(lasts)} y «${service!.name}» dura ${length(usual)}: revisa si la hora es de la mañana o de la tarde.`, 'warning')];
  }
  const weekday = new Date(`${entry.date}T00:00:00.000Z`).getUTCDay();
  if (hours && hours.size > 0 && !isMultiDaySpan(lasts) && !coversSpan(hours as Map<number, ClockWindow[]>, weekday, startMin, endMin)) {
    return [issue('time', 'booking_out_of_hours', `De ${entry.start_time} a ${entry.end_time} tu tienda no está abierta ese día: revisa la hora de la cita.`, 'warning')];
  }
  if (provider && off?.(provider.id, entry.date)) {
    return [issue('provider', 'provider_day_off', `${provider.names[0]} no trabaja el ${shownDay(entry.date)} según su horario: revisa el día o el responsable.`, 'warning')];
  }
  return [];
}

// ─── Plan ───────────────────────────────────────────────────────────────────

/** Decides one row over the agenda as it is now; it does not add it. */
export function decideBooking(row: Pick<ImportStagingRow, 'row_ref' | 'row_number' | 'data'>, catalog: BookingsCatalog, answers: Readonly<Partial<Record<string, string>>>): BookingOutcome {
  const data = row.data ?? {};
  const issues: ImportRowIssue[] = [];
  const advance = Math.max(0, data.advance === null || data.advance === undefined ? 0 : typeof data.advance === 'number' ? data.advance : parseNumberCell(cellText(data.advance)) ?? 0);
  // Its reason carries what it brought paid; of several errors, the first: the load keeps that one.
  const out = (action: BookingOutcome['action'], ...more: ImportRowIssue[]): BookingOutcome => {
    const all = [...issues, ...more];
    const why = action === 'skip' ? more[0] : all.find((i) => i.severity === 'error');
    return { action, issues: all.map((i) => (i === why ? { ...i, message: withAdvance(i.message, advance) } : i)), booking: null, advance };
  };
  const skip = (code: string, message: string, field?: string) => out('skip', issue(field, code, message, 'warning'));

  const date = text(data.date);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return out('error', issue('date', date ? 'invalid_date' : 'required', date ? `«${date}» no es una fecha.` : 'Falta la fecha de la cita.'));
  const status = readStatus(data.status);
  if ('over' in status) return skip('booking_over', `No se carga: la cita está ${status.over}. Queda en tus datos anteriores.`, 'status');
  const past = (when: string) => skip('booking_past', `No se carga: la cita era el ${when} y ya pasó. Queda en tus datos anteriores.`, 'date');
  if (date < catalog.today) return past(shownDay(date));
  if (status.unknown) issues.push(issue('status', 'status_unknown', `No reconocemos el estado «${text(data.status)}»: la cita entra confirmada.`, 'warning'));

  // ── Service
  const named = text(data.service);
  if (!named) return out('error', issue('service', 'required', 'Falta el servicio de la cita.'));
  const found = catalog.services.named(named);
  const coming = found.length === 0 && catalog.coming_services.has(nameKey(named) ?? '');
  let service: BookableService | null = found.length === 1 ? found[0] : null;
  if (!service && !coming) {
    const answer = answers[importDecisionKey('relation', serviceCardColumn(named))];
    if (answer === LEAVE_OUT) return skip('excluded_by_decision', `No se carga: elegiste dejar fuera las citas de «${named}».`, 'service');
    service = catalog.services.chosen(answer);
    if (!service) issues.push(issue('service', 'service_missing', found.length > 1 ? `Hay ${found.length} servicios llamados «${named}»: elige cuál es.` : `El servicio «${named}» no existe en Vendix: elige cuál es.`));
  }
  if (service?.refused) issues.push(issue('service', 'service_not_bookable', `«${service.name}» ${service.refused}`));

  // ── Hour
  const written = text(data.time);
  const read = written ? parseHours(written) : null;
  const start = written ? read?.start ?? null : service?.arrival ?? null;
  if (!start) {
    issues.push(
      written
        ? issue('time', 'invalid_time', `«${written}» no es una hora clara: escríbela como 14:30 o 2:30 p. m.`)
        : issue('time', 'required', 'Falta la hora de la cita. Si viene junto con la fecha, parte la columna en dos.'),
    );
  }
  const minutes = service?.minutes || DEFAULT_MINUTES;
  let end = start ? durationEnd(date, start, minutes) : null;
  const until = text(data.end_time);
  const written_end = !isMultiDaySpan(minutes) && (!!until || !!read?.end);
  if (start && written_end) {
    const last = until ? parseClock(until) : read!.end;
    if (!last) issues.push(issue('end_time', 'invalid_time', `«${until}» no es una hora clara: escríbela como 14:30 o 2:30 p. m.`));
    else if (read?.end && read.end !== last) issues.push(issue('end_time', 'invalid_time', `«Hora» dice que termina a las ${read.end} y «Hora de fin» dice ${last}: deja una sola.`));
    else if (last === start) issues.push(issue(until ? 'end_time' : 'time', 'invalid_time', 'La cita termina a la misma hora en que empieza.'));
    else {
      end = { end_time: last, end_date: bookingEndDateFor(date, start, last) };
      const { startMin, endMin } = bookingMinuteSpan({ date, start_time: start, ...end }, date);
      // «11:00» to «1:00» is not a night of 14 hours, and it would take the hour of the good ones.
      if (end.end_date && endMin - startMin > minutes * TOO_LONG) {
        issues.push(issue(until ? 'end_time' : 'time', 'invalid_time',
          `De ${start} a ${last} la cita duraría ${length(endMin - startMin)} y terminaría al día siguiente; ${service ? `«${service.name}»` : 'su servicio'} dura ${length(minutes)}. Escribe las horas como 14:30 o 2:30 p. m.`));
      }
    }
  }
  if (start && written && date === catalog.today && toMinutes(start) < toMinutes(catalog.now)) return past(`${shownDay(date)} a las ${start}`);

  // ── Professional
  const who = text(data.provider);
  let provider: BookingProvider | null = null;
  if (who) {
    const people = catalog.providers.filter((p) => p.names.some((n) => nameKey(n) === nameKey(who)));
    const active = people.filter((p) => p.is_active);
    if (active.length === 1) [provider] = active;
    else {
      issues.push(issue('provider', active.length > 1 ? 'provider_ambiguous' : 'provider_missing',
        active.length > 1
          ? `Hay ${active.length} profesionales llamados «${who}»: cambia el nombre de uno en Reservas.`
          : people.length > 0
            ? `El profesional «${who}» está inactivo: actívalo en Reservas o cambia el responsable.`
            : `No hay un profesional «${who}» en Vendix: créalo en Reservas o corrige el nombre.`));
    }
    if (provider && service && !service.providers.has(provider.id)) {
      issues.push(issue('provider', 'provider_without_service', `${provider.names[0]} no ofrece «${service.name}»: asígnale el servicio en Reservas o cambia el responsable.`));
    }
  }

  // ── Who books
  const customer = customerOf(data, catalog.customers);
  const name = text(data.customer_name);
  const phone = text(data.customer_phone);
  const email = text(data.customer_email);
  if (!customer) {
    if (!name && !phone && !email) {
      const document = text(data.customer_document);
      issues.push(issue(document ? 'customer_document' : 'customer_name', document ? 'customer_missing' : 'required',
        document ? `No hay un cliente con el documento ${document}: escribe su nombre o créalo en Clientes.` : 'Falta el cliente: escribe su nombre, documento, teléfono o correo.'));
    } else {
      issues.push(issue('customer_name', 'booking_contact', 'No es cliente de la tienda: la cita queda con sus datos de contacto y no recibe recordatorios.', 'warning'));
    }
  }

  if (issues.some((i) => i.severity === 'error') || !start || !end) return out('error');

  const entry: AgendaEntry = {
    date,
    end_date: end.end_date,
    start_time: start,
    end_time: end.end_time,
    product_id: service?.id ?? null,
    provider_id: provider?.id ?? null,
    person: customer && customer.id === null ? personKey(null, customer.names[0] ?? name, customer.phone) : personKey(customer?.id ?? null, name, phone),
    label: `la fila ${row.row_number}`,
    stored: false,
  };
  const twin = catalog.agenda.near(entry).find(
    (other) => other.stored && other.person !== null && other.person === entry.person && other.product_id === entry.product_id && other.date === date && other.start_time === start
      && (entry.provider_id === null || other.provider_id === entry.provider_id),
  );
  if (twin) {
    issues.length = 0;
    return skip('already_booked', `Ya está en tu agenda: es ${twin.label}.`);
  }
  const clash = clashOf(entry, catalog.agenda, provider);
  if (clash?.severity === 'error') return out('error', issue(clash.field, clash.code, clash.message));
  if (clash) issues.push(issue(clash.field, clash.code, clash.message, 'warning'));
  issues.push(...oddHours(entry, service, provider, written_end, catalog));
  const route = catalog.advances?.(row.row_ref) ?? 'apart';
  if (advance > 0) {
    issues.push(issue('advance', `advance_${route}`, advanceMessage(advance, route, customer !== null), 'warning'));
  }
  return {
    action: 'create',
    issues,
    advance,
    ...(advance > 0 ? { route } : {}),
    booking: {
      product_id: entry.product_id,
      provider_id: entry.provider_id,
      customer_id: customer?.id ?? null,
      customer,
      contact: customer ? null : { name: name?.slice(0, 200) ?? null, phone: phone?.slice(0, 40) ?? null, email: email?.slice(0, 255) ?? null },
      date,
      start_time: start,
      end_time: end.end_time,
      status: status.status,
      notes: text(data.notes),
      agreed: provider !== null && !service?.seats,
      entry,
    },
  };
}

/** The whole table, in the order of the file: of two rows at one hour the first one enters. Adds them to the agenda of `catalog`. */
export function planBookings(rows: readonly ImportStagingRow[], catalog: BookingsCatalog, answers: Readonly<Partial<Record<string, string>>>): BookingsPlan {
  const outcomes = new Map<number, BookingOutcome>();
  const missing = new Map<string, { name: string; rows: number }>();
  const sheet = [...rows].sort((a, b) => a.row_number - b.row_number || a.id - b.id);
  for (const row of sheet) {
    const outcome = decideBooking(row, catalog, answers);
    outcomes.set(row.id, outcome);
    if (outcome.booking) catalog.agenda.add(outcome.booking.entry);
    // Also once it is answered: the card stays while the file says that name.
    const name = text(row.data?.service);
    const over = outcome.issues.some((i) => i.code === 'booking_past' || i.code === 'booking_over');
    if (!name || over || catalog.services.named(name).length === 1 || catalog.coming_services.has(nameKey(name) ?? '')) continue;
    const known = missing.get(nameKey(name) as string);
    missing.set(nameKey(name) as string, { name: known?.name ?? name, rows: (known?.rows ?? 0) + 1 });
  }
  const asked = [...missing.values()].sort((a, b) => b.rows - a.rows);
  const answered = ({ name }: { name: string }) => answers[importDecisionKey('relation', serviceCardColumn(name))] !== undefined;
  return {
    sheet,
    rows: outcomes,
    cards: [...asked.filter(answered), ...asked.filter((name) => !answered(name)).slice(0, MAX_CARDS)]
      .map(({ name, rows: count }) => serviceCard(name, count, catalog.services.named(name).length, catalog.services.all)),
  };
}
