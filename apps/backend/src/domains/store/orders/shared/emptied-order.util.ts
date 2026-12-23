import { Prisma, order_delivery_type_enum } from '@prisma/client';
import type { StorePrismaService } from 'src/prisma/services/store-prisma.service';
import { customerCreditAmount } from '../../payments/utils/credit-payment-legs.util';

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
  notes?: string | null;
  withholding_reversed?: Money;
  shipping_refund?: Money;
  tax_refund?: Money;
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
      method?.processing_mode === 'ONLINE' || method?.type === 'wompi' || method?.type === 'wallet'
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

const CASH_CANCELLATION_NOTES = 'Cancelación; pagos en efectivo: ';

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

export interface PaymentRemainder {
  /** Dinero cobrado que sigue en la tienda. */
  cash: Prisma.Decimal;
  /** Retención sufrida que ese pago saldó y no se ha reversado. */
  withheld: Prisma.Decimal;
}

/**
 * Lo que queda sin devolver de cada pago recibido. Un reembolso enlazado baja
 * su pago; uno sin enlace (repartido entre varios) baja primero el efectivo y
 * luego el resto por id, el mismo orden de `allocateRefundAcrossPayments`.
 */
export function remaindersByPayment(
  payments: ReadonlyArray<EmptiedPayment & { id: number }>,
  refunds: ReadonlyArray<EmptiedRefund>,
): Map<number, PaymentRemainder> {
  const settled = payments.filter((p) => SETTLED_STATES.has(p.state));
  const result = new Map<number, PaymentRemainder>(
    settled.map((p) => [p.id, { cash: saleCash(p), withheld: dec(p.withheld_amount) }]),
  );
  let looseCash = ZERO;
  let looseWithheld = ZERO;
  for (const refund of refunds) {
    if (!RETURNED_REFUND_STATES.has(refund.state ?? '')) continue;
    if (isRefundOfVoidedPayment(refund, payments)) continue;
    const withheld = dec(refund.withholding_reversed);
    const cash = dec(refund.amount).minus(withheld);
    const own = refund.payment_id != null ? result.get(refund.payment_id) : undefined;
    const cashTaken = own ? Prisma.Decimal.min(own.cash, cash) : ZERO;
    const withheldTaken = own ? Prisma.Decimal.min(own.withheld, withheld) : ZERO;
    if (own) {
      own.cash = own.cash.minus(cashTaken);
      own.withheld = own.withheld.minus(withheldTaken);
    }
    looseCash = looseCash.plus(cash.minus(cashTaken));
    looseWithheld = looseWithheld.plus(withheld.minus(withheldTaken));
  }
  const isCash = (p: EmptiedPayment) =>
    p.store_payment_method?.system_payment_method?.type === 'cash';
  const ordered = [...settled].sort(
    (a, b) => Number(isCash(b)) - Number(isCash(a)) || a.id - b.id,
  );
  for (const payment of ordered) {
    const own = result.get(payment.id)!;
    const cash = Prisma.Decimal.min(own.cash, looseCash);
    const withheld = Prisma.Decimal.min(own.withheld, looseWithheld);
    own.cash = own.cash.minus(cash);
    own.withheld = own.withheld.minus(withheld);
    looseCash = looseCash.minus(cash);
    looseWithheld = looseWithheld.minus(withheld);
  }
  return result;
}

/** Reembolsos cuyo dinero ya salió. */
export function returnedRefunds(order: {
  payments?: ReadonlyArray<EmptiedPayment> | null;
  refunds?: ReadonlyArray<EmptiedRefund> | null;
}): EmptiedRefund[] {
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
  refunds?: ReadonlyArray<EmptiedRefund> | null;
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
  const returned = returnedRefunds(order).reduce((sum, r) => sum.plus(dec(r.amount)), ZERO);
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
