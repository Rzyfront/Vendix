/**
 * Analytics metric CONTRACT — the single owner of "what a number means".
 *
 * Timezone bucketing already has a single owner (`common/utils/store-timezone.util`).
 * This file closes the other half of the problem: before it existed, each service
 * decided on its own which order states counted, whether VAT was revenue, and
 * where cost came from. The measured result was three different definitions of
 * "ingresos" across three endpoints of the same screen, and a "Ganancia Neta"
 * that never subtracted COGS.
 *
 * Any analytics service that emits revenue, cost, expense or profit MUST source
 * those definitions here. Adding a private variant is the regression.
 */

import { Prisma } from '@prisma/client';
import type { ResolvedCostingMethod } from '../inventory/shared/services/costing-method-resolver.service';

/**
 * Order states that count as a CONSUMMATED sale. A sale is recognized when it
 * reaches the customer — not when the order row is created (`created`,
 * `pending_payment`, `processing`, `shipped` are still in flight) and not when it
 * is undone (`cancelled`).
 *
 * `refunded` is deliberately ABSENT: it is recognized by the returns path, which
 * subtracts the refund in the period the refund occurs. A service that needs the
 * refund-inclusive set (so an order created and refunded inside the same period
 * nets to zero rather than producing a phantom negative) must state that reason
 * explicitly at the call site — see `FinancialAnalyticsService.REVENUE_STATES`.
 */
export const COMPLETED_SALE_STATES = ['delivered', 'finished'] as const;

/**
 * Revenue-recognition order states. Adds `refunded` to the completed set so
 * the matching refunds.tax_refund / refunds.subtotal_refund row can
 * subtract the tax collected at delivery. Using only COMPLETED_SALE_STATES
 * here was a latent double-exclusion (QUI-630 review): an order created and
 * refunded inside the same period would leave the collected bucket and the
 * refund would subtract its tax again, driving net_tax negative. With
 * `refunded` included, the gross/net pair balances to zero in the same
 * period. Shared by `financial/tax-summary` and `financial/refunds`.
 */
export const REVENUE_STATES = [...COMPLETED_SALE_STATES, 'refunded'] as const;

/**
 * Refund states that count as a recognized refund OF THE PERIOD (accrual /
 * causación): the refund is recognized when it completes (completed / approved),
 * NOT when it's pending operator action.
 *
 * Shared by `financial/refunds` (QUI-631) and `products/performance` — both
 * must use the SAME list so the per-product return rate and the totals
 * reported in financial reconcile (defect of QUI-631 catalog: they were
 * hand-rolled in each service and had already drifted apart).
 */
export const REFUND_RECOGNIZED_STATES = ['completed', 'approved'] as const;

/**
 * Expense states that count as an expense OF THE PERIOD (accrual / causación):
 * the expense is recognized when it is approved, not when the cash leaves.
 * `pending` is excluded — an unapproved capture is not yet a recognized expense,
 * and counting it lets a mistyped draft hit the store's profit immediately.
 */
export const RECOGNIZED_EXPENSE_STATES = ['approved', 'paid'] as const;

/**
 * Purchase-order states that count as a COMMITTED purchase of the period.
 *
 * A purchase becomes an economic commitment when it is approved: from that
 * point the store owes the supplier regardless of whether the goods arrived.
 * `draft` is excluded because a draft is a shopping list, not an obligation —
 * counting it lets a test order hit the month's spend. `cancelled` is excluded
 * because the commitment was undone.
 *
 * `partial` and `received` are included: a partially received order is already
 * committed for its full ordered amount, which is why the gap between ordered
 * and received units is reported separately instead of shrinking the spend.
 */
export const PURCHASE_COMMITTED_STATES = [
  'approved',
  'partial',
  'received',
] as const;

/**
 * Sales-order states that count as a CONSUMMATED sale of the period.
 *
 * A `sales_order` is a PoS / pre-invoice entity that progresses from draft to
 * confirmed to shipped to invoiced. The economic sale is realized at `shipped`
 * (goods left) and remains at `invoiced` (fiscal document emitted); the two
 * states are interchangeable for revenue/totals reporting. `draft` is a
 * shopping list, `confirmed` is an in-flight order, `cancelled` is undone.
 *
 * Mirrors the sames naming convention as `COMPLETED_SALE_STATES` (which
 * concerns `orders`) — kept separate so the contract makes the universe
 * explicit at the call site.
 */
export const SALES_ORDER_COMPLETED_STATES = ['shipped', 'invoiced'] as const;

/**
 * Tipos de movimiento que SUMAN existencias.
 *
 * `production` entra: producir una receta crea unidades del producto terminado,
 * y son unidades tan reales como las que llegan de un proveedor.
 */
export const INBOUND_MOVEMENT_TYPES = [
  'stock_in',
  'return',
  'production',
] as const;

/**
 * Tipos de movimiento que RESTAN existencias.
 *
 * `consumption` entra: consumir un insumo lo saca del inventario aunque nadie
 * lo haya vendido.
 */
export const OUTBOUND_MOVEMENT_TYPES = [
  'stock_out',
  'sale',
  'damage',
  'expiration',
  'consumption',
] as const;

/**
 * Un traslado no es entrada ni salida: mueve unidades entre bodegas de la misma
 * tienda. Se cuenta aparte para que el total de movimiento no se lea como
 * actividad comercial que nunca ocurrió.
 *
 * `adjustment` tampoco aparece en las listas de arriba porque su dirección no
 * está en el tipo sino en las dos patas de ubicación: sale de donde dice
 * `from_location_id` y entra a donde dice `to_location_id`. Quien lo agrupe
 * debe resolverlo por las patas, no por el tipo.
 *
 * Por qué viven aquí: la serie de analítica y las tarjetas del listado de
 * movimientos definían "entrada" cada una por su cuenta —la serie dejaba
 * `production` y `consumption` fuera de los dos cubos pero dentro del total—,
 * así que las dos pantallas respondían distinto a la misma pregunta y ninguna
 * fallaba.
 */
export const TRANSFER_MOVEMENT_TYPE = 'transfer' as const;

/** Charset guard for a state literal inlined into raw SQL. */
const SAFE_STATE_REGEX = /^[a-z_]+$/;

/**
 * Renders a contract state list as an inline SQL literal list (`'a', 'b'`), for
 * use inside `IN (...)` in a `$queryRaw`.
 *
 * Inlining is safe because every value is charset-validated here, and it keeps
 * the comparison on the native enum type so the `(store_id, state, created_at)`
 * indexes stay usable — a `state::text = ANY($1)` cast would not. The point is
 * that raw SQL derives its state list from the CONTRACT instead of re-typing
 * `IN ('delivered', 'finished')` and drifting from the Prisma-side filter.
 */
export function sqlStateList(states: readonly string[]): Prisma.Sql {
  const safe = states.filter((s) => SAFE_STATE_REGEX.test(s));
  if (safe.length === 0) {
    throw new Error('sqlStateList: no valid state literals');
  }
  return Prisma.raw(safe.map((s) => `'${s}'`).join(', '));
}

/** Raw order-level monetary components, as summed straight from `orders`. */
export interface OperatingRevenueParts {
  /** SUM(orders.subtotal_amount) — line totals before order-level discount. */
  subtotal: number;
  /** SUM(orders.discount_amount) — order-level discount. */
  discounts: number;
  /**
   * SUM(orders.shipping_cost) — freight CHARGED to the customer, GROSS: when the
   * shipping rate carries a tax, that tax is included inside this amount.
   */
  shipping: number;
  /**
   * SUM(orders.shipping_tax_amount) — the tax embedded in `shipping` (IVA/INC
   * of the shipping rate, always tax-inclusive). NOT in `orders.tax_amount`;
   * it is money held for the DIAN, so it is subtracted from revenue and
   * reported under the collected taxes instead. 0 for untaxed freight.
   *
   * Optional only so legacy callers outside analytics keep compiling; a caller
   * that omits it overstates revenue by the freight tax. Always pass it.
   */
  shipping_tax?: number;
  /** SUM(orders.tax_amount) — VAT/consumption tax COLLECTED, never revenue. */
  tax: number;
}

/**
 * OPERATING REVENUE — the one number every "Ingresos" card must show.
 *
 *   subtotal − discounts + (shipping charged − shipping tax)
 *
 * VAT is excluded on purpose: it is money held for the DIAN, not earned income
 * (it is reported separately as `tax_collected`). Freight charged IS included,
 * per the product decision, so revenue matches what the store actually invoiced
 * the customer minus tax. The freight enters on its BASE: the tax of a taxed
 * shipping rate (`shipping_tax_amount`) is excluded like any other VAT/INC.
 *
 * Using `grand_total` instead — the previous behaviour of `sales/summary` — makes
 * the card overstate revenue by exactly the VAT, and puts the margin numerator
 * and denominator on different bases.
 */
export function computeOperatingRevenue(parts: OperatingRevenueParts): number {
  return (
    parts.subtotal - parts.discounts + (parts.shipping - (parts.shipping_tax ?? 0))
  );
}

/**
 * SQL expression for the tax embedded in the freight of an order (`o.` alias).
 * Add it to any "impuestos recaudados" figure built from `orders.tax_amount`,
 * which does NOT carry it.
 */
export const SHIPPING_TAX_SQL = Prisma.raw(
  'COALESCE(o.shipping_tax_amount, 0)',
) as unknown as Prisma.Sql;

/**
 * SQL expression for operating revenue (ex-VAT), ready to interpolate into
 * a `$queryRaw` template. Kept in sync with {@link computeOperatingRevenue} so
 * the JS aggregation and the SQL aggregation cannot drift apart.
 *
 * Usage:
 *   `SELECT COALESCE(SUM(${OPERATING_REVENUE_SQL}), 0) AS revenue FROM orders ...`
 *
 * QUI-613 review: avoid the previous drift where day/week/month used the
 * new formula but the hour branch still used `grand_total` (with VAT). A
 * shared SQL fragment enforces one definition across all granularities.
 */
export const OPERATING_REVENUE_SQL = Prisma.raw(
  '(o.subtotal_amount - o.discount_amount + (o.shipping_cost - COALESCE(o.shipping_tax_amount, 0)))',
) as unknown as Prisma.Sql;

/**
 * Stock units a sold line really moved: `stock_units_consumed ?? quantity`,
 * the same rule the inventory commit applies (`resolveCommittedStockUnits`).
 *
 * `cost_price` is a cost per STOCK unit, so COGS must multiply by stock units:
 *  - Legacy WEIGHT line (`weight > 0`): `quantity` is 1 per weighing and the
 *    grams/ml go to `stock_units_consumed` (180 g ⇒ 180). `quantity × cost`
 *    under-counted the cost by that factor (QUI-1017).
 *  - Presentation line (`packSize > 1`): `quantity` counts packs and
 *    `stock_units_consumed` the units inside them.
 *  - QUI-978 sale-UoM line: `quantity` is already in stock units and
 *    `stock_units_consumed` is NULL, so nothing is counted twice.
 *
 * `alias` is an internal SQL identifier (never user input); it is validated
 * to keep the fragment injection-proof.
 */
export function lineStockUnitsSql(alias = 'oi'): Prisma.Sql {
  if (!/^[a-z_][a-z0-9_]*$/i.test(alias)) {
    throw new Error(`Invalid SQL alias: ${alias}`);
  }
  return Prisma.raw(`COALESCE(${alias}.stock_units_consumed, ${alias}.quantity)`);
}

/**
 * COGS of one order line: stock units moved × cost snapshot (NULL cost ⇒ 0;
 * coverage reports it). See {@link lineStockUnitsSql}.
 */
export function lineCogsSql(alias = 'oi'): Prisma.Sql {
  return Prisma.raw(
    `(${lineStockUnitsSql(alias).sql} * COALESCE(${alias}.cost_price, 0))`,
  );
}

/**
 * QUI-1311 — line (`oi`) refunded AFTER delivery whose order was cancelled
 * later. Cancelling stamps `cancelled_at` on it (`closeRefundedLinesInTx`, event
 * `item_cancelled` with `refunded: true`), but its goods had already left: the
 * cost not returned to stock is still a loss of the period.
 */
export const REFUNDED_LINE_CLOSED_BY_CANCEL_SQL = Prisma.raw(`EXISTS (
  SELECT 1 FROM order_events oe
  WHERE oe.order_id = oi.order_id
    AND oe.order_item_id = oi.id
    AND oe.event_type = 'item_cancelled'
    AND oe.payload->>'refunded' = 'true'
)`);

/**
 * How much of the sold volume has a KNOWN unit cost.
 *
 * COGS sums `quantity * COALESCE(cost_price, 0)`, so a line whose cost snapshot
 * is NULL contributes zero cost and reads as a 100 % margin. That is
 * indistinguishable from a genuinely free-to-acquire product, which is why the
 * figure must travel with its coverage instead of standing alone. Measured on
 * the reference dataset: 116 of 449 lines had no cost snapshot at all.
 */
export interface CostCoverage {
  /** Units sold in the period. */
  units_total: number;
  /** Units whose line had NO cost snapshot (`cost_price IS NULL`). */
  units_without_cost: number;
  /** Fraction of units WITH a known cost, 0..1 (1 = fully costed). */
  coverage_ratio: number;
}

/** Builds a {@link CostCoverage} from raw counts, safe on an empty period. */
export function buildCostCoverage(
  unitsTotal: number,
  unitsWithoutCost: number,
): CostCoverage {
  const total = Number(unitsTotal) || 0;
  const uncosted = Number(unitsWithoutCost) || 0;
  return {
    units_total: total,
    units_without_cost: uncosted,
    coverage_ratio: total > 0 ? (total - uncosted) / total : 1,
  };
}

/**
 * Period-over-period growth as a PERCENTAGE, or `null` when there is no base to
 * compare against.
 *
 * Returning `0` for an empty previous period — the previous behaviour in 11
 * places — asserts "no change" about a period that had nothing, which reads as a
 * flat business instead of a new one. `null` means "sin base de comparación" and
 * the UI must render it as such, not as `0 %`.
 */
export function computeGrowth(
  current: number,
  previous: number,
): number | null {
  if (previous === 0) return null;
  return ((current - previous) / Math.abs(previous)) * 100;
}

/**
 * Participation of each part in the total of the SAME parts, as percentages
 * with 2 decimals that add up to EXACTLY 100 (QUI-612).
 *
 * Rounding every share on its own with {@link round2} drifts: six equal parts
 * give 16.67 × 6 = 100.02, and a share chart whose slices do not add up to 100
 * reads as broken. The shares are therefore apportioned in hundredths of a
 * percent with the largest-remainder method: every part keeps its floor, and
 * the hundredths left over go to the parts with the largest remainder (ties
 * by input order, so the result is deterministic). Every value still differs
 * from its exact share by less than 0.01.
 *
 * The denominator is the sum of `parts` itself: pass EVERY part of the total
 * (not one page), then paginate the result. A total that is not positive has
 * no share to distribute: every part gets `0`, as in {@link shareOfUniverse}.
 */
export function sharesOfTotal(parts: readonly number[]): number[] {
  const total = parts.reduce((sum, part) => sum + part, 0);
  if (!(total > 0)) return parts.map(() => 0);

  const HUNDREDTHS = 10_000;
  const exact = parts.map((part) => (part / total) * HUNDREDTHS);
  // The epsilon keeps a float artifact (2499.9999999997) on its true floor.
  const floors = exact.map((value) => Math.floor(value + 1e-9));
  let leftover = HUNDREDTHS - floors.reduce((sum, value) => sum + value, 0);

  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - floors[index] }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; leftover > 0 && i < byRemainder.length; i++, leftover--) {
    floors[byRemainder[i].index] += 1;
  }
  for (let i = byRemainder.length - 1; leftover < 0 && i >= 0; i--, leftover++) {
    floors[byRemainder[i].index] -= 1;
  }

  return floors.map((value) => round2(value / 100));
}

// =============================================================================
// OPERATING REVENUE SPLIT BY LINE (Ventas por Categoría) — QUI-612
// -----------------------------------------------------------------------------
// A view that splits the period's revenue (by category, by line…) must add up
// to the SAME operating revenue as the "Ingresos" card of Resumen de Ventas
// (`computeOperatingRevenue` / `OPERATING_REVENUE_SQL`), which is built per
// ORDER:
//
//   operating revenue = Σ goods revenue + Σ shipping revenue
//   goods revenue     = subtotal − discounts            (ex-VAT, net of discount)
//   shipping revenue  = shipping charged − shipping tax (ex-VAT)
//
// The goods revenue of an order is split across its live (non-cancelled) lines
// in proportion to each line's net base; the shipping revenue belongs to no
// line, so a split view shows it as its own non-attributable row.
// =============================================================================

/**
 * SQL for the goods part of an order's operating revenue (`o.` alias):
 * `subtotal − discount`, ex-VAT. Together with {@link ORDER_SHIPPING_REVENUE_SQL}
 * it adds up to {@link OPERATING_REVENUE_SQL}, term by term.
 */
export const ORDER_GOODS_REVENUE_SQL = Prisma.raw(
  '(o.subtotal_amount - o.discount_amount)',
) as unknown as Prisma.Sql;

/**
 * SQL for the shipping part of an order's operating revenue (`o.` alias):
 * freight charged minus the tax embedded in it, ex-VAT.
 */
export const ORDER_SHIPPING_REVENUE_SQL = Prisma.raw(
  '(o.shipping_cost - COALESCE(o.shipping_tax_amount, 0))',
) as unknown as Prisma.Sql;

/**
 * SQL for the weight of a line (`oi.` alias) in the split of its order's goods
 * revenue: its net base, `total_price − discount_amount`. `total_price` is the
 * line base BEFORE discount and ex-VAT; `discount_amount` is the line's own
 * base discount, or NULL on the legacy contract (the discount lives only on the
 * order), where the line weighs its `total_price` and the order discount is
 * therefore prorated by `total_price`. Mirrors {@link lineRevenueWeight}.
 */
export const LINE_REVENUE_WEIGHT_SQL = Prisma.raw(
  '(oi.total_price - COALESCE(oi.discount_amount, 0))',
) as unknown as Prisma.Sql;

/** JS mirror of {@link LINE_REVENUE_WEIGHT_SQL}. */
export function lineRevenueWeight(line: {
  total_price: number;
  discount_amount?: number | null;
}): number {
  return line.total_price - (line.discount_amount ?? 0);
}

/**
 * Splits the goods revenue of ONE order (`subtotal − discount`) across its live
 * lines, in proportion to their weights ({@link lineRevenueWeight}). The parts
 * always add up to `goodsRevenue`, so a view that sums them over every order
 * of the period reconciles with the operating revenue of Resumen de Ventas:
 *
 *  - Line discount recorded → the line weighs its net base.
 *  - Order-level (legacy) discount → it is prorated by `total_price`.
 *  - An order whose `subtotal` drifted from its live lines (a line cancelled
 *    without recalculating the subtotal, a legacy subtotal) → the drift is
 *    spread proportionally, never dropped.
 *  - All weights zero → equal parts. No lines → `[]`: the caller keeps the
 *    goods revenue in a non-attributed bucket ("Sin categoría").
 *
 * The SQL of `getSalesByCategory` applies this same rule with window sums.
 */
export function apportionOrderRevenue(
  goodsRevenue: number,
  weights: readonly number[],
): number[] {
  if (weights.length === 0) return [];
  const totalWeight = weights.reduce((sum, weight) => sum + weight, 0);
  if (totalWeight === 0) {
    return weights.map(() => goodsRevenue / weights.length);
  }
  return weights.map((weight) => (goodsRevenue * weight) / totalWeight);
}

/**
 * Rounds money parts to cents so that they add up EXACTLY to the rounded total
 * (`round2(Σ parts)`), with the largest-remainder method (ties by input order).
 * Rounding each part with {@link round2} drifts by a few cents, and a table
 * whose total differs from Resumen de Ventas by $0,01 reads as wrong. Every
 * value still differs from its exact part by less than 0.01.
 */
export function apportionCents(parts: readonly number[]): number[] {
  const exact = parts.map((part) => part * 100);
  const target = Math.round(round2(parts.reduce((s, p) => s + p, 0)) * 100);
  const floors = exact.map((value) => Math.floor(value + 1e-6));
  let leftover = target - floors.reduce((sum, value) => sum + value, 0);

  const byRemainder = exact
    .map((value, index) => ({ index, remainder: value - floors[index] }))
    .sort((a, b) => b.remainder - a.remainder || a.index - b.index);
  for (let i = 0; leftover > 0 && i < byRemainder.length; i++, leftover--) {
    floors[byRemainder[i].index] += 1;
  }
  for (let i = byRemainder.length - 1; leftover < 0 && i >= 0; i--, leftover++) {
    floors[byRemainder[i].index] -= 1;
  }

  return floors.map((cents) => round2(cents / 100));
}

// =============================================================================
// CURRENT STOCK SNAPSHOT (Resumen de Inventario / Valoración) — QUI-616
// -----------------------------------------------------------------------------
// The inventory summary and the valuation report read the SAME stock_levels
// rows of the current store. These helpers are the single definition of how a
// row is valued and how a SKU is classified, so the two screens cannot drift.
// =============================================================================

/** Stock status of one SKU in a current-stock snapshot. */
export type StockStatus = 'out_of_stock' | 'low_stock' | 'in_stock';

/**
 * Classifies a SKU's on-hand quantity against its low-stock threshold
 * (resolved with `resolveProductLowStockThreshold`).
 *
 * Same rule the other inventory readers already apply: exactly 0 units is
 * `out_of_stock`; at or below the threshold is `low_stock`.
 */
export function classifyStockStatus(
  quantity: number,
  lowStockThreshold: number,
): StockStatus {
  if (quantity === 0) return 'out_of_stock';
  if (quantity <= lowStockThreshold) return 'low_stock';
  return 'in_stock';
}

/**
 * Share of a count over its OWN universe, as a percentage. The numerator must
 * be a subset of the universe it is divided by (e.g. low-stock SKUs over every
 * SKU of the same snapshot). An empty universe has no share: `0`.
 */
export function shareOfUniverse(part: number, universe: number): number {
  return universe > 0 ? (part / universe) * 100 : 0;
}

/** Inputs to value ONE stock_levels row at its current cost. */
export interface StockRowValueInput {
  /** `stock_levels.quantity_on_hand`. */
  quantity: number;
  /** Σ(quantity_remaining × unit_cost) of the row's open cost layers; `undefined` when it has none. */
  layerValue: number | undefined;
  /** Σ quantity_remaining of those same layers. */
  layerUnits: number;
  /** `stock_levels.cost_per_unit` when one was recorded; `null` otherwise. */
  unitCost: number | null;
  /** Effective costing method of the store (`CostingMethodResolverService`). */
  costingMethod: ResolvedCostingMethod;
}

/** Value of one stock_levels row and how many of its units have no known cost. */
export interface StockRowValue {
  value: number;
  /** Units with no cost layer and no unit cost: they entered the total at 0. */
  unitsWithoutCost: number;
}

/**
 * Current value of one stock_levels row (QUI-619). Never `products.cost_price`
 * (catalog price, not stock cost):
 *  1. open cost layers that hold every unit → their remaining value;
 *  2. layers that hold only PART of the units (QUI-1497: initial stock and
 *     positive adjustments create no layer, a received transfer does):
 *     weighted average → quantity × unit cost, which already averages them all;
 *     FIFO → the layers plus the remaining units at the unit cost, the same
 *     cost `consumeCostLayers` charges for units without a layer;
 *     no unit cost → only the layers, and the rest counts as without cost;
 *  3. no layers → quantity × `stock_levels.cost_per_unit`;
 *  4. else → 0, with every unit without cost so coverage can warn about it.
 */
export function resolveStockRowValue(input: StockRowValueInput): StockRowValue {
  if (input.layerValue !== undefined) {
    const unitsWithoutLayer = input.quantity - input.layerUnits;
    if (unitsWithoutLayer <= 0) {
      return { value: input.layerValue, unitsWithoutCost: 0 };
    }
    if (!input.unitCost) {
      return { value: input.layerValue, unitsWithoutCost: unitsWithoutLayer };
    }
    if (input.costingMethod === 'fifo') {
      return {
        value: input.layerValue + unitsWithoutLayer * input.unitCost,
        unitsWithoutCost: 0,
      };
    }
  }
  if (input.unitCost !== null) {
    return { value: input.quantity * input.unitCost, unitsWithoutCost: 0 };
  }
  return { value: 0, unitsWithoutCost: input.quantity };
}

/**
 * SINGLE rounding policy for every emitted number: round-half-away-from-zero to
 * 2 decimals. The `Number.EPSILON` nudge cancels binary-float artifacts
 * (`1234.5600000000003`) and the explicit sign keeps it symmetric for negative
 * money (net_profit, cash difference) instead of `Math.round`'s toward-`+∞` bias.
 *
 * Round only what you EMIT: keep the intermediate math at full precision so
 * derived figures are not built from already-rounded components.
 */
export function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(value) + Number.EPSILON) * 100)) / 100;
}

// =============================================================================
// ADQUISICIÓN DE CLIENTES (Analíticas › Clientes › Adquisición) — QUI-627
// -----------------------------------------------------------------------------
// No existe un campo de origen capturado al vincular al cliente, así que el
// canal de adquisición se APROXIMA con el canal de la primera venta consumada
// del cliente en la tienda. La respuesta y la UI lo rotulan como aproximación.
// =============================================================================

/** Rótulo único de cómo se deriva el canal de adquisición. */
export const ACQUISITION_CHANNEL_NOTE =
  'Canal de la primera compra (aproximación): no hay campo de origen del cliente';

/**
 * Pseudo-canal de los clientes vinculados en la ventana que, al cierre de la
 * ventana, todavía no tienen una venta consumada en la tienda. Se muestra como
 * fila propia («Sin compra»): esconderlos inflaría el % de los canales reales.
 */
export const NO_PURCHASE_CHANNEL = 'no_purchase';

/**
 * Primera venta consumada de cada cliente en UNA tienda: una fila por
 * `customer_id` con su `channel` (texto) y `created_at`.
 *
 *  - Venta consumada = {@link COMPLETED_SALE_STATES}.
 *  - Sin límite de ventana: es la primera de TODA la historia del cliente en la
 *    tienda; quien filtra por ventana lo hace sobre su `created_at`.
 *  - Desempate determinista por `orders.id` cuando dos ventas comparten instante.
 *
 * `orders.created_at` es un INSTANTE (UTC): la ventana que se le aplique sale de
 * `parseDateRange`.
 */
export function firstCompletedSalePerCustomerSql(storeId: number): Prisma.Sql {
  return Prisma.sql`
    SELECT DISTINCT ON (o.customer_id)
      o.customer_id,
      o.channel::text AS channel,
      o.created_at
    FROM orders o
    WHERE o.store_id = ${storeId}
      AND o.customer_id IS NOT NULL
      AND o.state IN (${sqlStateList(COMPLETED_SALE_STATES)})
    ORDER BY o.customer_id, o.created_at ASC, o.id ASC`;
}

/** Conteos crudos de un canal de adquisición (cohorte adquirida en la ventana). */
export interface AcquisitionChannelCounts {
  channel: string;
  /** Clientes cuya primera venta consumada (por este canal) cae en la ventana. */
  customers: number;
  /** Ventas consumadas de esos clientes dentro de la ventana. */
  orders: number;
  /** Ingreso operativo (sin IVA) de esas ventas. */
  revenue: number;
}

/**
 * Fila de canal con cada % sobre UNA sola base, todas sobre el mismo universo
 * de filas:
 *  - `customers_percentage` = clientes del canal / Σ clientes de todas las filas
 *    (incluida «Sin compra»).
 *  - `orders_percentage`    = órdenes del canal / Σ órdenes.
 *  - `revenue_percentage`   = ingreso del canal / Σ ingreso.
 *  - `percentage` (clave histórica) = `customers_percentage`. Antes era el % de
 *    órdenes del período junto a un ingreso con IVA (dos bases en una fila).
 */
export interface AcquisitionChannelShare extends AcquisitionChannelCounts {
  customers_percentage: number;
  orders_percentage: number;
  revenue_percentage: number;
  percentage: number;
}

/**
 * Reparte los % de adquisición. Los totales se calculan UNA vez antes de
 * recorrer las filas (antes era un `reduce` dentro del `map`, O(n²)). Emite
 * montos y % redondeados con {@link round2}; el orden es por clientes
 * descendente y «Sin compra» siempre al final.
 */
export function buildAcquisitionChannelShares(
  rows: readonly AcquisitionChannelCounts[],
): {
  channels: AcquisitionChannelShare[];
  totals: { customers: number; orders: number; revenue: number };
} {
  const totals = rows.reduce(
    (acc, r) => ({
      customers: acc.customers + r.customers,
      orders: acc.orders + r.orders,
      revenue: acc.revenue + r.revenue,
    }),
    { customers: 0, orders: 0, revenue: 0 },
  );

  const channels = rows
    .map((r) => {
      const customersPct = round2(shareOfUniverse(r.customers, totals.customers));
      return {
        channel: r.channel,
        customers: r.customers,
        orders: r.orders,
        revenue: round2(r.revenue),
        customers_percentage: customersPct,
        orders_percentage: round2(shareOfUniverse(r.orders, totals.orders)),
        revenue_percentage: round2(shareOfUniverse(r.revenue, totals.revenue)),
        percentage: customersPct,
      };
    })
    .sort((a, b) => {
      const aLast = a.channel === NO_PURCHASE_CHANNEL ? 1 : 0;
      const bLast = b.channel === NO_PURCHASE_CHANNEL ? 1 : 0;
      if (aLast !== bLast) return aLast - bLast;
      if (b.customers !== a.customers) return b.customers - a.customers;
      return a.channel.localeCompare(b.channel);
    });

  return { channels, totals: { ...totals, revenue: round2(totals.revenue) } };
}

/**
 * Canal dominante = el canal real con más clientes adquiridos (empate: el
 * primero en el orden de {@link buildAcquisitionChannelShares}). «Sin compra»
 * nunca es canal dominante; sin clientes adquiridos es `null`.
 */
export function pickDominantAcquisitionChannel(
  channels: readonly AcquisitionChannelShare[],
): string | null {
  const top = channels.find(
    (c) => c.channel !== NO_PURCHASE_CHANNEL && c.customers > 0,
  );
  return top ? top.channel : null;
}

// =============================================================================
// PER-PRODUCT MARGIN / MARKUP (rentabilidad por producto) — QUI-623
// -----------------------------------------------------------------------------
// Raw ratio helpers (un-rounded) for emit-time rounding by the service or
// by the matching `product*` helpers below. Keep these pure: every helper is
// a function from numbers to numbers; the SQL aggregation that produced
// `revenue` and `cogs` lives in `products-analytics.service.ts`.
// =============================================================================

/**
 * `cogs` MUST come from the historical snapshot (`SUM(oi.quantity *
 * oi.cost_price)`). Using the current `products.cost_price` would rewrite
 * closed periods on the next cost edit and contradict the Estado de
 * Resultados, which is the regression QUI-623 fixes.
 */

/** Profit = revenue − cogs. Negative when cost exceeds revenue. */
export function computeProductProfit(revenue: number, cogs: number): number {
  return (Number(revenue) || 0) - (Number(cogs) || 0);
}

/**
 * Margin as a RATIO (0..1, possibly negative). Returns `null` when there is no
 * revenue to measure against — never `0`, which would falsely read as a
 * perfectly zero-margin line. `computeGrowth` uses the same null convention.
 */
export function computeProductMargin(
  revenue: number,
  profit: number,
): number | null {
  if (!Number.isFinite(revenue) || revenue <= 0) return null;
  return profit / revenue;
}

/**
 * Markup as a RATIO (0..∞, possibly negative). Returns `null` when COGS is
 * zero OR negative (a refund-only line has no cost basis to mark up). Reads
 * differently from margin: 100 % markup on a 50-cost / 100-revenue line is
 * +100 %, vs 50 % margin — the same line, different denominators.
 */
export function computeProductMarkup(
  cogs: number,
  profit: number,
): number | null {
  if (!Number.isFinite(cogs) || cogs <= 0) return null;
  return profit / cogs;
}

// --- emitted (rounded) helpers --------------------------------------------

/** Emitted product profit, rounded. */
export function productProfitRounded(
  revenue: number,
  cogs: number,
): number {
  return round2(computeProductProfit(revenue, cogs));
}

/** Emitted product margin as PERCENTAGE (e.g. `42.5`), or `null` (UI: "—"). */
export function productMarginPct(
  revenue: number,
  profit: number,
): number | null {
  const m = computeProductMargin(revenue, profit);
  return m === null ? null : round2(m * 100);
}

/** Emitted product markup as PERCENTAGE, or `null`. */
export function productMarkupPct(
  cogs: number,
  profit: number,
): number | null {
  const m = computeProductMarkup(cogs, profit);
  return m === null ? null : round2(m * 100);
}

/**
 * IVA POSITION — operational estimate for the IVA-only balance.
 *
 *   POSITION = (iva_generado − iva_devuelto) − iva_descontable − reteiva_sufrida
 *
 * Convention:
 *   - POSITIVE: the store OWES the DIAN (saldo a cargo).
 *   - NEGATIVE: the store has a credit with the DIAN (saldo a favor).
 *
 * This is not the final DIAN declaration calculation: opening credits/advances
 * and authoritative declaration-period rules are resolved by the fiscal motor.
 * INC, ICA, retefuente, reteica and practiced withholdings are separate tax
 * dimensions and MUST NOT reduce this IVA estimate.
 */
export interface VatPositionParts {
  iva_generado: number;
  /** IVA given back to customers on sales still inside `iva_generado`. */
  iva_devuelto?: number;
  iva_descontable: number;
  reteiva_sufrida: number;
}

export function computeNetVatPosition(parts: VatPositionParts): number {
  return (
    Number(parts.iva_generado ?? 0) -
    Number(parts.iva_devuelto ?? 0) -
    Number(parts.iva_descontable ?? 0) -
    Number(parts.reteiva_sufrida ?? 0)
  );
}

/**
 * Effective tax rate as a percentage of the taxable revenue, or `null` when the
 * period has no taxable base (matches the contract's `computeGrowth(null)`
 * semantics — the UI must render "sin base", never "0 %").
 */
export function computeEffectiveTaxRate(
  totalTax: number,
  totalTaxableRevenue: number,
): number | null {
  if (totalTaxableRevenue <= 0) return null;
  return (totalTax / totalTaxableRevenue) * 100;
}

// =============================================================================
// CASH BASIS (base caja) — el panel principal
// -----------------------------------------------------------------------------
// Todo lo de arriba mide DEVENGO: reconoce la venta cuando la orden se
// consuma (`COMPLETED_SALE_STATES`), sin importar si el cliente pagó. El panel
// principal mide otra cosa: CAJA — cuánto dinero entró y salió ese día. Son
// dos preguntas distintas y ambas son válidas; lo que no es válido es
// mezclarlas dentro de una misma tarjeta.
//
// Regla divisoria: si la cifra responde "¿cuánto vendí?" usa el bloque de
// devengo. Si responde "¿cuánta plata entró?" usa este bloque.
// =============================================================================

/**
 * Estados de `payments` en los que EL DINERO YA ENTRÓ a la tienda.
 *
 * `refunded` y `partially_refunded` están incluidos DELIBERADAMENTE, y omitirlos
 * es el error más fácil de cometer aquí. `RefundFlowService.createRefund` muta el
 * pago original a `refunded`/`partially_refunded` cuando se procesa la
 * devolución (refund-flow.service.ts, "4. Update payment state"). Si el filtro
 * de ingresos sólo aceptara `succeeded`/`captured`, un cobro hecho hoy y
 * devuelto hoy DESAPARECERÍA del numerador y ADEMÁS se restaría en la línea de
 * reembolsos — se descontaría dos veces. Medido en producción el 2026-08-18:
 * 218 pagos ya están en esos dos estados.
 *
 * El dinero entró: eso es un hecho histórico que una devolución posterior no
 * borra. La devolución se refleja por separado, en la fecha en que salió.
 *
 * El abono registrado en Cartera también es dinero que entró, pero no deja fila en
 * `payments`: lo suma aparte `carteraAbonosSql` (QUI-1418).
 *
 * Excluidos y por qué:
 *  - `pending`   — cobro iniciado, plata no confirmada.
 *  - `failed`    — nunca entró.
 *  - `cancelled` — anulado antes de entrar. Cancelar una venta también deja así
 *                  el pago que sí entró y se devolvió: ese lo suma aparte
 *                  `aggregateCancelledPaymentIncome` (QUI-1418).
 *  - `authorized`— autorizado pero NO capturado; el cupo está reservado en la
 *                  tarjeta del cliente, la plata no está en la tienda.
 */
export const CASH_INCOME_PAYMENT_STATES = [
  'succeeded',
  'captured',
  'refunded',
  'partially_refunded',
] as const;

/**
 * Estados de `refunds` en los que EL DINERO YA SALIÓ de la tienda.
 *
 * `pending_approval`, `requested` y `processing` quedan fuera: representan una
 * devolución INTENCIONADA, no ejecutada. Contarlas restaría plata que sigue en
 * la caja.
 *
 * Esto obliga a una garantía del lado del flujo de devoluciones: ningún refund
 * puede quedar aparcado para siempre en un estado no terminal. Un refund
 * atascado es plata que salió en la vida real y nunca aparece en la analítica.
 * `RefundFlowService` sólo puede aparcar en `pending_approval` cuando existe una
 * pasarela reversible por API que lo va a promover; ver
 * `refund-channel.util.ts`. La analítica expone además el conteo pendiente
 * (`refunds.pending_count`) para que un atasco sea VISIBLE en vez de silencioso.
 */
export const REFUND_CASH_OUT_STATES = ['completed', 'approved'] as const;

/**
 * QUI-1360 — sobrante de un pago en línea que se le devolvió al cliente
 * («Devolver»): dinero que salió sin fila en `refunds`, una fila por salida
 * (`surplus.amount`, `surplus.returned_at`). Va en un `CROSS JOIN LATERAL` sobre
 * `payments p`. Lo abonado a otra venta (`applied`) no sale: sigue en la tienda.
 *
 * Solo cuenta si el pago está en {@link CASH_INCOME_PAYMENT_STATES}: el de un
 * cobro anulado no suma como ingreso, así que su salida tampoco se resta.
 */
export const SURPLUS_RETURNED_ROWS_SQL = Prisma.sql`(
  SELECT
    (sr.item ->> 'amount')::numeric AS amount,
    (sr.item ->> 'at')::timestamptz AT TIME ZONE 'UTC' AS returned_at
  FROM jsonb_array_elements(
    CASE WHEN jsonb_typeof(p.gateway_response -> 'surplus_resolutions') = 'array'
      THEN p.gateway_response -> 'surplus_resolutions' ELSE '[]'::jsonb END
  ) AS sr(item)
  WHERE sr.item ->> 'kind' = 'returned'
    AND p.state IN (${sqlStateList([...CASH_INCOME_PAYMENT_STATES])})
)`;

/**
 * Estados de `refunds` que representan una devolución declarada pero AÚN NO
 * ejecutada. Se reportan como advertencia, nunca se restan de la caja.
 */
export const REFUND_PENDING_STATES = [
  'requested',
  'pending_approval',
  'processing',
] as const;

/**
 * Estados de `expenses` en los que EL DINERO YA SALIÓ.
 *
 * Más estricto que {@link RECOGNIZED_EXPENSE_STATES} a propósito: `approved` es
 * causación (el gasto se reconoce), `paid` es caja (el efectivo se fue). La
 * tarjeta Gastos usa el set de causación; el Balance usa este.
 */
export const EXPENSE_CASH_OUT_STATES = ['paid'] as const;

/**
 * Impuestos que la tienda RECAUDA PARA EL ESTADO y por tanto nunca son ingreso
 * propio, aunque entren por caja junto al precio.
 *
 * `iva` e `inc` son trasladables: el comerciante los cobra al cliente y los
 * gira a la DIAN. `ica` NO entra aquí — es un impuesto municipal a cargo del
 * comerciante sobre sus ingresos, es decir un GASTO suyo, no un recaudo de
 * terceros. Las retenciones (`withholding`/`reteiva`/`reteica`) tampoco: son
 * anticipos que el cliente descuenta del pago, no algo que la tienda recaude.
 *
 * Ojo con `orders.tax_amount`: es la suma de LOS SEIS tipos. Restarlo entero
 * como si fuera IVA descuenta retenciones e ICA de más. Para el neto sin
 * impuestos trasladables hay que ir a `order_item_taxes` filtrando por estos
 * dos tipos.
 */
export const PASSTHROUGH_TAX_TYPES = ['iva', 'inc'] as const;

/** Forma runtime de {@link PASSTHROUGH_TAX_TYPES} para chequeos `.has`. */
export const PASSTHROUGH_TAX_SET: ReadonlySet<string> = new Set(
  PASSTHROUGH_TAX_TYPES,
);

/**
 * Prorratea un componente de la orden (IVA, COGS) en proporción a lo COBRADO.
 *
 * Necesario porque en base caja el numerador son pagos, no órdenes. Si un
 * cliente abona el 40 % de una venta, a ese ingreso le corresponde el 40 % de su
 * IVA y el 40 % de su costo. Traer el componente completo con un abono parcial
 * hunde la ganancia y puede volverla negativa; no traer nada la infla al 100 %
 * de margen.
 *
 * @param orderComponent  Valor total del componente en la orden (IVA o COGS).
 * @param paymentAmount   Monto del pago recibido.
 * @param orderTotal      `orders.grand_total` de esa orden.
 * @returns La fracción del componente imputable a ese pago. `0` cuando
 *          `orderTotal <= 0`, para no dividir por cero ni invertir el signo.
 *
 * El ratio se recorta a 1: un sobrepago (propina registrada como pago, o un
 * abono duplicado) no debe imputar más costo del que la orden tiene.
 */
export function prorateByPayment(
  orderComponent: number,
  paymentAmount: number,
  orderTotal: number,
): number {
  const total = Number(orderTotal) || 0;
  if (total <= 0) return 0;
  const component = Number(orderComponent) || 0;
  const paid = Number(paymentAmount) || 0;
  const ratio = Math.min(paid / total, 1);
  return component * ratio;
}

// =============================================================================
// DISPATCH (despacho / planillas de ruta) — PLAN-analytics-despachos-2026-09-12
// -----------------------------------------------------------------------------
// Antes de este bloque, "qué parada cuenta" y "qué es recaudo" vivían
// duplicadas en CUATRO sitios: `dispatch-analytics.service.ts:764`
// (`countStops` privado), `dispatch-analytics.service.ts:594` (rutas activas
// inline en `buildVehiculoRows`), `route-flow.service.ts:1265` y
// `carrier-delivery.service.ts:84`. Este bloque es la ÚNICA fuente; añadir una
// quinta copia privada es la regresión que este contrato existe para evitar.
// =============================================================================

/**
 * Resultados de parada (`dispatch_route_stops.status` / `.result`, mismos
 * literales) que cuentan como CUMPLIDA en lectura histórica.
 *
 * `partial` está incluido A PROPÓSITO aunque la liquidación ya no pueda
 * producirlo (`settleStop` lo rechaza con `DISPATCH_ROUTE_PARTIAL_DISABLED`
 * — ver skill `vendix-dispatch-routes`, "Sin pago parcial"): el valor
 * sobrevive en el enum de Postgres por paradas liquidadas ANTES de esa regla.
 * Quitarlo de aquí volvería no-terminales esas paradas históricas ya
 * liquidadas y descuadraría cualquier serie que incluya ese rango.
 */
export const DISPATCH_FULFILLED_STOP_RESULTS = ['delivered', 'partial'] as const;

/** Forma runtime de {@link DISPATCH_FULFILLED_STOP_RESULTS} para `.has`. */
export const DISPATCH_FULFILLED_STOP_RESULT_SET: ReadonlySet<string> = new Set(
  DISPATCH_FULFILLED_STOP_RESULTS,
);

/**
 * Resultados de parada que son TERMINALES: la parada ya no puede transicionar.
 * Superconjunto de {@link DISPATCH_FULFILLED_STOP_RESULTS} más `rejected` y
 * `released`. Es el denominador de cumplimiento — ver
 * {@link computeFulfillmentRate}.
 */
export const DISPATCH_TERMINAL_STOP_RESULTS = [
  'delivered',
  'partial',
  'rejected',
  'released',
] as const;

/** Forma runtime de {@link DISPATCH_TERMINAL_STOP_RESULTS} para `.has`. */
export const DISPATCH_TERMINAL_STOP_RESULT_SET: ReadonlySet<string> = new Set(
  DISPATCH_TERMINAL_STOP_RESULTS,
);

/**
 * Estados de `dispatch_routes.status` en los que la ruta sigue EN CURSO
 * (no cerrada, no anulada). Usado para "rutas activas" en flota y en el
 * resumen de despachos.
 */
export const DISPATCH_ACTIVE_ROUTE_STATES = [
  'draft',
  'dispatched',
  'in_transit',
] as const;

/** Forma runtime de {@link DISPATCH_ACTIVE_ROUTE_STATES} para `.has`. */
export const DISPATCH_ACTIVE_ROUTE_STATE_SET: ReadonlySet<string> = new Set(
  DISPATCH_ACTIVE_ROUTE_STATES,
);

/** Estados de `dispatch_routes.status` en los que la ruta ya CERRÓ (cuadrada). */
export const DISPATCH_CLOSED_ROUTE_STATES = ['closed'] as const;

/**
 * Estados de `dispatch_routes.status` que se EXCLUYEN de todo monto agregado.
 * Una ruta anulada nunca ocurrió económicamente: ninguna analítica de dinero
 * (recaudo, valor entregado, retenciones, varianza) puede sumar sus paradas.
 */
export const DISPATCH_EXCLUDED_ROUTE_STATES = ['voided'] as const;

/**
 * Subtipos de `dispatch_notes.subtype` que representan una ENTREGA A CLIENTE.
 * Las analíticas de despacho (KPIs de entrega/recaudo) filtran por este
 * conjunto para excluir traslados de bodega (`transfer_out`/`transfer_in`),
 * recepciones de compra (`purchase_receipt`) y devoluciones de cliente
 * (`customer_return`) — ninguna de ellas es una "entrega" que un operador
 * espera ver en el tablero de Despachos.
 */
export const DISPATCH_OUTBOUND_SUBTYPES = ['customer_delivery'] as const;

/** Conteo de paradas de una planilla por balde de estado (B.2 planillas). */
export interface DispatchStopCounts {
  delivered: number;
  rejected: number;
  released: number;
  pending: number;
}

/**
 * Clasifica las paradas de una ruta en los 4 baldes que pinta el listado de
 * planillas. Única fuente — antes vivía privada en
 * `dispatch-analytics.service.ts:764` como `countStops`.
 */
export function countDispatchStops(
  stops: readonly { status: string }[],
): DispatchStopCounts {
  let delivered = 0;
  let rejected = 0;
  let released = 0;
  let pending = 0;
  for (const s of stops) {
    if (DISPATCH_FULFILLED_STOP_RESULT_SET.has(s.status)) delivered += 1;
    else if (s.status === 'rejected') rejected += 1;
    else if (s.status === 'released') released += 1;
    else pending += 1; // pending | in_progress
  }
  return { delivered, rejected, released, pending };
}

/** Entrada mínima de parada para {@link computeCashCollected}. */
export interface DispatchCashStopInput {
  is_prepaid: boolean;
  payment_method?: string | null;
  collected_amount?: number | string | null;
  anticipo_amount?: number | string | null;
  /** QUI-1376 — recaudo combinado: solo su parte en efectivo es caja. */
  payment_breakdown?: unknown;
}

/**
 * RECAUDO EN CAJA — RÉPLICA EXACTA de la fórmula de `route-flow.service.ts`
 * `close()` (líneas ~1141-1152). Debe conciliar con `cash_variance`
 * (`declared_cash - cash_collected`), que el cierre persiste y NUNCA se
 * recalcula después.
 *
 * Filtra paradas no-prepagadas cuyo `payment_method` es nulo o `'cash'`
 * (default conservador para COD en DSD): pagos con tarjeta/transferencia NO
 * son caja física y quedan fuera de esta cifra a propósito — por eso
 * `cash_collected` casi siempre es MENOR que `delivered_value`
 * ({@link computeDeliveredValue}), nunca al revés.
 *
 * NO cambiar esta fórmula sin actualizar también `route-flow.service.ts`: el
 * test de paridad en `analytics-metrics.contract.spec.ts` alimenta el MISMO
 * set de paradas a esta función y a una réplica inline del cálculo original
 * y exige el mismo número.
 */
export function computeCashCollected(
  stops: readonly DispatchCashStopInput[],
): number {
  return stops
    .filter((s) => !s.is_prepaid)
    .reduce((sum, s) => {
      const breakdown = s.payment_breakdown as { cash?: unknown } | null;
      if (breakdown) return sum + Number(breakdown.cash || 0);
      if (s.payment_method && s.payment_method !== 'cash') return sum;
      return (
        sum + Number(s.collected_amount || 0) + Number(s.anticipo_amount || 0)
      );
    }, 0);
}

/** Entrada mínima de parada para {@link computeDeliveredValue}. */
export interface DispatchDeliveredValueStopInput {
  /** `dispatch_route_stops.status` (o `.result`, mismos literales). */
  status: string;
  is_prepaid: boolean;
  collected_amount?: number | string | null;
  anticipo_amount?: number | string | null;
  withholding_amount?: number | string | null;
  /** `dispatch_notes.grand_total` de la remisión ligada a esta parada. */
  grand_total?: number | string | null;
}

/**
 * VALOR ENTREGADO — distinto de {@link computeCashCollected} a propósito
 * (nunca se etiquetan igual): suma `collected_amount + anticipo_amount +
 * withholding_amount` de TODA parada CUMPLIDA (delivered/partial), más el
 * `grand_total` de las paradas cumplidas que además son `is_prepaid`.
 *
 * La retención (`withholding_amount`) se incluye siempre que la parada esté
 * cumplida, sea o no prepagada: es una obligación fiscal ya CANCELADA aunque
 * el cliente no entregue dinero en mano, así que omitirla produce un
 * "faltante" falso en el valor entregado. El `grand_total` prepagado se suma
 * aparte porque una parada prepagada normalmente no acumula
 * `collected_amount` en ruta (ya se cobró antes) — sin ese término el valor
 * entregado de una ruta con ventas prepagadas quedaría subestimado.
 */
export function computeDeliveredValue(
  stops: readonly DispatchDeliveredValueStopInput[],
): number {
  let total = 0;
  for (const s of stops) {
    if (!DISPATCH_FULFILLED_STOP_RESULT_SET.has(s.status)) continue;
    total +=
      Number(s.collected_amount || 0) +
      Number(s.anticipo_amount || 0) +
      Number(s.withholding_amount || 0);
    if (s.is_prepaid) {
      total += Number(s.grand_total || 0);
    }
  }
  return total;
}

/** Entrada mínima de parada para {@link computeFulfillmentRate}. */
export interface DispatchFulfillmentStopInput {
  /** `dispatch_route_stops.status` (o `.result`, mismos literales). */
  status: string;
}

/**
 * TASA DE CUMPLIMIENTO, como PORCENTAJE (0..100) — mismo convenio que
 * {@link computeEffectiveTaxRate}, no como fracción 0..1.
 *
 *   cumplidas / (terminales − liberadas)
 *
 * Las paradas `released` se EXCLUYEN del denominador: la remisión se movió a
 * otra planilla (reasignación), así que no entregarla en ESTA ruta no es un
 * fallo de cumplimiento de esta ruta. Incluirlas penalizaría a un operador por
 * una remisión que otro conductor sí va a entregar.
 *
 * A diferencia de {@link computeGrowth} (que devuelve `null` sin base), aquí
 * el denominador vacío devuelve `0`: una ruta sin ninguna parada terminal
 * (todavía en curso) tiene 0 % de cumplimiento medido hasta ahora, no "sin
 * base de comparación" — son preguntas distintas.
 */
export function computeFulfillmentRate(
  stops: readonly DispatchFulfillmentStopInput[],
): number {
  let fulfilled = 0;
  let terminal = 0;
  let released = 0;
  for (const s of stops) {
    if (DISPATCH_FULFILLED_STOP_RESULT_SET.has(s.status)) fulfilled += 1;
    if (DISPATCH_TERMINAL_STOP_RESULT_SET.has(s.status)) terminal += 1;
    if (s.status === 'released') released += 1;
  }
  const denominator = terminal - released;
  if (denominator <= 0) return 0;
  return (fulfilled / denominator) * 100;
}
