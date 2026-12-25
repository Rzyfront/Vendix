import { localCivil, zonedWallClockToUtc } from '../../../../common/utils/store-timezone.util';

const minutes = (value: string) => {
  const [hour, minute] = value.split(':').map(Number);
  return hour * 60 + minute;
};

/**
 * Fin del horario sin mensajes si `now` cae dentro, en la hora de la tienda;
 * `null` si se puede enviar. Entiende un horario que cruza la medianoche.
 */
export function quietUntil(
  quiet: { quiet_enabled: boolean; quiet_start: string; quiet_end: string },
  timezone: string,
  now: Date,
): Date | null {
  if (!quiet.quiet_enabled) return null;
  const start = minutes(quiet.quiet_start);
  const end = minutes(quiet.quiet_end);
  if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) return null;
  const local = localCivil(now, timezone);
  const current = local.hour * 60 + local.minute;
  const crosses = start > end;
  const inside = crosses ? current >= start || current < end : current >= start && current < end;
  if (!inside) return null;
  // Date.UTC normaliza el día 32 al mes siguiente.
  const day = new Date(Date.UTC(local.year, local.month - 1, local.day + (crosses && current >= start ? 1 : 0)));
  return zonedWallClockToUtc(
    day.getUTCFullYear(),
    day.getUTCMonth() + 1,
    day.getUTCDate(),
    Math.floor(end / 60),
    end % 60,
    0,
    0,
    timezone,
  );
}
