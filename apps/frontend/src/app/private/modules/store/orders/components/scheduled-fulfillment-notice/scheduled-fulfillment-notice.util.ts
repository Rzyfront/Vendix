import {
  STATUS_LABELS,
  type ScheduledOrderStatus,
} from '../../../scheduled-orders/interfaces/scheduled-order.interface';
import type { OrderScheduledFulfillment } from '../../interfaces/order.interface';
import { panelHour } from '../../../../../../shared/utils/panel-reading.util';

export type { OrderScheduledFulfillment };

export interface ScheduledFulfillmentNotice {
  /** «Programado para el jue 4 dic, 10:00 a. m.» (zona horaria de la tienda). */
  title: string;
  /** Ventana completa, p. ej. «10:00 a. m. – 11:00 a. m.»; null sin fin. */
  window: string | null;
  fulfillment_label: string;
  status_label: string | null;
  /** Programación cerrada (cancelada / entregada / no recogida): aviso atenuado. */
  closed: boolean;
}

const CLOSED_STATUSES = ['cancelled', 'delivered', 'no_show'];

function parts(date: Date, tz: string, options: Intl.DateTimeFormatOptions) {
  const out: Record<string, string> = {};
  for (const p of new Intl.DateTimeFormat('es-CO', { timeZone: tz, ...options }).formatToParts(date)) {
    out[p.type] = p.value;
  }
  return out;
}

/** «jue 4 dic» en la zona de la tienda (sin puntos de abreviatura). */
function shortDay(date: Date, tz: string): string {
  const p = parts(date, tz, { weekday: 'short', day: 'numeric', month: 'short' });
  const clean = (v: string | undefined) => (v ?? '').replace(/\.$/, '');
  return `${clean(p['weekday'])} ${p['day']} ${clean(p['month'])}`;
}

/** «10:00 a. m.» en la zona de la tienda. */
function shortTime(date: Date, tz: string): string {
  return new Intl.DateTimeFormat('es-CO', panelHour({
    timeZone: tz,
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  }))
    .format(date)
    .replace(/ | /g, ' ');
}

/**
 * Texto del aviso de programación del detalle de orden. Null cuando la orden
 * no está programada o su fecha no es válida: no se pinta aviso.
 */
export function buildScheduledFulfillmentNotice(
  schedule: OrderScheduledFulfillment | null | undefined,
  tz: string,
): ScheduledFulfillmentNotice | null {
  if (!schedule?.scheduled_start) return null;
  const start = new Date(schedule.scheduled_start);
  if (Number.isNaN(start.getTime())) return null;
  const end = schedule.scheduled_end ? new Date(schedule.scheduled_end) : null;
  const validEnd = end && !Number.isNaN(end.getTime()) && end > start ? end : null;

  const startTime = shortTime(start, tz);
  const title = `Programado para el ${shortDay(start, tz)}, ${startTime}`;
  let window: string | null = null;
  if (validEnd) {
    const sameDay = shortDay(validEnd, tz) === shortDay(start, tz);
    window = sameDay
      ? `${startTime} – ${shortTime(validEnd, tz)}`
      : `${startTime} – ${shortDay(validEnd, tz)}, ${shortTime(validEnd, tz)}`;
  }
  const status_label =
    STATUS_LABELS[schedule.status as ScheduledOrderStatus] ?? null;

  return {
    title,
    window,
    fulfillment_label:
      schedule.fulfillment_type === 'delivery' ? 'Domicilio' : 'Recogida en tienda',
    status_label,
    closed: CLOSED_STATUSES.includes(schedule.status),
  };
}
