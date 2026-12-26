import type { Prisma } from '@prisma/client';
import {
  OPEN_RETURN_NOTE_WHERE,
  REFUND_NOTES_SELECT,
  manualUnitsByLine,
  takeUnits,
} from '../../invoicing/credit-notes/undelivered-return.util';
import { readManualItems } from '../../invoicing/credit-notes/manual-return-note.util';
import { VOID_REFUND_STATES } from '../../invoicing/utils/order-kept-lines.util';
import {
  ORDER_ROUTE_RETURNS,
  orderLineOf,
  paidReturnIds,
  replacedUnits,
  routeUnitsOf,
  withoutReplaced,
} from '../utils/route-returned-units.util';

const cents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);

export interface ReturnMoneyInput {
  order: {
    is_credit: boolean;
    grand_total: unknown;
    /** Lo que se debe hoy: una nota ya aplicada a la deuda no está aquí. */
    remaining_balance: unknown;
    paid: unknown;
  };
  rows: ReadonlyArray<{
    id: number;
    /** Valor de la nota hecha o propuesta. `null` = no se pudo calcular. */
    total: number | null;
    has_note: boolean;
    /** Lo que la nota ya bajó de la deuda; `null` = todavía nada. */
    debt_applied: number | null;
    /** Lo ya reembolsado de estas mismas unidades (`refundsByReturn`). */
    refunded?: number;
  }>;
}

/**
 * Cuánto baja la deuda con la nota de una devolución, en centavos. Lo que ya se
 * le devolvió en dinero no se descuenta otra vez: el reembolso no toca la deuda,
 * así que el cliente recuperaría lo mismo dos veces.
 */
export function returnDebtCents(input: {
  note: number;
  refunded: number;
  balance: number;
}): number {
  return Math.max(0, Math.min(input.note - input.refunded, input.balance));
}

export interface ReturnMoney {
  /** Venta a crédito: cuánto baja la deuda con la nota. */
  debt_reduction: number;
  /** Lo que queda por devolverle al cliente con la nota. Vendix no lo mueve. */
  refund_due: number;
}

/**
 * Dinero de cada devolución si se corrige con nota crédito. Primero baja la
 * deuda y solo lo que el cliente pagó de más queda por devolver; dos notas de la
 * misma orden no cuentan el mismo peso dos veces.
 */
export function planReturnMoney(input: ReturnMoneyInput): Map<number, ReturnMoney> {
  const { order } = input;
  const net_paid =
    cents(order.paid) - input.rows.reduce((sum, row) => sum + cents(row.refunded), 0);
  const result = new Map<number, ReturnMoney>();
  let debt_left = order.is_credit ? Math.max(0, cents(order.remaining_balance)) : 0;
  let noted = 0;
  let refund_given = 0;

  // Las notas que ya existen van primero: las propuestas parten de ellas.
  const rows = [...input.rows].sort((a, b) => Number(b.has_note) - Number(a.has_note));
  for (const row of rows) {
    if (row.total == null) continue;
    const total = cents(row.total);
    let debt = 0;
    if (order.is_credit) {
      if (row.debt_applied != null) debt = cents(row.debt_applied);
      else {
        debt = returnDebtCents({ note: total, refunded: cents(row.refunded), balance: debt_left });
        debt_left -= debt;
      }
    }
    const overpaid = net_paid - (cents(order.grand_total) - noted - total);
    const refund = Math.max(0, Math.min(total - debt, overpaid - refund_given));
    result.set(row.id, { debt_reduction: debt / 100, refund_due: refund / 100 });
    if (row.has_note) {
      noted += total;
      refund_given += refund;
    }
  }
  return result;
}

export interface RefundOfOrder {
  id: number;
  state?: string;
  created_at: Date | null;
  amount: unknown;
  /** QUI-1397: qué se eligió para el dinero devuelto sin producto; vacío = nadie eligió. */
  order_effect?: string | null;
  /** Vacíos en un reembolso solo de propina. */
  subtotal_refund?: unknown;
  tax_refund?: unknown;
  refund_items: ReadonlyArray<{
    order_item_id: number;
    quantity: unknown;
    /** De ellas, las que la persona dijo que habían vuelto con la ruta. */
    route_returned_quantity?: number | null;
    refund_amount: unknown;
  }>;
  /** Notas vivas que nacieron de este reembolso. */
  invoices?: ReadonlyArray<{ id: number }>;
  /** Lo que la persona dijo de él al hacer otra nota. */
  credit_note_answers?: ReadonlyArray<{ credit_note_id: number; is_included: boolean }>;
}

export interface RefundableReturn {
  /** La devolución; en negativo, la parte que lleva una nota hecha a mano (`manualPartId`). */
  id: number;
  settled_at: Date | null;
  /** Nota viva que descuenta estas unidades. */
  note_id: number | null;
  /**
   * Nota hecha a mano que las lleva. Un reembolso por el que la persona ya
   * respondió en ella nunca es de estas unidades: esa parte se contó aparte.
   */
  manual_note_id?: number;
  /** Valor de la nota, hecha o propuesta; `null` = no se sabe. */
  total: number | null;
  /** Lo que la nota ya bajó de la deuda: eso no se devuelve en dinero. */
  debt_applied: number | null;
  items: ReadonlyArray<{ order_item_id: number | null; quantity: number }>;
}

/** Las partes de una devolución con nota a mano comparten lista con las devoluciones. */
export const manualPartId = (manual_note_row_id: number): number => -manual_note_row_id;

/** Notas crédito que documentan un reembolso: la suya o una hecha a mano que lo incluye. */
const documentedNotes = (
  refund: Pick<RefundOfOrder, 'invoices' | 'credit_note_answers'>,
): number[] => [
  ...(refund.invoices ?? []).map((note) => note.id),
  ...(refund.credit_note_answers ?? [])
    .filter((answer) => answer.is_included)
    .map((answer) => answer.credit_note_id),
];

/**
 * Dinero sin producto por el que se eligió (QUI-1397): no es de lo que volvió por la
 * ruta. Debiendo, ya volvió a subir la deuda; como descuento, ya bajó la venta, salvo
 * que lo documente la nota de esa devolución (`note_ids`).
 */
export function isMoneyApartFromReturns(
  refund: Pick<RefundOfOrder, 'order_effect' | 'refund_items' | 'invoices' | 'credit_note_answers'>,
  note_ids: ReadonlySet<number>,
): boolean {
  if (!refund.order_effect || refund.refund_items.length > 0) return false;
  return refund.order_effect === 'owed' || !documentedNotes(refund).some((id) => note_ids.has(id));
}

interface OpenReturn {
  row: RefundableReturn;
  /** Dinero que todavía se puede devolver por ella, en centavos. */
  room: number;
  refunded: number;
  items: Array<{ order_item_id: number | null; quantity: number }>;
}

/**
 * Reparte los reembolsos entre lo que volvió por la ruta. Un reembolso posterior
 * a la entrega cubre las que la persona dijo que habían vuelto con ella o, sin ese
 * dato, primero esas (la misma convención del inventario), y primero las de una
 * nota que ya bajó la deuda. Si tiene su propia nota
 * crédito, cubre unidades pero su dinero no es de estas devoluciones. Tampoco lo es
 * el de `isMoneyApartFromReturns`.
 */
function openReturns(
  refunds: readonly RefundOfOrder[],
  returns: readonly RefundableReturn[],
): OpenReturn[] {
  const rank = (row: RefundableReturn) =>
    row.debt_applied != null ? 0 : (row.note_id ?? row.manual_note_id) != null ? 1 : 2;
  const open: OpenReturn[] = [...returns]
    .sort((a, b) => rank(a) - rank(b))
    .map((row) => ({
      row,
      room:
        row.total == null
          ? Number.POSITIVE_INFINITY
          : Math.max(0, cents(row.total) - cents(row.debt_applied)),
      refunded: 0,
      items: row.items.map((item) => ({ ...item })),
    }));
  const note_ids = new Set(returns.flatMap((row) => row.note_id ?? []));

  for (const refund of refunds) {
    const answers = refund.credit_note_answers ?? [];
    const documented = documentedNotes(refund);
    const own = documented.filter((id) => note_ids.has(id));
    const denied = answers
      .filter((answer) => !answer.is_included)
      .map((answer) => answer.credit_note_id);
    const candidates = open.filter(({ row }) =>
      own.length
        ? row.note_id != null && own.includes(row.note_id)
        : !!row.settled_at &&
          !!refund.created_at &&
          refund.created_at > row.settled_at &&
          !answers.some((answer) => answer.credit_note_id === row.manual_note_id) &&
          !(row.note_id != null && denied.includes(row.note_id)),
    );
    const has_other_note = documented.length > 0 && own.length === 0;
    const take = (target: OpenReturn, wanted: number): number => {
      const amount = Math.max(0, Math.min(wanted, target.room));
      target.room -= amount;
      target.refunded += amount;
      return amount;
    };

    if (refund.refund_items.length === 0) {
      if (has_other_note || isMoneyApartFromReturns(refund, note_ids)) continue;
      let money =
        refund.subtotal_refund == null
          ? cents(refund.amount)
          : cents(refund.subtotal_refund) + cents(refund.tax_refund);
      for (const target of candidates) money -= take(target, money);
      continue;
    }
    for (const line of refund.refund_items) {
      const quantity = Number(line.quantity);
      // La nota que incluye este reembolso ya dijo de cuáles unidades es.
      let units = own.length ? quantity : routeUnitsOf(line);
      let money = quantity > 0 ? Math.round((cents(line.refund_amount) * units) / quantity) : 0;
      for (const target of candidates) {
        for (const item of target.items) {
          if (item.order_item_id !== line.order_item_id || units <= 0) continue;
          const covered = Math.min(item.quantity, units);
          if (covered <= 0) continue;
          if (!has_other_note) {
            money -= take(target, Math.round((money * covered) / units));
          }
          item.quantity -= covered;
          units -= covered;
        }
      }
    }
  }
  return open;
}

/** Cuánto se reembolsó de cada devolución y si ya se reembolsaron todas sus unidades. */
export function refundsByReturn(
  refunds: readonly RefundOfOrder[],
  returns: readonly RefundableReturn[],
): Map<number, { amount: number; is_whole: boolean }> {
  return new Map(
    openReturns(refunds, returns).map(({ row, refunded, items }) => [
      row.id,
      {
        amount: refunded / 100,
        is_whole: items.length > 0 && items.every((item) => item.quantity <= 0),
      },
    ]),
  );
}

/** De cada devolución, las unidades por producto que ningún reembolso cubre (en su orden). */
export function unitsNotRefunded(
  refunds: readonly RefundOfOrder[],
  returns: readonly RefundableReturn[],
): Map<number, number[]> {
  return new Map(
    openReturns(refunds, returns).map(({ row, items }) => [
      row.id,
      items.map((item) => item.quantity),
    ]),
  );
}

/**
 * Cuánto dinero sale de verdad por cada línea de un reembolso nuevo: lo que una
 * nota ya bajó de la deuda no se devuelve también en dinero.
 */
export function refundableAfterNotes(
  refunds: readonly RefundOfOrder[],
  returns: readonly RefundableReturn[],
  lines: ReadonlyArray<{
    order_item_id: number;
    quantity: number;
    route_returned_quantity?: number | null;
    amount: number;
  }>,
): number[] {
  const open = openReturns(refunds, returns);
  return lines.map((line) => {
    const full = cents(line.amount);
    let left = routeUnitsOf(line);
    let reduced = 0;
    for (const target of open) {
      for (const item of target.items) {
        if (item.order_item_id !== line.order_item_id || left <= 0) continue;
        const covered = Math.min(item.quantity, left);
        if (covered <= 0) continue;
        const share = Math.round((full * covered) / Number(line.quantity));
        const paid = Math.min(share, target.room);
        reduced += share - paid;
        target.room -= paid;
        item.quantity -= covered;
        left -= covered;
      }
    }
    return (full - reduced) / 100;
  });
}

export const REFUND_OF_ORDER_SELECT = {
  id: true,
  state: true,
  created_at: true,
  amount: true,
  order_effect: true,
  subtotal_refund: true,
  tax_refund: true,
  refund_items: {
    select: {
      order_item_id: true,
      quantity: true,
      route_returned_quantity: true,
      refund_amount: true,
    },
  },
  ...REFUND_NOTES_SELECT,
} satisfies Prisma.refundsSelect;

export interface OrderReturn extends RefundableReturn {
  /** «Solo lo entregado»: el cliente nunca pagó esas unidades. */
  is_unpaid: boolean;
}

/**
 * Reembolsos vivos de una orden y lo que volvió de ella por la ruta, con su nota.
 * Sin las unidades repuestas: ningún reembolso ni nota es de ellas.
 */
export async function loadReturnRefunds(
  db: Pick<
    Prisma.TransactionClient,
    'orders' | 'refunds' | 'dispatch_route_stops' | 'dispatch_notes'
  >,
  input: { store_id: number; order_id: number },
): Promise<{ returns: OrderReturn[]; refunds: RefundOfOrder[] }> {
  const order = await db.orders.findFirst({
    where: { id: input.order_id, store_id: input.store_id },
    select: {
      dispatch_notes: ORDER_ROUTE_RETURNS,
      order_items: { select: { id: true, product_id: true, product_variant_id: true } },
    },
  });
  const stops = (order?.dispatch_notes ?? [])
    .flatMap((note) => note.dispatch_route_stops)
    .filter((stop) => ['confirmed', 'received'].includes(stop.return_dispatch_note?.status ?? ''));
  if (!order || stops.length === 0) return { returns: [], refunds: [] };
  const return_ids = stops.map((stop) => stop.return_dispatch_note!.id);
  const [refunds, noted, manual, replaced] = await Promise.all([
    db.refunds.findMany({
      where: { order_id: input.order_id, state: { notIn: [...VOID_REFUND_STATES] } },
      orderBy: { id: 'asc' },
      select: REFUND_OF_ORDER_SELECT,
    }),
    db.dispatch_route_stops.findMany({
      where: {
        route: { store_id: input.store_id },
        return_dispatch_note_id: { in: return_ids },
        return_dispatch_note: {
          return_resolution: { is: { credit_note: { is: OPEN_RETURN_NOTE_WHERE } } },
        },
      },
      select: {
        return_dispatch_note_id: true,
        return_dispatch_note: {
          select: {
            return_resolution: {
              select: {
                credit_note_id: true,
                debt_applied_amount: true,
                credit_note: { select: { total_amount: true } },
              },
            },
          },
        },
      },
    }),
    db.dispatch_route_stops.findMany({
      where: {
        route: { store_id: input.store_id },
        return_dispatch_note_id: { in: return_ids },
        return_dispatch_note: {
          return_manual_notes: { some: { credit_note: { is: OPEN_RETURN_NOTE_WHERE } } },
        },
      },
      select: {
        return_dispatch_note_id: true,
        return_dispatch_note: {
          select: {
            return_manual_notes: {
              where: { credit_note: { is: OPEN_RETURN_NOTE_WHERE } },
              orderBy: { id: 'asc' },
              select: {
                id: true,
                items: true,
                amount: true,
                debt_applied_amount: true,
                credit_note_id: true,
              },
            },
          },
        },
      },
    }),
    replacedUnits(db, input.store_id, stops),
  ]);
  const paid_ids = paidReturnIds(order);
  return {
    refunds,
    returns: stops.flatMap((stop) => {
      const note = stop.return_dispatch_note!;
      const is_unpaid =
        stop.partial_collection_mode === 'delivered_only' && !paid_ids.has(note.id);
      const parts = (
        manual.find((row) => row.return_dispatch_note_id === note.id)?.return_dispatch_note
          ?.return_manual_notes ?? []
      ).map((row) => ({
        id: manualPartId(row.id),
        settled_at: stop.settled_at,
        is_unpaid,
        note_id: null,
        manual_note_id: row.credit_note_id!,
        total: Number(row.amount),
        debt_applied: row.debt_applied_amount == null ? null : Number(row.debt_applied_amount),
        items: readManualItems(row.items),
      }));
      const by_manual = manualUnitsByLine(parts.flatMap((part) => part.items));
      const resolution = noted.find((row) => row.return_dispatch_note_id === note.id)
        ?.return_dispatch_note?.return_resolution;
      const unnoted = note.dispatch_note_items.map((item) => {
        const order_item_id = orderLineOf(item, order.order_items);
        return {
          ...item,
          order_item_id,
          dispatched_quantity: takeUnits(by_manual, order_item_id, Number(item.dispatched_quantity)),
        };
      });
      const rest = {
        id: note.id,
        settled_at: stop.settled_at,
        is_unpaid,
        note_id: resolution?.credit_note_id ?? null,
        total: resolution?.credit_note ? Number(resolution.credit_note.total_amount) : null,
        debt_applied:
          resolution?.debt_applied_amount == null ? null : Number(resolution.debt_applied_amount),
        items: withoutReplaced(unnoted, replaced.get(note.id)).map((item) => ({
          order_item_id: item.order_item_id,
          quantity: item.dispatched_quantity,
        })),
      };
      return [...parts, rest];
    }),
  };
}
