/**
 * QUI-1333 — `document_id` de la comanda de corrección del formato
 * `kitchen_ticket`: `"<ticketId>:correction:<kitchenTicketItemId>:<unidades>"`.
 *
 * Lleva el plato afectado y las unidades canceladas ESTA vez, así la hoja
 * imprime solo ese plato con «−n (antes ×Q, quedan ×K)» y no repite
 * correcciones anteriores ni el acumulado de `cancelled_quantity` (que sigue
 * siendo lo que muestra el KDS). Módulo puro: lo comparten la cancelación
 * (que lo arma) y el provider de impresión (que lo lee).
 */
export const KITCHEN_CORRECTION_MARK = 'correction';

export interface KitchenCorrectionDocument {
  ticketId: number;
  kitchenTicketItemId: number;
  unitsCancelled: number;
}

export function kitchenCorrectionDocumentId(
  ticketId: number,
  kitchenTicketItemId: number,
  unitsCancelled: number,
): string {
  return `${ticketId}:${KITCHEN_CORRECTION_MARK}:${kitchenTicketItemId}:${unitsCancelled}`;
}

const CORRECTION_RE = new RegExp(`^(\\d+):${KITCHEN_CORRECTION_MARK}:(\\d+):(\\d+)$`);

/** `null` = no es un id de corrección válido (comanda normal o basura). */
export function parseKitchenCorrectionDocumentId(
  documentId: number | string,
): KitchenCorrectionDocument | null {
  const match = CORRECTION_RE.exec(String(documentId));
  if (!match) return null;
  const [ticketId, kitchenTicketItemId, unitsCancelled] = match.slice(1).map(Number);
  if (ticketId <= 0 || kitchenTicketItemId <= 0 || unitsCancelled <= 0) return null;
  return { ticketId, kitchenTicketItemId, unitsCancelled };
}
