import { Prisma } from '@prisma/client';
import {
  mergeReturnedRows,
  undeliveredRows,
  type OrderRouteReturns,
} from '../../dispatch-routes/utils/route-returned-units.util';
import { prorateShippingTaxRefundCents } from '../../shipping/utils/shipping-tax.util';
import {
  OrderInvoiceLineSource,
  OrderInvoiceLineTaxRow,
  projectOrderInvoiceLines,
  settleLineGross,
} from './order-invoice-lines.util';

/** Refund states that no longer hold: their units are still sold. */
export const VOID_REFUND_STATES = ['failed', 'cancelled'] as const;

const LIVE_REFUND = { state: { notIn: [...VOID_REFUND_STATES] } } satisfies Prisma.refundsWhereInput;

/** What `keepUnrefundedOrderUnits` reads of each order line. */
export const KEPT_LINE_REFUNDS = {
  where: { refunds: LIVE_REFUND },
  select: {
    quantity: true,
    refund_amount: true,
    tax_amount: true,
    serial_numbers_snapshot: true,
    // De cuáles unidades es: de las que volvieron con la ruta o del cliente.
    route_returned_quantity: true,
    created_at: true,
  },
} satisfies Prisma.order_items$refund_itemsArgs;

/** What it reads of the order: the shipping money returned (gross). */
export const KEPT_SHIPPING_REFUNDS = {
  where: { ...LIVE_REFUND, shipping_refund: { gt: 0 } },
  orderBy: { id: 'asc' },
  select: { shipping_refund: true },
} satisfies Prisma.orders$refundsArgs;

interface KeptLineSource extends OrderInvoiceLineSource {
  id?: number;
  product_id?: number | null;
  product_variant_id?: number | null;
  unit_price?: unknown;
  stock_units_consumed?: number | null;
  serial_numbers_snapshot?: string | null;
  refund_items?: ReadonlyArray<{
    quantity: unknown;
    refund_amount?: unknown;
    tax_amount?: unknown;
    serial_numbers_snapshot?: string | null;
    route_returned_quantity?: number | null;
    created_at?: Date | null;
  }> | null;
}

interface KeptOrderSource extends OrderRouteReturns {
  discount_amount?: unknown;
  shipping_cost?: unknown;
  shipping_tax_amount?: unknown;
  order_items?: ReadonlyArray<KeptLineSource> | null;
  refunds?: ReadonlyArray<{ shipping_refund?: unknown }> | null;
}

const ZERO = new Prisma.Decimal(0);
const num = (value: unknown): Prisma.Decimal => {
  const n = Number(value ?? 0);
  return new Prisma.Decimal(Number.isFinite(n) ? n : 0);
};
const cents = (value: unknown): number => Math.round(Number(value ?? 0) * 100);
const serialsOf = (csv: string | null | undefined): string[] =>
  (csv ?? '').split(',').map((s) => s.trim()).filter(Boolean);

const refundedUnits = (line: KeptLineSource): number =>
  (line.refund_items ?? []).reduce((sum, row) => sum + Number(row.quantity), 0);

/** `total_price` of the kept units, with the same formula the XML recomputes. */
function keptTotalPrice(line: KeptLineSource, kept: number, quantity: number) {
  const total = num(line.total_price);
  const scale = Number(line.price_unit_quantity ?? 1) > 1 ? Number(line.price_unit_quantity) : 1;
  const priced = (units: number) =>
    num(line.unit_price).times(units).dividedBy(scale).toDecimalPlaces(2);
  return priced(quantity).equals(total.toDecimalPlaces(2))
    ? priced(kept)
    : total.times(kept).dividedBy(quantity).toDecimalPlaces(2);
}

/**
 * QUI-1261 — the order as the customer keeps it: what an invoice created after
 * a partial refund must declare.
 *
 * Without live refunds the SAME object comes back, so every other order is
 * invoiced exactly as before. With them:
 *
 * - the order is projected whole first (discount spread, drift), then each line
 *   is written in the per-line discount contract, so the header discount is
 *   never spread again over fewer units;
 * - a refunded line keeps its remaining units and closes to the money the
 *   customer did not get back (charged − refunded). The refund froze its amount
 *   with the same projection, so order, refund and invoice add up;
 * - refunded shipping leaves `shipping_cost`, with its share of tax.
 *
 * QUI-1376 — units a route brought back without charging them («recaudar solo lo
 * entregado») leave the invoice the same way (`ORDER_ROUTE_RETURNS`). When an
 * advance had paid them and they were refunded later, they leave only once.
 *
 * A projection that fails is returned untouched: `createFromOrder` reports it.
 */
export function keepUnrefundedOrderUnits<T extends KeptOrderSource>(order: T): T {
  const undelivered = undeliveredRows(order, order.order_items ?? []);
  const items = (order.order_items ?? []).map((line) => {
    const rows = line.id != null ? undelivered.get(line.id) : undefined;
    return rows ? { ...line, refund_items: mergeReturnedRows(line.refund_items ?? [], rows) } : line;
  });
  const shipping_refunds = (order.refunds ?? [])
    .map((refund) => cents(refund.shipping_refund))
    .filter((amount) => amount > 0);
  const has_refunded_units = items.some((line) => refundedUnits(line) > 0);
  if (!has_refunded_units && shipping_refunds.length === 0) return order;

  const shipping = keptShipping(order, shipping_refunds);
  if (!has_refunded_units) return { ...order, ...shipping };

  const projection = projectOrderInvoiceLines(items, order.discount_amount);
  if (projection.error) return order;

  const order_items = items.flatMap((line, index) => {
    const projected = projection.lines[index];
    const rows = line.order_item_taxes ?? [];
    const withTaxes = (amounts: Prisma.Decimal[]) =>
      rows.map((row, i) => ({ ...row, tax_amount: amounts[i] }));
    const quantity = Number(line.quantity ?? 0);
    const refunded = refundedUnits(line);
    if (refunded <= 0) {
      return [
        {
          ...line,
          discount_amount: projected.discount,
          order_item_taxes: withTaxes(projected.tax_amounts),
        },
      ];
    }
    const kept = quantity - refunded;
    if (kept <= 0) return [];

    const total_price = keptTotalPrice(line, kept, quantity);
    const { base, amounts } = keptBaseAndTaxes(line, rows, projected, {
      ratio: num(kept).dividedBy(quantity),
      max_base: total_price,
    });
    const returned = new Set(
      (line.refund_items ?? []).flatMap((row) => serialsOf(row.serial_numbers_snapshot)),
    );
    return [
      {
        ...line,
        quantity: kept,
        total_price,
        discount_amount: total_price.minus(base),
        order_item_taxes: withTaxes(amounts),
        ...(line.weight != null
          ? { weight: num(line.weight).times(kept).dividedBy(quantity) }
          : {}),
        ...(line.stock_units_consumed != null
          ? {
              stock_units_consumed: Math.round(
                (line.stock_units_consumed * kept) / quantity,
              ),
            }
          : {}),
        ...(returned.size > 0 && line.serial_numbers_snapshot
          ? {
              serial_numbers_snapshot:
                serialsOf(line.serial_numbers_snapshot)
                  .filter((serial) => !returned.has(serial))
                  .join(', ') || null,
            }
          : {}),
      },
    ];
  });
  return { ...order, ...shipping, order_items };
}

function keptBaseAndTaxes(
  line: KeptLineSource,
  rows: OrderInvoiceLineTaxRow[],
  projected: { base: Prisma.Decimal; tax_total: Prisma.Decimal },
  opts: { ratio: Prisma.Decimal; max_base: Prisma.Decimal },
): { base: Prisma.Decimal; amounts: Prisma.Decimal[] } {
  const prorated = Prisma.Decimal.min(
    projected.base.times(opts.ratio).toDecimalPlaces(2),
    opts.max_base,
  );
  // Scalar tax without rows (F-090): no rate to clear from. The tax follows
  // the kept units by itself (`tax_amount_item` × units).
  if (rows.length === 0 && Number(line.tax_amount_item ?? 0) !== 0) {
    return { base: prorated, amounts: [] };
  }
  const charged = projected.base.plus(projected.tax_total);
  const refunds = line.refund_items ?? [];
  const sum = (pick: (row: (typeof refunds)[number]) => unknown) =>
    refunds.reduce((total, row) => total.plus(num(pick(row))), ZERO);
  if (refunds.every((row) => row.refund_amount != null)) {
    const remaining = charged.minus(sum((row) => row.refund_amount));
    // Base left once the returned one is out: a later refund of these units
    // computes the same base, so its credit note matches this line.
    const base = projected.base
      .minus(sum((row) => row.refund_amount))
      .plus(sum((row) => row.tax_amount));
    const settled =
      remaining.greaterThan(0) &&
      ((base.greaterThan(0) &&
        settleLineGross(remaining, rows, opts.max_base, base)) ||
        settleLineGross(remaining, rows, opts.max_base));
    if (settled) return settled;
  }
  const by_units = settleLineGross(
    charged.times(opts.ratio).toDecimalPlaces(2),
    rows,
    opts.max_base,
  );
  if (by_units) return by_units;
  // A gross the rates cannot reach: base by units and its own tax, at most a
  // few cents away from the money kept, so the sale can still be invoiced.
  return {
    base: prorated,
    amounts: rows.map((row) =>
      prorated
        .times(num(row.tax_rate))
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN),
    ),
  };
}

function keptShipping(order: KeptOrderSource, refunds: number[]) {
  if (refunds.length === 0) return {};
  const cost = cents(order.shipping_cost);
  const tax = cents(order.shipping_tax_amount);
  const returned = refunds.reduce((sum, amount) => sum + amount, 0);
  const returned_tax = refunds.reduce(
    (sum, amount, index) =>
      sum + prorateShippingTaxRefundCents(cost, tax, refunds.slice(0, index), amount),
    0,
  );
  const kept = Math.max(0, cost - returned);
  return {
    shipping_cost: new Prisma.Decimal(kept).dividedBy(100),
    shipping_tax_amount: new Prisma.Decimal(
      kept === 0 ? 0 : Math.max(0, tax - returned_tax),
    ).dividedBy(100),
  };
}
