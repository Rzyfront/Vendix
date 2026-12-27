import type {
  DeliveryState,
  ExplainedOutcome,
  ReversalRow,
  SaleContext,
} from '../../analytics/services/sale-reversals/sale-reversals.types';
import {
  deliveryStateOf,
  EXPLAINED_OUTCOME_LABELS,
  FOOD_OUTCOME_LABELS,
  STAGE_STATE_LABELS,
} from '../../analytics/services/sale-reversals/sale-reversals.types';
import { refundActionLabel } from '../../analytics/services/sale-reversals/reversal-outcome.util';
import { CANCELLATION_SPREAD_MS } from '../../analytics/services/sale-reversals/cash-session-attribution';
import { isMeaninglessReason } from '../../analytics/utils/reversal-reason.util';
import type { CashCloseReversals } from './interfaces/cash-session-close-report.interface';

/** Orders printed one by one; the rest is «y N más» and stays in the totals. */
export const CLOSE_REVERSALS_ROWS = 15;
const REASON_MAX = 60;

export type ReversalKind = ReversalRow['kind'];

export interface SessionReversalItem {
  key: string;
  name: string;
  quantity: number;
  amount: number;
  tax: number;
  delivery_state: DeliveryState | null;
  state_label: string | null;
  station: string | null;
  delivered_at: Date | null;
  outcome_label: string | null;
  unexplained: boolean;
  explanation: {
    outcome: ExplainedOutcome;
    label: string;
    note: string | null;
    by: string;
    at: Date;
  } | null;
}

/** One line of the list: an order cancelled, or a refund. */
export interface SessionReversalGroup {
  key: string;
  kind: ReversalKind;
  order_id: number;
  order_number: string;
  at: Date;
  customer_name: string | null;
  table_name: string | null;
  amount: number;
  tax: number;
  reasons: string[];
  people: string[];
  /** Who collected the sale; `null` = it was never collected. */
  collector_name: string | null;
  refund_methods: string[];
  unexplained: number;
  items: SessionReversalItem[];
}

const cents = (value: number): number => Math.round(value * 100);
const total = (values: readonly number[]): number =>
  values.reduce((sum, value) => sum + cents(value), 0) / 100;
const distinct = <T>(values: readonly (T | null | undefined)[]): T[] => [
  ...new Set(values.filter((v): v is T => v !== null && v !== undefined && v !== '')),
];

const reasonText = (row: ReversalRow): string | null => {
  const reason = row.reason?.replace(/\s+/g, ' ').trim();
  return reason && !isMeaninglessReason(reason) ? reason : null;
};

export function countOrders(rows: readonly ReversalRow[]): number {
  return new Set(rows.map((r) => r.order_id)).size;
}

/**
 * The most the sale held at once, in cents: a payment voided and collected again
 * is the same money, not twice as much.
 */
function mostHeld(payments: SaleContext['payments'], until: number): number {
  const moves = payments.flatMap(({ at, amount, voided_at }) => {
    if (at === null || at.getTime() > until) return [];
    const entered = { at: at.getTime(), value: cents(amount) };
    return voided_at
      ? [entered, { at: voided_at.getTime(), value: -cents(amount) }]
      : [entered];
  });
  // Same instant: what goes out first, so its replacement does not pile up.
  moves.sort((a, b) => a.at - b.at || a.value - b.value);
  let held = 0;
  let most = 0;
  for (const move of moves) {
    held += move.value;
    most = Math.max(most, held);
  }
  return most;
}

/** Cents the sale had received, and had not given back, when it was cancelled. */
function heldBefore(
  rows: readonly ReversalRow[],
  sale: SaleContext | undefined,
): { held: number; given_back: number } {
  const last = Math.max(...rows.map((r) => r.at.getTime()));
  const paid = mostHeld(sale?.payments ?? [], last);
  // An earlier cancellation gave it back; this one's own refund does not count.
  const given_back = (sale?.given_back ?? [])
    .filter((g) => g.at.getTime() < last - CANCELLATION_SPREAD_MS)
    .reduce((sum, g) => sum + cents(g.amount), 0);
  return { held: Math.max(paid - given_back, 0), given_back };
}

/** Groups the rows: a cancelled order with its products, or one refund. */
export function groupReversals(
  rows: readonly ReversalRow[],
  sales: ReadonlyMap<number, SaleContext>,
  /** Method each order's cancellation was paid back with, from the session. */
  cancellation_methods: ReadonlyMap<number, string[]> = new Map(),
): SessionReversalGroup[] {
  const groups = new Map<string, ReversalRow[]>();
  for (const row of rows) {
    const key = row.kind === 'refund' ? row.key : `cancelled:${row.order_id}`;
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return [...groups].map(([key, list]) => {
    const [first] = list;
    const sale = sales.get(first.order_id);
    const { held, given_back } = heldBefore(list, sale);
    // Reactivated and cancelled again without collecting it again.
    const uncollected = first.kind === 'cancellation' && given_back > 0 && held === 0;
    return {
      key,
      kind: first.kind,
      order_id: first.order_id,
      order_number: sale?.order_number ?? String(first.order_id),
      at: first.at,
      customer_name: sale?.customer_name ?? null,
      table_name: sale?.table_name ?? null,
      amount: total(list.map((r) => r.amount)),
      tax: total(list.map((r) => r.tax)),
      reasons: distinct(list.map(reasonText)),
      people: distinct(list.map((r) => r.person.name)),
      collector_name: uncollected ? null : (sale?.collector?.name ?? null),
      refund_methods:
        first.kind === 'refund'
          ? distinct(
              list.flatMap((r) => (r.refund_paid_by.length ? r.refund_paid_by : [r.refund_method])),
            )
          : (cancellation_methods.get(first.order_id) ?? []),
      unexplained: list.filter((r) => r.unexplained).length,
      items: list.flatMap(itemsOf),
    };
  });
}

function itemsOf(row: ReversalRow): SessionReversalItem[] {
  if (row.kind === 'refund') {
    return row.items.map((item) => ({
      key: `${row.key}:${item.order_item_id}`,
      name: item.product_name,
      quantity: item.quantity,
      amount: item.amount,
      tax: item.tax,
      delivery_state: deliveryStateOf(item.stage),
      state_label: item.stage && STAGE_STATE_LABELS[item.stage],
      station: item.station,
      delivered_at: item.delivered_at,
      outcome_label: refundActionLabel(item.inventory_action),
      unexplained: false,
      explanation: null,
    }));
  }
  return [
    {
      key: row.key,
      name: row.product_name,
      quantity: row.quantity,
      amount: row.amount,
      tax: row.tax,
      delivery_state: deliveryStateOf(row.stage),
      state_label: row.stage && STAGE_STATE_LABELS[row.stage],
      station: row.station,
      delivered_at: row.delivered_at,
      // «Sin explicación» goes apart, in `unexplained`.
      outcome_label: row.food && FOOD_OUTCOME_LABELS[row.food],
      unexplained: row.unexplained,
      explanation: row.explanation && {
        ...row.explanation,
        label: EXPLAINED_OUTCOME_LABELS[row.explanation.outcome],
      },
    },
  ];
}

/**
 * Value of the cancellations nobody had paid for: that money never came in, so
 * it is not missing from the cash register.
 */
export function neverEntered(
  cancellations: readonly ReversalRow[],
  sales: ReadonlyMap<number, SaleContext>,
): number {
  const byOrder = new Map<number, ReversalRow[]>();
  for (const row of cancellations) {
    byOrder.set(row.order_id, [...(byOrder.get(row.order_id) ?? []), row]);
  }
  let result = 0;
  for (const [order_id, rows] of byOrder) {
    const value = rows.reduce((sum, r) => sum + cents(r.amount), 0);
    const sale = sales.get(order_id);
    const { held } = heldBefore(rows, sale);
    // What the rest of the order still costs was paid by that same money.
    const kept = rows.some((r) => r.whole_order) ? 0 : cents(sale?.grand_total ?? 0);
    result += value - Math.min(Math.max(held - kept, 0), Math.max(value, 0));
  }
  return result / 100;
}

/** A refund or cancellation movement of the session, as the cash count read it. */
export interface MoneyOutMovement {
  order_id: number | null;
  reference: string | null;
  amount: number;
  is_cash: boolean;
}

/**
 * Money given back for the orders of the list, and only for them. A voided
 * payment leaves its sale alive, so it counts only when it was the way of paying
 * back an order that was cancelled. What went out by other methods comes from the
 * refunds, because the store may not record non-cash movements.
 */
export function moneyOut(
  movements: readonly MoneyOutMovement[],
  cancellations: readonly ReversalRow[],
  refunds: readonly ReversalRow[],
): { cash_out: number; other_out: number } {
  const cancelled = new Set(cancellations.map((r) => r.order_id));
  const whole = new Set(cancellations.filter((r) => r.whole_order).map((r) => r.order_id));
  const refunded = new Set(refunds.map((r) => r.order_id));
  const refundOrder = new Map(refunds.map((r) => [`refund:${r.refund_id}`, r.order_id]));

  let cash_out = 0;
  let other_out = 0;
  for (const m of movements) {
    const reference = m.reference ?? '';
    const order_id = refundOrder.get(reference) ?? m.order_id;
    // Old cancellations were saved without their order.
    const listed =
      order_id === null
        ? reference.startsWith('Cancelación orden')
        : reference.startsWith('refund:')
          ? refundOrder.has(reference)
          : reference.startsWith('payment_cancelled')
            ? whole.has(order_id) && !refunded.has(order_id)
            : cancelled.has(order_id) || refunded.has(order_id);
    if (!listed) continue;
    const value = cents(m.amount);
    if (m.is_cash) {
      cash_out += value;
    } else if (order_id === null || !refunded.has(order_id)) {
      other_out += value;
    }
  }
  for (const refund of refunds) other_out += cents(refund.refund_other);
  return { cash_out: cash_out / 100, other_out: other_out / 100 };
}

/**
 * Block of the closing report. Without cancellations or refunds it says 0,
 * or that it could not be confirmed (`uncertain`): the section is never missing.
 */
export function buildCloseReversals(
  data: {
    rows: readonly ReversalRow[];
    sales: ReadonlyMap<number, SaleContext>;
    unassigned?: number;
    to_return?: number;
    cash_due?: number;
    uncertain?: ReversalKind[];
    refunds_elsewhere?: number;
  },
  movements: readonly MoneyOutMovement[],
  show_detail: boolean,
): CashCloseReversals {
  const unassigned = data.unassigned ?? 0;
  const to_return = data.to_return ?? 0;
  const uncertain = data.uncertain ?? [];
  const cancellations = data.rows.filter((r) => r.kind === 'cancellation');
  const refunds = data.rows.filter((r) => r.kind === 'refund');
  const unexplained = cancellations.filter((r) => r.unexplained);
  const groups = groupReversals([...cancellations, ...refunds], data.sales);
  // What needs a look goes first, so «y N más» never hides it.
  const ordered = [
    ...groups.filter((g) => g.unexplained > 0),
    ...groups.filter((g) => g.unexplained === 0),
  ];
  const refunded = new Set(refunds.map((r) => r.order_id));
  return {
    cancellations: {
      count: countOrders(cancellations),
      total: total(cancellations.map((r) => r.amount)),
      tax: total(cancellations.map((r) => r.tax)),
    },
    refunds: {
      count: refunds.length,
      total: total(refunds.map((r) => r.amount)),
      tax: total(refunds.map((r) => r.tax)),
    },
    money: {
      ...moneyOut(movements, cancellations, refunds),
      never_entered: neverEntered(cancellations, data.sales),
      unrecorded_cash: total(refunds.map((r) => r.refund_unrecorded)),
      to_return,
      cash_due: data.cash_due ?? 0,
    },
    // Refunded first and then cancelled adds nothing: there is nothing to repeat.
    in_both: countOrders(
      cancellations.filter((r) => r.whole_order && r.amount !== 0 && refunded.has(r.order_id)),
    ),
    unexplained: {
      count: unexplained.length,
      total: total(unexplained.map((r) => r.amount)),
    },
    unassigned,
    ...(uncertain.length ? { uncertain } : {}),
    ...(data.refunds_elsewhere && uncertain.includes('refund')
      ? { refunds_elsewhere: data.refunds_elsewhere }
      : {}),
    show_detail,
    rows: ordered.slice(0, CLOSE_REVERSALS_ROWS).map((g) => ({
      kind: g.kind,
      order_id: g.order_id,
      order_number: g.order_number,
      at: g.at.toISOString(),
      total: g.amount,
      reason: shorten(g.reasons.join(', ')) || null,
      unexplained: g.unexplained,
    })),
    more: Math.max(0, ordered.length - CLOSE_REVERSALS_ROWS),
  };
}

const shorten = (text: string): string =>
  text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1).trimEnd()}…` : text;
