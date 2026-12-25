/**
 * Pure calculation helpers for dispatch route stops.
 *
 * These functions mirror the stop-building and total-aggregation semantics that
 * `DispatchRoutesService.create()` performs inline, extracted as PURE functions
 * (no Prisma, no services, plain data in/out) so they can be reused and unit
 * tested without a database. The shapes intentionally match what `create()`
 * persists today.
 */

/** Minimal invoice shape needed to resolve prepaid status (legacy fallback). */
export interface RouteStopInvoiceInput {
  payment_date?: Date | string | null;
}

/**
 * Minimal order shape used to resolve the CURRENT payment status of a regular
 * order linked to the dispatch note. `remaining_balance` arrives as a Prisma
 * Decimal / string / number — always coerce with `Number()`.
 */
export interface RouteStopOrderInput {
  remaining_balance?: number | string | null;
}

/** Minimal dispatch-note shape consumed by the calculators. */
export interface RouteStopNoteInput {
  id: number;
  /** Decimal/string/number grand total of the dispatch note. */
  grand_total?: number | string | null;
  /**
   * Explicit collection flag declared by the dispatch note. When present it is
   * authoritative; when null/undefined the legacy invoice.payment_date fallback
   * is used.
   */
  needs_collection?: boolean | null;
  invoice?: RouteStopInvoiceInput | null;
  /**
   * Linked regular order. When present, its CURRENT `remaining_balance` (saldado
   * dentro de la tolerancia de un centavo) marca la remisión como prepagada.
   * Used by `resolveIsPrepaid` so the prepaid status is DERIVED from the live
   * payment state on read instead of being frozen at stop-creation time — y por
   * eso pesa MÁS que el `needs_collection` congelado de la remisión.
   */
  order?: RouteStopOrderInput | null;
  /** Several remisiones of one order share its balance (QUI-1376). */
  order_id?: number | null;
}

/** Per-stop sequence/flag input (mirrors CreateDispatchRouteStopDto subset). */
export interface RouteStopSequenceInput {
  dispatch_note_id: number;
  stop_sequence?: number | null;
  is_extra_route?: boolean | null;
}

/**
 * The stop-data object shape produced for `dispatch_route_stops.create`.
 * Matches the object literal built inside `DispatchRoutesService.create()`.
 */
export interface RouteStopData {
  dispatch_note_id: number;
  stop_sequence: number;
  is_extra_route: boolean;
  is_prepaid: boolean;
  collected_amount: number;
  anticipo_amount: number;
  change_amount: number;
  withholding_amount: number;
  credit_amount: number;
  notes: string | null;
}

/** A stop already on the route, for {@link computeRouteTotals}. */
export interface PersistedRouteStop {
  dispatch_note_id: number;
  is_prepaid: boolean;
  status?: string | null;
  result?: string | null;
  collected_amount?: unknown;
  anticipo_amount?: unknown;
  withholding_amount?: unknown;
  partial_collection_mode?: string | null;
  undelivered_amount?: unknown;
}

/** Columns of a stop that {@link computeRouteTotals} reads. */
export const ROUTE_TOTALS_STOP_SELECT = {
  dispatch_note_id: true,
  stop_sequence: true,
  is_prepaid: true,
  status: true,
  result: true,
  collected_amount: true,
  anticipo_amount: true,
  withholding_amount: true,
  partial_collection_mode: true,
  undelivered_amount: true,
} as const;

/** Aggregated route totals derived from the resolved stops. */
export interface RouteTotals {
  total_to_collect: number;
  total_prepaid: number;
}

/**
 * Minimal persisted stop shape consumed by the reconciliation calculator.
 * Mirrors the columns persisted on `dispatch_route_stops` plus the linked
 * note's `grand_total`. Decimals arrive as Decimal/string/number — always
 * normalize with `Number()`.
 */
export interface ReconciliationStopInput {
  stop_sequence: number;
  dispatch_note_id: number | null;
  is_prepaid: boolean;
  /** Persisted result of the stop (null while pending). */
  result: 'delivered' | 'partial' | 'rejected' | 'released' | null;
  collected_amount?: number | string | null;
  anticipo_amount?: number | string | null;
  /** Grand total of the linked dispatch note (the COD amount to collect). */
  dispatch_note_grand_total?: number | string | null;
  /** QUI-1127 — partial stops only: what the driver chose to collect. */
  partial_collection_mode?: 'full' | 'delivered_only' | null;
  /** QUI-1127 — value of the undelivered lines of a partial stop. */
  undelivered_amount?: number | string | null;
  withholding_amount?: number | string | null;
  /** Live balance of the linked order (what it still owes now). */
  order_remaining_balance?: number | string | null;
  order_id?: number | null;
}

/** Persisted route totals reused verbatim when the route is already closed. */
export interface ReconciliationPersistedTotals {
  total_collected?: number | string | null;
  cash_variance?: number | string | null;
}

/** Per-stop reconciliation row exposed on the route response payload. */
export interface ReconciliationStop {
  stop_sequence: number;
  dispatch_note_id: number | null;
  is_prepaid: boolean;
  /** Amount expected to be collected for this stop (0 when prepaid). */
  expected: number;
  /** Amount actually collected (collected_amount + anticipo_amount). */
  collected: number;
  result: 'delivered' | 'partial' | 'rejected' | 'released' | null;
  /** True once the stop reached a terminal result (settled or released). */
  settled: boolean;
}

/** Structured reconciliation summary for a dispatch route. */
export interface RouteReconciliation {
  /** Money the driver must bring (see `deriveExpectedCollection`). */
  total_to_collect: number;
  /** Sum of collected_amount + anticipo_amount for NON-prepaid stops. */
  total_collected: number;
  /** Sum of grand_total for prepaid stops. */
  total_prepaid: number;
  /** collected - to_collect (negative = faltante, positive = sobrante). */
  variance: number;
  /** Outstanding COD amount on non-prepaid stops not yet settled. */
  pending_collection: number;
  /** Whether `variance` was sourced from the persisted close totals. */
  is_closed: boolean;
  /** Per-stop breakdown. */
  by_stop: ReconciliationStop[];
}

/**
 * Terminal stop results: the stop is considered settled/closed.
 *
 * `partial` (QUI-1127) es la entrega parcial: la parada recibió mercancía, se
 * recaudó según `partial_collection_mode` y lo no entregado generó una
 * devolución. Las paradas `partial` históricas (anteriores a QUI-1127) siguen
 * siendo terminales con `undelivered_amount = 0`.
 */
const SETTLED_RESULTS: ReadonlySet<string> = new Set([
  'delivered',
  'partial',
  'rejected',
  'released',
]);

/** The remisión was not delivered: it neither collects nor counts as prepaid. */
const isUndeliveredResult = (result?: string | null): boolean =>
  result === 'rejected' || result === 'released';

/**
 * Money a stop is expected to bring, from its note total.
 *
 * - A rejected or released stop was not delivered: it expects nothing.
 * - A PARTIAL stop whose collection mode is `delivered_only` expects
 *   `grand_total - undelivered_amount` (never negative); any other stop, the
 *   whole `grand_total`.
 * - With the live order balance, what was paid BEFORE the route is not
 *   expected again: never more than what the stop settled plus what the order
 *   still owes.
 * - What the customer withheld is not money the driver brings.
 */
export function deriveExpectedCollection(stop: {
  grand_total?: number | string | null;
  result?: string | null;
  partial_collection_mode?: string | null;
  undelivered_amount?: number | string | null;
  /** `orders.remaining_balance` now; absent = unknown. */
  order_remaining_balance?: number | string | null;
  collected_amount?: number | string | null;
  anticipo_amount?: number | string | null;
  withholding_amount?: number | string | null;
}): number {
  if (isUndeliveredResult(stop.result)) return 0;
  const cents = (value: number | string | null | undefined) =>
    Math.round(Number(value || 0) * 100);
  const withheld = cents(stop.withholding_amount);
  let owed = cents(stop.grand_total);
  if (
    stop.result === 'partial' &&
    stop.partial_collection_mode === 'delivered_only'
  ) {
    owed -= cents(stop.undelivered_amount);
  }
  if (stop.order_remaining_balance != null) {
    owed = Math.min(
      owed,
      cents(stop.collected_amount) +
        cents(stop.anticipo_amount) +
        withheld +
        Math.max(cents(stop.order_remaining_balance), 0),
    );
  }
  return Math.max(owed - withheld, 0) / 100;
}

/**
 * {@link deriveExpectedCollection} of every stop of ONE route (0 for the
 * prepaid ones). The balance belongs to the order, not to the remisión: several
 * stops of one order share it, so an advance is discounted once and the same
 * balance is never expected twice. Settled stops take their part first.
 */
export function deriveRouteExpected(
  stops: ReadonlyArray<
    Parameters<typeof deriveExpectedCollection>[0] & {
      is_prepaid: boolean;
      order_id?: number | null;
    }
  >,
): number[] {
  const left = new Map<number, number>();
  const expected = stops.map(() => 0);
  const isSettled = (i: number) => stops[i].result != null;
  const order = stops.map((_, i) => i).filter((i) => !stops[i].is_prepaid);
  for (const i of [...order.filter(isSettled), ...order.filter((i) => !isSettled(i))]) {
    const stop = stops[i];
    if (stop.order_id == null || stop.order_remaining_balance == null) {
      expected[i] = deriveExpectedCollection(stop);
      continue;
    }
    const available =
      left.get(stop.order_id) ?? Math.max(Number(stop.order_remaining_balance), 0);
    expected[i] = deriveExpectedCollection({
      ...stop,
      order_remaining_balance: available,
    });
    const from_balance = Math.max(
      expected[i] - Number(stop.collected_amount || 0) - Number(stop.anticipo_amount || 0),
      0,
    );
    left.set(stop.order_id, Math.round((available - from_balance) * 100) / 100);
  }
  return expected;
}

/**
 * Build the structured reconciliation summary for a route.
 *
 * Pure function: persisted stops in, plain summary out. Reuses the COD rule
 * (`is_prepaid` excludes a stop from collection) consistently with
 * `computeRouteTotals` / `resolveIsPrepaid` so projection and persistence agree.
 *
 * - `expected`/`total_to_collect`: {@link deriveRouteExpected}.
 * - `collected`/`total_collected` mirror `close()`'s definition
 *   (collected_amount + anticipo_amount) for non-prepaid stops.
 * - For a CLOSED route, `total_collected` and `variance` are taken from the
 *   persisted close totals when available; otherwise they are projected.
 * - `pending_collection` is the expected amount of non-prepaid stops that have
 *   not reached a terminal result yet.
 */
export function buildRouteReconciliation(
  stops: ReconciliationStopInput[],
  options: {
    is_closed: boolean;
    persisted?: ReconciliationPersistedTotals | null;
  },
): RouteReconciliation {
  const expected = deriveRouteExpected(
    stops.map((stop) => ({ ...stop, grand_total: stop.dispatch_note_grand_total })),
  );
  const by_stop: ReconciliationStop[] = stops.map((stop, i) => {
    const collected =
      Number(stop.collected_amount || 0) + Number(stop.anticipo_amount || 0);
    return {
      stop_sequence: stop.stop_sequence,
      dispatch_note_id: stop.dispatch_note_id,
      is_prepaid: stop.is_prepaid,
      expected: expected[i],
      collected,
      result: stop.result,
      settled: stop.result != null && SETTLED_RESULTS.has(stop.result),
    };
  });

  const nonPrepaid = by_stop.filter((s) => !s.is_prepaid);

  const total_to_collect = nonPrepaid.reduce((sum, s) => sum + s.expected, 0);
  const total_prepaid = stops
    .filter((s) => s.is_prepaid && !isUndeliveredResult(s.result))
    .reduce((sum, s) => sum + Number(s.dispatch_note_grand_total || 0), 0);

  const projected_collected = nonPrepaid.reduce(
    (sum, s) => sum + s.collected,
    0,
  );

  const pending_collection = nonPrepaid
    .filter((s) => !s.settled)
    .reduce((sum, s) => sum + Math.max(0, s.expected - s.collected), 0);

  const hasPersisted =
    options.is_closed && options.persisted != null;

  const total_collected = hasPersisted
    ? Number(options.persisted?.total_collected ?? projected_collected)
    : projected_collected;

  const variance =
    hasPersisted && options.persisted?.cash_variance != null
      ? Number(options.persisted.cash_variance)
      : total_collected - total_to_collect;

  return {
    total_to_collect,
    total_collected,
    total_prepaid,
    variance,
    pending_collection,
    is_closed: options.is_closed,
    by_stop,
  };
}

/**
 * Saldo por debajo del cual una orden se considera SALDADA.
 *
 * No es un umbral nuevo: es exactamente el que `OrderFlowService` ya usa para
 * decidir `balanceZero` / `is_fully_paid` (`remaining_balance <= 0.01`) al
 * llevar una orden a `finished`. La ruta DEBE compartirlo: si contabilidad da
 * la orden por saldada y la planilla exige el centavo restante, el repartidor
 * recauda dinero que ya está en caja.
 */
const PAID_BALANCE_TOLERANCE = 0.01;

/**
 * Resolve whether a dispatch note is prepaid (i.e. does NOT need collection).
 *
 * DERIVED on read from the CURRENT payment state — never from a frozen boolean
 * persisted on the stop. This is the root-cause fix for the bug where a paid
 * order kept `is_prepaid=false` (frozen at stop creation) and got charged again
 * in route.
 *
 * Rule (safe default = COD):
 *   1. Regular order with `remaining_balance <= 0.01` → prepaid (already paid).
 *   2. Regular order with a live balance above the tolerance → COD, NOT prepaid.
 *   3. `needs_collection === true` (sin señal de saldo viva) → COD, NOT prepaid.
 *   4. Paid invoice (`invoice.payment_date` present) → prepaid (sales-order /
 *      legacy path; sales_orders have no remaining_balance, so the invoice is
 *      authoritative there).
 *   5. Otherwise (no order balance signal, no paid invoice) → COD, NOT prepaid.
 *
 * `remaining_balance` arrives as Prisma Decimal / string / number — coerced via
 * `Number()`.
 */
export function resolveIsPrepaid(note: {
  needs_collection?: boolean | null;
  invoice?: { payment_date?: Date | string | null } | null;
  order?: { remaining_balance?: number | string | null } | null;
}): boolean {
  // (1)/(2) El saldo VIVO de la orden manda sobre cualquier bandera congelada.
  //
  // `dispatch_notes.needs_collection` se calcula UNA sola vez, al crear la
  // remisión (`Number(order.remaining_balance) > 0` en dispatch-notes.service)
  // y nadie la vuelve a escribir jamás. Si el cliente paga DESPUÉS de armar la
  // remisión — transferencia, pago en caja, link de pago — la bandera se queda
  // diciendo "hay que cobrar" y la parada exigía en ruta un recaudo que ya
  // estaba cobrado: doble cobro sobre una orden prepagada. Consultar primero la
  // evidencia viva es lo que hace que `is_prepaid` sea de verdad derivado-en-
  // lectura; dejar ganar a `needs_collection` anulaba ese diseño entero.
  //
  // Sin regresión para el contra entrega: cuando queda saldo (> 0.01) esta rama
  // devuelve exactamente lo mismo que antes (COD) y la parada sigue exigiendo
  // su recaudo completo en `settleStop`.
  if (note.order != null && note.order.remaining_balance != null) {
    return Number(note.order.remaining_balance) <= PAID_BALANCE_TOLERANCE;
  }

  // (3) Sin saldo vivo que consultar, la intención explícita del operador es lo
  // único que hay: COD declarado ⇒ se cobra en ruta, aunque exista una factura
  // marcada como pagada (una factura puede quedar con `payment_date` por un
  // anticipo o por el cierre fiscal sin que el dinero haya entrado).
  if (note.needs_collection === true) return false;

  // (4) Sales-order / legacy path: only a paid invoice classifies as prepaid.
  return !!(note.invoice && note.invoice.payment_date);
}

/**
 * Build the `stops_data` array persisted by the route create flow.
 *
 * @param stops Ordered list of stop sequence/flag inputs (from the DTO).
 * @param notesById Lookup of dispatch notes by id (already fetched/scoped).
 * @returns Array of stop-data objects, with `is_prepaid` resolved per note.
 */
export function buildStopsData(
  stops: RouteStopSequenceInput[],
  notesById: ReadonlyMap<number, RouteStopNoteInput>,
): RouteStopData[] {
  return stops.map((stop, idx) => {
    const note = notesById.get(stop.dispatch_note_id);
    const is_prepaid = note ? resolveIsPrepaid(note) : false;
    return {
      dispatch_note_id: stop.dispatch_note_id,
      stop_sequence: stop.stop_sequence ?? idx + 1,
      is_extra_route: stop.is_extra_route ?? false,
      is_prepaid,
      // Prepaid stops do NOT contribute to total_to_collect
      collected_amount: 0,
      anticipo_amount: 0,
      change_amount: 0,
      withholding_amount: 0,
      credit_amount: 0,
      notes: null,
    };
  });
}

/**
 * Compute route totals from resolved stop data (route created or stops added).
 * Same rules as {@link aggregateRouteTotals}: what was paid before the route is
 * not expected, from the first moment (QUI-1376).
 *
 * `existing`: stops already on the route, with what was settled on them.
 */
export function computeRouteTotals(
  stopsData: ReadonlyArray<RouteStopData>,
  notesById: ReadonlyMap<number, RouteStopNoteInput>,
  existing: ReadonlyArray<PersistedRouteStop> = [],
): RouteTotals {
  const { total_to_collect, total_prepaid } = aggregateRouteTotals(
    [...existing, ...stopsData].map((stop: PersistedRouteStop) => {
      const note = notesById.get(stop.dispatch_note_id);
      return {
        is_prepaid: note
          ? deriveStopIsPrepaid({ ...stop, dispatch_note: note })
          : stop.is_prepaid,
        result: stop.result,
        collected_amount: Number(stop.collected_amount ?? 0),
        anticipo_amount: Number(stop.anticipo_amount ?? 0),
        withholding_amount: Number(stop.withholding_amount ?? 0),
        partial_collection_mode: stop.partial_collection_mode,
        undelivered_amount: Number(stop.undelivered_amount ?? 0),
        dispatch_note_grand_total: note?.grand_total,
        order_id: note?.order_id,
        order_remaining_balance: note?.order?.remaining_balance,
      };
    }),
  );
  return { total_to_collect, total_prepaid };
}

/**
 * Aggregated route totals for live UI updates (NOT just close-time).
 *
 * Mirrors the sum logic in `RouteFlowService.close()` so that the per-stop
 * settle flow can keep the parent `dispatch_routes.total_*` columns in sync
 * after every `settle`/`release` call. This powers the live "Recaudado" /
 * "A cobrar" header on the detail page during the route.
 */
export interface RouteLiveTotals {
  total_collected: number;
  total_changes: number;
  total_withholdings: number;
  total_credit: number;
  total_prepaid: number;
  /** Money the driver must bring (see `deriveExpectedCollection`). */
  total_to_collect: number;
}

/**
 * Minimal stop shape carrying the linked dispatch_note's payment signals,
 * consumed by {@link deriveStopIsPrepaid}. The note must be loaded with
 * `needs_collection`, `invoice.payment_date` and `order.remaining_balance`.
 *
 * `payment_date` / `remaining_balance` are typed loosely (`unknown`) so callers
 * can pass Prisma `Decimal` / `Date` columns directly without coupling this
 * pure module to the Prisma client types. `resolveIsPrepaid` coerces them via
 * `Number()` / truthiness.
 */
export interface DerivableStopInput {
  /** Stop status + settled amounts: a stop collected on the route is not prepaid. */
  status?: string | null;
  collected_amount?: unknown;
  anticipo_amount?: unknown;
  withholding_amount?: unknown;
  dispatch_note?: {
    grand_total?: unknown;
    needs_collection?: boolean | null;
    invoice?: { payment_date?: unknown } | null;
    order?: { remaining_balance?: unknown } | null;
  } | null;
}

/**
 * Derive the CURRENT `is_prepaid` value for a route stop from the live payment
 * state of its linked dispatch_note / order — NOT from the persisted
 * `dispatch_route_stops.is_prepaid` boolean (which is frozen at stop creation).
 *
 * Single source of truth for every read path (route response, totals, close
 * cash filter, settle event gate, PDF). When the note is missing (defensive),
 * falls back to `false` (COD) so nothing is silently treated as prepaid.
 */
export function deriveStopIsPrepaid(stop: DerivableStopInput): boolean {
  const note = stop.dispatch_note;
  if (!note) return false;
  // A stop the driver already settled WITH money (cash, anticipo or
  // withholding) was collected on this route: its order balance is now 0
  // because of that very collection, so the live signal below would flip it
  // to prepaid and drop it from total_collected, the close cash filter and
  // the PDF. What was collected on the route stays a collection.
  if (stop.status === 'delivered' || stop.status === 'partial') {
    const settled =
      Number(stop.collected_amount ?? 0) +
      Number(stop.anticipo_amount ?? 0) +
      Number(stop.withholding_amount ?? 0);
    if (settled > PAID_BALANCE_TOLERANCE) return false;
  }
  return resolveIsPrepaid({
    needs_collection: note.needs_collection,
    invoice: note.invoice
      ? { payment_date: note.invoice.payment_date as Date | string | null }
      : null,
    order: note.order
      ? { remaining_balance: note.order.remaining_balance as number | string | null }
      : null,
  });
}

/**
 * Amount the driver must still collect on this stop, derived on read from the
 * LIVE payment state (never the frozen note total): the linked order's real
 * `remaining_balance` capped by the remisión's own `grand_total` (a remisión may
 * cover only part of the order). Fully paid order (or prepaid) → 0. Without an
 * order balance signal (legacy sales-order path) it is the note total unless the
 * stop is prepaid. Always rounded to cents.
 */
export function derivePendingAmount(stop: DerivableStopInput): number {
  const note = stop.dispatch_note;
  if (!note) return 0;
  const grand_total = Number((note.grand_total as number | string | null | undefined) ?? 0);
  if (deriveStopIsPrepaid(stop)) return 0;
  const remaining = note.order?.remaining_balance;
  const base =
    remaining != null
      ? Math.min(Math.max(Number(remaining), 0), grand_total)
      : grand_total;
  return Math.round(base * 100) / 100;
}

/**
 * Compute live aggregated totals from a list of stops.
 *
 * - Prepaid stops contribute their grand_total to `total_prepaid` and to
 *   nothing else (they don't add to `total_to_collect`, `total_collected`, etc.).
 * - `total_collected` = sum(collected_amount + anticipo_amount) over non-prepaid.
 * - `total_credit` / `total_withholdings` / `total_changes` mirror `close()`.
 * - `total_to_collect` = sum of {@link deriveRouteExpected}.
 *
 * Pure function: stops in, totals out. No Prisma. Safe to call from any layer.
 */
export function aggregateRouteTotals<
  T extends {
    is_prepaid: boolean;
    collected_amount?: number | string | null;
    anticipo_amount?: number | string | null;
    change_amount?: number | string | null;
    withholding_amount?: number | string | null;
    credit_amount?: number | string | null;
    dispatch_note_grand_total?: number | string | null;
    /** QUI-1127 — partial stops: collection mode + undelivered value. */
    result?: string | null;
    partial_collection_mode?: string | null;
    undelivered_amount?: number | string | null;
    order_remaining_balance?: number | string | null;
    order_id?: number | null;
  },
>(stops: ReadonlyArray<T>): RouteLiveTotals {
  const sum = (
    pred: (s: T) => boolean,
    pick: (s: T) => number | string | null | undefined,
  ): number =>
    stops.filter(pred).reduce((acc, s) => acc + Number(pick(s) || 0), 0);

  const total_prepaid = sum(
    (s) => s.is_prepaid && !isUndeliveredResult(s.result),
    (s) => s.dispatch_note_grand_total,
  );
  const total_to_collect =
    deriveRouteExpected(
      stops.map((s) => ({ ...s, grand_total: s.dispatch_note_grand_total })),
    ).reduce((acc, amount) => acc + Math.round(amount * 100), 0) / 100;
  const total_collected = sum(
    (s) => !s.is_prepaid,
    (s) => Number(s.collected_amount || 0) + Number(s.anticipo_amount || 0),
  );
  const total_changes = sum((s) => !s.is_prepaid, (s) => s.change_amount);
  const total_withholdings = sum(
    (s) => !s.is_prepaid,
    (s) => s.withholding_amount,
  );
  const total_credit = sum((s) => !s.is_prepaid, (s) => s.credit_amount);

  return {
    total_collected,
    total_changes,
    total_withholdings,
    total_credit,
    total_prepaid,
    total_to_collect,
  };
}

/**
 * One consolidated article-exit row for the route PDF "DETALLE DE SALIDA DE
 * ARTÍCULOS" page: the total units of a product/variant that physically left
 * the warehouse across every (non-released) stop in the route.
 */
export interface ArticleExitRow {
  /** Variant SKU → product SKU → product barcode → '—'. */
  code: string;
  /** Variant name → product name → 'Producto #{id}'. */
  name: string;
  /** Product stock unit (e.g. 'UND', 'KG') → 'UND' when absent. */
  unit: string;
  /** Sum of `dispatched_quantity` for this group across the route. */
  total_units: number;
}

/** Structured consolidated article-exit summary for a dispatch route. */
export interface ArticleExitSummary {
  rows: ArticleExitRow[];
  /** Number of distinct product/variant rows (`rows.length`). */
  article_count: number;
  /** Sum of `total_units` across every row. */
  total_units: number;
}

/**
 * Minimal stop shape consumed by {@link aggregateArticleExits}. Each stop's
 * linked dispatch_note must be loaded with its `dispatch_note_items` (each
 * carrying `product` and optional `product_variant`). Typed loosely/structural
 * so callers can pass the Prisma route payload directly without coupling this
 * pure module to the Prisma client types. `dispatched_quantity` is an Int
 * column but is coerced via `Number()` defensively.
 */
export interface ArticleExitStopInput {
  status?: string | null;
  result?: string | null;
  dispatch_note?: {
    dispatch_note_items?: Array<{
      product_id: number;
      product_variant_id?: number | null;
      dispatched_quantity?: number | string | null;
      product?: {
        name?: string | null;
        sku?: string | null;
        barcode?: string | null;
        stock_unit?: string | null;
      } | null;
      product_variant?: {
        sku?: string | null;
        name?: string | null;
      } | null;
    }> | null;
  } | null;
}

/**
 * Consolidate the goods that leave the warehouse in a route: sum
 * `dispatched_quantity` per product (+ variant) across ALL stops, EXCLUDING
 * `released` stops (that merchandise never left in this route).
 *
 * Grouping key is `product_id` + `product_variant_id`. Per group it derives a
 * display `code`/`name`/`unit` and returns rows sorted by `name`
 * (`localeCompare` es-CO), plus the distinct-row count and grand total of
 * units. Pure function: stops in, summary out. No Prisma.
 */
export function aggregateArticleExits(
  stops: ReadonlyArray<ArticleExitStopInput>,
): ArticleExitSummary {
  const groups = new Map<string, ArticleExitRow>();

  for (const stop of stops) {
    // Released stops did NOT leave the warehouse in this route — skip them.
    if (stop.status === 'released' || stop.result === 'released') continue;
    const items = stop.dispatch_note?.dispatch_note_items;
    if (!items || items.length === 0) continue;

    for (const item of items) {
      const key = `${item.product_id}::${item.product_variant_id ?? ''}`;
      const qty = Number(item.dispatched_quantity || 0);
      const existing = groups.get(key);
      if (existing) {
        existing.total_units += qty;
        continue;
      }
      const code =
        item.product_variant?.sku ??
        item.product?.sku ??
        item.product?.barcode ??
        '—';
      const name =
        item.product_variant?.name ??
        item.product?.name ??
        `Producto #${item.product_id}`;
      const unit = item.product?.stock_unit ?? 'UND';
      groups.set(key, { code, name, unit, total_units: qty });
    }
  }

  const rows = Array.from(groups.values()).sort((a, b) =>
    a.name.localeCompare(b.name, 'es-CO'),
  );
  const total_units = rows.reduce((sum, r) => sum + r.total_units, 0);

  return {
    rows,
    article_count: rows.length,
    total_units,
  };
}
