import { Prisma } from '@prisma/client';
import { localPeriodSql } from '@common/utils/store-timezone.util';
import {
  CASH_INCOME_PAYMENT_STATES,
  COMPLETED_SALE_STATES,
  OPERATING_REVENUE_SQL,
  REFUND_RECOGNIZED_STATES,
  sqlStateList,
} from '../../analytics/analytics-metrics.contract';
import { SALE_LANE_SQL } from '../../orders/shared/sale-lane.util';
import { COLLECTOR_KIND_SQL, orderPeopleJoins } from '../../sellers/order-people.util';

/** Los libros de la tarjeta guardan la hora con zona; el resto de Vendix, en UTC sin zona. */
export const utc = (column: string): string => `(${column} AT TIME ZONE 'UTC')`;

/** `desde <= columna <= hasta`, sin depender de la zona de la conexión. */
export const within = (column: string, from: Date, to: Date): Prisma.Sql =>
  Prisma.sql`${Prisma.raw(column)} >= ${from}::timestamp AND ${Prisma.raw(column)} <= ${to}::timestamp`;

/**
 * Compra con tarjeta que sigue en pie (`loyalty_evaluations e`): se midió con un
 * programa, quedó paga y no se deshizo. Cuenta aunque no haya ganado sello.
 */
export const VALID_PURCHASE_SQL = Prisma.sql`(
  e.account_id IS NOT NULL AND e.version > 0 AND e.qualifying_amount > 0 AND e.paid_at IS NOT NULL
  AND COALESCE(e.reason_code, '') NOT IN ('sale_void', 'not_paid')
)`;

/**
 * Quien recibió el último pago de la orden `o`, con el criterio único de «cobrador»:
 * expone `collector` y sirve con {@link COLLECTOR_KIND_SQL}. Un abono de Cartera sin
 * `payment_id` no está en `payments`: lo recibió quien lo registró.
 */
const lastPaymentJoins = (store_id: number): Prisma.Sql => Prisma.sql`
  LEFT JOIN LATERAL (
    SELECT pay.id, pay.order_id, pay.collected_by_user_id, pay.gateway_response, pay.store_payment_method_id,
           COALESCE(pay.paid_at, pay.created_at) AS received_at
      FROM payments pay
     WHERE pay.order_id = o.id AND pay.state IN (${sqlStateList(CASH_INCOME_PAYMENT_STATES)})
    UNION ALL
    SELECT NULL, ar.source_id, ap.created_by, NULL, NULL, ap.payment_date
      FROM accounts_receivable ar
      JOIN ar_payments ap ON ap.accounts_receivable_id = ar.id AND ap.payment_id IS NULL
     WHERE ar.store_id = ${store_id} AND ar.source_type IN ('credit_sale', 'order') AND ar.source_id = o.id
       AND NOT EXISTS (
         SELECT 1 FROM refunds back
          WHERE back.ar_payment_id = ap.id AND back.state NOT IN ('failed', 'cancelled'))
     ORDER BY received_at DESC, id DESC NULLS LAST
     LIMIT 1
  ) p ON TRUE
  LEFT JOIN store_payment_methods spm ON spm.id = p.store_payment_method_id
  LEFT JOIN system_payment_methods sys ON sys.id = spm.system_payment_method_id
  ${orderPeopleJoins(store_id)}`;

/**
 * Lo devuelto de la orden `o`, sin impuesto, que todavía está dentro de su valor:
 * no resta otra vez las líneas canceladas ni lo que ya quedó como descuento, ni la
 * propina, ni la plata que el cliente quedó debiendo. Una devolución vieja sin
 * desglose resta su parte del total.
 */
const RETURNED_SQL = Prisma.sql`(
  SELECT COALESCE(SUM(CASE
    WHEN r.order_effect = 'owed' THEN 0
    WHEN COALESCE(r.subtotal_refund, 0) + COALESCE(r.tax_refund, 0) + COALESCE(r.shipping_refund, 0) = 0 THEN
      CASE
        WHEN r.order_effect IS NULL AND o.tip_amount > 0 AND r.amount <= o.tip_amount THEN 0
        ELSE COALESCE((r.amount - COALESCE(r.order_discount_amount, 0)) * ${OPERATING_REVENUE_SQL} / NULLIF(o.grand_total, 0), 0)
      END
    ELSE COALESCE(r.subtotal_refund, 0) - cancelled.amount
      + COALESCE(r.shipping_refund, 0)
        * COALESCE(1 - COALESCE(o.shipping_tax_amount, 0) / NULLIF(o.shipping_cost, 0), 1)
  END), 0)
  FROM refunds r
  CROSS JOIN LATERAL (
    SELECT COALESCE(SUM(COALESCE(ri.refund_amount, 0) - COALESCE(ri.tax_amount, 0)), 0) AS amount
      FROM refund_items ri
      JOIN order_items oi ON oi.id = ri.order_item_id
     WHERE ri.refund_id = r.id AND oi.cancelled_at IS NOT NULL
  ) cancelled
  WHERE r.order_id = o.id AND r.state IN (${sqlStateList(REFUND_RECOGNIZED_STATES)})
)`;

export interface CardSalesRow {
  day: string;
  collector_id: number | null;
  collector_kind: string;
  sales: number;
  amount: unknown;
}

/**
 * Ventas a clientes con tarjeta por día y cobrador. El día es el de la orden, como en
 * el resumen de Ventas. El resumen, la gráfica y la tabla suman estas mismas filas.
 */
export function cardSalesSql(store_id: number, tz: string, from: Date, to: Date): Prisma.Sql {
  return Prisma.sql`
    SELECT ${localPeriodSql('o.created_at', tz, 'day')} AS day,
      collector.id AS collector_id, ${COLLECTOR_KIND_SQL} AS collector_kind,
      COUNT(*)::int AS sales,
      SUM(${OPERATING_REVENUE_SQL} - ${RETURNED_SQL}) AS amount
    FROM loyalty_evaluations e
    JOIN orders o ON o.id = e.source_id AND o.store_id = e.store_id
    ${lastPaymentJoins(store_id)}
    WHERE e.source_type = 'order' AND e.store_id = ${store_id} AND ${VALID_PURCHASE_SQL}
      AND o.state IN (${sqlStateList(COMPLETED_SALE_STATES)})
      AND ${within('o.created_at', from, to)}
    GROUP BY 1, 2, 3`;
}

export interface StampsRow {
  day: string;
  kind: string;
  actor_user_id: number | null;
  added: number;
  removed: number;
}

/** Sellos dados y quitados por día. Solo los corregidos a mano llevan persona. */
export function stampsSql(store_id: number, tz: string, from: Date, to: Date): Prisma.Sql {
  return Prisma.sql`
    SELECT ${localPeriodSql(utc('l.created_at'), tz, 'day')} AS day, l.kind,
      CASE WHEN l.kind = 'manual' THEN l.actor_user_id END AS actor_user_id,
      COALESCE(SUM(l.stamps) FILTER (WHERE l.stamps > 0), 0)::int AS added,
      COALESCE(-SUM(l.stamps) FILTER (WHERE l.stamps < 0), 0)::int AS removed
    FROM loyalty_ledger l
    WHERE l.store_id = ${store_id} AND l.kind IN ('welcome', 'purchase', 'reversal', 'manual')
      AND ${within(utc('l.created_at'), from, to)}
    GROUP BY 1, 2, 3`;
}

export interface RewardRow {
  id: number;
  day: string;
  used_at: Date;
  customer_name: string;
  order_number: string | null;
  status: string;
  used_by: number | null;
  online: boolean;
  earned_store_id: number;
  reward_type: string;
  product_name: string | null;
  reward_value: unknown;
  max_discount: unknown;
  discount_gross: unknown;
  cost_amount: unknown;
  /** El producto se entregó como descuento: la tienda ya no lo vendía. */
  given_as_value: boolean;
}

/**
 * Lo usó el propio cliente en línea. Un pedido en $0 o cerrado por el barrido no dice
 * quién fue: ahí manda el canal de la orden.
 */
const USED_ONLINE_SQL = Prisma.sql`COALESCE(
  w.used_by = o.customer_id OR (w.used_by IS NULL AND ${SALE_LANE_SQL} IN ('ecommerce', 'whatsapp')), FALSE
)`;

/** Cada premio entregado aquí. Uno devuelto pierde `used_at`, así que ya no sale. */
export function rewardsSql(store_id: number, tz: string, from: Date, to: Date): Prisma.Sql {
  return Prisma.sql`
    SELECT w.id, ${localPeriodSql(utc('w.used_at'), tz, 'day')} AS day, w.used_at,
      concat_ws(' ', u.first_name, u.last_name) AS customer_name, o.order_number, w.status,
      w.used_by, ${USED_ONLINE_SQL} AS online,
      w.earned_store_id, w.reward_type, w.product_name, w.reward_value, w.max_discount,
      w.discount_gross, w.cost_amount,
      EXISTS (
        SELECT 1 FROM coupons c
         WHERE c.loyalty_reward_id = w.id AND c.store_id = ${store_id}
           AND c.applies_to::text <> 'SPECIFIC_PRODUCTS'
      ) AS given_as_value
    FROM loyalty_rewards w
    JOIN loyalty_accounts a ON a.id = w.account_id
    JOIN users u ON u.id = a.customer_id
    LEFT JOIN orders o ON o.id = w.order_id
    WHERE w.used_store_id = ${store_id} AND w.status IN ('used', 'credited')
      AND ${within(utc('w.used_at'), from, to)}
    ORDER BY w.used_at DESC, w.id DESC`;
}

/** Tarjetas sin cerrar ni bloquear con algo de la persona aquí en la ventana. */
export function activeCardsSql(store_id: number, from: Date, to: Date): Prisma.Sql {
  return Prisma.sql`
    SELECT COUNT(*)::int AS cards
    FROM loyalty_accounts a
    WHERE a.status <> 'blocked'
      AND (a.closed_at IS NULL OR ${Prisma.raw(utc('a.closed_at'))} > ${to}::timestamp)
      AND ${Prisma.raw(utc('a.created_at'))} <= ${to}::timestamp
      AND (
        (a.enrolled_store_id = ${store_id} AND ${within(utc('a.created_at'), from, to)})
        OR EXISTS (
          SELECT 1 FROM loyalty_evaluations e
           WHERE e.account_id = a.id AND e.store_id = ${store_id} AND ${VALID_PURCHASE_SQL}
             AND ${within(utc('e.paid_at'), from, to)})
        OR EXISTS (
          SELECT 1 FROM loyalty_rewards w
           WHERE w.account_id = a.id AND w.used_store_id = ${store_id} AND w.status IN ('used', 'credited')
             AND ${within(utc('w.used_at'), from, to)})
      )`;
}

/** Quién compró entre `from` y `to`, y cuántos volvieron otro día en los 30 siguientes. */
export function cameBackSql(store_id: number, tz: string, from: Date, to: Date, days: number): Prisma.Sql {
  const day = localPeriodSql(utc('e.paid_at'), tz, 'day');
  return Prisma.sql`
    WITH purchases AS (
      SELECT e.account_id, e.paid_at, ${day} AS day
        FROM loyalty_evaluations e
       WHERE e.store_id = ${store_id} AND ${VALID_PURCHASE_SQL}
         AND ${Prisma.raw(utc('e.paid_at'))} >= ${from}::timestamp
    ), firsts AS (
      SELECT DISTINCT ON (account_id) account_id, paid_at, day
        FROM purchases
       WHERE ${Prisma.raw(utc('paid_at'))} < ${to}::timestamp
       ORDER BY account_id, paid_at
    )
    SELECT COUNT(*)::int AS cards,
      (COUNT(*) FILTER (WHERE EXISTS (
        SELECT 1 FROM purchases again
         WHERE again.account_id = f.account_id AND again.day > f.day
           AND again.paid_at <= f.paid_at + make_interval(days => ${days}::int)
      )))::int AS returned
    FROM firsts f`;
}

export interface UnusualRow {
  account_id: number;
  day: string;
  customer_name: string;
  phone: string | null;
  purchases: number;
  stamps: number;
  amount: unknown;
  collectors: Array<{ id: number | null; kind: string }>;
}

/** Tarjetas con muchas compras el mismo día de la tienda. */
export function unusualSql(store_id: number, tz: string, from: Date, to: Date, purchases: number): Prisma.Sql {
  return Prisma.sql`
    SELECT e.account_id, ${localPeriodSql(utc('e.paid_at'), tz, 'day')} AS day,
      concat_ws(' ', u.first_name, u.last_name) AS customer_name, u.phone,
      COUNT(*)::int AS purchases, SUM(e.net_stamps)::int AS stamps, SUM(e.qualifying_amount) AS amount,
      jsonb_agg(DISTINCT jsonb_build_object('id', collector.id, 'kind', ${COLLECTOR_KIND_SQL})) AS collectors
    FROM loyalty_evaluations e
    JOIN loyalty_accounts a ON a.id = e.account_id
    JOIN users u ON u.id = a.customer_id
    LEFT JOIN orders o ON e.source_type = 'order' AND o.id = e.source_id
    ${lastPaymentJoins(store_id)}
    WHERE e.store_id = ${store_id} AND ${VALID_PURCHASE_SQL} AND ${within(utc('e.paid_at'), from, to)}
    GROUP BY e.account_id, 2, u.first_name, u.last_name, u.phone
    HAVING COUNT(*) >= ${purchases}::int
    ORDER BY COUNT(*) DESC, 2 DESC, e.account_id`;
}

/** Cuándo empezó la tarjeta en la tienda; `null` si nunca. */
export const startedSql = (store_id: number): Prisma.Sql => Prisma.sql`
  SELECT LEAST(
    (SELECT MIN(GREATEST(ps.joined_at, COALESCE(g.starts_at, ps.joined_at)))
       FROM loyalty_program_stores ps JOIN loyalty_programs g ON g.id = ps.program_id
      WHERE ps.store_id = ${store_id} AND g.status <> 'draft'),
    (SELECT MIN(l.created_at) FROM loyalty_ledger l WHERE l.store_id = ${store_id})
  ) AS at`;

/** Los premios ganados aquí que se entregaron en otra sede. */
export const givenElsewhereSql = (store_id: number, from: Date, to: Date): Prisma.Sql => Prisma.sql`
  SELECT COUNT(*)::int AS rewards FROM loyalty_rewards w
   WHERE w.earned_store_id = ${store_id} AND w.used_store_id <> ${store_id} AND w.status IN ('used', 'credited')
     AND ${within(utc('w.used_at'), from, to)}`;
