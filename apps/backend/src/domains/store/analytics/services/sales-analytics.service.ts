import { Inject, Injectable, ForbiddenException } from '@nestjs/common';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import type { Cache } from 'cache-manager';
import { Prisma, order_channel_enum, order_state_enum } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RequestContextService } from '@common/context/request-context.service';
import {
  SalesAnalyticsQueryDto,
  Granularity,
} from '../dto/analytics-query.dto';
import { fillTimeSeries } from '../utils/fill-time-series.util';
import {
  formatPeriodFromDate,
  parseDateRange,
  getPreviousPeriod,
} from '../utils/date.util';
import {
  DEFAULT_STORE_TIMEZONE,
  resolveStoreTimezone,
  localPeriodSql,
} from '@common/utils/store-timezone.util';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';
import { totalRefundedTipCents } from '../../orders/order-flow/utils/refund-tip.util';
import {
  formatQuantityInSaleUnit,
  resolveSaleUnitCodes,
} from '../../products/services/sale-unit-display.util';
import {
  apportionCents,
  COMPLETED_SALE_STATES,
  computeOperatingRevenue,
  LINE_REVENUE_WEIGHT_SQL,
  ORDER_GOODS_REVENUE_SQL,
  ORDER_SHIPPING_REVENUE_SQL,
  REFUND_CASH_OUT_STATES,
  computeGrowth,
  OPERATING_REVENUE_SQL,
  round2,
  sharesOfTotal,
  sqlStateList,
} from '../analytics-metrics.contract';
import { collectedByWhere, staffCreatorWhere } from '../../sellers/order-people.util';
import {
  computeSessionProductSales,
  filterSortSessionProductRows,
  type SessionProductSalesDb,
} from './session-product-sales.calculator';
import {
  ORDER_PAYMENT_MEANS_INCLUDE,
  resolveOrderPaymentLabel,
  type OrderPaymentForMeans,
} from '../../payments/order-payment-means.contract';

// Aggregated sales summary tolerates 1-2 min of staleness → short TTL (ms).
const SALES_SUMMARY_CACHE_TTL_MS = 120_000;

// getOrdersForExport pages the full range instead of a silent `take` cap. Rows
// are pulled in stable id-descending batches until exhausted; a safety ceiling
// guards against unbounded memory and surfaces truncation explicitly (never a
// mute cut) via `OrdersExportResult.truncated`.
const ORDER_EXPORT_BATCH_SIZE = 1000;
const ORDER_EXPORT_HARD_LIMIT = 100_000;

// Ventas por Categoría (QUI-612): row for the lines without a category in the
// store, and the attribution policy every row declares ("primary": each sold
// line counts once, in the product's primary category).
const UNCATEGORIZED_CATEGORY_ID = 0;
const UNCATEGORIZED_CATEGORY_NAME = 'Sin categoría';
const CATEGORY_ATTRIBUTION_POLICY = 'primary' as const;
// The shipping revenue of the period belongs to no category: one explicit,
// non-attributable row, so the rows add up to the operating revenue.
const SHIPPING_CATEGORY_ID = -1;
const SHIPPING_CATEGORY_NAME = 'Envío';
/** QUI-1288 — tope de sesiones de «Por Producto» con solo el filtro Caja. */
export const MAX_CASH_SESSIONS_PER_PRODUCT_REPORT = 400;

const SALES_BY_USER_PERSON_SELECT = {
  id: true,
  first_name: true,
  last_name: true,
  email: true,
} satisfies Prisma.usersSelect;

/** Vendedor de la orden y lo devuelto de ella (QUI-1284). */
const SALES_BY_USER_SELLER_SELECT = {
  created_by_user_id: true,
  seller_user_id: true,
  users_orders_created_by: { select: SALES_BY_USER_PERSON_SELECT },
  users_orders_seller: { select: SALES_BY_USER_PERSON_SELECT },
  refunds: {
    where: { state: { in: [...REFUND_CASH_OUT_STATES] } },
    select: { amount: true, order_effect: true, order_discount_amount: true },
  },
} satisfies Prisma.ordersSelect;

/** Sin lo que ya bajó el total de la orden ni lo que el cliente sigue debiendo (QUI-1397). */
function sumRefunds(
  refunds?: Array<{ amount: unknown; order_effect?: string | null; order_discount_amount?: unknown }>,
): number {
  return (refunds ?? [])
    .filter((refund) => refund.order_effect !== 'owed')
    .reduce(
      (sum, refund) => sum + Number(refund.amount) - Number(refund.order_discount_amount ?? 0),
      0,
    );
}

/**
 * Instante del pago MÁS RECIENTE de la orden, o `null` si no hay ninguno
 * cobrado con fecha.
 *
 * Se calcula como un máximo explícito y no leyendo un extremo del arreglo a
 * propósito. El include de pagos es ahora el compartido
 * ({@link ORDER_PAYMENT_MEANS_INCLUDE}), que ordena por `paid_at` ASCENDENTE
 * para que la etiqueta del pago mixto se lea en el orden en que el cliente
 * pagó. Depender de esa posición ataría el `paid_at` del reporte a una decisión
 * que se tomó por la ETIQUETA: el día que el contrato cambie su `orderBy`, o
 * que un llamador traiga los pagos de otra consulta, la columna «Fecha de pago»
 * empezaría a mentir en silencio, que es exactamente el tipo de regresión que
 * ningún test de compilación ve.
 *
 * El filtro por estado es redundante con el del include y también deliberado:
 * un pago `pending` nunca debe fijar la fecha de cobro.
 */
function resolveLatestPaidAt(
  payments?: readonly OrderPaymentForMeans[] | null,
): Date | null {
  let latest: Date | null = null;
  for (const payment of payments ?? []) {
    if (!payment || payment.state !== 'succeeded') continue;
    const value = payment.paid_at;
    if (!value) continue;
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) continue;
    if (latest === null || date.getTime() > latest.getTime()) latest = date;
  }
  return latest;
}

/**
 * One row per ORDER, with the order-level monetary totals stated EXACTLY ONCE.
 * Values are raw: money as `number`, dates as raw `Date` instants (the
 * ReportBuilder formats them in the store timezone in the emission phase).
 */
export interface OrderExportRow {
  order_number: string;
  /** Raw creation instant. NOT formatted — emission phase renders it in TZ. */
  created_at: Date | null;
  /**
   * Raw payment instant of the MOST RECENT succeeded payment, if any — la fecha
   * en que la orden quedó efectivamente saldada. En un pago mixto (un abono en
   * efectivo y el saldo con tarjeta días después) el instante que interesa para
   * conciliar es el último, no el primero.
   *
   * Se calcula explícitamente sobre el arreglo (ver {@link resolveLatestPaidAt})
   * y NO se toma de una posición del mismo: el include comparte el orden
   * cronológico ASCENDENTE del contrato de medio de pago, donde `payments[0]`
   * es el pago MÁS ANTIGUO.
   */
  paid_at: Date | null;
  customer_name: string;
  customer_document: string;
  customer_document_type: string;
  customer_email: string;
  channel: order_channel_enum;
  payment_method: string;
  currency: string | null;
  subtotal: number;
  discount: number;
  /** `orders.tax_amount` — taxes of the product LINES only. */
  tax: number;
  /**
   * `orders.shipping_tax_amount` — tax embedded in the freight of a taxed
   * shipping rate (frozen copy). NOT in `tax`, always inside `shipping`.
   */
  shipping_tax: number;
  /** `tax + shipping_tax` — same "impuestos recaudados" as the sales summary. */
  total_tax: number;
  /** `orders.shipping_cost` — freight charged, GROSS (includes `shipping_tax`). */
  shipping: number;
  /** `shipping − shipping_tax` — freight base, the part that is revenue. */
  shipping_base: number;
  tip: number;
  grand_total: number;
  state: order_state_enum;
}

/**
 * One row per ORDER LINE. Carries NO order-level totals (that lives in
 * {@link OrderExportRow}); `order_number` is the join key back to the order.
 *
 * `quantity` viaja en la UNIDAD DE VENTA del producto (ver
 * `sale-unit-display.util.ts`), no en la unidad mínima de inventario: un cable
 * vendido "3 metros" sale como `3` + `unit: 'm'` y no como `3000`. Con eso la
 * fila vuelve a ser aritméticamente cierta —`quantity × unit_price =
 * line_total`—, que era imposible mientras la cantidad estuviera en milímetros
 * y el precio en metros. Un producto sin unidad ni escala declaradas emite la
 * misma cantidad de siempre y `unit` vacío.
 */
export interface OrderItemExportRow {
  order_number: string;
  product_name: string;
  sku: string;
  quantity: number;
  /** Unidad de venta de la fila (`m`, `g`, `Caja x 12`). Vacío = sin unidad. */
  unit: string;
  unit_price: number;
  line_total: number;
}

/**
 * Split export payload. `orders` holds order-level totals once each (summing
 * `grand_total` over `orders` is the true revenue — no ×items over-count);
 * `items` holds the line-level detail. `truncated` is true only if the hard
 * safety ceiling was reached (explicit signal, never a silent cut).
 */
export interface OrdersExportResult {
  orders: OrderExportRow[];
  items: OrderItemExportRow[];
  truncated: boolean;
}

/** Options for {@link SalesAnalyticsService.getOrdersForExport}. */
export interface GetOrdersForExportOptions {
  /**
   * Order states to include. Defaults to COMPLETED_STATES
   * (`['delivered', 'finished']`). Pass e.g. `['created', 'cancelled',
   * 'refunded']` to include pending / cancelled / refunded orders.
   */
  states?: order_state_enum[];
}

@Injectable()
export class SalesAnalyticsService {
  constructor(
    private readonly prisma: StorePrismaService,
    @Inject(CACHE_MANAGER) private readonly cache: Cache,
  ) {}

  // States that count as completed sales — sourced from the metrics contract
  // (single owner of "what counts as a sale"). Hard-coding here is the
  // regression: a service adding a new consummated state to the contract
  // would silently NOT pick it up at this call site.
  private readonly COMPLETED_STATES = COMPLETED_SALE_STATES;

  /**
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

  async getSalesSummary(query: SalesAnalyticsQueryDto) {
    const storeId = RequestContextService.getContext()?.store_id;

    // Only cache when a tenant is in scope; a store-less key could leak data
    // across tenants. store_id isolates the tenant; the date-range inputs plus
    // the channel filter capture the period/filter.
    //
    // v2: switched from grand_total to operating-revenue derivation. Old v1
    // cache entries are stale (would under-report when tax > 0) — bump the
    // version segment to invalidate during deploy.
    // v3 (C.10 CP-pos-exclusive-tax-double-charge): P1 moves subtotal_amount
    // ~19% on exclusive-tax lines. Old v2 entries would keep serving the
    // inflated subtotal on sales cards — bump the key for visibility, no
    // calculation logic changes.
    if (!storeId) {
      return this.computeSalesSummary(query);
    }
    const cacheKey = `analytics:sales:summary:v3:${storeId}:${query.date_preset ?? '_'}:${query.date_from ?? '_'}:${query.date_to ?? '_'}:${query.channel ?? '_'}`;
    const cached =
      await this.cache.get<
        Awaited<ReturnType<SalesAnalyticsService['computeSalesSummary']>>
      >(cacheKey);
    if (cached) return cached;

    const result = await this.computeSalesSummary(query);
    await this.cache.set(cacheKey, result, SALES_SUMMARY_CACHE_TTL_MS);
    return result;
  }

  private async computeSalesSummary(query: SalesAnalyticsQueryDto) {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);
    const { previousStartDate, previousEndDate } = getPreviousPeriod(
      startDate,
      endDate,
    );

    const [currentPeriod, previousPeriod, unitsSold, customers] =
      await Promise.all([
        this.prisma.orders.aggregate({
          where: {
            state: { in: this.COMPLETED_STATES },
            ...(query.channel && { channel: query.channel }),
            created_at: {
              gte: startDate,
              lte: endDate,
            },
          },
          _sum: {
            subtotal_amount: true,
            discount_amount: true,
            shipping_cost: true,
            shipping_tax_amount: true,
            tax_amount: true,
            tip_amount: true,
          },
          _count: {
            id: true,
          },
        }),
        this.prisma.orders.aggregate({
          where: {
            state: { in: this.COMPLETED_STATES },
            ...(query.channel && { channel: query.channel }),
            created_at: {
              gte: previousStartDate,
              lte: previousEndDate,
            },
          },
          _sum: {
            subtotal_amount: true,
            discount_amount: true,
            shipping_cost: true,
            shipping_tax_amount: true,
            tax_amount: true,
            tip_amount: true,
          },
          _count: {
            id: true,
          },
        }),
        this.prisma.order_items.aggregate({
          where: {
            // [resid-fiscal] — Excluir ítems cancelados (D2). El reporte
            // agrega cantidades vendidas; un plato cancelado con stock
            // ya revertido no debe contar como venta.
            cancelled_at: null,
            orders: {
              state: { in: this.COMPLETED_STATES },
              ...(query.channel && { channel: query.channel }),
              created_at: {
                gte: startDate,
                lte: endDate,
              },
            },
          },
          _sum: {
            quantity: true,
          },
        }),
        this.prisma.orders.groupBy({
          by: ['customer_id'],
          where: {
            state: { in: this.COMPLETED_STATES },
            ...(query.channel && { channel: query.channel }),
            created_at: {
              gte: startDate,
              lte: endDate,
            },
            customer_id: {
              not: null,
            },
          },
        }),
      ]);

    const totalRevenue = computeOperatingRevenue({
      subtotal: Number(currentPeriod._sum.subtotal_amount || 0),
      discounts: Number(currentPeriod._sum.discount_amount || 0),
      shipping: Number(currentPeriod._sum.shipping_cost || 0),
      shipping_tax: Number(currentPeriod._sum.shipping_tax_amount || 0),
      tax: Number(currentPeriod._sum.tax_amount || 0),
    });
    // Collected taxes = line taxes (`orders.tax_amount`) + the tax embedded in
    // the freight (`shipping_tax_amount`), which revenue above excludes.
    const totalTaxes =
      Number(currentPeriod._sum.tax_amount || 0) +
      Number(currentPeriod._sum.shipping_tax_amount || 0);
    const totalTips = Number(currentPeriod._sum.tip_amount || 0);
    const totalOrders = currentPeriod._count.id || 0;
    const previousRevenue = computeOperatingRevenue({
      subtotal: Number(previousPeriod._sum.subtotal_amount || 0),
      discounts: Number(previousPeriod._sum.discount_amount || 0),
      shipping: Number(previousPeriod._sum.shipping_cost || 0),
      shipping_tax: Number(previousPeriod._sum.shipping_tax_amount || 0),
      tax: Number(previousPeriod._sum.tax_amount || 0),
    });
    const previousOrders = previousPeriod._count.id || 0;

    // null convention: previous=0 → null (not 0%), which is what `computeGrowth`
    // returns and what the panel renders as "—" instead of a fake "sin cambio".
    const revenueGrowth = computeGrowth(totalRevenue, previousRevenue);
    const ordersGrowth = computeGrowth(totalOrders, previousOrders);

    return {
      total_revenue: totalRevenue,
      total_taxes: totalTaxes,
      total_tips: totalTips,
      total_orders: totalOrders,
      average_order_value:
        totalOrders > 0 ? round2(totalRevenue / totalOrders) : 0,
      total_units_sold: Number(unitsSold._sum.quantity || 0),
      total_customers: customers.length,
      revenue_growth: revenueGrowth,
      orders_growth: ordersGrowth,
    };
  }

  async getSalesByProduct(query: SalesAnalyticsQueryDto) {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    // QUI-1288 — con Caja o Sesión el reporte usa el cálculo de «Productos
    // vendidos» de la sesión: mismas cifras que el detalle y el cierre.
    if (query.cash_session_id != null || query.cash_register_id != null) {
      return this.getSalesByProductForCashSessions(query, startDate, endDate);
    }

    const groupWhere: any = {
      // [resid-fiscal] — Excluir cancelados en el top de productos vendidos
      // y en el conteo de grupos. Sin filtro, los total_price inflados por
      // cancelados harían figurar productos que no se vendieron.
      cancelled_at: null,
      orders: {
        state: { in: this.COMPLETED_STATES },
        ...(query.channel && { channel: query.channel }),
        created_at: {
          gte: startDate,
          lte: endDate,
        },
      },
      ...(query.category_id && {
        products: {
          product_categories: {
            some: {
              category_id: query.category_id,
            },
          },
        },
      }),
    };

    const isPaginated = query.page !== undefined && query.limit !== undefined;

    if (isPaginated) {
      const page = query.page!;
      const limit = query.limit!;

      // Count distinct product groups
      const countGroups = await this.prisma.order_items.groupBy({
        by: ['product_id'],
        where: groupWhere,
      });
      const totalCount = countGroups.length;

      const results = await this.prisma.order_items.groupBy({
        by: ['product_id'],
        where: groupWhere,
        _sum: {
          quantity: true,
          total_price: true,
        },
        orderBy: {
          _sum: {
            total_price: 'desc',
          },
        },
        skip: (page - 1) * limit,
        take: limit,
      });

      const productIds = results
        .map((r) => r.product_id)
        .filter(Boolean) as number[];
      const products = (await this.prisma.products.findMany({
        where: { id: { in: productIds } },
        select: {
          id: true,
          name: true,
          sku: true,
          product_images: { select: { image_url: true }, take: 1 },
          base_price: true,
          cost_price: true,
        },
      })) as {
        id: number;
        name: string;
        sku: string | null;
        product_images: { image_url: string }[];
        base_price: any;
        cost_price: any;
      }[];
      const productMap = new Map(products.map((p) => [p.id, p]));

      const data = results.map((r) => {
        const product = productMap.get(r.product_id as number);
        const revenue = Number(r._sum.total_price || 0);
        const units = Number(r._sum.quantity || 0);
        // QUI-648: margen ya consistente — ver la nota de la rama no paginada.
        // `avgPrice` sale de dividir por unidades de STOCK, la misma escala en
        // la que vive `cost_price`; no se multiplica por `price_unit_quantity`.
        const costPrice = product ? Number(product.cost_price || 0) : 0;
        const avgPrice = units > 0 ? revenue / units : 0;
        const profitMargin =
          costPrice > 0 && avgPrice > 0
            ? ((avgPrice - costPrice) / avgPrice) * 100
            : null;

        return {
          product_id: r.product_id,
          product_name: product?.name || 'Unknown',
          sku: product?.sku || '',
          image_url: product?.product_images?.[0]?.image_url || null,
          units_sold: units,
          revenue: revenue,
          average_price: avgPrice,
          profit_margin: profitMargin,
        };
      });

      return {
        data,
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

    // Non-paginated (retrocompatible)
    const results = await this.prisma.order_items.groupBy({
      by: ['product_id'],
      where: groupWhere,
      _sum: {
        quantity: true,
        total_price: true,
      },
      orderBy: {
        _sum: {
          total_price: 'desc',
        },
      },
      take: query.limit || 50,
    });

    // Get product details
    const productIds = results
      .map((r) => r.product_id)
      .filter(Boolean) as number[];
    const products = (await this.prisma.products.findMany({
      where: {
        id: {
          in: productIds,
        },
      },
      select: {
        id: true,
        name: true,
        sku: true,
        product_images: {
          select: { image_url: true },
          take: 1,
        },
        base_price: true,
        cost_price: true,
      },
    })) as {
      id: number;
      name: string;
      sku: string | null;
      product_images: { image_url: string }[];
      base_price: any;
      cost_price: any;
    }[];

    const productMap = new Map(products.map((p) => [p.id, p]));

    return results.map((r) => {
      const product = productMap.get(r.product_id as number);
      const revenue = Number(r._sum.total_price || 0);
      const units = Number(r._sum.quantity || 0);
      // QUI-648: este margen NO necesita corrección de escala. `avgPrice` es
      // `revenue / units` con `units` en unidades de STOCK, así que ya es
      // dinero por unidad mínima, la misma vara en la que `products.cost_price`
      // guarda el promedio ponderado. El defecto de escala solo aparece cuando
      // el costo se enfrenta a `base_price`, que cubre `price_unit_quantity`
      // unidades (ver `ProductsAnalyticsService.costInPriceScale`).
      const costPrice = product ? Number(product.cost_price || 0) : 0;
      const avgPrice = units > 0 ? revenue / units : 0;
      const profitMargin =
        costPrice > 0 && avgPrice > 0
          ? ((avgPrice - costPrice) / avgPrice) * 100
          : null;

      return {
        product_id: r.product_id,
        product_name: product?.name || 'Unknown',
        sku: product?.sku || '',
        image_url: product?.product_images?.[0]?.image_url || null,
        units_sold: units,
        revenue: revenue,
        average_price: avgPrice,
        profit_margin: profitMargin,
      };
    });
  }

  /**
   * QUI-1288 — «Por Producto» filtrado por Caja y/o Sesión de caja.
   *
   * - Sesión: esa sesión de la tienda (y de la caja, si también llega); el
   *   período no la recorta, para que la cifra sea la del detalle.
   * - Solo Caja: sus sesiones abiertas dentro del período.
   * - Vendedor: se combina con ambos.
   * Las filas son por producto y variante (`row_key`), con lo devuelto en la
   * sesión aparte; `revenue` es el monto bruto neto de devoluciones.
   */
  private async getSalesByProductForCashSessions(
    query: SalesAnalyticsQueryDto,
    startDate: Date,
    endDate: Date,
  ) {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);

    const sessions = await this.prisma.cash_register_sessions.findMany({
      where: {
        store_id: storeId,
        ...(query.cash_session_id != null
          ? { id: query.cash_session_id }
          : { opened_at: { gte: startDate, lte: endDate } }),
        ...(query.cash_register_id != null && {
          cash_register_id: query.cash_register_id,
        }),
      },
      select: { id: true },
      orderBy: { opened_at: 'desc' },
      take: MAX_CASH_SESSIONS_PER_PRODUCT_REPORT + 1,
    });
    // Tope del modo «solo Caja»: un período muy largo cargaría todas las
    // líneas de miles de sesiones en memoria. Se pide acotar el período en vez
    // de truncar en silencio (las cifras quedarían incompletas).
    if (sessions.length > MAX_CASH_SESSIONS_PER_PRODUCT_REPORT) {
      throw new VendixHttpException(
        ErrorCodes.SYS_VALIDATION_001,
        `La caja tiene más de ${MAX_CASH_SESSIONS_PER_PRODUCT_REPORT} sesiones en el período. Elige un período más corto o una sesión.`,
      );
    }

    const result = await computeSessionProductSales(
      this.prisma.withoutScope() as unknown as SessionProductSalesDb,
      {
        store_id: storeId,
        session_ids: sessions.map((s) => s.id),
        seller_user_ids: query.seller_user_id,
      },
    );
    const rows = filterSortSessionProductRows(result.rows, {
      sort: 'amount_desc',
    }).map((r) => ({
      row_key: r.row_key,
      product_id: r.product_id,
      product_variant_id: r.product_variant_id,
      product_name: r.variant_name
        ? `${r.product_name} - ${r.variant_name}`
        : r.product_name,
      sku: r.sku ?? '',
      unit: r.unit,
      units_sold: r.sold_quantity,
      units_returned: r.returned_quantity,
      units_net: r.net_quantity,
      revenue: r.gross_amount,
      discount_amount: r.discount_amount,
      tax_amount: r.tax_amount,
      net_amount: r.net_amount,
      average_price:
        r.sold_quantity > 0 ? round2(r.sold_amount / r.sold_quantity) : 0,
      profit_margin: null,
    }));

    if (query.page !== undefined && query.limit !== undefined) {
      const page = query.page;
      const limit = query.limit;
      return {
        data: rows.slice((page - 1) * limit, page * limit),
        meta: {
          pagination: {
            total: rows.length,
            page,
            limit,
            total_pages: Math.ceil(rows.length / limit),
          },
        },
      };
    }
    return rows;
  }

  /**
   * QUI-1288 — opciones de los filtros Caja y Sesión de «Por Producto»: cajas
   * de la tienda y sus sesiones abiertas en el período (las 200 más recientes).
   * Sin montos.
   */
  async getCashSessionFilterOptions(query: SalesAnalyticsQueryDto) {
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);
    const [registers, sessions] = await Promise.all([
      this.prisma.cash_registers.findMany({
        where: { store_id: storeId },
        select: { id: true, name: true, is_active: true },
        orderBy: { name: 'asc' },
      }),
      this.prisma.cash_register_sessions.findMany({
        where: {
          store_id: storeId,
          opened_at: { gte: startDate, lte: endDate },
          ...(query.cash_register_id != null && {
            cash_register_id: query.cash_register_id,
          }),
        },
        select: {
          id: true,
          cash_register_id: true,
          status: true,
          opened_at: true,
          closed_at: true,
          register: { select: { name: true } },
          opened_by_user: { select: { first_name: true, last_name: true } },
        },
        orderBy: { opened_at: 'desc' },
        take: 200,
      }),
    ]);
    return {
      registers,
      sessions: sessions.map((s) => ({
        id: s.id,
        cash_register_id: s.cash_register_id,
        register_name: s.register?.name ?? null,
        status: s.status,
        opened_at: s.opened_at,
        closed_at: s.closed_at,
        opened_by_name: s.opened_by_user
          ? `${s.opened_by_user.first_name ?? ''} ${s.opened_by_user.last_name ?? ''}`.trim()
          : null,
      })),
    };
  }

  /**
   * Ventas por Categoría (QUI-612): how the period's OPERATING revenue splits
   * across categories, so the parts add up to the same "Ingresos" of Resumen
   * de Ventas (`computeOperatingRevenue`).
   *
   * Attribution policy A, `primary`: every sold line counts ONCE, in the
   * product's primary category. `product_categories` has no `is_primary`
   * flag, so the primary category is the lowest `category_id` of the product
   * within this store (the deterministic tie-break of PR #644). A product with
   * no category in this store, a line without a product and an order without
   * live lines go to "Sin categoría" (`category_id` 0), which is never hidden:
   * it is a data alert. Adding the full revenue of a product to EACH of its
   * categories (what this endpoint did after the regression) makes the shares
   * add up to more than 100 %.
   *
   * Universe: completed sales (`COMPLETED_SALE_STATES`) of the store whose
   * `orders.created_at` (an instant) falls in the store-local window,
   * optionally of one channel — the same orders as Resumen de Ventas.
   *  - `units_sold` = Σ `order_items.quantity` of the live lines.
   *  - `revenue` = Σ of each line's share of its order's goods revenue
   *    (`subtotal − discount`, ex-VAT), split by the line's net base
   *    (`apportionOrderRevenue` / `LINE_REVENUE_WEIGHT_SQL`): the line's own
   *    discount when it has one, otherwise the order discount prorated by
   *    `total_price`.
   *  - The order's shipping revenue (`shipping − shipping tax`) belongs to no
   *    category: it comes as one row "Envío" (`category_id` -1,
   *    `attributable: false`), only when the period has shipping.
   *  - Σ `revenue` of all rows = operating revenue of the period, to the cent
   *    (`apportionCents`).
   *  - `percentage_of_total` = `revenue` over that total (every row, not just
   *    the returned page), apportioned with `sharesOfTotal` so the shares add
   *    up to exactly 100.
   *
   * The aggregation runs in SQL: one row per category, whatever the size of
   * the catalog or of the period.
   */
  async getSalesByCategory(query: SalesAnalyticsQueryDto) {
    const context = RequestContextService.getContext();
    if (!context?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const { startDate, endDate } = parseDateRange(query, tz);

    // Raw SQL bypasses the scoped client, so the tenant goes explicitly into
    // the query AND into the category subquery: a category of another store
    // never names this store's sales.
    const rows = await this.prisma.withoutScope().$queryRaw<
      Array<{
        kind: 'category' | 'shipping';
        category_id: number | null;
        category_name: string | null;
        units_sold: bigint | number | null;
        revenue: Prisma.Decimal | number | null;
      }>
    >`
      WITH sale_orders AS (
        SELECT
          o.id,
          ${ORDER_GOODS_REVENUE_SQL} AS goods_revenue,
          ${ORDER_SHIPPING_REVENUE_SQL} AS shipping_revenue
        FROM orders o
        WHERE o.store_id = ${storeId}
          AND o.state IN (${sqlStateList(COMPLETED_SALE_STATES)})
          AND o.created_at >= ${startDate}
          AND o.created_at <= ${endDate}
          ${query.channel ? Prisma.sql`AND o.channel = ${query.channel}::order_channel_enum` : Prisma.empty}
      ),
      sale_lines AS (
        SELECT
          so.goods_revenue,
          oi.product_id,
          oi.quantity,
          ${LINE_REVENUE_WEIGHT_SQL} AS line_weight,
          SUM(${LINE_REVENUE_WEIGHT_SQL}) OVER (PARTITION BY so.id) AS order_weight,
          COUNT(oi.id) OVER (PARTITION BY so.id) AS order_lines
        FROM sale_orders so
        -- [resid-fiscal] A cancelled line is not a sale: no units, no revenue.
        LEFT JOIN order_items oi
          ON oi.order_id = so.id
         AND oi.cancelled_at IS NULL
      )
      SELECT
        'category' AS kind,
        primary_category.id AS category_id,
        primary_category.name AS category_name,
        COALESCE(SUM(sl.quantity), 0) AS units_sold,
        COALESCE(SUM(
          CASE
            WHEN sl.order_lines = 0 THEN sl.goods_revenue
            WHEN sl.order_weight = 0 THEN sl.goods_revenue / sl.order_lines
            ELSE sl.goods_revenue * sl.line_weight / sl.order_weight
          END
        ), 0) AS revenue
      FROM sale_lines sl
      LEFT JOIN LATERAL (
        SELECT cat.id, cat.name
        FROM product_categories pc
        JOIN categories cat ON cat.id = pc.category_id
        WHERE pc.product_id = sl.product_id
          AND cat.store_id = ${storeId}
        ORDER BY pc.category_id ASC
        LIMIT 1
      ) primary_category ON TRUE
      GROUP BY primary_category.id, primary_category.name
      UNION ALL
      SELECT
        'shipping' AS kind,
        NULL AS category_id,
        NULL AS category_name,
        0 AS units_sold,
        COALESCE(SUM(so.shipping_revenue), 0) AS revenue
      FROM sale_orders so
    `;

    const categoryRows = rows
      .filter((row) => row.kind !== 'shipping')
      .map((row) => ({
        category_id: row.category_id ?? UNCATEGORIZED_CATEGORY_ID,
        category_name: row.category_name ?? UNCATEGORIZED_CATEGORY_NAME,
        units_sold: Number(row.units_sold ?? 0),
        revenue: Number(row.revenue ?? 0),
        attributable: true,
      }))
      .sort(
        (a, b) => b.revenue - a.revenue || a.category_id - b.category_id,
      );
    const shippingRevenue = rows
      .filter((row) => row.kind === 'shipping')
      .reduce((sum, row) => sum + Number(row.revenue ?? 0), 0);
    // Shipping is part of the operating revenue but of no category: it is
    // shown apart, last, and only when the period charged shipping.
    const allRows =
      round2(shippingRevenue) !== 0
        ? [
            ...categoryRows,
            {
              category_id: SHIPPING_CATEGORY_ID,
              category_name: SHIPPING_CATEGORY_NAME,
              units_sold: 0,
              revenue: shippingRevenue,
              attributable: false,
            },
          ]
        : categoryRows;

    const revenues = apportionCents(allRows.map((row) => row.revenue));
    const shares = sharesOfTotal(revenues);
    const allResults = allRows.map((row, index) => ({
      category_id: row.category_id,
      category_name: row.category_name,
      units_sold: row.units_sold,
      revenue: revenues[index],
      percentage_of_total: shares[index],
      attributable: row.attributable,
      attribution_policy: CATEGORY_ATTRIBUTION_POLICY,
    }));

    const isPaginated = query.page !== undefined && query.limit !== undefined;
    if (isPaginated) {
      const page = query.page!;
      const limit = query.limit!;
      const totalCount = allResults.length;
      const data = allResults.slice((page - 1) * limit, page * limit);

      return {
        data,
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

    return allResults.slice(0, query.limit || allResults.length);
  }

  async getSalesByPaymentMethod(query: SalesAnalyticsQueryDto) {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    const payments = await this.prisma.payments.findMany({
      where: {
        orders: {
          state: { in: this.COMPLETED_STATES },
          created_at: {
            gte: startDate,
            lte: endDate,
          },
        },
        state: 'succeeded',
      },
      include: {
        store_payment_method: {
          include: {
            system_payment_method: true,
          },
        },
      },
    });

    const methodMap = new Map<
      string,
      { displayName: string; count: number; amount: number }
    >();
    let totalAmount = 0;

    for (const payment of payments) {
      const amount = Number(payment.amount || 0);
      totalAmount += amount;

      const methodName =
        payment.store_payment_method?.system_payment_method?.name || 'unknown';
      const displayName =
        payment.store_payment_method?.display_name ||
        payment.store_payment_method?.system_payment_method?.display_name ||
        'Desconocido';

      const existing = methodMap.get(methodName) || {
        displayName,
        count: 0,
        amount: 0,
      };
      existing.count += 1;
      existing.amount += amount;
      methodMap.set(methodName, existing);
    }

    const allResults = Array.from(methodMap.entries())
      .map(([method, data]) => ({
        payment_method: method,
        display_name: data.displayName,
        transaction_count: data.count,
        total_amount: data.amount,
        percentage: totalAmount > 0 ? (data.amount / totalAmount) * 100 : 0,
      }))
      .sort((a, b) => b.total_amount - a.total_amount);

    const isPaginated = query.page !== undefined && query.limit !== undefined;
    if (isPaginated) {
      const page = query.page!;
      const limit = query.limit!;
      const totalCount = allResults.length;
      const data = allResults.slice((page - 1) * limit, page * limit);

      return {
        data,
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

    return allResults.slice(0, query.limit || allResults.length);
  }

  async getSalesTrends(query: SalesAnalyticsQueryDto) {
    const granularity = query.granularity || Granularity.DAY;
    const context = RequestContextService.getContext();

    if (!context?.store_id) {
      throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    }
    const storeId = context.store_id;

    // Hourly view (e.g. dashboard "today"): group by the store's LOCAL hour,
    // limited to the current local day up to "now". Timezone-aware so a sale at
    // 2pm store time lands on the 14:00 bucket (the other granularities stay UTC).
    if (granularity === Granularity.HOUR) {
      return this.getHourlyTrendsForToday(storeId, query.channel);
    }

    // Resolve the store timezone ONCE and drive both the date range and the
    // bucketing with it (single source of truth).
    const tz = await resolveStoreTimezone(this.prisma, storeId);
    const { startDate, endDate } = parseDateRange(query, tz);

    // Bucket by the store's LOCAL calendar. `localPeriodSql` emits the period as
    // an authoritative TEXT label (to_char(DATE_TRUNC(..., created_at AT TIME
    // ZONE 'UTC' AT TIME ZONE tz), fmt)); this avoids the pg driver re-parsing a
    // wall-clock timestamp tz-ambiguously, and the fill below reproduces the
    // exact same labels by walking the local calendar.
    const periodSql = localPeriodSql('o.created_at', tz, granularity);

    // withoutScope() needed: $queryRaw is not available on the scoped client.
    // storeId is validated above and used in the WHERE clause.
    //
    // QUI-610 review (propagation): revenue here MUST follow the same
    // operating-revenue formula as `computeSalesSummary` (subtotal −
    // discounts + shipping, ex-VAT) — the contract's `OPERATING_REVENUE_SQL`
    // is the single source of truth so the panel card and the trend chart
    // reconcile to the same number for the same period.
    const results = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{
        period: string;
        revenue: any;
        order_count: bigint;
        units_sold: any;
      }>
    >`
      SELECT
        ${periodSql} AS period,
        COALESCE(SUM(${OPERATING_REVENUE_SQL}), 0) AS revenue,
        COUNT(DISTINCT o.id) AS order_count,
        COALESCE(SUM(oi.units), 0) AS units_sold
      FROM orders o
      -- QUI-1396: LATERAL suma solo los artículos de las órdenes del período;
      -- agrupar aparte recorría los de todas las tiendas.
      LEFT JOIN LATERAL (
        SELECT SUM(items.quantity) AS units
        FROM order_items items
        WHERE items.order_id = o.id
          -- [resid-fiscal] — Excluir cancelados del trend de unidades
          -- vendidas por período (los dos queries que comparten este
          -- LEFT JOIN — trend bucketed y trend intradía).
          AND items.cancelled_at IS NULL
      ) oi ON TRUE
      WHERE o.store_id = ${storeId}
        AND o.state IN ('delivered', 'finished')
        AND o.created_at >= ${startDate}
        AND o.created_at <= ${endDate}
        ${query.channel ? Prisma.sql`AND o.channel = ${query.channel}::order_channel_enum` : Prisma.empty}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    const mapped: Array<{
      period: string;
      revenue: number;
      orders: number;
      units_sold: number;
      average_order_value: number;
    }> = results.map((r) => {
      const revenue = Number(r.revenue);
      const orders = Number(r.order_count);
      return {
        // period is already the authoritative local label from SQL — do NOT
        // re-derive it in JS (that reintroduced the tz-ambiguity bug).
        period: r.period,
        revenue,
        orders,
        units_sold: Number(r.units_sold),
        average_order_value: orders > 0 ? revenue / orders : 0,
      };
    });

    return fillTimeSeries(
      mapped,
      startDate,
      endDate,
      granularity,
      { revenue: 0, orders: 0, units_sold: 0, average_order_value: 0 },
      formatPeriodFromDate,
      tz,
    );
  }

  /**
   * Hourly sales trend for the current day in the store's LOCAL timezone.
   * Buckets run from 00:00 to the current local hour (inclusive); missing
   * hours are zero-filled. Uses the shared `resolveStoreTimezone` (single
   * source of truth) instead of a private copy.
   */
  private async getHourlyTrendsForToday(storeId: number, channel?: string) {
    const timezone = await resolveStoreTimezone(this.prisma, storeId);
    const tzSql = Prisma.raw(`'${timezone}'`);

    const results = await (this.prisma.withoutScope() as any).$queryRaw<
      Array<{
        hour_local: number;
        revenue: any;
        order_count: bigint;
        units_sold: any;
      }>
    >`
      SELECT
        EXTRACT(HOUR FROM (o.created_at AT TIME ZONE 'UTC' AT TIME ZONE ${tzSql}))::int AS hour_local,
        COALESCE(SUM(${OPERATING_REVENUE_SQL}), 0) AS revenue,
        COUNT(DISTINCT o.id) AS order_count,
        COALESCE(SUM(oi.units), 0) AS units_sold
      FROM orders o
      -- QUI-1396: LATERAL suma solo los artículos de las órdenes del período;
      -- agrupar aparte recorría los de todas las tiendas.
      LEFT JOIN LATERAL (
        SELECT SUM(items.quantity) AS units
        FROM order_items items
        WHERE items.order_id = o.id
          -- [resid-fiscal] — Excluir cancelados del trend de unidades
          -- vendidas por período (los dos queries que comparten este
          -- LEFT JOIN — trend bucketed y trend intradía).
          AND items.cancelled_at IS NULL
      ) oi ON TRUE
      WHERE o.store_id = ${storeId}
        AND o.state IN ('delivered', 'finished')
        -- QUI-1396: cota amplia (un día local dura 25 h como mucho) para poder
        -- usar el índice; el día exacto lo decide la condición siguiente.
        AND o.created_at >= (NOW() AT TIME ZONE 'UTC') - INTERVAL '26 hours'
        AND (o.created_at AT TIME ZONE 'UTC' AT TIME ZONE ${tzSql})::date
            = (NOW() AT TIME ZONE ${tzSql})::date
        ${channel ? Prisma.sql`AND o.channel = ${channel}::order_channel_enum` : Prisma.empty}
      GROUP BY 1
      ORDER BY 1 ASC
    `;

    // Current local date + hour: label the buckets and know where to stop.
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      hour12: false,
    }).formatToParts(new Date());
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
    const dateStr = `${get('year')}-${get('month')}-${get('day')}`;
    let currentHour = parseInt(get('hour'), 10);
    if (Number.isNaN(currentHour) || currentHour === 24) currentHour = 0;

    const byHour = new Map<number, any>();
    for (const r of results) byHour.set(Number(r.hour_local), r);

    const filled: Array<{
      period: string;
      revenue: number;
      orders: number;
      units_sold: number;
      average_order_value: number;
    }> = [];
    for (let h = 0; h <= currentHour; h++) {
      const r = byHour.get(h);
      const revenue = r ? Number(r.revenue) : 0;
      const orders = r ? Number(r.order_count) : 0;
      filled.push({
        period: `${dateStr}T${String(h).padStart(2, '0')}:00`,
        revenue,
        orders,
        units_sold: r ? Number(r.units_sold) : 0,
        average_order_value: orders > 0 ? revenue / orders : 0,
      });
    }
    return filled;
  }

  async getSalesByCustomer(query: SalesAnalyticsQueryDto) {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    const where = {
      state: { in: this.COMPLETED_STATES },
      customer_id: undefined,
      created_at: { gte: startDate, lte: endDate },
    };

    const isPaginated = query.page !== undefined && query.limit !== undefined;

    if (isPaginated) {
      const page = query.page!;
      const limit = query.limit!;

      const countGroups = await this.prisma.orders.groupBy({
        by: ['customer_id'],
        where,
      });
      const totalCount = countGroups.length;

      const results = await this.prisma.orders.groupBy({
        by: ['customer_id'],
        where,
        _sum: { grand_total: true },
        _count: { id: true },
        _max: { created_at: true },
        orderBy: { _sum: { grand_total: 'desc' } },
        skip: (page - 1) * limit,
        take: limit,
      });

      const customerIds = results
        .map((r) => r.customer_id)
        .filter(Boolean) as number[];
      const customers = await this.prisma.users.findMany({
        where: { id: { in: customerIds } },
        select: {
          id: true,
          username: true,
          first_name: true,
          last_name: true,
          email: true,
        },
      });
      const customerMap = new Map(customers.map((c) => [c.id, c]));

      const data = results.map((r) => {
        const customer = customerMap.get(r.customer_id as number);
        const totalSpent = Number(r._sum.grand_total || 0);
        const totalOrders = r._count.id || 0;
        const customerName = customer
          ? `${customer.first_name || ''} ${customer.last_name || ''}`.trim() ||
            customer.username ||
            'Cliente'
          : 'Cliente';

        return {
          customer_id: r.customer_id,
          customer_name: customerName,
          email: customer?.email || '',
          total_orders: totalOrders,
          total_spent: totalSpent,
          average_order_value: totalOrders > 0 ? totalSpent / totalOrders : 0,
          last_order_date: r._max.created_at?.toISOString() || null,
        };
      });

      return {
        data,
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

    // Non-paginated (retrocompatible)
    const results = await this.prisma.orders.groupBy({
      by: ['customer_id'],
      where,
      _sum: { grand_total: true },
      _count: { id: true },
      _max: { created_at: true },
      orderBy: { _sum: { grand_total: 'desc' } },
      take: query.limit || 50,
    });

    const customerIds = results
      .map((r) => r.customer_id)
      .filter(Boolean) as number[];
    const customers = await this.prisma.users.findMany({
      where: { id: { in: customerIds } },
      select: {
        id: true,
        username: true,
        first_name: true,
        last_name: true,
        email: true,
      },
    });
    const customerMap = new Map(customers.map((c) => [c.id, c]));

    return results.map((r) => {
      const customer = customerMap.get(r.customer_id as number);
      const totalSpent = Number(r._sum.grand_total || 0);
      const totalOrders = r._count.id || 0;
      const customerName = customer
        ? `${customer.first_name || ''} ${customer.last_name || ''}`.trim() ||
          customer.username ||
          'Cliente'
        : 'Cliente';

      return {
        customer_id: r.customer_id,
        customer_name: customerName,
        email: customer?.email || '',
        total_orders: totalOrders,
        total_spent: totalSpent,
        average_order_value: totalOrders > 0 ? totalSpent / totalOrders : 0,
        last_order_date: r._max.created_at?.toISOString() || null,
      };
    });
  }

  async getSalesByChannel(query: SalesAnalyticsQueryDto) {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    // QUI-610 review (propagation): revenue MUST be operating revenue
    // (subtotal − discounts + shipping, ex-VAT) so the channel breakdown
    // reconciles with `computeSalesSummary` and the XLSX export. Derive
    // from the three order-level monetary components and feed them to
    // `computeOperatingRevenue` (the contract helper) instead of summing
    // `grand_total`, which carries VAT and inflates the figure ~19 %.
    const results = await this.prisma.orders.groupBy({
      by: ['channel'],
      where: {
        state: { in: this.COMPLETED_STATES },
        created_at: {
          gte: startDate,
          lte: endDate,
        },
      },
      _sum: {
        subtotal_amount: true,
        discount_amount: true,
        shipping_cost: true,
        shipping_tax_amount: true,
      },
      _count: {
        id: true,
      },
    });

    const labels: Record<string, string> = {
      pos: 'Punto de Venta',
      ecommerce: 'Tienda Online',
      agent: 'Agente IA',
      whatsapp: 'WhatsApp',
      marketplace: 'Marketplace',
    };

    const withRevenue = results.map((r) => {
      const revenue = computeOperatingRevenue({
        subtotal: Number(r._sum.subtotal_amount || 0),
        discounts: Number(r._sum.discount_amount || 0),
        shipping: Number(r._sum.shipping_cost || 0),
        shipping_tax: Number(r._sum.shipping_tax_amount || 0),
        tax: 0,
      });
      return { r, revenue };
    });

    const total = withRevenue.reduce((sum, row) => sum + row.revenue, 0);

    const allResults = withRevenue
      .map(({ r, revenue }) => ({
        channel: r.channel,
        display_name: labels[r.channel] || r.channel,
        order_count: r._count.id,
        revenue,
        percentage: total > 0 ? (revenue / total) * 100 : 0,
      }))
      .sort((a, b) => b.revenue - a.revenue);

    const isPaginated = query.page !== undefined && query.limit !== undefined;
    if (isPaginated) {
      const page = query.page!;
      const limit = query.limit!;
      const totalCount = allResults.length;
      const data = allResults.slice((page - 1) * limit, page * limit);

      return {
        data,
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

    return allResults.slice(0, query.limit || allResults.length);
  }

  /**
   * QUI-549: variante flat-array de getSalesByChannel para exportación XLSX.
   * Devuelve todos los canales (sin paginación ni slice de limit) en el
   * mismo shape que la vista de pantalla. Como `orders.channel` es enum con
   * máximo 5 valores (pos, ecommerce, agent, whatsapp, marketplace), el
   * `take: 10000` es solo defensa — el groupBy retorna un row por valor.
   */
  async getSalesByChannelForExport(query: SalesAnalyticsQueryDto) {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    // QUI-610 review (propagation): same ex-VAT derivation as
    // `getSalesByChannel` (subtotal − discounts + shipping). Without this
    // fix, the XLSX download reported VAT-inclusive figures while the
    // panel card reported ex-VAT, and the export would not reconcile with
    // the screen for the same period.
    const results = await this.prisma.orders.groupBy({
      by: ['channel'],
      where: {
        state: { in: this.COMPLETED_STATES },
        created_at: {
          gte: startDate,
          lte: endDate,
        },
        ...(query.channel && { channel: query.channel }),
      },
      _sum: {
        subtotal_amount: true,
        discount_amount: true,
        shipping_cost: true,
        shipping_tax_amount: true,
      },
      _count: { id: true },
    });

    const labels: Record<string, string> = {
      pos: 'Punto de Venta',
      ecommerce: 'Tienda Online',
      agent: 'Agente IA',
      whatsapp: 'WhatsApp',
      marketplace: 'Marketplace',
    };

    const withRevenue = results.map((r) => ({
      r,
      revenue: computeOperatingRevenue({
        subtotal: Number(r._sum.subtotal_amount || 0),
        discounts: Number(r._sum.discount_amount || 0),
        shipping: Number(r._sum.shipping_cost || 0),
        shipping_tax: Number(r._sum.shipping_tax_amount || 0),
        tax: 0,
      }),
    }));
    const total = withRevenue.reduce((sum, row) => sum + row.revenue, 0);

    return withRevenue
      .map(({ r, revenue }) => ({
        channel: r.channel,
        display_name: labels[r.channel] || r.channel,
        order_count: r._count.id,
        revenue: Math.round(revenue * 100) / 100,
        percentage:
          total > 0 ? Math.round((revenue / total) * 10000) / 100 : 0,
      }))
      .sort((a, b) => b.revenue - a.revenue);
  }

  /**
   * Raw dataset for the sales export, split into two coherent shapes so the
   * emission phase never double-counts:
   *
   * - `orders`: one row per order with the order-level totals (subtotal,
   *   discount, tax, shipping, grand_total) stated EXACTLY ONCE. Summing
   *   `grand_total` here yields the true period revenue.
   * - `items`: one row per order line (no order-level totals).
   *
   * All values are RAW: money as `number`, dates as raw `Date` instants (the
   * ReportBuilder formats them in the store timezone downstream). No values are
   * pre-formatted here.
   *
   * Filters honored (all optional, all through the store-scoped client — no
   * manual `store_id`): `channel`, `category_id` (orders containing an item in
   * that category), `brand_id` (orders containing an item of that brand),
   * `payment_method` (orders with a succeeded payment whose canonical system
   * payment-method `name` matches). When `category_id`/`brand_id` is set, the
   * `items` dataset is narrowed to the matching lines; order-level totals in
   * `orders` always reflect the whole order (they cannot be decomposed by
   * category/brand).
   *
   * State defaults to COMPLETED_STATES (`['delivered', 'finished']`); pass
   * `options.states` to include pending / cancelled / refunded orders.
   *
   * The whole range is paged (no silent `take` cap). If the hard safety ceiling
   * ({@link ORDER_EXPORT_HARD_LIMIT}) is reached, `truncated` is set true — an
   * explicit signal, never a mute cut.
   */
  async getOrdersForExport(
    query: SalesAnalyticsQueryDto,
    options?: GetOrdersForExportOptions,
  ): Promise<OrdersExportResult> {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    const states: order_state_enum[] =
      options?.states ??
      ([...this.COMPLETED_STATES] as unknown as order_state_enum[]);

    // Product-level filter reused for both the order membership predicate and
    // the item-include narrowing.
    const hasProductFilter =
      query.category_id != null || query.brand_id != null;
    const productMatch: Prisma.productsWhereInput = {
      ...(query.category_id != null && {
        product_categories: { some: { category_id: query.category_id } },
      }),
      ...(query.brand_id != null && { brand_id: query.brand_id }),
    };

    const where: Prisma.ordersWhereInput = {
      state: { in: states },
      ...(query.channel && { channel: query.channel }),
      created_at: { gte: startDate, lte: endDate },
      ...(hasProductFilter && {
        order_items: { some: { products: { is: productMatch } } },
      }),
      ...(query.payment_method && {
        payments: {
          some: {
            state: 'succeeded',
            store_payment_method: {
              system_payment_method: { name: query.payment_method },
            },
          },
        },
      }),
    };

    const orders: OrderExportRow[] = [];
    const items: OrderItemExportRow[] = [];
    let truncated = false;
    let cursorId: number | undefined;

    /**
     * Contexto de unidad por línea, recogido durante el paginado y aplicado al
     * final. Se difiere a propósito: resolver la unidad producto por producto
     * dentro del bucle sería un N+1 sobre un export que puede traer 100.000
     * órdenes; al final se resuelve todo el catálogo involucrado de una vez.
     */
    const unitContexts: Array<{
      row: OrderItemExportRow;
      productId: number | null;
      lineScale: number | null;
      stockUnitsConsumed: number | null;
      weight: number | null;
      presentationName: string | null;
    }> = [];

    // Cursor pagination on the unique `id` (stable, unique) pulls the FULL range
    // without an offset penalty and without dropping rows silently.
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const batch = await this.prisma.orders.findMany({
        where,
        include: {
          order_items: {
            ...(hasProductFilter && {
              where: { products: { is: productMatch } },
            }),
            include: {
              products: { select: { name: true, sku: true } },
            },
          },
          users: {
            select: {
              first_name: true,
              last_name: true,
              email: true,
              document_number: true,
              document_type: true,
            },
          },
          // Contrato compartido: TODOS los pagos cobrados, no sólo el último.
          // Con `take: 1` una orden pagada mitad en efectivo y mitad con
          // tarjeta declaraba un solo método y contaminaba cualquier
          // conciliación por medio de pago.
          payments: ORDER_PAYMENT_MEANS_INCLUDE,
        },
        orderBy: { id: 'desc' },
        take: ORDER_EXPORT_BATCH_SIZE,
        ...(cursorId !== undefined && {
          cursor: { id: cursorId },
          skip: 1,
        }),
      });

      for (const order of batch) {
        const customer = order.users;
        const customerName = customer
          ? `${customer.first_name || ''} ${customer.last_name || ''}`.trim() ||
            'Cliente'
          : 'Anónimo';
        // Una sola definición de la etiqueta, compartida con el tiquete POS y
        // la factura electrónica. Devuelve `undefined` cuando no hay pago
        // cobrado con nombre: el `'N/A'` es el placeholder que este reporte
        // eligió, y es contrato visible de su columna «Método de Pago».
        const paymentMethod = resolveOrderPaymentLabel(order.payments) ?? 'N/A';

        const lineTax = Number(order.tax_amount);
        const shippingCharged = Number(order.shipping_cost);
        const shippingTax = Number(order.shipping_tax_amount ?? 0);
        orders.push({
          order_number: order.order_number,
          // RAW instant — do NOT format here (emission phase renders in TZ).
          created_at: order.created_at ?? null,
          paid_at: resolveLatestPaidAt(order.payments),
          customer_name: customerName,
          customer_document: customer?.document_number || '',
          customer_document_type: customer?.document_type || '',
          customer_email: customer?.email || '',
          channel: order.channel,
          payment_method: paymentMethod,
          currency: order.currency ?? null,
          subtotal: Number(order.subtotal_amount),
          discount: Number(order.discount_amount),
          tax: lineTax,
          shipping_tax: shippingTax,
          total_tax: round2(lineTax + shippingTax),
          shipping: shippingCharged,
          shipping_base: round2(shippingCharged - shippingTax),
          tip: Number(order.tip_amount ?? 0),
          grand_total: Number(order.grand_total),
          state: order.state,
        });

        for (const item of order.order_items) {
          const row: OrderItemExportRow = {
            order_number: order.order_number,
            product_name: item.product_name,
            sku: item.products?.sku || item.variant_sku || '',
            quantity: Number(item.quantity),
            unit: '',
            unit_price: Number(item.unit_price),
            line_total: Number(item.total_price),
          };
          items.push(row);
          unitContexts.push({
            row,
            productId: item.product_id ?? null,
            // Snapshot de la línea, no el valor vigente del catálogo: si hoy se
            // cambia la escala del producto, el reporte del año pasado tiene
            // que seguir diciendo lo que dijo entonces.
            lineScale: item.price_unit_quantity ?? null,
            stockUnitsConsumed: item.stock_units_consumed ?? null,
            weight: item.weight != null ? Number(item.weight) : null,
            presentationName: item.applied_price_tier_name_snapshot ?? null,
          });
        }
      }

      if (batch.length < ORDER_EXPORT_BATCH_SIZE) break;
      cursorId = batch[batch.length - 1].id;

      if (orders.length >= ORDER_EXPORT_HARD_LIMIT) {
        truncated = true;
        break;
      }
    }

    await this.applySaleUnits(unitContexts);

    return { orders, items, truncated };
  }

  /**
   * Reescribe `quantity` de cada línea a la unidad en que el producto se vende
   * y llena `unit`. Se ejecuta una sola vez sobre todo el dataset del export.
   *
   * Las líneas cuyo producto no declara unidad ni escala no aparecen en el mapa
   * y salen intactas: ese es el camino del catálogo mayoritario y la garantía
   * de que el archivo de un comercio normal es byte a byte el de siempre.
   */
  private async applySaleUnits(
    contexts: Array<{
      row: OrderItemExportRow;
      productId: number | null;
      lineScale: number | null;
      stockUnitsConsumed: number | null;
      weight: number | null;
      presentationName: string | null;
    }>,
  ): Promise<void> {
    if (contexts.length === 0) return;

    const saleUnits = await resolveSaleUnitCodes(
      this.prisma as any,
      contexts.map((c) => c.productId),
    );

    for (const context of contexts) {
      const info =
        context.productId != null ? saleUnits.get(context.productId) : undefined;

      // Sin presentación, la escala manda: la del snapshot si la línea la
      // guardó, y si no la vigente del producto (líneas anteriores a QUI-648).
      const scale = context.lineScale ?? info?.priceUnitQuantity ?? null;

      const display = formatQuantityInSaleUnit(context.row.quantity, {
        priceUnitQuantity: scale,
        stockUomCode: info?.stockUomCode,
        saleUnitCode: info?.saleUnitCodeForScale(scale) ?? null,
        presentationName: context.presentationName,
        stockUnitsConsumed: context.stockUnitsConsumed,
        weight: context.weight,
      });

      context.row.quantity = display.value;
      context.row.unit = display.suffix;
    }
  }

  /**
   * Órdenes de «Ventas por vendedor». El vendedor es `seller_user_id` y, si no
   * hay, quien registró la orden si es personal y no un cliente (QUI-1284).
   */
  private salesByUserWhere(
    query: SalesAnalyticsQueryDto,
    startDate: Date,
    endDate: Date,
  ): Prisma.ordersWhereInput {
    const sellers = query.seller_user_id;
    const collectors = query.collected_by_user_id;
    const storeId = RequestContextService.getContext()?.store_id;
    if (!storeId) throw new VendixHttpException(ErrorCodes.STORE_CONTEXT_001);
    return {
      store_id: storeId,
      state: { in: [...this.COMPLETED_STATES] },
      created_at: { gte: startDate, lte: endDate },
      OR: [
        { seller_user_id: sellers?.length ? { in: sellers } : { not: null } },
        {
          seller_user_id: null,
          created_by_user_id: sellers?.length ? { in: sellers } : { not: null },
          users_orders_created_by: staffCreatorWhere(storeId),
        },
      ],
      ...(collectors?.length && {
        payments: { some: collectedByWhere(collectors) },
      }),
    };
  }

  /**
   * QUI-551: Ventas por usuario / vendedor (preview paginado).
   * Desglosa ventas por el usuario/vendedor interno que registró la orden.
   * Consulta hasta un tope de seguridad defensivo de 10,000 órdenes para agregar
   * métricas consolidadas por vendedor y pagina sobre el catálogo de vendedores.
   */
  async getSalesByUser(query: SalesAnalyticsQueryDto) {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);
    const where = this.salesByUserWhere(query, startDate, endDate);

    const orders = await this.prisma.orders.findMany({
      where,
      select: {
        id: true,
        created_at: true,
        grand_total: true,
        ...SALES_BY_USER_SELLER_SELECT,
        order_items: {
          select: {
            quantity: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
      take: 10_000,
    });

    const sellerMap = new Map<
      string,
      {
        id: string;
        user_id: number | null;
        user_name: string;
        user_email: string;
        orders_count: number;
        items_sold: number;
        grand_total: number;
        refunded_total: number;
        last_order_date: Date | null;
      }
    >();

    for (const order of orders) {
      const seller =
        order.users_orders_seller ?? order.users_orders_created_by;
      const sellerId = order.seller_user_id ?? order.created_by_user_id;
      const sellerKey = sellerId ? String(sellerId) : 'unassigned';

      let entry = sellerMap.get(sellerKey);
      if (!entry) {
        const userName = seller
          ? `${seller.first_name || ''} ${seller.last_name || ''}`.trim() ||
            seller.email ||
            'Vendedor'
          : 'Sin asignar';
        entry = {
          id: sellerKey,
          user_id: sellerId ?? null,
          user_name: userName,
          user_email: seller?.email || '',
          orders_count: 0,
          items_sold: 0,
          grand_total: 0,
          refunded_total: 0,
          last_order_date: null,
        };
        sellerMap.set(sellerKey, entry);
      }

      entry.orders_count += 1;
      const orderItemsCount = order.order_items.reduce(
        (sum, item) => sum + Number(item.quantity),
        0,
      );
      entry.items_sold += orderItemsCount;
      entry.grand_total += Number(order.grand_total);
      entry.refunded_total += sumRefunds(order.refunds);

      if (order.created_at) {
        if (!entry.last_order_date || order.created_at > entry.last_order_date) {
          entry.last_order_date = order.created_at;
        }
      }
    }

    const rows: SalesByUserSummaryRow[] = Array.from(sellerMap.values()).map(
      (entry) => ({
        ...entry,
        grand_total: round2(entry.grand_total),
        refunded_total: round2(entry.refunded_total),
        net_total: round2(entry.grand_total - entry.refunded_total),
        avg_order:
          entry.orders_count > 0
            ? round2(entry.grand_total / entry.orders_count)
            : 0,
      }),
    );

    rows.sort((a, b) => b.grand_total - a.grand_total);

    const page = query.page !== undefined && query.page !== null
      ? Math.max(1, Number(query.page))
      : 1;
    const limit = query.limit !== undefined && query.limit !== null
      ? Math.max(1, Math.min(100, Number(query.limit)))
      : 10;
    const total = rows.length;
    const total_pages = Math.ceil(total / limit);
    const pagedData = rows.slice((page - 1) * limit, page * limit);

    return {
      data: pagedData,
      meta: {
        pagination: {
          total,
          page,
          limit,
          total_pages,
        },
        truncated: orders.length >= 10_000,
      },
    };
  }

  /**
   * QUI-551: Ventas por usuario / vendedor para exportación XLSX multi-hoja.
   * Dataset completo en el rango procesado en lotes de `ORDER_EXPORT_BATCH_SIZE (1000)`
   * mediante paginación por cursor sobre `id: 'desc'`.
   *
   * Nota de ordenamiento: `id: 'desc'` garantiza index scans deterministas en el cursor.
   * La métrica `last_order_date` por vendedor se calcula comparando timestamps (`created_at`),
   * por lo que siempre preserva la fecha más reciente con independencia del orden del cursor.
   * Si se alcanza el techo de seguridad (ORDER_EXPORT_HARD_LIMIT = 100,000 órdenes),
   * se activa el flag `truncated: true`.
   */
  async getSalesByUserForExport(
    query: SalesAnalyticsQueryDto,
  ): Promise<SalesByUserExportResult> {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);
    const where = this.salesByUserWhere(query, startDate, endDate);

    let totalProcessedOrders = 0;
    let truncated = false;

    const summaryMap = new Map<
      string,
      {
        id: string;
        user_id: number | null;
        user_name: string;
        user_email: string;
        orders_count: number;
        items_sold: number;
        grand_total: number;
        refunded_total: number;
        last_order_date: Date | null;
      }
    >();

    const brandMap = new Map<
      string,
      {
        user_name: string;
        brand_name: string;
        orderIds: Set<number>;
        items_sold: number;
        grand_total: number;
      }
    >();

    const supplierMap = new Map<
      string,
      {
        user_name: string;
        supplier_name: string;
        orderIds: Set<number>;
        items_sold: number;
        grand_total: number;
      }
    >();

    let cursorId: number | undefined;
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const batch = await this.prisma.orders.findMany({
        where,
        select: {
          id: true,
          created_at: true,
          grand_total: true,
          ...SALES_BY_USER_SELLER_SELECT,
          order_items: {
            select: {
              id: true,
              order_id: true,
              quantity: true,
              total_price: true,
              products: {
                select: {
                  id: true,
                  brands: {
                    select: {
                      name: true,
                    },
                  },
                  supplier_products: {
                    select: {
                      is_preferred: true,
                      suppliers: {
                        select: {
                          name: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        orderBy: { id: 'desc' },
        take: ORDER_EXPORT_BATCH_SIZE,
        ...(cursorId !== undefined && {
          cursor: { id: cursorId },
          skip: 1,
        }),
      });

      for (const order of batch) {
        const seller =
        order.users_orders_seller ?? order.users_orders_created_by;
        const sellerId = order.seller_user_id ?? order.created_by_user_id;
        const sellerKey = sellerId ? String(sellerId) : 'unassigned';

        const userName = seller
          ? `${seller.first_name || ''} ${seller.last_name || ''}`.trim() ||
            seller.email ||
            'Vendedor'
          : 'Sin asignar';
        const userEmail = seller?.email || '';

        let sumEntry = summaryMap.get(sellerKey);
        if (!sumEntry) {
          sumEntry = {
            id: sellerKey,
            user_id: sellerId ?? null,
            user_name: userName,
            user_email: userEmail,
            orders_count: 0,
            items_sold: 0,
            grand_total: 0,
            refunded_total: 0,
            last_order_date: null,
          };
          summaryMap.set(sellerKey, sumEntry);
        }

        sumEntry.orders_count += 1;
        sumEntry.grand_total += Number(order.grand_total);
        sumEntry.refunded_total += sumRefunds(order.refunds);
        if (order.created_at) {
          if (!sumEntry.last_order_date || order.created_at > sumEntry.last_order_date) {
            sumEntry.last_order_date = order.created_at;
          }
        }

        for (const item of order.order_items) {
          const qty = Number(item.quantity);
          const itemTotal = Number(item.total_price);
          sumEntry.items_sold += qty;

          const brandName = item.products?.brands?.name || 'Sin marca';
          const brandKey = `${sellerKey}::${brandName}`;
          let bEntry = brandMap.get(brandKey);
          if (!bEntry) {
            bEntry = {
              user_name: userName,
              brand_name: brandName,
              orderIds: new Set<number>(),
              items_sold: 0,
              grand_total: 0,
            };
            brandMap.set(brandKey, bEntry);
          }
          bEntry.orderIds.add(order.id);
          bEntry.items_sold += qty;
          bEntry.grand_total += itemTotal;

          const spList = item.products?.supplier_products || [];
          const preferredSp = spList.find((sp) => sp.is_preferred) || spList[0];
          const supplierName = preferredSp?.suppliers?.name || 'Sin proveedor';
          const supplierKey = `${sellerKey}::${supplierName}`;
          let sEntry = supplierMap.get(supplierKey);
          if (!sEntry) {
            sEntry = {
              user_name: userName,
              supplier_name: supplierName,
              orderIds: new Set<number>(),
              items_sold: 0,
              grand_total: 0,
            };
            supplierMap.set(supplierKey, sEntry);
          }
          sEntry.orderIds.add(order.id);
          sEntry.items_sold += qty;
          sEntry.grand_total += itemTotal;
        }
      }

      totalProcessedOrders += batch.length;
      if (totalProcessedOrders >= ORDER_EXPORT_HARD_LIMIT) {
        truncated = true;
        break;
      }

      if (batch.length < ORDER_EXPORT_BATCH_SIZE) break;
      cursorId = batch[batch.length - 1].id;
    }

    const summary: SalesByUserSummaryRow[] = Array.from(summaryMap.values())
      .map((entry) => ({
        ...entry,
        grand_total: round2(entry.grand_total),
        refunded_total: round2(entry.refunded_total),
        net_total: round2(entry.grand_total - entry.refunded_total),
        avg_order:
          entry.orders_count > 0
            ? round2(entry.grand_total / entry.orders_count)
            : 0,
      }))
      .sort((a, b) => b.grand_total - a.grand_total);

    const byBrand: SalesByUserBrandRow[] = Array.from(brandMap.values())
      .map((b) => ({
        user_name: b.user_name,
        brand_name: b.brand_name,
        orders_count: b.orderIds.size,
        items_sold: b.items_sold,
        grand_total: round2(b.grand_total),
      }))
      .sort((a, b) => b.grand_total - a.grand_total);

    const bySupplier: SalesByUserSupplierRow[] = Array.from(supplierMap.values())
      .map((s) => ({
        user_name: s.user_name,
        supplier_name: s.supplier_name,
        orders_count: s.orderIds.size,
        items_sold: s.items_sold,
        grand_total: round2(s.grand_total),
      }))
      .sort((a, b) => b.grand_total - a.grand_total);

    return { summary, byBrand, bySupplier, truncated };
  }

  /**
   * B10 — Propinas por mesero. Lee únicamente `orders.tip_amount` /
   * `tip_waiter_id`: es la única fuente con atribución de mesero. Las
   * asignaciones proporcionales en `order_financial_accounts.tip_amount`
   * (cuenta dividida en split-bill) no tienen columna de mesero y se excluyen
   * a propósito para no arrastrar un doble conteo por reconciliar.
   *
   * Agregación compartida entre {@link getTipsByWaiter} (paginada) y
   * {@link getTipsByWaiterForExport} (hoja única, sin recorte de página).
   */
  private async aggregateTipsByWaiter(
    query: SalesAnalyticsQueryDto,
  ): Promise<{ rows: TipsByWaiterRow[]; truncated: boolean }> {
    const tz = await this.getStoreTimezone();
    const { startDate, endDate } = parseDateRange(query, tz);

    const orders = await this.prisma.orders.findMany({
      where: {
        state: { in: this.COMPLETED_STATES },
        created_at: {
          gte: startDate,
          lte: endDate,
        },
        tip_amount: { gt: 0 },
      },
      select: {
        id: true,
        created_at: true,
        tip_amount: true,
        tip_waiter_id: true,
        // QUI-1293 / QUI-1300 — reembolsos completados con la misma regla de
        // atribución que el cálculo y el tiquete (`totalRefundedTipCents`).
        refunds: {
          where: { state: 'completed' },
          select: {
            amount: true,
            subtotal_refund: true,
            tax_refund: true,
            shipping_refund: true,
            order_effect: true,
            refund_items: { select: { id: true }, take: 1 },
          },
        },
        users_orders_tip_waiter_idTousers: {
          select: {
            id: true,
            first_name: true,
            last_name: true,
            email: true,
          },
        },
      },
      orderBy: { created_at: 'desc' },
      take: 10_000,
    });

    const waiterMap = new Map<
      string,
      {
        id: string;
        waiter_id: number | null;
        waiter_name: string;
        waiter_email: string;
        tipped_orders_count: number;
        total_tips: number;
        last_tip_date: Date | null;
      }
    >();

    for (const order of orders) {
      // QUI-1293 / QUI-1300 — la propina devuelta al cliente ya no es del mesero.
      const tipCents = Math.round(Number(order.tip_amount) * 100);
      const refundedTipCents = totalRefundedTipCents(
        order.refunds ?? [],
        order.tip_amount,
      );
      const netTip = (tipCents - refundedTipCents) / 100;
      if (netTip <= 0) continue;
      const waiter = order.users_orders_tip_waiter_idTousers;
      const waiterId = order.tip_waiter_id;
      const waiterKey = waiterId ? String(waiterId) : 'unassigned';

      let entry = waiterMap.get(waiterKey);
      if (!entry) {
        const waiterName = waiter
          ? `${waiter.first_name || ''} ${waiter.last_name || ''}`.trim() ||
            waiter.email ||
            'Mesero'
          : 'Sin asignar';
        entry = {
          id: waiterKey,
          waiter_id: waiterId ?? null,
          waiter_name: waiterName,
          waiter_email: waiter?.email || '',
          tipped_orders_count: 0,
          total_tips: 0,
          last_tip_date: null,
        };
        waiterMap.set(waiterKey, entry);
      }

      entry.tipped_orders_count += 1;
      entry.total_tips += netTip;

      if (order.created_at) {
        if (!entry.last_tip_date || order.created_at > entry.last_tip_date) {
          entry.last_tip_date = order.created_at;
        }
      }
    }

    const rows: TipsByWaiterRow[] = Array.from(waiterMap.values()).map(
      (entry) => ({
        ...entry,
        total_tips: round2(entry.total_tips),
        avg_tip:
          entry.tipped_orders_count > 0
            ? round2(entry.total_tips / entry.tipped_orders_count)
            : 0,
      }),
    );

    rows.sort((a, b) => b.total_tips - a.total_tips);

    return { rows, truncated: orders.length >= 10_000 };
  }

  /** B10 — Propinas por mesero, paginado para la vista del panel. */
  async getTipsByWaiter(query: SalesAnalyticsQueryDto) {
    const { rows, truncated } = await this.aggregateTipsByWaiter(query);

    const page = query.page !== undefined && query.page !== null
      ? Math.max(1, Number(query.page))
      : 1;
    const limit = query.limit !== undefined && query.limit !== null
      ? Math.max(1, Math.min(100, Number(query.limit)))
      : 10;
    const total = rows.length;
    const total_pages = Math.ceil(total / limit);
    const pagedData = rows.slice((page - 1) * limit, page * limit);

    return {
      data: pagedData,
      meta: {
        pagination: {
          total,
          page,
          limit,
          total_pages,
        },
        truncated,
      },
    };
  }

  /**
   * B10 — Propinas por mesero para exportación XLSX. Mismo dataset que
   * {@link getTipsByWaiter} sin recorte de página, en una sola hoja resumen:
   * a diferencia de `sales/by-user` no se pidió desglose por marca ni
   * proveedor para propinas.
   */
  async getTipsByWaiterForExport(
    query: SalesAnalyticsQueryDto,
  ): Promise<TipsByWaiterExportResult> {
    const { rows, truncated } = await this.aggregateTipsByWaiter(query);
    return { summary: rows, truncated };
  }
}

export interface SalesByUserSummaryRow {
  id: string;
  user_id: number | null;
  user_name: string;
  user_email: string;
  orders_count: number;
  items_sold: number;
  /** Vendido: total de las órdenes, con impuestos. */
  grand_total: number;
  /** Devuelto de esas mismas órdenes. */
  refunded_total: number;
  /** Vendido − devuelto. */
  net_total: number;
  avg_order: number;
  last_order_date: Date | null;
}

export interface SalesByUserBrandRow {
  user_name: string;
  brand_name: string;
  orders_count: number;
  items_sold: number;
  grand_total: number;
}

export interface SalesByUserSupplierRow {
  user_name: string;
  supplier_name: string;
  orders_count: number;
  items_sold: number;
  grand_total: number;
}

export interface SalesByUserExportResult {
  summary: SalesByUserSummaryRow[];
  byBrand: SalesByUserBrandRow[];
  bySupplier: SalesByUserSupplierRow[];
  truncated?: boolean;
}

export interface TipsByWaiterRow {
  id: string;
  waiter_id: number | null;
  waiter_name: string;
  waiter_email: string;
  tipped_orders_count: number;
  total_tips: number;
  avg_tip: number;
  last_tip_date: Date | null;
}

export interface TipsByWaiterExportResult {
  summary: TipsByWaiterRow[];
  truncated?: boolean;
}

