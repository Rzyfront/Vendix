import type { Prisma } from '@prisma/client';
import { resolveOrderLineTaxTotal } from '../../../taxes/utils/final-price.util';
import {
  resolvePaymentReceivedSaleFields,
  saleShareMatches,
  type PaymentReceivedSaleFields,
} from '../../../payments/utils/payment-sale-share.util';

/**
 * QUI-1376 — qué parte de la VENTA (base, impuesto por tipo, flete, descuento,
 * propina) asienta el recaudo de una parada de ruta.
 *
 * Es el mismo reparto de cualquier otro cobro de la orden
 * (`resolvePaymentReceivedSaleFields`), leído sobre la venta que de verdad
 * quedó: una entrega parcial que «recauda solo lo entregado» saca de la orden
 * las unidades que volvieron, así que su base y su impuesto no se reparten
 * entre lo cobrado.
 */

type SaleTx = Pick<
  Prisma.TransactionClient,
  'orders' | 'payments' | 'dispatch_route_stops'
>;

const cents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);

/** What the `delivered_only` stops of the order brought back. */
interface Undelivered {
  amount_cents: number;
  /** Units per `order_items.id`. */
  units: Map<number, number>;
  /** Every returned line is tied to its order line. */
  complete: boolean;
}

async function loadUndelivered(
  tx: SaleTx,
  order_id: number,
  later_partial_stop_ids: number[] = [],
): Promise<Undelivered> {
  const stops = await tx.dispatch_route_stops.findMany({
    where: {
      result: 'partial',
      partial_collection_mode: 'delivered_only',
      dispatch_note: { order_id },
      ...(later_partial_stop_ids.length > 0
        ? { id: { notIn: later_partial_stop_ids } }
        : {}),
    },
    select: {
      undelivered_amount: true,
      return_dispatch_note: {
        select: {
          dispatch_note_items: {
            select: { sales_order_item_id: true, dispatched_quantity: true },
          },
        },
      },
    },
  });
  const back: Undelivered = { amount_cents: 0, units: new Map(), complete: true };
  for (const stop of stops) {
    back.amount_cents += cents(stop.undelivered_amount);
    for (const line of stop.return_dispatch_note?.dispatch_note_items ?? []) {
      if (line.sales_order_item_id == null) {
        back.complete = false;
        continue;
      }
      back.units.set(
        line.sales_order_item_id,
        (back.units.get(line.sales_order_item_id) ?? 0) +
          Number(line.dispatched_quantity),
      );
    }
  }
  return back;
}

/** The order as it was really sold: without the units that came back. */
function withoutUndelivered(order: any, back: Undelivered): any {
  if (!order || back.amount_cents === 0) return order;
  let back_base = 0;
  let back_tax = 0;
  const order_items = (order.order_items ?? []).flatMap((item: any) => {
    const sold = Number(item.quantity);
    const returned = Math.min(back.units.get(item.id) ?? 0, sold);
    if (!(returned > 0)) return [item];
    // The kept part is what is left, so both parts always add up to the line.
    const kept = (value: unknown) =>
      cents(value) - Math.round((cents(value) * returned) / sold);
    const base = kept(item.total_price);
    back_base += cents(item.total_price) - base;
    back_tax +=
      cents(resolveOrderLineTaxTotal(item)) - kept(resolveOrderLineTaxTotal(item));
    if (returned === sold) return [];
    return [
      {
        ...item,
        quantity: sold - returned,
        total_price: base / 100,
        ...(item.discount_amount != null
          ? { discount_amount: kept(item.discount_amount) / 100 }
          : {}),
        order_item_taxes: (item.order_item_taxes ?? []).map((row: any) => ({
          ...row,
          tax_amount: kept(row.tax_amount) / 100,
        })),
      },
    ];
  });
  // The customer stopped owing `amount_cents`: what the list price of those
  // units exceeds it is the part of the discount that left with them.
  const back_discount = back_base + back_tax - back.amount_cents;
  return {
    ...order,
    grand_total: (cents(order.grand_total) - back.amount_cents) / 100,
    subtotal_amount: (cents(order.subtotal_amount) - back_base) / 100,
    tax_amount: (cents(order.tax_amount) - back_tax) / 100,
    discount_amount: (cents(order.discount_amount) - back_discount) / 100,
    order_items,
  };
}

/**
 * Sale portion of ONE route payment, or `null` when it does not add up to what
 * the payment settled (the caller keeps the plain amount).
 */
export async function resolveDispatchPaymentSale(
  tx: SaleTx,
  args: {
    order_id: number;
    payment_id: number;
    settled: number;
    /** Partial stops saved together with this one but registered after it. */
    later_partial_stop_ids?: number[];
  },
): Promise<PaymentReceivedSaleFields | null> {
  const back = await loadUndelivered(
    tx,
    args.order_id,
    args.later_partial_stop_ids,
  );
  if (!back.complete) return null;
  const sale = await resolvePaymentReceivedSaleFields(
    {
      payments: tx.payments,
      orders: {
        findUnique: async (query: any) => {
          const items = query.select.order_items;
          return withoutUndelivered(
            await tx.orders.findUnique({
              ...query,
              select: {
                ...query.select,
                order_items: {
                  ...items,
                  select: {
                    ...items.select,
                    id: true,
                    quantity: true,
                    total_price: true,
                    discount_amount: true,
                    tax_amount_item: true,
                  },
                },
              },
            }),
            back,
          );
        },
      },
    },
    {
      order_id: args.order_id,
      payment_id: args.payment_id,
      amount: args.settled,
    },
  );
  return saleShareMatches(sale, args.settled) ? sale : null;
}
