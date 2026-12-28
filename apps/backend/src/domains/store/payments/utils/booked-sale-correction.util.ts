/**
 * QUI-1440 — cada abono asienta su parte de la cuenta de ese momento. Si después se
 * cancela un producto con otro impuesto, lo asentado ya no cabe en la cuenta nueva: aquí
 * se calcula la diferencia por cobro (venta, impuesto por tipo, envío y propina) y se
 * guarda lo que cada uno reconoce ahora, para que el siguiente asiente solo lo que falta.
 * No mueve dinero: lo que cambia siempre suma cero.
 */
import type { Prisma } from '@prisma/client';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import { fromCents, toCents } from './credit-payment-legs.util';
import {
  type PaymentReceivedSaleFields,
  RECOGNIZED_AFTER_REFUNDS_KEY,
  bookedPaymentAmount,
  readRecognizedSale,
  recognizedAfterReturns,
  resolvePaymentReceivedSaleFields,
  saleShareMatches,
  withRecognizedSale,
} from './payment-sale-share.util';
import { settledPaymentAmount } from './payment-settled-amount.util';
import {
  type Cents,
  UNTYPED,
  centsOf,
  centsOfParts,
  minus,
  partsOf,
  plus,
  readReturnedCharge,
  slice,
  total,
} from './returned-charge-parts.util';

/** Evento posterior al commit y `source_type` de su asiento. */
export const BOOKED_SALE_CORRECTED = 'payment.sale_corrected';
/** Clave de `payments.gateway_response`: correcciones de ese cobro, por si se anula. */
const CORRECTIONS_KEY = 'sale_corrections';

export interface BookedSaleCorrection {
  /** `order_events.id` de la cancelación: un asiento por cancelación. */
  event_id: number;
  /** Por concepto, en centavos: positivo aumenta lo reconocido; negativo lo quita. */
  change: Cents;
}

export interface BookedSaleCorrectedEvent {
  event_id: number;
  order_id: number;
  order_number?: string | null;
  organization_id: number;
  store_id: number;
  user_id?: number;
  payments: Array<{ payment_id: number; change: Cents }>;
}

interface BookedPayment {
  id: number;
  gateway_response: unknown;
  /** Lo que sigue asentado de este cobro: lo que entró menos lo que se le devolvió. */
  kept: number;
  booked: Cents;
  discount: number;
  /** Devoluciones ya restadas de `booked`. */
  refund_ids: number[];
  /** Guarda su parte y nada se le devolvió: ya se puede leer tal cual. */
  readable: boolean;
}

export interface BookedSale {
  payments: BookedPayment[];
}

type Share = { amount: number; sale: PaymentReceivedSaleFields };

/** Parte de la venta de HOY que toma `cents` después de `prior`. `null`: no cabe. */
function sharer(tx: Prisma.TransactionClient, order_id: number) {
  let order: Promise<any> | null = null;
  return async (cents: number, prior: readonly Share[]): Promise<PaymentReceivedSaleFields | null> => {
    const sale = await resolvePaymentReceivedSaleFields(
      {
        orders: {
          findUnique: (args) =>
            (order ??= (tx.orders.findUnique(args) as Promise<any>).then(
              (row) => row && { ...row, refunds: [] },
            )),
        },
        payments: {
          findMany: async () =>
            prior.map((row, index) => ({
              id: -1 - index,
              state: 'succeeded',
              amount: fromCents(row.amount),
              withheld_amount: 0,
              gateway_response: withRecognizedSale(null, row.sale),
            })),
        },
      },
      { order_id, payment_id: 0, amount: fromCents(cents) },
    );
    return saleShareMatches(sale, fromCents(cents)) ? sale : null;
  };
}

function fieldsOf(cents: Cents, discount: number): PaymentReceivedSaleFields {
  const parts = partsOf(cents);
  return {
    subtotal_amount: fromCents((cents.subtotal ?? 0) + discount),
    discount_amount: fromCents(discount),
    tax_amount: parts.tax_amount,
    shipping_amount: parts.shipping,
    tip_amount: parts.tip_amount,
    ...(cents[UNTYPED] ? {} : { tax_breakdown: parts.tax_breakdown }),
  };
}

/** Un impuesto guardado sin tipo se asentó con los tipos de la orden. */
function typedLike(cents: Cents, sale: Cents): Cents {
  const untyped = cents[UNTYPED] ?? 0;
  const types = Object.fromEntries(
    Object.entries(sale).filter(
      ([key, value]) => key.startsWith(UNTYPED) && key !== UNTYPED && value > 0,
    ),
  );
  if (untyped <= 0 || total(types) <= 0) return cents;
  const { [UNTYPED]: _untyped, ...rest } = cents;
  return plus(rest, slice(types, 0, untyped));
}

/**
 * Lo que los cobros de la orden tienen asentado como venta. Con la orden bloqueada y ANTES
 * de quitar el producto. `excluded`: anticipos sin consumir, que todavía no son venta.
 * `null`: una devolución no dice qué deshizo y no se puede saber.
 */
export async function readBookedSale(
  tx: Prisma.TransactionClient,
  order_id: number,
  excluded: readonly number[],
): Promise<BookedSale | null> {
  const order = await tx.orders.findUnique({
    where: { id: order_id },
    select: {
      grand_total: true,
      payments: {
        where: { state: { in: ['succeeded', 'captured', 'partially_refunded', 'refunded'] } },
        orderBy: { id: 'asc' },
        select: { id: true, amount: true, withheld_amount: true, gateway_response: true },
      },
      refunds: {
        ...COMPLETED_REFUNDS_NET_SELECT,
        select: { ...COMPLETED_REFUNDS_NET_SELECT.select, id: true, gateway_response: true },
      },
    },
  });
  if (!order) return null;
  const refunds = (order.refunds ?? []).map((row) => ({
    id: row.id,
    charge: readReturnedCharge(row.gateway_response),
    discounted: toCents(row.order_discount_amount) > 0,
  }));
  if (refunds.some((row) => !row.charge || row.discounted)) return null;

  const share = sharer(tx, order_id);
  const rows = order.payments
    .filter((payment) => !excluded.includes(payment.id))
    .map((payment) => {
      const settled = settledPaymentAmount(payment);
      const own = refunds.filter((row) => row.charge!.payment_id === payment.id);
      const back = own.reduce((sum, row) => plus(sum, centsOfParts(row.charge!)), {} as Cents);
      const entered = toCents(bookedPaymentAmount(payment.gateway_response, settled));
      const kept = entered - total(back);
      const full = readRecognizedSale(payment.gateway_response, settled);
      const net = recognizedAfterReturns(payment, order.refunds, fromCents(kept));
      const saved = net
        ? { booked: centsOf(net), discount: toCents(net.discount_amount) }
        : full && total(minus(centsOf(full), back)) === kept
          ? { booked: minus(centsOf(full), back), discount: toCents(full.discount_amount) }
          : null;
      return { payment, own, back, entered, kept, full, saved };
    });

  // Los que no guardaron su parte se reproducen sobre la cuenta de hoy, como al cobrarlos.
  const known: Share[] = [];
  for (const row of rows) {
    if (!row.saved) continue;
    const gross = row.full
      ? { amount: row.entered, sale: row.full }
      : { amount: row.kept, sale: fieldsOf(row.saved.booked, row.saved.discount) };
    if (gross.amount > 0) known.push(gross);
  }
  const payments: BookedPayment[] = [];
  for (const { payment, own, back, entered, kept, saved } of rows) {
    if (kept < 0) return null;
    let found = saved;
    if (!found && entered > 0) {
      const whole = await share(entered, known);
      const sale = whole ?? (kept > 0 ? await share(kept, known) : null);
      if (!sale) return null;
      known.push({ amount: whole ? entered : kept, sale });
      found = {
        booked: whole ? minus(centsOf(whole), back) : centsOf(sale),
        discount: toCents(sale.discount_amount),
      };
    }
    payments.push({
      id: payment.id,
      gateway_response: payment.gateway_response,
      kept,
      booked: found?.booked ?? {},
      discount: found?.discount ?? 0,
      refund_ids: own.map((row) => row.id),
      readable: !!saved && own.length === 0,
    });
  }
  if (payments.some((row) => row.booked[UNTYPED])) {
    const sale = await share(toCents(order.grand_total), []);
    if (sale) for (const row of payments) row.booked = typedLike(row.booked, centsOf(sale));
  }
  return { payments };
}

/**
 * Con el producto ya fuera del total, en la misma transacción. Lo asentado que cabe en la
 * cuenta nueva no se toca: el próximo cobro completa el resto. Si no cabe, cada cobro
 * reconoce su proporción de la cuenta nueva y se devuelve qué cambia. `null`: los totales no
 * permiten repartir la venta.
 */
export async function correctBookedSale(
  tx: Prisma.TransactionClient,
  order_id: number,
  event_id: number,
  { payments }: BookedSale,
): Promise<BookedSaleCorrectedEvent['payments'] | null> {
  if (!payments.length) return [];
  const order = await tx.orders.findUnique({
    where: { id: order_id },
    select: { grand_total: true },
  });
  const cents = toCents(order?.grand_total);
  const share = sharer(tx, order_id);
  const whole = cents > 0 ? await share(cents, []) : null;
  if (cents > 0 && !whole) return null;

  const booked = payments.reduce((sum, row) => plus(sum, row.booked), {} as Cents);
  const discount = payments.reduce((sum, row) => sum + row.discount, 0);
  const sale = whole ? centsOf(whole) : {};
  const fits =
    Object.entries(booked).every(([key, value]) => value <= (sale[key] ?? 0)) &&
    discount <= toCents(whole?.discount_amount) &&
    payments.every((row) => Object.values(row.booked).every((value) => value >= 0));

  const next: Array<{ row: BookedPayment; sale: PaymentReceivedSaleFields; change: Cents }> = [];
  const prior: Share[] = [];
  for (const row of payments) {
    if (fits) {
      next.push({ row, sale: fieldsOf(row.booked, row.discount), change: {} });
      continue;
    }
    const target = row.kept > 0 ? await share(row.kept, prior) : fieldsOf({}, 0);
    if (!target) return null;
    if (row.kept > 0) prior.push({ amount: row.kept, sale: target });
    const change = Object.fromEntries(
      Object.entries(minus(centsOf(target), row.booked)).filter(([, value]) => value !== 0),
    );
    next.push({ row, sale: target, change });
  }

  const changed: BookedSaleCorrectedEvent['payments'] = [];
  for (const { row, sale: recognized, change } of next) {
    const moved = Object.keys(change).length > 0;
    if (fits && row.readable) continue;
    if (moved) changed.push({ payment_id: row.id, change });
    await tx.payments.update({
      where: { id: row.id },
      data: {
        gateway_response: {
          ...withRecognizedSale(row.gateway_response, recognized),
          [RECOGNIZED_AFTER_REFUNDS_KEY]: row.refund_ids,
          ...(moved
            ? {
                [CORRECTIONS_KEY]: [
                  ...readSaleCorrections(row.gateway_response),
                  { event_id, change },
                ] as unknown as Prisma.InputJsonArray,
              }
            : {}),
        },
      },
    });
  }
  return changed;
}

/** Correcciones ya hechas a lo que asentó un cobro. */
export function readSaleCorrections(gateway_response: unknown): BookedSaleCorrection[] {
  const saved = (gateway_response as Record<string, unknown> | null | undefined)?.[
    CORRECTIONS_KEY
  ];
  return Array.isArray(saved) ? (saved as BookedSaleCorrection[]) : [];
}
