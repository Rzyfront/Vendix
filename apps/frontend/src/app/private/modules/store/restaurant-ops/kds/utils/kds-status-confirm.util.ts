import type {
  KitchenTicket,
  KitchenTicketItem,
  KitchenTicketStatus,
  TicketVerificationItem,
} from '../interfaces';
import { canonicalUomCode, formatAddonQuantity } from './kds-addon.util';
import { isDeliveryOnlyTicket, isDishDone } from './kds-item-progress.util';

/** QUI-1457 / QUI-1504 — el cambio que la cocina va a confirmar. */
export type KdsConfirmAction = 'start' | 'ready' | 'deliver' | 'revert';

/** Lo que se va a cambiar: el ticket, o una sola línea (entregarla o desmarcarla). */
export interface KdsConfirmTarget {
  action: KdsConfirmAction;
  /** Estado del ticket al abrir la ventana. */
  from: KitchenTicketStatus;
  itemId?: number;
}

export interface KdsItemChange {
  itemId: number;
  ready: boolean;
}

/** Lo confirmado: el ticket entero, o solo algunos platos. */
export type KdsStatusConfirmation =
  | { kind: 'ticket' }
  | { kind: 'items'; changes: readonly KdsItemChange[] };

export type VerifiedItem = TicketVerificationItem;

export interface KdsRecipeLine {
  id: string;
  name: string;
  quantity: string;
  removed: boolean;
}

/** ¿El ticket sigue en el paso desde el que se pide el cambio? */
export function awaitsStatusChange(
  ticket: KitchenTicket,
  { action, from, itemId }: KdsConfirmTarget,
): boolean {
  switch (action) {
    case 'start':
      return ticket.status === 'pending';
    case 'ready':
      // De pendiente a listo: solo «Por entregar» (QUI-1366), o su último plato.
      return (
        ticket.status === 'in_preparation' || (ticket.status === 'pending' && from === 'pending')
      );
    case 'deliver':
      return itemId === undefined
        ? ticket.status === 'ready'
        : ticket.items?.find((item) => item.id === itemId)?.status === 'ready';
    case 'revert':
      return ticket.status === from;
  }
}

/** A dónde vuelve un ticket; el servidor aplica la misma regla. `null`: no tiene paso anterior. */
export function previousTicketStatus(
  ticket: KitchenTicket,
  autoDelivery: boolean,
): KitchenTicketStatus | null {
  switch (ticket.status) {
    case 'in_preparation':
      return 'pending';
    case 'cancelled':
      return 'ready';
    case 'delivered':
      // QUI-1458: en «Listo» se volvería a entregar solo; vuelve a prepararse.
      if (!autoDelivery) return 'ready';
      break;
    case 'ready':
      break;
    default:
      return null;
  }
  return isDeliveryOnlyTicket(ticket) ? 'pending' : 'in_preparation';
}

/** Estado en el que queda el ticket (o la línea) al confirmar. */
export function confirmTargetStatus(
  ticket: KitchenTicket,
  action: KdsConfirmAction,
  autoDelivery: boolean,
): KitchenTicketStatus {
  switch (action) {
    case 'start':
      return 'in_preparation';
    case 'ready':
      return 'ready';
    case 'deliver':
      return 'delivered';
    case 'revert':
      return previousTicketStatus(ticket, autoDelivery) ?? ticket.status;
  }
}

/** ¿Marcar este plato deja listo todo el ticket? */
export function completesTicket(ticket: KitchenTicket, itemId: number): boolean {
  return (ticket.items ?? []).every(
    (item) => item.id === itemId || item.status === 'cancelled' || isDishDone(item),
  );
}

/** Un cambio ya confirmado por la persona, que va camino al servidor o no se guardó. */
export interface KdsConfirmSend extends KdsConfirmTarget {
  id: number;
  ticketId: number;
  /** Platos que faltan por guardar; `null` si el cambio es del ticket o de la línea. */
  changes: readonly KdsItemChange[] | null;
  /** Cuántos platos se confirmaron. */
  total: number;
  target: KitchenTicketStatus;
  /** «Listo» del ticket #23 · Mesa 12. */
  label: string;
  state: 'sending' | 'unconfirmed' | 'failed';
  message: string;
}

/** ¿El ticket ya quedó como se confirmó, aunque la respuesta no haya llegado? */
export function isSettled(
  ticket: KitchenTicket,
  send: Pick<KdsConfirmSend, 'action' | 'itemId' | 'changes' | 'target'>,
): boolean {
  const itemOf = (id: number) => ticket.items?.find((item) => item.id === id);
  if (send.changes) {
    return send.changes.every(({ itemId, ready }) => {
      const item = itemOf(itemId);
      return !item || item.status === 'cancelled' || isDishDone(item) === ready;
    });
  }
  switch (send.action) {
    case 'start':
      return ['in_preparation', 'ready', 'delivered'].includes(ticket.status);
    case 'ready':
      // QUI-1458: con «Entregas automáticas» un «Listo» llega ya entregado.
      return ticket.status === 'ready' || ticket.status === 'delivered';
    case 'deliver':
      return send.itemId === undefined
        ? ticket.status === 'delivered'
        : itemOf(send.itemId)?.status === 'delivered';
    case 'revert':
      return ticket.status === send.target;
  }
}

/** Mesa, estación, domicilio o para llevar: lo que se lee en grande. */
export function ticketDestination(ticket: KitchenTicket): string {
  if (ticket.table?.name) return ticket.table.name;
  if (ticket.table_id != null) return `Mesa #${ticket.table_id}`;
  const station = ticket.order?.service_session?.station?.name;
  if (station) return `Estación ${station}`;
  switch (ticket.order?.delivery_type) {
    case 'home_delivery':
      return 'Domicilio';
    case 'direct_delivery':
      return 'Para llevar';
    default:
      return `Comanda #${ticket.daily_number ?? ticket.id}`;
  }
}

/** Adiciones y opciones en palabras: «+ Huevo extra ×2», «Término tres cuartos». */
export function addonLabels(item: KitchenTicketItem): string[] {
  return (item.addons ?? []).map((addon) => {
    const name = addon.name.trim();
    const isDoneness = /t[ée]rmino/i.test(addon.group_name ?? '');
    const text = isDoneness
      ? /t[ée]rmino/i.test(name)
        ? name
        : `Término ${name.toLowerCase()}`
      : `+ ${name}`;
    const quantity = isDoneness ? null : formatAddonQuantity(addon.quantity, addon.uom);
    return [text, quantity, addon.note ? `(${addon.note})` : null].filter(Boolean).join(' ');
  });
}

/**
 * Receta de la línea para la cantidad que QUEDA: la verificación viene
 * multiplicada por la cantidad del momento en que se pidió. Un insumo que llega
 * por varias preparaciones se suma en un solo renglón, salvo que solo una parte
 * esté quitada: el tomate de la salsa se tacha y el del plato no.
 */
export function recipeLines(
  verified: VerifiedItem | undefined,
  quantity: number,
): KdsRecipeLine[] {
  if (!verified) return [];
  const base = Number(verified.quantity);
  const factor = base > 0 ? Number(quantity) / base : 1;
  const lines = new Map<string, { name: string; total: number; unit: string; removed: boolean }>();
  for (const component of verified.components) {
    const removed = component.removed === true;
    const id = `${component.component_product_id}${removed ? '-removed' : ''}`;
    const line = lines.get(id);
    const total = Number(component.quantity) * factor;
    if (line) line.total += total;
    else {
      const unit = canonicalUomCode(component.stock_unit);
      lines.set(id, {
        name: component.name,
        total,
        unit: unit === 'unit' ? 'und' : unit,
        removed,
      });
    }
  }
  return [...lines].map(([id, { name, total, unit, removed }]) => ({
    id,
    name,
    quantity: `${formatQuantity(total)} ${unit}`.trim(),
    removed,
  }));
}

function formatQuantity(value: number): string {
  // Una pizca (0,004 kg) no puede leerse «0».
  return new Intl.NumberFormat(
    'es-CO',
    Math.abs(value) < 1 ? { maximumSignificantDigits: 3 } : { maximumFractionDigits: 2 },
  ).format(value);
}
