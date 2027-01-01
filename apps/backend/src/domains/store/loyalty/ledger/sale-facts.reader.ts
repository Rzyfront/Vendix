import { type Prisma, order_state_enum } from '@prisma/client';
import { orderBalanceDue } from '../../orders/shared/pending-balance.util';
import {
  COMPLETED_REFUNDS_NET_SELECT,
  refundedOnCancelledLines,
} from '../../orders/shared/refund-cancelled-lines.util';
import { isFinancialSplitSettled } from '../../orders/shared/financial-split-policy';
import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';
import { projectOrderInvoiceLines } from '../../invoicing/utils/order-invoice-lines.util';
import { resolveOrderLinePrintedGross } from '../../taxes/utils/final-price.util';
import { getPaidTowardSale } from '../../payments/services/payment-validator.service';
import {
  creditOrderBalanceDue,
  creditPaidAmount,
  creditSettledCents,
  withCreditReceivable,
} from '../../payments/utils/order-balance-sync.util';
import { fromCents } from '../../payments/utils/credit-payment-legs.util';
import type { LoyaltySaleFacts, LoyaltySource } from '../rules/loyalty-rules.types';

type Tx = Prisma.TransactionClient;

/** Una venta leída, antes de saber qué programa y qué reglas le tocan. */
export interface LoyaltySale extends Omit<LoyaltySaleFacts, 'lines'> {
  source: LoyaltySource;
  store_id: number;
  /** El cliente que tenía la venta cuando se pagó, o el de la tarjeta que se activó desde ella. */
  customer_id: number | null;
  /** Los cobros que siguen vigentes; el último es `paid_at`. */
  payment_dates: Date[];
  /** El cliente se inscribió desde el enlace de esta misma compra. */
  enrolled_from_sale: boolean;
  lines: Array<
    Omit<LoyaltySaleFacts['lines'][number], 'earns'> & {
      product_id: number | null;
      variant_id: number | null;
      category_ids: number[];
    }
  >;
}

const UNPAID_STATES: readonly string[] = [
  order_state_enum.draft,
  order_state_enum.cancelled,
  order_state_enum.refunded,
];

const CATEGORIES = {
  select: { product_categories: { select: { category_id: true } } },
} as const;

const latest = (dates: ReadonlyArray<Date | null | undefined>): Date | null =>
  dates.reduce<Date | null>((max, date) => (date && (!max || date > max) ? date : max), null);

/** Lee la venta como está ahora. No la bloquea: el turno lo da la tarjeta. */
export function readLoyaltySale(tx: Tx, source: LoyaltySource): Promise<LoyaltySale | null> {
  return source.type === 'order' ? readOrder(tx, source) : readLayaway(tx, source);
}

/** Cobros marcados «No llegó»: `state` no cambia, así que se restan aparte. */
async function notArrived(
  tx: Tx,
  store_id: number,
  source_type: 'order_payment' | 'layaway_payment' | 'ar_payment',
  ids: number[],
): Promise<Set<number>> {
  if (ids.length === 0) return new Set();
  const rows = await tx.payment_validation_records.findMany({
    where: { store_id, source_type, source_id: { in: ids }, status: 'rejected', collected: true },
    select: { source_id: true },
  });
  return new Set(rows.map((row) => row.source_id));
}

async function readOrder(tx: Tx, source: LoyaltySource): Promise<LoyaltySale | null> {
  const order = await tx.orders.findUnique({
    where: { id: source.id },
    include: {
      payments: true,
      refunds: COMPLETED_REFUNDS_NET_SELECT,
      order_items: {
        where: { cancelled_at: null },
        include: { order_item_taxes: true, products: CATEGORIES },
        orderBy: { id: 'asc' },
      },
      loyalty_rewards: {
        where: { reward_type: 'product', status: { in: ['reserved', 'used'] } },
        select: {
          product_id: true,
          variant_id: true,
          coupons: {
            where: { applies_to: 'SPECIFIC_PRODUCTS' },
            select: { store_id: true, coupon_products: { select: { product_id: true } } },
          },
          program_version: {
            select: {
              store_items: {
                where: { role: 'reward' },
                select: { store_id: true, product_id: true, variant_id: true },
              },
            },
          },
        },
      },
      loyalty_card_orders: {
        orderBy: { card_id: 'asc' },
        select: { card: { select: { account: { select: { customer_id: true } } } } },
      },
    },
  });
  if (!order) return null;

  const settled = order.payments.filter((payment) => SETTLED_PAYMENT_STATES.has(payment.state));
  const missing = await notArrived(
    tx,
    order.store_id,
    'order_payment',
    settled.map((payment) => payment.id),
  );
  const returned = await tx.refund_items.groupBy({
    by: ['order_item_id'],
    where: { refunds: { order_id: order.id, state: 'completed' } },
    _sum: { quantity: true, refund_amount: true },
  });
  const abonos = order.payment_form === '2' ? await readAbonos(tx, order) : null;
  const payments = order.payments.filter((payment) => !missing.has(payment.id));
  const not_arrived = settled.filter((payment) => missing.has(payment.id));
  const paid = abonos
    ? await creditPaidTowardSale(tx, { ...order, payments }, abonos.lost)
    : getPaidTowardSale({ ...order, payments }).toNumber();
  const unpaid = Number(order.grand_total) - paid;
  const payment_dates = [
    ...settled
      .filter((payment) => !missing.has(payment.id))
      .map((payment) => payment.paid_at ?? payment.created_at),
    ...(abonos?.dates ?? []),
  ].filter((date): date is Date => date != null);
  const paid_at = latest(payment_dates);

  let balance_due: number;
  if (abonos) {
    // El que no llegó y ya se devolvió se volvió a deber: el saldo ya lo cuenta.
    balance_due =
      creditOrderBalanceDue(await withCreditReceivable(tx, order), order.payments) +
      fromCents(Math.max(creditSettledCents(not_arrived), 0)) +
      abonos.lost;
  } else if (order.active_financial_split_id != null) {
    balance_due = isFinancialSplitSettled({ ...order, payments }) ? 0 : Number(order.grand_total);
  } else {
    // Sin el cobro que no llegó, `remaining_balance` no sirve: sigue en cero.
    balance_due = not_arrived.length > 0 ? Math.max(unpaid, 0) : orderBalanceDue(order);
  }

  // El producto del premio en esta sede: el que se ganó o su equivalente.
  // Si después se borró su presentación, solo el cupón recuerda qué se descontó.
  const reward_units = order.loyalty_rewards.map((reward) => {
    const options = [
      reward,
      ...reward.program_version.store_items.filter((row) => row.store_id === order.store_id),
    ].map(({ product_id, variant_id }) => ({ product_id, variant_id }));
    const discounted = reward.coupons
      .filter((coupon) => coupon.store_id === order.store_id)
      .flatMap((coupon) => coupon.coupon_products)
      .filter(({ product_id }) => !options.some((row) => row.product_id === product_id))
      .map(({ product_id }) => ({ product_id, variant_id: null }));
    return [...options, ...discounted];
  });
  const net = netAmounts(order);
  // Primero la línea que quedó en $0: la misma hamburguesa puede ir pagada en otra.
  const rewarded = new Set<number>();
  for (const options of reward_units) {
    const matches = order.order_items.flatMap((item, index) =>
      !rewarded.has(index) &&
      options.some(
        (row) =>
          row.product_id === item.product_id &&
          (row.variant_id == null || row.variant_id === item.product_variant_id),
      )
        ? [index]
        : [],
    );
    const line = matches.find((index) => net[index] <= 0) ?? matches[0];
    if (line !== undefined) rewarded.add(line);
  }
  const lines = order.order_items.map((item, index) => {
    const back = returned.find((row) => row.order_item_id === item.id)?._sum;
    return {
      product_id: item.product_id,
      variant_id: item.product_variant_id,
      category_ids: (item.products?.product_categories ?? []).map((row) => row.category_id),
      quantity: item.quantity,
      net_amount: net[index],
      refunded_quantity: back?.quantity ?? 0,
      refunded_amount: Number(back?.refund_amount ?? 0),
      reward_units: rewarded.has(index) ? 1 : 0,
    };
  });

  // Un producto a crédito devuelto entero ya salió de la base, también lo que de él no
  // se había pagado: no se resta otra vez.
  const already_out = abonos
    ? lines
        .filter((line) => line.refunded_quantity >= line.quantity)
        .reduce((sum, line) => sum + Math.max(line.net_amount - line.refunded_amount, 0), 0)
    : 0;
  const undelivered = Math.round((unpaid - already_out) * 100) / 100;

  const card_holders = order.loyalty_card_orders.map((row) => row.card.account.customer_id);
  const customer_id = await loyaltyCustomer(tx, order, paid_at, card_holders);
  return {
    source,
    store_id: order.store_id,
    customer_id,
    enrolled_from_sale: customer_id != null && card_holders.includes(customer_id),
    void: UNPAID_STATES.includes(order.state),
    balance_due: Math.round(balance_due * 100) / 100,
    paid_at,
    payment_dates,
    lines,
    // Sin saldo y aun así con dinero de menos: lo que una ruta no entregó o, a
    // crédito, lo que una nota o una cuota condonada dejó de cobrar.
    undelivered_amount: undelivered > 0.05 ? undelivered : 0,
  };
}

/** Lo cobrado por línea, con el mismo reparto del descuento que usa la factura. */
function netAmounts(order: {
  discount_amount: Prisma.Decimal;
  order_items: Parameters<typeof projectOrderInvoiceLines>[0];
}): number[] {
  const items = order.order_items ?? [];
  const projection = projectOrderInvoiceLines(items, order.discount_amount);
  if (!projection.error) {
    return projection.lines.map((line) => line.base.plus(line.tax_total).toNumber());
  }
  // El descuento no cabe en las líneas (ventas viejas): se reparte por valor.
  const gross = items.map(
    (item) =>
      resolveOrderLinePrintedGross(item as Parameters<typeof resolveOrderLinePrintedGross>[0])
        .gross_total_price,
  );
  const total = gross.reduce((sum, value) => sum + value, 0);
  const kept = total > 0 ? Math.max(1 - Number(order.discount_amount) / total, 0) : 0;
  return gross.map((value) => Math.round(value * kept * 100) / 100);
}

/**
 * Lo que el cliente pagó de una venta a crédito. El total no baja con una nota de lo no
 * entregado ni al condonar una cuota: lo que falte para llegar a él no se pagó. El dinero
 * paga primero la venta y después los intereses, así que estos no suman a la base.
 */
async function creditPaidTowardSale(
  tx: Tx,
  order: Parameters<typeof creditPaidAmount>[1] & {
    refunds: Parameters<typeof refundedOnCancelledLines>[0];
  },
  lost_abonos: number,
): Promise<number> {
  // Lo cancelado antes de entregar ya salió del total. Lo devuelto como descuento también,
  // y ese ya lo resta `creditPaidAmount`.
  const already_out = refundedOnCancelledLines(
    order.refunds.map((refund) => ({ ...refund, order_discount_amount: 0 })),
  ).amount.toNumber();
  return (await creditPaidAmount(tx, order)) - lost_abonos - already_out;
}

/** Abonos vigentes de Cuentas por cobrar que no pasaron por `payments`. */
async function readAbonos(
  tx: Tx,
  order: { id: number; store_id: number },
): Promise<{ dates: Date[]; lost: number }> {
  const rows = await tx.ar_payments.findMany({
    where: {
      payment_id: null,
      accounts_receivable: {
        store_id: order.store_id,
        source_type: { in: ['credit_sale', 'order'] },
        source_id: order.id,
      },
      // Los devueltos no cuentan, igual que en `creditPaidAmount`.
      OR: [
        { refunds: { is: null } },
        { refunds: { is: { state: { in: ['failed', 'cancelled'] } } } },
      ],
    },
    select: { id: true, amount: true, payment_date: true },
  });
  const missing = await notArrived(tx, order.store_id, 'ar_payment', rows.map((row) => row.id));
  return {
    dates: rows.filter((row) => !missing.has(row.id)).map((row) => row.payment_date),
    lost: rows
      .filter((row) => missing.has(row.id))
      .reduce((sum, row) => sum + Number(row.amount), 0),
  };
}

/**
 * De quién son los sellos. Una tarjeta sin confirmar se enlaza a la compra sin ponerle
 * cliente (el celular pudo ser de otra persona): suma por ese enlace. Si la venta tiene
 * un cliente identificado, manda él; uno sin celular ni tarjeta es solo un nombre.
 */
async function loyaltyCustomer(
  tx: Tx,
  order: { id: number; customer_id: number | null },
  paid_at: Date | null,
  card_holders: number[],
): Promise<number | null> {
  if (order.customer_id != null && card_holders.includes(order.customer_id)) return order.customer_id;
  const at_payment = await customerAtPayment(tx, order, paid_at);
  if (card_holders.length === 0 || at_payment == null) return card_holders[0] ?? at_payment;
  const only_a_name = await tx.users.count({
    where: { id: at_payment, OR: [{ phone: null }, { phone: '' }], loyalty_accounts: { none: {} } },
  });
  return only_a_name > 0 ? card_holders[0] : at_payment;
}

/**
 * Ponerle un cliente a una venta ya pagada no da sello: se mira quién estaba al
 * pagar. `payments.customer_id` no sirve, casi ningún cobro lo guarda; el historial
 * de la orden sí anota cada cambio.
 */
async function customerAtPayment(
  tx: Tx,
  order: { id: number; customer_id: number | null },
  paid_at: Date | null,
): Promise<number | null> {
  if (!paid_at) return order.customer_id;
  const change = await tx.order_events.findFirst({
    where: { order_id: order.id, event_type: 'customer_changed', created_at: { gt: paid_at } },
    orderBy: [{ created_at: 'asc' }, { id: 'asc' }],
    select: { payload: true },
  });
  if (!change) return order.customer_id;
  const from = (change.payload as { from_customer_id?: unknown } | null)?.from_customer_id;
  return typeof from === 'number' ? from : null;
}

async function readLayaway(tx: Tx, source: LoyaltySource): Promise<LoyaltySale | null> {
  const plan = await tx.layaway_plans.findUnique({
    where: { id: source.id },
    include: {
      layaway_items: { include: { products: CATEGORIES }, orderBy: { id: 'asc' } },
      layaway_payments: { select: { id: true, state: true, amount: true } },
    },
  });
  if (!plan) return null;
  const settled = plan.layaway_payments.filter((row) => SETTLED_PAYMENT_STATES.has(row.state));
  const missing = await notArrived(
    tx,
    plan.store_id,
    'layaway_payment',
    settled.map((row) => row.id),
  );
  const lost = settled
    .filter((row) => missing.has(row.id))
    .reduce((sum, row) => sum + Number(row.amount), 0);
  // Da sello al completarse, que es cuando se entrega: pagado sin entregar no cuenta.
  const completed = plan.state === 'completed';
  return {
    source,
    store_id: plan.store_id,
    customer_id: plan.customer_id,
    enrolled_from_sale: false,
    void: plan.state === 'cancelled' || plan.state === 'defaulted',
    balance_due: completed ? lost : Number(plan.total_amount),
    paid_at: completed ? plan.completed_at : null,
    payment_dates: completed && plan.completed_at ? [plan.completed_at] : [],
    lines: plan.layaway_items.map((item) => ({
      product_id: item.product_id,
      variant_id: item.product_variant_id,
      category_ids: item.products.product_categories.map((row) => row.category_id),
      quantity: item.quantity,
      // Ya viene con impuesto y descuento.
      net_amount: Number(item.subtotal),
      refunded_quantity: 0,
      refunded_amount: 0,
      reward_units: 0,
    })),
    undelivered_amount: 0,
  };
}
