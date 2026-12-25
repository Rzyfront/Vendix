import type { KitchenTicket, KitchenTicketStatus } from '../interfaces';

/** Un tiempo ya cerrado, para la tarjeta (`label`) y el detalle (`title`). */
export interface KdsClosedTime {
  key: 'preparation' | 'delivery' | 'cancelled';
  label: string;
  title: string;
  /** `null` = el servidor no tiene la hora: se muestra «—», no se inventa. */
  seconds: number | null;
}

/** El conteo solo corre mientras el ticket se cocina (QUI-1329). */
export function isCounting(status: KitchenTicketStatus): boolean {
  return status === 'pending' || status === 'in_preparation';
}

/**
 * Tiempos guardados de un ticket que ya no cuenta. Salen de las horas del
 * servidor, nunca del reloj de la tablet:
 *  - preparación: enviado → listo;
 *  - entrega: listo → entregado;
 *  - cancelado: enviado → cancelado.
 */
export function closedTimes(ticket: KitchenTicket): KdsClosedTime[] {
  const { status, fired_at, ready_at, delivered_at, cancelled_at } = ticket;
  if (isCounting(status)) return [];

  const items = ticket.items ?? [];
  const deliveryOnly = items.length > 0 && items.every((it) => it.is_delivery_only === true);
  const preparation: KdsClosedTime = {
    key: 'preparation',
    label: 'Prep.',
    title: 'Tiempo de preparación',
    seconds: secondsBetween(fired_at, ready_at),
  };
  const times: KdsClosedTime[] = [];
  // QUI-1278 — un ticket de solo «Por entregar» no se prepara; y uno cancelado
  // antes de estar listo no tiene preparación que mostrar.
  if (!deliveryOnly && (status !== 'cancelled' || preparation.seconds != null)) {
    times.push(preparation);
  }
  if (status === 'delivered') {
    times.push({
      key: 'delivery',
      label: 'Entrega',
      title: 'Tiempo de entrega',
      seconds: secondsBetween(ready_at, delivered_at),
    });
  }
  if (status === 'cancelled') {
    times.push({
      key: 'cancelled',
      label: 'Duró',
      title: 'Tiempo hasta cancelar',
      seconds: secondsBetween(fired_at, cancelled_at),
    });
  }
  return times;
}

export function secondsBetween(
  from: string | Date | number | null | undefined,
  to: string | Date | number | null | undefined,
): number | null {
  if (from == null || to == null) return null;
  const ms = new Date(to).getTime() - new Date(from).getTime();
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / 1000) : null;
}

/** «mm:ss»; sin dato, «—». */
export function formatDuration(totalSeconds: number | null): string {
  if (totalSeconds == null) return '—';
  const mm = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
  const ss = String(totalSeconds % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}
