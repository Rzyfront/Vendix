import { createHash } from 'crypto';
import { computeCashCollected } from '../../analytics/analytics-metrics.contract';
import type { QuickCloseAction } from '../dto/quick-close.dto';
import { stopPaymentLines, type StopPaymentBreakdown } from './stop-payment-breakdown';

/**
 * QUI-1376 — pure rules of the quick close (no Prisma, no writes). The settle
 * rules stay in `RouteFlowService.prepareSettle`; here live only the value of
 * what was not delivered, the row/summary shapes and the preview token.
 */

export const QUICK_CLOSE_RELEASE_REASON =
  'Cierre rápido: no se entregó, queda para otra ruta';
export const QUICK_CLOSE_REJECT_REASON = 'Cierre rápido: el cliente la rechazó';

export const toCents = (value: unknown): number =>
  Math.round((Number(value) || 0) * 100);
export const fromCents = (cents: number): number => cents / 100;

export interface ReturnableLine {
  dispatched_quantity: number;
  unit_price?: unknown;
  discount_amount?: unknown;
  tax_amount?: unknown;
  total_price?: unknown;
}

/** Total of a remisión line (legacy rows without `total_price` are derived). */
export function noteLineTotal(line: ReturnableLine): number {
  if (line.total_price != null) return Number(line.total_price);
  return (
    Number(line.unit_price ?? 0) * Number(line.dispatched_quantity) -
    Number(line.discount_amount ?? 0) +
    Number(line.tax_amount ?? 0)
  );
}

/**
 * Value of `quantity` undelivered units of a line, in cents. Integer-cents
 * formula shared with the partial-delivery editor
 * (`round(cents(total) × qty / dispatched)`): any other operation order
 * diverges at half-cent boundaries and the exact-collection check 400s.
 */
export function undeliveredLineCents(
  line: ReturnableLine,
  quantity: number,
): number {
  const dispatched = Number(line.dispatched_quantity);
  if (!(dispatched > 0) || !(quantity > 0)) return 0;
  return Math.round((toCents(noteLineTotal(line)) * quantity) / dispatched);
}

interface UnitsLine {
  product_id: number;
  product_variant_id?: number | null;
  unit_price?: unknown;
  dispatched_quantity: number;
}

/**
 * Units each remisión line sent back in its customer return. The return keeps
 * no reference to the original line, so units go to the lines of the same
 * product, variant and price, in order, up to what each one dispatched.
 */
export function returnedUnitsByLine(
  lines: ReadonlyArray<UnitsLine & { id: number }>,
  returned: ReadonlyArray<UnitsLine>,
): Map<number, number> {
  const back = new Map<number, number>();
  for (const ret of returned) {
    let left = Number(ret.dispatched_quantity);
    for (const line of lines) {
      if (left <= 0) break;
      const same =
        line.product_id === ret.product_id &&
        (line.product_variant_id ?? null) === (ret.product_variant_id ?? null) &&
        toCents(line.unit_price) === toCents(ret.unit_price);
      if (!same) continue;
      const used = back.get(line.id) ?? 0;
      const take = Math.min(left, Number(line.dispatched_quantity) - used);
      if (take <= 0) continue;
      back.set(line.id, used + take);
      left -= take;
    }
  }
  return back;
}

/** Balance of an order after one more stop of the same route is collected. */
export function nextOrderBalance(
  balance: number,
  settle: {
    /** Value written off because it was not delivered (already capped). */
    written_off: number;
    collected: number;
    /** What the customer withheld settles the order too, cash or credit sale. */
    withholding: number;
  },
): number {
  const cents =
    toCents(balance) -
    toCents(settle.written_off) -
    toCents(settle.collected) -
    toCents(settle.withholding);
  return fromCents(Math.max(cents, 0));
}

/**
 * Money to give back for what the remisiones of ONE order returned, one figure
 * per line. What returned pays first what the order still owes; only the rest
 * was already paid by the customer.
 */
export function refundOfReturned(
  lines: ReadonlyArray<{
    returned: number;
    /** Part already taken off the order balance when it was registered. */
    written_off: number;
  }>,
  /** Balance of the order once the route is collected, without write-offs. */
  still_owed: number,
): number[] {
  const own = lines.map((l) =>
    Math.max(toCents(l.returned) - toCents(l.written_off), 0),
  );
  let left = Math.max(
    own.reduce((a, cents) => a + cents, 0) - Math.max(toCents(still_owed), 0),
    0,
  );
  return own.map((cents) => {
    const refund = Math.min(cents, left);
    left -= refund;
    return fromCents(refund);
  });
}

/**
 * Datáfono still to be charged for each remisión of ONE order, given what came
 * back. The pending payment of the order keeps its full value, so
 * `undiscounted` is the part of it that nobody must charge.
 */
export function cardDueAfterReturns(
  lines: ReadonlyArray<{
    /** Pending on the datáfono for this remisión before returns (0: none). */
    due: number;
    returned: number;
    /** Part of `returned` the customer had already paid. */
    refund: number;
  }>,
  /** Datáfono payment pending on the whole order. */
  order_due: number,
): Array<{
  due: number;
  undiscounted: number;
  /** Part of the remisión an advance of the order already covers. */
  covered: number;
}> {
  let pending = Math.max(toCents(order_due), 0);
  const undiscounted = lines.map((l) => {
    const cents = Math.min(
      Math.max(toCents(l.returned) - toCents(l.refund), 0),
      pending,
    );
    pending -= cents;
    return cents;
  });
  return lines.map((l, i) => {
    const delivered = Math.max(toCents(l.due) - undiscounted[i], 0);
    const cents = Math.min(delivered, pending);
    pending -= cents;
    return {
      due: fromCents(cents),
      undiscounted: fromCents(undiscounted[i]),
      covered: fromCents(delivered - cents),
    };
  });
}

export interface QuickCloseItemRow {
  id: number;
  name: string;
  sku: string | null;
  dispatched_quantity: number;
  undelivered_quantity: number;
  delivered_quantity: number;
  /** Line value, and the part of it that comes back. */
  total: number;
  undelivered_amount: number;
  /** Serials of the line; missing when it has none. */
  serials?: Array<{ id: number; serial_number: string }>;
}

export interface QuickCloseRow {
  stop_id: number;
  stop_sequence: number;
  /** `registered`: settled before by the detailed path; read-only here. */
  source: 'registered' | 'quick';
  action: QuickCloseAction;
  dispatch_note_id: number;
  dispatch_number: string;
  order_number: string | null;
  customer_name: string;
  grand_total: number;
  /** Value of what was delivered. */
  delivered_amount: number;
  undelivered_amount: number;
  /** Paid before the route (advance or whole order). */
  already_paid: number;
  /** Money collected by the driver on this stop. */
  collected_amount: number;
  /** Installments credit: the most that can be collected. */
  max_collected: number;
  withholding_amount: number;
  payment_method: string;
  /** Collected with several methods in the detailed path (`mixed`). */
  payment_breakdown?: StopPaymentBreakdown;
  is_prepaid: boolean;
  is_installments: boolean;
  needs_withholding: boolean;
  /** To charge with the datáfono for what was delivered; not a route collection. */
  card_due_amount: number;
  /** Value that came back and the pending datáfono payment still includes. */
  card_undiscounted: number;
  /** Money to give back: the customer had paid what came back to stock. */
  refund_due: number;
  /** Credit sale: value that came back and the customer's debt still includes. */
  credit_undiscounted: number;
  items: QuickCloseItemRow[];
  /** Why this remisión cannot be closed as chosen. */
  error: string | null;
}

export interface QuickCloseSummary {
  stops_count: number;
  delivered_count: number;
  removed_count: number;
  items_delivered: number;
  /** Units that go back to stock; those left for another route do not. */
  items_returned: number;
  delivered_amount: number;
  already_paid: number;
  withholding_total: number;
  refund_due_total: number;
  expected_total: number;
  expected_cash: number;
  by_method: Array<{ method: string; amount: number; stops: number }>;
  errors_count: number;
}

const isCollectable = (row: QuickCloseRow) =>
  row.action === 'deliver' && !row.is_prepaid;

export function summarizeQuickClose(rows: QuickCloseRow[]): QuickCloseSummary {
  const delivered = rows.filter((r) => r.action === 'deliver');
  const sum = (list: QuickCloseRow[], pick: (r: QuickCloseRow) => number) =>
    fromCents(list.reduce((acc, r) => acc + toCents(pick(r)), 0));
  const units = (pick: (i: QuickCloseItemRow) => number, list = rows) =>
    list.reduce((a, r) => a + r.items.reduce((b, i) => b + pick(i), 0), 0);

  const methods = new Map<string, { cents: number; stops: number }>();
  for (const row of rows.filter(isCollectable)) {
    for (const line of stopPaymentLines(row)) {
      const method = line.method ?? row.payment_method;
      const cur = methods.get(method) ?? { cents: 0, stops: 0 };
      cur.cents += toCents(line.amount);
      cur.stops += 1;
      methods.set(method, cur);
    }
  }

  return {
    stops_count: rows.length,
    delivered_count: delivered.length,
    removed_count: rows.length - delivered.length,
    items_delivered: units((i) => i.delivered_quantity, delivered),
    items_returned:
      units((i) => i.undelivered_quantity, delivered) +
      units(
        (i) => i.dispatched_quantity,
        rows.filter((r) => r.action === 'reject'),
      ),
    delivered_amount: sum(delivered, (r) => r.delivered_amount),
    already_paid: sum(delivered, (r) => r.already_paid),
    withholding_total: sum(delivered, (r) => r.withholding_amount),
    refund_due_total: sum(rows, (r) => r.refund_due),
    expected_total: sum(rows.filter(isCollectable), (r) => r.collected_amount),
    // Same function `close()` uses for `cash_variance`.
    expected_cash: fromCents(
      toCents(
        computeCashCollected(
          rows.filter(isCollectable).map((r) => ({
            is_prepaid: false,
            payment_method: r.payment_method,
            collected_amount: r.collected_amount,
            payment_breakdown: r.payment_breakdown,
          })),
        ),
      ),
    ),
    by_method: [...methods.entries()].map(([method, m]) => ({
      method,
      amount: fromCents(m.cents),
      stops: m.stops,
    })),
    errors_count: rows.filter((r) => r.error).length,
  };
}

/**
 * Fingerprint of everything the user saw. Confirming recomputes it: any change
 * in between (a stop settled on another device, an online payment, a new stop)
 * gives another token and nothing is written.
 */
export function quickCloseToken(
  route: { id: number; status: string },
  rows: QuickCloseRow[],
): string {
  return createHash('sha256')
    .update(JSON.stringify([route.id, route.status, rows]))
    .digest('hex');
}

/**
 * Cash the driver hands in, given the TOTAL received. Transfers and cards are
 * not in the drawer, so any difference is a cash difference (what
 * `cash_variance` measures). `null`: the shortage exceeds the expected cash.
 */
export function declaredCashFromReceived(
  received_total: number,
  summary: Pick<QuickCloseSummary, 'expected_total' | 'expected_cash'>,
): { declared_cash: number; difference: number } | null {
  const difference = toCents(received_total) - toCents(summary.expected_total);
  const declared = toCents(summary.expected_cash) + difference;
  if (declared < 0) return null;
  return {
    declared_cash: fromCents(declared),
    difference: fromCents(difference),
  };
}
