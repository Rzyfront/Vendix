export const ATTENDANCE_SELF_PERMISSION = 'store:attendance:self';
export const ATTENDANCE_READ_PERMISSION = 'store:attendance:read';
export const ATTENDANCE_CORRECT_PERMISSION = 'store:attendance:correct';
export const ATTENDANCE_CONFIGURE_PERMISSION = 'store:attendance:configure';

/** Primer argumento de `pg_advisory_xact_lock(KEY, store_id)`. */
export const ATTENDANCE_LOCK_KEY = 1375;

export const RADIUS_MIN_M = 20;
export const RADIUS_MAX_M = 50_000;
export const AUTO_CLOSE_MIN_HOURS = 1;
export const AUTO_CLOSE_MAX_HOURS = 24;
export const DEFAULT_AUTO_CLOSE_HOURS = 16;
export const DEFAULT_RADIUS_M = 100;
export const DEFAULT_RENEWAL_TIME = '04:00';

/** Una ubicación más vieja se vuelve a pedir. */
export const MAX_POSITION_AGE_MS = 2 * 60_000;
export const CLOCK_SKEW_FLAG_MS = 10 * 60_000;

/** Días que se rellenan si el proceso estuvo detenido. */
export const MAX_BACKFILL_DAYS = 31;
export const EXPORT_MAX_ROWS = 10_000;

/** Subir la versión vuelve a pedir la aceptación. */
export const ATTENDANCE_CONSENT = {
  version: '1',
  title: 'Uso de tu ubicación',
  text: 'Para registrar tu entrada y tu salida, Vendix consulta tu ubicación solo en el momento de marcar y comprueba que estés en el lugar de trabajo. No te sigue ni guarda tu recorrido: guarda la hora, la distancia al punto de la tienda y la precisión. Quien administra la tienda puede ver tus marcas.',
} as const;
