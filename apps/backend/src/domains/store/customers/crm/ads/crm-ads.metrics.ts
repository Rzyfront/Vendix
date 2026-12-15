import { Prisma } from '@prisma/client';
import {
  COMPLETED_SALE_STATES,
  OPERATING_REVENUE_SQL,
  sqlStateList,
} from '../../../analytics/analytics-metrics.contract';

/**
 * QUI-1216 · Attribution rule of the ads report.
 *
 * - Unit: the first chat of a conversation through an ad (`crm_ad_chats`, one
 *   per ad and conversation). The date filter applies to that first chat, in
 *   store-local days.
 * - «Clientes nuevos»: chats whose message opened the conversation and whose
 *   phone did not match any customer of the store (`new_contact`).
 * - Opportunities (`crm_opportunities.created_at`) and closed sales of the
 *   customer linked to the conversation count when they fall inside
 *   `[first chat, first chat + window_days)`. A closed sale follows the
 *   analytics contract: states `COMPLETED_SALE_STATES` (`delivered`,
 *   `finished`), dated by `completed_at` (or `created_at` when missing), and
 *   its amount is the operating revenue `OPERATING_REVENUE_SQL` (ex-VAT,
 *   freight on its base), never `grand_total`.
 * - A customer that arrived through two ads counts for both (each ad within
 *   its own window). A chat without a linked customer adds chats only.
 * - Investment is the manual amount the owner typed (not split by dates).
 *   Without investment, cost per chat, cost per sale and return are null,
 *   never zero; a ratio over zero chats or sales is null too.
 */
export const DEFAULT_AD_WINDOW_DAYS = 30;
export const MAX_AD_WINDOW_DAYS = 365;

export interface AdCounts {
  chats: number;
  new_customers: number;
  opportunities: number;
  sales_count: number;
  /** Decimal string. */
  sales_amount: string;
}

export interface AdMetrics extends AdCounts {
  investment: string | null;
  cost_per_chat: string | null;
  cost_per_sale: string | null;
  roas: string | null;
}

export const EMPTY_AD_COUNTS: AdCounts = {
  chats: 0,
  new_customers: 0,
  opportunities: 0,
  sales_count: 0,
  sales_amount: '0',
};

export function sumAdCounts(items: AdCounts[]): AdCounts {
  return items.reduce<AdCounts>(
    (acc, item) => ({
      chats: acc.chats + item.chats,
      new_customers: acc.new_customers + item.new_customers,
      opportunities: acc.opportunities + item.opportunities,
      sales_count: acc.sales_count + item.sales_count,
      sales_amount: new Prisma.Decimal(acc.sales_amount)
        .plus(item.sales_amount)
        .toFixed(2),
    }),
    { ...EMPTY_AD_COUNTS, sales_amount: '0.00' },
  );
}

/** Sum of the amounts that are set; null when none is. */
export function sumInvestments(
  amounts: Array<string | null | undefined>,
): string | null {
  const set = amounts.filter(
    (amount): amount is string => amount !== null && amount !== undefined,
  );
  if (!set.length) return null;
  return set
    .reduce((acc, amount) => acc.plus(amount), new Prisma.Decimal(0))
    .toFixed(2);
}

const ratio = (num: Prisma.Decimal, den: number | Prisma.Decimal): string | null => {
  const d = new Prisma.Decimal(den);
  return d.isZero() ? null : num.div(d).toFixed(2);
};

export function withAdMetrics(
  counts: AdCounts,
  investment: string | null,
): AdMetrics {
  const amount = new Prisma.Decimal(counts.sales_amount).toFixed(2);
  if (investment === null) {
    return {
      ...counts,
      sales_amount: amount,
      investment: null,
      cost_per_chat: null,
      cost_per_sale: null,
      roas: null,
    };
  }
  const inv = new Prisma.Decimal(investment);
  return {
    ...counts,
    sales_amount: amount,
    investment: inv.toFixed(2),
    cost_per_chat: ratio(inv, counts.chats),
    cost_per_sale: ratio(inv, counts.sales_count),
    roas: ratio(new Prisma.Decimal(counts.sales_amount), inv),
  };
}

/**
 * Per-ad counts of the attribution rule above for chats whose first chat falls
 * in `[from, to]`. Every table is filtered by `storeId` (raw SQL, no scope).
 * Aliases: `ch` chats, `opp` opportunities, `sale` completed orders (`o`).
 */
/** A UTC instant compared with a naive `timestamp(6)` column stored in UTC. */
const utc = (date: Date) =>
  Prisma.sql`(${date.toISOString()}::timestamptz AT TIME ZONE 'UTC')`;

export function adCountsByAdSql(
  storeId: number,
  from: Date,
  to: Date,
  windowDays: number,
): Prisma.Sql {
  return Prisma.sql`
  WITH chats AS (
    SELECT ch."ad_id", ch."first_chat_at", ch."new_contact", c."customer_id"
    FROM "crm_ad_chats" ch
    JOIN "crm_conversations" c
      ON c."id" = ch."conversation_id" AND c."store_id" = ch."store_id"
    WHERE ch."store_id" = ${storeId}::int
      AND ch."first_chat_at" >= ${utc(from)}
      AND ch."first_chat_at" <= ${utc(to)}
  )
  SELECT ch."ad_id",
    COUNT(*)::int AS "chats",
    (COUNT(*) FILTER (WHERE ch."new_contact"))::int AS "new_customers",
    COALESCE(SUM(opp."n"), 0)::int AS "opportunities",
    COALESCE(SUM(sale."n"), 0)::int AS "sales_count",
    COALESCE(SUM(sale."amount"), 0)::numeric AS "sales_amount"
  FROM chats ch
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS "n"
    FROM "crm_opportunities" o
    WHERE ch."customer_id" IS NOT NULL
      AND o."store_id" = ${storeId}::int
      AND o."customer_id" = ch."customer_id"
      AND o."created_at" >= ch."first_chat_at"
      AND o."created_at" < ch."first_chat_at" + make_interval(days => ${windowDays}::int)
  ) opp ON true
  LEFT JOIN LATERAL (
    SELECT COUNT(*) AS "n", SUM(${OPERATING_REVENUE_SQL}) AS "amount"
    FROM "orders" o
    WHERE ch."customer_id" IS NOT NULL
      AND o."store_id" = ${storeId}::int
      AND o."customer_id" = ch."customer_id"
      AND o."state" IN (${sqlStateList(COMPLETED_SALE_STATES)})
      AND COALESCE(o."completed_at", o."created_at") >= ch."first_chat_at"
      AND COALESCE(o."completed_at", o."created_at") < ch."first_chat_at" + make_interval(days => ${windowDays}::int)
  ) sale ON true
  GROUP BY ch."ad_id"
  `;
}
