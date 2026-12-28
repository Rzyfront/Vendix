import { Prisma, order_delivery_type_enum } from '@prisma/client';
import type { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { customerCreditAmount } from '../../payments/utils/credit-payment-legs.util';
import { UNBOOKED_REFUND_KEY } from '../../accounting/auto-entries/manual-refund-accounting.util';
import { unbookedPaymentAmount } from '../../payments/utils/payment-sale-share.util';
import { API_REVERSIBLE_REFUND_PROCESSORS } from '../order-flow/services/refund-channel.util';

/**
 * QUI-1311 — orden sin ítems activos: tiene líneas y todas están canceladas o
 * reembolsadas por completo. No se cierra sola (decisión de Rafael): ofrece
 * «Cancelar la orden» y «Modificar», también en estados donde una orden con
 * ítems no los ofrece. Si nunca tuvo dinero, «Modificar» sigue en la misma
 * orden; si lo tuvo o tiene un cobro en línea que aún puede entrar, crea otra
 * enlazada y esta no se toca (`continuesInNewOrder`).
 *
 * `finished` queda fuera (ya se cerró) y `cancelled` tiene su reactivación.
 */
const EMPTIED_EXIT_STATES: ReadonlySet<string> = new Set([
  'draft', 'created', 'pending_payment', 'processing',
  'shipped', 'pending_delivery', 'delivered', 'refunded',
]);

/** Entrega de la orden nueva: sin envío copiado ni mesa cerrada. */
export function continuationDeliveryType(
  previous: order_delivery_type_enum,
  open_table: boolean,
): order_delivery_type_enum {
  if (open_table) return 'dine_in';
  return previous === 'home_delivery' || previous === 'dine_in' ? 'direct_delivery' : previous;
}

/** Un pago en estos estados recibió dinero (espejo de `SETTLED_PAYMENT_STATES`). */
const SETTLED_STATES: ReadonlySet<string> = new Set([
  'succeeded', 'captured', 'partially_refunded', 'refunded',
]);
/** Reembolsos cuyo dinero ya salió. */
const RETURNED_REFUND_STATES: ReadonlySet<string> = new Set(['completed', 'approved']);
/** Reembolsos declarados que aún no terminan. */
const PENDING_REFUND_STATES: ReadonlySet<string> = new Set([
  'requested', 'pending_approval', 'processing',
]);

/**
 * Enlace entre una orden vaciada que ya tuvo dinero y la que siguió con los
 * productos nuevos. Cada una lleva un evento `order_continued` en su historial
 * (append-only): la anterior con `to_*` y la nueva con `from_*`.
 */
export interface OrderLink {
  id: number;
  order_number: string;
}
export const ORDER_LINK_EVENTS = {
  where: { event_type: 'order_continued' },
  orderBy: { id: 'asc' },
  select: { payload: true },
} satisfies Prisma.orders$order_eventsArgs;

export function readOrderLinks(
  events?: ReadonlyArray<{ payload: Prisma.JsonValue }> | null,
): { continues_in: OrderLink | null; continues_from: OrderLink | null } {
  const payloads = (events ?? []).map((e) => (e.payload ?? {}) as Prisma.JsonObject);
  const link = (side: 'to' | 'from'): OrderLink | null => {
    const payload = payloads.find((p) => p[`${side}_order_id`] != null);
    return payload
      ? {
          id: Number(payload[`${side}_order_id`]),
          order_number: String(payload[`${side}_order_number`] ?? ''),
        }
      : null;
  };
  return { continues_in: link('to'), continues_from: link('from') };
}

export async function findOrderLinks(
  db: Prisma.TransactionClient | StorePrismaService,
  order_id: number,
) {
  return readOrderLinks(
    await db.order_events.findMany({
      ...ORDER_LINK_EVENTS,
      where: { ...ORDER_LINK_EVENTS.where, order_id },
    }),
  );
}

type Money = Prisma.Decimal | number | string | null | undefined;

interface EmptiedLine {
  cancelled_at?: Date | string | null;
  quantity?: number | null;
  refunded_qty?: number | null;
}

interface EmptiedPayment {
  id?: number;
  state: string;
  amount?: Money;
  withheld_amount?: Money;
  gateway_response?: unknown;
  store_payment_method?: {
    system_payment_method?: { type?: string | null } | null;
  } | null;
}

interface EmptiedRefund {
  state?: string | null;
  amount?: Money;
  payment_id?: number | null;
  refund_method?: string | null;
  notes?: string | null;
  withholding_reversed?: Money;
  /** Intereses devueltos aparte de `amount` (QUI-1398). */
  interest_refund?: Money;
  subtotal_refund?: Money;
  shipping_refund?: Money;
  tax_refund?: Money;
  gateway_response?: unknown;
  refund_items?: ReadonlyArray<{
    order_item_id: number;
    quantity: number;
    refund_amount?: Money;
    tax_amount?: Money;
  }> | null;
}

const ZERO = new Prisma.Decimal(0);
const dec = (value: Money) => new Prisma.Decimal(value ?? 0);

/** Línea sin nada vigente: cancelada, o reembolsada en toda su cantidad. */
export function isLineClosed(line: EmptiedLine): boolean {
  if (line.cancelled_at != null) return true;
  const quantity = Number(line.quantity ?? 0);
  return quantity > 0 && Number(line.refunded_qty ?? 0) >= quantity;
}

export function isEmptiedOrder(order: {
  state: string;
  order_items?: ReadonlyArray<EmptiedLine> | null;
}): boolean {
  const lines = order.order_items ?? [];
  return (
    EMPTIED_EXIT_STATES.has(order.state) && lines.length > 0 && lines.every(isLineClosed)
  );
}

export function hasPendingRefund(
  refunds?: ReadonlyArray<{ state?: string | null }> | null,
): boolean {
  return (refunds ?? []).some((r) => PENDING_REFUND_STATES.has(r.state ?? ''));
}

/**
 * ¿Entró dinero alguna vez, aunque ya se haya devuelto o anulado? Un pago
 * anulado que sí se recibió conserva su `paid_at`.
 */
export function hasReceivedMoney(
  payments?: ReadonlyArray<{ state: string; paid_at?: Date | string | null }> | null,
): boolean {
  return (payments ?? []).some(
    (p) => SETTLED_STATES.has(p.state) || (p.state === 'cancelled' && p.paid_at != null),
  );
}

/**
 * ¿La orden tiene un cobro que la pasarela todavía puede aprobar o rechazar? El
 * enlace sigue vivo aunque aquí se haya anulado, y su aviso llega a esta orden:
 * aprobado, metería el valor viejo; rechazado, la cancelaría. Una transferencia
 * no tiene pasarela, así que solo cuenta mientras está por confirmar.
 */
function hasOnlineCharge(
  payments?: ReadonlyArray<{
    state: string;
    store_payment_method?: {
      system_payment_method?: { type?: string | null; processing_mode?: string | null } | null;
    } | null;
  }> | null,
): boolean {
  return (payments ?? []).some((p) => {
    const method = p.store_payment_method?.system_payment_method;
    if (method?.type === 'bank_transfer') return p.state === 'pending';
    return (
      method?.processing_mode === 'ONLINE' || ['wompi', 'wallet', 'addi'].includes(method?.type ?? '')
    );
  });
}

/**
 * «Modificar» sigue en una orden nueva y esta queda como está: ya entró dinero,
 * o un cobro en línea todavía puede entrar. Así ni ese dinero ni su rechazo
 * tocan los productos nuevos.
 */
export function continuesInNewOrder(
  payments?: Parameters<typeof hasOnlineCharge>[0] & Parameters<typeof hasReceivedMoney>[0],
): boolean {
  return hasReceivedMoney(payments) || hasOnlineCharge(payments);
}

export const CASH_CANCELLATION_NOTES = 'Cancelación; pagos en efectivo: ';

/**
 * Nota del reembolso en efectivo de una cancelación. Con varios pagos queda sin
 * `payment_id`: esta lista es el único rastro de cuáles devolvió. El detalle de
 * la orden en la web lee el mismo texto (`emptied-order.util.ts`).
 */
export function cashCancellationNotes(payment_ids: ReadonlyArray<number>): string {
  return `${CASH_CANCELLATION_NOTES}${payment_ids.join(', ')}`;
}

function refundedPaymentIds(refund: {
  payment_id?: number | null;
  notes?: string | null;
}): number[] {
  if (refund.payment_id != null) return [refund.payment_id];
  if (!refund.notes?.startsWith(CASH_CANCELLATION_NOTES)) return [];
  return refund.notes.slice(CASH_CANCELLATION_NOTES.length).split(', ').map(Number);
}

/** El reembolso de pagos ya anulados no descuenta lo que se cobró después. */
function isRefundOfVoidedPayment(
  refund: { payment_id?: number | null; notes?: string | null },
  payments?: ReadonlyArray<{ id?: number; state: string }> | null,
): boolean {
  const ids = refundedPaymentIds(refund);
  return (
    ids.length > 0 &&
    ids.every((id) => (payments ?? []).some((p) => p.id === id && p.state === 'cancelled'))
  );
}

/** Dinero de la venta en un pago: sin el sobrante que ya es saldo a favor. */
const saleCash = (payment: EmptiedPayment): Prisma.Decimal =>
  dec(payment.amount).minus(customerCreditAmount(payment));

const notedUnbooked = (refund: EmptiedRefund): Prisma.Decimal =>
  dec((refund.gateway_response as Record<string, Money> | null | undefined)?.[UNBOOKED_REFUND_KEY]);

export interface PaymentRemainder {
  /** Dinero cobrado que sigue en la tienda. */
  cash: Prisma.Decimal;
  /** Parte de `cash` que entró sin asiento de venta: se devuelve sin asentarla. */
  unbooked: Prisma.Decimal;
  /** Retención sufrida que ese pago saldó y no se ha reversado. */
  withheld: Prisma.Decimal;
}

const paymentType = (p: EmptiedPayment) => p.store_payment_method?.system_payment_method?.type;
const isGateway = (p: EmptiedPayment) =>
  (API_REVERSIBLE_REFUND_PROCESSORS as readonly string[]).includes(paymentType(p) ?? '');

/** Reembolso que creó una cancelación: sus pagos son los que de verdad devolvió. */
const isCancellationRefund = (refund: EmptiedRefund): boolean =>
  refund.notes?.startsWith(CASH_CANCELLATION_NOTES) === true ||
  refund.notes?.startsWith('Cancelación ADR-13;') === true;

/**
 * Lo que queda sin devolver de cada pago recibido, y cuánto de eso nunca se
 * asentó como venta.
 *
 * El `payment_id` de un reembolso de ítems es solo el primer pago por id, no el
 * origen del dinero. Reversa la venta, así que gasta primero el dinero asentado
 * de todos los pagos (el enlazado, luego efectivo, luego por id, como
 * `allocateRefundAcrossPayments`) y solo después el que nunca se asentó. El
 * enlace sí es exacto cuando el reembolso lo creó una cancelación o cuando lo
 * reversó la pasarela; esta anula ese cobro, así que lo que queda está en otro
 * pago aunque lo devuelto en libros haya sido la venta.
 */
export function remaindersByPayment(
  payments: ReadonlyArray<EmptiedPayment & { id: number }>,
  refunds: ReadonlyArray<EmptiedRefund>,
): Map<number, PaymentRemainder> {
  const min = (...values: Prisma.Decimal.Value[]) => Prisma.Decimal.min(...values);
  const max = (...values: Prisma.Decimal.Value[]) => Prisma.Decimal.max(...values);
  const settled = payments.filter((p) => SETTLED_STATES.has(p.state));
  const result = new Map<number, PaymentRemainder>(
    settled.map((p) => {
      const cash = saleCash(p);
      const unbooked = max(min(cash, unbookedPaymentAmount(p)), 0);
      return [p.id, { cash, unbooked, withheld: dec(p.withheld_amount) }];
    }),
  );
  const rests = [...settled]
    .sort(
      (a, b) =>
        Number(paymentType(b) === 'cash') - Number(paymentType(a) === 'cash') || a.id - b.id,
    )
    .map((p) => result.get(p.id)!);
  const sum = (key: keyof PaymentRemainder) => rests.reduce((acc, r) => acc.plus(r[key]), ZERO);
  /** Saca `amount` de `rest` hasta `limit`; devuelve lo que no cupo. */
  const take = (rest: PaymentRemainder, amount: Prisma.Decimal, limit: Prisma.Decimal) => {
    const taken = max(min(amount, limit), 0);
    rest.cash = rest.cash.minus(taken);
    return amount.minus(taken);
  };

  const returned = refunds.filter(
    (r) => RETURNED_REFUND_STATES.has(r.state ?? '') && !isRefundOfVoidedPayment(r, payments),
  );
  const refundCash = (r: EmptiedRefund) =>
    dec(r.amount).minus(dec(r.withholding_reversed)).plus(dec(r.interest_refund));

  // Lo que devolvió una cancelación sale de sus pagos, también lo no asentado.
  let loose = ZERO;
  for (const refund of returned.filter(isCancellationRefund)) {
    let cash = refundCash(refund);
    for (const id of refundedPaymentIds(refund)) {
      const own = result.get(id);
      if (!own) continue;
      const before = own.cash;
      cash = take(own, cash, own.cash);
      own.unbooked = max(own.unbooked.minus(before.minus(own.cash)), 0);
    }
    loose = loose.plus(cash);
  }

  // Lo que los reembolsos de ítems dejan sin asentar en toda la orden.
  const items = returned.filter((r) => !isCancellationRefund(r));
  // QUI-1397 — la devolución de un cobro sin productos anota cuánto no tenía asiento.
  const noted = items.reduce((acc, r) => acc.plus(notedUnbooked(r)), ZERO);
  const itemsCash = items.reduce((acc, r) => acc.plus(refundCash(r)), loose).minus(noted);
  const booked = sum('cash').minus(sum('unbooked'));
  let unbookedLeft = max(sum('unbooked').minus(noted).minus(max(itemsCash.minus(booked), 0)), 0);

  // Con un pago que no sea de pasarela, «Pago original» no llega a ella
  // (`onlinePaymentBlocksOriginalRefund`) y el dinero salió de la tienda.
  const allGateway = settled.every(isGateway);
  for (const refund of items) {
    const own = refund.payment_id != null ? result.get(refund.payment_id) : undefined;
    let cash = refundCash(refund);
    if (own) {
      const reversed =
        allGateway && ['original_payment', 'gateway'].includes(refund.refund_method ?? '');
      cash = take(own, cash, reversed ? own.cash : own.cash.minus(own.unbooked));
    }
    loose = loose.plus(cash);
  }
  for (const rest of rests) loose = take(rest, loose, rest.cash.minus(rest.unbooked));
  for (const rest of rests) loose = take(rest, loose, rest.cash);

  // Lo no asentado que queda va en su propio pago; si la pasarela ya anuló ese
  // cobro, en el que conserva el dinero.
  const own = rests.map((rest) => rest.unbooked);
  rests.forEach((rest, i) => {
    rest.unbooked = min(rest.cash, own[i], unbookedLeft);
    unbookedLeft = unbookedLeft.minus(rest.unbooked);
  });
  for (const rest of rests) {
    const extra = min(rest.cash.minus(rest.unbooked), unbookedLeft);
    rest.unbooked = rest.unbooked.plus(extra);
    unbookedLeft = unbookedLeft.minus(extra);
  }

  // La retención baja en el pago enlazado y lo que no quepa, en los demás.
  let looseWithheld = ZERO;
  for (const refund of returned) {
    const own = refund.payment_id != null ? result.get(refund.payment_id) : undefined;
    const withheld = dec(refund.withholding_reversed);
    const taken = own ? min(own.withheld, withheld) : ZERO;
    if (own) own.withheld = own.withheld.minus(taken);
    looseWithheld = looseWithheld.plus(withheld.minus(taken));
  }
  for (const rest of rests) {
    const taken = min(rest.withheld, looseWithheld);
    rest.withheld = rest.withheld.minus(taken);
    looseWithheld = looseWithheld.minus(taken);
  }
  return result;
}

/** Reembolsos cuyo dinero ya salió. */
export function returnedRefunds<R extends Omit<EmptiedRefund, 'refund_items'>>(order: {
  payments?: ReadonlyArray<EmptiedPayment> | null;
  refunds?: ReadonlyArray<R> | null;
}): R[] {
  return (order.refunds ?? []).filter(
    (r) => RETURNED_REFUND_STATES.has(r.state ?? '') && !isRefundOfVoidedPayment(r, order.payments),
  );
}

/**
 * Dinero de la venta que sigue sin devolver en toda la orden (el sobrante de un
 * abono en línea ya es saldo a favor del cliente y no cuenta). En una venta a
 * crédito, un abono recibido en Cuentas por Cobrar no deja fila en `payments`:
 * solo sube `orders.total_paid` (QUI-979). `cartera_abonos` lo reemplaza cuando
 * el llamador ya leyó esos abonos.
 */
export function retainedMoney(order: {
  payment_form?: string | null;
  total_paid?: Money;
  cartera_abonos?: Money;
  payments?: ReadonlyArray<EmptiedPayment> | null;
  refunds?: ReadonlyArray<Omit<EmptiedRefund, 'refund_items'>> | null;
}): Prisma.Decimal {
  const settled = (order.payments ?? [])
    .filter((p) => SETTLED_STATES.has(p.state))
    .reduce((sum, p) => sum.plus(saleCash(p)).plus(dec(p.withheld_amount)), ZERO);
  let received = settled;
  if (order.cartera_abonos != null) {
    received = settled.plus(dec(order.cartera_abonos));
  } else if (order.payment_form === '2') {
    received = Prisma.Decimal.max(settled, dec(order.total_paid));
  }
  const returned = returnedRefunds(order).reduce(
    (sum, r) => sum.plus(dec(r.amount)).plus(dec(r.interest_refund)),
    ZERO,
  );
  return Prisma.Decimal.max(received.minus(returned), 0);
}

/**
 * Un crédito con devoluciones solo se puede repartir por pago. Si además tuvo
 * abonos en Cuentas por Cobrar (sin fila en `payments`), no se sabe cuánto resta
 * de cada uno. `total_paid` por encima de los pagos es ese dinero sin fila.
 */
export function hasUntraceableAbono(order: {
  total_paid?: Money;
  payments?: ReadonlyArray<EmptiedPayment> | null;
}): boolean {
  const traced = (order.payments ?? [])
    .filter((p) => SETTLED_STATES.has(p.state))
    .reduce((sum, p) => sum.plus(saleCash(p)).plus(dec(p.withheld_amount)), ZERO);
  return dec(order.total_paid).minus(traced).gt(RETAINED_TOLERANCE);
}

/** Centavos de redondeo no son dinero por devolver. */
export const RETAINED_TOLERANCE = new Prisma.Decimal('0.01');
