import { Inject, Injectable, Logger } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { Prisma } from '@prisma/client';
import type { PrismaClient, order_return_decisions } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import { AnalyticsQueryDto, Granularity } from '../dto/analytics-query.dto';
import { parseDateRange, getPreviousPeriod } from '../utils/date.util';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
  resolveLocalDateOnlyRange,
  localPeriodSql,
  enumerateLocalPeriodKeys,
} from '@common/utils/store-timezone.util';
import {
  COMPLETED_SALE_STATES,
  REVENUE_STATES,
  REFUND_RECOGNIZED_STATES,
  RECOGNIZED_EXPENSE_STATES,
  PURCHASE_COMMITTED_STATES,
  CASH_INCOME_PAYMENT_STATES,
  REFUND_CASH_OUT_STATES,
  SURPLUS_RETURNED_ROWS_SQL,
  REFUND_PENDING_STATES,
  EXPENSE_CASH_OUT_STATES,
  PASSTHROUGH_TAX_TYPES,
  CostCoverage,
  buildCostCoverage,
  computeGrowth,
  computeOperatingRevenue,
  computeNetVatPosition,
  computeEffectiveTaxRate,
  round2 as roundMoney,
  sqlStateList,
  lineCogsSql,
  REFUNDED_LINE_CLOSED_BY_CANCEL_SQL,
} from '../analytics-metrics.contract';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { UNBOOKED_REFUND_KEY } from '../../accounting/auto-entries/manual-refund-accounting.util';
import { REFUND_LEDGER_STATES } from '../../orders/order-flow/services/refund-calculation.service';
import { replacedFromStore } from '../../orders/order-flow/utils/return-decision.util';
import { CASH_CANCELLATION_NOTES } from '../../orders/shared/emptied-order.util';
import { SURPLUS_ABONO_REFERENCE } from '../../payments/utils/credit-payment-legs.util';
import {
  isServiceDepositSale,
  SERVICE_DEPOSIT_MOVEMENT_SOURCE,
} from '../../cash-registers/movements/movements.service';
import {
  cashMethodLabel,
  computeSalesByMethod,
} from '../../cash-registers/sessions/sales-by-method.util';

// Aggregated P&L tolerates 1-2 min of staleness → short TTL (ms).
const PROFIT_LOSS_CACHE_TTL_MS = 120_000;

/**
 * QUI-1402 — cost the sale carries for the units of a decision (`d` on line `oi`) that came
 * back sellable: the refunded-line rule of `aggregateRestockedCogs`. `returned_cost` is what
 * entered the stock, add-ons included, and the sale's own cost never had them.
 */
const RETURNED_SALE_COST_SQL = Prisma.sql`(CASE
  WHEN d.returned_cost > 0 AND (oi.cancelled_at IS NULL OR ${REFUNDED_LINE_CLOSED_BY_CANCEL_SQL})
  THEN ${lineCogsSql()} * LEAST(d.quantity::numeric / NULLIF(oi.quantity, 0), 1)
  ELSE 0 END)`;

// QUI-631 refunds list paging bounds.
const REFUNDS_LIST_DEFAULT_LIMIT = 20;
const REFUNDS_LIST_MAX_LIMIT = 100;
const REFUNDS_LIST_MAX_PAGE = 100_000;
/** QUI-543: max sessions per cash-sessions XLSX export (totals cover the whole range). */
export const CASH_SESSIONS_EXPORT_CAP = 10_000;

/** Grouping key for a financial-summary export row (the ReportBuilder lays out by section). */
export type FinancialExportSection =
  | 'meta'
  | 'revenue'
  | 'costs'
  | 'refunds'
  | 'expenses'
  | 'bottom_line';

/** How the ReportBuilder should interpret/format the populated value column of a row. */
export type FinancialMetricUnit =
  | 'currency'
  | 'percent'
  | 'count'
  | 'date'
  | 'text';

/**
 * One RAW financial-summary metric row (no pre-formatting). Exactly one value
 * column is populated per row, selected by `unit`; the rest are `null` so every
 * COLUMN stays single-typed (no mixed number/string/date columns in the emitted
 * sheet). Numeric `value` is 2-decimal rounded, `date` is a raw `Date` instant,
 * and `text` carries codes (e.g. currency). The ReportBuilder maps `metric` →
 * localized label and formats `value` according to `unit`.
 */
export interface FinancialSummaryExportRow {
  section: FinancialExportSection;
  metric: string;
  unit: FinancialMetricUnit;
  value: number | null;
  date: Date | null;
  text: string | null;
}

/**
 * One RAW tax-summary export row. `row_type` discriminates detail rows from the
 * TOTAL row and the two that close it like the screen: `refunded` («Impuestos
 * Devueltos») and `net` («Impuesto Neto» = TOTAL − devueltos). Every column is
 * single-typed: non-applicable cells of those rows are `null` (never `''`) so
 * numeric/boolean columns never turn mixed.
 * Monetary/rate values are 2-decimal rounded, and the TOTAL `tax_collected`
 * equals the SUM of the detail `tax_collected` values (reconciliation invariant).
 */
export interface TaxSummaryExportRow {
  row_type: 'detail' | 'total' | 'refunded' | 'net';
  tax_name: string;
  tax_type: string | null;
  tax_rate: number | null;
  taxable_amount: number | null;
  tax_collected: number;
  is_compound: boolean | null;
}

/**
 * One RAW cash-register-session export row. Money is `number` (2-decimal) and
 * dates are RAW `Date` instants — NOT formatted here (the ReportBuilder renders
 * them in the store timezone during the emission phase).
 */
export interface CashSessionExportRow {
  opened_at: Date;
  closed_at: Date | null;
  register_name: string | null;
  opened_by_name: string | null;
  closed_by_name: string | null;
  opening_amount: number;
  total_sales: number;
  total_expenses: number;
  expected_closing_amount: number;
  actual_closing_amount: number;
  difference: number;
  status: string;
  /**
   * QUI-543 — ventas de la sesión por método de pago, con la MISMA fuente que
   * el cierre de caja (`computeSalesByMethod`). Aditivo: la hoja «Detalle por
   * método» del XLSX es el aplanado de este arreglo.
   */
  payment_methods: CashSessionPaymentMethod[];
}

/** QUI-543 — un método de pago dentro de una sesión de caja. */
export interface CashSessionPaymentMethod {
  method: string;
  label: string;
  count: number;
  total: number;
}

/** QUI-543 — fila RAW de la hoja «Detalle por método» (sesión × método). */
export interface CashSessionMethodRow {
  register_name: string | null;
  opened_at: Date;
  closed_at: Date | null;
  opened_by_name: string | null;
  method: string;
  method_count: number;
  method_total: number;
}

/**
 * QUI-543 — totales del rango completo para el footer de la pantalla y del
 * XLSX (una sola fuente). `method_*` es el footer de la hoja 2: la suma de las
 * ventas por método, que por construcción es igual a `total_sales`.
 */
export interface CashSessionTotals {
  opening_amount: number;
  total_sales: number;
  total_expenses: number;
  expected_closing_amount: number;
  actual_closing_amount: number;
  difference: number;
  method_count: number;
  method_total: number;
}

/**
 * One RAW expense-summary row grouped by category (QUI-544).
 * Numeric amounts/counts are unformatted numbers (2-decimal rounded for money),
 * and dates are RAW Date instants (the ReportBuilder renders them in the store timezone).
 */
export interface ExpenseSummaryRow {
  category_name: string;
  expense_count: number;
  total_amount: number;
  avg_expense: number;
  last_expense_date: Date | null;
}

/**
 * Tax inside a refund (`r`) of an order (`o`): the one of its products plus the
 * one of the returned freight, which `tax_refund` does not carry. The income side
 * takes both out, so the exit must too (QUI-1418).
 */
const REFUND_PASSTHROUGH_TAX_SQL = Prisma.sql`(
  COALESCE(r.tax_refund, 0)
  + CASE WHEN o.shipping_tax_type::text IN (${sqlStateList([...PASSTHROUGH_TAX_TYPES])})
      THEN COALESCE(COALESCE(r.shipping_refund, 0) * COALESCE(o.shipping_tax_amount, 0)
        / NULLIF(o.shipping_cost, 0), 0)
      ELSE 0 END
)`;

/**
 * QUI-1418 — instalments of a sale registered in Cartera: money that came in with
 * no `payments` row. One with `payment_id` mirrors a payment already counted. One
 * given back by a cancellation is counted by `aggregateCancelledPaymentIncome`,
 * whatever the state of its refund, like a cancelled payment. One paid with the
 * customer's credit is left out: that money already came in with another payment.
 */
const carteraAbonosSql = (storeId: number) => Prisma.sql`
  SELECT ar.source_id AS order_id, abono.payment_date AS at, abono.amount
  FROM ar_payments abono
  INNER JOIN accounts_receivable ar ON ar.id = abono.accounts_receivable_id
  WHERE ar.store_id = ${storeId}
    AND ar.source_type IN ('credit_sale', 'order')
    AND abono.payment_id IS NULL
    AND NOT COALESCE(starts_with(abono.reference, ${SURPLUS_ABONO_REFERENCE}::text), false)
    AND NOT EXISTS (SELECT 1 FROM refunds given_back WHERE given_back.ar_payment_id = abono.id)`;

@Injectable()
export class FinancialAnalyticsService {
  private readonly logger = new Logger(FinancialAnalyticsService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  private readonly COMPLETED_STATES = [...COMPLETED_SALE_STATES];

  /**
   * `REVENUE_STATES` is now imported from the contract (line 17) — same
   * definition, single owner. The previous private field at this location
   * duplicated the contract and was removed by the Anchor PR rebase.
   *
   * Resolves the current request's store timezone (single source of truth).
   * Falls back to the default when there is no store context (e.g. the scoped
   * client would already reject such a call before reaching real data).
   */
  private async getStoreTimezone(): Promise<string> {
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      return DEFAULT_STORE_TIMEZONE;
    }
    return resolveStoreTimezone(this.prisma, context.store_id);
  }

  /**
   * SINGLE rounding policy for every numeric value this service emits. Delegates
   * to the contract's `round2` so the policy has ONE owner across analytics
   * rather than a private copy per service.
   */
  private round2(value: number): number {
    return roundMoney(value);
  }

  /** Resolve the entity used to read role-aware withholding records. */
  private async resolveTaxSummaryAccountingEntity(
    organizationId: number,
    storeId: number,
  ): Promise<number> {
    const organization = await this.prisma.organizations.findFirst({
      where: { id: organizationId },
      select: {
        fiscal_scope: true,
        operating_scope: true,
        account_type: true,
      },
    });
    if (!organization) {
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001);
    }

    const operatingScope =
      organization.operating_scope ||
      (organization.account_type === 'MULTI_STORE_ORG'
        ? 'ORGANIZATION'
        : 'STORE');
    const fiscalScope = organization.fiscal_scope || operatingScope;
    const entity = await this.prisma.accounting_entities.findFirst({
      where: {
        organization_id: organizationId,
        store_id: fiscalScope === 'ORGANIZATION' ? null : storeId,
        scope: operatingScope,
        fiscal_scope: fiscalScope,
        is_active: true,
      },
      select: { id: true },
    });
    if (!entity) {
      // Never substitute an org-wide or store-local entity when the fiscal
      // entity for this request cannot be resolved.
      throw new VendixHttpException(ErrorCodes.SYS_FORBIDDEN_001);
    }
    return entity.id;
  }

  async getTaxSummary(query: AnalyticsQueryDto) {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    // Scoped store-prisma client only exposes $queryRawUnsafe, not $queryRaw,
    // so we go through `withoutScope()` to use the safe `Prisma.sql` template
    // form and explicitly filter by store_id in the WHERE clause (the same
    // pattern used by `aggregateRevenueOrders` below for org-level reads).
    const context = RequestContextService.getContext();
    if (!context?.organization_id || !context.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;
    const accountingEntityId = await this.resolveTaxSummaryAccountingEntity(
      context.organization_id,
      storeId,
    );
    const rawClient: PrismaClient = this.prisma.withoutScope();

    // SAFE_STATE_REGEX-equivalent guard for the inlined IN list. SQLSTATE list
    // is also charset-validated by sqlStateList; this cast documents intent.
    const revenueStates = sqlStateList(REVENUE_STATES);
    const purchaseStates = sqlStateList(PURCHASE_COMMITTED_STATES);

    // QUI-630: GROUP BY on the per-tax rows in SQL — no more findMany of every
    // line into memory (defect 6). Base derived from each tax's own amount/rate
    // (defects 1+2), so a line with IVA + INC compounds correctly contributes its
    // IVA base and its INC base as two separate rows of the right size, not
    // `item_total` repeated. Tax type NULL is surfaced as 'unclassified' rather
    // than silently classified as 'iva' (defect 7). Orders state is
    // REVENUE_STATES: a fully returned sale keeps the tax it collected and its
    // refund takes it out through `refunds.tax_refund`. Leaving `refunded` out
    // subtracted that tax twice (QUI-1418).
    const taxRowsRead = rawClient.$queryRaw<Array<{
      tax_type: string;
      tax_name: string;
      tax_rate: string | number;
      is_compound: boolean;
      total_tax: string | number;
      taxable_amount: string | number;
    }>>(Prisma.sql`
      SELECT
        t.tax_type,
        t.tax_name,
        t.tax_rate,
        t.is_compound,
        SUM(t.tax_amount)::decimal AS total_tax,
        SUM(t.taxable_amount)::decimal AS taxable_amount
      FROM (
        SELECT
          COALESCE(oit.tax_type::text, 'unclassified') AS tax_type,
          oit.tax_name AS tax_name,
          oit.tax_rate AS tax_rate,
          COALESCE(oit.is_compound, false) AS is_compound,
          SUM(oit.tax_amount) AS tax_amount,
          CASE
            WHEN oit.tax_rate > 0
              -- F-117: order_item_taxes.tax_rate es Decimal(6,5) y guarda una
              -- FRACCION (0.19), nunca un porcentaje (19). Un divisor con un
              -- cien de mas en el denominador infla la base gravable 100x.
              -- El escritor (payments.service.ts roundRate) persiste la
              -- fraccion tal cual; aqui se deshace con el mismo divisor,
              -- sin reescalar.
              THEN SUM(oit.tax_amount) / oit.tax_rate
            ELSE 0
          END AS taxable_amount
        FROM order_item_taxes oit
        -- The join from order_item_taxes to order_items is a per-item fan-in
        -- (each tax row belongs to exactly one item); SUM aggregates per-tax rows
        -- AFTER GROUP BY, not order-level columns, so the order fan-out rule
        -- does not apply here.
        JOIN order_items oi ON oit.order_item_id = oi.id -- tz-audit:ignore
        JOIN orders o ON oi.order_id = o.id
        WHERE o.store_id = ${storeId}
          AND o.state IN (${revenueStates})
          AND o.created_at >= ${startDate}
          AND o.created_at <= ${endDate}
          -- F-117: excluir items cancelados — la consulta de ingresos gravados
          -- (revenueRows, mas abajo) ya lo hace; taxRows quedaba desalineada y
          -- podia contar el impuesto de una linea que la analitica de ingresos
          -- ya excluia.
          AND oi.cancelled_at IS NULL
        GROUP BY
          COALESCE(oit.tax_type::text, 'unclassified'),
          oit.tax_name,
          oit.tax_rate,
          COALESCE(oit.is_compound, false)
        UNION ALL
        -- Impuesto del envio: copia congelada en la orden (no vive en
        -- order_item_taxes). Siempre incluido en shipping_cost, asi que su
        -- base es shipping_cost - shipping_tax_amount (exacta, sin dividir).
        -- orders.shipping_tax_rate es FRACCION, como order_item_taxes.tax_rate.
        SELECT
          COALESCE(o.shipping_tax_type::text, 'unclassified') AS tax_type,
          COALESCE(o.shipping_tax_name, 'Impuesto envío') AS tax_name,
          COALESCE(o.shipping_tax_rate, 0) AS tax_rate,
          false AS is_compound,
          SUM(o.shipping_tax_amount) AS tax_amount,
          SUM(o.shipping_cost - o.shipping_tax_amount) AS taxable_amount
        FROM orders o
        WHERE o.store_id = ${storeId}
          AND o.state IN (${revenueStates})
          AND o.created_at >= ${startDate}
          AND o.created_at <= ${endDate}
          AND o.shipping_tax_amount > 0
        GROUP BY
          COALESCE(o.shipping_tax_type::text, 'unclassified'),
          COALESCE(o.shipping_tax_name, 'Impuesto envío'),
          COALESCE(o.shipping_tax_rate, 0)
      ) t
      GROUP BY t.tax_type, t.tax_name, t.tax_rate, t.is_compound
    `);

    // Defect 3: separate the period's line totals into "items that carry at
    // least one tax row" (taxable_revenue) and "items that carry none"
    // (exempt_revenue). The OLD code summed ALL `order_items.total_price`
    // regardless of whether the item had taxes, which dragged the effective
    // tax rate DOWN whenever the catalog contained any exempt product.
    const revenueRowsRead = rawClient.$queryRaw<Array<{
      taxable_revenue: string | number;
      exempt_revenue: string | number;
    }>>(Prisma.sql`
      SELECT
        (
          COALESCE(SUM(CASE WHEN taxed.id IS NOT NULL THEN oi.total_price END), 0)
          -- Base gravada del envio con impuesto (shipping_cost es bruto).
          + (
            SELECT COALESCE(SUM(so.shipping_cost - so.shipping_tax_amount), 0)
            FROM orders so
            WHERE so.store_id = ${storeId}
              AND so.state IN (${revenueStates})
              AND so.created_at >= ${startDate}
              AND so.created_at <= ${endDate}
              AND so.shipping_tax_amount > 0
          )
        )::decimal
          AS taxable_revenue,
        COALESCE(SUM(CASE WHEN taxed.id IS NULL THEN oi.total_price END), 0)::decimal
          AS exempt_revenue
      FROM order_items oi
      JOIN orders o ON oi.order_id = o.id
      LEFT JOIN LATERAL (
        SELECT oit.id
        FROM order_item_taxes oit
        WHERE oit.order_item_id = oi.id
        LIMIT 1
      ) AS taxed ON true
      WHERE o.store_id = ${storeId}
        AND o.state IN (${revenueStates})
        AND o.created_at >= ${startDate}
        AND o.created_at <= ${endDate}
        -- [resid-fiscal] — Excluir ítems cancelados (D2). El reporte de
        -- ingresos grava/exenta se arma desde líneas; un cancelado entraría
        -- como ingreso inexistente y desvía la base gravable.
        AND oi.cancelled_at IS NULL
    `);

    // The following legacy purchase-order aggregate supplies only the
    // operational IVA-descontable estimate. Role-aware withholdings come from
    // withholding_calculations below; neither source is a supplier-document
    // reconciled fiscal declaration dataset.
    //
    // KNOWN LIMITATION: the INNER JOIN to inventory_locations silently drops
    // any purchase_order whose location_id was deleted (FK not ON DELETE
    // RESTRICT). We detect the orphan count via a parallel LEFT JOIN
    // probe and log a warning so the discrepancy is visible in app logs;
    // the data is still NOT counted into the aggregate (a LEFT JOIN would
    // risk including orphaned rows that actually belong to a DIFFERENT store,
    // which is worse than under-counting). Follow-up ticket: enforce FK
    // ON DELETE RESTRICT and treat orphans as a data-integrity error.
    const orphanRowsRead = rawClient.$queryRaw<Array<{ orphan_count: bigint | number }>>(
      Prisma.sql`
        SELECT COUNT(*) AS orphan_count
        FROM purchase_orders po
        LEFT JOIN inventory_locations il ON po.location_id = il.id
        WHERE po.status IN (${purchaseStates})
          AND po.created_at >= ${startDate}
          AND po.created_at <= ${endDate}
          AND il.id IS NULL
      `,
    );
    const purchaseTaxRowsRead = rawClient.$queryRaw<Array<{
      tax_type: string;
      deductible_tax: string | number;
    }>>(Prisma.sql`
      SELECT
        COALESCE(poi.tax_type::text, 'unclassified') AS tax_type,
        SUM(poi.deductible_tax_amount)::decimal AS deductible_tax
      FROM purchase_order_items poi
      -- purchase_orders.created_at is an INSTANTE (not a midnight business
      -- date), so the tz-aware parseDateRange window is correct.
      JOIN purchase_orders po ON poi.purchase_order_id = po.id -- tz-audit:ignore
      JOIN inventory_locations il ON po.location_id = il.id
      WHERE il.store_id = ${storeId}
        AND po.status IN (${purchaseStates})
        AND po.created_at >= ${startDate}
        AND po.created_at <= ${endDate}
      GROUP BY COALESCE(poi.tax_type::text, 'unclassified')
    `);

    // Tax refunds remain on the `refunds` table (cross-period subtraction is a
    // known limitation, see ticket defect 5 — handling refund-period match is
    // out of scope for this ticket).
    const taxRefundsRead = this.prisma.refunds.aggregate({
      where: {
        state: { in: ['completed', 'approved'] },
        created_at: { gte: startDate, lte: endDate },
      },
      _sum: {
        tax_refund: true,
      },
    });
    // `taxRows` already leaves cancelled lines out, so their refunded tax must
    // not be subtracted again from `net_tax`.
    const cancelledLineRefundsRead = this.aggregateCancelledLineRefunds(
      storeId,
      startDate,
      endDate,
    );

    const refundedTaxPartsRead = this.aggregateRefundedTaxParts(
      storeId,
      startDate,
      endDate,
    );

    // Withholding role/type is sourced from its canonical ledger, not inferred
    // from tax_type rows on sales or purchase items. This operational report
    // uses captured created_at; the fiscal declaration owns the final legal
    // period and eligibility rules.
    const withholdingGroupsRead = this.prisma.withholding_calculations.groupBy({
      by: ['role', 'withholding_type'],
      where: {
        organization_id: context.organization_id,
        store_id: context.store_id,
        accounting_entity_id: accountingEntityId,
        created_at: { gte: startDate, lte: endDate },
      },
      _sum: { withholding_amount: true },
    });

    // QUI-1396: none of these reads needs another's result, so they go together
    // instead of one after the other.
    const [
      taxRows,
      revenueRows,
      orphanRows,
      purchaseTaxRows,
      taxRefunds,
      cancelledLineRefunds,
      refundedTaxParts,
      withholdingGroups,
    ] = await Promise.all([
      taxRowsRead,
      revenueRowsRead,
      orphanRowsRead,
      purchaseTaxRowsRead,
      taxRefundsRead,
      cancelledLineRefundsRead,
      refundedTaxPartsRead,
      withholdingGroupsRead,
    ]);

    const orphanCount = Number(orphanRows[0]?.orphan_count ?? 0);
    if (orphanCount > 0) {
      this.logger.warn(
        `getTaxSummary: ${orphanCount} purchase_order(s) in store_id=${storeId} ` +
          `period ${startDate.toISOString()}..${endDate.toISOString()} reference a ` +
          `deleted inventory_location. Their tax rows are EXCLUDED from the ` +
          `aggregate (inner join), so the operational estimate may be incomplete. ` +
          `See QUI-630 follow-up for the FK enforcement fix.`,
      );
    }

    const taxableRevenue = Number(revenueRows[0]?.taxable_revenue ?? 0);
    const exemptRevenue = Number(revenueRows[0]?.exempt_revenue ?? 0);

    // QUI-1418: only the tax of sales that ARE in the collected figure, so that
    // collected − refunded is the net on screen. The tax of a taxed freight is
    // collected too, and `tax_refund` does not carry it.
    const totalTaxRefunded = this.round2(
      Number(taxRefunds._sum.tax_refund ?? 0) -
        cancelledLineRefunds.tax +
        refundedTaxParts.shipping,
    );
    const ivaDevuelto = this.round2(refundedTaxParts.iva);

    // DATA-CELL-2: round each breakdown row FIRST, then derive the collected
    // total from the SUM of those rounded rows. Previously the total accumulated
    // the raw item-level `tax_amount_item` (unrounded) while the breakdown rows
    // were rounded, so the export's TOTAL row could differ from the sum of its
    // detail rows by cents. Deriving the total from the rounded breakdown
    // guarantees the reconciliation invariant
    // `sum(breakdown[].total_tax) === total_tax_collected`.
    const breakdown = taxRows.map((b) => ({
      tax_name: b.tax_name,
      tax_type: b.tax_type,
      // FRACCIÓN (0.08 = 8%); el XLSX `percent` la necesita así; la pantalla la
      // convierte con transform. 5 decimales = Decimal(6,5) de la columna
      // (round2 la aplastaba: 0.08 -> 0.08 pero 0.00966 -> 0.01).
      tax_rate: Math.round(Number(b.tax_rate) * 1e5) / 1e5,
      total_tax: this.round2(Number(b.total_tax)),
      taxable_amount: this.round2(Number(b.taxable_amount)),
      is_compound: b.is_compound,
    }));
    const totalTaxCollected = this.round2(
      breakdown.reduce((sum, b) => sum + b.total_tax, 0),
    );
    const taxableRevenueRounded = this.round2(taxableRevenue);
    const exemptRevenueRounded = this.round2(exemptRevenue);

    // Keep the typed sales breakdown for reporting; the IVA position below
    // consumes IVA only. INC and ICA remain independent tax dimensions.
    const ivaGenerado = this.sumTaxByType(breakdown, 'iva');
    const incGenerado = this.sumTaxByType(breakdown, 'inc');
    const icaGenerado = this.sumTaxByType(breakdown, 'ica');
    const ivaDescontable = this.round2(
      purchaseTaxRows
        .filter((r) => r.tax_type === 'iva')
        .reduce((sum, r) => sum + Number(r.deductible_tax ?? 0), 0),
    );
    const sumWithholdingRole = (role: 'practiced' | 'suffered') =>
      this.round2(
        withholdingGroups
          .filter((group) => group.role === role)
          .reduce(
            (sum, group) => sum + Number(group._sum.withholding_amount ?? 0),
            0,
          ),
      );
    const retePracticadas = sumWithholdingRole('practiced');
    const reteSufridas = sumWithholdingRole('suffered');
    const reteivaSufrida = this.round2(
      withholdingGroups
        .filter(
          (group) =>
            group.role === 'suffered' && group.withholding_type === 'reteiva',
        )
        .reduce(
          (sum, group) => sum + Number(group._sum.withholding_amount ?? 0),
          0,
        ),
    );

    // IVA-only operational estimate, not the final DIAN declaration balance.
    const netVatPosition = this.round2(
      computeNetVatPosition({
        iva_generado: ivaGenerado,
        iva_devuelto: ivaDevuelto,
        iva_descontable: ivaDescontable,
        reteiva_sufrida: reteivaSufrida,
      }),
    );

    // Effective tax rate stays null (NOT 0) when the period has no taxable
    // revenue — matches the contract's `computeGrowth(null)` semantics and
    // prevents a flat "0 %" badge from masking an empty period.
    const effectiveTaxRateValue = computeEffectiveTaxRate(
      totalTaxCollected,
      taxableRevenueRounded,
    );

    return {
      // Sales-side collected (revenue side of the declaración).
      total_tax_collected: totalTaxCollected,
      total_tax_refunded: totalTaxRefunded,
      total_taxable_revenue: taxableRevenueRounded,
      exempt_revenue: exemptRevenueRounded,
      // Per-tax-type breakdown for the DIAN declaración (QUI-630 defect 4).
      iva_generado: ivaGenerado,
      /** IVA returned to customers, already taken out of `net_vat_position`. */
      iva_devuelto: ivaDevuelto,
      inc_generado: incGenerado,
      ica_generado: icaGenerado,
      iva_descontable: ivaDescontable,
      rete_practicadas: retePracticadas,
      rete_sufridas: reteSufridas,
      reteiva_sufrida: reteivaSufrida,
      /**
       * IVA-only operational estimate. It excludes INC/ICA, retefuente,
       * reteICA and practiced withholdings; final settlement is fiscal-owned.
       */
      net_vat_position: netVatPosition,
      /**
       * `net_tax` — net of every tax row minus customer refunds. Historical
       * definition kept for the export's "total a pagar" column. It is NOT
       * the DIAN posición (use `net_vat_position` for the declaración) and
       * it is NOT the "IVA neto" — it sums every tax type (IVA + INC + ICA
       * + retenciones) collected over the period, then subtracts the
       * period's refunds. The label carries the legacy name to avoid
       * breaking the export consumers.
       */
      net_tax: this.round2(totalTaxCollected - totalTaxRefunded),
      /**
       * Effective rate as a percentage of taxable revenue. `null` (NOT `0`)
       * when the period has no taxable revenue — matches the contract's
       * `computeGrowth(null)` semantics.
       */
      effective_tax_rate:
        effectiveTaxRateValue === null ? null : this.round2(effectiveTaxRateValue),
      breakdown,
    };
  }

  /**
   * Sums the `total_tax` field across the rounded breakdown rows for a
   * specific `tax_type`. Used to derive `iva_generado` / `inc_generado` /
   * `ica_generado` from the per-tax-name detail rows without re-querying the DB.
   */
  private sumTaxByType(
    breakdown: ReadonlyArray<{ tax_type: string | null; total_tax: number }>,
    taxType: string,
  ): number {
    return this.round2(
      breakdown
        .filter((b) => b.tax_type === taxType)
        .reduce((sum, b) => sum + b.total_tax, 0),
    );
  }

  /**
   * QUI-543 — canonical cash-session row. SINGLE mapper for the screen preview
   * (`getCashSessionsReport`) and the XLSX export (`getCashSessionsForExport`):
   * same keys as the `cash-sessions` registry entry, money as round2 numbers
   * and dates as RAW instants (the screen serializes to ISO; the ReportBuilder
   * renders in the store TZ). Never map these rows anywhere else.
   */
  private mapCashSessionRow(s: {
    status: string;
    opened_at: Date;
    closed_at: Date | null;
    opening_amount: Prisma.Decimal | number | null;
    expected_closing_amount: Prisma.Decimal | number | null;
    actual_closing_amount: Prisma.Decimal | number | null;
    difference: Prisma.Decimal | number | null;
    register?: { name: string } | null;
    opened_by_user?: { first_name: string; last_name: string } | null;
    closed_by_user?: { first_name: string; last_name: string } | null;
    movements: Array<{
      type: string;
      amount: Prisma.Decimal | number | null;
      payment_method?: string | null;
      source_type?: string | null;
    }>;
  }): CashSessionExportRow {
    // A booking deposit sits in the drawer as `sale` but is not a sale (S14).
    const totalSales = s.movements
      .filter((m) => m.type === 'sale' && !isServiceDepositSale(m))
      .reduce((sum, m) => sum + Number(m.amount || 0), 0);
    // QUI-543: «Salidas de caja». The enum has no `expense` type (the old
    // filter always summed 0); drawer outflows are `cash_out`, the same
    // movements the closing subtracts from the expected cash.
    const totalExpenses = s.movements
      .filter((m) => m.type === 'cash_out')
      .reduce((sum, m) => sum + Number(m.amount || 0), 0);

    return {
      // RAW instants — do NOT format here (emission phase renders in TZ).
      opened_at: s.opened_at,
      closed_at: s.closed_at ?? null,
      register_name: s.register?.name ?? null,
      opened_by_name: s.opened_by_user
        ? `${s.opened_by_user.first_name} ${s.opened_by_user.last_name}`
        : null,
      closed_by_name: s.closed_by_user
        ? `${s.closed_by_user.first_name} ${s.closed_by_user.last_name}`
        : null,
      opening_amount: this.round2(Number(s.opening_amount || 0)),
      total_sales: this.round2(totalSales),
      total_expenses: this.round2(totalExpenses),
      expected_closing_amount: this.round2(
        Number(s.expected_closing_amount || 0),
      ),
      actual_closing_amount: this.round2(Number(s.actual_closing_amount || 0)),
      difference: this.round2(Number(s.difference || 0)),
      status: s.status,
      payment_methods: computeSalesByMethod(s.movements).map((m) => ({
        method: m.method,
        label: cashMethodLabel(m.method),
        count: m.count,
        total: this.round2(m.total),
      })),
    };
  }

  /**
   * QUI-543 — select shared by the screen and the export (same payload →
   * same canonical rows).
   */
  private readonly cashSessionSelect = {
    status: true,
    opened_at: true,
    closed_at: true,
    opening_amount: true,
    expected_closing_amount: true,
    actual_closing_amount: true,
    difference: true,
    register: { select: { name: true } },
    opened_by_user: { select: { first_name: true, last_name: true } },
    closed_by_user: { select: { first_name: true, last_name: true } },
    movements: {
      select: {
        type: true,
        amount: true,
        payment_method: true,
        source_type: true,
      },
    },
  } satisfies Prisma.cash_register_sessionsSelect;

  /**
   * QUI-543 — totals of EVERY session opened in the range (not the visible
   * page). Single source for the screen footer and the XLSX totals row.
   * Movements go through the same store-scoped client; the deposit exclusion
   * is null-safe (`source_type <> x` alone would drop NULL rows in SQL).
   */
  private async getCashSessionTotals(
    startDate: Date,
    endDate: Date,
  ): Promise<CashSessionTotals> {
    const openedInRange = { opened_at: { gte: startDate, lte: endDate } };
    const [sessionsAgg, salesAgg, cashOutAgg] = await Promise.all([
      this.prisma.cash_register_sessions.aggregate({
        where: openedInRange,
        _sum: {
          opening_amount: true,
          expected_closing_amount: true,
          actual_closing_amount: true,
          difference: true,
        },
      }),
      this.prisma.cash_register_movements.aggregate({
        where: {
          type: 'sale',
          session: openedInRange,
          OR: [
            { source_type: null },
            { source_type: { not: SERVICE_DEPOSIT_MOVEMENT_SOURCE } },
          ],
        },
        _sum: { amount: true },
        _count: { id: true },
      }),
      this.prisma.cash_register_movements.aggregate({
        where: { type: 'cash_out', session: openedInRange },
        _sum: { amount: true },
      }),
    ]);

    const sum = sessionsAgg._sum ?? {};
    const totalSales = this.round2(Number(salesAgg._sum?.amount || 0));
    return {
      opening_amount: this.round2(Number(sum.opening_amount || 0)),
      total_sales: totalSales,
      total_expenses: this.round2(Number(cashOutAgg._sum?.amount || 0)),
      expected_closing_amount: this.round2(
        Number(sum.expected_closing_amount || 0),
      ),
      actual_closing_amount: this.round2(Number(sum.actual_closing_amount || 0)),
      difference: this.round2(Number(sum.difference || 0)),
      method_count: salesAgg._count?.id || 0,
      method_total: totalSales,
    };
  }

  /** QUI-543 — sheet 2 rows: one per session × payment method. */
  private toCashSessionMethodRows(
    sessions: CashSessionExportRow[],
  ): CashSessionMethodRow[] {
    return sessions.flatMap((s) =>
      s.payment_methods.map((m) => ({
        register_name: s.register_name,
        opened_at: s.opened_at,
        closed_at: s.closed_at,
        opened_by_name: s.opened_by_name,
        method: m.label,
        method_count: m.count,
        method_total: m.total,
      })),
    );
  }

  async getCashSessionsReport(query: AnalyticsQueryDto) {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);
    const page = query.page || 1;
    const limit = query.limit || 20;

    // QUI-543: select the SAME payload as the XLSX export so the screen maps
    // through the shared canonical mapper (pantalla == archivo).
    const [totalCount, sessions, totals] = await Promise.all([
      this.prisma.cash_register_sessions.count({
        where: {
          opened_at: { gte: startDate, lte: endDate },
        },
      }),
      this.prisma.cash_register_sessions.findMany({
        where: {
          opened_at: { gte: startDate, lte: endDate },
        },
        select: this.cashSessionSelect,
        orderBy: { opened_at: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.getCashSessionTotals(startDate, endDate),
    ]);

    // QUI-543: canonical rows via the shared mapper — the same keys the XLSX
    // export emits, plus `payment_methods` (sheet 2 source).
    const data = sessions.map((s) => this.mapCashSessionRow(s));

    return {
      data,
      // Footer totals over the WHOLE range (same source as the XLSX totals).
      totals,
      meta: {
        pagination: {
          total: totalCount,
          page,
          limit,
          total_pages: Math.ceil(totalCount / limit),
        },
      },
    };
  }

  async getProfitLossSummary(query: AnalyticsQueryDto) {
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;

    // Tenant + period scoped key: store_id isolates the tenant; the date-range
    // inputs (preset/from/to) capture the period. Relative presets like "today"
    // keep a stable key and rely on the short TTL for freshness.
    // `v4` = payload shape that carries the CASH BASIS `cash` block the four
    // dashboard cards read (income / net_profit / balance / expenses_paid plus
    // their sub-label figures), on top of the v3 accrual shape
    // (revenue.total_invoiced, bottom_line.balance, comparison.balance). Bumped
    // with the shape so a rolling deploy cannot serve a v3-shaped object to a
    // frontend that reads `cash.*` and would render every card as 0.
    // `v5` (C.10 CP-pos-exclusive-tax-double-charge): P1 moves subtotal_amount
    // ~19% on exclusive-tax lines. Old v4 entries would keep serving the
    // inflated figures on financial cards — bump the key for visibility, no
    // calculation logic changes.
    // `v6` (QUI-1056): COGS is now net of restocked refunds — same shape plus
    // `restocked_cogs`; bumped so cached v5 figures stop serving the old COGS.
    // `v7`: refunds of lines cancelled before delivery are no longer
    // subtracted twice — same shape, different figures.
    // `v8` (QUI-1418): the money returned by a cancelled sale also counts as
    // money that came in — same shape, different figures.
    const cacheKey = `analytics:financial:profit-loss:v8:${storeId}:${query.date_preset ?? '_'}:${query.date_from ?? '_'}:${query.date_to ?? '_'}`;
    const cached =
      await this.cache.get<
        Awaited<ReturnType<FinancialAnalyticsService['computeProfitLossSummary']>>
      >(cacheKey);
    if (cached) return cached;

    const result = await this.computeProfitLossSummary(query, storeId);
    await this.cache.set(cacheKey, result, PROFIT_LOSS_CACHE_TTL_MS);
    return result;
  }

  /**
   * Bug 5/11 — Invalida todas las entradas del cache `profit-loss:v8:*` para
   * un store. Usado por `FinancialAnalyticsCacheInvalidationListener` cuando
   * llega `expense.state_changed`, `payment.received`, `refund.completed` o
   * `credit.surplus_resolved`.
   *
   * Implementación defensiva: el store real es Redis vía `cache-manager-ioredis-yet`.
   * Esa librería expone `store.keys(pattern)` (NO `store.keys()` sin arg — eso
   * lanza TypeError). Pasamos el pattern prefijo del store. Si el store no
   * expone `keys` con pattern, hacemos fallback a `client.keys()` (ioredis) o
   * `reset()` (cache-manager v5). El catch final evita bloquear el flujo.
   */
  async invalidateCache(storeId: number, prefix = 'profit-loss'): Promise<void> {
    const keyPrefix = `analytics:financial:${prefix}:v8:${storeId}:`;
    const pattern = `${keyPrefix}*`;
    try {
      const store: any = (this.cache as any).store;
      let keys: string[] = [];
      if (store && typeof store.keys === 'function') {
        // ioredis-yet adapter: keys(pattern) requerido.
        // Inline in-memory store: keys() sin arg → todas.
        keys = (await store.keys(pattern)) ?? (await store.keys()) ?? [];
      } else if (store && store.client && typeof store.client.keys === 'function') {
        // Fallback: ioredis directo.
        keys = await store.client.keys(pattern);
      } else if (typeof (this.cache as any).reset === 'function') {
        // Fallback agresivo: reset completo.
        await (this.cache as any).reset();
        return;
      }
      if (keys.length === 0) return;
      await Promise.all(keys.map((k) => this.cache.del(k)));
      this.logger.log(
        `Cache invalidated ${keys.length} keys for store ${storeId} (prefix=${prefix})`,
      );
    } catch (err) {
      // No bloquear el flujo principal si el cache no se puede invalidar.
      // El TTL de 120s actúa como red de seguridad.
      this.logger.warn(
        `Cache invalidation skipped for store ${storeId}: ${(err as Error).message}`,
      );
    }
  }

  /**
   * Order-level monetary aggregate for one window, over {@link REVENUE_STATES}.
   */
  private async aggregateRevenueOrders(startDate: Date, endDate: Date) {
    return this.prisma.orders.aggregate({
      where: {
        state: { in: REVENUE_STATES },
        created_at: { gte: startDate, lte: endDate },
      },
      _sum: {
        subtotal_amount: true,
        discount_amount: true,
        tax_amount: true,
        shipping_cost: true,
        shipping_tax_amount: true,
        grand_total: true,
      },
      _count: {
        id: true,
      },
    });
  }

  /**
   * COGS for one window, plus the counters that make it auditable.
   *
   * Must be computed in SQL: `SUM(a) * SUM(b) != SUM(a * b)` — cost is multiplied
   * per line before summing. `units_without_cost` rides along because
   * `COALESCE(cost_price, 0)` turns "cost unknown" into "cost zero", which is
   * indistinguishable from a real 100 % margin. `withoutScope()` is required
   * ($queryRaw is not on the scoped client); `storeId` is validated by the caller
   * and pinned in the WHERE clause, and the state list comes from the contract.
   */
  private async aggregateCogs(
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<{ cogs: number; coverage: CostCoverage }> {
    const states = sqlStateList(REVENUE_STATES);
    // QUI-631: typed handle for the raw query — same TS2347 fix as
    // inventory-analytics and sales-analytics. The scoped client's
    // withoutScope() returns `any` after the cast, which prevents the
    // generic on $queryRaw<T> from resolving.
    const untypedFinancial = (this.prisma.withoutScope() as any) as {
      $queryRaw: <T>(query: any) => Promise<T>;
    };
    const rows = await untypedFinancial.$queryRaw<
      Array<{ cogs: unknown; units: unknown; units_without_cost: unknown }>
    >(
      Prisma.sql`
      SELECT
        COALESCE(SUM(${lineCogsSql()}), 0) AS cogs,
        COALESCE(SUM(oi.quantity), 0) AS units,
        COALESCE(SUM(CASE WHEN oi.cost_price IS NULL THEN oi.quantity ELSE 0 END), 0) AS units_without_cost
      FROM order_items oi
      INNER JOIN orders o ON o.id = oi.order_id
      WHERE o.store_id = ${storeId}
        AND o.created_at >= ${startDate}
        AND o.created_at <= ${endDate}
        -- [resid-fiscal] — Excluir cancelados del COGS. Un ítem cancelado
        -- antes de fire revierte stock (cancellation_type='before_fire'),
        -- pero su línea seguía sumando COGS al reporte — eso descuadra la
        -- utilidad bruta.
        AND ((o.state IN (${states}) AND oi.cancelled_at IS NULL)
          OR ${REFUNDED_LINE_CLOSED_BY_CANCEL_SQL})
    `);
    const row = rows[0];
    return {
      cogs: Number(row?.cogs ?? 0),
      coverage: buildCostCoverage(
        Number(row?.units ?? 0),
        Number(row?.units_without_cost ?? 0),
      ),
    };
  }

  /**
   * CASH INCOME for one window, with the VAT and COGS that ride on that money.
   *
   * Basis: CASH, not accrual. The window is applied to the payment instant
   * (`COALESCE(paid_at, created_at)`) because 64 % of `succeeded` payments in
   * production have `paid_at` NULL — anchoring only on `paid_at` would silently
   * drop two thirds of the real income. `startDate`/`endDate` already come from
   * `parseDateRange(query, tz)`, so the day boundaries are the store's local
   * calendar days; these are INSTANT columns, so no naive-space conversion.
   *
   * The ACCUMULATED cash position (Balance sub-label) has its own light read:
   * {@link aggregateAccumulatedCashIncome}.
   *
   * Payment states come from {@link CASH_INCOME_PAYMENT_STATES} and deliberately
   * include `refunded` / `partially_refunded`: production already holds 218
   * payments mutated to those states by the refund flow, and excluding them
   * would subtract the refund twice (once by omitting the income, once by the
   * refund row itself).
   *
   * PRORATION — a payment is a fraction of its order, so the order's VAT and
   * COGS enter the period in that same fraction. The ratio is computed per ORDER
   * as the paid share up to the window's end minus the paid share before its
   * start, each capped at 1: however the payments fall, the periods of an order
   * never add up to more tax/cost than it carries (QUI-1397). Money returned that
   * the customer owes again lowers the share on its day and paying it raises it.
   * `grand_total = 0` (fully discounted order) makes the ratio undefined; the
   * `COALESCE(..., 0)` then contributes 0 tax and 0 cost instead of NULL-ing the
   * whole aggregate.
   *
   * An instalment registered in Cartera is money of the sale like any payment
   * ({@link carteraAbonosSql}, QUI-1418).
   *
   * VAT is read from `order_item_taxes` filtered to {@link PASSTHROUGH_TAX_TYPES}
   * (`iva` + `inc`) rather than from `orders.tax_amount`: that column mixes
   * withholdings and ICA, which are not money the customer handed over as tax.
   *
   * `units_without_cost` rides along because `COALESCE(cost_price, 0)` turns
   * "cost unknown" into "cost zero", indistinguishable from a real 100 % margin.
   * It is prorated on the same ratio, so it is a fractional-unit figure — it
   * measures cost coverage of the money recognized, not a physical unit count.
   *
   * `withoutScope()` is required ($queryRaw is not on the scoped client);
   * `storeId` comes from the validated request context and is pinned in the
   * WHERE clause of every branch.
   */
  private async aggregateCashIncome(
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<{
    income: number;
    passthroughTax: number;
    cogs: number;
    returnedCogs: number;
    coverage: CostCoverage;
    orderCount: number;
  }> {
    const paymentStates = sqlStateList([...CASH_INCOME_PAYMENT_STATES]);
    const taxTypes = sqlStateList([...PASSTHROUGH_TAX_TYPES]);
    const refundStates = sqlStateList([...REFUND_CASH_OUT_STATES]);

    // QUI-1397 — money returned without its products that the customer owes again.
    // A cancelled or fully returned order owes nothing: its refunds are netted apart.
    const owedAgain = Prisma.sql`
      SELECT r.order_id, r.amount,
        COALESCE(r.processed_at, r.requested_at, r.created_at) AS at
      FROM refunds r
      INNER JOIN orders o ON o.id = r.order_id
      WHERE o.store_id = ${storeId}
        AND o.state NOT IN ('cancelled', 'refunded')
        AND r.state IN (${refundStates})
        AND r.order_effect = 'owed'
        AND COALESCE(r.processed_at, r.requested_at, r.created_at) <= ${endDate}`;

    // QUI-1402 — goods back on the shelf without giving their money back.
    const returnedGoods = Prisma.sql`
      SELECT d.order_id, ${RETURNED_SALE_COST_SQL} AS sale_cost, d.created_at AS at,
        CASE WHEN d.replacement_status = 'delivered' THEN d.replacement_at END AS replaced_at
      FROM order_return_decisions d
      INNER JOIN orders o ON o.id = d.order_id
      INNER JOIN order_items oi ON oi.id = d.order_item_id
      WHERE o.store_id = ${storeId}
        AND o.state IN (${sqlStateList(REVENUE_STATES)})
        AND d.returned_cost > 0
        AND d.created_at <= ${endDate}`;

    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{
        income: unknown;
        passthrough_tax: unknown;
        cogs: unknown;
        returned_cogs: unknown;
        units: unknown;
        units_without_cost: unknown;
        order_count: unknown;
      }>
    >`
      WITH touched AS (
        -- Órdenes con dinero que entró, o que volvió a deberse, en la ventana.
        SELECT p.order_id
        FROM payments p
        INNER JOIN orders o ON o.id = p.order_id
        WHERE o.store_id = ${storeId}
          AND p.state IN (${paymentStates})
          AND COALESCE(p.paid_at, p.created_at) >= ${startDate}
          AND COALESCE(p.paid_at, p.created_at) <= ${endDate}
        UNION
        SELECT abono.order_id
        FROM (${carteraAbonosSql(storeId)}) abono
        WHERE abono.at >= ${startDate} AND abono.at <= ${endDate}
        UNION
        SELECT owed.order_id
        FROM (${owedAgain}) owed
        WHERE owed.at >= ${startDate}
        UNION
        SELECT goods.order_id
        FROM (${returnedGoods}) goods
        WHERE goods.at >= ${startDate}
          OR (goods.replaced_at >= ${startDate} AND goods.replaced_at <= ${endDate})
      ),
      movements AS (
        -- QUI-576: lo que SALDÓ cada pago = cobrado (amount, neto) + la
        -- retención sufrida del cliente agente retenedor (withheld_amount).
        -- Una venta POS saldada con retención llega a pay_ratio = 1 y el
        -- ingreso reconoce lo saldado (el 1355 es un anticipo de impuesto, no
        -- una venta perdida). Movimientos de caja y recaudo por medio de pago
        -- siguen sumando sólo amount.
        --
        -- QUI-1360: el sobrante que se le devolvió al cliente entró (suma en
        -- income) pero no pagó la venta: no trae impuesto ni costo.
        SELECT p.order_id,
          COALESCE(p.paid_at, p.created_at) AS at,
          p.amount + p.withheld_amount AS income,
          p.amount + p.withheld_amount - sp.returned AS toward_sale,
          1 AS payment
        FROM payments p
        CROSS JOIN LATERAL (
          SELECT COALESCE(SUM(surplus.amount), 0) AS returned
          FROM ${SURPLUS_RETURNED_ROWS_SQL} surplus
        ) sp
        WHERE p.order_id IN (SELECT order_id FROM touched)
          AND p.state IN (${paymentStates})
          AND COALESCE(p.paid_at, p.created_at) <= ${endDate}
        UNION ALL
        -- QUI-1418: abonos registrados en Cartera.
        SELECT abono.order_id, abono.at, abono.amount, abono.amount, 1
        FROM (${carteraAbonosSql(storeId)}) abono
        WHERE abono.order_id IN (SELECT order_id FROM touched)
          AND abono.at <= ${endDate}
        UNION ALL
        -- QUI-1397: lo devuelto que el cliente volvió a deber ya no paga la venta.
        SELECT owed.order_id, owed.at, 0, -owed.amount, 0
        FROM (${owedAgain}) owed
        UNION ALL
        -- QUI-1402: sin mover dinero, para que cuente también el pedido sin pagos.
        SELECT goods.order_id, goods.at, 0, 0, 0
        FROM (${returnedGoods}) goods
      ),
      paid_per_order AS (
        SELECT order_id,
          COALESCE(SUM(income) FILTER (WHERE at >= ${startDate}), 0) AS paid_in_window,
          COALESCE(SUM(toward_sale) FILTER (WHERE at < ${startDate}), 0) AS paid_before,
          SUM(toward_sale) AS paid_to_date,
          COALESCE(SUM(payment) FILTER (WHERE at >= ${startDate}), 0) AS payments_in_window
        FROM movements
        WHERE order_id IN (SELECT order_id FROM touched)
        GROUP BY order_id
      ),
      returned_discount AS (
        -- QUI-1397: devuelto como descuento. Ya bajó grand_total, pero el cliente
        -- sí lo pagó y su salida se resta aparte: vuelve al total que se prorratea.
        SELECT r.order_id, SUM(r.order_discount_amount) AS amount
        FROM refunds r
        WHERE r.order_id IN (SELECT order_id FROM touched)
          AND r.state IN (${refundStates})
        GROUP BY r.order_id
      ),
      order_tax AS (
        -- tz-audit:ignore — el SUM es de order_item_taxes.tax_amount (nivel ÍTEM,
        -- una fila por impuesto por ítem), NO de orders.tax_amount: el JOIN a
        -- order_items no multiplica ninguna fila-orden, así que no hay fan-out.
        SELECT oi.order_id, SUM(oit.tax_amount) AS passthrough_tax -- tz-audit:ignore
        FROM order_item_taxes oit
        INNER JOIN order_items oi ON oi.id = oit.order_item_id
        WHERE oi.order_id IN (SELECT order_id FROM paid_per_order)
          AND oit.tax_type IN (${taxTypes})
          -- [resid-fiscal] — Excluir cancelados. Si entra, el passthrough
          -- fiscal de la venta se infla y descuadra la base gravable DIAN.
          AND oi.cancelled_at IS NULL
        GROUP BY oi.order_id
      ),
      cancelled_refund AS (
        -- Refunded before delivery: the line left grand_total and order_tax,
        -- but the customer did pay it (it is in paid_in_window) and the refund
        -- is netted apart. Both come back here, so the ratio and the tax
        -- describe the sale as it was paid.
        SELECT r.order_id,
          SUM(ri.refund_amount) AS amount,
          -- ri.tax_amount is per refunded item, not an order column: no fan-out.
          SUM(ri.tax_amount) AS tax -- tz-audit:ignore
        FROM refund_items ri
        INNER JOIN refunds r ON r.id = ri.refund_id
        INNER JOIN order_items oi ON oi.id = ri.order_item_id
        WHERE r.order_id IN (SELECT order_id FROM paid_per_order)
          AND r.state IN (${refundStates})
          AND oi.cancelled_at IS NOT NULL
        GROUP BY r.order_id
      ),
      order_cost AS (
        SELECT
          oi.order_id,
          SUM(${lineCogsSql()}) AS cogs,
          SUM(oi.quantity) AS units,
          SUM(CASE WHEN oi.cost_price IS NULL THEN oi.quantity ELSE 0 END) AS units_without_cost
        FROM order_items oi
        WHERE oi.order_id IN (SELECT order_id FROM paid_per_order)
          -- [resid-fiscal] — Excluir cancelados del COGS por orden.
          AND (oi.cancelled_at IS NULL OR ${REFUNDED_LINE_CLOSED_BY_CANCEL_SQL})
        GROUP BY oi.order_id
      ),
      recognized AS (
        SELECT
          ppo.paid_in_window,
          ppo.payments_in_window,
          paid.to_date - paid.before AS pay_ratio,
          COALESCE(back.cogs, 0) AS returned_cogs,
          -- The freight tax (IVA/INC of a taxed shipping rate) lives on the
          -- order, not in order_item_taxes: it is passthrough money too.
          COALESCE(ot.passthrough_tax, 0)
            + COALESCE(cr.tax, 0)
            + CASE WHEN o.shipping_tax_type::text IN (${taxTypes})
                THEN COALESCE(o.shipping_tax_amount, 0) ELSE 0 END AS passthrough_tax,
          COALESCE(oc.cogs, 0) AS cogs,
          COALESCE(oc.units, 0) AS units,
          COALESCE(oc.units_without_cost, 0) AS units_without_cost
        FROM paid_per_order ppo
        INNER JOIN orders o ON o.id = ppo.order_id
        LEFT JOIN order_tax ot ON ot.order_id = ppo.order_id
        LEFT JOIN cancelled_refund cr ON cr.order_id = ppo.order_id
        LEFT JOIN order_cost oc ON oc.order_id = ppo.order_id
        LEFT JOIN returned_discount rd ON rd.order_id = ppo.order_id
        CROSS JOIN LATERAL (
          SELECT NULLIF(o.grand_total + COALESCE(cr.amount, 0) + COALESCE(rd.amount, 0), 0) AS total
        ) sale
        CROSS JOIN LATERAL (
          SELECT
            COALESCE(GREATEST(LEAST(ppo.paid_to_date / sale.total, 1), 0), 0) AS to_date,
            COALESCE(GREATEST(LEAST(ppo.paid_before / sale.total, 1), 0), 0) AS before
        ) paid
        CROSS JOIN LATERAL (
          -- QUI-1402: el costo de la venta entra según lo pagado; el de lo que volvió
          -- sale igual, y lo que falta cuando el cliente termine de pagar. Si ya se
          -- repuso sale completo: compensa la unidad que se entregó en su lugar.
          SELECT
            SUM(goods.sale_cost
              * CASE WHEN goods.replaced_at <= ${endDate} THEN 1 ELSE paid.to_date END)
            - COALESCE(SUM(goods.sale_cost
              * CASE WHEN goods.replaced_at < ${startDate} THEN 1 ELSE paid.before END)
              FILTER (WHERE goods.at < ${startDate}), 0) AS cogs
          FROM (${returnedGoods}) goods
          WHERE goods.order_id = ppo.order_id
        ) back
      )
      SELECT
        COALESCE(SUM(paid_in_window), 0) AS income,
        COALESCE(SUM(passthrough_tax * pay_ratio), 0) AS passthrough_tax,
        COALESCE(SUM(cogs * pay_ratio), 0) AS cogs,
        COALESCE(SUM(returned_cogs), 0) AS returned_cogs,
        COALESCE(SUM(units * pay_ratio), 0) AS units,
        COALESCE(SUM(units_without_cost * pay_ratio), 0) AS units_without_cost,
        COUNT(*) FILTER (WHERE payments_in_window > 0) AS order_count
      FROM recognized
    `;

    const row = rows[0];
    return {
      income: Number(row?.income ?? 0),
      passthroughTax: Number(row?.passthrough_tax ?? 0),
      cogs: Number(row?.cogs ?? 0),
      returnedCogs: Number(row?.returned_cogs ?? 0),
      coverage: buildCostCoverage(
        Number(row?.units ?? 0),
        Number(row?.units_without_cost ?? 0),
      ),
      orderCount: Number(row?.order_count ?? 0),
    };
  }

  /**
   * REFUND CASH OUT for one window — money that actually left, bucketed by the
   * day the refund happened, never by the day the original sale happened. That
   * asymmetry was the defect behind the panel: $60.000 of a day's refunds
   * belonged to April sales, so netting them against that day's invoicing
   * produced a phantom negative.
   *
   * The instant is `COALESCE(processed_at, requested_at, created_at)`:
   * `processed_at` is the real disbursement, and `approved` refunds may not have
   * it yet. States come from {@link REFUND_CASH_OUT_STATES}.
   *
   * QUI-1360 — the surplus of an online payment handed back to the customer has
   * no `refunds` row ({@link SURPLUS_RETURNED_ROWS_SQL}). It was never part of a
   * sale, so it adds to `amount` only: no tax, no freight.
   *
   * QUI-1418 — the surplus of an online payment of the same cancelled sale is not
   * in the income, so giving it back does not count as an exit either.
   *
   * QUI-1396 — the three windows of the panel (current, previous and accumulated
   * up to `endDate`) come out of ONE read: the accumulated one contains the
   * other two, so reading them apart walked the same payments three times.
   */
  private async aggregateRefundCashOutWindows(
    storeId: number,
    current: { startDate: Date; endDate: Date },
    previous: { startDate: Date; endDate: Date },
  ): Promise<{
    current: { amount: number; tax: number; count: number };
    previous: { amount: number; tax: number };
    accumulated: { amount: number };
  }> {
    const states = sqlStateList([...REFUND_CASH_OUT_STATES]);
    const inCurrent = Prisma.sql`FILTER (WHERE cash_out.at >= ${current.startDate} AND cash_out.at <= ${current.endDate})`;
    const inPrevious = Prisma.sql`FILTER (WHERE cash_out.at >= ${previous.startDate} AND cash_out.at <= ${previous.endDate})`;

    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<Record<string, unknown>>
    >`
      SELECT
        COALESCE(SUM(cash_out.amount) ${inCurrent}, 0) AS amount,
        COALESCE(SUM(cash_out.tax_refund) ${inCurrent}, 0) AS tax_refund,
        COUNT(*) ${inCurrent} AS refund_count,
        COALESCE(SUM(cash_out.amount) ${inPrevious}, 0) AS previous_amount,
        COALESCE(SUM(cash_out.tax_refund) ${inPrevious}, 0) AS previous_tax_refund,
        COALESCE(SUM(cash_out.amount), 0) AS accumulated_amount
      FROM (
        SELECT r.amount + r.interest_refund AS amount, ${REFUND_PASSTHROUGH_TAX_SQL} AS tax_refund,
          COALESCE(r.processed_at, r.requested_at, r.created_at) AS at
        FROM refunds r
        INNER JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ${storeId}
          AND r.state IN (${states})
          AND COALESCE(r.processed_at, r.requested_at, r.created_at) <= ${current.endDate}
          AND NOT EXISTS (
            SELECT 1 FROM ar_payments abono
            INNER JOIN payments own ON own.order_id = r.order_id
              AND own.state = 'cancelled'
              AND abono.reference = ${SURPLUS_ABONO_REFERENCE}::text || own.id::text
            WHERE abono.id = r.ar_payment_id
              AND abono.payment_id IS NULL
          )
        UNION ALL
        SELECT surplus.amount, 0, surplus.returned_at
        FROM payments p
        INNER JOIN orders o ON o.id = p.order_id
        CROSS JOIN LATERAL ${SURPLUS_RETURNED_ROWS_SQL} surplus
        WHERE o.store_id = ${storeId}
          AND surplus.returned_at <= ${current.endDate}
      ) cash_out
    `;

    const value = (key: string) => Number(rows[0]?.[key] ?? 0);
    return {
      current: {
        amount: value('amount'),
        tax: value('tax_refund'),
        count: value('refund_count'),
      },
      previous: {
        amount: value('previous_amount'),
        tax: value('previous_tax_refund'),
      },
      accumulated: { amount: value('accumulated_amount') },
    };
  }

  /**
   * QUI-1396 — `income` of {@link aggregateCashIncome} with no lower bound, for
   * the accumulated balance. That balance only uses the money that came in, so
   * the tax and cost of every sale in the store's history are not computed.
   * Same rows and same formula: `SUM(amount + withheld_amount)` plus the
   * instalments registered in Cartera.
   */
  private async aggregateAccumulatedCashIncome(
    storeId: number,
    endDate: Date,
  ): Promise<number> {
    const paymentStates = sqlStateList([...CASH_INCOME_PAYMENT_STATES]);
    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{ accumulated_income: unknown }>
    >`
      SELECT COALESCE(SUM(p.amount + p.withheld_amount), 0) + (
        SELECT COALESCE(SUM(abono.amount), 0)
        FROM (${carteraAbonosSql(storeId)}) abono
        WHERE abono.at <= ${endDate}
      ) AS accumulated_income
      FROM payments p
      INNER JOIN orders o ON o.id = p.order_id
      WHERE o.store_id = ${storeId}
        AND p.state IN (${paymentStates})
        AND COALESCE(p.paid_at, p.created_at) <= ${endDate}
    `;
    return Number(rows[0]?.accumulated_income ?? 0);
  }

  /**
   * QUI-1418 — money that DID come in and a cancelled sale gave back. Cancelling
   * leaves the payment as `cancelled`, outside {@link CASH_INCOME_PAYMENT_STATES},
   * while its refund is still an exit: the panel subtracted money it never added.
   *
   * The rule of the cash basis stays: the money counts on the day it came in and
   * its return on the day it left. The amount and the tax come from the refund
   * itself, so both days always add up to zero; there is no cost, the sale did
   * not happen. A payment voided without a refund is still not income.
   *
   * A cash refund of several payments has no `payment_id`: its note lists them
   * (`cashCancellationNotes`) and the refund is split by what each one paid. The
   * refund of an instalment registered in Cartera points to it (`ar_payment_id`).
   */
  private async aggregateCancelledPaymentIncome(
    storeId: number,
    current: { startDate: Date; endDate: Date },
    previous: { startDate: Date; endDate: Date },
  ): Promise<{
    current: { amount: number; tax: number };
    previous: { amount: number; tax: number };
    accumulated: { amount: number };
  }> {
    const states = sqlStateList([...REFUND_CASH_OUT_STATES]);
    const inCurrent = Prisma.sql`FILTER (WHERE entry.at >= ${current.startDate} AND entry.at <= ${current.endDate})`;
    const inPrevious = Prisma.sql`FILTER (WHERE entry.at >= ${previous.startDate} AND entry.at <= ${previous.endDate})`;

    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<Record<string, unknown>>
    >`
      SELECT
        COALESCE(SUM(entry.amount) ${inCurrent}, 0) AS returned_income,
        COALESCE(SUM(entry.tax) ${inCurrent}, 0) AS returned_income_tax,
        COALESCE(SUM(entry.amount) ${inPrevious}, 0) AS previous_returned_income,
        COALESCE(SUM(entry.tax) ${inPrevious}, 0) AS previous_returned_income_tax,
        COALESCE(SUM(entry.amount), 0) AS accumulated_returned_income
      FROM (
        SELECT
          (r.amount + r.interest_refund) * paid.share AS amount,
          ${REFUND_PASSTHROUGH_TAX_SQL} * paid.share AS tax,
          paid.state,
          paid.at
        FROM refunds r
        INNER JOIN orders o ON o.id = r.order_id
        CROSS JOIN LATERAL (
          SELECT p.state::text AS state,
            COALESCE(p.paid_at, p.created_at) AS at,
            (p.amount + p.withheld_amount)
              / NULLIF(SUM(p.amount + p.withheld_amount) OVER (), 0) AS share
          FROM payments p
          WHERE p.order_id = r.order_id
            AND (
              p.id = r.payment_id
              OR (
                r.payment_id IS NULL
                AND starts_with(r.notes, ${CASH_CANCELLATION_NOTES}::text)
                AND p.id::text = ANY(string_to_array(
                  substr(r.notes, length(${CASH_CANCELLATION_NOTES}::text) + 1), ', '
                ))
              )
            )
          UNION ALL
          SELECT 'cancelled', abono.payment_date, 1
          FROM ar_payments abono
          WHERE abono.id = r.ar_payment_id
            AND abono.payment_id IS NULL
            AND NOT COALESCE(starts_with(abono.reference, ${SURPLUS_ABONO_REFERENCE}::text), false)
        ) paid
        WHERE o.store_id = ${storeId}
          AND r.state IN (${states})
      ) entry
      WHERE entry.state = 'cancelled'
        AND entry.at <= ${current.endDate}
    `;

    const value = (key: string) => Number(rows?.[0]?.[key] ?? 0);
    return {
      current: { amount: value('returned_income'), tax: value('returned_income_tax') },
      previous: {
        amount: value('previous_returned_income'),
        tax: value('previous_returned_income_tax'),
      },
      accumulated: { amount: value('accumulated_returned_income') },
    };
  }

  /**
   * REFUNDS REQUESTED BUT NOT YET PAID OUT ({@link REFUND_PENDING_STATES}),
   * bucketed by request instant. Surfaced so a refund parked in
   * `pending_approval` is visible instead of silently inflating the day: it is
   * NOT subtracted from cash (the money has not moved) but the panel can warn.
   * Production held 5 such refunds worth $2.125.000 with the order already
   * `refunded`.
   */
  private async aggregatePendingRefunds(
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<{ amount: number; count: number }> {
    const states = sqlStateList([...REFUND_PENDING_STATES]);

    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{ amount: unknown; refund_count: unknown }>
    >`
      SELECT
        COALESCE(SUM(r.amount), 0) AS amount,
        COUNT(*) AS refund_count
      FROM refunds r
      INNER JOIN orders o ON o.id = r.order_id
      WHERE o.store_id = ${storeId}
        AND r.state IN (${states})
        AND COALESCE(r.requested_at, r.created_at) >= ${startDate}
        AND COALESCE(r.requested_at, r.created_at) <= ${endDate}
    `;

    const row = rows[0];
    return {
      amount: Number(row?.amount ?? 0),
      count: Number(row?.refund_count ?? 0),
    };
  }

  /**
   * EXPENSES THAT LEFT THE TILL in one window ({@link EXPENSE_CASH_OUT_STATES}),
   * bucketed by `expenses.paid_at` — an INSTANT column added precisely for this.
   * `expense_date` is the document date and `approved_at` the authorization; the
   * cash Balance must use neither. Rows already `paid` before the column existed
   * were backfilled from `approved_at`, falling back to midday of
   * `expense_date` so a date-only value cannot slide to the previous local day.
   *
   * `startDate = null` removes the lower bound (accumulated position).
   */
  private async aggregateExpenseCashOut(
    startDate: Date | null,
    endDate: Date,
  ): Promise<number> {
    const result = await this.prisma.expenses.aggregate({
      where: {
        state: { in: [...EXPENSE_CASH_OUT_STATES] },
        paid_at: startDate
          ? { gte: startDate, lte: endDate }
          : { lte: endDate, not: undefined },
      },
      _sum: { amount: true },
    });
    return Number(result._sum.amount || 0);
  }

  /**
   * QUI-1402 — cost of the returns settled without giving the units' money back: what left
   * as a replacement minus what came back sellable. Each part counts on the day its journal
   * entry is posted (delivery / decision). Same order states as {@link aggregateCogs}.
   * What came back leaves at the cost the sale carries, so a delivered replacement adds what
   * the store really paid (left minus came back) on top of it.
   * The cash basis takes `returned` from {@link aggregateCashIncome}, on the paid ratio.
   */
  private async aggregateReturnDecisionCogs(
    storeId: number,
    start: Date,
    end: Date,
  ): Promise<{ delivered: number; returned: number }> {
    const delivered = Prisma.sql`d.replacement_status = 'delivered'
      AND d.replacement_at >= ${start} AND d.replacement_at <= ${end}`;
    const returned = Prisma.sql`d.created_at >= ${start} AND d.created_at <= ${end}`;
    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{ delivered_cost: unknown; returned_sale_cost: unknown }>
    >`
      SELECT
        SUM(d.replacement_cost - d.returned_cost + ${RETURNED_SALE_COST_SQL})
          FILTER (WHERE ${delivered}) AS delivered_cost,
        SUM(${RETURNED_SALE_COST_SQL}) FILTER (WHERE ${returned}) AS returned_sale_cost
      FROM order_return_decisions d
      INNER JOIN orders o ON o.id = d.order_id
      INNER JOIN order_items oi ON oi.id = d.order_item_id
      WHERE o.store_id = ${storeId}
        AND o.state IN (${sqlStateList(REVENUE_STATES)})
        AND ((${delivered}) OR (${returned}))
    `;
    return {
      delivered: Number(rows?.[0]?.delivered_cost ?? 0),
      returned: Number(rows?.[0]?.returned_sale_cost ?? 0),
    };
  }

  /**
   * COGS RETURNED TO STOCK by the window's refunds (QUI-1056).
   *
   * A refund line flagged `inventory_action = 'restock'` puts the goods back on
   * the shelf, so the cost of that sale was never really consumed and must leave
   * the period's cost of goods sold. `write_off` (merma) and `no_return` are NOT
   * reversed on purpose: that merchandise is lost and its cost stays a cost.
   *
   * The reversal is the refunded FRACTION of the sold line's own COGS
   * (`lineCogsSql` × `refund_items.quantity / order_items.quantity`, capped at 1),
   * so it uses the exact cost snapshot and stock-unit rule the sale charged —
   * weight lines (QUI-1017) and presentations included — and legacy refunds
   * without `refund_items.stock_units_consumed` still reverse in full.
   *
   * Bucketed like the refund that drives it: the refund instant and states the
   * caller passes, so revenue and cost are netted in the same period. Only
   * lines whose COGS was counted are considered, mirroring `aggregateCogs`.
   *
   * `startDate = null` removes the lower bound (accumulated position).
   */
  private async aggregateRestockedCogs(
    storeId: number,
    startDate: Date | null,
    endDate: Date,
    basis: 'accrual' | 'cash',
  ): Promise<number> {
    const orderStates = sqlStateList(REVENUE_STATES);
    const refundStates = sqlStateList(
      basis === 'cash'
        ? [...REFUND_CASH_OUT_STATES]
        : [...REFUND_RECOGNIZED_STATES],
    );
    // Accrual mirrors the P&L refund aggregate (`refunds.created_at`); cash
    // mirrors `aggregateRefundCashOut` (the disbursement instant).
    const instant =
      basis === 'cash'
        ? Prisma.sql`COALESCE(r.processed_at, r.requested_at, r.created_at)`
        : Prisma.sql`r.created_at`;
    const lowerBound = startDate
      ? Prisma.sql`AND ${instant} >= ${startDate}`
      : Prisma.empty;

    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{ restocked_cogs: unknown }>
    >`
      SELECT
        COALESCE(SUM(
          ${lineCogsSql()}
            * LEAST(ri.quantity::numeric / NULLIF(oi.quantity, 0), 1)
        ), 0) AS restocked_cogs
      FROM refund_items ri
      INNER JOIN refunds r ON r.id = ri.refund_id
      INNER JOIN order_items oi ON oi.id = ri.order_item_id
      INNER JOIN orders o ON o.id = r.order_id
      WHERE o.store_id = ${storeId}
        AND r.state IN (${refundStates})
        AND ri.inventory_action = 'restock'
        AND ((o.state IN (${orderStates}) AND oi.cancelled_at IS NULL)
          OR ${REFUNDED_LINE_CLOSED_BY_CANCEL_SQL})
        ${lowerBound}
        AND ${instant} <= ${endDate}
    `;
    return Number(rows?.[0]?.restocked_cogs ?? 0);
  }

  /**
   * Refunded money whose sale is ALREADY OUT of the period's order totals, so
   * subtracting it again would count it twice. Four cases:
   *
   * - CANCELLED lines (refund before delivery): the line left the order's
   *   subtotal, tax and `grand_total`, while `refunds` keeps the full amount.
   *   SQL twin of `refundedOnCancelledLines`. Its freight is NOT here:
   *   `shipping_cost` is never lowered on an order that is still a sale.
   * - Money returned that stayed as a DISCOUNT (QUI-1397): it already lowered
   *   `grand_total`. Its refund carries no subtotal nor tax, so only `amount` counts.
   * - CANCELLED orders (QUI-1311, a refunded order can be cancelled): absent
   *   from {@link REVENUE_STATES}, so the whole refund counts, freight included.
   * - Money never booked as a sale (QUI-1397, `UNBOOKED_REFUND_KEY`): it was never
   *   in the totals. A refund that returned no sale has no `subtotal_refund` to lower.
   *
   * Same states and instant as the P&L refund aggregate. `shipping_base` is the
   * freight without its tax, on the same ratio as `aggregateRefundShippingTax`.
   */
  private async aggregateCancelledLineRefunds(
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<{ amount: number; subtotal: number; tax: number; shipping_base: number }> {
    const states = sqlStateList([...REFUND_RECOGNIZED_STATES]);
    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{
        cancelled_amount: unknown;
        cancelled_subtotal: unknown;
        cancelled_tax: unknown;
        cancelled_shipping_base: unknown;
      }>
    >`
      SELECT
        COALESCE(SUM(CASE WHEN o.state = 'cancelled' THEN r.amount
          ELSE COALESCE(line.amount, 0) + unsold.amount + COALESCE(r.order_discount_amount, 0) END), 0) AS cancelled_amount,
        COALESCE(SUM(CASE WHEN o.state = 'cancelled' THEN COALESCE(r.subtotal_refund, 0)
          ELSE COALESCE(line.amount, 0) - COALESCE(line.tax, 0)
            + LEAST(unsold.amount, COALESCE(r.subtotal_refund, 0)) END), 0) AS cancelled_subtotal,
        COALESCE(SUM(CASE WHEN o.state = 'cancelled' THEN COALESCE(r.tax_refund, 0)
          ELSE COALESCE(line.tax, 0) END), 0) AS cancelled_tax,
        COALESCE(SUM(CASE WHEN o.state = 'cancelled' THEN COALESCE(r.shipping_refund, 0)
          * (1 - COALESCE(o.shipping_tax_amount / NULLIF(o.shipping_cost, 0), 0))
          ELSE 0 END), 0) AS cancelled_shipping_base
      FROM refunds r
      INNER JOIN orders o ON o.id = r.order_id
      LEFT JOIN LATERAL (
        -- ri.tax_amount is per refunded item, not an order column: no fan-out.
        SELECT SUM(ri.refund_amount) AS amount, SUM(ri.tax_amount) AS tax -- tz-audit:ignore
        FROM refund_items ri
        INNER JOIN order_items oi ON oi.id = ri.order_item_id
        WHERE ri.refund_id = r.id
          AND oi.cancelled_at IS NOT NULL
      ) line ON TRUE
      CROSS JOIN LATERAL (
        SELECT COALESCE((r.gateway_response->>${UNBOOKED_REFUND_KEY}::text)::numeric, 0) AS amount
      ) unsold
      WHERE o.store_id = ${storeId}
        AND r.state IN (${states})
        AND r.created_at >= ${startDate}
        AND r.created_at <= ${endDate}
    `;
    const row = rows?.[0];
    return {
      amount: Number(row?.cancelled_amount ?? 0),
      subtotal: Number(row?.cancelled_subtotal ?? 0),
      tax: Number(row?.cancelled_tax ?? 0),
      shipping_base: Number(row?.cancelled_shipping_base ?? 0),
    };
  }

  /**
   * Freight TAX contained in the period's refunded shipping.
   *
   * `refunds.shipping_refund` is GROSS (the shipping rate's tax is always
   * included in `orders.shipping_cost`). There is no persisted per-refund
   * shipping-tax column, so the portion is derived from the order's own frozen
   * ratio `shipping_tax_amount / shipping_cost`. Same states and instant as the
   * P&L refund aggregate (`completed` + `approved`, `refunds.created_at`).
   * Untaxed freight (ratio 0) or `shipping_cost = 0` contributes 0.
   */
  private async aggregateRefundShippingTax(
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<number> {
    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{ shipping_tax_refund: unknown }>
    >`
      SELECT
        COALESCE(SUM(
          COALESCE(r.shipping_refund, 0)
            * COALESCE(o.shipping_tax_amount, 0)
            / NULLIF(o.shipping_cost, 0)
        ), 0) AS shipping_tax_refund
      FROM refunds r
      INNER JOIN orders o ON o.id = r.order_id
      WHERE o.store_id = ${storeId}
        AND r.state IN ('completed', 'approved')
        AND r.created_at >= ${startDate}
        AND r.created_at <= ${endDate}
        AND COALESCE(o.shipping_tax_amount, 0) > 0
    `;
    return Number(rows?.[0]?.shipping_tax_refund ?? 0);
  }

  /**
   * QUI-1418 — how much of the period's returned tax is IVA, and the tax of the
   * returned freight. Same refunds as `total_tax_refunded`: cancelled lines and
   * cancelled orders are left out because the collected tax does not carry them.
   *
   * `tax_refund` has no type. Each returned line is split like the taxes the line
   * charged; a refund without lines, like the ones of its order.
   */
  private async aggregateRefundedTaxParts(
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<{ iva: number; shipping: number }> {
    const states = sqlStateList([...REFUND_RECOGNIZED_STATES]);
    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{ iva_refunded: unknown; shipping_tax_refunded: unknown }>
    >`
      SELECT
        COALESCE(SUM(
          (COALESCE(r.tax_refund, 0) - COALESCE(line.cancelled_tax, 0))
            * COALESCE(line.iva / NULLIF(line.tax, 0), sale.iva / NULLIF(sale.tax, 0), 0)
          + CASE WHEN o.shipping_tax_type::text = 'iva' THEN freight.tax ELSE 0 END
        ), 0) AS iva_refunded,
        COALESCE(SUM(freight.tax), 0) AS shipping_tax_refunded
      FROM refunds r
      INNER JOIN orders o ON o.id = r.order_id
      CROSS JOIN LATERAL (
        SELECT COALESCE(
          COALESCE(r.shipping_refund, 0) * COALESCE(o.shipping_tax_amount, 0)
            / NULLIF(o.shipping_cost, 0), 0) AS tax
      ) freight
      CROSS JOIN LATERAL (
        -- One row per refunded item or per item tax, never an order column: no fan-out.
        SELECT
          SUM(ri.tax_amount) FILTER (WHERE oi.cancelled_at IS NOT NULL) AS cancelled_tax, -- tz-audit:ignore
          SUM(ri.tax_amount) FILTER (WHERE oi.cancelled_at IS NULL) AS tax, -- tz-audit:ignore
          SUM(ri.tax_amount * COALESCE(charged.iva / NULLIF(charged.tax, 0), 0)) -- tz-audit:ignore
            FILTER (WHERE oi.cancelled_at IS NULL) AS iva
        FROM refund_items ri
        INNER JOIN order_items oi ON oi.id = ri.order_item_id
        CROSS JOIN LATERAL (
          SELECT SUM(oit.tax_amount) AS tax, -- tz-audit:ignore
            SUM(oit.tax_amount) FILTER (WHERE oit.tax_type = 'iva') AS iva -- tz-audit:ignore
          FROM order_item_taxes oit
          WHERE oit.order_item_id = oi.id
        ) charged
        WHERE ri.refund_id = r.id
      ) line
      CROSS JOIN LATERAL (
        SELECT SUM(oit.tax_amount) AS tax, -- tz-audit:ignore
          SUM(oit.tax_amount) FILTER (WHERE oit.tax_type = 'iva') AS iva -- tz-audit:ignore
        FROM order_item_taxes oit
        INNER JOIN order_items oi ON oi.id = oit.order_item_id
        WHERE oi.order_id = r.order_id
          AND oi.cancelled_at IS NULL
      ) sale
      WHERE o.store_id = ${storeId}
        AND o.state <> 'cancelled'
        AND r.state IN (${states})
        AND r.created_at >= ${startDate}
        AND r.created_at <= ${endDate}
    `;
    return {
      iva: Number(rows?.[0]?.iva_refunded ?? 0),
      shipping: Number(rows?.[0]?.shipping_tax_refunded ?? 0),
    };
  }

  /**
   * QUI-1311 — pre-tax value of the window's sales that were delivered, fully
   * refunded and then cancelled. Cancelling empties the order's totals, so the
   * value comes from its refunds (the whole sale). Return-rate base only: its
   * refund stays in the numerator, so the sale must stay in the denominator.
   * Money that was never booked as a sale (inside `subtotal_refund`) is left out.
   */
  private async aggregateRefundedSalesCancelled(
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<number> {
    const states = sqlStateList([...REFUND_RECOGNIZED_STATES]);
    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{ cancelled_sales: unknown }>
    >`
      SELECT
        COALESCE(SUM(
          -- QUI-1397: a refund that returned no sale has no columns to lower.
          GREATEST(COALESCE(r.subtotal_refund, 0) + COALESCE(r.shipping_refund, 0)
            * (1 - COALESCE(o.shipping_tax_amount / NULLIF(o.shipping_cost, 0), 0))
            - COALESCE((r.gateway_response->>${UNBOOKED_REFUND_KEY}::text)::numeric, 0), 0)
        ), 0) AS cancelled_sales
      FROM refunds r
      INNER JOIN orders o ON o.id = r.order_id
      WHERE o.store_id = ${storeId}
        AND o.state = 'cancelled'
        AND r.state IN (${states})
        AND o.created_at >= ${startDate}
        AND o.created_at <= ${endDate}
        AND EXISTS (
          SELECT 1 FROM order_items oi
          WHERE oi.order_id = o.id
            AND ${REFUNDED_LINE_CLOSED_BY_CANCEL_SQL}
        )
    `;
    return Number(rows?.[0]?.cancelled_sales ?? 0);
  }

  /**
   * QUI-1293 — tip returned inside `refunds.amount`: the residue
   * `amount − subtotal − tax − shipping` when it lies between 0 and the
   * order's tip (a refund or cancellation that returned the tip). The tip is
   * not operating revenue, so the return-rate numerator leaves it out.
   */
  private async aggregateRefundTip(
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<number> {
    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{ tip_refund: unknown }>
    >`
      SELECT COALESCE(SUM(t.residue), 0) AS tip_refund
      FROM (
        SELECT
          r.amount - (
            COALESCE(r.subtotal_refund, 0)
            + COALESCE(r.tax_refund, 0)
            + COALESCE(r.shipping_refund, 0)
          ) AS residue,
          COALESCE(o.tip_amount, 0) AS tip
        FROM refunds r
        INNER JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ${storeId}
          AND r.state IN ('completed', 'approved')
          AND r.created_at >= ${startDate}
          AND r.created_at <= ${endDate}
          AND COALESCE(o.tip_amount, 0) > 0
          -- QUI-1397: the person said what happens to the order: it never is the tip.
          AND r.order_effect IS NULL
      ) t
      WHERE t.residue > 0 AND t.residue <= t.tip
    `;
    return Number(rows?.[0]?.tip_refund ?? 0);
  }

  /**
   * QUI-1397 — money given back without its products that is not a return: a discount
   * already left the sale (the denominator) and what is owed again is still sold.
   * The return-rate numerator leaves it out; the money cards keep it.
   */
  private async aggregateRefundsKeptInOrder(startDate: Date, endDate: Date): Promise<number> {
    const kept = await this.prisma.refunds.aggregate({
      where: {
        state: { in: [...REFUND_RECOGNIZED_STATES] },
        created_at: { gte: startDate, lte: endDate },
        order_effect: { not: null },
        // Closing the whole sale is a return: its columns say so.
        subtotal_refund: 0,
        tax_refund: 0,
        shipping_refund: 0,
      },
      _sum: { amount: true },
    });
    return Number(kept?._sum?.amount ?? 0);
  }

  /**
   * QUI-1311 — money returned by a cancellation that had entered without being
   * booked as a sale (`UNBOOKED_REFUND_KEY`). It never was revenue, so the
   * return-rate numerator leaves it out; the money cards keep it.
   */
  private async aggregateUnbookedRefunds(
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<number> {
    const states = sqlStateList([...REFUND_RECOGNIZED_STATES]);
    const rows = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{ unbooked_refund: unknown }>
    >`
      SELECT COALESCE(SUM(
        (r.gateway_response->>${UNBOOKED_REFUND_KEY}::text)::numeric
      ), 0) AS unbooked_refund
      FROM refunds r
      INNER JOIN orders o ON o.id = r.order_id
      WHERE o.store_id = ${storeId}
        AND r.state IN (${states})
        AND r.created_at >= ${startDate}
        AND r.created_at <= ${endDate}
    `;
    return Number(rows?.[0]?.unbooked_refund ?? 0);
  }

  private async computeProfitLossSummary(
    query: AnalyticsQueryDto,
    storeId: number,
  ) {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);
    const { previousStartDate, previousEndDate } = getPreviousPeriod(
      startDate,
      endDate,
    );

    // `expenses.expense_date` is a DATE-ONLY business date stored as naive
    // midnight, so it needs the naive-space window — the timestamp window pushed
    // every UI-created expense one day earlier, and month-boundary expenses into
    // the previous month.
    const expenseRange = resolveLocalDateOnlyRange(query, tz);
    const previousExpenseRange = getPreviousPeriod(
      expenseRange.startDate,
      expenseRange.endDate,
    );

    const [
      orderAggregates,
      cogsResult,
      refundAggregates,
      expenseAggregates,
      previousOrderAggregates,
      previousCogsResult,
      previousExpenseAggregates,
      previousRefundAggregates,
      refundShippingTax,
      previousRefundShippingTax,
      restockedCogs,
      cancelledLineRefunds,
      previousCancelledLineRefunds,
      cashCurrent,
      cashPrevious,
      cashIncomeAccumulated,
      refundCash,
    ] = await Promise.all([
      this.aggregateRevenueOrders(startDate, endDate),
      this.aggregateCogs(storeId, startDate, endDate),
      this.prisma.refunds.aggregate({
        where: {
          state: { in: ['completed', 'approved'] },
          created_at: { gte: startDate, lte: endDate },
        },
        _sum: {
          amount: true,
          subtotal_refund: true,
          tax_refund: true,
          shipping_refund: true,
        },
      }),
      this.aggregateExpenses(expenseRange.startDate, expenseRange.endDate),
      this.aggregateRevenueOrders(previousStartDate, previousEndDate),
      this.aggregateCogs(storeId, previousStartDate, previousEndDate),
      this.aggregateExpenses(
        previousExpenseRange.previousStartDate,
        previousExpenseRange.previousEndDate,
      ),
      // Previous-period refund aggregate mirrors the current one — needed to
      // derive `previousBalance` (and `balance_growth`) on the same definition
      // as the current `balance` (total_invoiced − refunds − operating_expenses),
      // and to make `revenue_growth` comparable across periods (the previous
      // period's `operating_revenue` must be net of its own refunds too).
      this.prisma.refunds.aggregate({
        where: {
          state: { in: ['completed', 'approved'] },
          created_at: { gte: previousStartDate, lte: previousEndDate },
        },
        _sum: {
          amount: true,
          subtotal_refund: true,
          shipping_refund: true,
        },
      }),
      this.aggregateRefundShippingTax(storeId, startDate, endDate),
      this.aggregateRefundShippingTax(
        storeId,
        previousStartDate,
        previousEndDate,
      ),
      this.aggregateRestockedCogs(storeId, startDate, endDate, 'accrual'),
      this.aggregateCancelledLineRefunds(storeId, startDate, endDate),
      this.aggregateCancelledLineRefunds(
        storeId,
        previousStartDate,
        previousEndDate,
      ),
      // QUI-1396: the cash reads over payments are the slow ones, so they start
      // together with the accrual block instead of waiting for it. The quick
      // cash reads stay below: all at once would take the whole pool (20).
      this.aggregateCashIncome(storeId, startDate, endDate),
      this.aggregateCashIncome(storeId, previousStartDate, previousEndDate),
      // Accumulated position: same series, no lower bound, so the sub-label can
      // never disagree with the daily figure by construction.
      this.aggregateAccumulatedCashIncome(storeId, endDate),
      this.aggregateRefundCashOutWindows(
        storeId,
        { startDate, endDate },
        { startDate: previousStartDate, endDate: previousEndDate },
      ),
    ]);

    // ── CASH BASIS ────────────────────────────────────────────────────────────
    // The four dashboard cards read from here. The accrual block above stays
    // untouched because the P&L statement and its XLSX export are legitimately
    // accrual — the panel is a till, the report is a P&L, and each needs its own
    // basis. Every window below is the store's local calendar day
    // (`parseDateRange(query, tz)`) applied to INSTANT columns.
    const [
      pendingRefunds,
      expenseCashCurrent,
      expenseCashPrevious,
      expenseCashAccumulated,
      restockedCogsCash,
      previousRestockedCogsCash,
      decisionCosts,
      previousDecisionCosts,
      cancelledPayments,
    ] = await Promise.all([
      this.aggregatePendingRefunds(storeId, startDate, endDate),
      this.aggregateExpenseCashOut(startDate, endDate),
      this.aggregateExpenseCashOut(previousStartDate, previousEndDate),
      this.aggregateExpenseCashOut(null, endDate),
      this.aggregateRestockedCogs(storeId, startDate, endDate, 'cash'),
      this.aggregateRestockedCogs(
        storeId,
        previousStartDate,
        previousEndDate,
        'cash',
      ),
      this.aggregateReturnDecisionCogs(storeId, startDate, endDate),
      this.aggregateReturnDecisionCogs(storeId, previousStartDate, previousEndDate),
      this.aggregateCancelledPaymentIncome(
        storeId,
        { startDate, endDate },
        { startDate: previousStartDate, endDate: previousEndDate },
      ),
    ]);

    const {
      current: refundCashCurrent,
      previous: refundCashPrevious,
      accumulated: refundCashAccumulated,
    } = refundCash;

    // INGRESOS — every peso that came in during the day, GROSS. Includes
    // instalments collected today against older credit sales, and excludes
    // today's sales still uncollected: that is what "entró a caja" means.
    const cashIncome = cashCurrent.income + cancelledPayments.current.amount;
    // The passthrough tax (IVA + INC) inside that money is never the merchant's.
    const cashTax = cashCurrent.passthroughTax + cancelledPayments.current.tax;
    const cashIncomeWithoutTax = cashIncome - cashTax;
    // QUI-1056: merchandise a refund put back on the shelf is not a cost.
    const cashCogs =
      cashCurrent.cogs - restockedCogsCash + decisionCosts.delivered - cashCurrent.returnedCogs;
    // Refunds are netted OUT of profit (money handed back is not earnings) but
    // their own tax portion went back too, so only the net-of-tax part reduces it.
    const refundNetOfTax = refundCashCurrent.amount - refundCashCurrent.tax;
    // GANANCIAS — net-net: cash in, minus the tax that was never ours, minus the
    // cost of what we handed over, minus what we gave back.
    const cashProfitBeforeRefunds = cashIncomeWithoutTax - cashCogs;
    const cashProfit = cashProfitBeforeRefunds - refundNetOfTax;
    // Sub-label of the Ganancias card: the same profit after the day's cash
    // expenses, i.e. what actually stayed in the pocket.
    const cashProfitAfterExpenses = cashProfit - expenseCashCurrent;
    const cashProfitBase = cashIncomeWithoutTax - refundNetOfTax;
    const cashMargin =
      cashProfitBase > 0 ? (cashProfit / cashProfitBase) * 100 : 0;
    // BALANCE — the day's till position: what came in, minus what went back,
    // minus what was paid out. COGS is excluded on purpose: it consumes an asset
    // already bought, it is not a cash outflow of this day.
    const cashBalance =
      cashIncome - refundCashCurrent.amount - expenseCashCurrent;
    const cashBalanceAccumulated =
      cashIncomeAccumulated +
      cancelledPayments.accumulated.amount -
      refundCashAccumulated.amount -
      expenseCashAccumulated;

    // Previous equivalent period, on identical definitions, so each growth badge
    // compares the same metric it sits under.
    const previousCashIncome = cashPrevious.income + cancelledPayments.previous.amount;
    const previousRefundNetOfTax =
      refundCashPrevious.amount - refundCashPrevious.tax;
    const previousCashProfit =
      previousCashIncome -
      cashPrevious.passthroughTax -
      cancelledPayments.previous.tax -
      (cashPrevious.cogs -
        previousRestockedCogsCash +
        previousDecisionCosts.delivered -
        cashPrevious.returnedCogs) -
      previousRefundNetOfTax;
    const previousCashBalance =
      previousCashIncome - refundCashPrevious.amount - expenseCashPrevious;

    const revenue = Number(orderAggregates._sum.subtotal_amount || 0);
    const discounts = Number(orderAggregates._sum.discount_amount || 0);
    const netRevenue = revenue - discounts;
    const shippingCharged = Number(orderAggregates._sum.shipping_cost || 0);
    // Tax embedded in the freight of a taxed shipping rate. `orders.tax_amount`
    // does NOT carry it, so it is added to the collected taxes here and taken
    // out of the freight's revenue (`shipping_revenue` is the freight BASE).
    const shippingTax = Number(orderAggregates._sum.shipping_tax_amount || 0);
    const taxCollected =
      Number(orderAggregates._sum.tax_amount || 0) + shippingTax;
    const shippingRevenue = shippingCharged - shippingTax;

    // OPERATING REVENUE — the single figure every "Ingresos" card shows:
    // subtotal − discounts + freight charged, VAT excluded. It is also the ONE
    // denominator for both margins, so the percentage and the amount on screen
    // are computed off the same base (they previously were not: the panel showed
    // `grand_total` while the margin divided by `net_revenue`).
    const operatingRevenue = computeOperatingRevenue({
      subtotal: revenue,
      discounts,
      shipping: shippingCharged,
      shipping_tax: shippingTax,
      tax: taxCollected,
    });

    // QUI-1056: COGS is NET of the cost a refund returned to stock (restock
    // only — write_off / no_return stay a cost), in the same period the refund
    // nets the revenue, so a sold + refunded + restocked order closes to zero.
    const grossCOGS = cogsResult.cogs;
    const decisionCogs = decisionCosts.delivered - decisionCosts.returned;
    const totalCOGS = grossCOGS - restockedCogs + decisionCogs;
    const refundAmount = Number(refundAggregates._sum.amount || 0);
    const refundSubtotal = Number(refundAggregates._sum.subtotal_refund || 0);
    const refundTax = Number(refundAggregates._sum.tax_refund || 0);
    const refundShipping = Number(refundAggregates._sum.shipping_refund || 0);
    // REFUND REFLECTION (QUI-662): an order delivered + refunded inside the
    // same period must net to zero, not to the original subtotal. Both the
    // refunded subtotal AND the refunded freight are SUBTRACTED (the freight
    // was added to operating revenue, so returning it must take it out — it
    // used to be added a second time). `shipping_refund` is GROSS: when the
    // shipping rate carried a tax, that tax portion is removed first so only
    // the freight BASE leaves revenue, mirroring `computeOperatingRevenue`.
    // `tax_refund` is intentionally NOT subtracted: revenue already excludes tax.
    const refundShippingBase = refundShipping - refundShippingTax;
    const operatingRevenueNetRefunds =
      operatingRevenue -
      (refundSubtotal - cancelledLineRefunds.subtotal) -
      (refundShippingBase - cancelledLineRefunds.shipping_base);
    const grossProfit = operatingRevenueNetRefunds - totalCOGS;
    const grossMargin =
      operatingRevenueNetRefunds > 0
        ? (grossProfit / operatingRevenueNetRefunds) * 100
        : 0;
    const operatingExpenses = expenseAggregates;
    // Net profit now flows from the refund-netted gross profit; we no longer
    // subtract `refundSubtotal` a second time here (it is already reflected
    // inside `operatingRevenueNetRefunds`).
    const netProfit = grossProfit - operatingExpenses;
    const netMargin =
      operatingRevenueNetRefunds > 0
        ? (netProfit / operatingRevenueNetRefunds) * 100
        : 0;
    // TOTAL INVOICED (QUI-662): the gross figure the merchant actually sees as
    // "lo que pagó el cliente" — `SUM(orders.grand_total)` over REVENUE_STATES.
    // Lives inside `_sum` already, so no extra query.
    const totalInvoiced = Number(orderAggregates._sum.grand_total || 0);
    // BALANCE (QUI-662): operational cash position = what was invoiced − what
    // went back as refunds − operating expenses. COGS is intentionally
    // excluded because it is an asset-consumption charge, not a cash outflow
    // ("salidas de dinero que no signifiquen ingreso de un activo").
    // Refunds of cancelled lines and orders are already out of `grand_total`.
    const balance =
      totalInvoiced -
      (refundAmount - cancelledLineRefunds.amount) -
      operatingExpenses;

    // Previous period, on the SAME definitions, so the panel's growth badge is
    // not computed off a different metric than the value it sits under.
    const previousOperatingRevenue = computeOperatingRevenue({
      subtotal: Number(previousOrderAggregates._sum.subtotal_amount || 0),
      discounts: Number(previousOrderAggregates._sum.discount_amount || 0),
      shipping: Number(previousOrderAggregates._sum.shipping_cost || 0),
      shipping_tax: Number(
        previousOrderAggregates._sum.shipping_tax_amount || 0,
      ),
      tax: Number(previousOrderAggregates._sum.tax_amount || 0),
    });
    const previousNetProfit =
      previousOperatingRevenue -
      previousCogsResult.cogs -
      (previousDecisionCosts.delivered - previousDecisionCosts.returned) -
      previousExpenseAggregates;
    const previousOrderCount = previousOrderAggregates._count.id || 0;
    // Previous-period balance mirrors the current one (total_invoiced −
    // refunds − operating_expenses) so balance_growth uses identical bases.
    const previousTotalInvoiced = Number(
      previousOrderAggregates._sum.grand_total || 0,
    );
    const previousRefundAmount = Number(
      previousRefundAggregates._sum.amount || 0,
    );
    const previousBalance =
      previousTotalInvoiced -
      (previousRefundAmount - previousCancelledLineRefunds.amount) -
      previousExpenseAggregates;
    // Same refund-netting on the previous period so revenue_growth is on
    // identical bases (current `operatingRevenueNetRefunds` vs previous
    // `previousOperatingRevenueNetRefunds`).
    const previousRefundSubtotal = Number(
      previousRefundAggregates._sum.subtotal_refund || 0,
    );
    const previousRefundShipping = Number(
      previousRefundAggregates._sum.shipping_refund || 0,
    );
    const previousOperatingRevenueNetRefunds =
      previousOperatingRevenue -
      (previousRefundSubtotal - previousCancelledLineRefunds.subtotal) -
      (previousRefundShipping -
        previousRefundShippingTax -
        previousCancelledLineRefunds.shipping_base);

    // DATA-CELL-1: apply the SINGLE rounding policy (`round2`) to every emitted
    // number. Internal math above stays RAW so derived figures (margins,
    // net_profit) are computed from full-precision components and only the
    // outputs are rounded — no compounding of rounding error, and no float
    // artifacts like `1234.5600000000003` leaking into the report.
    return {
      period: {
        start_date: startDate.toISOString(),
        end_date: endDate.toISOString(),
      },
      /**
       * CASH BASIS — the block the four dashboard cards read. Sibling of the
       * accrual `revenue`/`costs`/`bottom_line` blocks below, which keep feeding
       * the P&L statement and its export. Same period, different basis; both are
       * correct in their own place, and no consumer has to guess which one it is
       * looking at.
       */
      cash: {
        /** INGRESOS card. Money in during the window, GROSS of refunds. */
        income: this.round2(cashIncome),
        /** Sub-label "Sin IVA": income minus the passthrough tax inside it. */
        income_without_tax: this.round2(cashIncomeWithoutTax),
        /** Passthrough tax (iva + inc) prorated over the money recognized. */
        passthrough_tax: this.round2(cashTax),
        /** COGS prorated over the money recognized, net of restocked refunds. */
        cost_of_goods_sold: this.round2(cashCogs),
        /** Cost returned to stock by the window's `restock` refunds. */
        restocked_cogs: this.round2(restockedCogsCash),
        /** Auditability of that COGS — fractional units, see `aggregateCashIncome`. */
        cost_coverage: cashCurrent.coverage,
        /** GANANCIAS card: income − tax − COGS − refunds(net of tax). */
        net_profit: this.round2(cashProfit),
        /** Same profit before netting refunds, for reconciliation. */
        net_profit_before_refunds: this.round2(cashProfitBeforeRefunds),
        /** Sub-label of GANANCIAS: profit after the window's cash expenses. */
        net_profit_after_expenses: this.round2(cashProfitAfterExpenses),
        net_margin: this.round2(cashMargin),
        /** Sub-label "Reembolsos" on INGRESOS: money that actually went back. */
        refunds: this.round2(refundCashCurrent.amount),
        refunds_count: refundCashCurrent.count,
        refunds_tax: this.round2(refundCashCurrent.tax),
        /** Requested, not yet disbursed — warned about, never subtracted. */
        refunds_pending: this.round2(pendingRefunds.amount),
        refunds_pending_count: pendingRefunds.count,
        /** Expenses that actually left the till in the window (`paid_at`). */
        expenses_paid: this.round2(expenseCashCurrent),
        /** BALANCE card: income − refunds − expenses paid. */
        balance: this.round2(cashBalance),
        /** Sub-label of BALANCE: same series with no lower bound. */
        balance_accumulated: this.round2(cashBalanceAccumulated),
        /** Orders that received money in the window (not orders created). */
        order_count: cashCurrent.orderCount,
        comparison: {
          income: this.round2(previousCashIncome),
          net_profit: this.round2(previousCashProfit),
          balance: this.round2(previousCashBalance),
          expenses_paid: this.round2(expenseCashPrevious),
          refunds: this.round2(refundCashPrevious.amount),
          income_growth: computeGrowth(cashIncome, previousCashIncome),
          net_profit_growth: computeGrowth(cashProfit, previousCashProfit),
          balance_growth: computeGrowth(cashBalance, previousCashBalance),
          expenses_paid_growth: computeGrowth(
            expenseCashCurrent,
            expenseCashPrevious,
          ),
          refunds_growth: computeGrowth(
            refundCashCurrent.amount,
            refundCashPrevious.amount,
          ),
        },
      },
      revenue: {
        gross_revenue: this.round2(revenue),
        discounts: this.round2(discounts),
        net_revenue: this.round2(netRevenue),
        shipping_revenue: this.round2(shippingRevenue),
        /**
         * Contract revenue: subtotal − discounts + freight, VAT excluded, with
         * the period's `refundSubtotal` / `refundShipping` netted in. A delivered
         * + refunded order in the same period closes to zero, not to its
         * original subtotal.
         */
        operating_revenue: this.round2(operatingRevenueNetRefunds),
        /** `SUM(orders.grand_total)` over REVENUE_STATES — what the customer paid. */
        total_invoiced: this.round2(totalInvoiced),
        tax_collected: this.round2(taxCollected),
      },
      costs: {
        /** Net of {@link restocked_cogs} (QUI-1056), plus {@link return_decision_cogs}. */
        cost_of_goods_sold: this.round2(totalCOGS),
        /** COGS of the period's sales before any refund reversal. */
        gross_cost_of_goods_sold: this.round2(grossCOGS),
        /** Cost returned to stock by the period's `restock` refunds. */
        restocked_cogs: this.round2(restockedCogs),
        /** Replacements the store paid for, minus goods back without a refund (QUI-1402). */
        return_decision_cogs: this.round2(decisionCogs),
        gross_profit: this.round2(grossProfit),
        gross_margin: this.round2(grossMargin),
        /** Auditability of the COGS above — see `CostCoverage`. */
        cost_coverage: cogsResult.coverage,
      },
      refunds: {
        total_refunds: this.round2(refundAmount),
        subtotal_refunds: this.round2(refundSubtotal),
        tax_refunds: this.round2(refundTax),
        shipping_refunds: this.round2(refundShipping),
      },
      operating_expenses: this.round2(operatingExpenses),
      bottom_line: {
        net_profit: this.round2(netProfit),
        net_margin: this.round2(netMargin),
        /**
         * Operational cash position (QUI-662): total_invoiced − refunds −
         * operating_expenses. Refunds of lines cancelled before delivery are
         * not subtracted: `total_invoiced` no longer carries them. COGS is excluded because it is an
         * asset-consumption charge, not a cash outflow.
         */
        balance: this.round2(balance),
        order_count: orderAggregates._count.id || 0,
      },
      /**
       * Previous equivalent period on identical definitions. `*_growth` is `null`
       * when the previous period had no base — rendering that as "0 %" would
       * assert "no change" about a period that had nothing.
       */
      comparison: {
        // Hotfix post-PR-576: emitir el valor NETO de reembolsos para que
        // case con `revenue.operating_revenue` (también neto). Antes la
        // comparación era gross y cualquier cliente que leyera
        // `comparison.operating_revenue` veía una diferencia artificial
        // con la badge `revenue_growth` (que sí es net/net).
        operating_revenue: this.round2(previousOperatingRevenueNetRefunds),
        net_profit: this.round2(previousNetProfit),
        operating_expenses: this.round2(previousExpenseAggregates),
        order_count: previousOrderCount,
        /** Previous-period balance on the same definition as the current `balance`. */
        balance: this.round2(previousBalance),
        revenue_growth: computeGrowth(
          operatingRevenueNetRefunds,
          previousOperatingRevenueNetRefunds,
        ),
        net_profit_growth: computeGrowth(netProfit, previousNetProfit),
        expenses_growth: computeGrowth(
          operatingExpenses,
          previousExpenseAggregates,
        ),
        orders_growth: computeGrowth(
          orderAggregates._count.id || 0,
          previousOrderCount,
        ),
        // Hotfix post-PR-576: dashboard reembolsa tarjeta con
        // `comparison.refunds_growth`; sin este campo el template del
        // frontend no compila (TS2339).
        refunds_growth: computeGrowth(
          refundSubtotal,
          previousRefundSubtotal,
        ),
        balance_growth: computeGrowth(balance, previousBalance),
      },
    };
  }

  /**
   * Recognized expenses (accrual: `approved` + `paid`) for a naive-space window.
   * `pending` is excluded by the contract — an unapproved capture is not yet an
   * expense, and counting it let a mistyped draft hit the store's profit at once.
   */
  private async aggregateExpenses(
    startDate: Date,
    endDate: Date,
  ): Promise<number> {
    const result = await this.prisma.expenses.aggregate({
      where: {
        state: { in: [...RECOGNIZED_EXPENSE_STATES] },
        expense_date: { gte: startDate, lte: endDate }, // tz-audit:date-only — business-date; ventana de resolveLocalDateOnlyRange
      },
      _sum: { amount: true },
    });
    return Number(result._sum.amount || 0);
  }

  async getRefundsSummary(query: AnalyticsQueryDto) {
    // Fail fast without a store: `refunds` is only relationally scoped through
    // `orders`, so a missing store_id would otherwise read every tenant.
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;

    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);
    const { previousStartDate, previousEndDate } = getPreviousPeriod(
      startDate,
      endDate,
    );

    const states = sqlStateList(REFUND_RECOGNIZED_STATES);
    const granularity = query.granularity || Granularity.DAY;
    const revenueSum = {
      subtotal_amount: true,
      discount_amount: true,
      shipping_cost: true,
      shipping_tax_amount: true,
      tax_amount: true,
    } as const;

    // Every query below is independent of the others → one parallel round.
    const [
      currentPeriod,
      previousPeriod,
      reasons,
      products,
      currentPeriodRevenue,
      previousPeriodRevenue,
      inconsistentRows,
      seriesRows,
      currentShippingTaxRefund,
      previousShippingTaxRefund,
      currentTipRefund,
      previousTipRefund,
      currentCancelledSales,
      previousCancelledSales,
      currentUnbookedRefund,
      previousUnbookedRefund,
      currentKeptInOrder,
      previousKeptInOrder,
      withoutRefund,
    ] = await Promise.all([
      this.prisma.refunds.aggregate({
        where: {
          state: { in: [...REFUND_RECOGNIZED_STATES] },
          created_at: { gte: startDate, lte: endDate },
        },
        _sum: {
          amount: true,
          interest_refund: true,
          subtotal_refund: true,
          tax_refund: true,
          shipping_refund: true,
        },
        _count: { id: true },
      }),
      this.prisma.refunds.aggregate({
        where: {
          state: { in: [...REFUND_RECOGNIZED_STATES] },
          created_at: { gte: previousStartDate, lte: previousEndDate },
        },
        _sum: {
          amount: true,
          interest_refund: true,
          subtotal_refund: true,
          tax_refund: true,
          shipping_refund: true,
        },
        _count: { id: true },
      }),
      // Grouped by the raw value: null / '' / whitespace-only reasons come back
      // as separate groups and are merged into one "no reason" row below.
      this.prisma.refunds.groupBy({
        by: ['reason'],
        where: {
          state: { in: [...REFUND_RECOGNIZED_STATES] },
          created_at: { gte: startDate, lte: endDate },
        },
        _count: { id: true },
        _sum: { amount: true, interest_refund: true },
      }),
      // Top refunded products via refund_items → order_items → product. Rows
      // whose refund has no items have nothing per product to attribute to.
      // refunds has no store_id: the store is reached through `orders`.
      this.prisma.withoutScope().$queryRaw<
        Array<{ product_id: number; product_name: string; refund_amount: string }>
      >(Prisma.sql`
        SELECT
          oi.product_id AS product_id,
          MAX(p.name) AS product_name,
          COALESCE(SUM(ri.refund_amount), 0)::decimal AS refund_amount
        FROM refund_items ri
        JOIN refunds r ON r.id = ri.refund_id
        JOIN order_items oi ON oi.id = ri.order_item_id
        JOIN products p ON p.id = oi.product_id
        JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ${storeId}
          AND r.state IN (${states})
          AND r.created_at >= ${startDate}
          AND r.created_at <= ${endDate}
        GROUP BY oi.product_id
        ORDER BY refund_amount DESC
        LIMIT 10
      `),
      // Operating revenue (current + previous) — the return-rate denominator.
      // Kept here so the endpoint is self-contained (the export route hits it).
      this.prisma.orders.aggregate({
        where: {
          state: { in: REVENUE_STATES },
          created_at: { gte: startDate, lte: endDate },
        },
        _sum: revenueSum,
      }),
      this.prisma.orders.aggregate({
        where: {
          state: { in: REVENUE_STATES },
          created_at: { gte: previousStartDate, lte: previousEndDate },
        },
        _sum: revenueSum,
      }),
      // QUI-631 defect 4: count the ROWS whose split does not add up to their
      // amount (same window + recognized states as the cards).
      this.prisma.withoutScope().$queryRaw<Array<{ count: unknown }>>(Prisma.sql`
        SELECT COUNT(*) AS count
        FROM refunds r
        JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ${storeId}
          AND r.state IN (${states})
          AND r.created_at >= ${startDate}
          AND r.created_at <= ${endDate}
          AND ABS(
            r.amount - (
              COALESCE(r.subtotal_refund, 0)
              + COALESCE(r.tax_refund, 0)
              + COALESCE(r.shipping_refund, 0)
            )
          ) > 0.01
          -- QUI-1397: money given back without its products has no split.
          AND r.order_effect IS NULL
          -- QUI-1293: a residue between 0 and the order's tip is the tip
          -- returned with the refund, not a split that fails to add up.
          AND NOT (
            r.amount - (
              COALESCE(r.subtotal_refund, 0)
              + COALESCE(r.tax_refund, 0)
              + COALESCE(r.shipping_refund, 0)
            ) BETWEEN 0 AND COALESCE(o.tip_amount, 0)
          )
      `),
      // Time series by the store's LOCAL period. `refunds.created_at` is an
      // INSTANT → bucket with localPeriodSql (tz-aware), never a raw truncation.
      this.prisma.withoutScope().$queryRaw<
        Array<{ period: string; amount: unknown; count: unknown }>
      >(Prisma.sql`
        SELECT
          ${localPeriodSql('r.created_at', tz, granularity)} AS period,
          COALESCE(SUM(r.amount + r.interest_refund), 0) AS amount,
          COUNT(*) AS count
        FROM refunds r
        JOIN orders o ON o.id = r.order_id
        WHERE o.store_id = ${storeId}
          AND r.state IN (${states})
          AND r.created_at >= ${startDate}
          AND r.created_at <= ${endDate}
        GROUP BY 1
        ORDER BY 1 ASC
      `),
      // QUI-631: freight TAX inside the refunded shipping (shipping_refund is
      // GROSS), so the return-rate numerator can leave it out like revenue does.
      this.aggregateRefundShippingTax(storeId, startDate, endDate),
      this.aggregateRefundShippingTax(
        storeId,
        previousStartDate,
        previousEndDate,
      ),
      // QUI-1293: tip returned with the refund (not revenue).
      this.aggregateRefundTip(storeId, startDate, endDate),
      this.aggregateRefundTip(storeId, previousStartDate, previousEndDate),
      // QUI-1311: refunded sales cancelled later stay in the rate's base.
      this.aggregateRefundedSalesCancelled(storeId, startDate, endDate),
      this.aggregateRefundedSalesCancelled(
        storeId,
        previousStartDate,
        previousEndDate,
      ),
      this.aggregateUnbookedRefunds(storeId, startDate, endDate),
      this.aggregateUnbookedRefunds(storeId, previousStartDate, previousEndDate),
      this.aggregateRefundsKeptInOrder(startDate, endDate),
      this.aggregateRefundsKeptInOrder(previousStartDate, previousEndDate),
      this.aggregateReturnsWithoutRefund(startDate, endDate),
    ]);

    const currentRevenue = computeOperatingRevenue({
      subtotal: Number(currentPeriodRevenue._sum.subtotal_amount || 0),
      discounts: Number(currentPeriodRevenue._sum.discount_amount || 0),
      shipping: Number(currentPeriodRevenue._sum.shipping_cost || 0),
      shipping_tax: Number(currentPeriodRevenue._sum.shipping_tax_amount || 0),
      tax: Number(currentPeriodRevenue._sum.tax_amount || 0),
    });
    const previousRevenue = computeOperatingRevenue({
      subtotal: Number(previousPeriodRevenue._sum.subtotal_amount || 0),
      discounts: Number(previousPeriodRevenue._sum.discount_amount || 0),
      shipping: Number(previousPeriodRevenue._sum.shipping_cost || 0),
      shipping_tax: Number(previousPeriodRevenue._sum.shipping_tax_amount || 0),
      tax: Number(previousPeriodRevenue._sum.tax_amount || 0),
    });

    // QUI-1398: interest of a credit sale given back is money that left too, but it is
    // not in `amount` and never was revenue: the cards add it, the return rate does not.
    const interestRefunds = Number(currentPeriod._sum.interest_refund || 0);
    const previousInterestRefunds = Number(previousPeriod._sum.interest_refund || 0);
    const totalRefunds = Number(currentPeriod._sum.amount || 0) + interestRefunds;
    const previousRefunds = Number(previousPeriod._sum.amount || 0) + previousInterestRefunds;
    const subtotalRefunds = Number(currentPeriod._sum.subtotal_refund || 0);
    const shippingRefunds = Number(currentPeriod._sum.shipping_refund || 0);
    const inconsistentCount = Number(inconsistentRows?.[0]?.count ?? 0);

    // One row per normalized reason: null, '' and whitespace-only reasons are
    // the same "no reason" bucket (reason: null), and "Daño " equals "Daño".
    const reasonBuckets = new Map<
      string,
      { reason: string | null; count: number; amount: number }
    >();
    for (const r of reasons) {
      const reason = r.reason?.trim() || null;
      const key = reason ?? '';
      const bucket = reasonBuckets.get(key) ?? { reason, count: 0, amount: 0 };
      bucket.count += Number(r._count?.id || 0);
      bucket.amount += Number(r._sum?.amount || 0) + Number(r._sum?.interest_refund || 0);
      reasonBuckets.set(key, bucket);
    }
    const byReason = [...reasonBuckets.values()]
      .sort((a, b) => b.count - a.count || b.amount - a.amount)
      .slice(0, 10)
      .map((b) => ({ ...b, amount: this.round2(b.amount) }));

    // Zero-fill every local period of the window so the chart has no holes.
    const seriesByPeriod = new Map(
      (seriesRows ?? []).map((row) => [String(row.period), row]),
    );
    const series = enumerateLocalPeriodKeys(
      startDate,
      endDate,
      granularity,
      tz,
    ).map((period) => {
      const row = seriesByPeriod.get(period);
      return {
        period,
        amount: this.round2(Number(row?.amount ?? 0)),
        count: Number(row?.count ?? 0),
      };
    });

    // One source for the period count (the aggregate's `_count`): refunds_count,
    // average_refund and refunds_count_growth must never mix two snapshots.
    const refundsCount = Number(currentPeriod._count.id || 0);
    const previousRefundsCount = Number(previousPeriod._count.id || 0);

    // QUI-631 (Rafael, 1-dic): the return rate compares refunds and revenue
    // on the SAME pre-tax base. The denominator (`computeOperatingRevenue`)
    // already excludes product tax and freight tax, so the numerator is the
    // refunded amount minus its product tax (`tax_refund`) and minus the
    // freight tax inside the GROSS `shipping_refund`. It is derived from
    // `amount` (what was actually returned) rather than rebuilt from
    // `subtotal_refund + shipping_refund`, so a store that sells without tax
    // (tax 0) keeps exactly the previous rate even on rows whose split does
    // not add up (those are surfaced by `inconsistent_refunds`).
    // NOTE: the output is rounded to 2 decimals, so a rate below 0.005 % is
    // emitted as 0 (contract unchanged).
    const taxRefunds = Number(currentPeriod._sum.tax_refund || 0);
    const previousTaxRefunds = Number(previousPeriod._sum.tax_refund || 0);
    // QUI-1293: the returned tip is not revenue either (the denominator
    // excludes the tip), so it leaves the numerator too.
    const preTaxRefunds =
      totalRefunds -
      interestRefunds -
      taxRefunds -
      Number(currentShippingTaxRefund || 0) -
      Number(currentTipRefund || 0) -
      Number(currentUnbookedRefund || 0) -
      currentKeptInOrder;
    const previousPreTaxRefunds =
      previousRefunds -
      previousInterestRefunds -
      previousTaxRefunds -
      Number(previousShippingTaxRefund || 0) -
      Number(previousTipRefund || 0) -
      Number(previousUnbookedRefund || 0) -
      previousKeptInOrder;
    // `null` (not 0) without operating revenue: a rate over no base is not
    // "0 % returns", it is "no base" (metrics contract, growth rule).
    const rateBase = currentRevenue + currentCancelledSales;
    const previousRateBase = previousRevenue + previousCancelledSales;
    const returnRate = rateBase > 0 ? (preTaxRefunds / rateBase) * 100 : null;
    const previousReturnRate =
      previousRateBase > 0
        ? (previousPreTaxRefunds / previousRateBase) * 100
        : null;
    const averageRefund = refundsCount > 0 ? totalRefunds / refundsCount : 0;
    const previousAverageRefund =
      previousRefundsCount > 0 ? previousRefunds / previousRefundsCount : 0;
    const averageRefundGrowth = computeGrowth(
      averageRefund,
      previousAverageRefund,
    );

    return {
      total_refunds: this.round2(totalRefunds),
      subtotal_refunds: this.round2(subtotalRefunds),
      tax_refunds: this.round2(taxRefunds),
      shipping_refunds: this.round2(shippingRefunds),
      interest_refunds: this.round2(interestRefunds),
      refunds_count: refundsCount,
      average_refund: this.round2(averageRefund),
      return_rate: returnRate === null ? null : this.round2(returnRate),
      inconsistent_refunds: inconsistentCount,
      previous_refunds_count: previousRefundsCount,
      previous_total_refunds: this.round2(previousRefunds),
      previous_return_rate:
        previousReturnRate === null ? null : this.round2(previousReturnRate),
      average_refund_growth:
        averageRefundGrowth === null ? null : this.round2(averageRefundGrowth),
      refunds_growth:
        previousRefunds > 0
          ? this.round2(
              ((totalRefunds - previousRefunds) / previousRefunds) * 100,
            )
          : null,
      refunds_count_growth:
        previousRefundsCount > 0
          ? this.round2(
              ((refundsCount - previousRefundsCount) / previousRefundsCount) *
                100,
            )
          : null,
      revenue_for_period: this.round2(currentRevenue),
      revenue_growth:
        previousRevenue > 0
          ? this.round2(((currentRevenue - previousRevenue) / previousRevenue) * 100)
          : null,
      by_reason: byReason,
      top_products: products.map((p) => ({
        product_id: p.product_id,
        product_name: p.product_name,
        refund_amount: this.round2(Number(p.refund_amount)),
      })),
      series,
      without_refund: withoutRefund,
    };
  }

  /**
   * QUI-1402 — returns settled without giving the units' money back. Replacing costs the
   * store what left minus what came back sellable; they are not refunds, so they never
   * enter "Total reembolsado" nor the return rate.
   */
  private returnsWithoutRefundIn(start: Date, end: Date) {
    const window = { gte: start, lte: end };
    // The cost is the store's when the replacement leaves, not when it was promised.
    return {
      decision: { in: ['replace', 'customer_assumes'] },
      OR: [
        { replacement_status: 'delivered', replacement_at: window },
        { replacement_status: { in: ['pending', 'cancelled'] }, created_at: window },
        { replacement_status: null, created_at: window },
      ],
    };
  }

  /**
   * QUI-1402 — a replacement of a unit that was already back in the store by an earlier
   * decision costs what left minus what came back then. That cost, by replacement id.
   */
  private async costAlreadyBack(
    where: Prisma.order_return_decisionsWhereInput,
  ): Promise<Map<number, number>> {
    const costs = new Map<number, number>();
    const replaced = await this.prisma.order_return_decisions.findMany({
      where: {
        AND: [
          where,
          {
            decision: 'replace',
            replacement_status: 'delivered',
            inventory_action: 'no_return',
            order_items: { return_decisions: { some: { returned_cost: { gt: 0 } } } },
          },
        ],
      },
      select: { id: true, order_item_id: true },
    });
    const line_ids = [...new Set(replaced.map((row) => row.order_item_id))];
    if (line_ids.length === 0) return costs;
    const lines = { order_item_id: { in: line_ids } };
    const [decided, refunds] = await Promise.all([
      this.prisma.order_return_decisions.findMany({ where: lines }),
      this.prisma.refunds.findMany({
        where: { state: { in: [...REFUND_LEDGER_STATES] }, refund_items: { some: lines } },
        select: { refund_items: { where: lines } },
      }),
    ]);
    const refunded = refunds.flatMap((refund) => refund.refund_items);
    for (const id of line_ids) {
      const slices = replacedFromStore<order_return_decisions>(
        refunded.filter((row) => row.order_item_id === id),
        decided.filter((row) => row.order_item_id === id),
      );
      for (const row of replaced.filter((item) => item.order_item_id === id)) {
        costs.set(
          row.id,
          (slices.get(row.id) ?? []).reduce(
            (sum, { source, units }) =>
              sum + (Number(source.returned_cost) * units) / source.quantity,
            0,
          ),
        );
      }
    }
    return costs;
  }

  private async aggregateReturnsWithoutRefund(start: Date, end: Date) {
    const where = this.returnsWithoutRefundIn(start, end);
    const [rows, already_back] = await Promise.all([
      this.prisma.order_return_decisions.groupBy({
        by: ['decision', 'replacement_status'],
        where,
        _sum: { quantity: true, replacement_cost: true, returned_cost: true },
      }),
      this.costAlreadyBack(where),
    ]);
    const units = (pick: (row: (typeof rows)[number]) => boolean) =>
      rows.filter(pick).reduce((sum, row) => sum + Number(row._sum.quantity ?? 0), 0);
    const store_cost = rows
      .filter((row) => row.replacement_status === 'delivered')
      .reduce(
        (sum, row) =>
          sum + Number(row._sum.replacement_cost ?? 0) - Number(row._sum.returned_cost ?? 0),
        0 - [...already_back.values()].reduce((sum, cost) => sum + cost, 0),
      );
    return {
      replaced_units: units((row) => row.replacement_status === 'delivered'),
      pending_units: units((row) => row.replacement_status === 'pending'),
      customer_units: units((row) => row.decision === 'customer_assumes'),
      store_cost: this.round2(store_cost),
    };
  }

  /** QUI-1402 — the rows behind {@link aggregateReturnsWithoutRefund}, newest first. */
  async getReturnsWithoutRefundList(query: AnalyticsQueryDto) {
    if (!RequestContextService.getContext()?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const { startDate, endDate } = parseDateRange(query, await this.getStoreTimezone());
    const limit = Math.min(Math.max(1, Math.floor(Number(query.limit)) || 20), 100);
    const page = Math.min(
      Math.max(1, Math.floor(Number(query.page)) || 1),
      REFUNDS_LIST_MAX_PAGE,
    );
    // The day a row counts in the period, which is the one it shows and sorts by.
    const countedAt = (row: {
      created_at: Date;
      replacement_status: string | null;
      replacement_at: Date | null;
    }) => (row.replacement_status === 'delivered' && row.replacement_at) || row.created_at;
    const all = await this.prisma.order_return_decisions.findMany({
      where: this.returnsWithoutRefundIn(startDate, endDate),
      select: { id: true, created_at: true, replacement_status: true, replacement_at: true },
    });
    const ids = all
      .sort((a, b) => countedAt(b).getTime() - countedAt(a).getTime() || b.id - a.id)
      .slice((page - 1) * limit, page * limit)
      .map((row) => row.id);
    const [found, already_back] = await Promise.all([
      this.prisma.order_return_decisions.findMany({
        where: { id: { in: ids } },
        select: {
          id: true, created_at: true, order_id: true, decision: true, quantity: true,
          reason: true, replacement_status: true, replacement_at: true, replacement_cost: true,
          returned_cost: true,
          orders: { select: { order_number: true } },
          order_items: { select: { product_name: true } },
          decided_by: { select: { first_name: true, last_name: true } },
        },
      }),
      this.costAlreadyBack({ id: { in: ids } }),
    ]);
    const rows = found.sort((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id));
    return {
      data: rows.map((row) => ({
        id: row.id,
        created_at: countedAt(row).toISOString(),
        order_id: row.order_id,
        order_number: row.orders.order_number,
        product_name: row.order_items.product_name,
        quantity: row.quantity,
        decision: row.decision,
        replacement_status: row.replacement_status,
        reason: row.reason,
        store_cost:
          row.replacement_status === 'delivered'
            ? this.round2(
                Number(row.replacement_cost) -
                  Number(row.returned_cost) -
                  (already_back.get(row.id) ?? 0),
              )
            : 0,
        decided_by:
          [row.decided_by?.first_name, row.decided_by?.last_name].filter(Boolean).join(' ') || null,
      })),
      total: all.length,
      page,
      limit,
    };
  }

  /**
   * QUI-631 — paginated refund rows behind the refunds cards. Same window
   * (`parseDateRange` with the store tz) and same recognized states as
   * {@link getRefundsSummary}, so the rows add up to "Total reembolsado".
   * `this.prisma.refunds` is the store-scoped delegate (refunds are scoped
   * through `orders.store_id`).
   */
  async getRefundsList(query: AnalyticsQueryDto) {
    // Same fail-fast as getRefundsSummary: never list refunds without a store.
    if (!RequestContextService.getContext()?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);
    // Anything non-finite or < 1 falls back to the default; `page` is capped
    // so `skip` stays far below the Int32 limit (100_000 × 100 = 1e7).
    const rawPage = Math.floor(Number(query.page));
    const page =
      Number.isFinite(rawPage) && rawPage >= 1
        ? Math.min(REFUNDS_LIST_MAX_PAGE, rawPage)
        : 1;
    const rawLimit = Math.floor(Number(query.limit));
    const limit =
      Number.isFinite(rawLimit) && rawLimit >= 1
        ? Math.min(REFUNDS_LIST_MAX_LIMIT, rawLimit)
        : REFUNDS_LIST_DEFAULT_LIMIT;

    const where = {
      state: { in: [...REFUND_RECOGNIZED_STATES] },
      created_at: { gte: startDate, lte: endDate },
    };

    const [rows, total] = await Promise.all([
      this.prisma.refunds.findMany({
        where,
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
        select: {
          id: true,
          created_at: true,
          order_id: true,
          amount: true,
          interest_refund: true,
          reason: true,
          state: true,
          refund_method: true,
          orders: {
            select: {
              order_number: true,
              customer_alias: true,
              users: { select: { first_name: true, last_name: true } },
            },
          },
        },
      }),
      this.prisma.refunds.count({ where }),
    ]);

    const data = rows.map((r) => {
      const customer = r.orders?.users;
      const fullName = customer
        ? [customer.first_name, customer.last_name]
            .filter((part) => !!part && String(part).trim())
            .join(' ')
            .trim()
        : '';
      return {
        id: r.id,
        created_at: r.created_at ? r.created_at.toISOString() : null,
        order_id: r.order_id,
        order_number: r.orders?.order_number ?? null,
        customer_name: fullName || r.orders?.customer_alias || null,
        amount: this.round2(Number(r.amount || 0) + Number(r.interest_refund || 0)),
        reason: r.reason ?? null,
        state: r.state,
        refund_method: r.refund_method ?? null,
      };
    });

    return { data, total, page, limit };
  }

  /**
   * RAW financial-summary rows for XLSX export (DATA-COMPLETE-6). Enriched from
   * the values already computed by the P&L + tax summaries: period range, store
   * currency, discounts, shipping revenue, the refund split, margins, and order
   * count — no invented data. Every value is raw (money as `number`, dates as
   * `Date`); the ReportBuilder localizes `metric` labels and formats per `unit`.
   */
  async getFinancialSummaryForExport(
    query: AnalyticsQueryDto,
  ): Promise<FinancialSummaryExportRow[]> {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    const [profitLoss, taxSummary, currencyRow] = await Promise.all([
      this.getProfitLossSummary(query),
      this.getTaxSummary(query),
      // Currency is not part of the aggregated P&L; surface the period's currency
      // from the most recent revenue order (single-currency stores are the norm).
      this.prisma.orders.findFirst({
        where: {
          state: { in: REVENUE_STATES },
          created_at: { gte: startDate, lte: endDate },
        },
        select: { currency: true },
        orderBy: { created_at: 'desc' },
      }),
    ]);

    const currency = currencyRow?.currency ?? null;

    const money = (
      section: FinancialExportSection,
      metric: string,
      amount: number,
    ): FinancialSummaryExportRow => ({
      section,
      metric,
      unit: 'currency',
      value: this.round2(amount),
      date: null,
      text: null,
    });
    const percent = (
      section: FinancialExportSection,
      metric: string,
      pct: number,
    ): FinancialSummaryExportRow => ({
      section,
      metric,
      unit: 'percent',
      value: this.round2(pct),
      date: null,
      text: null,
    });

    return [
      // Report metadata — RAW Date instants (NOT formatted here).
      {
        section: 'meta',
        metric: 'period_start',
        unit: 'date',
        value: null,
        date: startDate,
        text: null,
      },
      {
        section: 'meta',
        metric: 'period_end',
        unit: 'date',
        value: null,
        date: endDate,
        text: null,
      },
      {
        section: 'meta',
        metric: 'currency',
        unit: 'text',
        value: null,
        date: null,
        text: currency,
      },
      // Revenue
      money('revenue', 'gross_revenue', profitLoss.revenue.gross_revenue),
      money('revenue', 'discounts', profitLoss.revenue.discounts),
      money('revenue', 'net_revenue', profitLoss.revenue.net_revenue),
      money('revenue', 'shipping_revenue', profitLoss.revenue.shipping_revenue),
      money('revenue', 'operating_revenue', profitLoss.revenue.operating_revenue),
      money('revenue', 'tax_collected', taxSummary.total_tax_collected),
      // Costs
      money('costs', 'cost_of_goods_sold', profitLoss.costs.cost_of_goods_sold),
      money('costs', 'gross_profit', profitLoss.costs.gross_profit),
      percent('costs', 'gross_margin', profitLoss.costs.gross_margin),
      // Cost auditability: a COGS built on missing snapshots reads as a 100 %
      // margin, so the file states the coverage next to the figure.
      percent(
        'costs',
        'cost_coverage',
        profitLoss.costs.cost_coverage.coverage_ratio * 100,
      ),
      {
        section: 'costs',
        metric: 'units_without_cost',
        unit: 'count',
        value: profitLoss.costs.cost_coverage.units_without_cost,
        date: null,
        text: null,
      },
      // Refunds (split already computed by the P&L summary)
      money('refunds', 'total_refunds', profitLoss.refunds.total_refunds),
      money('refunds', 'subtotal_refunds', profitLoss.refunds.subtotal_refunds),
      // Same source as `tax_collected`: collected minus returned is the net tax.
      money('refunds', 'tax_refunds', taxSummary.total_tax_refunded),
      money('refunds', 'shipping_refunds', profitLoss.refunds.shipping_refunds),
      // Expenses
      money('expenses', 'operating_expenses', profitLoss.operating_expenses),
      // Bottom line
      money('bottom_line', 'net_profit', profitLoss.bottom_line.net_profit),
      percent('bottom_line', 'net_margin', profitLoss.bottom_line.net_margin),
      {
        section: 'bottom_line',
        metric: 'order_count',
        unit: 'count',
        value: profitLoss.bottom_line.order_count,
        date: null,
        text: null,
      },
    ];
  }

  /**
   * RAW tax-summary rows for XLSX export. Detail rows come straight from the
   * (rounded) breakdown; the TOTAL row leaves non-applicable columns as `null`
   * (DATA-CELL-3 — never `''`, which would make `tax_rate`/`is_compound` mixed
   * columns) and its `tax_collected` equals the SUM of the detail `tax_collected`
   * values (DATA-CELL-2 reconciliation, guaranteed by `getTaxSummary`).
   */
  async getTaxSummaryForExport(
    query: AnalyticsQueryDto,
  ): Promise<TaxSummaryExportRow[]> {
    const result = await this.getTaxSummary(query);
    const rows: TaxSummaryExportRow[] = result.breakdown.map(
      (b): TaxSummaryExportRow => ({
        row_type: 'detail',
        tax_name: b.tax_name,
        tax_type: b.tax_type,
        tax_rate: b.tax_rate,
        taxable_amount: b.taxable_amount,
        tax_collected: b.total_tax,
        is_compound: b.is_compound,
      }),
    );
    rows.push({
      row_type: 'total',
      tax_name: 'TOTAL',
      tax_type: null,
      tax_rate: null,
      taxable_amount: result.total_taxable_revenue,
      tax_collected: result.total_tax_collected,
      is_compound: null,
    });
    // QUI-1418: a returned sale keeps its tax in TOTAL, so the file also says how
    // much of it went back, with the same two figures as the screen.
    const closing = { tax_type: null, tax_rate: null, taxable_amount: null, is_compound: null };
    rows.push(
      {
        ...closing,
        row_type: 'refunded',
        tax_name: 'Impuestos devueltos',
        tax_collected: result.total_tax_refunded,
      },
      { ...closing, row_type: 'net', tax_name: 'Impuesto neto', tax_collected: result.net_tax },
    );
    return rows;
  }

  /**
   * QUI-543 — full-range dataset for the XLSX: sheet 1 «Sesiones» (canonical
   * rows), sheet 2 «Detalle por método» (session × method) and the totals row
   * (same source as the screen footer). Capped at `CASH_SESSIONS_EXPORT_CAP`
   * sessions per export: beyond that the rows truncate (newest first) while the
   * totals still cover the whole range; `truncated` tells the caller so the
   * totals row can say so.
   */
  async getCashSessionsForExport(query: AnalyticsQueryDto): Promise<{
    sessions: CashSessionExportRow[];
    methods: CashSessionMethodRow[];
    totals: CashSessionTotals;
    truncated: boolean;
  }> {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    const [rawSessions, totals] = await Promise.all([
      this.prisma.cash_register_sessions.findMany({
        where: {
          opened_at: { gte: startDate, lte: endDate },
        },
        select: this.cashSessionSelect,
        orderBy: { opened_at: 'desc' },
        take: CASH_SESSIONS_EXPORT_CAP,
      }),
      this.getCashSessionTotals(startDate, endDate),
    ]);

    // QUI-543: shared canonical mapper — export rows are identical by
    // construction to the screen preview rows (pantalla == archivo).
    const sessions = rawSessions.map((s) => this.mapCashSessionRow(s));
    return {
      sessions,
      methods: this.toCashSessionMethodRows(sessions),
      totals,
      truncated: rawSessions.length >= CASH_SESSIONS_EXPORT_CAP,
    };
  }

  /**
   * QUI-544: Returns paginated expense summary grouped by category for the report preview table.
   * Filters by RECOGNIZED_EXPENSE_STATES ('approved', 'paid') and business dates in store timezone.
   */
  async getExpensesSummary(query: AnalyticsQueryDto) {
    const allRows = await this.fetchAndGroupExpensesByCategory(query);
    const page = Math.max(1, Number(query.page || 1));
    const limit = Math.max(1, Number(query.limit || 10));
    const skip = (page - 1) * limit;
    const paginated = allRows.slice(skip, skip + limit);

    return {
      data: paginated,
      total: allRows.length,
      page,
      limit,
    };
  }

  /**
   * QUI-544: Returns the full dataset of expenses grouped by category for XLSX export.
   * Emits unformatted numbers and raw Date objects so ReportBuilder can format them.
   */
  async getExpensesSummaryForExport(
    query: AnalyticsQueryDto,
  ): Promise<ExpenseSummaryRow[]> {
    return this.fetchAndGroupExpensesByCategory(query);
  }

  /**
   * Internal helper to fetch and group recognized expenses by category.
   * Filters by RECOGNIZED_EXPENSE_STATES ('approved', 'paid') and naive
   * date-only window in store timezone via `resolveLocalDateOnlyRange`.
   */
  private async fetchAndGroupExpensesByCategory(
    query: AnalyticsQueryDto,
  ): Promise<ExpenseSummaryRow[]> {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = resolveLocalDateOnlyRange(query, tz);

    const expenses = await this.prisma.expenses.findMany({
      where: {
        state: { in: [...RECOGNIZED_EXPENSE_STATES] },
        expense_date: { gte: startDate, lte: endDate }, // tz-audit:date-only — business-date; ventana de resolveLocalDateOnlyRange
      },
      select: {
        amount: true,
        expense_date: true,
        category_id: true,
        expense_categories: { select: { name: true } },
      },
      orderBy: { expense_date: 'desc' },
      take: 10000,
    });

    const buckets = new Map<
      number | string,
      {
        category_name: string;
        expense_count: number;
        total_amount: number;
        last_expense_date: Date | null;
      }
    >();

    for (const e of expenses) {
      const key = e.category_id ?? 'uncategorized';
      const categoryName = e.expense_categories?.name?.trim() || 'Sin categoría';
      const amount = Number(e.amount || 0);
      const date = e.expense_date;

      const existing = buckets.get(key);
      if (!existing) {
        buckets.set(key, {
          category_name: categoryName,
          expense_count: 1,
          total_amount: amount,
          last_expense_date: date,
        });
      } else {
        existing.expense_count += 1;
        existing.total_amount += amount;
        if (date && (!existing.last_expense_date || date > existing.last_expense_date)) {
          existing.last_expense_date = date;
        }
      }
    }

    const rows: ExpenseSummaryRow[] = Array.from(buckets.values()).map(
      (b): ExpenseSummaryRow => ({
        category_name: b.category_name,
        expense_count: b.expense_count,
        total_amount: this.round2(b.total_amount),
        avg_expense:
          b.expense_count > 0
            ? this.round2(b.total_amount / b.expense_count)
            : 0,
        last_expense_date: b.last_expense_date,
      }),
    );

    const sortBy = query.sort_by;
    const sortOrder = query.sort_order === 'asc' ? 'asc' : 'desc';

    if (sortBy) {
      rows.sort((a, b) => {
        let valA = (a as any)[sortBy];
        let valB = (b as any)[sortBy];
        if (valA instanceof Date) valA = valA.getTime();
        if (valB instanceof Date) valB = valB.getTime();
        if (typeof valA === 'string') {
          return sortOrder === 'asc'
            ? valA.localeCompare(valB)
            : valB.localeCompare(valA);
        }
        return sortOrder === 'asc'
          ? (valA ?? 0) - (valB ?? 0)
          : (valB ?? 0) - (valA ?? 0);
      });
    } else {
      rows.sort((a, b) => b.total_amount - a.total_amount);
    }

    return rows;
  }
}
