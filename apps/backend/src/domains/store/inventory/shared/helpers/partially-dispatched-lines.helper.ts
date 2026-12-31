import { NOT_ANNEXED_REPLACEMENT_WHERE } from '../../../dispatch-notes/utils/return-replacement.util';
import { dispatchedUnitsByLine } from '../../../dispatch-notes/utils/pending-order-lines.util';
import { dispatchOfNote } from '../../../orders/shared/booked-sale-cost.util';
import { resolveLineStockUnits } from '../../../products/services/packaging.util';
import { REFUND_LEDGER_STATES } from '../../../orders/order-flow/services/refund-calculation.service';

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
 * bodega y la línea queda otra vez a medias: fuera sigue solo lo de esa salida,
 * menos lo que se reembolsó o se canceló después de ella.
 *
 * `out` es lo que ya se descontó. Vale 0 cuando la línea sí salió pero todo volvió
 * a la bodega (remisión anulada, cierre reembolsado): la marca quedó encendida y
 * nada sigue afuera, así que lo próximo se descuenta entero. `sent` suma además las entregadas que aún no
 * descuentan (su evento corre aparte). `voided_note_id` es la que se está anulando:
 * no cuenta, diga lo que diga su estado.
 *
 * `db`: transacción o cliente sin alcance; `refund_items` no está en el de tienda.
 */
export async function partiallyDispatchedLines(
  db: any,
  p: {
    order_id: number;
    line_ids: number[];
    note_id?: number;
    voided_note_id?: number;
    /** El reembolso en curso, ya guardado: sus unidades todavía cuentan como de la línea. */
    refund?: { id: number; units: ReadonlyMap<number, number> };
    /** Se llena con lo que sigue afuera por una salida que no es de remisión. */
    other_out?: Map<number, number>;
  },
): Promise<Map<number, PartlyOut>> {
  if (p.line_ids.length === 0) return new Map();
  // Las anuladas dicen cuánto inventario lleva cada unidad de la línea.
  const notes = await notesOfLines(db, p.order_id, p.line_ids, ['delivered', 'invoiced', 'voided']);
  if (notes.length === 0) return new Map();

  const exits: LineExit[] = await db.inventory_transactions.findMany({
    // De toda la orden: una remisión que movió otra línea también repone esta.
    where: { order_items: { order_id: p.order_id }, quantity_change: { lt: 0 } },
    select: {
      order_item_id: true,
      product_id: true,
      quantity_change: true,
      notes: true,
      transaction_date: true,
    },
  });
  // La merma de un reembolso no es una salida de la venta: esas unidades ya no se deben.
  const sold = exits.filter((exit) => !exit.notes?.startsWith(REFUND_WRITE_OFF));
  const live = notes.filter(
    (note) =>
      note.status !== 'voided' && note.id !== p.note_id && note.id !== p.voided_note_id,
  );
  // Solo repone al anularse la que se entregó y movió algo (`reverseStockOnVoid`).
  const moved_by = new Set(exits.map(noteOf));
  const undone = notes.filter(
    (note) =>
      moved_by.has(note.id) &&
      (note.id === p.voided_note_id || (note.status === 'voided' && note.delivered_at != null)),
  );
  const undone_ids = new Set(undone.map((note) => note.id));
  const refunded = await returnedAfterExit(db, p.order_id, sold, p.refund?.id);
  const partial = new Map<number, PartlyOut>();
  /** Con una salida que no es de remisión: solo está a medias si no suma la línea. */
  const with_other_exit: number[] = [];
  for (const line_id of p.line_ids) {
    const own = sold.filter((exit) => exit.order_item_id === line_id);
    const sources = own.map((exit) => dispatchOfNote(exit.notes ?? ''));
    if (p.note_id != null && sources.includes(p.note_id)) continue;
    const moved = live.filter((note) => sources.includes(note.id));
    let out = dispatchedUnitsByLine(moved).get(line_id) ?? 0;
    let sent = dispatchedUnitsByLine(live).get(line_id) ?? 0;
    if (sources.includes(null)) {
      const left = unitsOutWithoutNote(line_id, own, notes, undone);
      // Ninguna remisión movió la línea: salió completa por el otro camino.
      if (left == null) continue;
      const other = Math.max(0, left - (refunded.get(line_id) ?? 0));
      out += other;
      sent += other;
      p.other_out?.set(line_id, other);
      with_other_exit.push(line_id);
    }
    // Una salida de otra remisión (antigua, sin vínculo) no dice cuánto llevó: se
    // toma como completa.
    const all_back =
      own.length > 0 && sources.every((id) => id === null || undone_ids.has(id));
    if (out > 0 || all_back) partial.set(line_id, { out, sent });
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
      const kept =
        Number(line.quantity) -
        Number(line.refunded_qty ?? 0) +
        (p.refund?.units.get(line.id) ?? 0);
      if (partial.get(line.id)!.out >= kept) partial.delete(line.id);
    }
  }
  return partial;
}

/**
 * De las unidades que se reembolsan o cancelan ahora (`returning`), cuántas nunca
 * salieron de la tienda: no se reingresan, solo se suelta su apartado. Solo trae las
 * líneas que las tienen. La orden ya viene bloqueada.
 *
 * Primero vuelve lo que salió por fuera de una remisión, la misma cuenta de
 * `partiallyDispatchedLines`; luego lo que falta por remitir, que es lo que un
 * reembolso le quita a lo pendiente; y al final lo que llevó una remisión.
 */
export async function unitsNeverOut(
  db: any,
  p: {
    order_id: number;
    lines: ReadonlyArray<{ id: number; quantity: unknown; returning: number }>;
    /** Reembolso en curso, con lo que pide de cada línea. */
    refund?: { id: number; units: ReadonlyMap<number, number> };
  },
): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  const lines = p.lines.filter((line) => line.returning > 0);
  if (lines.length === 0) return result;
  const other_out = new Map<number, number>();
  const partial = await partiallyDispatchedLines(db, {
    order_id: p.order_id,
    line_ids: lines.map((line) => line.id),
    refund: p.refund,
    other_out,
  });
  if (partial.size === 0) return result;
  const rows: Array<{
    order_item_id: number;
    quantity: number;
    route_returned_quantity: number | null;
  }> = await db.refund_items.findMany({
    where: {
      order_item_id: { in: [...partial.keys()] },
      refunds: { state: { in: [...REFUND_LEDGER_STATES] } },
      ...(p.refund ? { refund_id: { not: p.refund.id } } : {}),
    },
    select: { order_item_id: true, quantity: true, route_returned_quantity: true },
  });
  for (const line of lines) {
    const out = partial.get(line.id)?.out;
    if (out === undefined) continue;
    // Lo que volvió con la ruta salió con su remisión: ya está en `out`.
    const refunded = rows
      .filter((row) => row.order_item_id === line.id)
      .reduce(
        (sum, row) => sum + Number(row.quantity) - Number(row.route_returned_quantity ?? 0),
        0,
      );
    const waiting = Math.max(0, Number(line.quantity) - out - refunded);
    const units = Math.min(
      waiting,
      Math.max(0, line.returning - (other_out.get(line.id) ?? 0)),
    );
    if (units > 0) result.set(line.id, units);
  }
  return result;
}

/**
 * Líneas cuya marca `inventory_committed` se apaga al anular una remisión: las que
 * quedan sin nada afuera. Si la remisión no movió nada, su anulación tampoco repuso
 * nada: lo que ya había salido por otro camino sigue afuera y conserva su marca.
 */
export async function linesFreedByVoid(
  db: any,
  p: { order_id: number; line_ids: number[]; voided_note_id: number },
): Promise<number[]> {
  const partial = await partiallyDispatchedLines(db, p);
  const candidates = p.line_ids.filter((id) => !((partial.get(id)?.out ?? 0) > 0));
  if (candidates.length === 0) return [];
  const exits: Array<Pick<LineExit, 'order_item_id' | 'notes'>> =
    await db.inventory_transactions.findMany({
      where: { order_items: { order_id: p.order_id }, quantity_change: { lt: 0 } },
      select: { order_item_id: true, notes: true },
    });
  if (exits.some((exit) => dispatchOfNote(exit.notes ?? '') === p.voided_note_id)) {
    return candidates;
  }
  const with_exit = new Set(exits.map((exit) => exit.order_item_id));
  return candidates.filter((id) => !with_exit.has(id));
}

/**
 * Cuántas unidades descuenta el cierre de una línea sin marca (`inventory_committed`)
 * con remisiones anuladas y unidades reembolsadas: las que conserva el cliente. Solo
 * trae esas líneas; las demás descuentan todo, como siempre.
 *
 * Anular repone todo lo que llevaba la remisión. Si un reembolso ya había devuelto
 * parte de eso, quedó sumado dos veces: esas unidades se descuentan además. Lo
 * reembolsado que nunca salió no se reingresó, y no se descuenta.
 */
export async function unitsToCommitAfterVoid(
  db: any,
  p: {
    order_id: number;
    lines: ReadonlyArray<{
      id: number;
      product_id: number | null;
      quantity: number;
      stock_units_consumed?: number | null;
      refunded_qty?: unknown;
    }>;
  },
): Promise<Map<number, number>> {
  const result = new Map<number, number>();
  if (p.lines.length === 0) return result;
  const line_ids = p.lines.map((line) => line.id);
  const voided = await notesOfLines(db, p.order_id, line_ids, ['voided']);
  if (voided.length === 0) return result;
  const moves: LineExit[] = await db.inventory_transactions.findMany({
    where: { order_items: { order_id: p.order_id } },
    select: {
      order_item_id: true,
      product_id: true,
      quantity_change: true,
      notes: true,
      transaction_date: true,
    },
  });
  const moved_by = new Set(moves.filter((move) => move.quantity_change < 0).map(noteOf));
  const undone = voided.filter((note) => note.delivered_at != null && moved_by.has(note.id));
  if (undone.length === 0) return result;
  const refunds: Array<{
    order_item_id: number;
    quantity: number;
    inventory_action: string | null;
    route_returned_quantity: number | null;
  }> = await db.refund_items.findMany({
    where: {
      order_item_id: { in: line_ids },
      refunds: { state: { in: [...REFUND_LEDGER_STATES] } },
    },
    select: {
      order_item_id: true,
      quantity: true,
      inventory_action: true,
      route_returned_quantity: true,
    },
  });

  for (const line of p.lines) {
    const own = moves.filter((move) => move.order_item_id === line.id);
    const write_offs = own.filter((move) => move.notes?.startsWith(REFUND_WRITE_OFF));
    const sold = own.filter((move) => move.quantity_change < 0 && !write_offs.includes(move));
    const carried = dispatchedUnitsByLine(undone).get(line.id) ?? 0;
    if (carried === 0 || sold.length === 0) continue;
    /** Unidades de la orden de esos movimientos; un combo se mide por sus componentes. */
    const unitsOf = (rows: readonly LineExit[]) =>
      Math.max(
        0,
        ...[...new Set(rows.map((row) => row.product_id))].map((product_id) => {
          const per_unit =
            product_id === line.product_id
              ? resolveLineStockUnits(line.quantity, line.quantity, line.stock_units_consumed) /
                line.quantity
              : stockPerUnit(line.id, product_id, sold, undone);
          const stock = rows
            .filter((row) => row.product_id === product_id)
            .reduce((sum, row) => sum + Math.abs(Number(row.quantity_change)), 0);
          return per_unit > 0 ? stock / per_unit : 0;
        }),
      );
    const refunded = refunds.filter((row) => row.order_item_id === line.id);
    const damaged = refunded
      .filter((row) => row.inventory_action === 'write_off')
      .reduce((sum, row) => sum + Number(row.quantity), 0);
    const by_route = refunded
      .filter((row) => row.inventory_action !== 'write_off')
      .reduce((sum, row) => sum + Number(row.route_returned_quantity ?? 0), 0);
    const came_back =
      unitsOf(
        own.filter((move) => move.quantity_change > 0 && move.notes?.startsWith(REFUND_RESTOCK)),
      ) +
      by_route +
      // Lo dañado que sí había salido no deja salida propia; lo que no, sí.
      Math.max(0, damaged - unitsOf(write_offs));
    const twice = Math.min(came_back, Math.max(0, came_back + carried - unitsOf(sold)));
    const kept = Number(line.quantity) - Number(line.refunded_qty ?? 0);
    result.set(line.id, Math.min(Number(line.quantity), Math.max(0, Math.round(kept + twice))));
  }
  return result;
}

type NoteUnits = Parameters<typeof dispatchedUnitsByLine>[0][number] & {
  id: number;
  status: string;
  delivered_at: Date | null;
};

interface LineExit {
  order_item_id: number;
  product_id: number;
  quantity_change: number;
  notes: string | null;
  transaction_date: Date | null;
}

const REFUND_WRITE_OFF = 'Refund write-off #';
const REFUND_RESTOCK = 'Refund #';
const noteOf = (exit: LineExit) => dispatchOfNote(exit.notes ?? '');

/** Remisiones de venta de esas líneas, con las unidades que llevan de cada una. */
function notesOfLines(
  db: any,
  order_id: number,
  line_ids: number[],
  statuses: string[],
): Promise<NoteUnits[]> {
  return db.dispatch_notes.findMany({
    where: {
      order_id,
      status: { in: statuses },
      direction: 'outbound',
      dispatch_note_items: { some: { sales_order_item_id: { in: line_ids } } },
      ...NOT_ANNEXED_REPLACEMENT_WHERE,
    },
    select: {
      id: true,
      status: true,
      delivered_at: true,
      dispatch_note_items: {
        where: { sales_order_item_id: { in: line_ids } },
        select: { sales_order_item_id: true, dispatched_quantity: true },
      },
    },
  });
}

/**
 * Unidades de cada línea reembolsadas, o canceladas ya entregadas, después de su
 * primera salida que no es de remisión.
 */
async function returnedAfterExit(
  db: any,
  order_id: number,
  exits: ReadonlyArray<LineExit>,
  current_refund_id?: number,
): Promise<Map<number, number>> {
  const since = new Map<number, number>();
  for (const exit of exits) {
    if (noteOf(exit) != null) continue;
    const at = exit.transaction_date?.getTime() ?? 0;
    since.set(exit.order_item_id, Math.min(since.get(exit.order_item_id) ?? at, at));
  }
  const units = new Map<number, number>();
  if (since.size === 0) return units;
  const rows: Array<{ order_item_id: number; quantity: number; created_at: Date | null }> =
    await db.refund_items.findMany({
      where: {
        order_item_id: { in: [...since.keys()] },
        refunds: { state: { in: [...REFUND_LEDGER_STATES] } },
        ...(current_refund_id != null ? { refund_id: { not: current_refund_id } } : {}),
      },
      select: { order_item_id: true, quantity: true, created_at: true },
    });
  const cancelled: Array<{ order_item_id: number; created_at: Date | null; payload: any }> =
    (await db.order_events?.findMany({
      where: {
        order_id,
        order_item_id: { in: [...since.keys()] },
        event_type: 'item_cancelled',
      },
      select: { order_item_id: true, created_at: true, payload: true },
    })) ?? [];
  const cancelled_units = cancelled
    .filter(({ payload }) => payload?.partial && payload.delivered)
    .map(({ payload, ...event }) => ({
      ...event,
      quantity: Number(payload.quantity_cancelled ?? 0),
    }));
  for (const row of [...rows, ...cancelled_units]) {
    const at = since.get(row.order_item_id);
    if (at === undefined || (row.created_at?.getTime() ?? 0) < at) continue;
    units.set(row.order_item_id, (units.get(row.order_item_id) ?? 0) + Number(row.quantity));
  }
  return units;
}

const carriedBy = (line_id: number, note: NoteUnits) =>
  dispatchedUnitsByLine([note]).get(line_id) ?? 0;

const stockMovedBy = (
  exits: ReadonlyArray<LineExit>,
  note_id: number | null,
  product_id: number,
) =>
  exits
    .filter((exit) => noteOf(exit) === note_id && exit.product_id === product_id)
    .reduce((sum, exit) => sum + Math.abs(Number(exit.quantity_change)), 0);

/** Mayor inventario por unidad: la que descontó solo una parte da de menos. */
const stockPerUnit = (
  line_id: number,
  product_id: number,
  exits: ReadonlyArray<LineExit>,
  notes: ReadonlyArray<NoteUnits>,
) =>
  Math.max(
    0,
    ...notes
      .filter((note) => carriedBy(line_id, note) > 0)
      .map((note) => stockMovedBy(exits, note.id, product_id) / carriedBy(line_id, note)),
  );

/**
 * Unidades de la orden que siguen afuera por movimientos que no son de una
 * remisión. La equivalencia sale de lo que movieron las remisiones de la misma
 * línea, así vale igual para empaques y combos. `null` si ninguna movió la línea.
 *
 * Anular una remisión que movió algo repone todo lo que llevaba, aunque haya
 * descontado menos porque el resto ya había salido por aquí: esa diferencia se resta.
 */
function unitsOutWithoutNote(
  line_id: number,
  exits: ReadonlyArray<LineExit>,
  notes: ReadonlyArray<NoteUnits>,
  undone: ReadonlyArray<NoteUnits>,
): number | null {
  let units: number | null = null;
  for (const product_id of new Set(exits.map((exit) => exit.product_id))) {
    const rate = stockPerUnit(line_id, product_id, exits, notes);
    if (rate <= 0) continue;
    const excess = undone.reduce(
      (sum, note) =>
        sum +
        Math.max(0, carriedBy(line_id, note) - stockMovedBy(exits, note.id, product_id) / rate),
      0,
    );
    const left = Math.round(stockMovedBy(exits, null, product_id) / rate - excess);
    units = Math.max(units ?? 0, left);
  }
  return units;
}
