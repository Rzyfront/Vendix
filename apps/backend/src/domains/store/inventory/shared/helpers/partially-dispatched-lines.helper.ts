import { NOT_ANNEXED_REPLACEMENT_WHERE } from '../../../dispatch-notes/utils/return-replacement.util';
import { dispatchedUnitsByLine } from '../../../dispatch-notes/utils/pending-order-lines.util';
import { dispatchOfNote } from '../../../orders/shared/booked-sale-cost.util';

export interface PartlyOut {
  out: number;
  sent: number;
}

/**
 * Líneas marcadas `inventory_committed` de las que solo salió una parte, con las
 * unidades (de la orden) que ya sacaron otras remisiones entregadas. Lo que falte
 * de ellas todavía tiene que descontarse.
 *
 * La marca no dice cuánto salió: la primera remisión de una línea partida la
 * enciende. Por eso se miran los movimientos. No aparece la línea que ya salió
 * completa, ni la que `note_id` ya descontó: repetir su entrega no resta dos veces.
 *
 * Una salida que no es de una remisión (el cierre, la entrega a mano) lleva lo que
 * faltaba en ese momento. Si después se anula una remisión, lo suyo volvió a la
 * bodega y la línea queda otra vez a medias: fuera sigue solo lo de esa salida.
 *
 * `out` es lo que ya se descontó. `sent` suma además las entregadas que aún no
 * descuentan (su evento corre aparte). `voided_note_id` es la que se está anulando:
 * no cuenta, diga lo que diga su estado.
 */
export async function partiallyDispatchedLines(
  db: any,
  p: { order_id: number; line_ids: number[]; note_id?: number; voided_note_id?: number },
): Promise<Map<number, PartlyOut>> {
  if (p.line_ids.length === 0) return new Map();
  const notes: NoteUnits[] = await db.dispatch_notes.findMany({
    where: {
      order_id: p.order_id,
      // Las anuladas dicen cuánto inventario lleva cada unidad de la línea.
      status: { in: ['delivered', 'invoiced', 'voided'] },
      direction: 'outbound',
      dispatch_note_items: { some: { sales_order_item_id: { in: p.line_ids } } },
      ...NOT_ANNEXED_REPLACEMENT_WHERE,
    },
    select: {
      id: true,
      status: true,
      dispatch_note_items: {
        where: { sales_order_item_id: { in: p.line_ids } },
        select: { sales_order_item_id: true, dispatched_quantity: true },
      },
    },
  });
  if (notes.length === 0) return new Map();

  const exits: LineExit[] = await db.inventory_transactions.findMany({
    where: { order_item_id: { in: p.line_ids }, quantity_change: { lt: 0 } },
    select: { order_item_id: true, product_id: true, quantity_change: true, notes: true },
  });
  const live = notes.filter(
    (note) =>
      note.status !== 'voided' && note.id !== p.note_id && note.id !== p.voided_note_id,
  );
  const partial = new Map<number, PartlyOut>();
  /** Con una salida que no es de remisión: solo está a medias si no suma la línea. */
  const with_other_exit: number[] = [];
  for (const line_id of p.line_ids) {
    const own = exits.filter((exit) => exit.order_item_id === line_id);
    const sources = own.map((exit) => dispatchOfNote(exit.notes ?? ''));
    if (p.note_id != null && sources.includes(p.note_id)) continue;
    const moved = live.filter((note) => sources.includes(note.id));
    let out = dispatchedUnitsByLine(moved).get(line_id) ?? 0;
    let sent = dispatchedUnitsByLine(live).get(line_id) ?? 0;
    if (sources.includes(null)) {
      const other = unitsOutWithoutNote(line_id, own, notes);
      // Ninguna remisión movió la línea: salió completa por el otro camino.
      if (other == null) continue;
      out += other;
      sent += other;
      with_other_exit.push(line_id);
    }
    if (out > 0) partial.set(line_id, { out, sent });
  }

  const suspects = with_other_exit.filter((id) => partial.has(id));
  // Al anular no se quitan: la que sigue completa afuera conserva su marca.
  if (suspects.length > 0 && p.voided_note_id == null) {
    const lines: Array<{ id: number; quantity: unknown; refunded_qty: unknown }> =
      await db.order_items.findMany({
        where: { id: { in: suspects } },
        select: { id: true, quantity: true, refunded_qty: true },
      });
    for (const line of lines) {
      const kept = Number(line.quantity) - Number(line.refunded_qty ?? 0);
      if (partial.get(line.id)!.out >= kept) partial.delete(line.id);
    }
  }
  return partial;
}

type NoteUnits = Parameters<typeof dispatchedUnitsByLine>[0][number] & {
  id: number;
  status: string;
};

interface LineExit {
  order_item_id: number;
  product_id: number;
  quantity_change: number;
  notes: string | null;
}

/**
 * Unidades de la orden que sacaron los movimientos que no son de una remisión. La
 * equivalencia sale de lo que movieron las remisiones de la misma línea, así vale
 * igual para empaques y combos. `null` si ninguna movió la línea.
 */
function unitsOutWithoutNote(
  line_id: number,
  exits: ReadonlyArray<LineExit>,
  notes: ReadonlyArray<NoteUnits>,
): number | null {
  const stockByProduct = (rows: ReadonlyArray<LineExit>): Map<number, number> => {
    const stock = new Map<number, number>();
    for (const row of rows) {
      stock.set(
        row.product_id,
        (stock.get(row.product_id) ?? 0) + Math.abs(Number(row.quantity_change)),
      );
    }
    return stock;
  };
  const sourceOf = (exit: LineExit) => dispatchOfNote(exit.notes ?? '');
  const by_note = exits.filter((exit) => sourceOf(exit) != null);
  const note_ids = new Set(by_note.map(sourceOf));
  const note_units =
    dispatchedUnitsByLine(notes.filter((note) => note_ids.has(note.id))).get(line_id) ?? 0;
  if (note_units <= 0) return null;

  const note_stock = stockByProduct(by_note);
  let units = 0;
  for (const [product_id, stock] of stockByProduct(
    exits.filter((exit) => sourceOf(exit) == null),
  )) {
    const reference = note_stock.get(product_id);
    if (reference) units = Math.max(units, Math.round((stock * note_units) / reference));
  }
  return units;
}
