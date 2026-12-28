/**
 * QUI-1210: the ONE rule of what a table (mesa) may remove from an open account. A line already sent to the
 * kitchen or delivered is cancelled from the order detail (with its disposition); a charged account is refunded
 * from the order detail. The station panel and the table view/service share these texts.
 */
export const LINE_FIRED_OR_DELIVERED_TEXT = 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden';
export const LINE_CHARGED_TEXT = 'Ya está cobrado: reembólsalo desde el detalle de la orden';
/** QUI-1440: hay un pago parcial y todavía queda saldo: no se reembolsa, se cancela. */
export const LINE_PARTLY_PAID_TEXT = 'La cuenta tiene un pago parcial: cancélalo desde el detalle de la orden';
/** QUI-1440: con factura emitida, lo entregado se corrige con una nota crédito. */
export const LINE_INVOICED_TEXT = 'Esta orden ya tiene factura electrónica: se corrige con una nota crédito';

export interface TableLineRemoveFacts {
  delivered_at?: Date | string | null;
  inventory_consumed_at_fire?: boolean | null;
  kitchen_ticket_items?: ReadonlyArray<{ status?: string | null; is_delivery_only?: boolean | null }> | null;
}

/**
 * True when the line already went to the kitchen (or was delivered). QUI-1278: a KDS «Por entregar» row
 * (`is_delivery_only`, waiting for its station or ready) is not a preparation — nothing was cooked nor consumed — so on its own it
 * does not count: the table can still remove the line (its row is cancelled and its reservation released).
 */
export function tableLineSentOrDelivered(line: TableLineRemoveFacts): boolean {
  return (
    !!line.delivered_at ||
    line.inventory_consumed_at_fire === true ||
    (line.kitchen_ticket_items ?? []).some(
      (kti) =>
        kti.status !== 'cancelled' &&
        !(kti.is_delivery_only === true && (kti.status === 'pending' || kti.status === 'ready')),
    )
  );
}

/** Why a table line cannot be removed (text for the UI and the thrown error), or null when it can. */
export function tableLineRemoveBlock(line: TableLineRemoveFacts, charged: boolean): string | null {
  if (charged) return LINE_CHARGED_TEXT;
  if (tableLineSentOrDelivered(line)) return LINE_FIRED_OR_DELIVERED_TEXT;
  return null;
}
