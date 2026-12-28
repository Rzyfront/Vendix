import type { KitchenTicket, KitchenTicketItem } from '../interfaces';
import { isDeliveryOnlyTicket } from './kds-item-progress.util';

/**
 * QUI-1396 — un toque que ya se ve en el tablero y que el servidor aún no
 * confirma: iniciar el ticket, dejarlo listo, o marcar/desmarcar un plato.
 */
export type KdsTouch =
  | { kind: 'start' }
  | { kind: 'ready' }
  | { kind: 'item'; itemId: number; ready: boolean };

export interface KdsPendingTouch {
  ticketId: number;
  touch: KdsTouch;
  /** Hora del toque: es la que muestra el ticket mientras llega la del servidor. */
  at: string;
}

/**
 * El ticket como quedará si el servidor acepta el toque. No guarda nada: se
 * calcula sobre el ticket CONFIRMADO, así que al rechazarse basta con olvidar el
 * toque. Solo avanza lo que el servidor también movería; sobre un ticket que ya
 * cambió (listo, entregado, cancelado) no hace nada.
 */
export function applyTouch(ticket: KitchenTicket, { touch, at }: KdsPendingTouch): KitchenTicket {
  switch (touch.kind) {
    case 'start':
      return ticket.status === 'pending' ? started(ticket) : ticket;
    case 'ready':
      return isCooking(ticket.status)
        ? {
            ...ticket,
            status: 'ready',
            ready_at: at,
            items: setStatus(ticket.items, (it) => isCooking(it.status), 'ready'),
          }
        : ticket;
    case 'item':
      return touch.ready ? itemReady(ticket, touch.itemId, at) : itemUndone(ticket, touch.itemId);
  }
}

function started(ticket: KitchenTicket): KitchenTicket {
  return {
    ...ticket,
    status: 'in_preparation',
    // Una línea «Por entregar» no se prepara: espera su «Listo» (QUI-1366).
    items: setStatus(
      ticket.items,
      (it) => it.status === 'pending' && it.is_delivery_only !== true,
      'in_preparation',
    ),
  };
}

function itemReady(ticket: KitchenTicket, itemId: number, at: string): KitchenTicket {
  const item = ticket.items?.find((it) => it.id === itemId);
  if (!item || !isCooking(item.status) || !isCooking(ticket.status)) return ticket;
  // El primer plato de un ticket pendiente también lo inicia.
  const base =
    ticket.status === 'pending' && item.is_delivery_only !== true ? started(ticket) : ticket;
  const items = setStatus(base.items, (it) => it.id === itemId, 'ready');
  // Y el último lo deja listo.
  return items.some((it) => isCooking(it.status))
    ? { ...base, items }
    : { ...base, items, status: 'ready', ready_at: at };
}

function itemUndone(ticket: KitchenTicket, itemId: number): KitchenTicket {
  const item = ticket.items?.find((it) => it.id === itemId);
  // QUI-1458: con «Entregas automáticas» el plato listo ya figura entregado.
  if ((item?.status !== 'ready' && item?.status !== 'delivered') || (!isCooking(ticket.status) && ticket.status !== 'ready')) {
    return ticket;
  }
  const items = setStatus(
    ticket.items,
    (it) => it.id === itemId,
    item.is_delivery_only ? 'pending' : 'in_preparation',
  );
  return ticket.status === 'ready'
    ? {
        ...ticket,
        items,
        status: isDeliveryOnlyTicket(ticket) ? 'pending' : 'in_preparation',
        ready_at: null,
      }
    : { ...ticket, items };
}

function isCooking(status: string): boolean {
  return status === 'pending' || status === 'in_preparation';
}

function setStatus(
  items: KitchenTicketItem[] | undefined,
  matches: (item: KitchenTicketItem) => boolean,
  status: KitchenTicketItem['status'],
): KitchenTicketItem[] {
  return (items ?? []).map((it) => (matches(it) ? { ...it, status } : it));
}
