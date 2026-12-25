import {
  localCivil,
  zonedWallClockToUtc,
} from '../../../common/utils/store-timezone.util';
import {
  CLOCK_SKEW_FLAG_MS,
  DEFAULT_RENEWAL_TIME,
  MAX_POSITION_AGE_MS,
} from './attendance.constants';

/**
 * QUI-1375 · Reglas de asistencia sin base de datos. El modelo completo está en
 * `odd/tasks/asistencia.md`.
 */

const DAY_MIN = 24 * 60;
const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export interface DaySchedule {
  /** 1 lunes … 7 domingo. */
  weekday: number;
  works: boolean;
  start: string;
  tolerance_minutes: number;
  mark_from: string;
  mark_until: string;
}

export interface WorkdayRules {
  renewal_time: string;
  auto_close_hours: number;
  schedule: DaySchedule[];
}

export interface WorkdayPlan {
  /** Fecha de la jornada, `YYYY-MM-DD`. */
  work_date: string;
  starts_at: Date;
  ends_at: Date;
  is_workday: boolean;
  expected_start_at: Date | null;
  tolerance_minutes: number;
  mark_from_at: Date | null;
  mark_until_at: Date | null;
  auto_close_hours: number;
}

export function defaultSchedule(): DaySchedule[] {
  return [1, 2, 3, 4, 5, 6, 7].map((weekday) => ({
    weekday,
    works: weekday <= 6,
    start: '08:00',
    tolerance_minutes: 10,
    mark_from: '06:00',
    mark_until: '20:00',
  }));
}

export function defaultRules(): WorkdayRules {
  return {
    renewal_time: DEFAULT_RENEWAL_TIME,
    auto_close_hours: 16,
    schedule: defaultSchedule(),
  };
}

export function minutesOf(time: string): number {
  const [hours, minutes] = time.split(':').map(Number);
  return hours * 60 + minutes;
}

export function addDays(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Fecha de una columna `@db.Date`. */
export function dateColumn(date: string): Date {
  return new Date(`${date}T00:00:00.000Z`);
}

export function localInstant(date: string, time: string, tz: string): Date {
  const [y, m, d] = date.split('-').map(Number);
  const minutes = minutesOf(time);
  return zonedWallClockToUtc(
    y,
    m,
    d,
    Math.floor(minutes / 60),
    minutes % 60,
    0,
    0,
    tz,
  );
}

function weekdayOf(date: string): number {
  return dateColumn(date).getUTCDay() || 7;
}

/** Minutos desde la renovación: 0 es la renovación misma. */
function sinceRenewal(time: string, renewal: string): number {
  return (minutesOf(time) - minutesOf(renewal) + DAY_MIN) % DAY_MIN;
}

/** `true` si la entrada cae el día siguiente al que empieza la jornada. */
function startsNextDay(rules: WorkdayRules): boolean {
  const working = rules.schedule.find((day) => day.works);
  return !!working && minutesOf(working.start) < minutesOf(rules.renewal_time);
}

/** Motivos por los que un horario no se puede usar, en español. */
export function scheduleProblems(rules: WorkdayRules): string[] {
  const problems: string[] = [];
  const working = rules.schedule.filter((day) => day.works);
  if (working.length === 0) problems.push('Elige al menos un día laboral.');
  const sides = new Set(
    working.map((d) => minutesOf(d.start) < minutesOf(rules.renewal_time)),
  );
  if (sides.size > 1) {
    problems.push(
      'La hora de renovación queda entre las horas de entrada de tus días. Elige una hora en la que nadie esté trabajando.',
    );
  }
  for (const day of working) {
    const start = sinceRenewal(day.start, rules.renewal_time);
    const from = sinceRenewal(day.mark_from, rules.renewal_time);
    const until = sinceRenewal(day.mark_until, rules.renewal_time) || DAY_MIN;
    if (from > start || until < start) {
      problems.push(
        `${WEEKDAY_NAMES[day.weekday]}: la hora de entrada (${day.start}) debe quedar entre «desde» (${day.mark_from}) y «hasta» (${day.mark_until}), sin pasar por la renovación (${rules.renewal_time}).`,
      );
    }
  }
  return problems;
}

const WEEKDAY_NAMES = [
  '',
  'Lunes',
  'Martes',
  'Miércoles',
  'Jueves',
  'Viernes',
  'Sábado',
  'Domingo',
];

export function planWorkday(
  workDate: string,
  rules: WorkdayRules,
  tz: string,
): WorkdayPlan {
  const renewal = rules.renewal_time;
  const firstDate = startsNextDay(rules) ? addDays(workDate, -1) : workDate;
  const nextDate = addDays(firstDate, 1);
  const at = (time: string) =>
    localInstant(
      minutesOf(time) >= minutesOf(renewal) ? firstDate : nextDate,
      time,
      tz,
    );
  const starts_at = localInstant(firstDate, renewal, tz);
  const ends_at = localInstant(nextDate, renewal, tz);
  const day = rules.schedule.find((d) => d.weekday === weekdayOf(workDate));
  const works = !!day?.works;
  return {
    work_date: workDate,
    starts_at,
    ends_at,
    is_workday: works,
    expected_start_at: works ? at(day.start) : null,
    tolerance_minutes: works ? day.tolerance_minutes : 0,
    mark_from_at: works ? at(day.mark_from) : null,
    mark_until_at: works
      ? minutesOf(day.mark_until) === minutesOf(renewal)
        ? ends_at
        : at(day.mark_until)
      : null,
    auto_close_hours: rules.auto_close_hours,
  };
}

/** Fecha de la jornada en curso en `now`. */
export function workDateAt(now: Date, rules: WorkdayRules, tz: string): string {
  const local = localCivil(now, tz);
  const today = new Date(Date.UTC(local.year, local.month - 1, local.day))
    .toISOString()
    .slice(0, 10);
  const candidate = addDays(today, startsNextDay(rules) ? 1 : 0);
  for (const shift of [0, -1, 1]) {
    const date = addDays(candidate, shift);
    const plan = planWorkday(date, rules, tz);
    if (plan.starts_at <= now && now < plan.ends_at) return date;
  }
  return candidate;
}

/** Minutos de retraso; dentro de la tolerancia es 0. */
export function lateMinutes(
  checkIn: Date | null,
  expectedStart: Date | null,
  toleranceMinutes: number,
): number {
  if (!checkIn || !expectedStart) return 0;
  const minutes = Math.floor(
    (checkIn.getTime() - expectedStart.getTime()) / MINUTE_MS,
  );
  return minutes > toleranceMinutes ? minutes : 0;
}

export function workedMinutes(
  checkIn: Date | null,
  checkOut: Date | null,
): number | null {
  if (!checkIn || !checkOut) return null;
  return Math.max(
    0,
    Math.floor((checkOut.getTime() - checkIn.getTime()) / MINUTE_MS),
  );
}

/** Salida automática: a las horas configuradas o al terminar la jornada. */
export function autoCloseAt(
  checkIn: Date,
  workday: { ends_at: Date; auto_close_hours: number },
): Date {
  const byHours = checkIn.getTime() + workday.auto_close_hours * HOUR_MS;
  return new Date(Math.min(byHours, workday.ends_at.getTime()));
}

// ---------------------------------------------------------------------------
// Ubicación
// ---------------------------------------------------------------------------

export interface Place {
  latitude: number;
  longitude: number;
  radius_m: number;
}

export interface Position {
  latitude?: number;
  longitude?: number;
  accuracy_m?: number;
  age_ms?: number;
  client_time?: string;
  is_mock?: boolean;
}

export type PositionVerdict =
  | 'in_range'
  | 'location_required'
  | 'low_accuracy'
  | 'out_of_range';

export interface PositionCheck {
  verdict: PositionVerdict;
  distance_m: number | null;
  accuracy_m: number | null;
  risk_flags: string[];
}

export function distanceMeters(
  a: { latitude: number; longitude: number },
  b: { latitude: number; longitude: number },
): number {
  const rad = (degrees: number) => (degrees * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLng = rad(b.longitude - a.longitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.latitude)) *
      Math.cos(rad(b.latitude)) *
      Math.sin(dLng / 2) ** 2;
  return 2 * 6_371_000 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Peor precisión aceptada: un rango pequeño admite el error de un computador. */
export function maxAccuracyMeters(radius: number): number {
  return Math.min(1_000, Math.max(100, radius));
}

/** Por debajo de este error, estar fuera es estar fuera. */
const GOOD_ACCURACY_M = 30;

export function checkPosition(
  position: Position,
  place: Place,
  now: Date,
): PositionCheck {
  const { latitude, longitude, accuracy_m } = position;
  if (latitude == null || longitude == null || accuracy_m == null) {
    return {
      verdict: 'location_required',
      distance_m: null,
      accuracy_m: null,
      risk_flags: [],
    };
  }
  const exact = distanceMeters({ latitude, longitude }, place);
  const result = {
    distance_m: Math.round(exact),
    accuracy_m: Math.round(accuracy_m),
    risk_flags: riskFlags(position, exact, now),
  };
  const stale = (position.age_ms ?? 0) > MAX_POSITION_AGE_MS;
  if (stale || accuracy_m > maxAccuracyMeters(place.radius_m)) {
    return { verdict: 'low_accuracy', ...result };
  }
  if (exact <= place.radius_m) return { verdict: 'in_range', ...result };
  const maybeInside =
    accuracy_m > GOOD_ACCURACY_M && exact - accuracy_m <= place.radius_m;
  return { verdict: maybeInside ? 'low_accuracy' : 'out_of_range', ...result };
}

function riskFlags(position: Position, distance: number, now: Date): string[] {
  const flags: string[] = [];
  if (position.is_mock) flags.push('mock_reported');
  if (position.accuracy_m === 0) flags.push('zero_accuracy');
  if (distance < 0.01) flags.push('exact_center');
  const client = position.client_time ? Date.parse(position.client_time) : NaN;
  if (Math.abs(client - now.getTime()) > CLOCK_SKEW_FLAG_MS) {
    flags.push('clock_skew');
  }
  return flags;
}

/** «35 m» o «1,2 km». */
export function distanceText(meters: number): string {
  return meters < 1_000
    ? `${meters} m`
    : `${(meters / 1_000).toFixed(1).replace('.', ',')} km`;
}

// ---------------------------------------------------------------------------
// Quién marca
// ---------------------------------------------------------------------------

export interface StaffMember {
  id: number;
  name: string;
  roles: { id: number; name: string }[];
  /** Alta en Vendix. */
  created_at?: Date | null;
}

export interface ExclusionRange {
  user_id: number;
  starts_on: Date | null;
  ends_on: Date | null;
}

export function isExcluded(
  userId: number,
  workDate: string,
  exclusions: ExclusionRange[],
): boolean {
  const day = dateColumn(workDate).getTime();
  return exclusions.some(
    (e) =>
      e.user_id === userId &&
      (!e.starts_on || e.starts_on.getTime() <= day) &&
      (!e.ends_on || e.ends_on.getTime() >= day),
  );
}

/** ¿Debe marcar? Los roles ya vienen limitados a los que valen en la tienda. */
export function mustMark(
  person: Pick<StaffMember, 'id' | 'roles'>,
  targets: { role_ids: number[]; user_ids: number[] },
  workDate: string,
  exclusions: ExclusionRange[],
): boolean {
  if (isExcluded(person.id, workDate, exclusions)) return false;
  if (targets.user_ids.includes(person.id)) return true;
  const chosen = new Set(targets.role_ids);
  const owner = person.roles.find((role) => role.name === 'owner');
  if (owner) return chosen.has(owner.id);
  return person.roles.some((role) => chosen.has(role.id));
}

/**
 * ¿Se juzga la puntualidad de esta persona en esta jornada? Solo a quien ya
 * debía marcar cuando llegó la hora de entrada: ni un rol, ni una exclusión
 * quitada, ni un cambio de configuración posteriores dejan a nadie tarde.
 */
export function isScored(
  person: Pick<StaffMember, 'id' | 'created_at'>,
  workday: {
    is_workday: boolean;
    is_partial: boolean;
    expected_start_at: Date | null;
    roster_at: Date | null;
    roster_user_ids: number[];
  },
): boolean {
  if (!workday.is_workday || workday.is_partial || !workday.expected_start_at) {
    return false;
  }
  if (workday.roster_at) return workday.roster_user_ids.includes(person.id);
  return !person.created_at || person.created_at <= workday.expected_start_at;
}

// ---------------------------------------------------------------------------
// ¿Llegó a tiempo?
// ---------------------------------------------------------------------------

export type RowStatus = 'on_time' | 'late' | 'absent' | 'pending' | 'unscored';

/** Por qué una entrada no se calificó. */
export type UnscoredReason =
  | 'excluded'
  | 'not_workday'
  | 'activated_late'
  | 'partial_day'
  | 'new_person'
  | 'not_listed';

export interface Judgement {
  status: RowStatus;
  /** 0 si no se calificó, aunque la marca guarde otro valor. */
  late_minutes: number;
  unscored_reason: UnscoredReason | null;
}

/**
 * Única respuesta a «¿llegó a tiempo?», para la ventana, el perfil, el tablero,
 * el reporte y el Excel: «a tiempo» solo si la entrada se comparó con una hora.
 */
export function judge(input: {
  record: {
    user_id: number;
    check_in_at: Date | null;
    expected_start_at: Date | null;
    late_minutes: number;
  };
  workday: {
    is_workday: boolean;
    is_partial: boolean;
    expected_start_at: Date | null;
    roster_at: Date | null;
    roster_user_ids: number[];
    starts_at: Date;
    ends_at: Date;
  };
  excluded: boolean;
  person_created_at: Date | null;
  /** Último encendido de la asistencia. */
  enabled_at: Date | null;
}): Judgement {
  const { record, workday, enabled_at, person_created_at } = input;
  if (!record.check_in_at) {
    return { status: 'absent', late_minutes: 0, unscored_reason: null };
  }
  const unscored = (unscored_reason: UnscoredReason): Judgement => ({
    status: 'unscored',
    late_minutes: 0,
    unscored_reason,
  });
  if (input.excluded) return unscored('excluded');
  if (record.expected_start_at) {
    const { late_minutes } = record;
    return {
      status: late_minutes > 0 ? 'late' : 'on_time',
      late_minutes,
      unscored_reason: null,
    };
  }
  if (!workday.is_workday) return unscored('not_workday');
  const expected = workday.expected_start_at;
  if (workday.is_partial) {
    // Un encendido de otro día, o posterior a la marca, no la explica: se da el
    // motivo general.
    const activatedLate =
      !!enabled_at &&
      !!expected &&
      enabled_at > expected &&
      enabled_at >= workday.starts_at &&
      enabled_at < workday.ends_at &&
      enabled_at <= record.check_in_at;
    return unscored(activatedLate ? 'activated_late' : 'partial_day');
  }
  if (person_created_at && expected && person_created_at > expected) {
    return unscored('new_person');
  }
  // Sí debía marcar: lo hizo antes de que se corrigiera la hora de entrada.
  const person = { id: record.user_id, created_at: person_created_at };
  return unscored(isScored(person, workday) ? 'partial_day' : 'not_listed');
}

/** «a la 1:33 p. m.», «a las 8:00 a. m.». */
function atTime(at: Date, tz: string): string {
  const time = new Intl.DateTimeFormat('es-CO', {
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }).format(at);
  return `${/^1:/.test(time) ? 'a la' : 'a las'} ${time}`;
}

function reasonText(
  reason: UnscoredReason,
  enabledAt: Date | null,
  tz: string,
): string {
  switch (reason) {
    case 'excluded':
      return 'hay una exclusión de asistencia en esa fecha.';
    case 'not_workday':
      return 'no es un día laboral.';
    case 'activated_late':
      return enabledAt
        ? `la asistencia se activó ${atTime(enabledAt, tz)}`
        : 'la asistencia se activó después de la hora de entrada.';
    case 'partial_day':
      return 'la asistencia no estaba disponible a la hora de entrada o el horario cambió ese día.';
    case 'new_person':
      return 'la cuenta se creó después de la hora de entrada.';
    case 'not_listed':
      return 'a la hora de entrada no estaba en la lista de quienes marcan.';
  }
}

/** El motivo para el reporte, el Excel, el tablero y el perfil. */
export function unscoredNote(
  reason: UnscoredReason | null,
  enabledAt: Date | null,
  tz: string,
): string | null {
  return reason && `No cuenta: ${reasonText(reason, enabledAt, tz)}`;
}

/** El motivo que lee la persona al marcar hoy. */
export function unscoredTodayNote(
  reason: UnscoredReason | null,
  enabledAt: Date | null,
  tz: string,
): string | null {
  if (!reason) return null;
  const note = `Hoy no cuenta: ${reasonText(reason, enabledAt, tz)}`;
  return reason === 'excluded'
    ? note
    : `${note} Desde mañana se registra si llegas a tiempo o tarde.`;
}

// ---------------------------------------------------------------------------
// ¿Debo marcar?
// ---------------------------------------------------------------------------

export type AttendanceState =
  | 'off'
  | 'not_required'
  | 'closed'
  | 'can_check_in'
  | 'can_check_out'
  | 'done';

export type ClosedReason = 'not_workday' | 'too_early' | 'too_late';

export interface StateResult {
  state: AttendanceState;
  closed_reason: ClosedReason | null;
  next_change_at: Date | null;
}

export function resolveState(input: {
  now: Date;
  must_mark: boolean;
  workday: Omit<WorkdayPlan, 'work_date'> | null;
  record: {
    check_in_at: Date | null;
    check_out_at: Date | null;
    auto_close_at: Date | null;
  } | null;
}): StateResult {
  const { now, workday, record } = input;
  const result = (
    state: AttendanceState,
    next_change_at: Date | null,
    closed_reason: ClosedReason | null = null,
  ): StateResult => ({ state, closed_reason, next_change_at });

  // Quien deja de estar en la lista con la sesión abierta puede cerrarla.
  const isOpen = !!record?.check_in_at && !record.check_out_at;
  if (!input.must_mark && !isOpen) {
    return result('not_required', workday?.ends_at ?? null);
  }
  if (!workday) return result('closed', null, 'not_workday');
  if (record?.check_in_at) {
    return record.check_out_at
      ? result('done', workday.ends_at)
      : result('can_check_out', record.auto_close_at);
  }
  if (!workday.is_workday || !workday.mark_from_at || !workday.mark_until_at) {
    return result('closed', workday.ends_at, 'not_workday');
  }
  if (now < workday.mark_from_at) {
    return result('closed', workday.mark_from_at, 'too_early');
  }
  if (now > workday.mark_until_at) {
    return result('closed', workday.ends_at, 'too_late');
  }
  return result('can_check_in', workday.mark_until_at);
}
