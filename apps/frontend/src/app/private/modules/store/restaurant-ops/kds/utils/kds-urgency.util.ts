import type { KitchenTicket } from '../interfaces';

/** Platos sin tiempo de preparación (o con 0/negativo) cuentan como 10 minutos. */
const DEFAULT_PREP_MINUTES = 10;

/** Menor `preparation_time_minutes` entre los platos del ticket. */
export function smallestPrepMinutes(ticket: KitchenTicket | null | undefined): number {
  // QUI-1278 — las líneas «Por entregar» no se preparan: no marcan el reloj.
  const items = (ticket?.items ?? []).filter((item) => !item.is_delivery_only);
  if (items.length === 0) return DEFAULT_PREP_MINUTES;
  return Math.min(
    ...items.map((item) => {
      const minutes = Number(item.product?.preparation_time_minutes ?? 0);
      return minutes > 0 ? minutes : DEFAULT_PREP_MINUTES;
    }),
  );
}

/** ¿Pasó el tiempo con el que el tablero pone el ticket en alerta? */
export function isPastPrepTime(ticket: KitchenTicket, now: number): boolean {
  const fired = new Date(ticket.fired_at).getTime();
  if (!Number.isFinite(fired)) return false;
  return now - fired >= smallestPrepMinutes(ticket) * 60_000;
}
