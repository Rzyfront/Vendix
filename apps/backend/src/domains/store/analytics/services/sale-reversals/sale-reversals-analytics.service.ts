import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { localCivil, resolveStoreTimezone } from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  BLIND_CLOSE_OPEN_REPORT_MESSAGE,
  CANCELLATION_CASH_OUT,
  CANCELLATION_REFUND_NOTES,
  cashSessionRefundsWhere,
  isCancellationRefund,
  linkedRefundIds,
  UNLINKED_SALE_NOTES_PREFIX,
} from '../../../cash-registers/sessions/session-refunds.util';
import { NIGHT_NOT_SOLD_REASON } from '../../../hospitality/reservations/folio/night-release-reasons';
import { resolveOrderLineTaxTotal } from '../../../taxes/utils/final-price.util';
import {
  CASH_INCOME_PAYMENT_STATES,
  computeGrowth,
  OPERATING_REVENUE_SQL,
  REFUND_RECOGNIZED_STATES,
  REVENUE_STATES,
  round2,
  sqlStateList,
} from '../../analytics-metrics.contract';
import type {
  ReversalView,
  SaleReversalsListQueryDto,
  SaleReversalsQueryDto,
} from '../../dto/sale-reversals-query.dto';
import { getPreviousPeriod, parseDateRange } from '../../utils/date.util';
import {
  classifyReversalReason,
  isMeaninglessReason,
  isSupportReason,
  isSystemReason,
  normalizeReason,
  REVERSAL_REASON_LABELS,
} from '../../utils/reversal-reason.util';
import {
  CANCELLATION_SPREAD_MS,
  type OrderSessions,
  sameCancellation,
  sessionOfCancellation,
  sessionOfRefund,
  type SessionWindow,
} from './cash-session-attribution';
import { REFUND_CASH_MOVEMENT_KEY } from '../../../cash-registers/movements/movements.service';
import { cashMethodLabel } from '../../../cash-registers/sessions/sales-by-method.util';
import { SURPLUS_ABONO_REFERENCE } from '../../../payments/utils/credit-payment-legs.util';
import { paysOriginalMethod, type RefundPayout, splitRefund } from './refund-split.util';
import { buildReviewSignals } from './sale-reversals.signals';
import {
  deliveryStateOf,
  EXPLAINED_OUTCOMES,
  type ExplainedOutcome,
  KITCHEN_STAGE_LABELS,
  type KitchenStage,
  type RefundedItem,
  type ReversalExplanation,
  type ReversalGroup,
  type ReversalPerson,
  type ReversalRow,
  type SaleContext,
  SYSTEM_PERSON,
  UNKNOWN_PERSON,
} from './sale-reversals.types';

/** Most rows of each kind read for one period; beyond it the report says so. */
export const REVERSALS_ROW_CAP = 20_000;
const GROUPS_LIMIT = 50;
/** Products and tables: only the ones that weigh. */
const TOP_LIMIT = 20;
const SIGNALS_LIMIT = 50;
const SIGNAL_ORDERS_LIMIT = 10;
const LIST_DEFAULT_LIMIT = 20;
const LIST_MAX_LIMIT = 500;
/** Same text on this many sales within this window is not a person at work. */
const BULK_MIN_SALES = 10;
const BULK_WINDOW_MS = 2 * 60_000;

/** History entry with what somebody said was done with a cancelled product. */
export const ITEM_EXPLAINED_EVENT = 'item_outcome_explained' as const;

const METHOD_LABELS: Record<string, string> = {
  original_payment: 'Medio de pago original',
  original: 'Medio de pago original',
  cash: 'Efectivo',
  bank_transfer: 'Transferencia',
  store_credit: 'Saldo a favor',
  gateway: 'Pasarela de pago',
  card: 'Tarjeta',
};

/** Refunds left by cancelling a sale. Same rule as `isCancellationRefund`. */
const CANCELLATION_REFUND_SQL = Prisma.join(
  CANCELLATION_REFUND_NOTES.map((notes) => Prisma.sql`r.notes LIKE ${`${notes}%`}`),
  ' OR ',
);

/** Order of the kitchen view: what was delivered goes first. */
const STAGES = Object.keys(KITCHEN_STAGE_LABELS) as KitchenStage[];

/** `cancelled_at` that cancelling an order leaves in its flow metadata (UTC). */
const META_CANCELLED_AT =
  '"cancelled_at":"(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d+)?)Z"';

type Money = Prisma.Decimal | number | string | null;

interface LineRow {
  id: number;
  order_id: number;
  product_id: number | null;
  product_name: string;
  quantity: number;
  weight: Money;
  price_unit_quantity: number | null;
  total_price: Money;
  tax_amount_item: Money;
  tax_rows: number;
  tax_total: Money;
  stock_units: Money;
  cost_price: Money;
  cancelled_at: Date | null;
  cancellation_reason: string | null;
  cancellation_type: string | null;
  fired: boolean;
  /** The product is cooked to order (it has a recipe). */
  prepared: boolean;
  delivered_at: Date | null;
  delivered_by: string | null;
}

interface CancelledOrderRow {
  id: number;
  cancelled_at: Date;
  internal_notes: string | null;
  event_id: number | null;
  event_reason: string | null;
  actor_user_id: number | null;
  actor_label: string | null;
  actor_type: string | null;
  subtotal_amount: Money;
  tax_amount: Money;
  grand_total: Money;
  tip_amount: Money;
  shipping_tax_amount: Money;
  has_refunded_lines: boolean;
}

interface EventRow {
  id: number;
  order_id: number;
  order_item_id: number | null;
  event_type: string;
  created_at: Date;
  actor_user_id: number | null;
  actor_label: string | null;
  actor_type: string | null;
  payload: Record<string, unknown> | null;
}

interface RefundRow {
  id: number;
  order_id: number;
  created_at: Date;
  amount: Money;
  /** Interest of a credit sale given back, apart from `amount` (QUI-1398). */
  interest_refund: Money;
  tax_refund: Money;
  withholding_reversed: Money;
  reason: string | null;
  notes: string | null;
  refund_method: string | null;
  order_effect: string | null;
  person_id: number | null;
  person_name: string | null;
  payment_id: number | null;
  ar_payment_id: number | null;
  ar_method: string | null;
  ar_reference: string | null;
  payment_paid_at: Date | null;
  payment_method: string | null;
  payment_is_cash: boolean | null;
  payment_type: string | null;
  session_closed_at: Date | null;
}

/** Refund no cash session has written down. */
interface LooseRefund {
  paid_at: Date | null;
  from_cancellation: boolean;
  /** Nobody confirmed yet that the customer got the money back. */
  pending: boolean;
}

interface KitchenRow {
  order_item_id: number;
  fired_at: Date | null;
  ready_at: Date | null;
  station: string | null;
}

/** What the recipe took from stock when the line was sent to the kitchen. */
interface RecipeCost {
  cost: number;
  units: number;
}

interface SaleRow {
  id: number;
  order_number: string;
  created_at: Date;
  state: string;
  grand_total: Money;
  refunded_out: Money;
  customer_name: string | null;
  seller_id: number | null;
  seller_name: string | null;
  table_name: string | null;
}

interface PaymentRow {
  id: number | null;
  order_id: number;
  paid_at: Date | null;
  collector_id: number | null;
  collector_name: string | null;
  method: string | null;
  amount: Money;
  is_cash: boolean;
  voided_at?: string | null;
}

/** Collection registered in Cartera, which leaves no row in `payments`. */
interface ReceivableCollectionRow {
  order_id: number;
  paid_at: Date;
  amount: Money;
  method: string | null;
  reference: string | null;
  collector_id: number | null;
  collector_name: string | null;
}

interface RefundLineRow {
  refund_id: number;
  order_item_id: number;
  product_id: number | null;
  product_name: string;
  quantity: number;
  refund_amount: Money;
  tax_amount: Money;
  inventory_action: string | null;
  delivered_at: Date | null;
  fired: boolean;
}

interface Dataset {
  rows: ReversalRow[];
  sales: Map<number, SaleContext>;
  /** Orders cancelled as a whole inside the window. */
  cancelledOrders: Set<number>;
  truncated: boolean;
}

/** Cash session as the reading needs it. */
export interface CashSessionScope {
  id: number;
  store_id: number;
  opened_by: number | null;
  closed_by: number | null;
  opened_at: Date;
  closed_at: Date | null;
}

const EMPTY_DATASET: Dataset = {
  rows: [],
  sales: new Map(),
  cancelledOrders: new Set(),
  truncated: false,
};

const num = (value: Money | undefined): number => Number(value ?? 0) || 0;
const fullName = (alias: string): Prisma.Sql =>
  Prisma.raw(
    `COALESCE(NULLIF(TRIM(CONCAT(${alias}.first_name, ' ', ${alias}.last_name)), ''), ${alias}.username, ${alias}.email)`,
  );

/** A refund that stands: the line it covers left the sale as a refund. */
const LIVE_REFUND_OF_LINE = Prisma.raw(`EXISTS (
  SELECT 1 FROM refund_items ri
  JOIN refunds r ON r.id = ri.refund_id
  WHERE ri.order_item_id = oi.id AND r.state NOT IN ('failed', 'cancelled')
)`);

const LINE_COLUMNS = Prisma.sql`
  oi.id, oi.order_id, oi.product_id, oi.product_name, oi.quantity, oi.weight,
  oi.price_unit_quantity, oi.total_price, oi.tax_amount_item,
  tax.tax_rows, tax.tax_total,
  COALESCE(oi.stock_units_consumed, oi.quantity) AS stock_units,
  oi.cost_price, oi.cancelled_at, oi.cancellation_reason, oi.cancellation_type,
  oi.inventory_consumed_at_fire AS fired,
  COALESCE(pr.product_type::text = 'prepared', FALSE) AS prepared,
  oi.delivered_at, ${fullName('du')} AS delivered_by`;

const LINE_JOINS = Prisma.sql`
  LEFT JOIN products pr ON pr.id = oi.product_id
  LEFT JOIN users du ON du.id = oi.delivered_by_user_id
  LEFT JOIN LATERAL (
    SELECT COUNT(*)::int AS tax_rows, SUM(oit.tax_amount) AS tax_total -- tz-audit:ignore
    FROM order_item_taxes oit WHERE oit.order_item_id = oi.id
  ) tax ON TRUE`;

/**
 * QUI-1349 — what was cancelled and what was refunded, sale by sale.
 *
 * One reading feeds every tab, the XLSX and Vex, so they cannot disagree:
 *  - the period is the moment of the cancellation or the refund, not the sale's;
 *  - refunds are the very rows of «Reembolsos» (`REFUND_RECOGNIZED_STATES` by
 *    `refunds.created_at`);
 *  - a cancelled order adds up to its total: its products plus one row with
 *    shipping, tip and discounts;
 *  - a line that left the sale through a refund is a refund, never also a
 *    cancellation.
 *
 * Every query filters `store_id` explicitly and starts from the few cancelled
 * or refunded rows of the period; the rest is read by those ids.
 */
@Injectable()
export class SaleReversalsAnalyticsService {
  constructor(private readonly prisma: StorePrismaService) {}

  // ------------------------------------------------------------------ public

  async getSummary(query: SaleReversalsQueryDto) {
    const { storeId, tz } = await this.scope();
    const { startDate, endDate } = parseDateRange(query, tz);
    const { previousStartDate, previousEndDate } = getPreviousPeriod(startDate, endDate);
    // A cash session has no «previous period» nor sales of its own to compare with.
    const bySession = !!query.cash_session_id;

    const [isRestaurant, current, previous, revenue] = await Promise.all([
      this.isRestaurant(storeId),
      this.loadFor(storeId, tz, query),
      bySession
        ? EMPTY_DATASET
        : this.load(storeId, previousStartDate, previousEndDate, { detail: false }),
      bySession ? 0 : this.operatingRevenue(storeId, startDate, endDate),
    ]);

    const rows = this.applyFilters(current.rows, query);
    const before = this.applyFilters(previous.rows, query);
    const cancellations = rows.filter((r) => r.kind === 'cancellation');
    const refunds = rows.filter((r) => r.kind === 'refund');
    const previousCancellations = before.filter((r) => r.kind === 'cancellation');
    const previousRefunds = before.filter((r) => r.kind === 'refund');
    const signals = buildReviewSignals(
      rows,
      current.sales,
      this.everybody(current.rows, query),
    );

    const cancelledAmount = sum(cancellations);
    const refundedAmount = sum(refunds);
    const growth = (now: number, then: number) => {
      // An incomplete previous period would make the comparison false.
      if (bySession || previous.truncated) return null;
      const value = computeGrowth(now, then);
      return value === null ? null : round2(value);
    };
    const sale = (row: ReversalRow) => current.sales.get(row.order_id);

    return {
      is_restaurant: isRestaurant,
      truncated: current.truncated,
      cancellations: {
        amount: cancelledAmount,
        items: cancellations.filter((r) => r.scope !== 'order').length,
        sales: distinctOrders(cancellations),
        cancelled_orders: distinctOrders(
          cancellations.filter((r) => r.whole_order && current.cancelledOrders.has(r.order_id)),
        ),
        /** Over the operating revenue of the period, both before taxes. */
        rate:
          revenue > 0
            ? round2((cancellations.reduce((t, r) => t + r.base, 0) / revenue) * 100)
            : null,
        previous_amount: sum(previousCancellations),
        amount_growth: growth(cancelledAmount, sum(previousCancellations)),
        by_reason: groupBy(cancellations, reasonGroup),
        by_person: groupBy(cancellations, personGroup),
        by_seller: groupBy(cancellations, (r) => sellerGroup(sale(r))),
        // Shipping, tip and orders without products are not products.
        by_product: groupBy(
          cancellations.filter((r) => r.scope !== 'order'),
          (r) => [r.product_name, r.product_name],
          TOP_LIMIT,
        ),
        by_hour: groupBy(cancellations, (r) => hourGroup(r.at, tz)).sort((a, b) =>
          a.key.localeCompare(b.key),
        ),
        by_table: groupBy(
          cancellations.filter((r) => sale(r)?.table_name),
          (r) => [sale(r)?.table_name ?? '', sale(r)?.table_name ?? ''],
          TOP_LIMIT,
        ),
      },
      refunds: {
        amount: refundedAmount,
        count: refunds.length,
        sales: distinctOrders(refunds),
        previous_amount: sum(previousRefunds),
        amount_growth: growth(refundedAmount, sum(previousRefunds)),
        median_minutes_since_payment: median(
          refunds.flatMap((r) =>
            r.minutes_since_payment === null ? [] : [r.minutes_since_payment],
          ),
        ),
        by_reason: groupBy(refunds, reasonGroup),
        by_person: groupBy(refunds, personGroup),
        by_collector: groupBy(refunds, (r) => {
          const collector = sale(r)?.collector ?? UNKNOWN_PERSON;
          return [String(collector.id || collector.name), collector.name];
        }),
        by_method: groupBy(refunds, (r) => [
          refundMethodOf(r) ?? '',
          refundMethodOf(r) ?? 'Sin registro',
        ]),
        by_product: groupRefundedProducts(refunds),
      },
      kitchen: isRestaurant ? this.kitchenSummary(cancellations) : null,
      review: {
        total: signals.length,
        signals: signals.slice(0, SIGNALS_LIMIT).map((s) => ({
          ...s,
          orders: s.orders.slice(0, SIGNAL_ORDERS_LIMIT),
          orders_total: s.orders.length,
        })),
      },
      /** Options of the «Quién lo hizo» filter: everybody of the period. */
      people: groupBy(current.rows, personGroup, Infinity).map((g) => ({
        id: Number(g.key),
        name: g.label,
      })),
    };
  }

  /** One page of a tab. «Por venta» returns sales with what happened to each. */
  async getList(query: SaleReversalsListQueryDto) {
    const { storeId, tz } = await this.scope();
    const view: ReversalView = query.view ?? 'sales';
    const page = clampInt(query.page, 1, 100_000, 1);
    const limit = clampInt(query.limit, 1, LIST_MAX_LIMIT, LIST_DEFAULT_LIMIT);

    if (view === 'kitchen' && !(await this.isRestaurant(storeId))) {
      return { data: [], total: 0, page, limit };
    }
    const dataset = await this.loadFor(storeId, tz, query);
    const all = this.viewRows(view, dataset, query);
    return {
      data: all.slice((page - 1) * limit, page * limit),
      total: all.length,
      page,
      limit,
    };
  }

  /** Every tab of the period, for the XLSX. */
  async getExport(query: SaleReversalsQueryDto) {
    const { storeId, tz } = await this.scope();
    const [store, dataset] = await Promise.all([
      this.storeInfo(storeId),
      this.loadFor(storeId, tz, query),
    ]);
    const isRestaurant = (store?.industries ?? []).map(String).includes('restaurant');
    return {
      tz,
      store_name: store?.name ?? '',
      is_restaurant: isRestaurant,
      truncated: dataset.truncated,
      sales: this.salesView(dataset, query),
      cancellations: this.viewRows('cancellations', dataset, query) as ReversalDetail[],
      kitchen: isRestaurant
        ? (this.viewRows('kitchen', dataset, query) as ReversalDetail[])
        : [],
      refunds: this.viewRows('refunds', dataset, query) as ReversalDetail[],
      signals: buildReviewSignals(
        this.applyFilters(dataset.rows, query),
        dataset.sales,
        this.everybody(dataset.rows, query),
      ),
    };
  }

  /**
   * QUI-1378 — what belongs to a cash session: the closing, its receipt, its
   * e-mail and the report filtered by session read these very rows.
   */
  async forCashSession(session: CashSessionScope): Promise<{
    rows: ReversalRow[];
    sales: ReadonlyMap<number, SaleContext>;
    truncated: boolean;
    /** Orders cancelled or refunded during the session that no cash register can claim. */
    unassigned: number;
    /** Money of cancelled sales the customer has not got back yet: it is in no row. */
    to_return: number;
    /** Cash of the refunds listed whose way out of a cash register is still queued. */
    cash_due: number;
    /** Refunds the closing counts as its own, wherever their money went out; without the ones of `to_return`. */
    refunds_counted: number;
    /** The ones of `refunds_counted` known to be of another cash session. */
    refunds_elsewhere: number;
  }> {
    const movements = await this.prisma.cash_register_movements.findMany({
      where: {
        session_id: session.id,
        type: 'refund',
        OR: [{ reference: { startsWith: 'refund:' } }, CANCELLATION_CASH_OUT],
      },
      select: { type: true, reference: true, order_id: true },
    });
    // Orders whose cancellation took cash from this session, maybe days later.
    const paidBack = unique(
      movements.flatMap((m) =>
        m.reference === CANCELLATION_CASH_OUT.reference && m.order_id ? [m.order_id] : [],
      ),
    );
    const refunds = await this.sessionRefunds(session, linkedRefundIds(movements), paidBack);
    const start = session.opened_at;
    const end = session.closed_at ?? new Date();
    const dataset = await this.load(session.store_id, start, end, {
      refundIds: unique([...refunds.own, ...refunds.loose.keys()]),
      orderIds: paidBack,
    });
    // Voided in an earlier shift: this one never had that money.
    for (const sale of dataset.sales.values()) {
      for (const payment of sale.payments) {
        const { voided_at, amount } = payment;
        if (!voided_at || voided_at >= start) continue;
        sale.given_back.push({ at: voided_at, amount });
        // Already given back: the closing must not take it out twice.
        payment.voided_at = null;
      }
    }
    const cancelled = dataset.rows.filter((r) => r.kind === 'cancellation');
    const loose = dataset.rows.flatMap((row) => {
      const found = row.refund_id ? refunds.loose.get(row.refund_id) : undefined;
      return found ? [{ row, ...found, paid_at: found.paid_at ?? row.at }] : [];
    });
    const toPlace = [...cancelled, ...loose.map((r) => r.row)];
    if (!toPlace.length) {
      const cash_due = await this.cashDue(session.store_id, dataset.rows);
      return {
        ...dataset,
        unassigned: 0,
        to_return: 0,
        cash_due,
        refunds_counted: refunds.counted.length,
        refunds_elsewhere: refunds.counted.filter((id) => refunds.elsewhere.has(id)).length,
      };
    }

    const orderIds = unique(toPlace.map((r) => r.order_id));
    // What was cancelled before this session needs the ones open back then.
    const since = new Date(Math.min(start.getTime(), ...toPlace.map((r) => r.at.getTime())));
    const [sessions, links] = await Promise.all([
      this.read<SessionWindow>(Prisma.sql`
        SELECT s.id, s.opened_by, s.closed_by, s.opened_at, s.closed_at
        FROM cash_register_sessions s
        WHERE s.store_id = ${session.store_id} AND s.opened_at <= ${end}
          AND (s.closed_at IS NULL OR s.closed_at >= ${since})
        ORDER BY s.opened_at, s.id`),
      this.read<{
        order_id: number;
        origin: number | null;
        session_id: number | null;
        collected: boolean | null;
        paid_out: boolean | null;
        cancelled_at: Date | null;
      }>(Prisma.sql`
        SELECT o.id AS order_id, o.origin_cash_session_id AS origin,
          m.session_id, (m.type::text = 'sale') AS collected,
          (m.type::text = 'refund' AND m.reference = ${CANCELLATION_CASH_OUT.reference}
            AND m.payment_method = ${CANCELLATION_CASH_OUT.payment_method}) AS paid_out,
          -- The cancellation it pays back: its refund names the same payment,
          -- in its column or, with several, in its note.
          (SELECT r.created_at FROM refunds r
            WHERE r.order_id = m.order_id AND m.type::text = 'refund'
              AND (${CANCELLATION_REFUND_SQL})
              AND (r.payment_id = m.payment_id OR (r.payment_id IS NULL
                AND m.payment_id::text = ANY(string_to_array(split_part(r.notes, ': ', 2), ', '))))
            ORDER BY r.id DESC LIMIT 1) AS cancelled_at
        FROM orders o
        LEFT JOIN cash_register_movements m ON m.order_id = o.id AND (
          m.type::text = 'sale'
          OR (m.type::text = 'refund' AND (
            m.reference LIKE 'payment_cancelled%' OR m.reference LIKE 'order_cancelled%'))
          OR (m.type::text = 'cash_out' AND m.reference LIKE 'Cancelación orden%')
        )
        WHERE o.store_id = ${session.store_id} AND o.id = ANY(${orderIds}::int[])
        ORDER BY m.id`),
    ]);
    const orders = new Map<number, OrderSessions>();
    for (const link of links) {
      const order = orders.get(link.order_id) ?? {
        origin: link.origin,
        paid_out: [],
        collected_in: [],
      };
      if (link.session_id !== null) {
        if (link.collected) order.collected_in.push(link.session_id);
        else {
          order.paid_out.push({
            session_id: link.session_id,
            in_cash: link.paid_out === true,
            cancelled_at: link.cancelled_at,
          });
        }
      }
      orders.set(link.order_id, order);
    }
    const owner = new Map(
      cancelled.map((r) => [r.key, sessionOfCancellation(r, sessions, orders)]),
    );
    for (const { row: r, paid_at, from_cancellation } of loose) {
      let placed: number | null | undefined;
      if (from_cancellation) {
        // The refunds of a cancellation go wherever their order went.
        const order = cancelled.find(
          (c) => c.whole_order && c.order_id === r.order_id && sameCancellation(c.at, r.at),
        );
        placed = order
          ? owner.get(order.key)
          : sessionOfCancellation({ ...r, whole_order: true }, sessions, orders);
      }
      owner.set(r.key, placed ?? sessionOfRefund({ ...r, at: paid_at }, sessions, orders));
    }
    const orphans = [
      ...cancelled.filter((r) => r.at >= start),
      // Without its order here, the ones of a cancellation are of another shift.
      ...loose.filter((r) => !r.from_cancellation).map((r) => r.row),
    ].filter(
      (r) =>
        owner.get(r.key) === null &&
        !r.tags.includes('bulk') &&
        !r.tags.includes('automatic'),
    );
    const mine = dataset.rows.filter(
      (r) => !owner.has(r.key) || owner.get(r.key) === session.id,
    );
    // Cash that did leave is not pending, even if its refund was never closed.
    const cashLeft = (r: ReversalRow) =>
      r.refund_cash > 0 &&
      !!orders
        .get(r.order_id)
        ?.paid_out.some(
          (p) => p.in_cash && p.cancelled_at && sameCancellation(p.cancelled_at, r.at),
        );
    const pending = new Set(
      loose.filter((l) => l.pending && !cashLeft(l.row)).map((l) => l.row.key),
    );
    const rows = mine.filter((r) => !pending.has(r.key));
    // Still owed by this session: `to_return` already says them.
    const owed = new Set(mine.filter((r) => pending.has(r.key)).map((r) => r.refund_id));
    const counted = refunds.counted.filter((id) => !owed.has(id));
    const elsewhere = new Set(refunds.elsewhere);
    for (const { row } of loose) {
      const placed = owner.get(row.key);
      if (row.refund_id && placed && placed !== session.id && !pending.has(row.key)) {
        elsewhere.add(row.refund_id);
      }
    }
    return {
      ...dataset,
      rows,
      unassigned: unique(orphans.map((r) => r.order_id)).length,
      to_return: round2(
        mine
          .filter((r) => pending.has(r.key))
          .reduce((total, r) => total + r.refund_other + r.refund_cash, 0),
      ),
      cash_due: await this.cashDue(session.store_id, rows),
      refunds_counted: counted.length,
      refunds_elsewhere: counted.filter((id) => elsewhere.has(id)).length,
    };
  }

  /**
   * An order of the session is cancelled and nothing says when: neither its
   * history, its notes nor its products. It was touched after the closing, so its
   * last change places it in another shift and here it would look like none.
   */
  async hasUndatedCancellation(session: CashSessionScope): Promise<boolean> {
    if (!session.closed_at) return false;
    const [row] = await this.read<{ found: boolean }>(Prisma.sql`
      SELECT EXISTS (
        SELECT 1 FROM orders o
        WHERE o.store_id = ${session.store_id} AND o.state = 'cancelled'
          AND o.updated_at > ${session.closed_at}
          AND o.id IN (
            SELECT m.order_id FROM cash_register_movements m WHERE m.session_id = ${session.id}
            UNION
            SELECT i.id FROM orders i
            WHERE i.store_id = ${session.store_id} AND i.origin_cash_session_id = ${session.id}
          )
          AND substring(o.internal_notes from ${META_CANCELLED_AT}::text) IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM order_events e
            WHERE e.order_id = o.id AND e.event_type = 'state_changed' AND e.to_state = 'cancelled'
          )
          AND NOT EXISTS (
            SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.cancelled_at IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM lodging_room_charges rc WHERE rc.source_order_id = o.id
          )
      ) AS found`);
    return row?.found === true;
  }

  /**
   * Cash of those refunds that waits for an open cash session to be written down
   * (`MovementsService`): no closing has subtracted it yet. Marks in the rows of a
   * cancellation the cash that will never leave one, because it never came in.
   */
  private async cashDue(storeId: number, rows: readonly ReversalRow[]): Promise<number> {
    const refunds = rows.filter((r) => r.kind === 'refund' && r.refund_cash > 0);
    if (!refunds.length) return 0;
    // An ordinary refund only says its method in `channel`, and has no reference.
    const method = Prisma.sql`COALESCE(f.event_payload->>'payment_method', f.event_payload->>'channel')`;
    const [queued, outside] = await Promise.all([
      this.read<{
        order_id: number;
        refund_id: number | null;
        amount: Money;
        queued_at: Date;
      }>(Prisma.sql`
        SELECT (f.event_payload->>'order_id')::int AS order_id,
          (f.event_payload->>'refund_id')::int AS refund_id,
          (f.event_payload->>'amount')::numeric AS amount, f.created_at AS queued_at
        FROM accounting_entry_failures f
        WHERE f.store_id = ${storeId} AND f.resolved_at IS NULL
          AND f.handler_key = ${REFUND_CASH_MOVEMENT_KEY}
          AND ${method} = ${CANCELLATION_CASH_OUT.payment_method}
          AND (f.event_payload->>'refund_id' <> '0'
            OR f.event_payload->>'reference' = ${CANCELLATION_CASH_OUT.reference})
          AND f.event_payload->>'order_id' = ANY(${unique(refunds.map((r) => r.order_id)).map(String)}::text[])
          -- Queued only to note its session down: that cash already left.
          AND NOT EXISTS (SELECT 1 FROM cash_register_movements m
            WHERE m.store_id = f.store_id AND m.type::text = 'refund'
              AND m.order_id = (f.event_payload->>'order_id')::int
              AND m.reference = COALESCE(f.event_payload->>'reference',
                'refund:' || (f.event_payload->>'refund_id'))
              AND m.payment_method = ${method}
              AND m.payment_id IS NOT DISTINCT FROM (f.event_payload->>'payment_id')::int)`),
      // Collected without a cash session: cancelling writes no way out of it
      // (`registerCancelCashOut`). `recorded` is what the other payments did take out.
      this.read<{ refund_id: number; recorded: Money }>(Prisma.sql`
        SELECT r.id AS refund_id, COALESCE((
            SELECT SUM(ABS(m.amount)) FROM cash_register_movements m
            WHERE m.order_id = r.order_id AND m.type::text = 'refund'
              AND m.reference = ${CANCELLATION_CASH_OUT.reference}
              AND m.payment_method = ${CANCELLATION_CASH_OUT.payment_method}
              AND m.payment_id = ANY(named.ids)), 0) AS recorded
        FROM refunds r
        CROSS JOIN LATERAL (SELECT CASE WHEN r.payment_id IS NOT NULL THEN ARRAY[r.payment_id]
          ELSE ARRAY(SELECT p.id FROM payments p WHERE p.order_id = r.order_id
            AND p.id::text = ANY(string_to_array(split_part(r.notes, ': ', 2), ', ')))
          END AS ids) named
        WHERE r.id = ANY(${refunds.flatMap((r) => r.refund_id ?? [])}::int[])
          AND r.notes LIKE ${`${CANCELLATION_REFUND_NOTES[0]}%`}
          AND EXISTS (SELECT 1 FROM unnest(named.ids) AS paid(id)
            WHERE NOT EXISTS (SELECT 1 FROM cash_register_movements m
              WHERE m.type::text = 'sale' AND m.payment_id = paid.id))
          -- An old sale that does not say its payment could be any of them.
          AND NOT EXISTS (SELECT 1 FROM cash_register_movements m
            WHERE m.type::text = 'sale' AND m.order_id = r.order_id AND m.payment_id IS NULL
              AND COALESCE(m.notes, '') NOT LIKE ${`${UNLINKED_SALE_NOTES_PREFIX}%`})`),
    ]);
    // The one of a cancellation does not name its refund: they were written together.
    const queuedOf = (r: ReversalRow) =>
      queued.filter((q) =>
        q.refund_id
          ? q.refund_id === r.refund_id
          : q.order_id === r.order_id && sameCancellation(q.queued_at, r.at),
      );
    const due = (list: typeof queued) => list.reduce((total, q) => total + num(q.amount), 0);
    // A Cartera collection in cash that waits for an open session is not missing.
    for (const row of refunds) {
      if (row.refund_unrecorded > 0) {
        row.refund_unrecorded = Math.max(0, round2(row.refund_unrecorded - due(queuedOf(row))));
      }
    }
    for (const { refund_id, recorded } of outside) {
      const row = refunds.find((r) => r.refund_id === refund_id);
      if (!row) continue;
      row.refund_unrecorded = Math.max(
        0,
        round2(row.refund_cash - num(recorded) - due(queuedOf(row))),
      );
    }
    return round2(due([...new Set(refunds.flatMap(queuedOf))]));
  }

  /**
   * Refunds of a cash session. `own`: the ones it paid out. `loose`: the ones
   * nobody tied to a session, whoever made them; they are candidates until it is
   * known which one they belong to, because the rule of the closing gives the
   * same refund to every session its person opened or closed. `counted`: the
   * ones that rule gives to this one. `elsewhere`: written down in another session.
   */
  private async sessionRefunds(
    session: CashSessionScope,
    linked: number[],
    paidBack: number[],
  ): Promise<{
    own: Set<number>;
    loose: Map<number, LooseRefund>;
    counted: number[];
    elsewhere: Set<number>;
  }> {
    const rule = cashSessionRefundsWhere(session, linked);
    const select = {
      id: true, cash_session_id: true, notes: true, processed_at: true, refund_method: true,
      state: true, gateway_response: true,
    } as const;
    const end = session.closed_at ?? new Date();
    const [own, candidates, refunded] = await Promise.all([
      this.prisma.refunds.findMany({ where: rule, select }),
      this.prisma.refunds.findMany({
        where: {
          state: rule.state,
          cash_session_id: null,
          orders: { store_id: session.store_id },
          AND: [
            { OR: CANCELLATION_REFUND_NOTES.map((notes) => ({ notes: { startsWith: notes } })) },
            {
              OR: [
                {
                  created_at: {
                    gte: new Date(session.opened_at.getTime() - CANCELLATION_SPREAD_MS),
                    lte: new Date(end.getTime() + CANCELLATION_SPREAD_MS),
                  },
                },
                ...(paidBack.length ? [{ order_id: { in: paidBack } }] : []),
              ],
            },
          ],
        },
        select,
      }),
      this.prisma.refunds.findMany({
        where: {
          state: 'completed',
          cash_session_id: null,
          processed_at: { gte: session.opened_at, lte: end },
          orders: { store_id: session.store_id },
        },
        select,
      }),
    ]);
    const loose = new Map<number, LooseRefund>();
    for (const r of [
      ...own,
      ...candidates,
      // The change a driver gives at the door never went through a cash register.
      ...refunded.filter((r) => r.refund_method !== 'cash_on_route'),
    ]) {
      if (r.cash_session_id !== null || linked.includes(r.id)) continue;
      const from_cancellation = isCancellationRefund(r.notes);
      const gateway = r.gateway_response as { gateway_reversed?: unknown } | null;
      loose.set(r.id, {
        paid_at: r.processed_at,
        from_cancellation,
        // The gateway can return it before the refund is closed.
        pending:
          from_cancellation && r.state === 'processing' && gateway?.gateway_reversed !== true,
      });
    }
    const ids = new Set<number>(own.map((r) => r.id).filter((id) => !loose.has(id)));
    const counted = own.map((r) => r.id);
    if (!loose.size) return { own: ids, loose, counted, elsewhere: new Set() };

    // Written down in another session: they are of that one.
    const recorded = await this.prisma.cash_register_movements.findMany({
      where: {
        store_id: session.store_id,
        type: 'refund',
        reference: { in: [...loose.keys()].map((id) => `refund:${id}`) },
      },
      select: { type: true, reference: true },
    });
    const elsewhere = new Set(linkedRefundIds(recorded));
    for (const id of elsewhere) loose.delete(id);
    return { own: ids, loose, counted, elsewhere };
  }

  // ------------------------------------------------------------------- views

  private viewRows(view: ReversalView, dataset: Dataset, query: SaleReversalsQueryDto) {
    if (view === 'sales') return this.salesView(dataset, query);
    const rows = this.applyFilters(dataset.rows, query);
    const detail = (r: ReversalRow) => toDetail(r, dataset.sales.get(r.order_id));
    if (view === 'refunds') return rows.filter((r) => r.kind === 'refund').map(detail);
    if (view === 'cancellations') {
      return rows.filter((r) => r.kind === 'cancellation').map(detail);
    }
    return rows
      .filter((r) => r.stage !== null)
      .sort(
        (a, b) =>
          STAGES.indexOf(a.stage as KitchenStage) - STAGES.indexOf(b.stage as KitchenStage) ||
          b.at.getTime() - a.at.getTime(),
      )
      .map(detail);
  }

  private salesView(dataset: Dataset, query: SaleReversalsQueryDto) {
    const byOrder = new Map<number, ReversalRow[]>();
    for (const row of this.applyFilters(dataset.rows, query)) {
      byOrder.set(row.order_id, [...(byOrder.get(row.order_id) ?? []), row]);
    }
    // Rows come newest first, so the sales do too.
    return [...byOrder].map(([orderId, rows]) => {
      const sale = dataset.sales.get(orderId);
      return {
        ...saleFields(orderId, sale),
        cancelled_amount: sum(rows.filter((r) => r.kind === 'cancellation')),
        refunded_amount: sum(rows.filter((r) => r.kind === 'refund')),
        last_at: rows[0].at,
        movements: rows.map((r) => toMovement(r)),
      };
    });
  }

  private kitchenSummary(cancellations: readonly ReversalRow[]) {
    const rows = cancellations.filter((r) => r.stage !== null);
    const lost = rows.filter((r) => r.food === 'lost');
    const returned = rows.filter((r) => r.food === 'returned');
    const cost = (list: readonly ReversalRow[]) =>
      round2(list.reduce((total, r) => total + (r.cost ?? 0), 0));
    return {
      by_stage: STAGES.map((stage) => {
        const list = rows.filter((r) => r.stage === stage);
        return {
          key: stage,
          label: KITCHEN_STAGE_LABELS[stage],
          count: list.length,
          amount: sum(list),
        };
      }),
      lost: { count: lost.length, cost: cost(lost) },
      returned: { count: returned.length, cost: cost(returned) },
      /** Items whose cost is unknown: the real costs are at least the shown ones. */
      items_without_cost: [...lost, ...returned].filter((r) => r.cost === null).length,
    };
  }

  private applyFilters(
    rows: readonly ReversalRow[],
    query: SaleReversalsQueryDto,
  ): ReversalRow[] {
    const people = query.person_user_id?.length ? new Set(query.person_user_id) : null;
    const reasons = query.reason_category?.length ? new Set(query.reason_category) : null;
    const states = query.delivery_state?.length ? new Set(query.delivery_state) : null;
    const reached = (r: { stage: KitchenStage | null }) => {
      const state = deliveryStateOf(r.stage);
      return state !== null && !!states?.has(state);
    };
    const exclude = query.exclude ?? [];
    return rows.filter(
      (r) =>
        (!people || people.has(r.person.id)) &&
        (!reasons || reasons.has(r.reason_category)) &&
        (!states || reached(r) || r.items.some(reached)) &&
        (!query.unexplained || r.unexplained) &&
        !r.tags.some((tag) => exclude.includes(tag)),
    );
  }

  /** The period to compare a person with: every person and reason. */
  private everybody(
    rows: readonly ReversalRow[],
    { exclude }: SaleReversalsQueryDto,
  ): ReversalRow[] {
    return this.applyFilters(rows, { exclude });
  }

  // ----------------------------------------------------------------- reading

  private async scope(): Promise<{ storeId: number; tz: string }> {
    // `withoutScope()` below: without a store it would read every tenant.
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return { storeId, tz: await resolveStoreTimezone(this.prisma, storeId) };
  }

  private storeInfo(storeId: number) {
    return this.prisma.stores.findFirst({
      where: { id: storeId },
      select: { name: true, industries: true },
    });
  }

  private async isRestaurant(storeId: number): Promise<boolean> {
    const store = await this.storeInfo(storeId);
    return (store?.industries ?? []).map(String).includes('restaurant');
  }

  private async isBlindClose(storeId: number): Promise<boolean> {
    const row = await this.prisma.store_settings.findFirst({
      where: { store_id: storeId },
      select: { settings: true },
    });
    const settings = row?.settings as
      | { pos?: { cash_register?: { blind_close?: unknown } } }
      | null
      | undefined;
    return settings?.pos?.cash_register?.blind_close === true;
  }

  private async read<T>(sql: Prisma.Sql): Promise<T[]> {
    return (await this.prisma.withoutScope().$queryRaw<T[]>(sql)) ?? [];
  }

  private async operatingRevenue(storeId: number, start: Date, end: Date): Promise<number> {
    const [row] = await this.read<{ revenue: Money }>(Prisma.sql`
      SELECT COALESCE(SUM(${OPERATING_REVENUE_SQL}), 0) AS revenue
      FROM orders o
      WHERE o.store_id = ${storeId}
        AND o.state IN (${sqlStateList(REVENUE_STATES)})
        AND o.created_at >= ${start} AND o.created_at <= ${end}`);
    return num(row?.revenue);
  }

  /** The cash session when there is one; otherwise, the period. */
  private async loadFor(
    storeId: number,
    tz: string,
    query: SaleReversalsQueryDto,
  ): Promise<Dataset> {
    if (!query.cash_session_id) {
      const { startDate, endDate } = parseDateRange(query, tz);
      return this.load(storeId, startDate, endDate);
    }
    const session = await this.prisma.cash_register_sessions.findFirst({
      where: { id: Number(query.cash_session_id), store_id: storeId },
      select: {
        id: true,
        store_id: true,
        status: true,
        opened_by: true,
        closed_by: true,
        opened_at: true,
        closed_at: true,
      },
    });
    if (!session) throw new NotFoundException('Sesión de caja no encontrada');
    // QUI-1171 — same rule as the closing report: with blind closing, an open
    // cash register shows nothing until it is counted.
    if (session.status !== 'closed' && (await this.isBlindClose(storeId))) {
      throw new VendixHttpException(
        ErrorCodes.CASH_SESSION_BLIND_CLOSE_001,
        BLIND_CLOSE_OPEN_REPORT_MESSAGE,
      );
    }
    const { rows, sales, truncated } = await this.forCashSession(session);
    return {
      rows,
      sales: new Map(sales),
      truncated,
      cancelledOrders: new Set(rows.filter((r) => r.whole_order).map((r) => r.order_id)),
    };
  }

  /**
   * `detail: false` skips what only the period on screen needs (previous
   * period). `refundIds` reads those refunds instead of the ones of the period;
   * `orderIds` adds those orders if they were cancelled, whenever that was.
   */
  private async load(
    storeId: number,
    start: Date,
    end: Date,
    {
      detail = true,
      refundIds,
      orderIds: extraIds = [],
    }: { detail?: boolean; refundIds?: number[]; orderIds?: number[] } = {},
  ): Promise<Dataset> {
    const cap = REVERSALS_ROW_CAP;
    const orExtra = (id: string) =>
      extraIds.length
        ? Prisma.sql`OR ${Prisma.raw(id)} = ANY(${extraIds}::int[])`
        : Prisma.empty;
    const [lines, orders, partials, refunds] = await Promise.all([
      // Products cancelled one by one, or by cancelling their order. Changing a
      // hotel booking voids its old nights and charges the new ones: the stay is
      // still sold, so those nights are not a cancellation.
      this.read<LineRow>(Prisma.sql`
        SELECT ${LINE_COLUMNS}
        FROM order_items oi
        JOIN orders o ON o.id = oi.order_id
        ${LINE_JOINS}
        WHERE o.store_id = ${storeId}
          AND oi.cancelled_at IS NOT NULL
          AND ((oi.cancelled_at >= ${start} AND oi.cancelled_at <= ${end}) ${orExtra('o.id')})
          AND oi.cancellation_reason IS DISTINCT FROM ${NIGHT_NOT_SOLD_REASON}
          AND NOT ${LIVE_REFUND_OF_LINE}
        ORDER BY oi.cancelled_at DESC LIMIT ${cap}`),
      // Orders cancelled as a whole. The moment comes from the history; older
      // orders keep it in their flow notes; without both, the last change.
      // A sale charged to a hotel room also closes its order as cancelled, but
      // it was sold: its lines live on in the guest's account.
      this.read<CancelledOrderRow>(Prisma.sql`
        SELECT * FROM (
          SELECT o.id, o.internal_notes, o.subtotal_amount, o.tax_amount,
            o.grand_total, o.tip_amount, o.shipping_tax_amount,
            ev.id AS event_id, ev.reason AS event_reason,
            ev.actor_user_id, ev.actor_label, ev.actor_type,
            COALESCE(
              ev.created_at AT TIME ZONE 'UTC',
              substring(o.internal_notes from ${META_CANCELLED_AT}::text)::timestamp,
              o.updated_at
            ) AS cancelled_at,
            EXISTS (
              SELECT 1 FROM order_items oi
              WHERE oi.order_id = o.id AND ${LIVE_REFUND_OF_LINE}
            ) AS has_refunded_lines
          FROM orders o
          LEFT JOIN LATERAL (
            SELECT e.id, e.created_at, e.payload->>'reason' AS reason,
              e.actor_user_id, e.actor_label, e.actor_type
            FROM order_events e
            WHERE e.order_id = o.id AND e.event_type = 'state_changed'
              AND e.to_state = 'cancelled'
            ORDER BY e.created_at DESC, e.id DESC LIMIT 1
          ) ev ON TRUE
          WHERE o.store_id = ${storeId} AND o.state = 'cancelled'
            AND (o.updated_at >= ${new Date(start.getTime() - 3_600_000)} ${orExtra('o.id')})
            AND NOT EXISTS (
              SELECT 1 FROM lodging_room_charges rc WHERE rc.source_order_id = o.id
            )
        ) c
        WHERE (c.cancelled_at >= ${start} AND c.cancelled_at <= ${end}) ${orExtra('c.id')}
        ORDER BY c.cancelled_at DESC LIMIT ${cap}`),
      // Part of the units of a line: only the history keeps them.
      this.read<EventRow>(Prisma.sql`
        SELECT e.id, e.order_id, e.order_item_id, e.event_type, e.created_at,
          e.actor_user_id, e.actor_label, e.actor_type, e.payload
        FROM order_events e
        WHERE e.store_id = ${storeId} AND e.event_type = 'item_cancelled'
          AND e.payload->>'partial' = 'true'
          AND e.created_at >= ${start} AND e.created_at <= ${end}
        ORDER BY e.created_at DESC LIMIT ${cap}`),
      // The same rows as «Reembolsos».
      this.read<RefundRow>(Prisma.sql`
        SELECT r.id, r.order_id, r.created_at, r.amount, r.interest_refund, r.tax_refund,
          r.withholding_reversed, r.reason, r.notes, r.payment_id, r.refund_method, r.order_effect, u.id AS person_id, ${fullName('u')} AS person_name,
          r.ar_payment_id, a.payment_method AS ar_method, a.reference AS ar_reference,
          COALESCE(p.paid_at, a.payment_date) AS payment_paid_at,
          COALESCE(spm.display_name, sys.display_name) AS payment_method,
          COALESCE(sys.type::text = 'cash', a.payment_method = 'cash') AS payment_is_cash,
          sys.type::text AS payment_type,
          s.closed_at AS session_closed_at
        FROM refunds r
        JOIN orders o ON o.id = r.order_id
        LEFT JOIN users u ON u.id = r.processed_by_user_id
        LEFT JOIN ar_payments a ON a.id = r.ar_payment_id
        LEFT JOIN payments p ON p.id = COALESCE(r.payment_id, a.payment_id)
        LEFT JOIN store_payment_methods spm ON spm.id = p.store_payment_method_id
        LEFT JOIN system_payment_methods sys ON sys.id = spm.system_payment_method_id
        LEFT JOIN cash_register_sessions s ON s.id = r.cash_session_id
        WHERE o.store_id = ${storeId}
          AND ${
            refundIds
              ? Prisma.sql`r.id = ANY(${refundIds}::int[])`
              : Prisma.sql`r.state IN (${sqlStateList(REFUND_RECOGNIZED_STATES)})
          AND r.created_at >= ${start} AND r.created_at <= ${end}`
          }
        ORDER BY r.created_at DESC LIMIT ${cap}`),
    ]);
    const truncated = [lines, orders, partials, refunds].some((l) => l.length >= cap);

    const cancelledOrderIds = orders.map((o) => o.id);
    const partialItemIds = partials.flatMap((e) => e.order_item_id ?? []);
    const [aliveLines, partialLines, refundLines] = await Promise.all([
      // What was still in the sale when the whole order was cancelled.
      this.linesWhere(
        storeId,
        cancelledOrderIds,
        Prisma.sql`oi.order_id = ANY(${cancelledOrderIds}::int[])
          AND oi.cancelled_at IS NULL AND NOT ${LIVE_REFUND_OF_LINE}`,
      ),
      this.linesWhere(
        storeId,
        partialItemIds,
        Prisma.sql`oi.id = ANY(${partialItemIds}::int[])`,
      ),
      this.refundItems(detail ? refunds.map((r) => r.id) : []),
    ]);

    const orderIds = unique([
      ...lines.map((l) => l.order_id),
      ...cancelledOrderIds,
      ...partials.map((e) => e.order_id),
      ...refunds.map((r) => r.order_id),
    ]);
    const itemIds = unique([
      ...lines.map((l) => l.id),
      ...aliveLines.map((l) => l.id),
      ...partialItemIds,
      ...refundLines.map((l) => l.order_item_id),
    ]);
    const [events, kitchen, sales, payouts] = await Promise.all([
      this.itemEvents(storeId, unique(lines.map((l) => l.order_id))),
      this.kitchenTimes(storeId, detail ? itemIds : []),
      this.saleContexts(storeId, detail ? orderIds : [], refunds),
      this.refundPayouts(storeId, detail ? refunds : []),
    ]);
    const recipeCosts = await this.recipeCosts(
      storeId,
      detail ? [...lines, ...aliveLines, ...partialLines] : [],
      kitchen,
      end,
    );

    const rows: ReversalRow[] = [];
    const orderById = new Map(orders.map((o) => [o.id, o]));

    for (const line of lines) {
      const event = events.get(line.id) ?? null;
      const at = line.cancelled_at as Date;
      const order = orderById.get(line.order_id);
      const cascade =
        event?.payload?.['cascade'] === true ||
        (!event &&
          !!order &&
          Math.abs(order.cancelled_at.getTime() - at.getTime()) < 10_000 &&
          (!line.cancellation_reason || line.cancellation_reason === orderReason(order)));
      const reason = line.cancellation_reason ?? (cascade && order ? orderReason(order) : null);
      rows.push(
        this.lineRow(line, {
          at,
          reason,
          person: personOf(event ?? (cascade && order ? order : null), reason),
          wholeOrder: cascade,
          delivered: event?.event_type === 'item_delivery_reverted',
          ready: event?.payload?.['kitchen_ready'] === true,
          kitchen: kitchen.get(line.id),
          recipe: recipeCosts.get(line.id),
        }),
      );
    }

    const linesByOrder = new Map<number, LineRow[]>();
    for (const line of aliveLines) {
      linesByOrder.set(line.order_id, [...(linesByOrder.get(line.order_id) ?? []), line]);
    }
    const cascadeOrders = new Set(rows.filter((r) => r.whole_order).map((r) => r.order_id));
    for (const order of orders) {
      const reason = orderReason(order);
      const person = personOf(order.event_id === null ? null : order, reason);
      const alive = linesByOrder.get(order.id) ?? [];
      for (const line of alive) {
        rows.push(
          this.lineRow(line, {
            at: order.cancelled_at,
            reason,
            person,
            wholeOrder: true,
            delivered: false,
            ready: false,
            kitchen: kitchen.get(line.id),
            recipe: recipeCosts.get(line.id),
          }),
        );
      }
      const hasProducts = alive.length > 0 || cascadeOrders.has(order.id);
      // Refunded and then cancelled: shipping and tip already went back with
      // the refund, so the cancellation itself is worth nothing more.
      const refundedBefore = !hasProducts && order.has_refunded_lines;
      const charges = refundedBefore
        ? 0
        : round2(num(order.grand_total) - num(order.subtotal_amount) - num(order.tax_amount));
      if (charges === 0 && hasProducts) continue;
      rows.push({
        ...emptyRow(),
        key: `order:${order.id}`,
        kind: 'cancellation',
        scope: 'order',
        whole_order: true,
        order_id: order.id,
        product_name: hasProducts
          ? 'Envío, propina y descuentos'
          : refundedBefore
            ? 'Orden que ya se había devuelto'
            : 'Orden sin productos',
        amount: charges,
        base: refundedBefore
          ? 0
          : charges - num(order.tip_amount) - num(order.shipping_tax_amount),
        tax: refundedBefore ? 0 : round2(num(order.shipping_tax_amount)),
        at: order.cancelled_at,
        reason,
        reason_category: classifyReversalReason(reason),
        person,
      });
    }

    const partialLineById = new Map(partialLines.map((l) => [l.id, l]));
    for (const event of partials) {
      const row = this.partialRow(
        event,
        partialLineById.get(event.order_item_id ?? 0),
        kitchen.get(event.order_item_id ?? 0),
        recipeCosts.get(event.order_item_id ?? 0),
      );
      if (row) rows.push(row);
    }

    const linesByRefund = new Map<number, RefundLineRow[]>();
    for (const line of refundLines) {
      linesByRefund.set(line.refund_id, [...(linesByRefund.get(line.refund_id) ?? []), line]);
    }
    for (const refund of refunds) {
      const items = (linesByRefund.get(refund.id) ?? []).map((line) =>
        refundedItem(line, kitchen.get(line.order_item_id), refund.created_at),
      );
      // The customer got it back too, but it was never part of the sale: not in `base`.
      const given = round2(num(refund.amount) + num(refund.interest_refund));
      const split = splitRefund(
        {
          ...refund,
          amount: given,
          withholding: num(refund.withholding_reversed),
          from_cancellation: isCancellationRefund(refund.notes),
          from_card_terminal: refund.order_effect != null && refund.payment_type === 'voucher',
          payment_method:
            refund.payment_method ?? receivableMethod(refund.ar_method, refund.ar_reference),
        },
        sales.get(refund.order_id),
        payouts.get(refund.order_id) ?? [],
      );
      const paidAt = refund.payment_paid_at ?? sales.get(refund.order_id)?.paid_at ?? null;
      rows.push({
        ...emptyRow(),
        key: `refund:${refund.id}`,
        kind: 'refund',
        scope: 'refund',
        order_id: refund.order_id,
        product_name: items.length
          ? items.map((i) => `${i.quantity} × ${i.product_name}`).join(', ')
          : 'Venta',
        quantity: items.reduce((total, i) => total + i.quantity, 0),
        amount: given,
        base: num(refund.amount) - num(refund.tax_refund),
        tax: round2(num(refund.tax_refund)),
        at: refund.created_at,
        reason: refund.reason,
        reason_category: classifyReversalReason(refund.reason),
        person: refund.person_id
          ? { id: refund.person_id, name: refund.person_name ?? `Usuario #${refund.person_id}` }
          : UNKNOWN_PERSON,
        refund_id: refund.id,
        refund_method: refund.refund_method
          ? (METHOD_LABELS[refund.refund_method] ?? refund.refund_method)
          : null,
        refund_paid_by: split.paid_by,
        refund_other: split.other,
        refund_cash: split.cash,
        refund_unrecorded: split.unrecorded,
        minutes_since_payment:
          paidAt && refund.created_at >= paidAt
            ? Math.round((refund.created_at.getTime() - paidAt.getTime()) / 60_000)
            : null,
        items,
      });
    }

    tagRows(rows);
    if (detail) await this.explain(storeId, rows);
    rows.sort((a, b) => b.at.getTime() - a.at.getTime() || a.key.localeCompare(b.key));
    return { rows, sales, cancelledOrders: new Set(cancelledOrderIds), truncated };
  }

  private lineRow(
    line: LineRow,
    how: {
      at: Date;
      reason: string | null;
      person: ReversalPerson;
      wholeOrder: boolean;
      delivered: boolean;
      /** The history says this dish was ready, even if its ticket was not. */
      ready: boolean;
      kitchen: KitchenRow | undefined;
      recipe: RecipeCost | undefined;
    },
  ): ReversalRow {
    const base = num(line.total_price);
    const tax = lineTax(line);
    const stage = stageOf(
      line.cancellation_type,
      line.fired,
      how.kitchen,
      how.at,
      how.delivered || line.delivered_at !== null,
      how.ready,
      line.prepared,
    );
    return {
      ...emptyRow(),
      key: `item:${line.id}`,
      kind: 'cancellation',
      scope: 'item',
      whole_order: how.wholeOrder,
      order_id: line.order_id,
      order_item_id: line.id,
      product_id: line.product_id,
      product_name: line.product_name,
      quantity: line.quantity,
      amount: round2(base + tax),
      base,
      tax: round2(tax),
      at: how.at,
      reason: how.reason,
      reason_category: classifyReversalReason(how.reason),
      person: how.person,
      stage,
      delivered_at: line.delivered_at,
      delivered_by: line.delivered_by,
      station: how.kitchen?.station ?? null,
      food: foodOf(line.cancellation_type, stage),
      cost: costOf(line, line.quantity, how.recipe),
    };
  }

  private partialRow(
    event: EventRow,
    line: LineRow | undefined,
    kitchen: KitchenRow | undefined,
    recipe: RecipeCost | undefined,
  ): ReversalRow | null {
    const payload = event.payload ?? {};
    const units = Number(payload['quantity_cancelled'] ?? 0);
    if (!(units > 0)) return null;
    const share = line && line.quantity > 0 ? units / line.quantity : 0;
    // Money of the units; the first partial cancellations did not save it, so
    // it comes from the unit value of what stayed in the line.
    const saved = payload['total_price_cancelled'];
    const base = saved == null ? (line ? num(line.total_price) * share : 0) : Number(saved);
    const tax =
      saved == null ? (line ? lineTax(line) * share : 0) : Number(payload['tax_cancelled'] ?? 0);
    const type = (payload['cancellation_type'] as string | undefined) ?? null;
    const reason = (payload['reason'] as string | undefined) ?? null;
    const stage = stageOf(
      type,
      false,
      kitchen,
      event.created_at,
      payload['delivered'] === true,
      payload['kitchen_ready'] === true,
      line?.prepared ?? false,
    );
    return {
      ...emptyRow(),
      key: `units:${event.id}`,
      kind: 'cancellation',
      scope: 'units',
      order_id: event.order_id,
      order_item_id: event.order_item_id,
      product_id: line?.product_id ?? null,
      product_name:
        (payload['product_name'] as string | undefined) ?? line?.product_name ?? 'Producto',
      quantity: units,
      amount: round2(base + tax),
      base,
      tax: round2(tax),
      at: event.created_at,
      reason,
      reason_category: classifyReversalReason(reason),
      person: personOf(event, reason),
      stage,
      station: kitchen?.station ?? null,
      food: foodOf(type, stage),
      cost: line ? costOf(line, units, recipe) : null,
    };
  }

  private async linesWhere(
    storeId: number,
    ids: readonly number[],
    where: Prisma.Sql,
  ): Promise<LineRow[]> {
    if (!ids.length) return [];
    return this.read<LineRow>(Prisma.sql`
      SELECT ${LINE_COLUMNS}
      FROM order_items oi
      JOIN orders o ON o.id = oi.order_id
      ${LINE_JOINS}
      WHERE o.store_id = ${storeId} AND ${where}`);
  }

  /** Last history entry of each cancelled line: who did it. */
  private async itemEvents(
    storeId: number,
    orderIds: number[],
  ): Promise<Map<number, EventRow>> {
    if (!orderIds.length) return new Map();
    const rows = await this.read<EventRow>(Prisma.sql`
      SELECT DISTINCT ON (e.order_item_id)
        e.id, e.order_id, e.order_item_id, e.event_type, e.created_at,
        e.actor_user_id, e.actor_label, e.actor_type, e.payload
      FROM order_events e
      WHERE e.store_id = ${storeId} AND e.order_id = ANY(${orderIds}::int[])
        AND e.event_type IN ('item_cancelled', 'item_delivery_reverted')
        AND e.order_item_id IS NOT NULL
        AND COALESCE(e.payload->>'partial', 'false') <> 'true'
      ORDER BY e.order_item_id, e.created_at DESC, e.id DESC`);
    return new Map(rows.map((r) => [r.order_item_id as number, r]));
  }

  private async kitchenTimes(
    storeId: number,
    itemIds: number[],
  ): Promise<Map<number, KitchenRow>> {
    if (!itemIds.length) return new Map();
    const rows = await this.read<KitchenRow>(Prisma.sql`
      SELECT kti.order_item_id, MIN(kt.fired_at) AS fired_at, MIN(kt.ready_at) AS ready_at,
        STRING_AGG(DISTINCT k.name, ', ') AS station
      FROM kitchen_ticket_items kti
      JOIN kitchen_tickets kt ON kt.id = kti.kitchen_ticket_id
      LEFT JOIN kds k ON k.id = kt.kds_id
      WHERE kt.store_id = ${storeId} AND kti.order_item_id = ANY(${itemIds}::int[])
      GROUP BY kti.order_item_id`);
    return new Map(rows.map((r) => [r.order_item_id, r]));
  }

  /**
   * Cost of the ingredients each line took from stock, as saved on the day. The
   * table has no index by line, so the reading is bounded by its organization
   * and by the days between sending to the kitchen and the end of the period.
   */
  private async recipeCosts(
    storeId: number,
    lines: readonly LineRow[],
    kitchen: ReadonlyMap<number, KitchenRow>,
    end: Date,
  ): Promise<Map<number, RecipeCost>> {
    const organizationId = RequestContextService.getContext()?.organization_id;
    const sent = lines.filter((l) => kitchen.get(l.id)?.fired_at);
    if (!sent.length || !organizationId) return new Map();
    const first = Math.min(...sent.map((l) => kitchen.get(l.id)!.fired_at!.getTime()));
    const ids = unique(sent.map((l) => l.id));
    const [rows, cuts] = await Promise.all([
      this.read<{ order_item_id: number; cost: Money }>(Prisma.sql`
        SELECT t.order_item_id, SUM(ABS(t.total_cost)) AS cost
        FROM inventory_transactions t
        WHERE t.organization_id = ${organizationId}
          AND t.created_at >= ${new Date(first - 3_600_000)} AND t.created_at <= ${end}
          AND t.order_item_id = ANY(${ids}::int[])
          AND t.quantity_change < 0
        GROUP BY t.order_item_id`),
      // Every part cancelled after sending it, also outside the period.
      this.read<{ order_item_id: number; created_at: Date; units_before: Money }>(Prisma.sql`
        SELECT e.order_item_id, e.created_at, e.payload->>'quantity_before' AS units_before
        FROM order_events e
        WHERE e.store_id = ${storeId}
          AND e.order_id = ANY(${unique(sent.map((l) => l.order_id))}::int[])
          AND e.order_item_id = ANY(${ids}::int[])
          AND e.event_type = 'item_cancelled' AND e.payload->>'partial' = 'true'`),
    ]);

    // Units sent to the kitchen, before any part of the line was cancelled.
    const units = new Map(lines.map((l) => [l.id, l.quantity]));
    for (const cut of cuts) {
      const id = cut.order_item_id;
      if (cut.created_at < kitchen.get(id)!.fired_at!) continue;
      units.set(id, Math.max(units.get(id) ?? 0, num(cut.units_before)));
    }
    return new Map(
      rows.map((r) => [
        r.order_item_id,
        { cost: num(r.cost), units: units.get(r.order_item_id) ?? 0 },
      ]),
    );
  }

  private async refundItems(refundIds: number[]): Promise<RefundLineRow[]> {
    if (!refundIds.length) return [];
    return this.read<RefundLineRow>(Prisma.sql`
      SELECT ri.refund_id, ri.order_item_id, oi.product_id, oi.product_name, ri.quantity,
        ri.refund_amount, ri.tax_amount, ri.inventory_action, oi.delivered_at,
        oi.inventory_consumed_at_fire AS fired
      FROM refund_items ri
      JOIN order_items oi ON oi.id = ri.order_item_id
      WHERE ri.refund_id = ANY(${refundIds}::int[])
      ORDER BY ri.id`);
  }

  /**
   * Marks what was delivered and then cancelled without a clear reason, and adds
   * what somebody explained later. The saved destination does not count as an
   * explanation: cancelling always saves one, already picked for the person. The
   * original row stays as is.
   */
  private async explain(storeId: number, rows: readonly ReversalRow[]): Promise<void> {
    const doubtful = rows.filter(
      (r) =>
        r.order_item_id !== null &&
        r.kind === 'cancellation' &&
        r.stage === 'delivered' &&
        (r.reason_category === 'none' || isMeaninglessReason(r.reason)),
    );
    if (!doubtful.length) return;
    const events = await this.read<EventRow>(Prisma.sql`
      SELECT e.id, e.order_id, e.order_item_id, e.event_type, e.created_at,
        e.actor_user_id, e.actor_label, e.actor_type, e.payload
      FROM order_events e
      WHERE e.store_id = ${storeId} AND e.event_type = ${ITEM_EXPLAINED_EVENT}
        AND e.order_id = ANY(${unique(doubtful.map((r) => r.order_id))}::int[])
      ORDER BY e.id`);
    const byKey = new Map(events.map((e) => [e.payload?.['row_key'], explanationOf(e)]));
    for (const row of doubtful) {
      row.explanation = byKey.get(row.key) ?? null;
      row.unexplained = row.explanation === null;
    }
  }

  /** What the refunds of those orders took out of any cash session, by order. */
  private async refundPayouts(
    storeId: number,
    refunds: readonly RefundRow[],
  ): Promise<Map<number, RefundPayout[]>> {
    const orderIds = unique(
      refunds.filter((r) => paysOriginalMethod(r.refund_method)).map((r) => r.order_id),
    );
    if (!orderIds.length) return new Map();
    const rows = await this.read<Omit<RefundPayout, 'amount'> & { amount: Money }>(Prisma.sql`
      SELECT m.order_id, m.reference, m.payment_id, ABS(m.amount) AS amount, m.created_at,
        COALESCE(m.payment_method = 'cash', FALSE) AS in_cash,
        COALESCE(spm.display_name, sys.display_name) AS method
      FROM cash_register_movements m
      LEFT JOIN payments p ON p.id = m.payment_id
      LEFT JOIN store_payment_methods spm ON spm.id = p.store_payment_method_id
      LEFT JOIN system_payment_methods sys ON sys.id = spm.system_payment_method_id
      WHERE m.store_id = ${storeId} AND m.type::text = 'refund'
        AND m.order_id = ANY(${orderIds}::int[])
      ORDER BY m.id`);
    const byOrder = new Map<number, RefundPayout[]>();
    for (const row of rows) {
      const payout = { ...row, amount: num(row.amount) };
      byOrder.set(row.order_id, [...(byOrder.get(row.order_id) ?? []), payout]);
    }
    return byOrder;
  }

  private async saleContexts(
    storeId: number,
    orderIds: number[],
    refunds: readonly RefundRow[],
  ): Promise<Map<number, SaleContext>> {
    if (!orderIds.length) return new Map();
    const [orders, salePayments, collections, closings, givenBack] = await Promise.all([
      this.read<SaleRow>(Prisma.sql`
        SELECT o.id, o.order_number, o.created_at, o.state::text AS state, o.grand_total,
          -- What refunds already took out of the total (\`refundedOnCancelledLines\`).
          (SELECT COALESCE(SUM(COALESCE(r.order_discount_amount, 0) + COALESCE((
              SELECT SUM(ri.refund_amount) FROM refund_items ri
              JOIN order_items roi ON roi.id = ri.order_item_id
              WHERE ri.refund_id = r.id AND roi.cancelled_at IS NOT NULL
            ), 0)), 0)
            FROM refunds r
            WHERE r.order_id = o.id AND r.state = 'completed') AS refunded_out,
          COALESCE(${fullName('c')}, o.customer_alias, o.contact_name) AS customer_name,
          su.id AS seller_id, ${fullName('su')} AS seller_name, t.name AS table_name
        FROM orders o
        LEFT JOIN users c ON c.id = o.customer_id
        LEFT JOIN LATERAL (
          SELECT ts.table_id, ts.opened_by FROM table_sessions ts
          WHERE ts.order_id = o.id ORDER BY ts.opened_at DESC, ts.id DESC LIMIT 1
        ) ses ON TRUE
        LEFT JOIN tables t ON t.id = ses.table_id
        LEFT JOIN users su
          ON su.id = COALESCE(o.seller_user_id, o.created_by_user_id, ses.opened_by)
        WHERE o.store_id = ${storeId} AND o.id = ANY(${orderIds}::int[])`),
      this.read<PaymentRow>(Prisma.sql`
        SELECT p.id, p.order_id, COALESCE(p.paid_at, p.created_at) AS paid_at,
          u.id AS collector_id, ${fullName('u')} AS collector_name,
          COALESCE(spm.display_name, sys.display_name) AS method, p.amount,
          COALESCE(sys.type::text = 'cash', FALSE) AS is_cash,
          -- Only voiding the payment writes it; cancelling its order does not.
          CASE WHEN p.state = 'cancelled' AND p.gateway_response->>'cancelled_by' IS NOT NULL
            THEN p.gateway_response->>'cancelled_at' END AS voided_at
        FROM payments p
        JOIN orders o ON o.id = p.order_id
        LEFT JOIN users u ON u.id = p.collected_by_user_id
        LEFT JOIN store_payment_methods spm ON spm.id = p.store_payment_method_id
        LEFT JOIN system_payment_methods sys ON sys.id = spm.system_payment_method_id
        WHERE o.store_id = ${storeId} AND p.order_id = ANY(${orderIds}::int[])
          AND (
            p.state IN (${sqlStateList(CASH_INCOME_PAYMENT_STATES)})
            -- Cancelling a paid order leaves the money it received as
            -- 'cancelled': it keeps paid_at, or the refund points to it.
            OR (p.state = 'cancelled' AND (
              (o.state = 'cancelled' AND p.paid_at IS NOT NULL)
              -- A direct POS payment is saved without paid_at, and voiding it
              -- writes no refund: its sale in the cash register proves it came in.
              OR (o.state = 'cancelled' AND EXISTS (
                SELECT 1 FROM cash_register_movements sold
                WHERE sold.payment_id = p.id AND sold.order_id = p.order_id
                  AND sold.type::text = 'sale'
              ))
              OR EXISTS (
                SELECT 1 FROM refunds r
                WHERE r.order_id = p.order_id AND r.payment_id = p.id
                  AND r.state NOT IN ('failed', 'cancelled')
              )
            ))
          )
        ORDER BY COALESCE(p.paid_at, p.created_at), p.id`),
      // With `payment_id` the money is already in the query above. So is the
      // surplus of an online payment when it was applied to its own sale.
      this.read<ReceivableCollectionRow>(Prisma.sql`
        SELECT ar.source_id AS order_id, a.payment_date AS paid_at, a.amount,
          a.payment_method AS method, a.reference,
          u.id AS collector_id, ${fullName('u')} AS collector_name
        FROM ar_payments a
        JOIN accounts_receivable ar ON ar.id = a.accounts_receivable_id
        LEFT JOIN users u ON u.id = a.created_by
        WHERE ar.store_id = ${storeId} AND ar.source_id = ANY(${orderIds}::int[])
          AND ar.source_type IN ('credit_sale', 'order') AND a.payment_id IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM payments own
            WHERE own.order_id = ar.source_id
              AND a.reference = ${SURPLUS_ABONO_REFERENCE}::text || own.id::text
          )
        ORDER BY a.payment_date, a.id`),
      this.read<{ order_id: number; closed_at: Date }>(Prisma.sql`
        SELECT DISTINCT m.order_id, s.closed_at
        FROM cash_register_movements m
        JOIN cash_register_sessions s ON s.id = m.session_id
        WHERE m.store_id = ${storeId} AND m.order_id = ANY(${orderIds}::int[])
          AND s.closed_at IS NOT NULL`),
      this.read<{ order_id: number; at: Date; given_back: Money }>(Prisma.sql`
        SELECT r.order_id, r.created_at AS at, r.amount AS given_back
        FROM refunds r
        JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ${storeId} AND r.order_id = ANY(${orderIds}::int[])
          AND r.state NOT IN ('failed', 'cancelled') AND (${CANCELLATION_REFUND_SQL})`),
    ]);

    const sales = new Map<number, SaleContext>(
      orders.map((o) => [
        o.id,
        {
          order_id: o.id,
          order_number: o.order_number,
          created_at: o.created_at,
          state: o.state,
          grand_total: round2(num(o.grand_total)),
          sold_total: round2(num(o.grand_total) + num(o.refunded_out)),
          customer_name: o.customer_name,
          seller: o.seller_id
            ? { id: o.seller_id, name: o.seller_name ?? `Usuario #${o.seller_id}` }
            : UNKNOWN_PERSON,
          collector: null,
          paid_at: null,
          payment_methods: [],
          payments: [],
          given_back: [],
          paid_in_cash: false,
          table_name: o.table_name,
          session_closings: [],
        },
      ]),
    );
    const payments: PaymentRow[] = [
      ...salePayments,
      ...collections.map((c) => {
        // Paid with a credit the customer had: that person received no money.
        const credit = isCustomerCredit(c.method, c.reference);
        return {
          id: null,
          order_id: c.order_id,
          paid_at: c.paid_at,
          collector_id: credit ? null : c.collector_id,
          collector_name: credit ? null : c.collector_name,
          method: receivableMethod(c.method, c.reference),
          amount: c.amount,
          is_cash: c.method === 'cash',
        };
      }),
    ].sort((a, b) => (a.paid_at?.getTime() ?? 0) - (b.paid_at?.getTime() ?? 0));
    for (const p of payments) {
      const sale = sales.get(p.order_id);
      if (!sale) continue;
      sale.paid_at ??= p.paid_at;
      sale.payments.push({
        id: p.id,
        at: p.paid_at,
        amount: num(p.amount),
        method: p.method,
        is_cash: p.is_cash,
        voided_at: p.voided_at ? new Date(p.voided_at) : null,
      });
      if (p.collector_id && (!sale.collector || sale.collector.id === 0)) {
        sale.collector = {
          id: p.collector_id,
          name: p.collector_name ?? `Usuario #${p.collector_id}`,
        };
      }
      sale.collector ??= UNKNOWN_PERSON;
      if (p.method && !sale.payment_methods.includes(p.method)) {
        sale.payment_methods.push(p.method);
      }
      sale.paid_in_cash ||= p.is_cash;
    }
    for (const g of givenBack) {
      sales.get(g.order_id)?.given_back.push({ at: g.at, amount: num(g.given_back) });
    }
    for (const c of closings) sales.get(c.order_id)?.session_closings.push(c.closed_at);
    for (const r of refunds) {
      if (r.session_closed_at) {
        sales.get(r.order_id)?.session_closings.push(r.session_closed_at);
      }
    }
    return sales;
  }
}

// --------------------------------------------------------------- pure helpers

const isCustomerCredit = (method: string | null, reference: string | null): boolean =>
  !method && !!reference?.startsWith(SURPLUS_ABONO_REFERENCE);

/** Method of a Cartera collection; `null` = nobody said which. */
function receivableMethod(method: string | null, reference: string | null): string | null {
  if (isCustomerCredit(method, reference)) return cashMethodLabel('store_credit');
  return method ? cashMethodLabel(method) : null;
}

function emptyRow(): ReversalRow {
  return {
    key: '',
    kind: 'cancellation',
    scope: 'item',
    whole_order: false,
    order_id: 0,
    order_item_id: null,
    product_id: null,
    product_name: '',
    quantity: 0,
    amount: 0,
    base: 0,
    tax: 0,
    at: new Date(0),
    reason: null,
    reason_category: 'none',
    person: UNKNOWN_PERSON,
    tags: [],
    stage: null,
    delivered_at: null,
    delivered_by: null,
    food: null,
    station: null,
    unexplained: false,
    explanation: null,
    cost: null,
    refund_id: null,
    refund_method: null,
    refund_paid_by: [],
    refund_other: 0,
    refund_cash: 0,
    refund_unrecorded: 0,
    minutes_since_payment: null,
    items: [],
  };
}

function refundedItem(
  line: RefundLineRow,
  kitchen: KitchenRow | undefined,
  at: Date,
): RefundedItem {
  return {
    order_item_id: line.order_item_id,
    product_id: line.product_id,
    product_name: line.product_name,
    quantity: line.quantity,
    amount: round2(num(line.refund_amount)),
    tax: round2(num(line.tax_amount)),
    stage: stageOf(null, line.fired, kitchen, at, !!line.delivered_at, false, false),
    delivered_at: line.delivered_at ?? null,
    station: kitchen?.station ?? null,
    inventory_action: line.inventory_action ?? null,
  };
}

function explanationOf(event: EventRow): ReversalExplanation {
  const outcome = event.payload?.['outcome'] as ExplainedOutcome;
  const note = event.payload?.['note'];
  return {
    outcome: EXPLAINED_OUTCOMES.includes(outcome) ? outcome : 'other',
    note: typeof note === 'string' && note.trim() ? note.trim() : null,
    by: personOf(event, null).name,
    at: event.created_at,
  };
}

function lineTax(line: LineRow): number {
  return resolveOrderLineTaxTotal({
    quantity: line.quantity,
    weight: line.weight,
    price_unit_quantity: line.price_unit_quantity,
    tax_amount_item: line.tax_amount_item,
    order_item_taxes: line.tax_rows > 0 ? [{ tax_amount: line.tax_total }] : [],
  });
}

function personOf(
  source: {
    actor_user_id: number | null;
    actor_label: string | null;
    actor_type: string | null;
  } | null,
  reason: string | null,
): ReversalPerson {
  // The system can cancel while a person's session is open and its entry keeps
  // that person: what the system did is never put under anybody's name.
  if (isSystemReason(reason)) return SYSTEM_PERSON;
  if (!source) return UNKNOWN_PERSON;
  if (source.actor_user_id) {
    return {
      id: source.actor_user_id,
      name: source.actor_label ?? `Usuario #${source.actor_user_id}`,
    };
  }
  return source.actor_type === 'system' ? SYSTEM_PERSON : UNKNOWN_PERSON;
}

/** Reason of a whole order: its history, then its flow notes. */
function orderReason(order: CancelledOrderRow): string | null {
  if (order.event_reason) return order.event_reason;
  const notes = order.internal_notes;
  if (!notes) return null;
  try {
    const reason = JSON.parse(notes)?._flow_metadata?.cancellation_reason;
    if (typeof reason === 'string') return reason;
  } catch {
    // Not flow notes: free text, handled below.
  }
  // A cancelled hotel booking keeps its reason after its number.
  const booking = /^Reserva \S+ (?:cancelada|marcada como no-show): (.+)$/s.exec(notes);
  if (booking) return booking[1].trim();
  // Unfinished online payments leave their explanation as plain notes.
  return classifyReversalReason(notes) === 'automatic' ? notes : null;
}

/** `null` = it never had to do with the kitchen nor was handed over. */
function stageOf(
  type: string | null,
  fired: boolean,
  kitchen: KitchenRow | undefined,
  at: Date,
  delivered: boolean,
  ready: boolean,
  prepared: boolean,
): KitchenStage | null {
  if (delivered || type?.startsWith('delivered_')) return 'delivered';
  if (ready || (kitchen?.ready_at && kitchen.ready_at <= at)) return 'ready';
  const sent =
    fired || type?.startsWith('after_fire') || (!!kitchen?.fired_at && kitchen.fired_at <= at);
  if (sent) return 'sent';
  return prepared || kitchen ? 'before_send' : null;
}

/** Ingredients of the recipe or, for resold products, the cost saved in the sale. */
function costOf(line: LineRow, units: number, recipe: RecipeCost | undefined): number | null {
  if (recipe && recipe.cost > 0 && recipe.units > 0) {
    return round2((recipe.cost / recipe.units) * Math.min(units, recipe.units));
  }
  const unit = line.quantity > 0 ? num(line.stock_units) / line.quantity : 1;
  // A saved cost of 0 means nobody filled it in: it is unknown, not free.
  const cost = round2(num(line.cost_price) * unit * units);
  return cost > 0 ? cost : null;
}

function foodOf(type: string | null, stage: KitchenStage | null) {
  if (!stage || stage === 'before_send' || !type) return null;
  if (type.endsWith('_waste')) return 'lost' as const;
  return type.endsWith('_reused') || type.endsWith('_restock') ? ('returned' as const) : null;
}

/** Marks tests, automatic ones and bulk or support work, so they can be left out. */
function tagRows(rows: ReversalRow[]): void {
  const bulk = bulkRows(rows);
  for (const row of rows) {
    if (row.reason_category === 'test') row.tags.push('test');
    if (row.reason_category === 'automatic' || row.person.id === SYSTEM_PERSON.id) {
      row.tags.push('automatic');
    } else if (isSupportReason(row.reason) || bulk.has(row)) {
      row.tags.push('bulk');
    }
  }
}

/** Cancellations with the same text on many sales inside a moving window. */
function bulkRows(rows: readonly ReversalRow[]): Set<ReversalRow> {
  const byReason = new Map<string, ReversalRow[]>();
  for (const row of rows) {
    if (row.kind !== 'cancellation') continue;
    const reason = normalizeReason(row.reason);
    const list = byReason.get(reason);
    if (list) list.push(row);
    else byReason.set(reason, [row]);
  }
  const bulk = new Set<ReversalRow>();
  for (const list of byReason.values()) {
    list.sort((a, b) => a.at.getTime() - b.at.getTime());
    const perOrder = new Map<number, number>();
    let first = 0;
    let marked = 0;
    list.forEach((row, last) => {
      perOrder.set(row.order_id, (perOrder.get(row.order_id) ?? 0) + 1);
      while (row.at.getTime() - list[first].at.getTime() > BULK_WINDOW_MS) {
        const left = list[first++].order_id;
        const count = (perOrder.get(left) ?? 0) - 1;
        if (count > 0) perOrder.set(left, count);
        else perOrder.delete(left);
      }
      if (perOrder.size < BULK_MIN_SALES) return;
      for (marked = Math.max(marked, first); marked <= last; marked++) bulk.add(list[marked]);
    });
  }
  return bulk;
}

function saleFields(orderId: number, sale: SaleContext | undefined) {
  return {
    order_id: orderId,
    order_number: sale?.order_number ?? String(orderId),
    sold_at: sale?.created_at ?? null,
    order_state: sale?.state ?? null,
    order_total: sale?.sold_total ?? 0,
    customer_name: sale?.customer_name ?? null,
    table_name: sale?.table_name ?? null,
    seller_name: sale?.seller.name ?? UNKNOWN_PERSON.name,
    collector_name: sale?.collector?.name ?? null,
    payment_methods: sale?.payment_methods ?? [],
  };
}

/** «Medio de pago original» says which one it was, as in the closing. */
const refundMethodOf = (row: ReversalRow): string | null =>
  row.refund_paid_by.join(', ') || row.refund_method;

function toMovement(row: ReversalRow) {
  const { base: _base, person, ...rest } = row;
  return {
    ...rest,
    refund_method: refundMethodOf(row),
    person_id: person.id,
    person_name: person.name,
    reason_label: REVERSAL_REASON_LABELS[row.reason_category],
  };
}

function toDetail(row: ReversalRow, sale: SaleContext | undefined) {
  return { ...saleFields(row.order_id, sale), ...toMovement(row) };
}

export type ReversalDetail = ReturnType<typeof toDetail>;

function sum(rows: readonly { amount: number }[]): number {
  return round2(rows.reduce((total, r) => total + r.amount, 0));
}

function distinctOrders(rows: readonly ReversalRow[]): number {
  return new Set(rows.map((r) => r.order_id)).size;
}

function unique(ids: readonly number[]): number[] {
  return [...new Set(ids)];
}

function median(values: number[]): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n >= min ? Math.min(max, n) : fallback;
}

function groupBy(
  rows: readonly ReversalRow[],
  keyOf: (row: ReversalRow) => [key: string, label: string],
  limit = GROUPS_LIMIT,
): ReversalGroup[] {
  const groups = new Map<string, ReversalGroup>();
  for (const row of rows) {
    const [key, label] = keyOf(row);
    const group = groups.get(key) ?? { key, label, count: 0, amount: 0 };
    group.count += 1;
    group.amount += row.amount;
    groups.set(key, group);
  }
  return topGroups([...groups.values()], limit);
}

function topGroups(groups: ReversalGroup[], limit: number): ReversalGroup[] {
  return groups
    .map((g) => ({ ...g, amount: round2(g.amount) }))
    .sort((a, b) => b.amount - a.amount || b.count - a.count)
    .slice(0, limit);
}

function groupRefundedProducts(refunds: readonly ReversalRow[]): ReversalGroup[] {
  const groups = new Map<string, ReversalGroup>();
  for (const item of refunds.flatMap((r) => r.items)) {
    const key = String(item.product_id ?? item.product_name);
    const group = groups.get(key) ?? { key, label: item.product_name, count: 0, amount: 0 };
    group.count += item.quantity;
    group.amount += item.amount;
    groups.set(key, group);
  }
  return topGroups([...groups.values()], TOP_LIMIT);
}

function reasonGroup(row: ReversalRow): [string, string] {
  return [row.reason_category, REVERSAL_REASON_LABELS[row.reason_category]];
}

function personGroup(row: ReversalRow): [string, string] {
  return [String(row.person.id), row.person.name];
}

function sellerGroup(sale: SaleContext | undefined): [string, string] {
  const seller = sale?.seller ?? UNKNOWN_PERSON;
  return [String(seller.id), seller.name];
}

function hourGroup(at: Date, tz: string): [string, string] {
  const hour = String(localCivil(at, tz).hour).padStart(2, '0');
  return [hour, `${hour}:00`];
}
