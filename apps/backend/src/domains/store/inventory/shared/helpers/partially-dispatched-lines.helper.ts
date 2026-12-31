import { NOT_ANNEXED_REPLACEMENT_WHERE } from '../../../dispatch-notes/utils/return-replacement.util';
import { dispatchedUnitsByLine } from '../../../dispatch-notes/utils/pending-order-lines.util';
import { dispatchOfNote } from '../../../orders/shared/booked-sale-cost.util';

/**
 * Líneas marcadas `inventory_committed` de las que solo salió una parte, con las
 * unidades (de la orden) que ya sacaron otras remisiones entregadas. Lo que falte
 * de ellas todavía tiene que descontarse.
 *
 * La marca no dice cuánto salió: la primera remisión de una línea partida la
 * enciende. Por eso se miran los movimientos. Si alguno no es de una remisión, la
 * línea ya salió completa por otro camino (cobro, entrega a mano) y no aparece
 * aquí. Tampoco si `note_id` ya la descontó: repetir su entrega no resta dos veces.
 */
export async function partiallyDispatchedLines(
  db: any,
  p: { order_id: number; line_ids: number[]; note_id?: number },
): Promise<Map<number, number>> {
  if (p.line_ids.length === 0) return new Map();
  const notes = await db.dispatch_notes.findMany({
    where: {
      order_id: p.order_id,
      status: { in: ['delivered', 'invoiced'] },
      direction: 'outbound',
      ...(p.note_id != null && { id: { not: p.note_id } }),
      dispatch_note_items: { some: { sales_order_item_id: { in: p.line_ids } } },
      ...NOT_ANNEXED_REPLACEMENT_WHERE,
    },
    select: {
      id: true,
      dispatch_note_items: {
        where: { sales_order_item_id: { in: p.line_ids } },
        select: { sales_order_item_id: true, dispatched_quantity: true },
      },
    },
  });
  if (notes.length === 0) return new Map();

  const exits: Array<{ order_item_id: number; notes: string | null }> =
    await db.inventory_transactions.findMany({
      where: { order_item_id: { in: p.line_ids }, quantity_change: { lt: 0 } },
      select: { order_item_id: true, notes: true },
    });
  const partial = new Map<number, number>();
  for (const line_id of p.line_ids) {
    const sources = exits
      .filter((exit) => exit.order_item_id === line_id)
      .map((exit) => dispatchOfNote(exit.notes ?? ''));
    if (sources.some((id) => id == null || id === p.note_id)) continue;
    // Una entregada que aún no descuenta (su evento corre aparte) no ha sacado nada.
    const out =
      dispatchedUnitsByLine(notes.filter((note: { id: number }) => sources.includes(note.id)))
        .get(line_id) ?? 0;
    if (out > 0) partial.set(line_id, out);
  }
  return partial;
}
