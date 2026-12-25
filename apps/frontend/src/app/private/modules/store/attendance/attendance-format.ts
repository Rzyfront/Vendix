import type { BadgeVariant } from '../../../../shared/components/badge/badge.component';
import type { AttendancePlace, RowFilter, RowStatus } from './attendance.models';
import { panelHour } from '../../../../shared/utils/panel-reading.util';

export const STATUS_LABELS: Record<RowStatus, string> = {
  on_time: 'A tiempo',
  late: 'Tarde',
  absent: 'Ausente',
  pending: 'Sin marcar',
  unscored: 'Sin evaluar',
};

export const STATUS_BADGE: Record<RowStatus, BadgeVariant> = {
  on_time: 'success',
  late: 'warning',
  absent: 'error',
  pending: 'neutral',
  unscored: 'neutral',
};

/** Los mismos nombres que usa el Excel. */
export const FILTER_LABELS: Record<RowFilter, string> = {
  ...STATUS_LABELS,
  open: 'Sin salida',
  automatic: 'Salida automática',
  corrected: 'Corregida',
};

/** «8:05 a. m.» en la hora de la tienda. */
export function clock(iso: string | number | null | undefined, tz: string): string {
  if (iso === null || iso === undefined || iso === '') return '';
  return new Intl.DateTimeFormat('es-CO', panelHour({
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })).format(new Date(iso));
}

/** `480` → «8:00», como la columna del Excel. */
export function duration(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return '';
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, '0')}`;
}

/** `12` → «12 min», `334` → «5 h 34 min». */
export function delay(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return [hours && `${hours} h`, (rest || !hours) && `${rest} min`].filter(Boolean).join(' ');
}

/** Lo que decidió el servidor: «5 h 34 min tarde», «A tiempo», «Sin evaluar». */
export function resultText({
  status,
  late_minutes,
}: {
  status: RowStatus;
  late_minutes: number;
}): string {
  return status === 'late' ? `${delay(late_minutes)} tarde` : STATUS_LABELS[status];
}

/** `YYYY-MM-DD` → «03/05/2027»: es un día, no un instante. */
export function day(date: string | null | undefined): string {
  return date ? date.split('-').reverse().join('/') : '';
}

/** `YYYY-MM-DD` → «lunes, 3 de mayo». */
export function longDay(date: string | null | undefined): string {
  if (!date) return '';
  return new Intl.DateTimeFormat('es-CO', {
    timeZone: 'UTC',
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  }).format(new Date(`${date}T00:00:00Z`));
}

/** El mismo texto del servidor: «35 m», «1,2 km». */
export function distanceText(meters: number): string {
  return meters < 1_000
    ? `${Math.round(meters)} m`
    : `${(meters / 1_000).toFixed(1).replace('.', ',')} km`;
}

const EARTH_RADIUS_M = 6_371_000;

export function distanceMeters(
  a: { lat: number; lng: number },
  b: Pick<AttendancePlace, 'latitude' | 'longitude'>,
): number {
  const rad = (degrees: number): number => (degrees * Math.PI) / 180;
  const dLat = rad(b.latitude - a.lat);
  const dLng = rad(b.longitude - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Por debajo de este error, estar fuera es estar fuera. */
const GOOD_ACCURACY_M = 30;

export type Verdict = 'in_range' | 'low_accuracy' | 'out_of_range';

/**
 * Misma regla del servidor (`checkPosition`), solo para saber si se ofrece la
 * ventana: la marca siempre la decide el servidor.
 */
export function judge(
  fix: { lat: number; lng: number; accuracy_m: number },
  place: AttendancePlace & { max_accuracy_m: number },
): { verdict: Verdict; distance_m: number } {
  const distance_m = distanceMeters(fix, place);
  if (fix.accuracy_m > place.max_accuracy_m) return { verdict: 'low_accuracy', distance_m };
  if (distance_m <= place.radius_m) return { verdict: 'in_range', distance_m };
  const maybeInside =
    fix.accuracy_m > GOOD_ACCURACY_M && distance_m - fix.accuracy_m <= place.radius_m;
  return { verdict: maybeInside ? 'low_accuracy' : 'out_of_range', distance_m };
}
