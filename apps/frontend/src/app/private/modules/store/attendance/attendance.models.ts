/** QUI-1375 · Espejo del contrato `/store/attendance` (`odd/tasks/asistencia.md`). */

export const ATTENDANCE_READ = 'store:attendance:read';
export const ATTENDANCE_CORRECT = 'store:attendance:correct';
export const ATTENDANCE_CONFIGURE = 'store:attendance:configure';

export type AttendanceState =
  | 'off'
  | 'not_required'
  | 'closed'
  | 'can_check_in'
  | 'can_check_out'
  | 'done';

export interface AttendancePlace {
  latitude: number;
  longitude: number;
  radius_m: number;
}

export interface AttendanceStatus {
  enabled: boolean;
  state: AttendanceState;
  closed_reason: 'not_workday' | 'too_early' | 'too_late' | null;
  needs_consent: boolean;
  server_time: string;
  /** La del servidor: con ella se muestran y corrigen las horas. */
  timezone: string;
  next_change_at: string | null;
  workday: {
    work_date: string;
    expected_start_at: string | null;
    mark_from_at: string | null;
    mark_until_at: string | null;
    ends_at: string;
  } | null;
  record: {
    id: number;
    check_in_at: string | null;
    check_out_at: string | null;
    auto_close_at: string | null;
    late_minutes: number;
    /** Resultado de la entrada; un servidor anterior no lo envía. */
    status?: RowStatus;
    /** Por qué hoy no cuenta, listo para leer. */
    unscored_note?: string | null;
  } | null;
  place: (AttendancePlace & { label: string | null; max_accuracy_m: number }) | null;
}

export type MarkKind = 'check_in' | 'check_out';

export interface MarkResult {
  already_marked: boolean;
  status: AttendanceStatus;
}

export interface AttendanceConsent {
  version: string;
  title: string;
  text: string;
  accepted: boolean;
}

export interface PositionBody {
  latitude: number;
  longitude: number;
  accuracy_m: number;
  age_ms: number;
  client_time: string;
}

export type RowStatus = 'on_time' | 'late' | 'absent' | 'pending' | 'unscored';
export type RowFilter = RowStatus | 'open' | 'automatic' | 'corrected';

export interface AttendanceRow {
  /** `null`: hoy aún no marca. */
  record_id: number | null;
  work_date: string;
  user_id: number;
  user_name: string;
  status: RowStatus;
  check_in_at: string | null;
  check_out_at: string | null;
  worked_minutes: number | null;
  late_minutes: number;
  /** Por qué no se calificó, listo para leer. */
  unscored_note?: string | null;
  is_open: boolean;
  automatic_check_out: boolean;
  corrected: boolean;
}

export interface AttendanceSummary {
  total: number;
  late: number;
  absent: number;
  worked_minutes: number;
}

export interface AttendancePage {
  rows: AttendanceRow[];
  total: number;
  totalPages: number;
  summary: AttendanceSummary | null;
}

export interface AttendanceQuery {
  date_from?: string;
  date_to?: string;
  user_id?: number;
  status?: RowFilter;
  page?: number;
  limit?: number;
}

export interface AttendanceLive {
  enabled: boolean;
  server_time: string;
  timezone: string;
  work_date: string | null;
  present: AttendanceRow[];
  finished: AttendanceRow[];
  pending: AttendanceRow[];
  absent: AttendanceRow[];
}

export interface AttendanceMark {
  id: number;
  kind: MarkKind;
  source: 'person' | 'auto_hours' | 'auto_renewal' | 'correction';
  at: string;
  previous_at: string | null;
  distance_m: number | null;
  accuracy_m: number | null;
  risk_flags: string[];
  actor_name: string | null;
  reason: string | null;
  created_at: string;
}

export interface AttendanceCorrection {
  user_id: number;
  work_date: string;
  /** Hora de la tienda, `YYYY-MM-DDTHH:mm`. */
  check_in?: string;
  check_out?: string;
  reason: string;
}

export interface AttendancePerson {
  id: number;
  name: string;
}

export interface AttendanceDay {
  /** 1 lunes … 7 domingo. */
  weekday: number;
  works: boolean;
  start: string;
  tolerance_minutes: number;
  mark_from: string;
  mark_until: string;
}

export interface AttendanceSettings {
  enabled: boolean;
  place_label: string | null;
  latitude: number | null;
  longitude: number | null;
  radius_m: number;
  renewal_time: string;
  auto_close_hours: number;
  schedule: AttendanceDay[];
  role_ids: number[];
  user_ids: number[];
}

export interface AttendanceSettingsView {
  settings: AttendanceSettings;
  timezone: string;
  roles: { id: number; name: string; is_system_role: boolean }[];
  people: AttendancePerson[];
  suggested_place: { label: string; latitude: number; longitude: number } | null;
  limits: {
    radius_min_m: number;
    radius_max_m: number;
    auto_close_min_hours: number;
    auto_close_max_hours: number;
  };
}

export interface LocationTest {
  in_range: boolean;
  verdict: 'in_range' | 'out_of_range' | 'low_accuracy';
  message: string;
}

export interface AttendanceExclusion {
  id: number;
  user_id: number;
  user_name: string;
  starts_on: string | null;
  ends_on: string | null;
  reason: string | null;
  created_at: string;
}

export interface NewExclusion {
  user_id: number;
  starts_on?: string | null;
  ends_on?: string | null;
  reason?: string | null;
}
