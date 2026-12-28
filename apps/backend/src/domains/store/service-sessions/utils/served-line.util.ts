import { Prisma } from '@prisma/client';
import { LINE_CHARGED_TEXT, LINE_FIRED_OR_DELIVERED_TEXT, tableLineSentOrDelivered } from '../../tables/utils/table-line-remove-block.util';

/**
 * QUI-1192 / D9: the ONE rule of «something was served» on a station account (a fact the station cannot void).
 * A live product line counts when it was handed to the customer, consumed at fire, or has any KDS row. A line
 * cancelled (kitchen or order) or a service line (rental, reservation fee) never counts: a KDS cancel stamps the
 * line's `cancelled_at` (`OrderFlowService.cancelItemsFromKitchenInTx`), so a dish the kitchen cancelled never blocks. `isServedLine` (in memory)
 * and `SERVED_LINE_WHERE` (database) are the same predicate; `served-line.util.spec.ts` keeps them in step.
 */
export interface ServedLineCandidate {
  product_name: string;
  cancelled_at: Date | null;
  service_line_kind: string | null;
  delivered_at: Date | null;
  inventory_consumed_at_fire: boolean | null;
  kitchen_ticket_items?: ReadonlyArray<{ id?: number; status?: string | null; is_delivery_only?: boolean | null }> | null;
}

export const SERVED_LINE_WHERE = {
  cancelled_at: null,
  service_line_kind: null,
  OR: [{ delivered_at: { not: null } }, { inventory_consumed_at_fire: true }, { kitchen_ticket_items: { some: {} } }],
} satisfies Prisma.order_itemsWhereInput;

export function isServedLine(line: ServedLineCandidate): boolean {
  if (line.cancelled_at || line.service_line_kind) return false;
  return !!line.delivered_at || line.inventory_consumed_at_fire === true || (line.kitchen_ticket_items?.length ?? 0) > 0;
}

/** Why the station cannot void an account with this served line. */
export function servedLineReason(line: Pick<ServedLineCandidate, 'product_name' | 'delivered_at'>): string {
  return `${line.product_name} ya se ${line.delivered_at ? 'entregó al cliente' : 'envió a cocina'}: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.`;
}

/** Why the station cannot void an account whose production already produced (finished goods for it). */
export const PRODUCED_VOID_REASON =
  'Producción ya terminó un pedido de esta cuenta: cobra la cuenta y finaliza la atención, o cancela lo servido desde la orden.';

/**
 * Why a station line cannot be removed from the account (the trash shows it, `removeItem` throws it), or null.
 * Same facts as above; `produced` = its production order already produced (by product + variant); `charged` = the
 * account is already charged (QUI-1210: the only way out is the refund from the order detail). `autoDelivery` =
 * «Entregas automáticas» is on (QUI-1458): only then the station sends drinks to the bar by itself, so only then one
 * still waiting there can be removed, with the table's own rule.
 */
export function removeBlockedReason(
  line: ServedLineCandidate,
  produced: boolean,
  charged: boolean,
  autoDelivery = false,
): string | null {
  if (line.cancelled_at) return `${line.product_name} se canceló: no se cobra y queda como registro.`;
  if (charged) return LINE_CHARGED_TEXT;
  // Any KDS row (even a cancelled one) keeps the line: deleting it would orphan the ticket history. With
  // `autoDelivery`, a row that only waits at the bar does not count.
  const rows = line.kitchen_ticket_items ?? [];
  const reachedKitchen = autoDelivery
    ? tableLineSentOrDelivered(line) || rows.some((row) => row.is_delivery_only !== true)
    : !!line.delivered_at || line.inventory_consumed_at_fire === true || rows.length > 0;
  if (reachedKitchen) return LINE_FIRED_OR_DELIVERED_TEXT;
  if (produced) return `${line.product_name} ya se produjo; no se puede quitar de la cuenta.`;
  return null;
}
