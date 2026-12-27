import { localCivil, zonedWallClockToUtc } from '../../../../common/utils/store-timezone.util';

const DAY_MS = 86_400_000;

const minutes = (value: string) => {
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
};

export interface QuietHours {
  quiet_enabled: boolean;
  quiet_start: string;
  quiet_end: string;
  /** Días en que empieza (0 = domingo). Sin la lista, todos. */
  quiet_days?: readonly number[];
}

/**
 * Fin del horario sin mensajes si `now` cae dentro, en la hora de la tienda;
 * `null` si se puede enviar. Un horario que cruza la medianoche pertenece al
 * día en que empieza: el del viernes sigue hasta el sábado en la mañana.
 */
export function quietUntil(quiet: QuietHours, timezone: string, now: Date): Date | null {
  if (!quiet.quiet_enabled) return null;
  const start = minutes(quiet.quiet_start);
  const end = minutes(quiet.quiet_end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return null;
  const local = localCivil(now, timezone);
  const current = local.hour * 60 + local.minute;
  const crosses = start > end;
  const inside = crosses ? current >= start || current < end : current >= start && current < end;
  if (!inside) return null;
  // Días civiles como fechas UTC: sumar o restar uno nunca depende de la zona.
  const today = Date.UTC(local.year, local.month - 1, local.day);
  const started = new Date(crosses && current < end ? today - DAY_MS : today);
  if (quiet.quiet_days && !quiet.quiet_days.includes(started.getUTCDay())) return null;
  const ends = new Date(crosses ? started.getTime() + DAY_MS : started.getTime());
  return zonedWallClockToUtc(
    ends.getUTCFullYear(),
    ends.getUTCMonth() + 1,
    ends.getUTCDate(),
    Math.floor(end / 60),
    end % 60,
    0,
    0,
    timezone,
  );
}
