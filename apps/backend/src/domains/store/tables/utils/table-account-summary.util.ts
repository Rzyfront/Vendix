import { Prisma } from '@prisma/client';
import { getUnpaidBalanceForFinish } from '../../orders/order-flow/order-action-policy.util';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';

/**
 * QUI-1326 — resumen de la cuenta abierta para las tarjetas de «Ocupadas».
 * Viaja en `GET /store/tables/floor-map` (una sola lectura, sin N+1).
 */

/** Orden de la sesión abierta, con lo justo para el resumen. */
export const TABLE_ACCOUNT_ORDER_SELECT = {
  customer_alias: true,
  users: { select: { first_name: true, last_name: true } },
  state: true,
  grand_total: true,
  tip_amount: true,
  remaining_balance: true,
  payment_form: true,
  payments: { select: { id: true, state: true, amount: true, withheld_amount: true } },
  refunds: COMPLETED_REFUNDS_NET_SELECT,
  order_items: {
    where: { cancelled_at: null },
    select: {
      quantity: true,
      item_type: true,
      skip_kds: true,
      fulfillment_destination: true,
      delivered_at: true,
      kitchen_ticket_items: {
        orderBy: { id: 'desc' },
        take: 1,
        select: { status: true },
      },
    },
  },
} satisfies Prisma.ordersSelect;

export type TableAccountOrder = Prisma.ordersGetPayload<{
  select: typeof TABLE_ACCOUNT_ORDER_SELECT;
}>;

export type TableAccountPaymentState = 'unpaid' | 'partial' | 'paid' | 'credit';

/** Montos de la cuenta: nunca viajan al rol cocina (ADR-10). */
export interface TableAccountMoney {
  grand_total: number;
  balance_due: number;
  payment_state: TableAccountPaymentState;
}

export interface TableAccountSummary {
  /** Unidades vigentes en la cuenta (sin las canceladas). */
  item_count: number;
  /** Unidades de platos que aún no se envían a cocina. */
  to_fire_count: number;
  /** Unidades pendientes o en preparación en cocina. */
  in_kitchen_count: number;
  /** Unidades listas (o que no se cocinan) sin entregar. */
  to_deliver_count: number;
  money: TableAccountMoney | null;
}

const VOID_ORDER_STATES = new Set(['cancelled', 'refunded']);

function moneyOf(order: TableAccountOrder): TableAccountMoney {
  const grand_total = Number(order.grand_total ?? 0);
  const balance = VOID_ORDER_STATES.has(order.state)
    ? 0
    : getUnpaidBalanceForFinish(order);
  const balance_due = balance > 0.01 ? Math.round(balance * 100) / 100 : 0;
  const settled = order.payments.some((p) => SETTLED_PAYMENT_STATES.has(p.state));
  let payment_state: TableAccountPaymentState = 'unpaid';
  if (order.payment_form === '2') payment_state = 'credit';
  else if (settled) payment_state = balance_due > 0 ? 'partial' : 'paid';
  return { grand_total, balance_due, payment_state };
}

/**
 * La fase de cada línea sigue la regla de entrega de la cuenta
 * (`canDeliverItem`): manda la última fila del KDS; sin ella, solo un plato que
 * el KDS administra espera envío y lo demás se entrega directo.
 */
export function buildTableAccountSummary(
  order: TableAccountOrder,
  options: { includeMoney: boolean },
): TableAccountSummary {
  const summary: TableAccountSummary = {
    item_count: 0,
    to_fire_count: 0,
    in_kitchen_count: 0,
    to_deliver_count: 0,
    money: options.includeMoney ? moneyOf(order) : null,
  };
  for (const item of order.order_items) {
    const status = item.kitchen_ticket_items[0]?.status ?? null;
    const quantity = Number(item.quantity) || 0;
    summary.item_count += quantity;
    // Cancelada en cocina: puede reenviarse, pero no está en ninguna fase.
    if (item.delivered_at || status === 'delivered' || status === 'cancelled') {
      continue;
    }
    if (status === 'pending' || status === 'in_preparation') {
      summary.in_kitchen_count += quantity;
      continue;
    }
    const outsideKds =
      item.fulfillment_destination === 'stock' ||
      item.fulfillment_destination === 'production' ||
      (item.fulfillment_destination == null && item.skip_kds);
    if (status == null && item.item_type === 'prepared' && !outsideKds) {
      summary.to_fire_count += quantity;
    } else {
      summary.to_deliver_count += quantity;
    }
  }
  return summary;
}
