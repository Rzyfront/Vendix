import { isActiveStop } from '../../dispatch-routes/utils/active-stop';
import { looksLikeAnnexedReplacement } from './return-replacement.util';

/**
 * Read-only projection of what «Cobrar y cerrar» (POST /dispatch-notes/:id/invoice)
 * would collect for a remisión. It mirrors, without changing them, the money
 * rules of `OrderFlowService.assertStandaloneCodInvoiceCashSession` +
 * `isStandaloneCodCollectable` (QUI-893 B3):
 *   - delivered outbound remisión of a regular order (no legacy sales order);
 *   - not on an active route stop (route cash enters at planilla close);
 *   - the order still has `remaining_balance > 0`;
 *   - a credit sale (`payment_form '2'`) only counts with a contra entrega
 *     (ON_DELIVERY) payment promise — pure credit stays in cartera;
 *   - no active financial split (cuentas divididas are collected per account;
 *     the gate rejects them with SPLIT_ACCOUNT_LOCKED).
 * The UI shows the action only when this returns > 0. Pure, no I/O.
 */
export interface CodPendingCollectionInput {
  status: string;
  subtype?: string | null;
  reason?: string | null;
  related_dispatch_id?: number | null;
  dispatch_note_items?: ReadonlyArray<{ sales_order_item_id?: number | null }> | null;
  direction?: string | null;
  order_id: number | null;
  sales_order_id: number | null;
  dispatch_route_stops?: Array<{ status: string }> | null;
  order?: {
    remaining_balance: { toString(): string } | number | string | null;
    payment_form: string | null;
    active_financial_split_id?: number | null;
    /** ON_DELIVERY payment promises of the order (only presence matters). */
    payments?: Array<unknown> | null;
  } | null;
}

export function resolveCodPendingCollection(
  note: CodPendingCollectionInput,
): number {
  if (note.status !== 'delivered') return 0;
  if (note.direction && note.direction !== 'outbound') return 0;
  if (note.order_id == null || note.sales_order_id != null) return 0;
  // QUI-1127 fase 2 — a $0 replacement annexed to the original order never
  // collects that order's balance.
  if (looksLikeAnnexedReplacement(note)) return 0;
  if (!note.order) return 0;
  if (note.order.active_financial_split_id) return 0;
  // QUI-1130: a released or rejected stop no longer holds the remisión.
  const onRoute = (note.dispatch_route_stops ?? []).some(isActiveStop);
  if (onRoute) return 0;
  const balance = Number(note.order.remaining_balance?.toString() ?? 0);
  if (!(balance > 0)) return 0;
  if (
    note.order.payment_form === '2' &&
    (note.order.payments ?? []).length === 0
  ) {
    return 0;
  }
  return balance;
}

/**
 * Prisma `orders` select fragment that feeds `resolveCodPendingCollection`.
 * Spread it inside an `order: { select: { ... } }`.
 */
export const COD_PENDING_COLLECTION_ORDER_SELECT = {
  remaining_balance: true,
  payment_form: true,
  active_financial_split_id: true,
  payments: {
    where: {
      store_payment_method: {
        system_payment_method: { processing_mode: 'ON_DELIVERY' as const },
      },
    },
    select: { id: true },
    take: 1,
  },
};
