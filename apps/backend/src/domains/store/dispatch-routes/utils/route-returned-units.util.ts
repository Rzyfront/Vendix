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
        // Sin confirmar todavía no cambia el pedido: ni sube la deuda ni baja el total.
        refunds: {
          where: { state: 'completed', order_effect: { not: null } },
          select: { amount: true, order_effect: true, refund_items: { select: { id: true } } },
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
      refunds?: ReadonlyArray<MoneyBack>;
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

/** Un reembolso, con lo que se eligió si fue dinero sin producto (QUI-1397). */
export interface MoneyBack {
  amount: unknown;
  order_effect?: string | null;
  refund_items: ReadonlyArray<unknown>;
}

interface OrderLineRef {
  id?: number;
  product_id?: number | null;
  product_variant_id?: number | null;
}

const cents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);

/** Dinero devuelto sin producto por el que alguien eligió (QUI-1397): ya no paga la venta. */
export function chosenMoneyBack(refunds: readonly MoneyBack[]): number {
  return (
    refunds
      .filter((refund) => refund.order_effect && refund.refund_items.length === 0)
      .reduce((sum, refund) => sum + cents(refund.amount), 0) / 100
  );
}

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
    -cents(chosenMoneyBack(sale.refunds ?? [])),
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
  /** Cuándo volvieron: un reembolso anterior no puede ser de ellas. */
  settled_at: Date | null;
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
          settled_at: stop.settled_at ?? null,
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

/** Fila de reembolso de una línea, para saber de cuáles unidades es. */
export interface RefundedRow {
  quantity: unknown;
  /** Las que la persona dijo que habían vuelto con la ruta. */
  route_returned_quantity?: number | null;
  created_at?: Date | null;
}

/** Unidades de una línea reembolsada que pueden ser de las que volvieron con la ruta. */
export const routeUnitsOf = (line: {
  quantity: unknown;
  route_returned_quantity?: number | null;
}): number => Math.min(Number(line.quantity), line.route_returned_quantity ?? Infinity);

/**
 * De cada reembolso, cuántas unidades son de las que volvieron con la ruta ya
 * pagadas. Vale lo que se guardó al reembolsar. Sin ese dato (reembolsos viejos)
 * son primero las de la ruta, si el reembolso es posterior a ella.
 */
export function routeUnitsRefunded(
  returned: ReadonlyArray<{ settled_at?: Date | null; quantity: number }>,
  refunds: ReadonlyArray<RefundedRow>,
): number[] {
  const time = (date: Date | null | undefined) => date?.getTime() ?? 0;
  const taken = refunds.map(() => 0);
  const order = refunds
    .map((row, index) => ({ row, index }))
    .sort((a, b) => time(a.row.created_at) - time(b.row.created_at));
  let used = 0;
  for (const { row, index } of order) {
    const back = returned
      .filter((r) => !row.created_at || time(r.settled_at) <= time(row.created_at))
      .reduce((sum, r) => sum + r.quantity, 0);
    taken[index] = Math.max(
      0,
      Math.min(row.route_returned_quantity ?? Infinity, Number(row.quantity), back - used),
    );
    used += taken[index];
  }
  return taken;
}

/**
 * Lo que salió de una línea: lo reembolsado más lo que volvió por la ruta sin
 * cobrarse. Lo que volvió ya pagado y luego se reembolsó son las MISMAS
 * unidades: se cuentan una vez.
 */
export function mergeReturnedRows<R extends RefundedRow>(
  refunded: ReadonlyArray<R>,
  returned: ReadonlyArray<UndeliveredRow> = [],
): Array<R | UndeliveredRow> {
  const paid = returned.filter((row) => row.paid);
  const unpaid = returned.filter((row) => !row.paid);
  if (paid.length === 0) return [...refunded, ...unpaid];
  const units = (rows: ReadonlyArray<{ quantity: number }>) =>
    rows.reduce((sum, row) => sum + row.quantity, 0);
  const taken = routeUnitsRefunded(paid, refunded);
  if (taken.reduce((sum, n) => sum + n, 0) < units(paid)) {
    // Lo de la ruta sale completo; del reembolso, solo las que tenía el cliente.
    return [
      ...paid,
      ...refunded.flatMap((row, i) => keptByCustomer(row, taken[i])),
      ...unpaid,
    ];
  }
  // El reembolso no guarda los seriales que ya habían vuelto con la ruta.
  const serials = paid.map((row) => ({
    ...row,
    quantity: 0,
    refund_amount: 0,
    tax_amount: 0,
  }));
  return [...refunded, ...serials, ...unpaid];
}

/** La fila de reembolso sin las unidades que ya habían vuelto con la ruta. */
function keptByCustomer<R extends RefundedRow>(row: R, by_route: number): R[] {
  if (by_route === 0) return [row];
  const quantity = Number(row.quantity);
  const left = quantity - by_route;
  if (left <= 0) return [];
  const money = row as { refund_amount?: unknown; tax_amount?: unknown };
  const share = (value: unknown) =>
    value == null ? value : Math.round((cents(value) * left) / quantity) / 100;
  return [
    {
      ...row,
      quantity: left,
      ...('refund_amount' in row ? { refund_amount: share(money.refund_amount) } : {}),
      ...('tax_amount' in row ? { tax_amount: share(money.tax_amount) } : {}),
    },
  ];
}

/** Unidades de una línea que ya volvieron por la ruta. */
export interface LineRouteReturns {
  /** Pagadas, por parada: un reembolso posterior puede ser de ellas. */
  paid: Array<{ settled_at: Date | null; restocked: number; discarded: number }>;
  /** Nunca pagadas: solo las alcanza un reembolso de toda la línea. */
  unpaid: { restocked: number; discarded: number };
}

type ReturnsReader = Pick<Prisma.TransactionClient, 'orders' | 'dispatch_notes'>;

/**
 * Lo que ya volvió por la ruta, por línea. Una devolución anulada no cuenta, ni
 * las unidades que se repusieron: están otra vez en manos del cliente.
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
  const replaced = await replacedUnits(db, args.store_id, stops);
  for (const stop of stops) {
    const note = stop.return_dispatch_note!;
    const kind =
      stop.partial_collection_mode === 'delivered_only' && !was_paid.has(stop)
        ? 'unpaid'
        : 'paid';
    for (const item of withoutReplaced(note.dispatch_note_items, replaced.get(note.id))) {
      const line_id = orderLineOf(item, args.lines);
      if (line_id == null || Number(item.dispatched_quantity) <= 0) continue;
      const line = units.get(line_id) ?? {
        paid: [],
        unpaid: { restocked: 0, discarded: 0 },
      };
      const quantity = Number(item.dispatched_quantity);
      const discard = item.return_disposition === 'discard';
      if (kind === 'paid') {
        line.paid.push({
          settled_at: stop.settled_at ?? null,
          restocked: discard ? 0 : quantity,
          discarded: discard ? quantity : 0,
        });
      } else {
        line.unpaid[discard ? 'discarded' : 'restocked'] += quantity;
      }
      units.set(line_id, line);
    }
  }
  return units;
}

/**
 * QUI-1402 — lo que ya volvió con una remisión de devolución hecha a mano, por línea. Las
 * de una ruta no entran (`loadRouteReturnedUnits`), ni las unidades que se repusieron al cliente.
 */
export async function loadManualReturnedUnits(
  db: ReturnsReader,
  args: { order_id: number; store_id: number; lines: ReadonlyArray<OrderLineRef> },
): Promise<Map<number, number>> {
  const units = new Map<number, number>();
  const notes = await db.dispatch_notes.findMany({
    where: {
      store_id: args.store_id,
      subtype: 'customer_return',
      status: 'received',
      related_dispatch: { order_id: args.order_id },
      dispatch_route_stops_as_return: { none: {} },
    },
    select: {
      id: true,
      dispatch_note_items: {
        select: {
          sales_order_item_id: true, product_id: true, product_variant_id: true,
          dispatched_quantity: true,
        },
      },
    },
  });
  const replaced = await replacedUnits(
    db, args.store_id, notes.map(({ id }) => ({ return_dispatch_note: { id } })),
  );
  for (const note of notes) {
    for (const item of withoutReplaced(note.dispatch_note_items, replaced.get(note.id))) {
      const line_id = orderLineOf(item, args.lines);
      if (line_id == null || Number(item.dispatched_quantity) <= 0) continue;
      units.set(line_id, (units.get(line_id) ?? 0) + Number(item.dispatched_quantity));
    }
  }
  return units;
}

/** Unidades de un producto que se le volvieron a enviar al cliente. */
export interface ReplacedUnits {
  product_id: number | null;
  product_variant_id: number | null;
  quantity: number;
}

/**
 * Lo que se repuso de cada devolución, en una remisión o en una orden nueva. Solo
 * trae las que tienen una reposición viva. Es la única regla: quien necesite lo
 * que sigue por resolver lo saca con `withoutReplaced`, por unidades; una
 * devolución repuesta en parte no queda resuelta entera.
 */
export async function replacedUnits(
  db: ReturnsReader,
  store_id: number,
  stops: ReadonlyArray<{
    partial_collection_mode?: string | null;
    return_dispatch_note?: { id: number } | null;
  }>,
): Promise<Map<number, ReplacedUnits[]>> {
  const result = new Map<number, ReplacedUnits[]>();
  // Lo no cobrado solo sale en una venta nueva, que se cobra y factura aparte.
  const return_ids = stops
    .filter((stop) => stop.partial_collection_mode !== 'delivered_only')
    .flatMap((stop) => stop.return_dispatch_note?.id ?? []);
  if (return_ids.length === 0) return result;
  const product = { product_id: true, product_variant_id: true };
  const [notes, orders] = await Promise.all([
    db.dispatch_notes.findMany({
      where: {
        store_id,
        related_dispatch_id: { in: return_ids },
        subtype: 'customer_delivery',
        reason: 'replacement_shipment',
        status: { not: 'voided' },
      },
      select: {
        related_dispatch_id: true,
        dispatch_note_items: { select: { ...product, dispatched_quantity: true } },
      },
    }),
    db.orders.findMany({
      where: {
        store_id,
        state: { notIn: ['cancelled', 'refunded'] },
        OR: return_ids.map((id) => ({
          internal_notes: { contains: replacementOrderMarker(id) },
        })),
      },
      select: {
        internal_notes: true,
        order_items: { where: { cancelled_at: null }, select: { ...product, quantity: true } },
      },
    }),
  ]);
  const add = (id: number, units: ReplacedUnits[]) =>
    result.set(id, [...(result.get(id) ?? []), ...units]);
  for (const note of notes) {
    add(
      note.related_dispatch_id!,
      note.dispatch_note_items.map(({ dispatched_quantity, ...item }) => ({
        ...item,
        quantity: Number(dispatched_quantity),
      })),
    );
  }
  for (const order of orders) {
    const id = return_ids.find((row) => order.internal_notes?.includes(replacementOrderMarker(row)));
    if (id == null) continue;
    add(
      id,
      order.order_items.map((item) => ({ ...item, quantity: Number(item.quantity) })),
    );
  }
  return result;
}

/**
 * Líneas de una devolución sin las unidades repuestas. Se quitan desde la última:
 * las notas y los reembolsos toman primero las primeras. Si hay una nota por
 * partes, sus unidades se descuentan antes de llamar aquí.
 */
export function withoutReplaced<
  T extends Pick<ReturnedItem, 'product_id' | 'product_variant_id' | 'dispatched_quantity'>,
>(items: readonly T[], replaced: readonly ReplacedUnits[] | undefined): T[] {
  if (!replaced?.length) return [...items];
  const pool = replaced.map((row) => ({ ...row }));
  return [...items]
    .reverse()
    .map((item) => {
      let left = Number(item.dispatched_quantity);
      for (const row of pool) {
        if (
          row.product_id !== item.product_id ||
          (row.product_variant_id ?? null) !== (item.product_variant_id ?? null)
        ) {
          continue;
        }
        const taken = Math.min(row.quantity, left);
        row.quantity -= taken;
        left -= taken;
      }
      return { ...item, dispatched_quantity: left };
    })
    .reverse();
}

/**
 * De las `quantity` unidades que se reembolsan ahora, cuántas ya volvieron por
 * la ruta. `asked` es lo que respondió la persona; sin respuesta, primero lo
 * pagado que ya volvió, luego lo que tiene el cliente y al final lo que nunca se
 * cobró. `before` son los reembolsos anteriores de la línea.
 *
 * `min` y `max` son las respuestas posibles: si son iguales no hay qué preguntar.
 */
export function unitsBackByRoute(
  back: LineRouteReturns | undefined,
  args: {
    sold: number;
    before: ReadonlyArray<RefundedRow>;
    quantity: number;
    asked?: number | null;
    /** Unidades que ya volvieron por una decisión sin dinero (QUI-1402). */
    decided_back?: number;
  },
): {
  restocked: number;
  discarded: number;
  /** Pagadas y ya devueltas por la ruta, dentro de este reembolso. */
  paid: number;
  min: number;
  max: number;
} {
  if (!back) return { restocked: 0, discarded: 0, paid: 0, min: 0, max: 0 };
  const sum = (rows: ReadonlyArray<number>) => rows.reduce((total, n) => total + n, 0);
  const paid = {
    restocked: sum(back.paid.map((p) => p.restocked)),
    discarded: sum(back.paid.map((p) => p.discarded)),
  };
  const never_paid = back.unpaid.restocked + back.unpaid.discarded;
  const refunded = sum(args.before.map((row) => Number(row.quantity)));
  const refunded_by_route = sum(
    routeUnitsRefunded(
      back.paid.map((p) => ({
        settled_at: p.settled_at,
        quantity: p.restocked + p.discarded,
      })),
      args.before,
    ),
  );
  const held_and_unpaid = Math.max(
    0,
    args.sold -
      paid.restocked -
      paid.discarded -
      (refunded - refunded_by_route) -
      (args.decided_back ?? 0),
  );
  const held = Math.max(0, held_and_unpaid - never_paid);
  const max = Math.max(
    0,
    Math.min(args.quantity, paid.restocked + paid.discarded - refunded_by_route),
  );
  const min = Math.min(max, Math.max(0, args.quantity - held));
  const from_route =
    args.asked == null ? max : Math.min(max, Math.max(min, args.asked));

  /** Unidades de un grupo que caen entre las posiciones `from` y `to`. */
  const overlap = (start: number, size: number, from: number, to: number) =>
    Math.max(0, Math.min(to, start + size) - Math.max(from, start));
  const to = refunded_by_route + from_route;
  // Lo que tenía el cliente va antes de lo que nunca se cobró.
  const rest_from = refunded - refunded_by_route;
  const rest_to = rest_from + args.quantity - from_route;
  const customers = Math.max(
    0,
    args.sold - paid.restocked - paid.discarded - never_paid,
  );
  return {
    restocked:
      overlap(0, paid.restocked, refunded_by_route, to) +
      overlap(customers, back.unpaid.restocked, rest_from, rest_to),
    discarded:
      overlap(paid.restocked, paid.discarded, refunded_by_route, to) +
      overlap(customers + back.unpaid.restocked, back.unpaid.discarded, rest_from, rest_to),
    paid: from_route,
    min,
    max,
  };
}
