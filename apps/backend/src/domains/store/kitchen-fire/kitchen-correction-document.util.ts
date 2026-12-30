/**
 * QUI-1333 — `document_id` de la comanda de corrección del formato
 * `kitchen_ticket`:
 * `"<ticketId>:correction:<kitchenTicketItemId>:<unidades>:<antes>"`.
 *
 * Lleva el plato afectado, las unidades canceladas ESTA vez y las que tenía
 * la comanda justo antes (fijadas al cancelar, no al imprimir), así la hoja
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
  /** Unidades de la comanda justo antes de esta cancelación; null = id viejo. */
  unitsBefore: number | null;
}

export function kitchenCorrectionDocumentId(
  ticketId: number,
  kitchenTicketItemId: number,
  unitsCancelled: number,
  unitsBefore: number,
): string {
  return `${ticketId}:${KITCHEN_CORRECTION_MARK}:${kitchenTicketItemId}:${unitsCancelled}:${unitsBefore}`;
}

// El cuarto número es opcional: ids emitidos antes de fijar «antes».
const CORRECTION_RE = new RegExp(
  // QUI-1507 — negativo: una línea que solo va en papel (`kitchen-paper.util.ts`).
  `^(\\d+):${KITCHEN_CORRECTION_MARK}:(-?\\d+):(\\d+)(?::(\\d+))?$`,
);

/** `null` = no es un id de corrección válido (comanda normal o basura). */
export function parseKitchenCorrectionDocumentId(
  documentId: number | string,
): KitchenCorrectionDocument | null {
  const match = CORRECTION_RE.exec(String(documentId));
  if (!match) return null;
  const [ticketId, kitchenTicketItemId, unitsCancelled] = match.slice(1, 4).map(Number);
  if (ticketId <= 0 || kitchenTicketItemId === 0 || unitsCancelled <= 0) return null;
  const before = match[4] != null ? Number(match[4]) : null;
  // «antes» tiene que dejar al menos una unidad viva tras la cancelación.
  const unitsBefore = before != null && before > unitsCancelled ? before : null;
  return { ticketId, kitchenTicketItemId, unitsCancelled, unitsBefore };
}
