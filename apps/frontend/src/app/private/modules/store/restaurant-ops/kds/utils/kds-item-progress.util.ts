import { itemHasActiveRecipe, type KitchenTicket, type KitchenTicketItem } from '../interfaces';
import {
  KDS_DELIVERABLE_DEFAULTS,
  kdsDelivers,
  kdsDeliveryType,
  type KdsDeliverableTypes,
} from './kds-deliverable-types';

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

/** Mesa del salón o atención de estación (QUI-1192): se sirve en el sitio. */
export function isTableTicket(ticket: KitchenTicket | null | undefined): boolean {
  return (
    ticket?.table_id != null ||
    ticket?.table != null ||
    ticket?.order?.delivery_type === 'dine_in' ||
    ticket?.order?.service_session != null
  );
}

/**
 * QUI-1505 — ¿la cocina entrega la comanda completa? Todos sus platos deben ser
 * de un tipo que la tienda deja entregar desde cocina.
 *
 * Un pedido para recoger o de otro tipo, sin mesa y sin marcar «Para llevar»,
 * nunca se ha entregado desde aquí: lo entrega la caja, con cualquier ajuste.
 */
export function kitchenDeliversTicket(
  ticket: KitchenTicket | null | undefined,
  types: KdsDeliverableTypes,
): boolean {
  if (!ticket) return false;
  const atTable = isTableTicket(ticket);
  const delivery = ticket.order?.delivery_type;
  const hasOwnType = atTable || delivery === 'direct_delivery' || delivery === 'home_delivery';
  const delivers = (takeaway: boolean) =>
    (takeaway || hasOwnType) &&
    kdsDelivers(types, ticket.order, kdsDeliveryType(ticket.order, takeaway, atTable));
  const items = ticket.items ?? [];
  if (items.length === 0) return delivers(false);
  return items.every((it) => delivers(it.order_item?.is_takeaway === true));
}

/** ¿La tienda apagó algo de este ticket que de fábrica entrega la cocina? */
export function deliveryTurnedOff(ticket: KitchenTicket, types: KdsDeliverableTypes): boolean {
  const off = (delivers: (t: KdsDeliverableTypes) => boolean) =>
    delivers(KDS_DELIVERABLE_DEFAULTS) && !delivers(types);
  return (
    off((t) => kitchenDeliversTicket(ticket, t)) ||
    (ticket.items ?? []).some(
      (it) => it.is_delivery_only === true && off((t) => kitchenDeliversLine(ticket, it, t)),
    )
  );
}

function kitchenDeliversLine(
  ticket: KitchenTicket,
  item: KitchenTicketItem,
  types: KdsDeliverableTypes,
): boolean {
  return kdsDelivers(
    types,
    ticket.order,
    kdsDeliveryType(ticket.order, item.order_item?.is_takeaway === true),
  );
}

/** Quién entrega lo que la cocina no: con la cuenta abierta, el mesero; si no, la caja. */
export function ticketDeliverer(ticket: KitchenTicket | null | undefined): 'mesero' | 'caja' {
  return (ticket?.order?.served_in_place ?? isTableTicket(ticket)) ? 'mesero' : 'caja';
}

/** Lo que lee la cocina en vez del botón «Entregar». */
export function deliveredElsewhereLabel(ticket: KitchenTicket | null | undefined): string {
  return ticketDeliverer(ticket) === 'mesero'
    ? 'Lo entrega el mesero.'
    : 'Lo entrega la caja, desde la orden.';
}

/**
 * ¿La estación puede cerrar ella misma la entrega de esta línea? Ya lista y de un
 * tipo que la tienda deja entregar desde cocina (QUI-1505).
 */
export function canStationDeliver(
  ticket: KitchenTicket | null | undefined,
  item: KitchenTicketItem,
  types: KdsDeliverableTypes,
): boolean {
  return (
    !!ticket &&
    isOpenTicket(ticket) &&
    item.is_delivery_only === true &&
    item.status === 'ready' &&
    kitchenDeliversLine(ticket, item, types)
  );
}

/**
 * R48 — a quién le toca una línea «Por entregar» viva: `act`, la estación (la
 * deja lista o la entrega); `wait`, ya la despachó y falta el mesero o la caja.
 * `null`: un plato, o una línea ya cerrada.
 */
export function deliveryTurn(
  ticket: KitchenTicket | null | undefined,
  item: KitchenTicketItem,
  types: KdsDeliverableTypes,
): 'act' | 'wait' | null {
  if (!ticket || !isOpenTicket(ticket) || item.is_delivery_only !== true) return null;
  if (item.status === 'pending' || item.status === 'in_preparation') return 'act';
  if (item.status !== 'ready') return null;
  return canStationDeliver(ticket, item, types) ? 'act' : 'wait';
}

const RANK = { act: 0, wait: 2 } as const;

/** R48 — primero lo que la estación puede entregar, luego los platos, al final lo que espera al mesero. */
export function byDeliveryTurn(
  ticket: KitchenTicket,
  types: KdsDeliverableTypes,
): KitchenTicketItem[] {
  const rank = (item: KitchenTicketItem) => {
    const turn = deliveryTurn(ticket, item, types);
    return turn ? RANK[turn] : 1;
  };
  return [...(ticket.items ?? [])].sort((a, b) => rank(a) - rank(b));
}

/** El mismo criterio entre tickets de una columna. Sin entregas por KDS todos valen 1: nada cambia. */
export function ticketDeliveryRank(ticket: KitchenTicket, types: KdsDeliverableTypes): number {
  const turns = (ticket.items ?? [])
    .filter((it) => it.status !== 'cancelled' && it.status !== 'delivered')
    .map((it) => deliveryTurn(ticket, it, types));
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
