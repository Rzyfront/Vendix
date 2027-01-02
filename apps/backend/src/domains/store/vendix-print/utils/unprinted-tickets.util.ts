import type { DispatchTicketsResult } from '../services/dispatch-ticket-queue.service';

/** Lo que el asistente debe decir si el tiquete de despacho no llegó a una impresora. */
export function unprintedTicketsNotice(
  { unprinted_ticket_orders: orders }: DispatchTicketsResult,
  done = 'La remisión quedó hecha',
): { tiquete_despacho?: string } {
  if (!orders) return {};
  const which = orders.length > 0 ? ` de ${orders.join(', ')}` : '';
  return {
    tiquete_despacho: `${done}, pero falta imprimir el tiquete de despacho${which}. Dile a la persona que lo imprima desde el detalle de la orden.`,
  };
}
