import type { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ANNEXED_REPLACEMENT_WHERE } from '../../dispatch-notes/utils/return-replacement.util';
import { soldUnitCost } from '../../inventory/shared/helpers/restock-at-sold-cost.helper';
import { deliveredStockCostOf } from '../../inventory/shared/helpers/delivered-stock-cost.helper';
import { lineAddonsNote, lineAddonsSold } from '../../kitchen-fire/addon-return';
import { REFUND_LEDGER_STATES } from '../order-flow/services/refund-calculation.service';
import { isMoneyDecision } from '../order-flow/utils/return-decision.util';
import {
  deliveryNoteOf,
  dispatchOfNote,
  ITEM_DELIVERY_NOTE,
  PRODUCTION_COST_NOTES,
  replacementNoteOf,
  UNBOOKED_SALE_NOTES,
} from './booked-sale-cost.util';
import type { ExitRef } from './cost-exit';

type Tx = Prisma.TransactionClient;
type Movements = Prisma.inventory_transactionsWhereInput;

export interface ReturnedLine {
  id: number;
  order_id: number;
  quantity: unknown;
  product_id: number | null;
  product_variant_id: number | null;
  addons_consumed_at: Date | null;
  fulfillment_destination?: string | null;
}

/** Una salida de la línea: con qué movimientos se fue y qué asiento cargó su costo. */
interface LineExit {
  is_sale: boolean;
  sold: Movements;
  addons_sold: Movements;
  /** `null`: salió sin asiento de costo. */
  exit: ExitRef | null;
  addons_exit: ExitRef | null;
}

/** Unidades de la línea que vuelven, de una misma salida. */
export interface ReturnedPart extends LineExit {
  units: number;
}

/** Movimientos con que salió una remisión. Un combo agrega su nombre después de la nota. */
export function leftWithNote(dispatch_note_id: number): Movements {
  const note = deliveryNoteOf(dispatch_note_id);
  return { OR: [{ notes: note }, { notes: { startsWith: `${note} ` } }] };
}

/**
 * La venta de la línea. Se mira por línea: en un mismo pedido unas salen con una remisión,
 * otras con otra y otras sin asiento. Lo que sacó una remisión anulada ya volvió con ella.
 */
export async function saleExit(tx: Tx, line: ReturnedLine): Promise<LineExit> {
  const rows = await tx.inventory_transactions.findMany({
    where: { order_item_id: line.id, quantity_change: { lt: 0 } },
    select: { id: true, notes: true },
    orderBy: { id: 'asc' },
  });
  const left = rows.map((row) => {
    const notes = row.notes ?? '';
    return { id: row.id, notes, dispatch_note_id: dispatchOfNote(notes) };
  });
  const note_ids = [...new Set(left.flatMap((row) => row.dispatch_note_id ?? []))];
  const voided = note_ids.length
    ? ((await tx.dispatch_notes?.findMany({
        where: { id: { in: note_ids }, status: 'voided' },
        select: { id: true },
      })) ?? [])
    : [];
  const undone = left.filter((row) => voided.some((note) => note.id === row.dispatch_note_id));
  const live = left.filter((row) => !undone.includes(row));

  const has_note = (sale_notes: readonly string[]) =>
    live.some((row) => sale_notes.some((note) => row.notes.startsWith(note)));
  const dispatch_note_id = live.at(-1)?.dispatch_note_id ?? null;
  const by_production =
    line.fulfillment_destination === 'production' && has_note(PRODUCTION_COST_NOTES);
  const addons_sold = lineAddonsSold(line);
  // Lo entregado línea por línea entra con el cierre de su venta (QUI-1458).
  const unbooked = has_note(UNBOOKED_SALE_NOTES) && !(await closedWithItsCost(tx, line, live));
  return {
    is_sale: true,
    sold: {
      order_item_id: line.id,
      ...(undone.length > 0 && live.length > 0 && { id: { notIn: undone.map((row) => row.id) } }),
    },
    addons_sold,
    // Un combo agrega su nombre después de la nota.
    exit: unbooked
      ? null
      : dispatch_note_id !== null
        ? { dispatch_note_id }
        : { order_item_id: line.id, ...(by_production && { by_production }) },
    addons_exit: (await addonsLeftUnbooked(tx, line, addons_sold)) ? null : { order_item_id: line.id },
  };
}

/**
 * QUI-1458 — la entrega de una línea guarda su costo en el historial y el cierre de la venta
 * (entregada o finalizada) lo asienta con el de las demás. ¿Ese cierre ya pasó? Antes de él
 * no hay asiento que regresar: `OrderStockCommitService` resta lo que haya vuelto. Una
 * entrega sin ese costo guardado es anterior a la regla: nunca se contabilizó.
 */
async function closedWithItsCost(
  tx: Tx,
  line: ReturnedLine,
  left: ReadonlyArray<{ notes: string }>,
): Promise<boolean> {
  const delivery_notes = [ITEM_DELIVERY_NOTE, lineAddonsNote(line.id, ITEM_DELIVERY_NOTE)];
  if (!left.some((row) => delivery_notes.some((note) => row.notes.startsWith(note)))) return false;
  const deliveredWithCost = { order_item_id: line.id, event_type: 'item_delivered' };
  const order = await tx.orders.findFirst({
    where: { id: line.order_id },
    select: {
      order_events: {
        where: {
          OR: [
            deliveredWithCost,
            { event_type: 'state_changed', to_state: { in: ['delivered', 'finished'] } },
          ],
        },
        select: { id: true, event_type: true, payload: true },
      },
      // Lo cargado a una habitación se entregó en su orden de origen.
      lodging_folio: {
        select: {
          room_charges: {
            where: { item_ids: { has: line.id } },
            select: {
              source_order: {
                select: {
                  order_events: {
                    where: deliveredWithCost,
                    select: { id: true, event_type: true, payload: true },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
  const events = [
    ...(order?.order_events ?? []),
    ...(order?.lodging_folio?.room_charges ?? []).flatMap((row) => row.source_order.order_events),
  ];
  const delivered = events.find(
    (event) => event.event_type === 'item_delivered' && deliveredStockCostOf([event]) > 0,
  );
  return (
    delivered != null &&
    events.some((event) => event.event_type === 'state_changed' && event.id > delivered.id)
  );
}

/** ¿Las adiciones de la línea salieron sin que su costo llegara a Contabilidad? */
async function addonsLeftUnbooked(tx: Tx, line: ReturnedLine, sold: Movements): Promise<boolean> {
  if (!line.addons_consumed_at) return false;
  const unbooked = UNBOOKED_SALE_NOTES.map((sale) => lineAddonsNote(line.id, sale));
  const rows = await tx.inventory_transactions.findMany({
    where: { ...sold, quantity_change: { lt: 0 } },
    select: { notes: true },
  });
  const left = rows.map((row) => ({ notes: row.notes ?? '' }));
  return (
    left.some((row) => unbooked.includes(row.notes)) && !(await closedWithItsCost(tx, line, left))
  );
}

interface NoteItem {
  product_id: number;
  product_variant_id: number | null;
  sales_order_item_id: number | null;
}
const isOfLine = (item: NoteItem, line: ReturnedLine): boolean =>
  item.sales_order_item_id != null
    ? item.sales_order_item_id === line.id
    : item.product_id === line.product_id &&
      (item.product_variant_id ?? null) === (line.product_variant_id ?? null);
const NOTE_ITEM = {
  product_id: true,
  product_variant_id: true,
  sales_order_item_id: true,
  dispatched_quantity: true,
} as const;

/** Lo que pasó con las unidades de la línea: vuelven (`back`) o sale otra (`out`). */
interface Step {
  at: number;
  back?: number;
  out?: ReturnedPart;
  is_current?: boolean;
}

/**
 * QUI-1419 — de qué salida son las `units` que vuelven ahora. Sin reposiciones, de la
 * venta. Con ellas se recorre lo que pasó en orden y vuelve primero lo último que se
 * entregó: la unidad repuesta reemplazó a la que ya había vuelto o se dañó.
 */
export async function returnedParts(
  tx: Tx,
  line: ReturnedLine,
  units: number,
  /** El reembolso que las trae: ocupa el lugar de cuando se pidió. */
  refund_id?: number,
): Promise<ReturnedPart[]> {
  const sale = await saleExit(tx, line);
  const decisions =
    (await tx.order_return_decisions?.findMany({
      where: { order_id: line.order_id },
      select: {
        id: true, order_item_id: true, decision: true, quantity: true, inventory_action: true,
        replacement_status: true, replacement_at: true, created_at: true,
      },
      orderBy: { id: 'asc' },
    })) ?? [];
  const steps = [
    ...(await replacedByDecision(tx, line, decisions)),
    ...(await replacedByNote(tx, line)),
  ];
  if (steps.length === 0) return [{ ...sale, units }];

  for (const row of decisions) {
    if (row.order_item_id !== line.id || isMoneyDecision(row.decision)) continue;
    if (row.inventory_action !== 'no_return') {
      steps.push({ at: row.created_at.getTime(), back: row.quantity });
    }
  }
  const refunded = await tx.refund_items.findMany({
    where: {
      order_item_id: line.id,
      inventory_action: { not: 'no_return' },
      OR: [
        { refunds: { state: { in: [...REFUND_LEDGER_STATES] } } },
        ...(refund_id === undefined ? [] : [{ refund_id }]),
      ],
    },
    select: { refund_id: true, quantity: true, route_returned_quantity: true, created_at: true },
  });
  for (const row of refunded) {
    const is_current = refund_id !== undefined && row.refund_id === refund_id;
    steps.push({
      at: row.created_at?.getTime() ?? 0,
      // Lo que ya había vuelto con la ruta lo cuenta su remisión.
      back: is_current ? units : Number(row.quantity) - (row.route_returned_quantity ?? 0),
      is_current,
    });
  }
  const returns = await tx.dispatch_notes.findMany({
    where: {
      subtype: 'customer_return',
      status: 'received',
      OR: [{ order_id: line.order_id }, { related_dispatch: { order_id: line.order_id } }],
    },
    select: { delivered_at: true, created_at: true, dispatch_note_items: { select: NOTE_ITEM } },
  });
  for (const note of returns) {
    const back = note.dispatch_note_items
      .filter((item) => isOfLine(item, line))
      .reduce((sum, item) => sum + Number(item.dispatched_quantity), 0);
    steps.push({ at: (note.delivered_at ?? note.created_at)?.getTime() ?? 0, back });
  }
  // Unidades entregadas que se cancelaron antes y volvieron: la línea ya no las cuenta.
  let cancelled = 0;
  for (const { at, back } of await cancelledUnits(tx, line)) {
    cancelled += back;
    steps.push({ at, back });
  }
  if (!steps.some((step) => step.is_current)) {
    steps.push({ at: Number.MAX_SAFE_INTEGER, back: units, is_current: true });
  }
  // En una misma decisión, lo que vuelve entra antes de que salga su reposición.
  steps.sort((a, b) => a.at - b.at || Number(!!a.out) - Number(!!b.out));

  const with_customer: ReturnedPart[] = [{ ...sale, units: Number(line.quantity) + cancelled }];
  for (const { back = 0, out, is_current } of steps) {
    if (out) {
      with_customer.push(out);
      continue;
    }
    const parts: ReturnedPart[] = [];
    let left = back;
    while (left > 0 && with_customer.length > 0) {
      const last = with_customer[with_customer.length - 1];
      const used = Math.min(left, last.units);
      if (used > 0) parts.push({ ...last, units: used });
      left -= used;
      if (used === last.units) with_customer.pop();
      else with_customer[with_customer.length - 1] = { ...last, units: last.units - used };
    }
    if (is_current) return left > 0 ? [...parts, { ...sale, units: left }] : parts;
  }
  return [{ ...sale, units }];
}

/**
 * QUI-1440 — cancelaciones por partes que volvieron al inventario: las de lo entregado y
 * las de una línea cuyo «Listo» se deshizo (`restocked_after_undo`).
 */
async function cancelledUnits(tx: Tx, line: ReturnedLine): Promise<{ at: number; back: number }[]> {
  const events =
    (await tx.order_events?.findMany({
      where: { order_id: line.order_id, order_item_id: line.id, event_type: 'item_cancelled' },
      select: { created_at: true, payload: true },
    })) ?? [];
  return events.flatMap(({ created_at, payload }) => {
    const { partial, delivered, destination, restocked_after_undo, quantity_cancelled } = (payload ??
      {}) as {
      partial?: boolean;
      delivered?: boolean;
      destination?: string;
      restocked_after_undo?: boolean;
      quantity_cancelled?: number;
    };
    const back = Number(quantity_cancelled ?? 0);
    const restocked = restocked_after_undo || (delivered && destination === 'restock');
    return partial && restocked && back > 0
      ? [{ at: created_at.getTime(), back }]
      : [];
  });
}

type Decision = Prisma.order_return_decisionsGetPayload<{
  select: { id: true; order_item_id: true; quantity: true; replacement_status: true; replacement_at: true; created_at: true };
}>;

/**
 * Reposiciones entregadas desde el pedido. Sus movimientos no dicen la línea: son los que
 * llevan la nota del pedido entre la reposición anterior y esta, que van una a la vez.
 */
async function replacedByDecision(
  tx: Tx,
  line: ReturnedLine,
  decisions: readonly Decision[],
): Promise<Step[]> {
  const delivered = decisions
    .flatMap((row) =>
      row.replacement_status === 'delivered' && row.replacement_at
        ? [{ ...row, replacement_at: row.replacement_at }]
        : [],
    )
    .sort((a, b) => a.replacement_at.getTime() - b.replacement_at.getTime());
  if (!delivered.some((row) => row.order_item_id === line.id)) return [];
  const order = await tx.orders.findFirst({
    where: { id: line.order_id },
    select: { order_number: true },
  });
  return delivered.flatMap((row, index) => {
    if (row.order_item_id !== line.id) return [];
    const before = delivered[index - 1]?.replacement_at;
    const sold: Movements = {
      organization_id: RequestContextService.getOrganizationId(),
      order_item_id: null,
      notes: replacementNoteOf(order?.order_number ?? ''),
      transaction_date: { lte: row.replacement_at, ...(before && { gt: before }) },
    };
    const exit = { decision_id: row.id };
    return [{
      at: Math.max(row.replacement_at.getTime(), row.created_at.getTime()),
      out: {
        is_sale: false, units: row.quantity, sold, addons_sold: sold, exit, addons_exit: exit,
      },
    }];
  });
}

/** Reposiciones enviadas en una remisión anexa al pedido (QUI-1127). */
async function replacedByNote(tx: Tx, line: ReturnedLine): Promise<Step[]> {
  const notes =
    (await tx.dispatch_notes?.findMany({
      where: {
        ...ANNEXED_REPLACEMENT_WHERE,
        order_id: line.order_id,
        status: { in: ['delivered', 'invoiced'] },
      },
      select: {
        id: true,
        delivered_at: true,
        created_at: true,
        dispatch_note_items: { select: NOTE_ITEM },
        related_dispatch: { select: { dispatch_note_items: { select: NOTE_ITEM } } },
      },
    })) ?? [];
  return notes.flatMap((note) => {
    const units = note.dispatch_note_items
      .filter((item) => isOfLine(item, line))
      .reduce((sum, item) => sum + Number(item.dispatched_quantity), 0);
    // La línea la dice la devolución que se repone.
    const is_own = note.related_dispatch?.dispatch_note_items.some((item) => isOfLine(item, line));
    if (units <= 0 || !is_own) return [];
    const sold: Movements = {
      organization_id: RequestContextService.getOrganizationId(),
      ...leftWithNote(note.id),
    };
    const exit = { dispatch_note_id: note.id };
    return [{
      at: (note.delivered_at ?? note.created_at)?.getTime() ?? 0,
      out: { is_sale: false, units, sold, addons_sold: sold, exit, addons_exit: exit },
    }];
  });
}

/**
 * Costo unitario de un insumo de un plato que vuelve, y cuánto de él es de cada salida.
 * `sale_unit_cost`: el que tuvo en la venta.
 */
export async function returnedLeafCost(
  tx: Tx,
  parts: readonly ReturnedPart[],
  leaf: { product_id: number; product_variant_id: number | null },
  sale_unit_cost: number,
): Promise<{ unit_cost: number; by_part: number[] }> {
  if (parts.every((part) => part.is_sale)) {
    return { unit_cost: sale_unit_cost, by_part: parts.map((_, i) => (i === 0 ? sale_unit_cost : 0)) };
  }
  const units = parts.reduce((sum, part) => sum + part.units, 0);
  const by_part: number[] = [];
  for (const part of parts) {
    const cost = part.is_sale
      ? sale_unit_cost
      : ((await soldUnitCost(tx, part.sold, {
          product_id: leaf.product_id,
          variant_id: leaf.product_variant_id ?? undefined,
        })) ?? sale_unit_cost);
    by_part.push((cost * part.units) / units);
  }
  return { unit_cost: by_part.reduce((sum, cost) => sum + cost, 0), by_part };
}
