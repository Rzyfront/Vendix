/**
 * Vendix Print — `document_id` de la hoja de UNA estación en cocina física:
 * `"<ticketId>:station:<kdsId>"`.
 *
 * La cocina física guarda todo en la estación por defecto y saca una hoja con
 * la orden completa. Cuando la tienda tiene reglas de impresión por estación,
 * cada área recibe su propia hoja con solo sus platos: la estación sale del
 * producto (`products.kds_id`) y, si no tiene, de la del ticket. Módulo puro:
 * lo comparten la cola de impresión (que arma el id) y el provider (que lo lee).
 */

/** Estados de ítem que ya no van en la comanda (QUI-761: `expired` incluido). */
export const DEAD_KITCHEN_ITEM_STATES = [
  'delivered',
  'cancelled',
  'expired',
] as const;

export interface KitchenStationDocument {
  ticketId: number;
  kdsId: number;
}

export function kitchenStationDocumentId(ticketId: number, kdsId: number): string {
  return `${ticketId}:station:${kdsId}`;
}

/** `null` = no es la hoja de una estación (comanda normal, corrección o basura). */
export function parseKitchenStationDocumentId(
  documentId: number | string,
): KitchenStationDocument | null {
  const match = /^(\d+):station:(\d+)$/.exec(String(documentId));
  if (!match) return null;
  const [ticketId, kdsId] = [Number(match[1]), Number(match[2])];
  return ticketId > 0 && kdsId > 0 ? { ticketId, kdsId } : null;
}

/** Estación que prepara el plato, aunque el ticket esté en la de por defecto. */
export function kitchenItemStationId(
  item: { product?: { kds_id?: number | null } | null },
  ticketKdsId: number,
): number {
  return item.product?.kds_id ?? ticketKdsId;
}
