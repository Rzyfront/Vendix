import { Prisma } from '@prisma/client';
import { replacementOrderMarker } from '../../dispatch-notes/utils/return-replacement.util';
import { creditUnappliedAmount } from '../../payments/utils/credit-payment-legs.util';
import { settledPaymentAmount } from '../../payments/utils/payment-settled-amount.util';

/**
 * QUI-1376 — lo que volvió de una orden en las entregas parciales de sus rutas.
 *
 * - Cobrada «solo lo entregado» (`delivered_only`): esas unidades salieron de la
 *   venta. No se deben, no se facturan y no son un reembolso. Si el cliente
 *   había abonado más de lo entregado, parte de ellas sí estaba pagada: un
 *   reembolso por unidades las cubre a ellas primero (`paidReturns`).
 * - Cobrada completa o prepagada (`full`): siguen pagadas. Hay dinero por
 *   devolver, pero la mercancía ya la repuso (o la desechó) el cierre de ruta.
 */

/** Lectura de las paradas parciales de una orden (relación `dispatch_notes`). */
export const ORDER_ROUTE_RETURNS = {
  where: { dispatch_route_stops: { some: { result: 'partial' } } },
  select: {
    // Lo cobrado de la orden: dice si lo que volvió ya estaba pagado.
    order: {
      select: {
        grand_total: true,
        payments: {
          where: {
            state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] },
          },
          select: { amount: true, withheld_amount: true, gateway_response: true },
        },
      },
    },
    dispatch_route_stops: {
      where: { result: 'partial' },
      select: {
        settled_at: true,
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
    order?: {
      grand_total?: unknown;
      payments?: ReadonlyArray<{
        amount: Prisma.Decimal | number;
        withheld_amount?: Prisma.Decimal | number | null;
        gateway_response?: unknown;
      }>;
    } | null;
    dispatch_route_stops?: ReadonlyArray<{
      settled_at?: Date | null;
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

/**
 * Paradas «solo lo entregado» cuya mercancía ya estaba pagada, en todo o en
 * parte: el abono superó lo entregado y hay dinero por devolver. La última
 * liquidada es la que encontró menos saldo que descontar, así que el excedente
 * es primero de ella.
 */
function paidReturns(order: OrderRouteReturns) {
  const stops = partialStops(order).filter(
    (stop) => stop.partial_collection_mode === 'delivered_only',
  );
  const paid = new Set<(typeof stops)[number]>();
  const sale = (order.dispatch_notes ?? []).find((note) => note.order)?.order;
  if (!sale || stops.length === 0) return paid;
  const received = (sale.payments ?? []).reduce(
    (sum, payment) =>
      sum + cents(settledPaymentAmount(payment)) - cents(creditUnappliedAmount(payment)),
    0,
  );
  let excess = received - (cents(sale.grand_total) - cents(undeliveredValue(order)));
  const settled = (stop: (typeof stops)[number]) => stop.settled_at?.getTime() ?? 0;
  for (const stop of [...stops].reverse().sort((a, b) => settled(b) - settled(a))) {
    // Un centavo es redondeo, no un abono.
    if (excess <= 1) break;
    paid.add(stop);
    excess -= cents(stop.undelivered_amount);
  }
  return paid;
}

/** Devoluciones «solo lo entregado» que el cliente ya había pagado con su abono. */
export function paidReturnIds(order: OrderRouteReturns): Set<number> {
  return new Set([...paidReturns(order)].flatMap((stop) => stop.return_dispatch_note?.id ?? []));
}

/** Unidades no entregadas de una línea, con la forma de una línea reembolsada. */
export interface UndeliveredRow {
  /** El cliente las había pagado: un reembolso por unidades es de estas. */
  paid: boolean;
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
  const paid = paidReturns(order);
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
          paid: paid.has(stop),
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

/**
 * Lo que salió de una línea: lo reembolsado más lo que volvió por la ruta sin
 * cobrarse. Lo que volvió ya pagado y luego se reembolsó son las MISMAS
 * unidades: se cuentan una vez.
 */
export function mergeReturnedRows<R extends { quantity: unknown }>(
  refunded: ReadonlyArray<R>,
  returned: ReadonlyArray<UndeliveredRow> = [],
): Array<R | UndeliveredRow> {
  const paid = returned.filter((row) => row.paid);
  const unpaid = returned.filter((row) => !row.paid);
  if (paid.length === 0) return [...refunded, ...unpaid];
  const units = (rows: ReadonlyArray<{ quantity: unknown }>) =>
    rows.reduce((sum, row) => sum + Number(row.quantity), 0);
  if (units(refunded) < units(paid)) return [...paid, ...unpaid];
  // El reembolso no guarda los seriales que ya habían vuelto con la ruta.
  const serials = paid.map((row) => ({
    ...row,
    quantity: 0,
    refund_amount: 0,
    tax_amount: 0,
  }));
  return [...refunded, ...serials, ...unpaid];
}

/** Unidades de una línea que ya volvieron por la ruta. */
export interface LineRouteReturns {
  /** Pagadas: son las primeras que cubre un reembolso. */
  paid: { restocked: number; discarded: number };
  /** Nunca pagadas: solo las alcanza un reembolso de toda la línea. */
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

  const was_paid = paidReturns(order ?? {});
  const paid_ids = stops
    .filter((stop) => stop.partial_collection_mode !== 'delivered_only')
    .map((stop) => stop.return_dispatch_note!.id);
  const replaced = await replacedReturnIds(db, args.store_id, paid_ids);
  for (const stop of stops) {
    const note = stop.return_dispatch_note!;
    if (replaced.has(note.id)) continue;
    const kind =
      stop.partial_collection_mode === 'delivered_only' && !was_paid.has(stop)
        ? 'unpaid'
        : 'paid';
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
