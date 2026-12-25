/**
 * Reloj de pared de un instante en una zona horaria. Sin Prisma ni Nest: lo usa
 * también el hilo que arma los Excel. Se consume por `store-timezone.util`.
 */

/** Fallback timezone when a store has no configured/valid IANA timezone. */
export const DEFAULT_STORE_TIMEZONE = 'America/Bogota';

/** Charset guard: only characters valid in IANA tz names. Prevents SQL injection
 * because `tz` is inlined into raw SQL via `Prisma.raw`. */
export const SAFE_TZ_REGEX = /^[A-Za-z0-9_/+-]+$/;

/**
 * Returns `tz` if it is a syntactically safe IANA-like identifier, otherwise the
 * default. Never throws — analytics must degrade gracefully to the default.
 */
export function assertSafeTimezone(tz?: string | null): string {
  if (tz && SAFE_TZ_REGEX.test(tz)) {
    return tz;
  }
  return DEFAULT_STORE_TIMEZONE;
}

export interface CivilDateTime {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
}

/** Crear un formateador cuesta mucho más que usarlo, y no guarda estado. */
const formatters = new Map<string, Intl.DateTimeFormat>();

function civilFormatter(tz: string): Intl.DateTimeFormat {
  let formatter = formatters.get(tz);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    formatters.set(tz, formatter);
  }
  return formatter;
}

/** Extracts the wall-clock civil parts of a UTC instant in the given tz. */
export function getTimeZoneParts(date: Date, tz: string): CivilDateTime {
  const dtf = civilFormatter(tz);
  const map: Record<string, string> = {};
  for (const part of dtf.formatToParts(date)) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  // Guard the container ICU quirk where midnight can format as hour "24".
  const hour = parseInt(map.hour, 10) % 24;
  return {
    year: parseInt(map.year, 10),
    month: parseInt(map.month, 10),
    day: parseInt(map.day, 10),
    hour: Number.isNaN(hour) ? 0 : hour,
    minute: parseInt(map.minute, 10),
    second: parseInt(map.second, 10),
  };
}

/** Public accessor for a UTC instant's local wall-clock parts. */
export function localCivil(date: Date, tz: string): CivilDateTime {
  return getTimeZoneParts(date, assertSafeTimezone(tz));
}
