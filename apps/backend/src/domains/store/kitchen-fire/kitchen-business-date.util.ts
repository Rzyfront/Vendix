/**
 * Fecha de negocio 'YYYY-MM-DD' de la cocina en la zona horaria de la tienda,
 * desplazada por la hora de corte (default 3 AM → un ticket a la 1 AM cuenta
 * para el día anterior). Configurable vía
 * `store_settings.settings.operations.ticket_closing_hour`, con fallback
 * legado a `restaurant_ops.business_day_cutoff_hour`. La hora se acota a 0-23.
 *
 * Pura (QUI-761): `now` es inyectable para que el barrido de vencimiento
 * (`KitchenTicketExpiryJob`) y `KitchenFireService.getBusinessDate` compartan
 * exactamente el mismo cálculo.
 */
export function resolveKitchenBusinessDate(settings: unknown, now: Date): string {
  const s = (settings ?? {}) as {
    general?: { timezone?: string };
    operations?: { ticket_closing_hour?: unknown };
    restaurant_ops?: { business_day_cutoff_hour?: unknown };
  };
  const timezone = s?.general?.timezone || 'America/Bogota';
  const rawCutoff =
    Number(
      s?.operations?.ticket_closing_hour ??
        s?.restaurant_ops?.business_day_cutoff_hour ??
        3,
    ) || 0;
  // QUI-761 r4 P3-3 — acotada a 0-23: un valor extremo (p. ej. 1e12) daba una
  // `Date` inválida y `Intl.format` lanzaba `RangeError` en cada corrida del
  // barrido y en cada fire. Una hora de corte solo tiene sentido en el día.
  const cutoffHour = Math.min(23, Math.max(0, rawCutoff));
  const shifted = new Date(now.getTime() - cutoffHour * 3_600_000);
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(shifted);
}
