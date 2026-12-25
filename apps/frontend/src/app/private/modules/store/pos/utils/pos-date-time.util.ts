import { formatStoreDateTime } from '../../../../../shared/utils/date.util';

/** Fecha corta + hora con a. m./p. m., sin segundos (QUI-997). */
export const POS_DATE_TIME_FORMAT: Intl.DateTimeFormatOptions = {
  dateStyle: 'short',
  timeStyle: 'short',
};

/** Zona de respaldo cuando la tienda aún no expone la suya. */
const FALLBACK_TIMEZONE = 'America/Bogota';

/**
 * Fecha/hora de una venta del POS con el mismo formato del tiquete impreso
 * (QUI-997), en la zona horaria de la tienda (QUI-1070). Sin `value` usa el
 * instante actual. En pantalla, `options` lleva la hora de 12 o 24 de la
 * persona (QUI-1395); el tiquete usa siempre la suya.
 */
export function formatPosDateTime(
  value: string | Date | null | undefined,
  timezone: string | null | undefined,
  options: Intl.DateTimeFormatOptions = POS_DATE_TIME_FORMAT,
): string {
  return formatStoreDateTime(
    value ?? new Date(),
    timezone || FALLBACK_TIMEZONE,
    options,
  );
}
