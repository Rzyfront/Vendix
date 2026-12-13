/**
 * QUI-1210: the ONE rule of what a table (mesa) may remove from an open account. A line already sent to the
 * kitchen or delivered is cancelled from the order detail (with its disposition); a charged account is refunded
 * from the order detail. The station panel and the table view/service share these texts.
 */
export const LINE_FIRED_OR_DELIVERED_TEXT = 'Ya se envió a cocina / ya se entregó: cancélalo desde el detalle de la orden';
export const LINE_CHARGED_TEXT = 'Ya está cobrado: reembólsalo desde el detalle de la orden';

export interface TableLineRemoveFacts {
  delivered_at?: Date | string | null;
  inventory_consumed_at_fire?: boolean | null;
  kitchen_ticket_items?: ReadonlyArray<{ status?: string | null }> | null;
}

/** Why a table line cannot be removed (text for the UI and the thrown error), or null when it can. */
export function tableLineRemoveBlock(line: TableLineRemoveFacts, charged: boolean): string | null {
  if (charged) return LINE_CHARGED_TEXT;
  if (
    line.delivered_at ||
    line.inventory_consumed_at_fire === true ||
    (line.kitchen_ticket_items ?? []).some((kti) => kti.status !== 'cancelled')
  ) {
    return LINE_FIRED_OR_DELIVERED_TEXT;
  }
  return null;
}
