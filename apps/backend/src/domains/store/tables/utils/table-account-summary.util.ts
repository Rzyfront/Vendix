import { Prisma } from '@prisma/client';
import { getUnpaidBalanceForFinish } from '../../orders/order-flow/order-action-policy.util';
import { COMPLETED_REFUNDS_NET_SELECT } from '../../orders/shared/refund-cancelled-lines.util';
import { SETTLED_PAYMENT_STATES } from '../../orders/order-flow/order-cancellation-policy.util';

/**
 * QUI-1326 — resumen de la cuenta abierta para las tarjetas de «Ocupadas».
 * Viaja en `GET /store/tables/floor-map` (sin N+1).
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
} satisfies Prisma.ordersSelect;

export type TableAccountOrder = Prisma.ordersGetPayload<{
  select: typeof TABLE_ACCOUNT_ORDER_SELECT;
}>;

/**
 * Unidades vigentes de una cuenta que están en la misma situación. La base las
 * suma: una mesa de 60 líneas llega en unas pocas filas y no línea por línea.
 */
export interface TableAccountLineGroup {
  session_id: number;
  quantity: number;
  item_type: string | null;
  skip_kds: boolean | null;
  fulfillment_destination: string | null;
  delivered: boolean;
  /** Estado de la última fila del KDS; `null` si nunca fue a cocina. */
  kitchen_status: string | null;
}

/**
 * Líneas de las cuentas abiertas de una tienda (`tableIds`: solo esas mesas).
 * SQL directo: no pasa por el filtro automático, así que la tienda va siempre.
 */
export function tableAccountLinesQuery(
  storeId: number,
  tableIds?: number[],
): Prisma.Sql {
  const onlyTables = tableIds
    ? Prisma.sql`AND ts.table_id = ANY(${tableIds}::int[])`
    : Prisma.empty;
  return Prisma.sql`
    SELECT ts.id AS session_id,
           SUM(oi.quantity)::int AS quantity,
           oi.item_type::text AS item_type,
           oi.skip_kds,
           oi.fulfillment_destination::text AS fulfillment_destination,
           (oi.delivered_at IS NOT NULL) AS delivered,
           kti.status::text AS kitchen_status
    FROM table_sessions ts
    JOIN order_items oi ON oi.order_id = ts.order_id AND oi.cancelled_at IS NULL
    LEFT JOIN LATERAL (
      SELECT k.status
      FROM kitchen_ticket_items k
      WHERE k.order_item_id = oi.id
      ORDER BY k.id DESC
      LIMIT 1
    ) kti ON true
    WHERE ts.store_id = ${storeId}
      AND ts.closed_at IS NULL
      ${onlyTables}
    GROUP BY ts.id, oi.item_type, oi.skip_kds, oi.fulfillment_destination,
             (oi.delivered_at IS NOT NULL), kti.status`;
}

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
  lines: readonly TableAccountLineGroup[],
  options: { includeMoney: boolean },
): TableAccountSummary {
  const summary: TableAccountSummary = {
    item_count: 0,
    to_fire_count: 0,
    in_kitchen_count: 0,
    to_deliver_count: 0,
    money: options.includeMoney ? moneyOf(order) : null,
  };
  for (const item of lines) {
    const status = item.kitchen_status;
    const quantity = Number(item.quantity) || 0;
    summary.item_count += quantity;
    // Cancelada en cocina: puede reenviarse, pero no está en ninguna fase.
    if (item.delivered || status === 'delivered' || status === 'cancelled') {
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
