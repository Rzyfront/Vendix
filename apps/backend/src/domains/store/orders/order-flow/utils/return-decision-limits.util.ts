import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import {
  loadManualReturnedUnits,
  loadRouteReturnedUnits,
  orderLineOf,
} from '../../../dispatch-routes/utils/route-returned-units.util';
import { REFUND_LEDGER_STATES } from '../services/refund-calculation.service';
import {
  type DecidedRow,
  type RefundedUnitsRow,
  returnLimits,
  type ReturnLimits,
} from './return-decision.util';

interface OrderFacts {
  refunds: ReadonlyArray<{
    state: (typeof REFUND_LEDGER_STATES)[number] | null;
    refund_items: ReadonlyArray<RefundedUnitsRow>;
  }>;
  return_decisions: ReadonlyArray<DecidedRow>;
}
interface OrderLine {
  id: number;
  quantity: unknown;
  product_id?: number | null;
  product_variant_id?: number | null;
}

/** Unidades que ya volvieron con una remisión; `by_hand`, las que no son de una ruta. */
export interface UnitsBackByNote {
  total: number;
  by_hand: number;
}

/** Cuánto se puede decidir de una línea, con lo que ya se reembolsó, decidió o volvió. */
export const limitsForLine = (
  order: OrderFacts,
  line: OrderLine,
  by_note: ReadonlyMap<number, UnitsBackByNote>,
): ReturnLimits =>
  returnLimits(
    line,
    order.refunds
      .filter((refund) => refund.state != null && REFUND_LEDGER_STATES.includes(refund.state))
      .flatMap((refund) => refund.refund_items),
    order.return_decisions,
    by_note.get(line.id)?.total,
    by_note.get(line.id)?.by_hand,
  );

/** Unidades que ya volvieron con una remisión, de ruta o hecha a mano, por línea. */
export async function loadUnitsBackByNote(
  db: Prisma.TransactionClient,
  order: { id: number; store_id: number; order_items: ReadonlyArray<OrderLine> },
): Promise<Map<number, UnitsBackByNote>> {
  const args = { order_id: order.id, store_id: order.store_id, lines: order.order_items };
  const route = await loadRouteReturnedUnits(db, args);
  const units = new Map<number, UnitsBackByNote>();
  for (const [id, by_hand] of await loadManualReturnedUnits(db, args)) {
    units.set(id, { total: by_hand, by_hand });
  }
  for (const [id, { paid, unpaid }] of route) {
    const back = [...paid, unpaid].reduce((sum, row) => sum + row.restocked + row.discarded, 0);
    const by_hand = units.get(id)?.by_hand ?? 0;
    units.set(id, { total: by_hand + back, by_hand });
  }
  return units;
}

/**
 * Una remisión de devolución no recibe lo que ya volvió por una decisión: entraría dos veces.
 * Sin decisiones en el pedido no cambia nada. Bloquea el pedido hasta el final de `tx` para
 * que nadie decida mientras se recibe (sin frenar otras escrituras sobre él).
 */
export async function assertReturnNoteFits(
  tx: Prisma.TransactionClient,
  note: { id: number; store_id: number },
): Promise<void> {
  const row = await tx.dispatch_notes.findFirst({
    where: { id: note.id, store_id: note.store_id, dispatch_route_stops_as_return: { none: {} } },
    select: {
      related_dispatch: { select: { order_id: true } },
      dispatch_note_items: {
        select: {
          sales_order_item_id: true, product_id: true, product_variant_id: true,
          dispatched_quantity: true,
        },
      },
    },
  });
  const order_id = row?.related_dispatch?.order_id;
  if (!row || order_id == null) return;
  await tx.$queryRaw`
    SELECT id FROM orders WHERE id = ${order_id} AND store_id = ${note.store_id} FOR KEY SHARE`;
  const order = await tx.orders.findFirst({
    where: { id: order_id, store_id: note.store_id },
    select: {
      id: true,
      store_id: true,
      order_items: {
        select: {
          id: true, quantity: true, product_id: true, product_variant_id: true, product_name: true,
        },
      },
      refunds: { select: { state: true, refund_items: true } },
      return_decisions: true,
    },
  });
  if (!order?.return_decisions.length) return;
  const by_note = await loadUnitsBackByNote(tx, order);
  const entering = new Map<number, number>();
  for (const item of row.dispatch_note_items) {
    const id = orderLineOf(item, order.order_items);
    if (id != null) entering.set(id, (entering.get(id) ?? 0) + Number(item.dispatched_quantity));
  }
  for (const [id, quantity] of entering) {
    const line = order.order_items.find((item) => item.id === id);
    if (!line || !order.return_decisions.some((decision) => decision.order_item_id === id)) continue;
    const { held } = limitsForLine(order, line, by_note);
    if (quantity > held) {
      throw new VendixHttpException(
        ErrorCodes.RET_DECISION_ALREADY_BACK_001,
        `«${line.product_name}» ya tiene una devolución registrada en el pedido: revisa la cantidad.`,
        { order_item_id: id, returnable: held },
      );
    }
  }
}
