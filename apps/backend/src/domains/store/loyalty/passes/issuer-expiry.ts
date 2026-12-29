import { DEFAULT_STORE_TIMEZONE, localCivil, zonedWallClockToUtc } from '@common/utils/store-timezone.util';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Días antes del vencimiento en que se avisa. */
export const ISSUER_EXPIRY_DAYS = [1, 7, 15, 30, 60] as const;

/** Un vencimiento cuenta hasta el final de ese día en Colombia. */
export function endOfColombiaDay(day: string): Date {
  const [year, month, date] = day.split('-').map(Number);
  return zonedWallClockToUtc(year, month, date, 23, 59, 59, 0, DEFAULT_STORE_TIMEZONE);
}

/** `AAAA-MM-DD` en Colombia. */
export function colombiaDay(date: Date): string {
  const { year, month, day } = localCivil(date, DEFAULT_STORE_TIMEZONE);
  return new Date(Date.UTC(year, month - 1, day)).toISOString().slice(0, 10);
}

const LONG_DAY = new Intl.DateTimeFormat('es-CO', {
  day: 'numeric',
  month: 'long',
  year: 'numeric',
  timeZone: DEFAULT_STORE_TIMEZONE,
});

/** «30 de junio de 2027»: el bot de avisos tapa `AAAA-MM-DD` como si fuera un número de cliente. */
export const longColombiaDay = (date: Date): string => LONG_DAY.format(date);

/** Días de calendario que faltan; 0 = vence hoy, negativo = ya venció. */
export const daysLeft = (expires_at: Date, now: Date): number =>
  (Date.parse(colombiaDay(expires_at)) - Date.parse(colombiaDay(now))) / DAY_MS;

/**
 * Aviso que corresponde hoy: el menor de los días que ya se alcanzó. Así, si un día no
 * corrió la revisión, el aviso sale al siguiente. `null` = todavía falta.
 */
export function expiryStage(days: number): number | 'expired' | null {
  if (days < 0) return 'expired';
  return ISSUER_EXPIRY_DAYS.find((limit) => days <= limit) ?? null;
}
