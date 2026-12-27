import type { KitchenTicket, KitchenTicketItem, TicketVerificationItem } from '../interfaces';
import { canonicalUomCode, formatAddonQuantity } from './kds-addon.util';
import { isDeliveryOnlyTicket } from './kds-item-progress.util';

/** QUI-1457 — el cambio que la cocina va a confirmar. */
export type KdsConfirmAction = 'start' | 'ready';

/** Lo confirmado: el ticket entero, o solo algunos platos. */
export type KdsStatusConfirmation =
  | { kind: 'ticket' }
  | { kind: 'items'; changes: ReadonlyArray<{ itemId: number; ready: boolean }> };

export type VerifiedItem = TicketVerificationItem;

export interface KdsRecipeLine {
  id: string;
  name: string;
  quantity: string;
  removed: boolean;
}

/** ¿El ticket sigue en el paso desde el que se pide el cambio? */
export function awaitsStatusChange(ticket: KitchenTicket, action: KdsConfirmAction): boolean {
  if (action === 'start') return ticket.status === 'pending';
  // Un ticket de solo «Por entregar» pasa de pendiente a listo (QUI-1366).
  return (
    ticket.status === 'in_preparation' ||
    (ticket.status === 'pending' && isDeliveryOnlyTicket(ticket))
  );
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
