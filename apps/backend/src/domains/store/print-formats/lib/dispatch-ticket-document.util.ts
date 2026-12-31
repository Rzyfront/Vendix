export interface DispatchTicketDocument {
  orderId: number;
  noteId: number;
}

/**
 * Tiquete de despacho de UNA remisión: `<orden>:note:<remisión>`. Lo pide quien
 * acaba de despachar: esa remisión puede seguir en borrador y el tiquete debe decir
 * quién la lleva y cuánto. El id solo de la orden sigue mostrando el último despacho.
 *
 * `null` = no es el tiquete de una remisión (orden sola o basura).
 */
export function parseDispatchTicketDocumentId(
  documentId: number | string,
): DispatchTicketDocument | null {
  const match = /^([1-9]\d{0,9}):note:([1-9]\d{0,9})$/.exec(String(documentId));
  return match ? { orderId: Number(match[1]), noteId: Number(match[2]) } : null;
}
