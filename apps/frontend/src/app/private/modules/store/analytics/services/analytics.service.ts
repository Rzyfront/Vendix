import { Injectable, inject } from '@angular/core';
import { HttpClient, HttpParams } from '@angular/common/http';
import { Observable, throwError } from 'rxjs';
import { catchError, map, shareReplay, tap } from 'rxjs/operators';
import { environment } from '../../../../../../environments/environment';
import { registerStoreSwitchReset } from '../../../../../core/utils/store-scoped-cache';
import { AuthFacade } from '../../../../../core/store/auth/auth.facade';
import type { CashSessionOptionRow } from '../../shared/utils/cash-session-option.util';
import {
  ApiResponse,
  AnalyticsResponse,
  DateRangeFilter,
} from '../interfaces/analytics.interface';
import {
  SalesSummary,
  SalesByProduct,
  SalesByCategory,
  SalesByPaymentMethod,
  SalesTrend,
  SalesByCustomer,
  SalesByUser,
  SalesByChannel,
  SalesAnalyticsQueryDto,
  SalesByDimensionQuery,
  SalesByDimensionResponse,
} from '../interfaces/sales-analytics.interface';
import {
  InventorySummary,
  StockLevelReport,
  StockMovementReport,
  InventoryValuation,
  InventoryAging,
  ExpiringProduct,
  InventoryAnalyticsQueryDto,
  MovementSummaryItem,
  MovementTrend,
  IngredientConsumptionAnalyticsRow,
  ProductionByPlantRow,
  ProductionByPlantTotals,
  ConsumptionByPlantRow,
  ConsumptionByPlantTotals,
} from '../interfaces/inventory-analytics.interface';
import { LowStockBySupplierAnalyticsEnvelope } from '../interfaces/low-stock-by-supplier-analytics.interface';
import {
  ProductsSummary,
  TopSellingProduct,
  ProductAnalyticsRow,
  ProductTrend,
  ProductsAnalyticsQueryDto,
  ProductProfitability,
  ProfitabilitySummary,
  ProfitabilityResponse,
} from '../interfaces/products-analytics.interface';
import {
  OverviewSummary,
  OverviewTrend,
  OverviewAnalyticsQueryDto,
  CostCoverage,
} from '../interfaces/overview-analytics.interface';
import {
  CustomersSummary,
  CustomerTrend,
  TopCustomer,
  CustomersAnalyticsQueryDto,
  CustomersByChannel,
  CustomerReceivableRow,
  CustomerReceivablesSummary,
} from '../interfaces/customers-analytics.interface';
import {
  AbandonedCartsSummary,
  AbandonedCartTrend,
  AbandonedCartByReason,
  AbandonedCartsAnalyticsQueryDto,
} from '../interfaces/abandoned-carts-analytics.interface';
import { PaginatedResponse } from '../interfaces/analytics.interface';
import {
  DispatchAnalyticsQueryDto,
  DispatchSummaryEnvelope,
  DispatchTrendsEnvelope,
  DispatchFulfillmentEnvelope,
  DispatchCollectionsEnvelope,
} from '../interfaces/dispatch-analytics.interface';
import {
  PayableAgingRow,
  PayableAgingTotals,
  PayableAgingQuery,
} from '../interfaces/purchases-analytics.interface';

// Purchases interfaces
export interface PurchasesSummary {
  total_orders: number;
  /** SUM(subtotal_amount) of committed orders — spend WITHOUT VAT. */
  total_spent: number;
  pending_orders: number;
  completed_orders: number;
  /** Ordered units in the MINIMUM STOCK unit (purchase_to_stock_factor applied). */
  total_items_ordered: number;
  /** Received units in the MINIMUM STOCK unit. */
  total_items_received: number;
  /** Units still owed, computed per line so an over-received line contributes 0. */
  pending_units: number;
  /** VAT the suppliers charged, summed from the LINES (never the order header). */
  total_tax_amount: number;
  /** Portion recoverable in the DIAN declaration (O-48 responsible stores). */
  deductible_tax_amount: number;
  /** Portion sealed into inventory cost (O-49 non-responsible stores). */
  capitalized_tax_amount: number;
  average_order_value: number;
  /** `null` = the previous window had no base; render "sin base", never 0 %. */
  total_spent_growth: number | null;
  total_orders_growth: number | null;
  average_order_value_growth: number | null;
  /** Order count per status, including states excluded from the spend. */
  orders_by_status: Record<string, number>;
  /** The states that counted as spend, straight from the metric contract. */
  committed_states: string[];
  /** Which universe the view aggregated over (`location` = destination store). */
  store_scope: string;
}

export interface PurchasesBySupplier {
  supplier_id: number;
  supplier_name: string;
  order_count: number;
  /** SUM(subtotal_amount) of committed orders — same base as the summary. */
  total_spent: number;
  /** VAT the supplier charged, summed from the order LINES. */
  tax_amount: number;
  pending_orders: number;
  last_order_date: string | null;
  /** Share of the window's total spend; the column always sums to 100. */
  percentage_of_total: number;
  /** `null` = this supplier had no purchases in the previous window. */
  growth: number | null;
}

export interface PurchaseTrendItem {
  track_id: string;
  id: string;
  period: string;
  supplier_id: number;
  supplier_name: string;
  purchase_count: number;
  total_amount: number;
  avg_purchase: number;
  items_received: number;
}

export interface PurchaseTrendsSummary {
  purchase_count: number;
  total_amount: number;
  avg_purchase: number;
  items_received: number;
}

// Reviews interfaces
export interface ReviewsSummary {
  total_reviews: number;
  /** `null` = no hubo reseñas aprobadas en la ventana. */
  total_reviews_growth: number | null;
  average_rating: number;
  /** `null` = no hubo reseñas aprobadas en el período actual o previo. */
  average_rating_growth: number | null;
  verified_purchases: number;
  /** % de compras verificadas sobre las aprobadas. `null` = sin aprobadas. */
  verified_purchase_rate: number | null;
  pending_reviews: number;
  approved_reviews: number;
  rejected_reviews: number;
  rating_distribution: {
    1: number;
    2: number;
    3: number;
    4: number;
    5: number;
  };
  total_helpful_votes: number;
}

export interface RatingTrendPoint {
  period: string;
  average_rating: number;
  review_count: number;
}

// Tendencia de reseñas: productos + experiencia de compra (contrato ReviewsTrend)
export type ReviewQuickTagKey = 'very_easy' | 'normal' | 'difficult' | 'none';

export interface ReviewsTrendTotals {
  count: number;
  avg: number | null;
  previous_count: number;
  previous_avg: number | null;
}

export interface ReviewsTrend {
  series: Array<{
    period: string;
    product_count: number;
    product_avg: number | null;
    experience_count: number;
    experience_avg: number | null;
  }>;
  totals: {
    product: ReviewsTrendTotals;
    experience: ReviewsTrendTotals;
  };
  rating_distribution: {
    product: Array<{ rating: 1 | 2 | 3 | 4 | 5; count: number }>;
    experience: Array<{ rating: 1 | 2 | 3 | 4 | 5; count: number }>;
  };
  quick_tags: Array<{ tag: ReviewQuickTagKey; count: number }>;
}

// Reviews por producto (misma fila que el export backend: pantalla == archivo)
export interface ReviewsByProductRow {
  product_id: number;
  product_name: string;
  sku: string;
  total_reviews: number;
  average_rating: number;
  stars_5: number;
  stars_4: number;
  stars_3: number;
  stars_2: number;
  stars_1: number;
  verified_count: number;
  pending_count: number;
  last_review_date: string | null;
}

// Financial interfaces
export interface ProfitLossSummary {
  period: { start_date: string; end_date: string };
  /**
   * BASE CAJA — el bloque que leen las cuatro tarjetas del panel principal.
   * Hermano del bloque contable (`revenue`/`costs`/`bottom_line`), que sigue
   * alimentando el estado de resultados y su export. Mismo periodo, base
   * distinta: el panel es una caja, el reporte es un P&L.
   */
  cash: {
    /** INGRESOS: la plata que entró en el periodo, BRUTA de reembolsos. */
    income: number;
    /** Sub-etiqueta "Sin IVA": ingreso menos el impuesto trasladado que lleva dentro. */
    income_without_tax: number;
    /** IVA + INC prorrateado sobre la plata reconocida. */
    passthrough_tax: number;
    /** COGS prorrateado sobre la plata reconocida. */
    cost_of_goods_sold: number;
    /** Auditoría de ese COGS — unidades fraccionarias por el prorrateo. */
    cost_coverage: CostCoverage;
    /** GANANCIAS: income − IVA − COGS − reembolsos (netos de su impuesto). */
    net_profit: number;
    /** La misma ganancia antes de netear reembolsos, para reconciliar. */
    net_profit_before_refunds: number;
    /** Sub-etiqueta de GANANCIAS: la ganancia después de los gastos pagados. */
    net_profit_after_expenses: number;
    net_margin: number;
    /** Sub-etiqueta "Reembolsos" en INGRESOS: plata que efectivamente volvió. */
    refunds: number;
    refunds_count: number;
    refunds_tax: number;
    /** Solicitados y aún sin salir: se avisan, nunca se restan. */
    refunds_pending: number;
    refunds_pending_count: number;
    /** Gastos que salieron de la caja en el periodo (`expenses.paid_at`). */
    expenses_paid: number;
    /** BALANCE: income − reembolsos − gastos pagados. */
    balance: number;
    /** Sub-etiqueta de BALANCE: la misma serie sin límite inferior. */
    balance_accumulated: number;
    /** Órdenes que recibieron plata en el periodo (no órdenes creadas). */
    order_count: number;
    comparison: {
      income: number;
      net_profit: number;
      balance: number;
      expenses_paid: number;
      refunds: number;
      income_growth: number | null;
      net_profit_growth: number | null;
      balance_growth: number | null;
      expenses_paid_growth: number | null;
      refunds_growth: number | null;
    };
  };
  revenue: {
    gross_revenue: number;
    discounts: number;
    net_revenue: number;
    shipping_revenue: number;
    /**
     * CONTRACT revenue: subtotal − discounts + freight charged, VAT excluded.
     * This is the figure every "Ingresos" card must show, and the denominator of
     * both margins below — so the amount and the percentage share one base.
     */
    operating_revenue: number;
    tax_collected: number;
    /**
     * SUM(orders.grand_total) with REVENUE_STATES — the amount the customer
     * actually paid INCLUDING VAT. Drives the Panel "Ingresos" card so the
     * merchant sees the same figure as Vexi and the orders list (QUI-662).
     */
    total_invoiced: number;
  };
  costs: {
    cost_of_goods_sold: number;
    gross_profit: number;
    gross_margin: number;
    cost_coverage: CostCoverage;
  };
  refunds: {
    total_refunds: number;
    subtotal_refunds: number;
    tax_refunds: number;
    shipping_refunds: number;
  };
  operating_expenses: number;
  bottom_line: {
    net_profit: number;
    net_margin: number;
    order_count: number;
    /**
     * Cash position: total_invoiced − refunds.total_refunds − operating_expenses.
     * Refunds of lines cancelled before delivery are not subtracted: they
     * already left total_invoiced.
     * Excludes COGS on purpose (consumo de inventario is an asset charge, not
     * a cash outflow). Drives the Panel "Balance" card (QUI-662).
     */
    balance: number;
  };
  /**
   * Previous equivalent period on IDENTICAL definitions, so a growth badge is
   * never computed off a different metric than the value it sits under.
   * `*_growth` is `null` when the previous period had no base to compare against.
   */
  comparison: {
    operating_revenue: number;
    net_profit: number;
    operating_expenses: number;
    order_count: number;
    revenue_growth: number | null;
    net_profit_growth: number | null;
    expenses_growth: number | null;
    orders_growth: number | null;
    // Hotfix post-PR-576: agregado para que la tarjeta Reembolsos del
    // dashboard pueda leer su badge de crecimiento.
    refunds_growth: number | null;
    /** Same `computeGrowth` contract as the other growth fields; `null` when the previous period had no base. */
    balance_growth: number | null;
  };
}

export interface RefundsSummary {
  total_refunds: number;
  subtotal_refunds: number;
  tax_refunds: number;
  shipping_refunds: number;
  /** Interest of credit sales given back: in `total_refunds`, not in `return_rate`. */
  interest_refunds: number;
  refunds_count: number;
  average_refund: number;
  /** % of the period's operating revenue. `null` = no revenue base (never 0 %). */
  return_rate: number | null;
  /** Refunds whose subtotal + tax + shipping does not add up to their amount. */
  inconsistent_refunds: number;
  previous_refunds_count: number;
  previous_total_refunds: number;
  previous_return_rate: number | null;
  /** Growth vs previous period; `null` = no base for comparison. */
  refunds_growth: number | null;
  refunds_count_growth: number | null;
  average_refund_growth: number | null;
  revenue_for_period: number;
  revenue_growth: number | null;
  by_reason: Array<{ reason: string | null; count: number; amount: number }>;
  top_products: Array<{
    product_id: number;
    product_name: string;
    refund_amount: number;
  }>;
  /** Amount and count per LOCAL store period (`YYYY-MM-DD` for day granularity). */
  series: Array<{ period: string; amount: number; count: number }>;
  /** QUI-1402 — returns settled without giving the units' money back; never part of `total_refunds`. */
  without_refund: {
    replaced_units: number;
    pending_units: number;
    customer_units: number;
    store_cost: number;
  };
}

/** One row of `GET /store/analytics/financial/refunds/without-refund`. */
export interface ReturnWithoutRefundRow {
  id: number;
  /** When it counts: the delivery if it was replaced, otherwise the decision. ISO instant; render in the store timezone. */
  created_at: string;
  order_id: number;
  order_number: string;
  product_name: string;
  quantity: number;
  decision: 'replace' | 'customer_assumes';
  replacement_status: 'pending' | 'delivered' | 'cancelled' | null;
  reason: string | null;
  store_cost: number;
  decided_by: string | null;
}

/** One row of `GET /store/analytics/financial/refunds/list`. */
export interface RefundListRow {
  id: number;
  /** ISO instant; render in the store timezone. */
  created_at: string | null;
  order_id: number;
  order_number: string | null;
  customer_name: string | null;
  amount: number;
  reason: string | null;
  state: string;
  refund_method: string | null;
}

/** QUI-1349 · «Devoluciones y cancelaciones». */
export interface ReversalGroup {
  key: string;
  label: string;
  count: number;
  amount: number;
}

export interface ReversalSignal {
  type: string;
  title: string;
  explanation: string;
  person: string;
  at: string;
  amount: number;
  orders: Array<{ order_id: number; order_number: string }>;
  orders_total: number;
}

export interface SaleReversalsSummary {
  is_restaurant: boolean;
  truncated: boolean;
  cancellations: {
    amount: number;
    items: number;
    sales: number;
    cancelled_orders: number;
    /** % of what was sold in the period; `null` = nothing sold. */
    rate: number | null;
    previous_amount: number;
    amount_growth: number | null;
    by_reason: ReversalGroup[];
    by_person: ReversalGroup[];
    by_seller: ReversalGroup[];
    by_product: ReversalGroup[];
    by_hour: ReversalGroup[];
    by_table: ReversalGroup[];
  };
  refunds: {
    amount: number;
    count: number;
    sales: number;
    previous_amount: number;
    amount_growth: number | null;
    median_minutes_since_payment: number | null;
    by_reason: ReversalGroup[];
    by_person: ReversalGroup[];
    by_collector: ReversalGroup[];
    by_method: ReversalGroup[];
    by_product: ReversalGroup[];
  };
  kitchen: {
    by_stage: ReversalGroup[];
    lost: { count: number; cost: number };
    returned: { count: number; cost: number };
    items_without_cost: number;
  } | null;
  review: { total: number; signals: ReversalSignal[] };
  people: Array<{ id: number; name: string }>;
}

export type ReversalView = 'sales' | 'cancellations' | 'kitchen' | 'refunds';

export interface ReversalMovement {
  key: string;
  kind: 'cancellation' | 'refund';
  scope: 'item' | 'units' | 'order' | 'refund';
  whole_order: boolean;
  product_name: string;
  quantity: number;
  amount: number;
  /** ISO instant; render in the store timezone. */
  at: string;
  reason: string | null;
  reason_label: string;
  person_name: string;
  stage: 'before_send' | 'sent' | 'ready' | 'delivered' | null;
  delivered_at: string | null;
  delivered_by: string | null;
  food: 'lost' | 'returned' | null;
  cost: number | null;
  refund_method: string | null;
  minutes_since_payment: number | null;
  /** QUI-1378 — delivered, cancelled and nobody said what happened to it. */
  unexplained?: boolean;
}

export interface ReversalSaleFields {
  order_id: number;
  order_number: string;
  sold_at: string | null;
  order_state: string | null;
  order_total: number;
  customer_name: string | null;
  table_name: string | null;
  seller_name: string;
  collector_name: string | null;
  payment_methods: string[];
}

export interface ReversalSale extends ReversalSaleFields {
  cancelled_amount: number;
  refunded_amount: number;
  last_at: string;
  movements: ReversalMovement[];
}

export type ReversalDetailRow = ReversalSaleFields & ReversalMovement;

export interface TaxSummary {
  period: { start_date: string; end_date: string };
  total_tax_collected: number;
  total_tax_refunded: number;
  /**
   * Net of every tax row (IVA + INC + ICA + retenciones) collected minus the
   * period's refunds. Historical definition kept for the export's "total a
   * pagar" column. It is NOT the DIAN posición (use `net_vat_position` for
   * the declaración) and it is NOT the "IVA neto" — it sums every tax type
   * and subtracts refunds, so the label is a legacy name preserved to avoid
   * breaking export consumers.
   */
  net_tax: number;
  /**
   * Base gravable EXENTA — suma de líneas en el período que NO tienen
   * `order_item_taxes`. Reportada aparte (defect 3) para que la "tarifa
   * efectiva" del bloque gravado no se diluya con productos exentos.
   */
  exempt_revenue: number;
  total_taxable_revenue: number;
  /**
   * Tasa efectiva sobre la base gravable. `null` (NOT 0) cuando el período
   * no tiene base gravable — mismo contrato que `computeGrowth(null)`. La UI
   * debe mostrar "sin base" en ese caso (never `0 %`).
   */
  effective_tax_rate: number | null;
  /**
   * DIAN posición — IVA generado en ventas. `0` cuando el período no tiene
   * ventas gravadas.
   */
  iva_generado: number;
  /** IVA devuelto a clientes, ya descontado en `net_vat_position`. */
  iva_devuelto?: number;
  /**
   * INC generado en ventas. `0` cuando el período no tiene INC.
   */
  inc_generado: number;
  /**
   * ICA generado en ventas. `0` cuando el período no tiene ICA.
   */
  ica_generado: number;
  /**
   * IVA descontable de compras (purchase_order_items.deductible_tax_amount)
   * sobre PURCHASE_COMMITTED_STATES. Crédito contra la obligación.
   */
  iva_descontable: number;
  /**
   * Sales-side retenciones practicadas (tax_type IN
   * ('withholding','reteiva','reteica')) sobre COMPLETED_SALE_STATES —
   * credit that reduces the store's obligation (the store is the
   * withholding agent on customer payments, so it has already moved the
   * money to the DIAN on its own behalf).
   */
  rete_practicadas: number;
  /**
   * Purchase-side retenciones sufridas (tax_type IN
   * ('withholding','reteiva','reteica')) sobre PURCHASE_COMMITTED_STATES —
   * also a credit that reduces the store's obligation (the supplier
   * already moved the money to the DIAN on the store's behalf).
   */
  rete_sufridas: number;
  /**
   * NET VAT POSITION — la cifra que la declaración DIAN cierra.
   * Positivo: saldo a cargo. Negativo: saldo a favor.
   * Fórmula: `iva_generado − iva_devuelto − iva_descontable − reteiva_sufrida`.
   * Definida en `analytics-metrics.contract.ts`
   * (`computeNetVatPosition`).
   */
  net_vat_position: number;
  breakdown: Array<{
    tax_name: string;
    tax_type: string | null;
    tax_rate: number;
    total_tax: number;
    taxable_amount: number;
    is_compound: boolean;
  }>;
}

// Cache entry interface
interface CacheEntry<T> {
  observable: T;
  lastFetch: number;
}

/**
 * Process-wide analytics cache.
 *
 * Module-level ON PURPOSE (it must survive component re-creation while the user
 * navigates between analytics views), which is exactly why the key MUST carry the
 * store scope: the backend derives the tenant from the session, so two stores ask
 * the same URL with the same params. Before the scope prefix existed, a
 * multi-store admin switching stores within the 60 s TTL was served the previous
 * store's numbers.
 */
const analyticsCache = new Map<string, CacheEntry<Observable<any>>>();

/** Store scope the cache currently holds; a change wipes it (see `withCache`). */
let lastCachedScope: string | null = null;
// QUI-1021: a store switch empties it, so a return to a store fetches again.
registerStoreSwitchReset(() => {
  analyticsCache.clear();
  lastCachedScope = null;
});

/**
 * Flag de invalidación cross-service: cuando un servicio externo (ej. Products
 * después de un create/update/delete) necesita que el cache descarte entries
 * obsoletas en el próximo read, llama `requestInvalidation()`. Se consume
 * dentro de `withCache` antes de evaluar cache y se resetea, así un read
 * "limpio" subsiguiente no se ve afectado.
 */
let invalidateRequested = false;

@Injectable({
  providedIn: 'root',
})
export class AnalyticsService {
  private http = inject(HttpClient);
  private readonly authFacade = inject(AuthFacade);
  private readonly CACHE_TTL = 60000; // 60 seconds for analytics

  private getApiUrl(endpoint: string): string {
    return `${environment.apiUrl}/store/analytics/${endpoint}`;
  }

  private buildParams(query: Record<string, any>): HttpParams {
    let params = new HttpParams();

    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null) {
        if (typeof value === 'object' && key === 'date_range') {
          const dateRange = value as DateRangeFilter;
          // QUI-609: the backend is the source of truth for "today" — it resolves
          // `date_preset` against `stores.timezone` via `localCalendarRange`.
          // Always forward the preset when present. Forward explicit dates for
          // `custom` and `day` (or when no preset was picked): a specific day
          // only exists as explicit dates; for any other preset the dates are
          // leftovers from the device clock, and forwarding them would defeat
          // the whole point of letting the backend resolve the range.
          if (dateRange.preset) {
            params = params.set('date_preset', dateRange.preset);
          }
          if (!dateRange.preset || dateRange.preset === 'custom' || dateRange.preset === 'day') {
            if (dateRange.start_date && dateRange.end_date) {
              params = params.set('date_from', dateRange.start_date);
              params = params.set('date_to', dateRange.end_date);
            }
          }
        } else {
          params = params.set(key, String(value));
        }
      }
    });

    return params;
  }

  /**
   * Store scope of the current session. The backend resolves the tenant from the
   * session, so the URL alone does NOT identify whose numbers a response holds —
   * the cache key has to say it.
   */
  private storeScopeKey(): string {
    const id = (this.authFacade.userStore() as any)?.id;
    return id != null ? `s${id}` : 's_';
  }

  /**
   * Marca el cache como invalidado. El siguiente read (vía `withCache`)
   * borra todas las entries del scope actual antes de evaluar cache.
   *
   * Pensado para que servicios externos (Products, Orders, etc.) llamen
   * este método después de mutaciones que afectan a los agregados de
   * analytics — sin acoplamiento directa: cada servicio conoce solo este
   * único entry point y la flag global se consume sincrónicamente.
   *
   * Uso típico desde ProductsService.create/update/delete:
   *   this.analyticsService.requestInvalidation();
   */
  requestInvalidation(): void {
    invalidateRequested = true;
  }

  private withCache<T>(
    key: string,
    factory: () => Observable<T>,
  ): Observable<T> {
    const scope = this.storeScopeKey();

    // A store switch invalidates EVERYTHING cached for the previous tenant. The
    // scope prefix alone would already make those entries unreachable; dropping
    // them also keeps the module-level Map from growing per visited store.
    if (scope !== lastCachedScope) {
      analyticsCache.clear();
      lastCachedScope = scope;
    }

    // Externo: invalidar todo el cache del scope cuando un servicio externo
    // (Products, Orders, etc.) llama `requestInvalidation()`. La flag se
    // consume acá y se resetea para no invalidar reads "limpios" subsiguientes.
    if (invalidateRequested) {
      analyticsCache.clear();
      invalidateRequested = false;
    }

    const scopedKey = `${scope}|${key}`;
    const now = Date.now();
    const cached = analyticsCache.get(scopedKey);

    if (cached && now - cached.lastFetch < this.CACHE_TTL) {
      return cached.observable as Observable<T>;
    }

    const observable$ = factory().pipe(
      // A failed request must not stay cached: shareReplay would replay the
      // error for the whole TTL and a "Reintentar" would never hit the API.
      catchError((err) => {
        if (analyticsCache.get(scopedKey)?.observable === observable$) {
          analyticsCache.delete(scopedKey);
        }
        return throwError(() => err);
      }),
      shareReplay({ bufferSize: 1, refCount: false }),
      tap(() => {
        const entry = analyticsCache.get(scopedKey);
        if (entry) entry.lastFetch = Date.now();
      }),
    );

    analyticsCache.set(scopedKey, { observable: observable$, lastFetch: now });
    return observable$;
  }

  // ==================== OVERVIEW ANALYTICS ====================

  getOverviewSummary(
    query: OverviewAnalyticsQueryDto = {},
  ): Observable<ApiResponse<OverviewSummary>> {
    const cacheKey = `overview-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<OverviewSummary>>(this.getApiUrl('overview/summary'), {
        params: this.buildParams(query),
      }),
    );
  }

  getOverviewTrends(
    query: OverviewAnalyticsQueryDto = {},
  ): Observable<ApiResponse<OverviewTrend[]>> {
    const cacheKey = `overview-trends-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<OverviewTrend[]>>(
        this.getApiUrl('overview/trends'),
        { params: this.buildParams(query) },
      ),
    );
  }

  // ==================== SALES ANALYTICS ====================

  getSalesSummary(
    query: SalesAnalyticsQueryDto = {},
  ): Observable<ApiResponse<SalesSummary>> {
    const cacheKey = `sales-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<SalesSummary>>(this.getApiUrl('sales/summary'), {
        params: this.buildParams(query),
      }),
    );
  }

  getSalesByProduct(
    query: SalesAnalyticsQueryDto = {},
  ): Observable<ApiResponse<SalesByProduct[]>> {
    const cacheKey = `sales-by-product-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<SalesByProduct[]>>(
        this.getApiUrl('sales/by-product'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getSalesByCategory(
    query: SalesAnalyticsQueryDto = {},
  ): Observable<ApiResponse<SalesByCategory[]>> {
    const cacheKey = `sales-by-category-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<SalesByCategory[]>>(
        this.getApiUrl('sales/by-category'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getSalesByPaymentMethod(
    query: SalesAnalyticsQueryDto = {},
  ): Observable<ApiResponse<SalesByPaymentMethod[]>> {
    const cacheKey = `sales-by-payment-method-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<SalesByPaymentMethod[]>>(
        this.getApiUrl('sales/by-payment-method'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getSalesTrends(
    query: SalesAnalyticsQueryDto = {},
  ): Observable<ApiResponse<SalesTrend[]>> {
    const cacheKey = `sales-trends-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<SalesTrend[]>>(
        this.getApiUrl('sales/trends'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getSalesByCustomer(
    query: SalesAnalyticsQueryDto = {},
  ): Observable<ApiResponse<SalesByCustomer[]>> {
    const cacheKey = `sales-by-customer-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<SalesByCustomer[]>>(
        this.getApiUrl('sales/by-customer'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getSalesByUser(
    query: SalesAnalyticsQueryDto = {},
  ): Observable<PaginatedResponse<SalesByUser>> {
    const cacheKey = `sales-by-user-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<PaginatedResponse<SalesByUser>>(
        this.getApiUrl('sales/by-user'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getSalesByDimension(
    query: SalesByDimensionQuery,
  ): Observable<SalesByDimensionResponse> {
    const cacheKey = `sales-by-dimension-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<SalesByDimensionResponse>(
        this.getApiUrl('sales/by-dimension'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getSalesByChannel(
    query: SalesAnalyticsQueryDto = {},
  ): Observable<ApiResponse<SalesByChannel[]>> {
    return this.http.get<ApiResponse<SalesByChannel[]>>(
      this.getApiUrl('sales/by-channel'),
      { params: this.buildParams(query) },
    );
  }

  // ==================== PRODUCTS ANALYTICS ====================

  getProductsSummary(
    query: ProductsAnalyticsQueryDto = {},
  ): Observable<ApiResponse<ProductsSummary>> {
    const cacheKey = `products-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<ProductsSummary>>(this.getApiUrl('products/summary'), {
        params: this.buildParams(query),
      }),
    );
  }

  getTopSellingProducts(
    query: ProductsAnalyticsQueryDto = {},
  ): Observable<ApiResponse<TopSellingProduct[]>> {
    const cacheKey = `products-top-sellers-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<TopSellingProduct[]>>(
        this.getApiUrl('products/top-sellers'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getProductsTrends(
    query: ProductsAnalyticsQueryDto = {},
  ): Observable<ApiResponse<ProductTrend[]>> {
    const cacheKey = `products-trends-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<ProductTrend[]>>(
        this.getApiUrl('products/trends'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getProductsTable(
    query: ProductsAnalyticsQueryDto = {},
  ): Observable<PaginatedResponse<ProductAnalyticsRow>> {
    const cacheKey = `products-table-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<PaginatedResponse<ProductAnalyticsRow>>(
        this.getApiUrl('products/table'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getProductProfitability(
    query: ProductsAnalyticsQueryDto = {},
  ): Observable<ApiResponse<ProfitabilityResponse>> {
    const cacheKey = `product-profitability-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<ProfitabilityResponse>>(
        this.getApiUrl('products/profitability'),
        { params: this.buildParams(query) },
      ),
    );
  }

  // ==================== INVENTORY ANALYTICS ====================

  getInventorySummary(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<InventorySummary>> {
    const cacheKey = `inventory-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<InventorySummary>>(
        this.getApiUrl('inventory/summary'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getStockLevels(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<StockLevelReport[]>> {
    return this.http.get<ApiResponse<StockLevelReport[]>>(
      this.getApiUrl('inventory/stock-levels'),
      { params: this.buildParams(query) },
    );
  }

  getLowStockAlerts(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<StockLevelReport[]>> {
    return this.http.get<ApiResponse<StockLevelReport[]>>(
      this.getApiUrl('inventory/low-stock'),
      { params: this.buildParams(query) },
    );
  }

  getStockMovements(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<StockMovementReport[]>> {
    const cacheKey = `inventory-movements-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<StockMovementReport[]>>(
        this.getApiUrl('inventory/movements'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getInventoryValuation(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<InventoryValuation[]>> {
    const cacheKey = `inventory-valuation-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<InventoryValuation[]>>(
        this.getApiUrl('inventory/valuation'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getInventoryAging(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<InventoryAging[]>> {
    const cacheKey = `inventory-aging-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<InventoryAging[]>>(
        this.getApiUrl('inventory/aging'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getExpiringProducts(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<ExpiringProduct[]>> {
    const cacheKey = `inventory-expiring-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<ExpiringProduct[]>>(
        this.getApiUrl('inventory/expiring'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getMovementSummary(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<MovementSummaryItem[]>> {
    const cacheKey = `inventory-movement-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<MovementSummaryItem[]>>(
        this.getApiUrl('inventory/movement-summary'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getMovementTrends(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<MovementTrend[]>> {
    const cacheKey = `inventory-movement-trends-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<MovementTrend[]>>(
        this.getApiUrl('inventory/movement-trends'),
        { params: this.buildParams(query) },
      ),
    );
  }

  /**
   * CP-low-stock-by-supplier / Phase H — pre-aggregated envelope for the
   * analytics shell (FB-06). Cache key MUST include `supplier_id` /
   * `category_id` / `date_from` / `date_to` so FB-07's
   * "drill-down from chart → report" works without leaking a previous
   * supplier's data through the cache.
   */
  getLowStockBySupplierAnalytics(
    query: Record<string, any> = {},
  ): Observable<ApiResponse<LowStockBySupplierAnalyticsEnvelope>> {
    const cacheKey = `inventory-low-stock-by-supplier-analytics-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<LowStockBySupplierAnalyticsEnvelope>>(
        this.getApiUrl('inventory/low-stock-by-supplier/analytics'),
        { params: this.buildParams(query) },
      ),
    );
  }

  /**
   * XLSX export for the "Stock Bajo por Proveedor" report.
   * Filters mirror the rows endpoint (`supplier_id`, `category_id`, `status`).
   */
  getIngredientConsumption(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<IngredientConsumptionAnalyticsRow[]>> {
    const cacheKey = `ingredient-consumption-${this.storeScopeKey()}-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<IngredientConsumptionAnalyticsRow[]>>(
        this.getApiUrl('inventory/ingredient-consumption'),
        { params: this.buildParams(query) },
      ),
    );
  }

  // ==================== MANUFACTURING (por planta) ====================

  getProductionByPlant(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<ProductionByPlantRow[]> & { meta?: { totals?: ProductionByPlantTotals } }> {
    const cacheKey = `production-by-plant-${this.storeScopeKey()}-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<ProductionByPlantRow[]> & { meta?: { totals?: ProductionByPlantTotals } }>(
        `${environment.apiUrl}/store/manufacturing/reports/production-by-plant`,
        { params: this.buildParams(query) },
      ),
    );
  }

  exportProductionByPlant(query: InventoryAnalyticsQueryDto = {}): Observable<Blob> {
    return this.http.get(`${environment.apiUrl}/store/manufacturing/reports/production-by-plant/export`, {
      params: this.buildParams(query),
      responseType: 'blob',
    });
  }

  getConsumptionByPlant(
    query: InventoryAnalyticsQueryDto = {},
  ): Observable<ApiResponse<ConsumptionByPlantRow[]> & { meta?: { totals?: ConsumptionByPlantTotals } }> {
    const cacheKey = `consumption-by-plant-${this.storeScopeKey()}-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<ConsumptionByPlantRow[]> & { meta?: { totals?: ConsumptionByPlantTotals } }>(
        `${environment.apiUrl}/store/manufacturing/reports/consumption-by-plant`,
        { params: this.buildParams(query) },
      ),
    );
  }

  // ==================== CUSTOMERS ANALYTICS ====================

  getCustomersSummary(
    query: CustomersAnalyticsQueryDto = {},
  ): Observable<ApiResponse<CustomersSummary>> {
    const cacheKey = `customers-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<CustomersSummary>>(this.getApiUrl('customers/summary'), {
        params: this.buildParams(query),
      }),
    );
  }

  getCustomersTrends(
    query: CustomersAnalyticsQueryDto = {},
  ): Observable<ApiResponse<CustomerTrend[]>> {
    return this.http.get<ApiResponse<CustomerTrend[]>>(
      this.getApiUrl('customers/trends'),
      { params: this.buildParams(query) },
    );
  }

  getTopCustomers(
    query: CustomersAnalyticsQueryDto = {},
  ): Observable<ApiResponse<TopCustomer[]>> {
    return this.http.get<ApiResponse<TopCustomer[]>>(
      this.getApiUrl('customers/top'),
      { params: this.buildParams(query) },
    );
  }

  getCustomersChannels(
    query: CustomersAnalyticsQueryDto = {},
  ): Observable<ApiResponse<CustomersByChannel>> {
    return this.http.get<ApiResponse<CustomersByChannel>>(
      this.getApiUrl('customers/channels'),
      { params: this.buildParams(query) },
    );
  }

  // ==================== ABANDONED CARTS ANALYTICS ====================

  getAbandonedCartsSummary(
    query: AbandonedCartsAnalyticsQueryDto = {},
  ): Observable<ApiResponse<AbandonedCartsSummary>> {
    const cacheKey = `abandoned-carts-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<AbandonedCartsSummary>>(
        this.getApiUrl('customers/abandoned-carts/summary'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getAbandonedCartsTrends(
    query: AbandonedCartsAnalyticsQueryDto = {},
  ): Observable<ApiResponse<AbandonedCartTrend[]>> {
    return this.http.get<ApiResponse<AbandonedCartTrend[]>>(
      this.getApiUrl('customers/abandoned-carts/trends'),
      { params: this.buildParams(query) },
    );
  }

  getAbandonedCartsByReason(
    query: AbandonedCartsAnalyticsQueryDto = {},
  ): Observable<ApiResponse<AbandonedCartByReason[]>> {
    return this.http.get<ApiResponse<AbandonedCartByReason[]>>(
      this.getApiUrl('customers/abandoned-carts/by-reason'),
      { params: this.buildParams(query) },
    );
  }

  // ==================== DISPATCH ANALYTICS ====================
  // PLAN-analytics-despachos-2026-09-12 / step 4. Cache keys carry the store
  // scope via `withCache` -> `storeScopeKey()` — see the class doc on
  // `analyticsCache` above; a scope-less key would leak numbers across
  // tenants when a multi-store admin switches stores within the TTL.

  getDispatchSummary(
    query: DispatchAnalyticsQueryDto = {},
  ): Observable<DispatchSummaryEnvelope> {
    const cacheKey = `dispatch-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<DispatchSummaryEnvelope>(this.getApiUrl('dispatch/summary'), {
        params: this.buildParams(query),
      }),
    );
  }

  getDispatchTrends(
    query: DispatchAnalyticsQueryDto = {},
  ): Observable<DispatchTrendsEnvelope> {
    const cacheKey = `dispatch-trends-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<DispatchTrendsEnvelope>(this.getApiUrl('dispatch/trends'), {
        params: this.buildParams(query),
      }),
    );
  }

  getDispatchFulfillment(
    query: DispatchAnalyticsQueryDto = {},
  ): Observable<DispatchFulfillmentEnvelope> {
    const cacheKey = `dispatch-fulfillment-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<DispatchFulfillmentEnvelope>(
        this.getApiUrl('dispatch/fulfillment'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getDispatchCollections(
    query: DispatchAnalyticsQueryDto = {},
  ): Observable<DispatchCollectionsEnvelope> {
    const cacheKey = `dispatch-collections-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<DispatchCollectionsEnvelope>(
        this.getApiUrl('dispatch/collections'),
        { params: this.buildParams(query) },
      ),
    );
  }

  // ==================== CUSTOMER RECEIVABLES (QUI-540) ====================

  getCustomerReceivables(
    query: Record<string, any> = {},
  ): Observable<PaginatedResponse<CustomerReceivableRow>> {
    const cacheKey = `customer-receivables-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<PaginatedResponse<CustomerReceivableRow>>(
        this.getApiUrl('customers/receivable'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getCustomerReceivablesSummary(
    query: Record<string, any> = {},
  ): Observable<ApiResponse<CustomerReceivablesSummary>> {
    const cacheKey = `customer-receivables-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<CustomerReceivablesSummary>>(
        this.getApiUrl('customers/receivable/summary'),
        { params: this.buildParams(query) },
      ),
    );
  }

  // ==================== PURCHASES ANALYTICS ====================

  getPurchasesSummary(
    query: any = {},
  ): Observable<ApiResponse<PurchasesSummary>> {
    const cacheKey = `purchases-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<PurchasesSummary>>(this.getApiUrl('purchases/summary'), {
        params: this.buildParams(query),
      }),
    );
  }

  getPurchasesBySupplier(
    query: any = {},
  ): Observable<PaginatedResponse<PurchasesBySupplier>> {
    const cacheKey = `purchases-by-supplier-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<PaginatedResponse<PurchasesBySupplier>>(
        this.getApiUrl('purchases/by-supplier'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getPurchaseTrends(
    query: any = {},
  ): Observable<PaginatedResponse<PurchaseTrendItem> & { summary?: PurchaseTrendsSummary }> {
    const cacheKey = `purchases-trends-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<PaginatedResponse<PurchaseTrendItem> & { summary?: PurchaseTrendsSummary }>(
        this.getApiUrl('purchases/trends'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getPayableAging(
    query: PayableAgingQuery = {},
  ): Observable<PaginatedResponse<PayableAgingRow>> {
    const cacheKey = `purchases-payable-aging-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<PaginatedResponse<PayableAgingRow>>(
        this.getApiUrl('purchases/payable-aging'),
        { params: this.buildParams(query) },
      ),
    );
  }

  // ==================== REVIEWS ANALYTICS ====================

  getReviewsSummary(
    query: any = {},
  ): Observable<ApiResponse<ReviewsSummary>> {
    const cacheKey = `reviews-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<ReviewsSummary>>(this.getApiUrl('reviews/summary'), {
        params: this.buildParams(query),
      }),
    );
  }

  getRatingTrend(
    query: any = {},
  ): Observable<ApiResponse<RatingTrendPoint[]>> {
    const cacheKey = `reviews-rating-trend-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<RatingTrendPoint[]>>(
        this.getApiUrl('reviews/rating-trend'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getReviewsByProduct(
    query: any = {},
  ): Observable<ApiResponse<ReviewsByProductRow[]>> {
    const cacheKey = `reviews-by-product-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<ReviewsByProductRow[]>>(this.getApiUrl('reviews/by-product'), {
        params: this.buildParams(query),
      }),
    );
  }

  getReviewsTrend(
    query: any = {},
  ): Observable<ApiResponse<ReviewsTrend>> {
    const cacheKey = `reviews-trend-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<ReviewsTrend>>(this.getApiUrl('reviews/trend'), {
        params: this.buildParams(query),
      }),
    );
  }

  // ==================== FINANCIAL ANALYTICS ====================

  getProfitLossSummary(
    query: any = {},
  ): Observable<ApiResponse<ProfitLossSummary>> {
    const cacheKey = `profit-loss-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<ProfitLossSummary>>(this.getApiUrl('financial/profit-loss'), {
        params: this.buildParams(query),
      }),
    );
  }

  getTaxSummary(
    query: any = {},
  ): Observable<ApiResponse<TaxSummary>> {
    const cacheKey = `tax-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<TaxSummary>>(this.getApiUrl('financial/tax-summary'), {
        params: this.buildParams(query),
      }),
    );
  }

  getRefundsSummary(
    query: any = {},
  ): Observable<ApiResponse<RefundsSummary>> {
    const cacheKey = `refunds-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<RefundsSummary>>(this.getApiUrl('financial/refunds'), {
        params: this.buildParams(query),
      }),
    );
  }

  getRefundsList(
    query: any = {},
  ): Observable<PaginatedResponse<RefundListRow>> {
    const cacheKey = `refunds-list-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<PaginatedResponse<RefundListRow>>(
        this.getApiUrl('financial/refunds/list'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getReturnsWithoutRefundList(
    query: Record<string, unknown> = {},
  ): Observable<PaginatedResponse<ReturnWithoutRefundRow>> {
    return this.withCache(`returns-without-refund-${JSON.stringify(query)}`, () =>
      this.http.get<PaginatedResponse<ReturnWithoutRefundRow>>(
        this.getApiUrl('financial/refunds/without-refund'),
        { params: this.buildParams(query) },
      ),
    );
  }

  /** QUI-1378 — cash sessions of the period, for the session filter. */
  getCashSessionOptions(params: {
    date_from: string;
    date_to: string;
  }): Observable<CashSessionOptionRow[]> {
    return this.http
      .get<ApiResponse<{ sessions: CashSessionOptionRow[] }>>(
        this.getApiUrl('sales/cash-session-options'),
        { params },
      )
      .pipe(map((response) => response.data?.sessions ?? []));
  }

  getSaleReversalsSummary(
    query: Record<string, unknown> = {},
  ): Observable<ApiResponse<SaleReversalsSummary>> {
    const cacheKey = `sale-reversals-summary-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<ApiResponse<SaleReversalsSummary>>(
        this.getApiUrl('financial/reversals/summary'),
        { params: this.buildParams(query) },
      ),
    );
  }

  getSaleReversalsList<T extends ReversalSale | ReversalDetailRow>(
    query: { view: ReversalView } & Record<string, unknown>,
  ): Observable<PaginatedResponse<T>> {
    const cacheKey = `sale-reversals-list-${JSON.stringify(query)}`;
    return this.withCache(cacheKey, () =>
      this.http.get<PaginatedResponse<T>>(this.getApiUrl('financial/reversals/list'), {
        params: this.buildParams(query),
      }),
    );
  }

  // ==================== EXPORTS ====================

  // ==================== EXCEL ====================

  /**
   * Excel de un reporte de `store/analytics`, con los mismos filtros de la
   * pantalla. `path` es la ruta de sus datos, p. ej. `sales/by-product`.
   */
  exportReport(path: string, query: Record<string, any> = {}): Observable<Blob> {
    return this.http.get(this.getApiUrl(`${path}/export`), {
      params: this.buildParams(query),
      responseType: 'blob',
    });
  }

  // ==================== CACHE MANAGEMENT ====================

  invalidateCache(prefix?: string): void {
    if (prefix) {
      for (const key of analyticsCache.keys()) {
        if (key.includes(prefix) || key.startsWith(prefix)) {
          analyticsCache.delete(key);
        }
      }
    } else {
      analyticsCache.clear();
    }
  }
}
