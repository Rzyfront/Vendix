import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  AnalyticsQueryDto,
  Granularity,
  PayableAgingQueryDto,
  PurchaseTrendsQueryDto,
  PurchasesBySupplierQueryDto,
} from '../dto';
import {
  getDateTruncInterval,
  getPreviousPeriod,
  parseDateRange,
} from '../utils/date.util';
import {
  assertSafeTimezone,
  dateOnlyString,
  daysBetweenDateStrings,
  localBucketSql,
  localDateString,
  localPeriodSql,
  resolveLocalDateRange,
  resolveStoreTimezone,
  rangeCalendarDay,
} from '@common/utils/store-timezone.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { plannedDueDate } from '../../accounts-payable/utils/ap-due-date.util';
import { PO_SCHEDULE_PENDING_STATUSES } from '../../orders/purchase-orders/purchase-order-schedule-payment';
import {
  PURCHASE_COMMITTED_STATES,
  computeGrowth,
  round2,
  sqlStateList,
} from '../analytics-metrics.contract';
import {
  PayableAgingRow,
  PayableAgingTotals,
} from '../interfaces/payable-aging-row.interface';
import { PURCHASE_DISCOUNT_METHODS } from '../../accounts-payable/utils/ap-purchase-discount.util';

/**
 * Shape returned by {@link PurchasesAnalyticsService.aggregatePurchaseWindow}.
 * Kept explicit so the current and previous windows are provably the same
 * calculation — the growth of a KPI is only meaningful when both sides came
 * out of the same aggregation.
 */
interface PurchaseWindowAggregate {
  /** Committed orders in the window. */
  orderCount: number;
  /** SUM(subtotal_amount) of committed orders — the spend, VAT excluded. */
  netSpend: number;
  /** SUM(items.tax_amount) — VAT the suppliers charged, from the LINES. */
  taxCharged: number;
  /** SUM(items.deductible_tax_amount) — VAT sealed as descontable (O-48). */
  taxDeductible: number;
  /** SUM(items.capitalized_tax_amount) — VAT sealed into cost (O-49). */
  taxCapitalized: number;
  /** Ordered units, expressed in the MINIMUM STOCK unit. */
  unitsOrdered: number;
  /** Received units, expressed in the MINIMUM STOCK unit. */
  unitsReceived: number;
  /**
   * Units the suppliers still owe, in the MINIMUM STOCK unit.
   *
   * Computed PER LINE as `GREATEST(ordered - received, 0)`, never as the
   * difference of the two totals. Measured on store 10: item 488 has 1 unit
   * ordered and 99 received on a product whose `purchase_to_stock_factor` is
   * 1 000 000, so a totals-difference turned the store's real backlog into
   * -86 999 981 — one over-received line erasing every genuine shortfall.
   */
  unitsPending: number;
  /** Order count per status, including the states left out of the spend. */
  ordersByStatus: Record<string, number>;
}

/** Una fila del detalle por orden de {@link PurchasesAnalyticsService.listWindowOrders}. */
export interface PurchaseOrderRow {
  order_number: string;
  supplier_name: string;
  created_by_name: string | null;
  /** Día de negocio `YYYY-MM-DD` en la TZ de la tienda (texto desde SQL). */
  order_day: string;
  status: string;
  /** Neto sin IVA (`subtotal_amount`): suma al card `total_spent`. */
  net_amount: number;
  /** IVA cobrado por el proveedor, SUMADO DE LAS LÍNEAS (0 si no lleva). */
  iva_amount: number;
  /** Neto + IVA de la orden. */
  total_with_iva: number;
}

/** Tope explícito del detalle por orden (el visor pagina en cliente). */
const WINDOW_ORDERS_LIMIT = 500;

@Injectable()
export class PurchasesAnalyticsService {
  constructor(private readonly prisma: StorePrismaService) {}

  /**
   * Committed orders still awaiting full reception. Derived from the contract
   * so it can never drift from what counts as spend: `received` is the only
   * committed state that is finished.
   */
  private readonly PENDING_STATES = PURCHASE_COMMITTED_STATES.filter(
    (s) => s !== 'received',
  );
  private readonly COMPLETED_STATES = ['received'] as const;

  /**
   * Aggregates ONE window of purchases for a store, in DB.
   *
   * Both the current and the previous window go through this same function so a
   * growth figure is always a comparison of identical calculations. Everything
   * is aggregated in Postgres: the previous implementation pulled every order
   * with its full `purchase_order_items` and `payments` into memory just to sum
   * them, which grew linearly with volume and never paginated.
   *
   * `withoutScope()` is required because the scoped store client does not expose
   * `$queryRaw` (only `$queryRawUnsafe`); the tenant filter is re-applied
   * explicitly with `organization_id` + `l.store_id` on every query, and the
   * caller has already validated both against the request context.
   */
  private async aggregatePurchaseWindow(
    organizationId: number,
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<PurchaseWindowAggregate> {
    const rawClient = this.prisma.withoutScope() as any;

    // The store universe is `location.store_id`, NOT `suppliers.store_id`:
    // `purchase_orders.location_id` is NOT NULL and always resolves to a store,
    // while `suppliers.store_id` is nullable, so filtering by supplier would
    // silently drop every purchase made to an organization-level supplier.
    // `getPurchasesBySupplier` uses this same universe so both views reconcile.
    const statusRows = await rawClient.$queryRaw<
      Array<{ status: string; orders: bigint; net_spend: number }>
    >`
      SELECT po.status::text AS status,
             count(*)::bigint AS orders,
             COALESCE(sum(po.subtotal_amount), 0)::float8 AS net_spend
      FROM purchase_orders po
      JOIN inventory_locations l ON l.id = po.location_id
      WHERE po.organization_id = ${organizationId}
        AND l.store_id = ${storeId}
        AND po.order_date >= ${startDate}
        AND po.order_date <= ${endDate}
      GROUP BY po.status
    `;

    // VAT and units come from the LINES, never from the order header.
    // Measured on store 10: orders in `prices_include_tax` mode carry their VAT
    // in `purchase_order_items.tax_amount` (2394.96, 1277.31) while
    // `purchase_orders.tax_amount` stays at 0 — reading the header under-reports
    // the VAT of every include-tax purchase.
    //
    // Units are multiplied by `purchase_to_stock_factor` so a "unit" is always
    // the minimum stock unit and the figure never mixes boxes with loose units.
    const itemRows = await rawClient.$queryRaw<
      Array<{
        tax_charged: number;
        tax_deductible: number;
        tax_capitalized: number;
        units_ordered: number;
        units_received: number;
        units_pending: number;
      }>
    >`
      SELECT COALESCE(sum(i.tax_amount), 0)::float8 AS tax_charged,
             COALESCE(sum(i.deductible_tax_amount), 0)::float8 AS tax_deductible,
             COALESCE(sum(i.capitalized_tax_amount), 0)::float8 AS tax_capitalized,
             COALESCE(sum(i.quantity_ordered * COALESCE(p.purchase_to_stock_factor, 1)), 0)::float8 AS units_ordered,
             COALESCE(sum(i.quantity_received * COALESCE(p.purchase_to_stock_factor, 1)), 0)::float8 AS units_received,
             COALESCE(sum(GREATEST(i.quantity_ordered - i.quantity_received, 0) * COALESCE(p.purchase_to_stock_factor, 1)), 0)::float8 AS units_pending
      FROM purchase_order_items i
      JOIN purchase_orders po ON po.id = i.purchase_order_id
      JOIN inventory_locations l ON l.id = po.location_id
      JOIN products p ON p.id = i.product_id
      WHERE po.organization_id = ${organizationId}
        AND l.store_id = ${storeId}
        AND po.status::text IN (${sqlStateList(PURCHASE_COMMITTED_STATES)})
        AND po.order_date >= ${startDate}
        AND po.order_date <= ${endDate}
    `;

    const ordersByStatus: Record<string, number> = {};
    let orderCount = 0;
    let netSpend = 0;
    for (const row of statusRows) {
      const count = Number(row.orders);
      ordersByStatus[row.status] = count;
      if ((PURCHASE_COMMITTED_STATES as readonly string[]).includes(row.status)) {
        orderCount += count;
        netSpend += Number(row.net_spend);
      }
    }

    const items = itemRows[0];
    return {
      orderCount,
      netSpend,
      taxCharged: Number(items?.tax_charged ?? 0),
      taxDeductible: Number(items?.tax_deductible ?? 0),
      taxCapitalized: Number(items?.tax_capitalized ?? 0),
      unitsOrdered: Number(items?.units_ordered ?? 0),
      unitsReceived: Number(items?.units_received ?? 0),
      unitsPending: Number(items?.units_pending ?? 0),
      ordersByStatus,
    };
  }

  /**
   * Detalle por orden de compra de la ventana ACTUAL, para la tabla del Resumen
   * de Compras (QUI-696: quién la creó y qué día; el IVA y total con IVA por
   * fila). Mismo universo que `aggregatePurchaseWindow` (`location.store_id` +
   * estados committed + ventana por `order_date`) para que la columna Total
   * sume al card `total_spent`: por eso cada fila trae el NETO sin IVA
   * (`subtotal_amount`).
   *
   * El día sale como TEXTO calculado en SQL con la TZ de la tienda
   * (`localBucketSql`), igual que los labels de período: re-derivarlo en JS
   * desde el `timestamp` caería en el día UTC. El IVA se suma DE LAS LÍNEAS
   * (misma razón que `aggregatePurchaseWindow`: el header sub-reporta en
   * modo include-tax) y es 0 cuando la orden no lleva.
   */
  private async listWindowOrders(
    organizationId: number,
    storeId: number,
    startDate: Date,
    endDate: Date,
    tz: string,
  ): Promise<{ orders: PurchaseOrderRow[]; total: number; truncated: boolean }> {
    const rawClient = this.prisma.withoutScope() as any;
    const committed = sqlStateList(PURCHASE_COMMITTED_STATES);
    const localDay = Prisma.sql`to_char(${localBucketSql('po.order_date', tz)}, 'YYYY-MM-DD')`;
    const [rows, counted] = await Promise.all([
      rawClient.$queryRaw<PurchaseOrderRow[]>`
        SELECT po.order_number,
               s.name AS supplier_name,
               NULLIF(TRIM(COALESCE(u.first_name, '') || ' ' || COALESCE(u.last_name, '')), '') AS created_by_name,
               ${localDay} AS order_day,
               po.status::text AS status,
               po.subtotal_amount::float8 AS net_amount,
               t.iva AS iva_amount,
               (po.subtotal_amount + t.iva)::float8 AS total_with_iva
        FROM purchase_orders po
        JOIN inventory_locations l ON l.id = po.location_id
        JOIN suppliers s ON s.id = po.supplier_id
        LEFT JOIN users u ON u.id = po.created_by_user_id
        LEFT JOIN LATERAL (
          SELECT COALESCE(sum(i.tax_amount), 0)::float8 AS iva
          FROM purchase_order_items i
          WHERE i.purchase_order_id = po.id
        ) t ON true
        WHERE po.organization_id = ${organizationId}
          AND l.store_id = ${storeId}
          AND po.status::text IN (${committed})
          AND po.order_date >= ${startDate}
          AND po.order_date <= ${endDate}
        ORDER BY po.order_date DESC, po.id DESC
        LIMIT ${WINDOW_ORDERS_LIMIT + 1}
      `,
      rawClient.$queryRaw<Array<{ total: bigint }>>`
        SELECT count(*)::bigint AS total
        FROM purchase_orders po
        JOIN inventory_locations l ON l.id = po.location_id
        WHERE po.organization_id = ${organizationId}
          AND l.store_id = ${storeId}
          AND po.status::text IN (${committed})
          AND po.order_date >= ${startDate}
          AND po.order_date <= ${endDate}
      `,
    ]);
    const truncated = rows.length > WINDOW_ORDERS_LIMIT;
    return { orders: truncated ? rows.slice(0, WINDOW_ORDERS_LIMIT) : rows, total: Number(counted[0]?.total ?? 0), truncated };
  }

  async getPurchasesSummary(query: AnalyticsQueryDto) {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context.organization_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;
    const organizationId = context.organization_id;

    const tz = await resolveStoreTimezone(this.prisma, storeId);
    // tz-audit:ignore — `purchase_orders.order_date` is an INSTANT (verified in
    // DB: 2026-08-01 20:51:46.54, real clock time), not a naive business-date,
    // so the window comes from parseDateRange and never from
    // resolveLocalDateOnlyRange.
    const { startDate, endDate } = parseDateRange(query, tz);
    const { previousStartDate, previousEndDate } = getPreviousPeriod(
      startDate,
      endDate,
    );

    const [current, previous] = await Promise.all([
      this.aggregatePurchaseWindow(
        organizationId,
        storeId,
        startDate,
        endDate,
      ),
      this.aggregatePurchaseWindow(
        organizationId,
        storeId,
        previousStartDate,
        previousEndDate,
      ),
    ]);
    const detail = await this.listWindowOrders(
      organizationId,
      storeId,
      startDate,
      endDate,
      tz,
    );

    const pendingOrders = this.PENDING_STATES.reduce(
      (sum, state) => sum + (current.ordersByStatus[state] ?? 0),
      0,
    );
    const completedOrders = this.COMPLETED_STATES.reduce(
      (sum, state) => sum + (current.ordersByStatus[state] ?? 0),
      0,
    );

    const averageOrderValue =
      current.orderCount > 0 ? current.netSpend / current.orderCount : 0;
    const previousAverage =
      previous.orderCount > 0 ? previous.netSpend / previous.orderCount : 0;

    return {
      total_orders: current.orderCount,
      // Spend EXCLUDES VAT: purchase VAT is not a cost, it is either deductible
      // against the DIAN (O-48, PUC 240804) or already capitalized into
      // inventory cost (O-49). Summing `total_amount` inflated this figure by
      // the VAT and made it irreconcilable with the income statement.
      total_spent: round2(current.netSpend),
      pending_orders: pendingOrders,
      completed_orders: completedOrders,
      total_items_ordered: round2(current.unitsOrdered),
      total_items_received: round2(current.unitsReceived),
      pending_units: round2(current.unitsPending),
      // Three VAT figures, not one: what the suppliers charged, how much of it
      // is recoverable in the declaration, and how much went into the cost of
      // the goods. A store that is not VAT-responsible (O-49) has
      // `tax_deductible = 0` and a card labelled "descontable" would lie to it.
      total_tax_amount: round2(current.taxCharged),
      deductible_tax_amount: round2(current.taxDeductible),
      capitalized_tax_amount: round2(current.taxCapitalized),
      average_order_value: round2(averageOrderValue),
      // `null` = the previous window had no base to compare against. The UI must
      // render it as "sin base", never as 0 %.
      total_spent_growth: computeGrowth(current.netSpend, previous.netSpend),
      total_orders_growth: computeGrowth(
        current.orderCount,
        previous.orderCount,
      ),
      average_order_value_growth: computeGrowth(
        averageOrderValue,
        previousAverage,
      ),
      // Every status, including the ones deliberately left out of the spend, so
      // the screen can show WHY an order is not in the figure.
      orders_by_status: current.ordersByStatus,
      committed_states: [...PURCHASE_COMMITTED_STATES],
      /** The universe this view aggregates over — see aggregatePurchaseWindow. */
      store_scope: 'location',
      // Detalle por orden para la tabla del reporte (mismo universo que el
      // agregado, ventana actual). Tope 500: ver listWindowOrders.
      orders: detail.orders,
      orders_total: detail.total,
      orders_truncated: detail.truncated,
    };
  }

  /**
   * Per-supplier purchase volume for ONE window, aggregated in DB.
   *
   * The query is driven FROM `purchase_orders`, not from `suppliers`. The old
   * implementation listed `suppliers WHERE store_id = :storeId` and hung the
   * orders off each row, which silently dropped every purchase made to an
   * organization-level supplier (`suppliers.store_id IS NULL`) — measured on
   * store 10: 24 of the 39 committed orders and $20 427 387,15 of $30 637 514,88
   * (67 % of the spend) were invisible here while the summary counted them.
   * Same universe as `aggregatePurchaseWindow` so the two views reconcile.
   */
  private async aggregateSupplierWindow(
    organizationId: number,
    storeId: number,
    startDate: Date,
    endDate: Date,
  ): Promise<
    Array<{
      supplier_id: number;
      supplier_name: string;
      order_count: number;
      total_spent: number;
      tax_amount: number;
      pending_orders: number;
      last_order_date: Date | null;
    }>
  > {
    const rawClient = this.prisma.withoutScope() as any;

    // The supplier's own `state` is deliberately NOT filtered: excluding
    // archived suppliers would erase purchases that really happened and break
    // reconciliation against accounting. What IS filtered is the ORDER status.
    const rows = await rawClient.$queryRaw<
      Array<{
        supplier_id: number;
        supplier_name: string;
        order_count: bigint;
        total_spent: number;
        tax_amount: number;
        pending_orders: bigint;
        last_order_date: Date | null;
      }>
    >`
      SELECT s.id AS supplier_id,
             s.name AS supplier_name,
             count(DISTINCT po.id)::bigint AS order_count,
             COALESCE(sum(po.subtotal_amount), 0)::float8 AS total_spent,
             COALESCE((
               SELECT sum(i.tax_amount)
               FROM purchase_order_items i
               WHERE i.purchase_order_id IN (
                 SELECT po2.id FROM purchase_orders po2
                 JOIN inventory_locations l2 ON l2.id = po2.location_id
                 WHERE po2.supplier_id = s.id
                   AND po2.organization_id = ${organizationId}
                   AND l2.store_id = ${storeId}
                   AND po2.status::text IN (${sqlStateList(PURCHASE_COMMITTED_STATES)})
                   AND po2.order_date >= ${startDate}
                   AND po2.order_date <= ${endDate}
               )
             ), 0)::float8 AS tax_amount,
             count(DISTINCT po.id) FILTER (WHERE po.status::text <> 'received')::bigint AS pending_orders,
             max(po.order_date) AS last_order_date
      FROM purchase_orders po
      JOIN inventory_locations l ON l.id = po.location_id
      JOIN suppliers s ON s.id = po.supplier_id
      WHERE po.organization_id = ${organizationId}
        AND l.store_id = ${storeId}
        AND po.status::text IN (${sqlStateList(PURCHASE_COMMITTED_STATES)})
        AND po.order_date >= ${startDate}
        AND po.order_date <= ${endDate}
      GROUP BY s.id, s.name
    `;

    return rows.map((r) => ({
      supplier_id: Number(r.supplier_id),
      supplier_name: r.supplier_name,
      order_count: Number(r.order_count),
      total_spent: Number(r.total_spent),
      tax_amount: Number(r.tax_amount),
      pending_orders: Number(r.pending_orders),
      last_order_date: r.last_order_date ?? null,
    }));
  }

  async getPurchasesBySupplier(
    query: PurchasesBySupplierQueryDto & { page?: number; limit?: number },
  ) {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context.organization_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;
    const organizationId = context.organization_id;

    const tz = await resolveStoreTimezone(this.prisma, storeId);
    // tz-audit:ignore — `order_date` is an INSTANT (see getPurchasesSummary).
    const { startDate, endDate } = parseDateRange(query, tz);
    const { previousStartDate, previousEndDate } = getPreviousPeriod(
      startDate,
      endDate,
    );

    const [current, previous] = await Promise.all([
      this.aggregateSupplierWindow(organizationId, storeId, startDate, endDate),
      this.aggregateSupplierWindow(
        organizationId,
        storeId,
        previousStartDate,
        previousEndDate,
      ),
    ]);

    const previousBySupplier = new Map(
      previous.map((p) => [p.supplier_id, p.total_spent]),
    );

    // Denominator for the participation share. Taken from the SAME rows that
    // are about to be emitted, so `SUM(percentage_of_total)` is always 100 and
    // the total reconciles with `purchases/summary.total_spent`.
    const grandTotal = current.reduce((sum, s) => sum + s.total_spent, 0);

    let supplierStats = current
      .map((s) => ({
        supplier_id: s.supplier_id,
        supplier_name: s.supplier_name,
        order_count: s.order_count,
        total_spent: round2(s.total_spent),
        tax_amount: round2(s.tax_amount),
        pending_orders: s.pending_orders,
        last_order_date: s.last_order_date,
        percentage_of_total:
          grandTotal > 0 ? round2((s.total_spent / grandTotal) * 100) : 0,
        growth: computeGrowth(
          s.total_spent,
          previousBySupplier.get(s.supplier_id) ?? 0,
        ),
      }))
      .sort((a, b) => b.total_spent - a.total_spent);

    // Suppliers with no purchases in the window are excluded by default: they
    // add rows to a volume ranking without adding volume. `include_zero=true`
    // brings back the full roster for the callers that want it.
    if (query.include_zero) {
      const seen = new Set(supplierStats.map((s) => s.supplier_id));
      const roster = await this.prisma.suppliers.findMany({
        where: { organization_id: organizationId },
        select: { id: true, name: true },
      });
      for (const supplier of roster) {
        if (seen.has(supplier.id)) continue;
        supplierStats.push({
          supplier_id: supplier.id,
          supplier_name: supplier.name,
          order_count: 0,
          total_spent: 0,
          tax_amount: 0,
          pending_orders: 0,
          last_order_date: null,
          percentage_of_total: 0,
          growth: computeGrowth(0, previousBySupplier.get(supplier.id) ?? 0),
        });
      }
    }

    const serialize = (s: (typeof supplierStats)[number]) => ({
      ...s,
      // Emitted raw (ISO instant); the frontend renders it in the store's TZ.
      last_order_date: s.last_order_date
        ? new Date(s.last_order_date).toISOString()
        : null,
    });

    const isPaginated = query.page !== undefined && query.limit !== undefined;

    if (isPaginated) {
      const page = query.page!;
      const limit = query.limit!;
      const total = supplierStats.length;
      const paginatedData = supplierStats.slice(
        (page - 1) * limit,
        page * limit,
      );

      return {
        data: paginatedData.map(serialize),
        meta: {
          pagination: {
            total,
            page,
            limit,
            total_pages: Math.ceil(total / limit),
          },
        },
      };
    }

    return supplierStats
      .slice(0, query.limit || supplierStats.length)
      .map(serialize);
  }

  /**
   * QUI-547: Consulta y agrega series temporales de órdenes de compra
   * agrupadas por período y proveedor.
   *
   * Utiliza $queryRaw con agregación nativa en Postgres para evitar producto
   * cartesiano con purchase_order_items (que inflaría total_amount) y
   * garantizar que el cálculo sea idéntico entre la vista paginada y el export XLSX.
   */
  private async fetchPurchaseTrendsRows(query: PurchaseTrendsQueryDto) {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context.organization_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;
    const organizationId = context.organization_id;

    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const safeTz = assertSafeTimezone(tz);
    const { startDate, endDate } = parseDateRange(query, safeTz);

    const granularity: Granularity = query.granularity ?? Granularity.DAY;
    const periodSql = localPeriodSql(
      'COALESCE(po.order_date, po.created_at)',
      safeTz,
      granularity,
    );

    const supplierCondition = query.supplier_id
      ? Prisma.sql`AND po.supplier_id = ${query.supplier_id}`
      : Prisma.empty;

    const searchCondition = query.search?.trim()
      ? Prisma.sql`AND s.name ILIKE ${'%' + query.search.trim() + '%'}`
      : Prisma.empty;

    const rawClient = this.prisma.withoutScope() as any;

    const rows = await rawClient.$queryRaw<
      Array<{
        period: string;
        supplier_id: number | null;
        supplier_name: string | null;
        purchase_count: number | bigint;
        total_amount: number | string;
        items_received: number | string;
      }>
    >`
      SELECT
        ${periodSql} AS period,
        s.id AS supplier_id,
        COALESCE(s.name, 'Sin Proveedor') AS supplier_name,
        COUNT(po.id)::int AS purchase_count,
        COALESCE(SUM(CASE WHEN po.total_amount > 0 THEN po.total_amount ELSE po.subtotal_amount END), 0)::float8 AS total_amount,
        COALESCE(SUM(poi.items_received), 0)::float8 AS items_received
      FROM purchase_orders po
      JOIN inventory_locations l ON l.id = po.location_id
      LEFT JOIN suppliers s ON s.id = po.supplier_id
      LEFT JOIN (
        SELECT i.purchase_order_id,
               COALESCE(SUM(i.quantity_received * COALESCE(p.purchase_to_stock_factor, 1)), 0)::float8 AS items_received
        FROM purchase_order_items i
        LEFT JOIN products p ON p.id = i.product_id
        GROUP BY i.purchase_order_id
      ) poi ON poi.purchase_order_id = po.id
      WHERE po.organization_id = ${organizationId}
        AND l.store_id = ${storeId}
        AND po.status::text IN (${sqlStateList(PURCHASE_COMMITTED_STATES)})
        AND COALESCE(po.order_date, po.created_at) >= ${startDate}
        AND COALESCE(po.order_date, po.created_at) <= ${endDate}
        ${supplierCondition}
        ${searchCondition}
      GROUP BY 1, s.id, s.name
      ORDER BY 1 DESC, total_amount DESC
    `;

    const allRows = (rows || []).map((r) => {
      const purchaseCount = Number(r.purchase_count) || 0;
      const totalAmount = round2(Number(r.total_amount) || 0);
      const itemsReceived = round2(Number(r.items_received) || 0);
      const avgPurchase =
        purchaseCount > 0 ? round2(totalAmount / purchaseCount) : 0;
      const supplierId = r.supplier_id ? Number(r.supplier_id) : 0;
      const period = r.period;
      const trackId = `${period}_${supplierId}`;

      return {
        track_id: trackId,
        id: trackId,
        period,
        supplier_id: supplierId,
        supplier_name: r.supplier_name || 'Sin Proveedor',
        purchase_count: purchaseCount,
        total_amount: totalAmount,
        avg_purchase: avgPurchase,
        items_received: itemsReceived,
      };
    });

    let totalPurchases = 0;
    let totalSpent = 0;
    let totalReceived = 0;

    for (const row of allRows) {
      totalPurchases += row.purchase_count;
      totalSpent += row.total_amount;
      totalReceived += row.items_received;
    }

    const summary = {
      purchase_count: totalPurchases,
      total_amount: round2(totalSpent),
      avg_purchase:
        totalPurchases > 0 ? round2(totalSpent / totalPurchases) : 0,
      items_received: round2(totalReceived),
    };

    return { allRows, summary, tz: safeTz };
  }

  /**
   * QUI-547: Obtiene las tendencias de compra paginadas para visualización en pantalla.
   */
  async getPurchaseTrends(query: PurchaseTrendsQueryDto) {
    const { allRows, summary } = await this.fetchPurchaseTrendsRows(query);

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 20));
    const total = allRows.length;
    const startIndex = (page - 1) * limit;
    const paginatedRows = allRows.slice(startIndex, startIndex + limit);

    return {
      data: paginatedRows,
      meta: {
        pagination: {
          total,
          page,
          limit,
          totalPages: Math.ceil(total / limit) || 1,
        },
      },
      summary,
    };
  }

  /**
   * QUI-547: Obtiene todas las filas de tendencias de compra para exportación XLSX (hasta 10.000).
   */
  async getPurchaseTrendsForExport(query: PurchaseTrendsQueryDto) {
    const { allRows } = await this.fetchPurchaseTrendsRows(query);
    const MAX_EXPORT_ROWS = 10000;
    return allRows.slice(0, MAX_EXPORT_ROWS);
  }

  /** Alias para retrocompatibilidad con referencias anteriores. */
  async getPurchasesTrendsForExport(query: PurchaseTrendsQueryDto) {
    return this.getPurchaseTrendsForExport(query);
  }

  /**
   * QUI-542: Cuentas por pagar a proveedores con bucketing de antigüedad (aging).
   *
   * Agrupa las deudas pendientes por proveedor y distribuye el saldo en:
   *   - current: no vencido (días de mora <= 0)
   *   - days_1_30: 1 a 30 días de mora
   *   - days_31_60: 31 a 60 días de mora
   *   - days_61_90: 61 a 90 días de mora
   *   - days_over_90: más de 90 días de mora
   *   - total_outstanding: saldo total pendiente del proveedor
   *   - last_payment_date: fecha del último abono/pago registrado al proveedor
   *
   * El universo de tienda es `location.store_id = storeId`, alineado con
   * el contrato del dominio (QUI-624/625/550).
   */
  async buildPayableAgingRows(query: PayableAgingQueryDto): Promise<{
    rows: PayableAgingRow[];
    totals: PayableAgingTotals;
  }> {
    const context = RequestContextService.getContext();
    if (!context?.store_id || !context.organization_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;
    const organizationId = context.organization_id;

    const tz = await resolveStoreTimezone(this.prisma, storeId);
    let asOfDate: Date;
    // Single-day window (from = to): `resolveLocalDateRange` only honours
    // the explicit branch when BOTH dates travel — a lone `date_to` falls
    // through to the default preset (today) and silently re-dates every
    // aging bucket.
    if (query.as_of) {
      asOfDate = resolveLocalDateRange(
        {
          date_from: rangeCalendarDay(query.as_of),
          date_to: rangeCalendarDay(query.as_of),
        },
        tz,
      ).endDate;
    } else if (query.date_to) {
      asOfDate = resolveLocalDateRange(
        {
          date_from: rangeCalendarDay(query.date_to),
          date_to: rangeCalendarDay(query.date_to),
        },
        tz,
      ).endDate;
    } else {
      asOfDate = new Date();
    }

    const orders = await this.prisma.purchase_orders.findMany({
      where: {
        organization_id: organizationId,
        location: { store_id: storeId },
        payment_status: { in: ['unpaid', 'partial'] },
        status: { in: PURCHASE_COMMITTED_STATES },
        ...(query.supplier_id ? { supplier_id: query.supplier_id } : {}),
      },
      select: {
        id: true,
        order_number: true,
        total_amount: true,
        order_date: true,
        payment_due_date: true,
        payment_due_rule: true,
        payment_schedules: {
          select: { scheduled_date: true, amount: true, paid_amount: true, status: true },
          orderBy: [{ scheduled_date: 'asc' }, { id: 'asc' }],
        },
        created_at: true,
        supplier_id: true,
        suppliers: {
          select: {
            id: true,
            name: true,
            code: true,
            tax_id: true,
            verification_digit: true,
          },
        },
        payments: {
          select: {
            amount: true,
            payment_date: true,
          },
        },
      },
      orderBy: { payment_due_date: 'asc' },
      take: 10000,
    });

    // QUI-1453 — una compra a cuotas vence el día que dice Cuentas por Pagar,
    // guarde o no una regla. Sin cuenta todavía (o ya pagado lo que llegó), vence
    // con la cuota de su regla; con «días» o sin regla el plazo empieza al
    // recibir y no está vencida. Las demás se miden como siempre.
    const installmentIds = new Set(
      orders
        .filter((o) => !o.payment_due_date && o.payment_schedules.length > 0)
        .map((o) => o.id),
    );
    const payables =
      installmentIds.size === 0
        ? []
        : await this.prisma.accounts_payable.findMany({
            where: {
              source_type: 'purchase_order',
              source_id: { in: [...installmentIds] },
              status: { not: 'paid' },
            },
            select: { source_id: true, due_date: true, status: true },
          });
    // Castigada una cuenta, lo que llega después va en otra: manda la que se debe.
    payables.sort(
      (a, b) => Number(b.status === 'written_off') - Number(a.status === 'written_off'),
    );
    const payableDueDates = new Map(
      payables.map((ap): [number, Date] => [ap.source_id as number, ap.due_date]),
    );

    // Las fechas de vencimiento no tienen hora: se comparan por día de la tienda,
    // y lo que vence hoy sigue al día hasta que el día termina.
    const asOfDay = localDateString(asOfDate, tz);
    const daysPastDue = (due: Date) =>
      daysBetweenDateStrings(dateOnlyString(due), asOfDay);

    const supplierBuckets = new Map<number, PayableAgingRow>();

    for (const order of orders) {
      const sup = order.suppliers;
      if (!sup) continue;

      const totalAmount = Number(order.total_amount);
      const paidAmount = (order.payments || []).reduce(
        (sum, p) => sum + Number(p.amount),
        0,
      );
      const balance = Math.max(0, round2(totalAmount - paidAmount));
      if (balance <= 0) continue;

      let bucket = supplierBuckets.get(order.supplier_id);
      if (!bucket) {
        const doc = sup.tax_id
          ? sup.verification_digit
            ? `${sup.tax_id}-${sup.verification_digit}`
            : sup.tax_id
          : sup.code ?? '';

        bucket = {
          supplier_id: sup.id,
          supplier_name: sup.name,
          supplier_document: doc,
          total_paid: 0,
          current: 0,
          days_1_30: 0,
          days_31_60: 0,
          days_61_90: 0,
          days_over_90: 0,
          total_outstanding: 0,
          due_date: null,
          due_in_days: null,
          last_payment_date: null,
        };
        supplierBuckets.set(order.supplier_id, bucket);
      }

      bucket.total_paid = round2(bucket.total_paid + paidAmount);

      const byInstallments = installmentIds.has(order.id);
      const dueDate =
        order.payment_due_date ??
        payableDueDates.get(order.id) ??
        (byInstallments
          ? plannedDueDate(
              order.payment_due_rule,
              order.payment_schedules.filter((s) =>
                PO_SCHEDULE_PENDING_STATUSES.includes(s.status),
              ),
            )
          : null);
      if (dueDate) {
        if (!bucket.due_date || dueDate < bucket.due_date) {
          bucket.due_date = dueDate;
        }
      }

      let daysOverdue = 0;
      if (dueDate) {
        daysOverdue = daysPastDue(dueDate);
      } else if (!byInstallments) {
        const since = order.order_date ?? order.created_at ?? asOfDate;
        daysOverdue = Math.floor((asOfDate.getTime() - since.getTime()) / 86400000);
      }

      if (daysOverdue <= 0) {
        bucket.current = round2(bucket.current + balance);
      } else if (daysOverdue <= 30) {
        bucket.days_1_30 = round2(bucket.days_1_30 + balance);
      } else if (daysOverdue <= 60) {
        bucket.days_31_60 = round2(bucket.days_31_60 + balance);
      } else if (daysOverdue <= 90) {
        bucket.days_61_90 = round2(bucket.days_61_90 + balance);
      } else {
        bucket.days_over_90 = round2(bucket.days_over_90 + balance);
      }

      bucket.total_outstanding = round2(bucket.total_outstanding + balance);
    }

    if (supplierBuckets.size > 0) {
      const supplierIds = Array.from(supplierBuckets.keys());
      const lastPayments = await this.prisma.purchase_order_payments.findMany({
        where: {
          purchase_order: {
            organization_id: organizationId,
            location: { store_id: storeId },
            supplier_id: { in: supplierIds },
          },
          payment_method: { notIn: [...PURCHASE_DISCOUNT_METHODS] },
        },
        select: {
          payment_date: true,
          purchase_order: {
            select: { supplier_id: true },
          },
        },
        orderBy: { payment_date: 'desc' },
      });

      const lastPaymentMap = new Map<number, Date>();
      for (const p of lastPayments) {
        const sId = p.purchase_order.supplier_id;
        if (!lastPaymentMap.has(sId)) {
          lastPaymentMap.set(sId, p.payment_date);
        }
      }

      for (const [sId, bucket] of supplierBuckets.entries()) {
        bucket.last_payment_date = lastPaymentMap.get(sId) ?? null;
      }
    }

    for (const bucket of supplierBuckets.values()) {
      if (bucket.due_date) {
        // `|| 0`: sin él, lo que vence hoy sería -0.
        bucket.due_in_days = -daysPastDue(bucket.due_date) || 0;
      } else {
        bucket.due_in_days = null;
      }
    }

    let rows = Array.from(supplierBuckets.values());
    if (query.search) {
      const term = query.search.trim().toLowerCase();
      rows = rows.filter(
        (r) =>
          r.supplier_name.toLowerCase().includes(term) ||
          r.supplier_document.toLowerCase().includes(term),
      );
    }

    rows.sort((a, b) => b.total_outstanding - a.total_outstanding);

    const totals: PayableAgingTotals = {
      total_paid: round2(rows.reduce((sum, r) => sum + r.total_paid, 0)),
      current: round2(rows.reduce((sum, r) => sum + r.current, 0)),
      days_1_30: round2(rows.reduce((sum, r) => sum + r.days_1_30, 0)),
      days_31_60: round2(rows.reduce((sum, r) => sum + r.days_31_60, 0)),
      days_61_90: round2(rows.reduce((sum, r) => sum + r.days_61_90, 0)),
      days_over_90: round2(rows.reduce((sum, r) => sum + r.days_over_90, 0)),
      total_outstanding: round2(rows.reduce((sum, r) => sum + r.total_outstanding, 0)),
    };

    return { rows, totals };
  }

  async getPayableAging(query: PayableAgingQueryDto) {
    const { rows, totals } = await this.buildPayableAgingRows(query);

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.max(1, Math.min(100, Number(query.limit) || 50));
    const total = rows.length;
    const totalPages = Math.ceil(total / limit) || 1;
    const offset = (page - 1) * limit;
    const paginatedRows = rows.slice(offset, offset + limit);

    return {
      data: paginatedRows,
      meta: {
        pagination: {
          total,
          page,
          limit,
          totalPages,
          hasNextPage: page < totalPages,
          hasPreviousPage: page > 1,
        },
        totals,
      },
    };
  }

  async getPayableAgingForExport(query: PayableAgingQueryDto) {
    return this.buildPayableAgingRows(query);
  }

  async getAccountsPayableForExport(query: any) {
    return this.getPayableAgingForExport(query);
  }
}

/**
 * Trunca una fecha al inicio del bucket de granularidad dado (en UTC).
 * Espejo de `date_trunc('<interval>', timestamp)` de Postgres.
 */
function truncateToGranularity(date: Date, granularity: Granularity): Date {
  const d = new Date(date);
  d.setUTCMilliseconds(0);
  d.setUTCSeconds(0);
  d.setUTCMinutes(0);
  switch (granularity) {
    case Granularity.HOUR:
      // Keep the hour-of-day — DO NOT reset to 0 (that would collapse HOUR into DAY).
      return d;
    case Granularity.YEAR:
      d.setUTCHours(0); // tz-audit:ignore — bucket alignment sobre UTC instants ya normalizados por parseDateRange
      d.setUTCMonth(0);
      d.setUTCDate(1);
      return d;
    case Granularity.MONTH:
      d.setUTCHours(0); // tz-audit:ignore — bucket alignment
      d.setUTCDate(1);
      return d;
    case Granularity.WEEK: {
      // Semana inicia en lunes (ISO 8601). setUTCDate(1 - dayOfWeek) ajusta.
      d.setUTCHours(0); // tz-audit:ignore — bucket alignment
      const day = d.getUTCDay(); // 0=domingo..6=sábado
      const isoDay = day === 0 ? 7 : day; // 1=lunes..7=domingo
      d.setUTCDate(d.getUTCDate() - (isoDay - 1));
      return d;
    }
    case Granularity.DAY:
    default:
      d.setUTCHours(0); // tz-audit:ignore — bucket alignment
      return d;
  }
}
