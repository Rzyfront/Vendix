import { itemHasActiveRecipe, type KitchenTicket, type KitchenTicketItem } from '../interfaces';

/** QUI-1327 — avance de un ticket plato por plato. */
export interface KdsItemProgress {
  done: number;
  total: number;
}

/** El plato ya salió de la estación: listo, o listo y entregado por el mesero. */
export function isDishDone(item: KitchenTicketItem): boolean {
  return (
    item.is_delivery_only !== true && (item.status === 'ready' || item.status === 'delivered')
  );
}

/**
 * «N de M listos»: solo platos vivos que se cocinan (ni cancelados ni líneas
 * «Por entregar»). `null` si no aporta: un solo plato o ticket ya cerrado.
 */
export function dishProgress(ticket: KitchenTicket | null | undefined): KdsItemProgress | null {
  if (!ticket || !isOpenTicket(ticket)) return null;
  const dishes = (ticket.items ?? []).filter(
    (it) => it.is_delivery_only !== true && it.status !== 'cancelled',
  );
  if (dishes.length < 2) return null;
  return { done: dishes.filter(isDishDone).length, total: dishes.length };
}

/**
 * ¿Se puede tocar este plato para marcarlo o desmarcarlo? En un ticket
 * pendiente el toque también lo inicia, así que rige el mismo bloqueo que
 * «Iniciar»: todos los platos con receta activa.
 */
export function canToggleDish(
  ticket: KitchenTicket | null | undefined,
  item: KitchenTicketItem,
): boolean {
  if (!ticket || !isOpenTicket(ticket) || item.is_delivery_only === true) return false;
  if (ticket.status === 'pending') {
    const startable = (ticket.items ?? []).every(
      (it) => it.is_delivery_only === true || itemHasActiveRecipe(it),
    );
    if (!startable) return false;
  }
  return item.status === 'pending' || item.status === 'in_preparation' || item.status === 'ready';
}

function isOpenTicket(ticket: KitchenTicket): boolean {
  return (
    ticket.status === 'pending' ||
    ticket.status === 'in_preparation' ||
    ticket.status === 'ready'
  );
}
