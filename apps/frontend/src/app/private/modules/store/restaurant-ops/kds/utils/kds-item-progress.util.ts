import { itemHasActiveRecipe, type KitchenTicket, type KitchenTicketItem } from '../interfaces';

/** QUI-1327 — avance de un ticket plato por plato. */
export interface KdsItemProgress {
  done: number;
  total: number;
}

/** QUI-1278 — ticket de puras líneas «Por entregar»: nada que preparar. */
export function isDeliveryOnlyTicket(ticket: KitchenTicket | null | undefined): boolean {
  const items = ticket?.items ?? [];
  return items.length > 0 && items.every((it) => it.is_delivery_only === true);
}

/**
 * ¿La estación puede cerrar ella misma la entrega de esta línea? Ya lista y sin
 * mesa abierta; con mesa la entrega el mesero (QUI-1366). El servidor exige lo mismo.
 */
export function canStationDeliver(
  ticket: KitchenTicket | null | undefined,
  item: KitchenTicketItem,
): boolean {
  return (
    !!ticket &&
    isOpenTicket(ticket) &&
    item.is_delivery_only === true &&
    item.status === 'ready' &&
    (ticket.order?.served_in_place !== true || item.order_item?.is_takeaway === true)
  );
}

/**
 * R48 — a quién le toca una línea «Por entregar» viva: `act`, la estación (la
 * deja lista o la entrega); `wait`, ya la despachó y falta el mesero.
 * `null`: un plato, o una línea ya cerrada.
 */
export function deliveryTurn(
  ticket: KitchenTicket | null | undefined,
  item: KitchenTicketItem,
): 'act' | 'wait' | null {
  if (!ticket || !isOpenTicket(ticket) || item.is_delivery_only !== true) return null;
  if (item.status === 'pending' || item.status === 'in_preparation') return 'act';
  if (item.status !== 'ready') return null;
  return canStationDeliver(ticket, item) ? 'act' : 'wait';
}

const RANK = { act: 0, wait: 2 } as const;

/** R48 — primero lo que la estación puede entregar, luego los platos, al final lo que espera al mesero. */
export function byDeliveryTurn(ticket: KitchenTicket): KitchenTicketItem[] {
  const rank = (item: KitchenTicketItem) => {
    const turn = deliveryTurn(ticket, item);
    return turn ? RANK[turn] : 1;
  };
  return [...(ticket.items ?? [])].sort((a, b) => rank(a) - rank(b));
}

/** El mismo criterio entre tickets de una columna. Sin entregas por KDS todos valen 1: nada cambia. */
export function ticketDeliveryRank(ticket: KitchenTicket): number {
  const turns = (ticket.items ?? [])
    .filter((it) => it.status !== 'cancelled' && it.status !== 'delivered')
    .map((it) => deliveryTurn(ticket, it));
  if (turns.includes('act')) return RANK.act;
  return turns.length > 0 && turns.every((turn) => turn === 'wait') ? RANK.wait : 1;
}

/** R48 — botón grande de la estación; el verde 700 da contraste en claro y oscuro. */
export const DELIVERY_BUTTON_CLASSES =
  '!h-12 !text-base !font-bold !bg-[var(--color-success-700)] !text-[color:var(--color-surface)]';

/** QUI-1368 — botones del pie de una comanda con platos: 44px, para tocarlos con el dedo. */
export const ACTION_BUTTON_CLASSES = '!h-11';

/** El producto ya salió de la estación: listo, o listo y entregado por el mesero. */
export function isDishDone(item: KitchenTicketItem): boolean {
  return item.status === 'ready' || item.status === 'delivered';
}

/**
 * «N de M listos»: líneas vivas, sin las canceladas. Las «Por entregar» también
 * cuentan: la estación las marca listas (QUI-1366). `null` si no aporta: un solo plato o ticket ya cerrado.
 */
export function dishProgress(ticket: KitchenTicket | null | undefined): KdsItemProgress | null {
  if (!ticket || !isOpenTicket(ticket)) return null;
  const dishes = (ticket.items ?? []).filter((it) => it.status !== 'cancelled');
  if (dishes.length < 2) return null;
  return { done: dishes.filter(isDishDone).length, total: dishes.length };
}

/**
 * ¿Se puede tocar este plato para marcarlo o desmarcarlo? En un ticket
 * pendiente el toque también lo inicia, así que rige el mismo bloqueo que
 * «Iniciar»: todos los platos con receta activa. Una línea «Por entregar» no se
 * prepara: se marca lista sin iniciar nada (QUI-1366).
 */
export function canToggleDish(
  ticket: KitchenTicket | null | undefined,
  item: KitchenTicketItem,
  /** QUI-1458: con «Entregas automáticas» el «Listo» de un plato ya entregado se puede deshacer. */
  autoDelivery = false,
): boolean {
  if (!ticket || !isOpenTicket(ticket)) return false;
  if (autoDelivery && item.status === 'delivered') return true;
  if (ticket.status === 'pending' && item.is_delivery_only !== true) {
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
