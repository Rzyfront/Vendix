import { Prisma } from '@prisma/client';
import { replacementOrderMarker } from '../../dispatch-notes/utils/return-replacement.util';

/**
 * QUI-1376 — lo que volvió de una orden en las entregas parciales de sus rutas.
 *
 * - Cobrada «solo lo entregado» (`delivered_only`): esas unidades salieron de la
 *   venta. No se deben, no se facturan y no son un reembolso.
 * - Cobrada completa o prepagada (`full`): siguen pagadas. Hay dinero por
 *   devolver, pero la mercancía ya la repuso (o la desechó) el cierre de ruta.
 */

/** Lectura de las paradas parciales de una orden (relación `dispatch_notes`). */
export const ORDER_ROUTE_RETURNS = {
  where: { dispatch_route_stops: { some: { result: 'partial' } } },
  select: {
    dispatch_route_stops: {
      where: { result: 'partial' },
      select: {
        partial_collection_mode: true,
        undelivered_amount: true,
        return_dispatch_note: {
          select: {
            id: true,
            status: true,
            dispatch_note_items: {
              orderBy: { id: 'asc' },
              select: {
                sales_order_item_id: true,
                product_id: true,
                product_variant_id: true,
                dispatched_quantity: true,
                total_price: true,
                tax_amount: true,
                lot_serial: true,
                return_disposition: true,
              },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.orders$dispatch_notesArgs;

interface ReturnedItem {
  sales_order_item_id?: number | null;
  product_id: number;
  product_variant_id?: number | null;
  dispatched_quantity: number;
  total_price?: unknown;
  tax_amount?: unknown;
  lot_serial?: string | null;
  return_disposition?: string | null;
}

export interface OrderRouteReturns {
  dispatch_notes?: ReadonlyArray<{
    dispatch_route_stops?: ReadonlyArray<{
      partial_collection_mode?: string | null;
      undelivered_amount?: unknown;
      return_dispatch_note?: {
        id: number;
        status?: string | null;
        dispatch_note_items: ReadonlyArray<ReturnedItem>;
      } | null;
    }>;
  }> | null;
}

interface OrderLineRef {
  id?: number;
  product_id?: number | null;
  product_variant_id?: number | null;
}

const cents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);

const partialStops = (order: OrderRouteReturns) =>
  (order.dispatch_notes ?? []).flatMap((note) => note.dispatch_route_stops ?? []);

/** Las devoluciones viejas no guardaban la línea: vale el producto si es único. */
export function orderLineOf(
  item: Pick<ReturnedItem, 'sales_order_item_id' | 'product_id' | 'product_variant_id'>,
  lines: ReadonlyArray<OrderLineRef>,
): number | null {
  if (item.sales_order_item_id != null) return item.sales_order_item_id;
  const same = lines.filter(
    (line) =>
      line.product_id === item.product_id &&
      (line.product_variant_id ?? null) === (item.product_variant_id ?? null),
  );
  return same.length === 1 ? (same[0].id ?? null) : null;
}

/** Valor que el cliente dejó de deber porque no se le entregó. */
export function undeliveredValue(order: OrderRouteReturns): number {
  return (
    partialStops(order)
      .filter((stop) => stop.partial_collection_mode === 'delivered_only')
      .reduce((sum, stop) => sum + cents(stop.undelivered_amount), 0) / 100
  );
}

/** Unidades no entregadas de una línea, con la forma de una línea reembolsada. */
export interface UndeliveredRow {
  quantity: number;
  refund_amount: number;
  tax_amount: number;
  serial_numbers_snapshot: string | null;
}

/** Lo no entregado ni cobrado, por línea de la orden. */
export function undeliveredRows(
  order: OrderRouteReturns,
  lines: ReadonlyArray<OrderLineRef>,
): Map<number, UndeliveredRow[]> {
  const rows = new Map<number, UndeliveredRow[]>();
  for (const stop of partialStops(order)) {
    if (stop.partial_collection_mode !== 'delivered_only') continue;
    const items = stop.return_dispatch_note?.dispatch_note_items ?? [];
    const total = items.reduce((sum, item) => sum + cents(item.total_price), 0);
    // La última línea toma el centavo: juntas valen lo que se dejó de cobrar.
    const drift = cents(stop.undelivered_amount) - total;
    items.forEach((item, index) => {
      const line_id = orderLineOf(item, lines);
      if (line_id == null) return;
      const adjust =
        index === items.length - 1 && Math.abs(drift) <= items.length ? drift : 0;
      rows.set(line_id, [
        ...(rows.get(line_id) ?? []),
        {
          quantity: Number(item.dispatched_quantity),
          refund_amount: (cents(item.total_price) + adjust) / 100,
          tax_amount: Number(item.tax_amount ?? 0),
          serial_numbers_snapshot: item.lot_serial ?? null,
        },
      ]);
    });
  }
  return rows;
}

/** Unidades de una línea que ya volvieron por la ruta. */
export interface LineRouteReturns {
  /** Pagadas: son las primeras que cubre un reembolso. */
  paid: { restocked: number; discarded: number };
  /** Nunca cobradas: solo las alcanza un reembolso de toda la línea. */
  unpaid: { restocked: number; discarded: number };
}

type ReturnsReader = Pick<Prisma.TransactionClient, 'orders' | 'dispatch_notes'>;

/**
 * Lo que ya volvió por la ruta, por línea. Una devolución anulada no cuenta, ni
 * la que se repuso al cliente: esas unidades están otra vez en sus manos.
 */
export async function loadRouteReturnedUnits(
  db: ReturnsReader,
  args: {
    order_id: number;
    store_id: number;
    lines: ReadonlyArray<OrderLineRef>;
  },
): Promise<Map<number, LineRouteReturns>> {
  const units = new Map<number, LineRouteReturns>();
  const order = await db.orders.findFirst({
    where: { id: args.order_id, store_id: args.store_id },
    select: { dispatch_notes: ORDER_ROUTE_RETURNS },
  });
  const stops = partialStops(order ?? {}).filter(
    (stop) =>
      stop.return_dispatch_note && stop.return_dispatch_note.status !== 'voided',
  );
  if (stops.length === 0) return units;

  const paid_ids = stops
    .filter((stop) => stop.partial_collection_mode !== 'delivered_only')
    .map((stop) => stop.return_dispatch_note!.id);
  const replaced = await replacedReturnIds(db, args.store_id, paid_ids);
  for (const stop of stops) {
    const note = stop.return_dispatch_note!;
    if (replaced.has(note.id)) continue;
    const kind = stop.partial_collection_mode === 'delivered_only' ? 'unpaid' : 'paid';
    for (const item of note.dispatch_note_items) {
      const line_id = orderLineOf(item, args.lines);
      if (line_id == null) continue;
      const line = units.get(line_id) ?? {
        paid: { restocked: 0, discarded: 0 },
        unpaid: { restocked: 0, discarded: 0 },
      };
      line[kind][item.return_disposition === 'discard' ? 'discarded' : 'restocked'] +=
        Number(item.dispatched_quantity);
      units.set(line_id, line);
    }
  }
  return units;
}

/** Devoluciones cuya mercancía se volvió a enviar (remisión u orden nueva). */
export async function replacedReturnIds(
  db: ReturnsReader,
  store_id: number,
  return_ids: number[],
): Promise<Set<number>> {
  if (return_ids.length === 0) return new Set();
  const [notes, orders] = await Promise.all([
    db.dispatch_notes.findMany({
      where: {
        store_id,
        related_dispatch_id: { in: return_ids },
        subtype: 'customer_delivery',
        reason: 'replacement_shipment',
        status: { not: 'voided' },
      },
      select: { related_dispatch_id: true },
    }),
    db.orders.findMany({
      where: {
        store_id,
        state: { notIn: ['cancelled', 'refunded'] },
        OR: return_ids.map((id) => ({
          internal_notes: { contains: replacementOrderMarker(id) },
        })),
      },
      select: { internal_notes: true },
    }),
  ]);
  return new Set([
    ...notes.map((note) => note.related_dispatch_id!),
    ...return_ids.filter((id) =>
      orders.some((order) => order.internal_notes?.includes(replacementOrderMarker(id))),
    ),
  ]);
}

/**
 * De las `quantity` unidades que se reembolsan ahora, cuántas ya volvieron por
 * la ruta. Orden: primero lo pagado que ya volvió, luego lo que tiene el
 * cliente y al final lo que nunca se cobró. `before` son las ya reembolsadas.
 */
export function unitsBackByRoute(
  back: LineRouteReturns | undefined,
  args: { sold: number; before: number; quantity: number },
): { restocked: number; discarded: number } {
  if (!back) return { restocked: 0, discarded: 0 };
  const { paid, unpaid } = back;
  const held = Math.max(
    0,
    args.sold - paid.restocked - paid.discarded - unpaid.restocked - unpaid.discarded,
  );
  const from = args.before;
  const to = args.before + args.quantity;
  let start = 0;
  const overlap = (size: number) => {
    const units = Math.max(0, Math.min(to, start + size) - Math.max(from, start));
    start += size;
    return units;
  };
  const paid_restocked = overlap(paid.restocked);
  const paid_discarded = overlap(paid.discarded);
  overlap(held);
  return {
    restocked: paid_restocked + overlap(unpaid.restocked),
    discarded: paid_discarded + overlap(unpaid.discarded),
  };
}
