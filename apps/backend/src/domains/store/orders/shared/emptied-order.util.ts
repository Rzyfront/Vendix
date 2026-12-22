import { Prisma } from '@prisma/client';

/**
 * QUI-1311 — orden sin ítems activos: tiene líneas y todas están canceladas o
 * reembolsadas por completo. No se cierra sola (decisión de Rafael): ofrece
 * «Cancelar la orden» y «Modificar» (agregarle ítems y seguir usándola),
 * también en estados donde una orden con ítems no los ofrece.
 *
 * `finished` queda fuera (ya se cerró) y `cancelled` tiene su reactivación.
 */
const EMPTIED_EXIT_STATES: ReadonlySet<string> = new Set([
  'draft', 'created', 'pending_payment', 'processing',
  'shipped', 'pending_delivery', 'delivered', 'refunded',
]);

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
 * Marca en el `payload` del `state_changed` que volvió a abrir la orden. Ese
 * evento identifica la venta nueva: su costo lleva asiento propio
 * (`AutoEntryService.onOrderCompleted`).
 */
export const REOPENED_EMPTIED_ORDER_KEY = 'reopened_emptied_order';

/** Clave del mismo `payload` con la propina de la venta que se devolvió. */
export const PREVIOUS_TIP_KEY = 'previous_tip_amount';

type OrderEventsReader = {
  order_events: { findMany: (args: Prisma.order_eventsFindManyArgs) => Promise<unknown[]> };
};

/** Evento que abrió la venta actual de una orden que se volvió a usar. */
export interface SaleReopening {
  /** `order_events.id`: identifica el asiento de costo de la venta nueva. */
  id: number;
  created_at: Date;
}

/**
 * Reapertura que inició la venta actual de cada orden que se vació y se volvió
 * a usar. Las que solo tuvieron una venta no salen en el mapa.
 */
export async function currentSaleReopenings(
  db: OrderEventsReader,
  order_ids: number[],
): Promise<Map<number, SaleReopening>> {
  if (order_ids.length === 0) return new Map();
  const events = (await db.order_events.findMany({
    where: {
      order_id: { in: order_ids },
      event_type: 'state_changed',
      payload: { path: [REOPENED_EMPTIED_ORDER_KEY], equals: true },
    },
    orderBy: { id: 'asc' },
    select: { id: true, order_id: true, created_at: true },
  })) as Array<SaleReopening & { order_id: number }>;
  return new Map(
    events.map(({ order_id, id, created_at }) => [order_id, { id, created_at }]),
  );
}

/** Solo la fecha de `currentSaleReopenings`. */
export async function currentSaleStarts(
  db: OrderEventsReader,
  order_ids: number[],
): Promise<Map<number, Date>> {
  const reopenings = await currentSaleReopenings(db, order_ids);
  return new Map([...reopenings].map(([order_id, { created_at }]) => [order_id, created_at]));
}

/**
 * ¿El pago es de una venta anterior de la orden? Al volver a usarla, los pagos
 * recibidos quedan `cancelled`. La fecha de creación no basta: un pago que
 * estaba pendiente antes de «Modificar» se confirma después en su misma fila y
 * paga la venta nueva. Uno `cancelled` cuenta por la fecha en que se recibió,
 * porque también se anula el de una venta nueva que luego se cancela.
 */
export function isPreviousSalePayment(
  payment: { state: string; paid_at?: Date | null; created_at?: Date | null },
  sale_start: Date,
): boolean {
  if (payment.state !== 'cancelled') return false;
  const received_at = payment.paid_at ?? payment.created_at;
  return !received_at || received_at < sale_start;
}

/** Lo contrario de `isPreviousSalePayment`, en SQL. */
export function currentSalePaymentWhere(sale_start: Date) {
  return {
    OR: [
      { state: { not: 'cancelled' } },
      { paid_at: { gte: sale_start } },
      { paid_at: null, created_at: { gte: sale_start } },
    ],
  } satisfies Prisma.paymentsWhereInput;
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
  store_payment_method?: {
    system_payment_method?: { type?: string | null } | null;
  } | null;
}

interface EmptiedRefund {
  state?: string | null;
  amount?: Money;
  payment_id?: number | null;
  withholding_reversed?: Money;
  shipping_refund?: Money;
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
 * Reembolso de un ciclo ya cerrado: su pago quedó `cancelled` cuando la orden
 * se vació y se volvió a usar. Ese dinero entró y salió completo, así que ni
 * el pago ni el reembolso cuentan para lo que se cobre después.
 */
export function isClosedCycleRefund(
  refund: { payment_id?: number | null },
  payments?: ReadonlyArray<{ id?: number; state: string }> | null,
): boolean {
  if (refund.payment_id == null) return false;
  return (payments ?? []).some(
    (p) => p.id === refund.payment_id && p.state === 'cancelled',
  );
}

/** Mismo criterio que `isClosedCycleRefund`, en SQL: solo reembolsos vigentes. */
export const LIVE_CYCLE_REFUND_WHERE = {
  OR: [{ payment_id: null }, { payments: { state: { not: 'cancelled' } } }],
} satisfies Prisma.refundsWhereInput;

/**
 * Reembolsos que cuentan para el neto de la venta actual: los vigentes y, en
 * una orden cancelada, todos (su pago queda `cancelled` al cancelarla).
 */
export const CURRENT_SALE_REFUND_WHERE = {
  OR: [...LIVE_CYCLE_REFUND_WHERE.OR, { orders: { state: 'cancelled' } }],
} satisfies Prisma.refundsWhereInput;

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
    settled.map((p) => [p.id, { cash: dec(p.amount), withheld: dec(p.withheld_amount) }]),
  );
  let looseCash = ZERO;
  let looseWithheld = ZERO;
  for (const refund of refunds) {
    if (!RETURNED_REFUND_STATES.has(refund.state ?? '')) continue;
    if (isClosedCycleRefund(refund, payments)) continue;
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

/** Reembolsos de la venta actual cuyo dinero ya salió. */
export function returnedRefunds(order: {
  payments?: ReadonlyArray<EmptiedPayment> | null;
  refunds?: ReadonlyArray<EmptiedRefund> | null;
}): EmptiedRefund[] {
  return (order.refunds ?? []).filter(
    (r) => RETURNED_REFUND_STATES.has(r.state ?? '') && !isClosedCycleRefund(r, order.payments),
  );
}

/**
 * Dinero cobrado que sigue sin devolver en toda la orden. En una venta a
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
    .reduce((sum, p) => sum.plus(dec(p.amount)).plus(dec(p.withheld_amount)), ZERO);
  let received = settled;
  if (order.cartera_abonos != null) {
    received = settled.plus(dec(order.cartera_abonos));
  } else if (order.payment_form === '2') {
    received = Prisma.Decimal.max(settled, dec(order.total_paid));
  }
  const returned = returnedRefunds(order).reduce((sum, r) => sum.plus(dec(r.amount)), ZERO);
  return Prisma.Decimal.max(received.minus(returned), 0);
}

/** Centavos de redondeo no son dinero por devolver. */
export const RETAINED_TOLERANCE = new Prisma.Decimal('0.01');
