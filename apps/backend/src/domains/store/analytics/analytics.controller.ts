import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { PermissionsGuard } from '../../auth/guards/permissions.guard';
import { Permissions } from '../../auth/decorators/permissions.decorator';
import { SalesAnalyticsService } from './services/sales-analytics.service';
import {
  InventoryAnalyticsService,
  calculateLowStockTotals,
  toMovementExportSheetRows,
} from './services/inventory-analytics.service';
import { ReservationFeesAnalyticsService } from './services/reservation-fees-analytics.service';
import { KdsDeliveriesAnalyticsService } from './services/kds-deliveries-analytics.service';
import { ProductsAnalyticsService } from './services/products-analytics.service';
import { OverviewAnalyticsService } from './services/overview-analytics.service';
import { CustomersAnalyticsService } from './services/customers-analytics.service';
import { FinancialAnalyticsService } from './services/financial-analytics.service';
import { PurchasesAnalyticsService } from './services/purchases-analytics.service';
import { ReviewsAnalyticsService } from './services/reviews-analytics.service';
import { DispatchAnalyticsService } from './services/dispatch-analytics.service';
import { SalesDimensionAnalyticsService } from './services/sales-dimension-analytics.service';
import { SalesByDimensionQueryDto } from './dto/sales-by-dimension-query.dto';
import {
  DispatchAnalyticsQueryDto,
  DispatchPlanillasQueryDto,
  DispatchRemisionesQueryDto,
  DispatchVehiculosQueryDto,
} from './dto/dispatch-report-query.dto';
import {
  AnalyticsQueryDto,
  PurchasesBySupplierQueryDto,
  SalesAnalyticsQueryDto,
  InventoryAnalyticsQueryDto,
  ProductsAnalyticsQueryDto,
} from './dto/analytics-query.dto';
import { PurchaseTrendsQueryDto } from './dto/purchase-trends-query.dto';
import {
  LowStockBySupplierQueryDto,
  LowStockBySupplierAnalyticsQueryDto,
} from './dto/low-stock-by-supplier-query.dto';
import { InventoryBySupplierQueryDto } from './dto/inventory-by-supplier-query.dto';
import { PayableAgingQueryDto } from './dto/payable-aging-query.dto';
import { ResponseService } from '../../../common/responses/response.service';
import { formatCellDate } from '@common/reports/report-builder';
import {
  emitReportExport,
  type ReportExportContext,
  type ReportRangeQuery,
} from '@common/reports/report-export';
import {
  ReportFilterLabelsService,
  type ReportFilterKey,
} from './services/report-filter-labels.service';
import {
  kpiSheet,
  sumTotals,
  REFUND_NOTES,
  noteFilter,
  truncationNotice,
} from './utils/report-export.helpers';
import type {
  ReportColumn,
  ReportSheet,
} from '@common/reports/report-column.types';
import { RequestContextService } from '@common/context/request-context.service';
import {
  resolveStoreTimezone,
  DEFAULT_STORE_TIMEZONE,
} from '@common/utils/store-timezone.util';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';

/** QUI-1086: warning shown (screen and XLSX) for stock without a recorded cost. */
const STOCK_WITHOUT_COST_WARNING = 'Sin costo registrado';

/** Upper bound of the screen exports that walk a paginated service. */
const SCREEN_EXPORT_ROWS_CAP = 10_000;

const ACQUISITION_CHANNEL_LABELS: Record<string, string> = {
  pos: 'POS',
  ecommerce: 'Tienda online',
  agent: 'Agente IA',
  whatsapp: 'WhatsApp',
  marketplace: 'Marketplace',
  no_purchase: 'Sin compra',
};

const MOVEMENT_TYPE_LABELS: Record<string, string> = {
  stock_in: 'Entrada',
  stock_out: 'Salida',
  sale: 'Venta',
  return: 'Devolución',
  transfer: 'Transferencia',
  adjustment: 'Ajuste',
  damage: 'Daño',
  expiration: 'Expiración',
};

/** Same names the dispatch screens show for who took the route. */
const CARRIER_TYPE_LABELS: Record<string, string> = {
  conductor_interno: 'Conductor interno',
  conductor_externo: 'Conductor externo',
  auxiliar: 'Auxiliar',
  domiciliario: 'Domiciliario',
  registrado_por: 'Registrado por',
};

const DISPATCH_ROUTE_STATUS_LABELS: Record<string, string> = {
  draft: 'Borrador',
  dispatched: 'Despachada',
  in_transit: 'En tránsito',
  closed: 'Cerrada',
  voided: 'Anulada',
};

const PURCHASE_ORDER_STATUS_LABELS: Record<string, string> = {
  approved: 'Aprobada',
  partial: 'Recepción parcial',
  received: 'Recibida',
};

const REFUND_STATE_LABELS: Record<string, string> = {
  requested: 'Solicitado',
  pending_approval: 'Pendiente de aprobación',
  approved: 'Aprobado',
  processing: 'En proceso',
  completed: 'Completado',
  failed: 'Fallido',
  cancelled: 'Cancelado',
};

/** Same names the order screen shows for a return settled without giving money back. */
const returnDecisionLabel = (row: {
  decision: string;
  replacement_status: string | null;
}): string => {
  if (row.decision === 'customer_assumes') return 'Lo asumió el cliente';
  if (row.replacement_status === 'delivered') return 'Repuesto';
  return row.replacement_status === 'pending' ? 'Por reponer' : 'Ya no se repone';
};

@Controller('store/analytics')
@UseGuards(PermissionsGuard)
export class AnalyticsController {
  constructor(
    private readonly sales_analytics_service: SalesAnalyticsService,
    private readonly inventory_analytics_service: InventoryAnalyticsService,
    private readonly products_analytics_service: ProductsAnalyticsService,
    private readonly overview_analytics_service: OverviewAnalyticsService,
    private readonly customers_analytics_service: CustomersAnalyticsService,
    private readonly financial_analytics_service: FinancialAnalyticsService,
    private readonly purchases_analytics_service: PurchasesAnalyticsService,
    private readonly reviews_analytics_service: ReviewsAnalyticsService,
    private readonly dispatch_analytics_service: DispatchAnalyticsService,
    private readonly sales_dimension_analytics_service: SalesDimensionAnalyticsService,
    private readonly response_service: ResponseService,
    private readonly prisma: StorePrismaService,
    private readonly reservation_fees_analytics_service: ReservationFeesAnalyticsService,
    private readonly kds_deliveries_analytics_service: KdsDeliveriesAnalyticsService,
    private readonly report_filter_labels_service: ReportFilterLabelsService,
  ) {}

  // ==================== REPORT EMISSION HELPERS ====================

  /**
   * Resolves the store timezone once per request (single source of truth).
   * Falls back to the platform default when there is no store context.
   */
  private async resolveReportTz(): Promise<string> {
    const storeId = RequestContextService.getStoreId();
    if (!storeId) return DEFAULT_STORE_TIMEZONE;
    return resolveStoreTimezone(this.prisma, storeId);
  }

  /**
   * Builds a {@link ReportSheet}. Rows arrive as concrete service DTOs (which
   * lack a string index signature); the ReportBuilder only reads them by column
   * key, so the widening cast here is safe and centralized.
   */
  private toSheet(
    name: string,
    columns: ReportColumn[],
    rows: readonly unknown[],
    tz: string,
    totals?: Record<string, unknown>,
  ): ReportSheet {
    return {
      name,
      columns,
      rows: rows as unknown as Record<string, unknown>[],
      tz,
      ...(totals ? { totals } : {}),
    };
  }

  /** Report context shown in the file name and in «Filtros aplicados». */
  private async context(
    title: string,
    tz: string,
    query: object,
    options: {
      keys?: ReportFilterKey[];
      period?: boolean;
      dayOnly?: boolean;
      /** Rows in the file when a cap left others out. */
      truncated?: number;
      /** Why a figure differs from the one of another report. */
      note?: string;
    } = {},
  ): Promise<ReportExportContext> {
    const filters = await this.report_filter_labels_service.describe(
      query,
      options.keys ?? [],
      tz,
    );
    if (options.truncated !== undefined) {
      filters.push(truncationNotice(options.truncated));
    }
    if (options.note) filters.push(noteFilter(options.note));
    return {
      title,
      tz,
      ...(options.period === false
        ? {}
        : { range: query as ReportRangeQuery }),
      ...(options.dayOnly ? { dayOnly: true } : {}),
      filters,
    };
  }

  /** Renders the sheets to xlsx and streams the download response. */
  private async emitReport(
    res: Response,
    base: string,
    ctx: ReportExportContext,
    sheets: ReportSheet[],
  ): Promise<void> {
    await emitReportExport(res, base, sheets, ctx);
  }

  // ==================== OVERVIEW ANALYTICS ====================

  @Get('overview/summary')
  @Permissions('store:analytics:read')
  async getOverviewSummary(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.overview_analytics_service.getOverviewSummary(query);
    return this.response_service.success(result);
  }

  @Get('overview/trends')
  @Permissions('store:analytics:read')
  async getOverviewTrends(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.overview_analytics_service.getOverviewTrends(query);
    return this.response_service.success(result);
  }

  // ==================== SALES ANALYTICS ====================

  @Get('sales/summary')
  @Permissions('store:analytics:read')
  async getSalesSummary(@Query() query: SalesAnalyticsQueryDto) {
    const result = await this.sales_analytics_service.getSalesSummary(query);
    return this.response_service.success(result);
  }

  @Get('sales/by-product')
  @Permissions('store:analytics:read')
  async getSalesByProduct(@Query() query: SalesAnalyticsQueryDto) {
    const result = await this.sales_analytics_service.getSalesByProduct(query);
    if (Array.isArray(result)) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
    );
  }

  /** QUI-1288 — opciones de los filtros Caja y Sesión de «Por Producto». */
  @Get('sales/cash-session-options')
  @Permissions('store:analytics:read')
  async getCashSessionFilterOptions(@Query() query: SalesAnalyticsQueryDto) {
    const result =
      await this.sales_analytics_service.getCashSessionFilterOptions(query);
    return this.response_service.success(result);
  }

  @Get('sales/by-category')
  @Permissions('store:analytics:read')
  async getSalesByCategory(@Query() query: SalesAnalyticsQueryDto) {
    const result = await this.sales_analytics_service.getSalesByCategory(query);
    if (Array.isArray(result)) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
    );
  }

  @Get('sales/by-payment-method')
  @Permissions('store:analytics:read')
  async getSalesByPaymentMethod(@Query() query: SalesAnalyticsQueryDto) {
    const result =
      await this.sales_analytics_service.getSalesByPaymentMethod(query);
    if (Array.isArray(result)) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
    );
  }

  @Get('sales/trends')
  @Permissions('store:analytics:read')
  async getSalesTrends(@Query() query: SalesAnalyticsQueryDto) {
    const result = await this.sales_analytics_service.getSalesTrends(query);
    return this.response_service.success(result);
  }

  @Get('sales/by-customer')
  @Permissions('store:analytics:read')
  async getSalesByCustomer(@Query() query: SalesAnalyticsQueryDto) {
    const result = await this.sales_analytics_service.getSalesByCustomer(query);
    if (Array.isArray(result)) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
    );
  }

  @Get('sales/reservation-fees')
  @Permissions('store:analytics:read')
  async getReservationFeesRetained(@Query() query: SalesAnalyticsQueryDto) {
    const report =
      await this.reservation_fees_analytics_service.getRetainedFees(query);
    return this.response_service.success(report.rows);
  }

  @Get('sales/reservation-fees/export')
  @Permissions('store:analytics:read')
  async exportReservationFeesRetained(
    @Query() query: SalesAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const report =
      await this.reservation_fees_analytics_service.getRetainedFees(query);

    const columns: ReportColumn[] = [
      { key: 'created_at', header: 'Fecha', type: 'datetime' },
      { key: 'order_number', header: 'Nº Gastos de reserva', type: 'text' },
      { key: 'source_order_number', header: 'Pedido cancelado', type: 'text' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'subtotal', header: 'Base', type: 'currency' },
      { key: 'tax', header: 'Impuesto', type: 'currency' },
      { key: 'total_retained', header: 'Total retenido', type: 'currency' },
      { key: 'payment_method', header: 'Medio de pago', type: 'text' },
      { key: 'suggested', header: 'Sugerido', type: 'currency' },
      { key: 'adjusted', header: 'Ajustado', type: 'text' },
      { key: 'reason', header: 'Motivo', type: 'text' },
      { key: 'store_credit', header: 'Saldo a favor', type: 'currency' },
      { key: 'refunded', header: 'Devuelto', type: 'currency' },
    ];

    await this.emitReport(res, 'gastos_de_reserva_retenidos', await this.context('Gastos de reserva', tz, query), [
      this.toSheet('Gastos de reserva', columns, report.rows, tz, {
        total_retained: report.summary.total_retained,
        tax: report.summary.tax,
      }),
    ]);
  }

  // QUI-1278 — entregas por KDS (productos que no se preparan): quién, cuándo,
  // estación y producto en el rango. Pantalla y Excel salen de la misma lectura.
  @Get('kitchen/deliveries')
  @Permissions('store:analytics:read')
  async getKdsDeliveries(@Query() query: AnalyticsQueryDto) {
    const report = await this.kds_deliveries_analytics_service.getDeliveries(query);
    return this.response_service.success(report.rows);
  }

  @Get('kitchen/deliveries/export')
  @Permissions('store:analytics:read')
  async exportKdsDeliveries(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const report = await this.kds_deliveries_analytics_service.getDeliveries(query);
    const columns: ReportColumn[] = [
      { key: 'delivered_at', header: 'Fecha', type: 'datetime' },
      { key: 'order_number', header: 'Orden', type: 'text' },
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'quantity', header: 'Cantidad', type: 'number' },
      { key: 'kds_name', header: 'Estación', type: 'text' },
      { key: 'delivered_by_name', header: 'Entregó', type: 'text' },
    ];
    await this.emitReport(res, 'entregas_por_kds', await this.context('Entregas por KDS', tz, query), [
      this.toSheet('Entregas por KDS', columns, report.rows, tz, {
        quantity: report.summary.units,
      }),
    ]);
  }

  @Get('sales/by-channel')
  @Permissions('store:analytics:read')
  async getSalesByChannel(@Query() query: SalesAnalyticsQueryDto) {
    const result = await this.sales_analytics_service.getSalesByChannel(query);
    if (Array.isArray(result)) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
    );
  }

  @Get('sales/by-channel/export')
  @Permissions('store:analytics:read')
  async exportSalesByChannel(
    @Query() query: SalesAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result =
      await this.sales_analytics_service.getSalesByChannelForExport(query);

    const channelColumns: ReportColumn[] = [
      { key: 'display_name', header: 'Canal', type: 'text' },
      { key: 'order_count', header: 'Órdenes', type: 'number' },
      { key: 'revenue', header: 'Ingresos', type: 'currency' },
      { key: 'percentage', header: '% Participación', type: 'number' },
    ];

    await this.emitReport(res, 'ventas_por_canal', await this.context('Ventas por canal', tz, query, { keys: ['channel'] }), [
      this.toSheet('Por canal', channelColumns, result, tz),
    ]);
  }

  @Get('sales/export')
  @Permissions('store:analytics:read')
  async exportSalesAnalytics(
    @Query() query: SalesAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result = await this.sales_analytics_service.getOrdersForExport(query);

    const orderColumns: ReportColumn[] = [
      { key: 'order_number', header: 'Nº Orden', type: 'text' },
      { key: 'created_at', header: 'Fecha', type: 'date' },
      { key: 'paid_at', header: 'Fecha de Pago', type: 'date' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'customer_document_type', header: 'Tipo Documento', type: 'text' },
      { key: 'customer_document', header: 'Documento', type: 'text' },
      { key: 'customer_email', header: 'Email', type: 'text' },
      { key: 'channel', header: 'Canal', type: 'text' },
      { key: 'payment_method', header: 'Método de Pago', type: 'text' },
      { key: 'currency', header: 'Moneda', type: 'text' },
      { key: 'subtotal', header: 'Subtotal', type: 'currency' },
      { key: 'discount', header: 'Descuento', type: 'currency' },
      // Impuestos y envío separados: el impuesto de una tarifa de envío gravada
      // NO está en `tax` (orders.tax_amount) y SÍ está dentro del envío cobrado.
      // Se muestra la base del envío para que la fila cuadre sin doble conteo:
      // Subtotal − Descuento + Total impuestos + Envío (base) + Propina = Gran Total.
      { key: 'tax', header: 'Impuesto productos', type: 'currency' },
      { key: 'shipping_tax', header: 'Impuesto envío', type: 'currency' },
      { key: 'total_tax', header: 'Total impuestos', type: 'currency' },
      { key: 'shipping_base', header: 'Envío (base)', type: 'currency' },
      { key: 'tip', header: 'Propina', type: 'currency' },
      { key: 'grand_total', header: 'Gran Total', type: 'currency' },
      { key: 'state', header: 'Estado', type: 'text' },
    ];

    // `quantity` llega en la unidad de venta del producto y `unit` la nombra.
    // Son DOS columnas y no una celda de texto "3 m" a propósito: una cantidad
    // escrita como texto deja de sumarse, ordenarse y graficarse en Excel, que
    // es justamente para lo que el comerciante descarga el archivo.
    const itemColumns: ReportColumn[] = [
      { key: 'order_number', header: 'Nº Orden', type: 'text' },
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'quantity', header: 'Cantidad', type: 'number' },
      { key: 'unit', header: 'Unidad', type: 'text', width: 14 },
      { key: 'unit_price', header: 'Precio Unitario', type: 'currency' },
      { key: 'line_total', header: 'Total Línea', type: 'currency' },
    ];

    const summary = await this.sales_analytics_service.getSalesSummary(query);

    await this.emitReport(res, 'ventas', await this.context('Resumen de Ventas', tz, query, { keys: ['category_id', 'brand_id', 'channel', 'payment_method'], truncated: result.truncated ? result.orders.length : undefined }), [
      this.toSheet('Órdenes', orderColumns, result.orders, tz),
      this.toSheet('Detalle', itemColumns, result.items, tz),
      kpiSheet('Resumen', [
        ['Ventas Totales', summary.total_revenue],
        ['Total Pedidos', summary.total_orders],
        ['Ticket Promedio', summary.average_order_value],
        ['Productos Vendidos', summary.total_units_sold],
        ['Clientes', summary.total_customers],
        ['Impuestos', summary.total_taxes],
        ['Propinas', summary.total_tips],
        ['Crecimiento', summary.revenue_growth],
        ['Crec. Ordenes', summary.orders_growth],
      ], tz, { informative: true }),
    ]);
  }

  @Get('sales/by-user')
  @Permissions('store:analytics:read')
  async getSalesByUser(@Query() query: SalesAnalyticsQueryDto) {
    const result = await this.sales_analytics_service.getSalesByUser(query);
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
      'Ventas por vendedor obtenidas correctamente',
      undefined,
      { truncated: result.meta.truncated },
    );
  }

  @Get('sales/by-user/export')
  @Permissions('store:analytics:read')
  async exportSalesByUser(
    @Query() query: SalesAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result =
      await this.sales_analytics_service.getSalesByUserForExport(query);

    const summaryColumns: ReportColumn[] = [
      { key: 'user_name', header: 'Vendedor', type: 'text' },
      { key: 'user_email', header: 'Correo', type: 'text' },
      { key: 'orders_count', header: 'Órdenes', type: 'number' },
      { key: 'items_sold', header: 'Unidades Vendidas', type: 'number' },
      { key: 'grand_total', header: 'Total Vendido', type: 'currency' },
      { key: 'refunded_total', header: 'Devuelto', type: 'currency' },
      { key: 'net_total', header: 'Neto', type: 'currency' },
      { key: 'avg_order', header: 'Ticket Promedio', type: 'currency' },
      { key: 'last_order_date', header: 'Última Venta', type: 'date', tz },
    ];

    const brandColumns: ReportColumn[] = [
      { key: 'user_name', header: 'Vendedor', type: 'text' },
      { key: 'brand_name', header: 'Marca', type: 'text' },
      { key: 'orders_count', header: 'Órdenes', type: 'number' },
      { key: 'items_sold', header: 'Unidades Vendidas', type: 'number' },
      { key: 'grand_total', header: 'Total Vendido', type: 'currency' },
    ];

    const supplierColumns: ReportColumn[] = [
      { key: 'user_name', header: 'Vendedor', type: 'text' },
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'orders_count', header: 'Órdenes', type: 'number' },
      { key: 'items_sold', header: 'Unidades Vendidas', type: 'number' },
      { key: 'grand_total', header: 'Total Vendido', type: 'currency' },
    ];

    await this.emitReport(res, 'ventas_por_vendedor', await this.context('Ventas por vendedor', tz, query, { keys: ['seller_user_id', 'collected_by_user_id'], truncated: result.truncated ? result.summary.length : undefined }), [
      this.toSheet('Resumen por vendedor', summaryColumns, result.summary, tz),
      this.toSheet('Por vendedor × marca', brandColumns, result.byBrand, tz),
      this.toSheet('Por vendedor × proveedor', supplierColumns, result.bySupplier, tz),
    ]);
  }

  @Get('sales/by-dimension')
  @Permissions('store:analytics:read')
  async getSalesByDimension(@Query() query: SalesByDimensionQueryDto) {
    const result =
      await this.sales_dimension_analytics_service.getSalesByDimension(query);
    const label = query.dimension === 'supplier' ? 'proveedor' : 'marca';
    return this.response_service.paginated(
      result.rows,
      result.total,
      result.page,
      result.limit,
      `Ventas por ${label} obtenidas correctamente`,
      undefined,
      { summary: result.summary },
    );
  }

  @Get('sales/by-dimension/export')
  @Permissions('store:analytics:read')
  async exportSalesByDimension(
    @Query() query: SalesByDimensionQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result =
      await this.sales_dimension_analytics_service.getSalesByDimensionForExport(
        query,
      );
    const dimensionHeader =
      query.dimension === 'supplier' ? 'Proveedor' : 'Marca';
    const dim: ReportColumn = {
      key: 'dimension_name',
      header: dimensionHeader,
      type: 'text',
    };
    const metrics = (withCustomers: boolean, withReferences: boolean) =>
      [
        { key: 'units', header: 'Unidades', type: 'number' },
        { key: 'net_sales', header: 'Venta neta', type: 'currency' },
        { key: 'orders', header: 'Órdenes', type: 'number' },
        ...(withCustomers
          ? [{ key: 'customers', header: 'Clientes', type: 'number' }]
          : []),
        ...(withReferences
          ? [{ key: 'references', header: 'Referencias', type: 'number' }]
          : []),
      ] as ReportColumn[];

    const summaryColumns: ReportColumn[] = [dim, ...metrics(true, true)];
    const productColumns: ReportColumn[] = [
      dim,
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'variant_name', header: 'Variante', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      ...metrics(true, false),
    ];
    const userColumns: ReportColumn[] = [
      dim,
      { key: 'user_name', header: 'Vendedor', type: 'text' },
      { key: 'user_document', header: 'Documento', type: 'text' },
      ...metrics(true, true),
    ];
    const customerColumns: ReportColumn[] = [
      dim,
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'customer_document', header: 'Documento', type: 'text' },
      ...metrics(false, true),
    ];

    await this.emitReport(
      res,
      query.dimension === 'supplier'
        ? 'ventas_por_proveedor'
        : 'ventas_por_marca',
      await this.context(`Ventas por ${dimensionHeader.toLowerCase()}`, tz, query, {
        keys: ['dimension', 'ids'],
        truncated: result.truncated ? result.by_product.length : undefined,
      }),
      [
        this.toSheet('Resumen', summaryColumns, result.dimension_rows, tz),
        this.toSheet('Por producto', productColumns, result.by_product, tz),
        this.toSheet('Por vendedor', userColumns, result.by_user, tz),
        this.toSheet('Por cliente', customerColumns, result.by_customer, tz),
      ],
    );
  }

  @Get('sales/tips-by-waiter')
  @Permissions('store:analytics:read')
  async getTipsByWaiter(@Query() query: SalesAnalyticsQueryDto) {
    const result = await this.sales_analytics_service.getTipsByWaiter(query);
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
      'Propinas por mesero obtenidas correctamente',
      undefined,
      { truncated: result.meta.truncated },
    );
  }

  @Get('sales/tips-by-waiter/export')
  @Permissions('store:analytics:read')
  async exportTipsByWaiter(
    @Query() query: SalesAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result =
      await this.sales_analytics_service.getTipsByWaiterForExport(query);

    const summaryColumns: ReportColumn[] = [
      { key: 'waiter_name', header: 'Mesero', type: 'text' },
      { key: 'waiter_email', header: 'Correo', type: 'text' },
      { key: 'tipped_orders_count', header: 'Órdenes con propina', type: 'number' },
      { key: 'total_tips', header: 'Total propinas', type: 'currency' },
      { key: 'avg_tip', header: 'Propina promedio', type: 'currency' },
      { key: 'last_tip_date', header: 'Última propina', type: 'date', tz },
    ];

    await this.emitReport(res, 'propinas_por_mesero', await this.context('Propinas por mesero', tz, query, { truncated: result.truncated ? result.summary.length : undefined }), [
      this.toSheet('Propinas por mesero', summaryColumns, result.summary, tz),
    ]);
  }

  // ==================== PRODUCTS ANALYTICS ====================

  @Get('products/summary')
  @Permissions('store:analytics:read')
  async getProductsSummary(@Query() query: ProductsAnalyticsQueryDto) {
    const result =
      await this.products_analytics_service.getProductsSummary(query);
    return this.response_service.success(result);
  }

  @Get('products/top-sellers')
  @Permissions('store:analytics:read')
  async getTopSellingProducts(@Query() query: ProductsAnalyticsQueryDto) {
    const result =
      await this.products_analytics_service.getTopSellingProducts(query);
    return this.response_service.success(result);
  }

  @Get('products/trends')
  @Permissions('store:analytics:read')
  async getProductsTrends(@Query() query: ProductsAnalyticsQueryDto) {
    const result =
      await this.products_analytics_service.getProductsTrends(query);
    return this.response_service.success(result);
  }

  @Get('products/table')
  @Permissions('store:analytics:read')
  async getProductsTable(@Query() query: ProductsAnalyticsQueryDto) {
    const result =
      await this.products_analytics_service.getProductsTable(query);
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
    );
  }

  @Get('products/export')
  @Permissions('store:analytics:read')
  async exportProductsAnalytics(
    @Query() query: ProductsAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.products_analytics_service.getProductsForExport(query);

    const columns: ReportColumn[] = [
      { key: 'name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'base_price', header: 'Precio Base', type: 'currency' },
      { key: 'cost_price', header: 'Precio Costo', type: 'currency' },
      { key: 'stock_quantity', header: 'Stock', type: 'number' },
      { key: 'units_sold', header: 'Unidades Vendidas', type: 'number' },
      // Stock y unidades vendidas ya vienen en la unidad de venta del producto;
      // esta columna la nombra sin convertir la cantidad en texto (un número
      // escrito como "3 m" deja de sumarse y ordenarse en Excel).
      { key: 'unit', header: 'Unidad', type: 'text', width: 14 },
      { key: 'revenue', header: 'Ingresos', type: 'currency' },
      // profit_margin is already a 0-100 percentage number (not a fraction), so
      // it is emitted as a plain number to avoid the ×100 double-scaling that a
      // `percent` column would apply.
      { key: 'profit_margin', header: 'Margen (%)', type: 'number' },
    ];

    const summary = await this.products_analytics_service.getProductsSummary(query);

    await this.emitReport(res, 'productos', await this.context('Productos', tz, query, { keys: ['category_id', 'brand_id'] }), [
      this.toSheet('Productos', columns, rows, tz),
      kpiSheet('Resumen', [
        ['Total Productos', summary.total_products],
        ['Productos Activos', summary.active_products],
        ['Ingresos', summary.total_revenue],
        ['Unidades Vendidas', summary.total_units_sold],
        ['Ingreso Promedio por Producto', summary.avg_revenue_per_product],
        ['Crec. Ingresos', summary.revenue_growth],
        ['Crec. Unidades', summary.units_growth],
      ], tz, { informative: true }),
    ]);
  }

  @Get('products/performance')
  @Permissions('store:analytics:read')
  async getProductPerformance(@Query() query: ProductsAnalyticsQueryDto) {
    const result =
      await this.products_analytics_service.getProductPerformance(query);
    if (Array.isArray(result)) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
    );
  }

  @Get('products/profitability')
  @Permissions('store:analytics:read')
  async getProductProfitability(@Query() query: ProductsAnalyticsQueryDto) {
    const result =
      await this.products_analytics_service.getProductProfitability(query);
    if ((result as any).products) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      (result as any).data,
      (result as any).meta.pagination.total,
      (result as any).meta.pagination.page,
      (result as any).meta.pagination.limit,
    );
  }

  @Get('products/performance/export')
  @Permissions('store:analytics:read')
  async exportProductPerformance(
    @Query() query: ProductsAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.products_analytics_service.getProductPerformanceForExport(
        query,
      );

    // The service returns rows keyed by their Spanish header labels; keys match
    // those labels exactly.
    const columns: ReportColumn[] = [
      { key: 'Producto', header: 'Producto', type: 'text' },
      { key: 'SKU', header: 'SKU', type: 'text' },
      { key: 'Unidades Vendidas', header: 'Unidades Vendidas', type: 'number' },
      { key: 'Unidad', header: 'Unidad', type: 'text', width: 14 },
      { key: 'Ingresos', header: 'Ingresos', type: 'currency' },
      { key: 'Devoluciones', header: 'Devoluciones', type: 'number' },
      { key: 'Monto Devuelto', header: 'Monto Devuelto', type: 'currency' },
      {
        key: 'Tasa Devolución (%)',
        header: 'Tasa Devolución (%)',
        type: 'number',
      },
      { key: 'Órdenes', header: 'Órdenes', type: 'number' },
    ];

    await this.emitReport(res, 'rendimiento_productos', await this.context('Rendimiento', tz, query, { keys: ['category_id', 'brand_id', 'search'] }), [
      this.toSheet('Rendimiento', columns, rows, tz),
    ]);
  }

  @Get('products/profitability/export')
  @Permissions('store:analytics:read')
  async exportProductProfitability(
    @Query() query: ProductsAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.products_analytics_service.getProductProfitabilityForExport(
        query,
      );

    // The service returns rows keyed by their Spanish header labels.
    const columns: ReportColumn[] = [
      { key: 'Producto', header: 'Producto', type: 'text' },
      { key: 'SKU', header: 'SKU', type: 'text' },
      { key: 'Categoría', header: 'Categoría', type: 'text' },
      { key: 'Unidades Vendidas', header: 'Unidades Vendidas', type: 'number' },
      { key: 'Unidad', header: 'Unidad', type: 'text', width: 14 },
      { key: 'Ingresos', header: 'Ingresos', type: 'currency' },
      {
        key: 'Costo Unitario (Snapshot)',
        header: 'Costo Unitario (Snapshot)',
        type: 'currency',
      },
      {
        key: 'Costo Unitario (Receta)',
        header: 'Costo Unitario (Receta)',
        type: 'currency',
      },
      { key: 'Costo Total', header: 'Costo Total', type: 'currency' },
      { key: 'Ganancia', header: 'Ganancia', type: 'currency' },
      { key: 'Margen (%)', header: 'Margen (%)', type: 'number' },
      { key: 'Markup (%)', header: 'Markup (%)', type: 'number' },
    ];

    await this.emitReport(res, 'rentabilidad_productos', await this.context('Rentabilidad', tz, query, { keys: ['category_id', 'brand_id', 'search'] }), [
      this.toSheet('Rentabilidad', columns, rows, tz),
    ]);
  }

  // ==================== INVENTORY ANALYTICS ====================

  @Get('inventory/summary')
  @Permissions('store:analytics:read')
  async getInventorySummary(@Query() query: InventoryAnalyticsQueryDto) {
    const result =
      await this.inventory_analytics_service.getInventorySummary(query);
    return this.response_service.success(result);
  }

  @Get('inventory/stock-levels')
  @Permissions('store:analytics:read')
  async getStockLevels(@Query() query: InventoryAnalyticsQueryDto) {
    const result = await this.inventory_analytics_service.getStockLevels(query);
    if (Array.isArray(result)) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
    );
  }

  @Get('inventory/low-stock')
  @Permissions('store:analytics:read')
  async getLowStockAlerts(@Query() query: InventoryAnalyticsQueryDto) {
    const result =
      await this.inventory_analytics_service.getLowStockAlerts(query);
    if (Array.isArray(result)) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
      undefined,
      undefined,
      { totals: result.meta.totals },
    );
  }

  @Get('inventory/low-stock/export')
  @Permissions('store:analytics:read')
  async exportLowStockAlerts(
    @Query() query: InventoryAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const rows = await this.inventory_analytics_service.getLowStockForExport(query);
    const tz = await this.resolveReportTz();
    const columns: ReportColumn[] = [
      { key: 'product_name', header: 'Producto', type: 'text', width: 36 },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'category_name', header: 'Categoría', type: 'text' },
      { key: 'stock_quantity', header: 'Stock Actual', type: 'number' },
      { key: 'min_stock_level', header: 'Stock Mínimo', type: 'number' },
      { key: 'reorder_point', header: 'Punto de Reorden', type: 'number' },
      { key: 'status', header: 'Estado', type: 'text' },
      { key: 'stock_value_at_risk', header: 'Valor en Riesgo', type: 'currency' },
      // QUI-1086: same warning as the screen for units without a recorded cost.
      { key: 'cost_warning', header: 'Aviso', type: 'text', width: 24 },
    ];
    const displayRows = rows.map((row) => ({
      ...row,
      status: row.status === 'out_of_stock' ? 'Agotado' : 'Stock bajo',
      cost_warning: row.has_cost ? null : STOCK_WITHOUT_COST_WARNING,
    }));
    await this.emitReport(res, 'stock_bajo', await this.context('Stock bajo', tz, query, { keys: ['location_id', 'category_id'], period: false }), [
      this.toSheet('Stock Bajo', columns, displayRows, tz, {
        product_name: 'TOTAL',
        ...calculateLowStockTotals(rows),
      }),
    ]);
  }

  @Get('inventory/movements')
  @Permissions('store:analytics:read')
  async getStockMovements(@Query() query: InventoryAnalyticsQueryDto) {
    const result =
      await this.inventory_analytics_service.getStockMovements(query);
    if ('pagination' in result.meta) {
      return this.response_service.paginated(
        result.data,
        result.meta.pagination.total,
        result.meta.pagination.page,
        result.meta.pagination.limit,
      );
    }
    // Sin page/limit: las filas más recientes hasta `limit`, y `meta.truncated`
    // dice si quedaron movimientos del período por fuera (QUI-618).
    return this.response_service.success(
      result.data,
      'Operation completed successfully',
      result.meta,
    );
  }

  /**
   * `data` sigue siendo el arreglo de filas por bodega: quien ya lo consumía no
   * cambia. La cobertura de costo y los totales viajan en `meta`, que es donde
   * el informe los lee para pintar la insignia de valuación parcial. Un total
   * subestimado sin ese aviso se lee como definitivo.
   */
  @Get('inventory/valuation')
  @Permissions('store:analytics:read')
  async getInventoryValuation(@Query() query: InventoryAnalyticsQueryDto) {
    const result =
      await this.inventory_analytics_service.getInventoryValuation(query);
    return this.response_service.success(
      result.rows,
      'Operation completed successfully',
      {
        ...result.totals,
        cost_coverage: result.coverage,
      },
    );
  }

  @Get('inventory/aging')
  @Permissions('store:analytics:read')
  async getInventoryAging(@Query() query: InventoryAnalyticsQueryDto) {
    const result =
      await this.inventory_analytics_service.getInventoryAging(query);
    return this.response_service.success(result);
  }

  @Get('inventory/expiring')
  @Permissions('store:analytics:read')
  async getExpiringProducts(@Query() query: InventoryAnalyticsQueryDto) {
    const result =
      await this.inventory_analytics_service.getExpiringProducts(query);
    return this.response_service.success(result);
  }

  @Get('inventory/movement-summary')
  @Permissions('store:analytics:read')
  async getMovementSummary(@Query() query: InventoryAnalyticsQueryDto) {
    const result =
      await this.inventory_analytics_service.getMovementSummary(query);
    return this.response_service.success(result);
  }

  @Get('inventory/movement-trends')
  @Permissions('store:analytics:read')
  async getMovementTrends(@Query() query: InventoryAnalyticsQueryDto) {
    const result =
      await this.inventory_analytics_service.getMovementTrends(query);
    return this.response_service.success(result);
  }

  @Get('inventory/movements/export')
  @Permissions('store:analytics:read')
  async exportMovementsXlsx(
    @Query() query: InventoryAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result =
      await this.inventory_analytics_service.getMovementsForExport(query);

    // QUI-618: bitácora de auditoría → fecha Y hora en la TZ de la tienda, como
    // la pantalla. Si el export llegó al tope, la última fila es un AVISO.
    const columns: ReportColumn[] = [
      { key: 'id', header: 'ID', type: 'number' },
      { key: 'created_at', header: 'Fecha', type: 'datetime' },
      { key: 'movement_type', header: 'Tipo', type: 'text' },
      { key: 'product_id', header: 'ID Producto', type: 'number' },
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'quantity', header: 'Cantidad', type: 'number' },
      { key: 'unit', header: 'Unidad', type: 'text', width: 14 },
      { key: 'from_location', header: 'Origen', type: 'text' },
      { key: 'to_location', header: 'Destino', type: 'text' },
      { key: 'user_name', header: 'Usuario', type: 'text' },
      { key: 'reason', header: 'Motivo', type: 'text' },
      { key: 'reference_type', header: 'Tipo Referencia', type: 'text' },
      { key: 'reference_id', header: 'Referencia', type: 'text' },
    ];

    await this.emitReport(res, 'movimientos_inventario', await this.context('Movimientos', tz, query, { keys: ['movement_type', 'location_id'] }), [
      this.toSheet(
        'Movimientos',
        columns,
        toMovementExportSheetRows(result),
        tz,
      ),
    ]);
  }

  @Get('inventory/ingredient-consumption')
  @Permissions('store:analytics:read')
  async getIngredientConsumption(
    @Query() query: InventoryAnalyticsQueryDto,
  ) {
    const result =
      await this.inventory_analytics_service.getIngredientConsumption(query);
    return this.response_service.success(
      result.data,
      'Operation completed successfully',
      result.meta,
    );
  }

  @Get('inventory/ingredient-consumption/export')
  @Permissions('store:analytics:read')
  async exportIngredientConsumptionXlsx(
    @Query() query: InventoryAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const { summaryRows, detailRows } =
      await this.inventory_analytics_service.getIngredientConsumptionForExport(
        query,
      );

    const summaryColumns: ReportColumn[] = [
      { key: 'ingredient_name', header: 'Insumo', type: 'text', width: 25 },
      { key: 'sku', header: 'SKU', type: 'text', width: 15 },
      { key: 'unit', header: 'Unidad', type: 'text', width: 12 },
      {
        key: 'total_consumed',
        header: 'Cant. Consumida',
        type: 'number',
        width: 16,
      },
      {
        key: 'avg_unit_cost',
        header: 'Costo Unit. Promedio',
        type: 'currency',
        width: 20,
      },
      {
        key: 'total_cost',
        header: 'Costo Total',
        type: 'currency',
        width: 18,
      },
      {
        key: 'associated_dishes',
        header: 'Platos Asociados',
        type: 'text',
        width: 35,
      },
    ];

    const detailColumns: ReportColumn[] = [
      { key: 'ingredient_name', header: 'Insumo', type: 'text', width: 25 },
      { key: 'sku', header: 'SKU', type: 'text', width: 15 },
      {
        key: 'dish_name',
        header: 'Plato / Preparación',
        type: 'text',
        width: 25,
      },
      {
        key: 'dish_quantity',
        header: 'Cant. Platos',
        type: 'number',
        width: 14,
      },
      {
        key: 'consumed_quantity',
        header: 'Insumo Gastado',
        type: 'number',
        width: 16,
      },
      { key: 'unit', header: 'Unidad', type: 'text', width: 12 },
      {
        key: 'unit_cost',
        header: 'Costo Unitario',
        type: 'currency',
        width: 16,
      },
      {
        key: 'total_cost',
        header: 'Costo Total',
        type: 'currency',
        width: 18,
      },
    ];

    await this.emitReport(res, 'consumo_insumos', await this.context('Consumo de Insumos', tz, query, { keys: ['group_by'] }), [
      this.toSheet('Consolidado Insumos', summaryColumns, summaryRows, tz),
      this.toSheet('Detalle por Plato', detailColumns, detailRows, tz),
    ]);
  }

  @Get('inventory/export')
  @Permissions('store:analytics:read')
  async exportInventoryAnalytics(
    @Query() query: InventoryAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.inventory_analytics_service.getStockLevelsForExport(query);

    const columns: ReportColumn[] = [
      { key: 'product_id', header: 'ID', type: 'number' },
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'quantity_on_hand', header: 'Existencias', type: 'number' },
      { key: 'quantity_reserved', header: 'Reservado', type: 'number' },
      { key: 'quantity_available', header: 'Disponible', type: 'number' },
      { key: 'reorder_point', header: 'Punto Reorden', type: 'number' },
      // Las cuatro cantidades anteriores y el costo unitario están en la unidad
      // que nombra esta columna: `Valor Total` sigue siendo `Existencias` ×
      // `Costo Unitario` sea cual sea la escala del producto.
      { key: 'unit', header: 'Unidad', type: 'text', width: 14 },
      { key: 'cost_per_unit', header: 'Costo Unitario', type: 'currency' },
      { key: 'total_value', header: 'Valor Total', type: 'currency' },
      { key: 'status', header: 'Estado', type: 'text' },
      // QUI-1086: same warning as the screen for products without a recorded cost.
      { key: 'cost_warning', header: 'Aviso', type: 'text', width: 24 },
    ];
    const displayRows = rows.map((row) => ({
      ...row,
      cost_warning: row.has_cost ? null : STOCK_WITHOUT_COST_WARNING,
    }));

    const summary = await this.inventory_analytics_service.getInventorySummary(query);

    await this.emitReport(res, 'inventario', await this.context('Info de Stock', tz, query, { keys: ['location_id', 'category_id', 'status'], period: false }), [
      this.toSheet('Inventario', columns, displayRows, tz),
      kpiSheet('Resumen', [
        ['Valor en Stock', summary.total_stock_value],
        ['Unidades en Mano', summary.total_quantity_on_hand],
        ['Bajo Stock', summary.low_stock_count],
        ['Sin Stock', summary.out_of_stock_count],
        ['SKU', summary.total_sku_count],
        ['SKU sin costo registrado', summary.skus_without_cost_layer],
      ], tz, { informative: true }),
    ]);
  }

  // ==================== INVENTORY BY SUPPLIER (QUI-550) ====================
  // Reporte valorizado de inventario agrupado por proveedor comercial.
  // Calcula concentración de stock, valorización a costo y producto principal.

  @Get('inventory/by-supplier')
  @Permissions('store:analytics:read')
  async getInventoryBySupplier(@Query() query: InventoryBySupplierQueryDto) {
    const result =
      await this.inventory_analytics_service.getInventoryBySupplier(query);
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
      'Data retrieved successfully',
      undefined,
      { totals: result.meta.totals },
    );
  }

  @Get('inventory/by-supplier/export')
  @Permissions('store:analytics:read')
  async exportInventoryBySupplierXlsx(
    @Query() query: InventoryBySupplierQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const { rows, totals } =
      await this.inventory_analytics_service.getInventoryBySupplierForExport(
        query,
      );

    const columns: ReportColumn[] = [
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'supplier_document', header: 'Documento', type: 'text' },
      { key: 'product_count', header: 'Productos', type: 'number' },
      { key: 'total_units_on_hand', header: 'En Mano', type: 'number' },
      { key: 'total_units_reserved', header: 'Reservadas', type: 'number' },
      { key: 'total_units_available', header: 'Disponibles', type: 'number' },
      { key: 'total_stock_value', header: 'Valor Stock', type: 'currency' },
      { key: 'avg_unit_cost', header: 'Costo Promedio', type: 'currency' },
      { key: 'top_product_name', header: 'Producto Principal', type: 'text' },
    ];

    const sheet = this.toSheet(
      'Inventario por Proveedor',
      columns,
      rows,
      tz,
      {
        supplier_name: 'TOTAL',
        product_count: totals.product_count,
        total_units_on_hand: totals.total_units_on_hand,
        total_units_reserved: totals.total_units_reserved,
        total_units_available: totals.total_units_available,
        total_stock_value: totals.total_stock_value,
      },
    );

    await this.emitReport(res, 'inventario_por_proveedor', await this.context('Inventario por Proveedor', tz, query, { keys: ['supplier_id', 'search', 'as_of'], period: false }), [sheet]);
  }

  // ==================== LOW STOCK BY SUPPLIER (CP-low-stock-by-supplier) ====================
  // Reporte operativo para el comprador: une bajo stock (ADR-1) con proveedor
  // preferido (ADR-3), última OC (PURCHASE_COMMITTED_STATES) y velocidad de
  // rotación (COMPLETED_SALE_STATES). Tres endpoints: pantalla, XLSX, analytics.

  @Get('inventory/low-stock-by-supplier')
  @Permissions('store:analytics:read')
  async getLowStockBySupplier(@Query() query: LowStockBySupplierQueryDto) {
    return this.inventory_analytics_service.getLowStockBySupplier(query);
  }

  @Get('inventory/low-stock-by-supplier/export')
  @Permissions('store:analytics:read')
  async exportLowStockBySupplierXlsx(
    @Query() query: LowStockBySupplierQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    // ADR-5: the service returns { rows, truncated }. When truncated, the
    // LAST row of `rows` is a synthetic "AVISO" row painted by the service
    // (see `buildLowStockTruncationAvisoRow`) so the warning lands inside
    // the spreadsheet itself — easier to spot than a header banner. The
    // controller does not need to branch on `truncated` here.
    const { rows } =
      await this.inventory_analytics_service.getLowStockBySupplierForExport(
        query,
      );

    const columns: ReportColumn[] = [
      { key: 'product_id', header: 'ID Producto', type: 'number' },
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'current_stock', header: 'Stock Actual', type: 'number' },
      { key: 'previous_stock', header: 'Stock Anterior', type: 'number' },
      {
        key: 'previous_stock_source',
        header: 'Fuente Stock Ant.',
        type: 'text',
        width: 14,
      },
      { key: 'delta', header: 'Delta', type: 'number' },
      { key: 'min_threshold', header: 'Stock Mínimo', type: 'number' },
      { key: 'status', header: 'Estado', type: 'text' },
      { key: 'supplier_id', header: 'ID Proveedor', type: 'number' },
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'supplier_sku', header: 'SKU Proveedor', type: 'text' },
      {
        key: 'last_purchase_date',
        header: 'Última Compra',
        type: 'date-only',
      },
      {
        key: 'last_purchase_cost',
        header: 'Costo Última Compra',
        type: 'currency',
      },
      {
        key: 'last_purchase_po_number',
        header: 'OC Última Compra',
        type: 'text',
      },
      {
        key: 'days_without_sale',
        header: 'Días Sin Venta',
        type: 'number',
      },
      {
        key: 'units_per_package',
        header: 'Unidades/Paquete',
        type: 'number',
      },
    ];

    await this.emitReport(res, 'stock_bajo_por_proveedor', await this.context('Stock bajo por proveedor', tz, query, { keys: ['supplier_id', 'without_supplier', 'category_id', 'status', 'location_id'], period: false }), [
      this.toSheet('Stock Bajo por Proveedor', columns, rows, tz),
    ]);
  }

  /**
   * Analytics envelope para la vista paralela (Fase H, FB-06). Devuelve
   * series pre-agregadas (kpis, by_supplier, by_category, top_critical,
   * history_30d opcional). La caché de analytics del frontend debe incluir
   * `supplier_id` en la llave para evitar filtraciones cruzadas.
   */
  @Get('inventory/low-stock-by-supplier/analytics')
  @Permissions('store:analytics:read')
  async getLowStockBySupplierAnalytics(
    @Query() query: LowStockBySupplierAnalyticsQueryDto,
  ) {
    const result =
      await this.inventory_analytics_service.getLowStockBySupplierAnalytics(
        query,
      );
    // Envelope MUST travel under `data` so the two consumers
    // (report page L386 + analytics page L261) read `res.data`. There is no
    // global response interceptor that rewraps — every other endpoint in
    // this controller calls `this.response_service.success(...)`. Blocker
    // audit #3.
    return this.response_service.success(result);
  }

  // ==================== CUSTOMERS ANALYTICS ====================

  @Get('customers/summary')
  @Permissions('store:analytics:read')
  async getCustomersSummary(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.customers_analytics_service.getCustomersSummary(query);
    return this.response_service.success(result);
  }

  @Get('customers/trends')
  @Permissions('store:analytics:read')
  async getCustomersTrends(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.customers_analytics_service.getCustomersTrends(query);
    return this.response_service.success(result);
  }

  @Get('customers/channels')
  @Permissions('store:analytics:read')
  async getCustomersChannels(@Query() query: AnalyticsQueryDto) {
    const result = await this.customers_analytics_service.getCustomersChannels(query);
    return this.response_service.success(result);
  }

  @Get('customers/top')
  @Permissions('store:analytics:read')
  async getTopCustomers(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.customers_analytics_service.getTopCustomers(query);
    if (Array.isArray(result)) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
    );
  }

  /**
   * QUI-541: exporta TODOS los clientes con al menos una orden en el
   * período, ordenados por gasto total descendente. Reutiliza el
   * `groupBy` de `getTopCustomers` pero sin el `take: 10` que tiene
   * la vista de pantalla.
   */
  @Get('customers/top/export')
  @Permissions('store:analytics:read')
  async exportTopCustomers(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.customers_analytics_service.getTopCustomersForExport(query);

    const columns: ReportColumn[] = [
      { key: 'id', header: 'ID Cliente', type: 'number' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'email', header: 'Correo', type: 'text' },
      { key: 'total_orders', header: 'Órdenes', type: 'number' },
      { key: 'total_spent', header: 'Gasto Total', type: 'currency' },
      { key: 'last_order_date', header: 'Última Orden', type: 'date' },
    ];

    await this.emitReport(res, 'top_clientes', await this.context('Mejores clientes', tz, query), [
      this.toSheet('Top Clientes', columns, rows, tz),
    ]);
  }

  @Get('customers/export')
  @Permissions('store:analytics:read')
  async exportCustomersAnalytics(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.customers_analytics_service.getCustomersForExport(query);

    // last_order_date / registration_date arrive as RAW Date instants (or null)
    // from the service; the `date` column anchors them to the store-local day.
    const columns: ReportColumn[] = [
      { key: 'name', header: 'Nombre', type: 'text' },
      { key: 'email', header: 'Email', type: 'text' },
      { key: 'phone', header: 'Teléfono', type: 'text' },
      { key: 'total_orders', header: 'Total Órdenes', type: 'number' },
      { key: 'total_spent', header: 'Total Gastado', type: 'currency' },
      { key: 'last_order_date', header: 'Última Orden', type: 'date' },
      { key: 'registration_date', header: 'Fecha Registro', type: 'date' },
      { key: 'state', header: 'Estado', type: 'text' },
    ];

    const summary = await this.customers_analytics_service.getCustomersSummary(query);

    await this.emitReport(res, 'clientes', await this.context('Clientes', tz, query), [
      this.toSheet('Clientes', columns, rows, tz),
      kpiSheet('Resumen', [
        ['Total Clientes', summary.total_customers],
        ['Clientes Activos', summary.active_customers],
        ['Clientes Nuevos', summary.new_customers],
        ['Clientes Inactivos', summary.inactive_customers],
        ['Gasto Promedio', summary.average_spend],
        ['Crecimiento Nuevos', summary.new_customers_growth],
      ], tz, { informative: true }),
    ]);
  }

  /**
   * QUI-540: cuentas por cobrar de clientes (open + partial) con
   * bucketing de antigüedad (0-30 / 31-60 / 61-90 / 90+).
   * Preview paginado.
   */
  @Get('customers/receivable')
  @Permissions('store:analytics:read')
  async getAccountsReceivable(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.customers_analytics_service.getAccountsReceivable(query);
    return this.response_service.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  }

  @Get('customers/receivables')
  @Permissions('store:analytics:read')
  async getAccountsReceivablesAlias(@Query() query: AnalyticsQueryDto) {
    return this.getAccountsReceivable(query);
  }

  @Get('customers/receivable/summary')
  @Permissions('store:analytics:read')
  async getAccountsReceivableSummary(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.customers_analytics_service.getAccountsReceivableSummary(query);
    return this.response_service.success(
      result,
      'Resumen de cuentas por cobrar obtenido',
    );
  }

  @Get('customers/receivables/summary')
  @Permissions('store:analytics:read')
  async getAccountsReceivablesSummaryAlias(@Query() query: AnalyticsQueryDto) {
    return this.getAccountsReceivableSummary(query);
  }

  @Get('customers/receivable/export')
  @Permissions('store:analytics:read')
  async exportAccountsReceivable(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.customers_analytics_service.getAccountsReceivableForExport(query);

    const columns: ReportColumn[] = [
      { key: 'document_number', header: 'ID de Órdenes', type: 'text' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'customer_document', header: 'NIT/Doc', type: 'text' },
      { key: 'due_date', header: 'Vencimiento', type: 'date-only' },
      { key: 'installment_info', header: 'Cuota', type: 'text' },
      { key: 'days_overdue', header: 'Días Mora', type: 'number' },
      { key: 'original_amount', header: 'Original', type: 'currency' },
      { key: 'paid_amount', header: 'Pagado', type: 'currency' },
      { key: 'balance', header: 'Saldo', type: 'currency' },
      { key: 'status_label', header: 'Estado', type: 'text' },
    ];

    await this.emitReport(res, 'cuentas_por_cobrar', await this.context('Cuentas por cobrar', tz, query, { period: false }), [
      this.toSheet('Cuentas por Cobrar', columns, rows, tz),
    ]);
  }

  @Get('customers/receivables/export')
  @Permissions('store:analytics:read')
  async exportAccountsReceivablesAlias(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    return this.exportAccountsReceivable(query, res);
  }

  @Get('customers/abandoned-carts/summary')
  @Permissions('store:analytics:read')
  async getAbandonedCartsSummary(@Query() query: AnalyticsQueryDto) {
    const result = await this.customers_analytics_service.getAbandonedCartsSummary(query);
    return this.response_service.success(result);
  }

  @Get('customers/abandoned-carts/trends')
  @Permissions('store:analytics:read')
  async getAbandonedCartsTrends(@Query() query: AnalyticsQueryDto) {
    const result = await this.customers_analytics_service.getAbandonedCartsTrends(query);
    return this.response_service.success(result);
  }

  @Get('customers/abandoned-carts/by-reason')
  @Permissions('store:analytics:read')
  async getAbandonedCartsByReason(@Query() query: AnalyticsQueryDto) {
    const result = await this.customers_analytics_service.getAbandonedCartsByReason(query);
    return this.response_service.success(result);
  }

  @Get('customers/abandoned-carts/export')
  @Permissions('store:analytics:read')
  async exportAbandonedCarts(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.customers_analytics_service.getAbandonedCartsForExport(query);

    // created_at / abandoned_at arrive already pre-formatted as strings from the
    // service, so they are emitted as text.
    const columns: ReportColumn[] = [
      { key: 'id', header: 'ID', type: 'number' },
      { key: 'reference', header: 'Referencia', type: 'text' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'email', header: 'Email', type: 'text' },
      { key: 'abandonment_reason', header: 'Razón Abandono', type: 'text' },
      { key: 'value', header: 'Valor', type: 'currency' },
      { key: 'created_at', header: 'Fecha Creación', type: 'date' },
      { key: 'abandoned_at', header: 'Abandonado el', type: 'date' },
    ];

    const summary = await this.customers_analytics_service.getAbandonedCartsSummary(query);

    await this.emitReport(res, 'carritos_abandonados', await this.context('Carritos Abandonados', tz, query), [
      this.toSheet('Carritos Abandonados', columns, rows, tz),
      kpiSheet('Resumen', [
        ['Carritos Abandonados', summary.total_abandoned_carts],
        ['Valor Abandonado', summary.total_abandoned_value],
        ['Tasa de Abandono', summary.abandonment_rate],
        ['Carritos Recuperados', summary.recovered_carts],
        ['Valor Recuperado', summary.recovered_value],
        ['Tasa Recuperación', summary.recovery_rate],
        ['Valor Promedio por Carrito', summary.average_cart_value],
      ], tz, { informative: true }),
    ]);
  }

  // ==================== PURCHASES ANALYTICS ====================

  @Get('purchases/summary')
  @Permissions('store:analytics:read')
  async getPurchasesSummary(@Query() query: AnalyticsQueryDto) {
    const result = await this.purchases_analytics_service.getPurchasesSummary(query);
    return this.response_service.success(result);
  }

  @Get('purchases/by-supplier')
  @Permissions('store:analytics:read')
  async getPurchasesBySupplier(@Query() query: PurchasesBySupplierQueryDto) {
    const result = await this.purchases_analytics_service.getPurchasesBySupplier(query);
    if (Array.isArray(result)) {
      return this.response_service.success(result);
    }
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
    );
  }

  @Get('purchases/export')
  @Permissions('store:analytics:read')
  async exportPurchasesAnalytics(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result =
      await this.purchases_analytics_service.getPurchasesBySupplier(query);
    const rows = Array.isArray(result) ? result : result.data;

    // last_order_date is a full ISO instant (or null); the `date` column anchors
    // it to the store-local calendar day.
    const columns: ReportColumn[] = [
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'order_count', header: 'Órdenes', type: 'number' },
      { key: 'total_spent', header: 'Total Gastado', type: 'currency' },
      { key: 'pending_orders', header: 'Pendientes', type: 'number' },
      { key: 'last_order_date', header: 'Última Orden', type: 'date' },
    ];

    await this.emitReport(res, 'compras', await this.context('Compras por proveedor', tz, query, { keys: ['include_zero'] }), [
      this.toSheet('Compras', columns, rows, tz),
    ]);
  }

  /**
   * QUI-547: Tendencias de compra a proveedores por período.
   * Vista paginada con métricas agregadas en meta.summary.
   */
  @Get('purchases/trends')
  @Permissions('store:analytics:read')
  async getPurchaseTrends(@Query() query: PurchaseTrendsQueryDto) {
    const result =
      await this.purchases_analytics_service.getPurchaseTrends(query);
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
      undefined,
      undefined,
      { summary: result.summary },
    );
  }

  /**
   * QUI-547: Exportación XLSX de tendencias de compra a proveedores.
   */
  @Get('purchases/trends/export')
  @Permissions('store:analytics:read')
  async exportPurchaseTrends(
    @Query() query: PurchaseTrendsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.purchases_analytics_service.getPurchaseTrendsForExport(query);

    const columns: ReportColumn[] = [
      { key: 'period', header: 'Período', type: 'date-only' },
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'purchase_count', header: 'Nº OC', type: 'number' },
      { key: 'total_amount', header: 'Total Comprado', type: 'currency' },
      { key: 'avg_purchase', header: 'Ticket Promedio', type: 'currency' },
      { key: 'items_received', header: 'Unidades Recibidas', type: 'number' },
    ];

    await this.emitReport(res, 'tendencias_compra', await this.context('Tendencias de Compra', tz, query, { keys: ['supplier_id', 'search', 'granularity'] }), [
      this.toSheet('Tendencias de Compra', columns, rows, tz),
    ]);
  }

  /**
   * QUI-542: Cuentas por pagar a proveedores por edades (aging) - Vista previa paginada.
   * Agrupa saldos pendientes por proveedor en buckets (corriente, 1-30, 31-60, 61-90, >90).
   */
  @Get('purchases/payable-aging')
  @Permissions('store:analytics:read')
  async getPayableAging(@Query() query: PayableAgingQueryDto) {
    const result =
      await this.purchases_analytics_service.getPayableAging(query);
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
      'Data retrieved successfully',
      undefined,
      { totals: result.meta.totals },
    );
  }

  /**
   * QUI-542: Cuentas por pagar a proveedores por edades (aging) - Exportación XLSX.
   * Genera reporte ExcelJS completo con fechas en timezone de la tienda y totales agregados.
   */
  @Get('purchases/payable-aging/export')
  @Permissions('store:analytics:read')
  async exportPayableAging(
    @Query() query: PayableAgingQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const { rows, totals } =
      await this.purchases_analytics_service.getPayableAgingForExport(query);

    const columns: ReportColumn[] = [
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'supplier_document', header: 'Documento', type: 'text' },
      { key: 'total_paid', header: 'Total Abonado', type: 'currency' },
      { key: 'current', header: 'Corriente', type: 'currency' },
      { key: 'days_1_30', header: '1-30 días', type: 'currency' },
      { key: 'days_31_60', header: '31-60 días', type: 'currency' },
      { key: 'days_61_90', header: '61-90 días', type: 'currency' },
      { key: 'days_over_90', header: '>90 días', type: 'currency' },
      { key: 'total_outstanding', header: 'Saldo Total', type: 'currency' },
      { key: 'due_date', header: 'Vencimiento', type: 'date', tz },
      { key: 'last_payment_date', header: 'Último Pago', type: 'date', tz },
    ];

    const sheet = this.toSheet(
      'Cuentas por Pagar Proveedor',
      columns,
      rows,
      tz,
      {
        supplier_name: 'TOTAL',
        total_paid: totals.total_paid,
        current: totals.current,
        days_1_30: totals.days_1_30,
        days_31_60: totals.days_31_60,
        days_61_90: totals.days_61_90,
        days_over_90: totals.days_over_90,
        total_outstanding: totals.total_outstanding,
      },
    );

    await this.emitReport(res, 'cuentas_por_pagar_aging', await this.context('Cuentas por pagar por antigüedad', tz, query, { keys: ['supplier_id', 'search', 'as_of'], period: false }), [sheet]);
  }

  // ==================== REVIEWS ANALYTICS ====================

  @Get('reviews/summary')
  @Permissions('store:analytics:read')
  async getReviewsSummary(@Query() query: AnalyticsQueryDto) {
    const result = await this.reviews_analytics_service.getReviewsSummary(query);
    return this.response_service.success(result);
  }

  @Get('reviews/rating-trend')
  @Permissions('store:analytics:read')
  async getReviewsRatingTrend(@Query() query: AnalyticsQueryDto) {
    const result = await this.reviews_analytics_service.getRatingTrend(query);
    return this.response_service.success(result);
  }

  /**
   * Paso 8: tendencia conjunta reseñas de producto + experiencia de compra.
   * Rutas literales (sin :param) declaradas antes de cualquier ruta dinámica.
   */
  @Get('reviews/trend')
  @Permissions('store:analytics:read')
  async getReviewsTrend(@Query() query: AnalyticsQueryDto) {
    const result = await this.reviews_analytics_service.getReviewsTrend(query);
    return this.response_service.success(result);
  }

  @Get('reviews/trend/export')
  @Permissions('store:analytics:read')
  async exportReviewsTrend(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const { trendRows, experienceRows, tagRows } =
      await this.reviews_analytics_service.getReviewsTrendForExport(query);

    const trendColumns: ReportColumn[] = [
      { key: 'period', header: 'Periodo', type: 'text' },
      { key: 'product_count', header: 'Reseñas productos', type: 'number' },
      { key: 'product_avg', header: 'Promedio productos', type: 'number' },
      { key: 'experience_count', header: 'Reseñas experiencia', type: 'number' },
      { key: 'experience_avg', header: 'Promedio experiencia', type: 'number' },
    ];
    const experienceColumns: ReportColumn[] = [
      { key: 'created_at', header: 'Fecha', type: 'date', tz },
      { key: 'order_number', header: 'Orden #', type: 'text' },
      { key: 'customer', header: 'Cliente', type: 'text' },
      { key: 'rating', header: 'Estrellas', type: 'number' },
      { key: 'quick_tag', header: 'Etiqueta', type: 'text' },
      { key: 'comment', header: 'Comentario', type: 'text' },
      { key: 'source', header: 'Origen', type: 'text' },
    ];
    const tagColumns: ReportColumn[] = [
      { key: 'tag', header: 'Etiqueta', type: 'text' },
      { key: 'count', header: 'Cantidad', type: 'number' },
      { key: 'percent', header: '%', type: 'percent' },
    ];

    await this.emitReport(res, 'resenas-tendencia', await this.context('Tendencia de reseñas', tz, query, { keys: ['granularity'] }), [
      this.toSheet('Tendencia', trendColumns, trendRows, tz),
      this.toSheet('Experiencias', experienceColumns, experienceRows, tz),
      this.toSheet('Etiquetas', tagColumns, tagRows, tz),
    ]);
  }

  /**
   * QUI-548: reseñas agregadas por producto con promedio, distribución
   * de estrellas, conteo de verificadas/pendientes y fecha de la última.
   * Pantalla (misma fuente que el export: pantalla == archivo).
   */
  @Get('reviews/by-product')
  @Permissions('store:analytics:read')
  async getReviewsByProduct(@Query() query: AnalyticsQueryDto) {
    const result = await this.reviews_analytics_service.getReviewsByProduct(query);
    return this.response_service.success(result);
  }

  /**
   * QUI-548: reseñas agregadas por producto con promedio, distribución
   * de estrellas, conteo de verificadas/pendientes y fecha de la última.
   */
  @Get('reviews/by-product/export')
  @Permissions('store:analytics:read')
  async exportReviewsByProduct(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.reviews_analytics_service.getReviewsByProduct(query);

    const columns: ReportColumn[] = [
      { key: 'product_id', header: 'ID Producto', type: 'number' },
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'total_reviews', header: 'Reseñas', type: 'number' },
      { key: 'average_rating', header: 'Promedio', type: 'number' },
      { key: 'stars_5', header: '5★', type: 'number' },
      { key: 'stars_4', header: '4★', type: 'number' },
      { key: 'stars_3', header: '3★', type: 'number' },
      { key: 'stars_2', header: '2★', type: 'number' },
      { key: 'stars_1', header: '1★', type: 'number' },
      { key: 'verified_count', header: 'Verificadas', type: 'number' },
      { key: 'pending_count', header: 'Pendientes', type: 'number' },
      { key: 'last_review_date', header: 'Última Reseña', type: 'date' },
    ];

    await this.emitReport(res, 'resenas_por_producto', await this.context('Reseñas por producto', tz, query), [
      this.toSheet('Reseñas por Producto', columns, rows, tz),
    ]);
  }

  @Get('reviews/export')
  @Permissions('store:analytics:read')
  async exportReviewsAnalytics(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const { rows } =
      await this.reviews_analytics_service.getReviewsForExport(query);

    // The service returns rows keyed by their Spanish header labels; 'Fecha'
    // arrives as a RAW Date instant (or null), anchored to the store-local day.
    const columns: ReportColumn[] = [
      { key: 'Fecha', header: 'Fecha', type: 'date' },
      { key: 'Producto', header: 'Producto', type: 'text' },
      { key: 'SKU', header: 'SKU', type: 'text' },
      { key: 'Cliente', header: 'Cliente', type: 'text' },
      { key: 'Email', header: 'Email', type: 'text' },
      { key: 'Calificación', header: 'Calificación', type: 'number' },
      { key: 'Título', header: 'Título', type: 'text' },
      { key: 'Comentario', header: 'Comentario', type: 'text' },
      { key: 'Estado', header: 'Estado', type: 'text' },
      { key: 'Compra Verificada', header: 'Compra Verificada', type: 'text' },
      { key: 'Votos Útiles', header: 'Votos Útiles', type: 'number' },
    ];

    const summary = await this.reviews_analytics_service.getReviewsSummary(query);

    await this.emitReport(res, 'resenas', await this.context('Reseñas', tz, query), [
      this.toSheet('Reseñas', columns, rows, tz),
      kpiSheet('Resumen', [
        ['Calificación Promedio', summary.average_rating],
        ['Total Reseñas', summary.total_reviews],
        ['Aprobadas', summary.approved_reviews],
        ['Votos Útiles', summary.total_helpful_votes],
      ], tz, { informative: true }),
    ]);
  }

  // ==================== FINANCIAL ANALYTICS ====================

  @Get('financial/tax-summary')
  @Permissions('store:analytics:read')
  async getTaxSummary(@Query() query: AnalyticsQueryDto) {
    const result = await this.financial_analytics_service.getTaxSummary(query);
    return this.response_service.success(result);
  }

  @Get('financial/cash-sessions')
  @Permissions('store:analytics:read')
  async getCashSessionsReport(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.financial_analytics_service.getCashSessionsReport(query);
    // QUI-543: `meta.totals` = footer of the whole range (same source as the
    // XLSX totals row), not the sum of the visible page.
    return this.response_service.paginated(
      result.data,
      result.meta.pagination.total,
      result.meta.pagination.page,
      result.meta.pagination.limit,
      undefined,
      undefined,
      { totals: result.totals },
    );
  }

  @Get('financial/profit-loss')
  @Permissions('store:analytics:read')
  async getProfitLossSummary(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.financial_analytics_service.getProfitLossSummary(query);
    return this.response_service.success(result);
  }

  @Get('financial/refunds/list')
  @Permissions('store:analytics:read')
  async getRefundsList(@Query() query: AnalyticsQueryDto) {
    const result = await this.financial_analytics_service.getRefundsList(query);
    return this.response_service.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  }

  @Get('financial/refunds/without-refund')
  @Permissions('store:analytics:read')
  async getReturnsWithoutRefundList(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.financial_analytics_service.getReturnsWithoutRefundList(query);
    return this.response_service.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  }

  @Get('financial/refunds')
  @Permissions('store:analytics:read')
  async getRefundsSummary(@Query() query: AnalyticsQueryDto) {
    const result = await this.financial_analytics_service.getRefundsSummary(query);
    return this.response_service.success(result);
  }

  @Get('financial/export')
  @Permissions('store:analytics:read')
  async exportFinancialAnalytics(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const data =
      await this.financial_analytics_service.getFinancialSummaryForExport(
        query,
      );

    // Long-form report: the value type varies PER ROW (discriminated by `unit`),
    // while ReportBuilder types PER COLUMN — so the value column is pre-formatted
    // to text here, one branch per unit.
    const currencyFmt = new Intl.NumberFormat('es-CO', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
    const countFmt = new Intl.NumberFormat('es-CO', {
      maximumFractionDigits: 0,
    });

    const rows = data.map((row) => {
      let value = '';
      switch (row.unit) {
        case 'currency':
          value = row.value !== null ? currencyFmt.format(row.value) : '';
          break;
        case 'count':
          value = row.value !== null ? countFmt.format(row.value) : '';
          break;
        case 'percent':
          // The service already emits margins on a 0-100 scale (grossProfit /
          // netRevenue * 100), so the value is a ready percentage, not a
          // fraction — no extra ×100 here.
          value = row.value !== null ? `${row.value.toFixed(2)}%` : '';
          break;
        case 'date':
          value = row.date ? formatCellDate(row.date, tz) : '';
          break;
        case 'text':
        default:
          value = row.text ?? '';
          break;
      }
      return {
        section: FINANCIAL_SECTION_LABELS[row.section] ?? row.section,
        metric: FINANCIAL_METRIC_LABELS[row.metric] ?? row.metric,
        value,
      };
    });

    const columns: ReportColumn[] = [
      { key: 'section', header: 'Sección', type: 'text' },
      { key: 'metric', header: 'Métrica', type: 'text' },
      { key: 'value', header: 'Valor', type: 'text', align: 'right' },
    ];

    await this.emitReport(res, 'financiero', await this.context('Estado de Resultados', tz, query, { note: REFUND_NOTES.financial }), [
      this.toSheet('Financiero', columns, rows, tz),
    ]);
  }

  @Get('financial/tax-summary/export')
  @Permissions('store:analytics:read')
  async exportTaxSummary(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const data =
      await this.financial_analytics_service.getTaxSummaryForExport(query);

    // Localize the discriminator/boolean cells to Spanish text; numeric columns
    // stay raw. tax_rate is stored as a FRACTION (order_item_taxes.tax_rate is
    // Decimal(6,5), e.g. 0.19), so it maps to a `percent` column.
    const rows = data.map((r) => ({
      row_type: { detail: 'Detalle', total: 'TOTAL', refunded: 'Devueltos', net: 'Neto' }[r.row_type],
      tax_name: r.tax_name,
      tax_type: r.tax_type,
      tax_rate: r.tax_rate,
      taxable_amount: r.taxable_amount,
      tax_collected: r.tax_collected,
      is_compound: r.is_compound === null ? null : r.is_compound ? 'Sí' : 'No',
    }));

    const columns: ReportColumn[] = [
      { key: 'row_type', header: 'Tipo', type: 'text' },
      { key: 'tax_name', header: 'Impuesto', type: 'text' },
      { key: 'tax_type', header: 'Tipo fiscal', type: 'text' },
      { key: 'tax_rate', header: 'Tasa', type: 'percent' },
      { key: 'taxable_amount', header: 'Base registrada', type: 'currency' },
      { key: 'tax_collected', header: 'Impuesto registrado', type: 'currency' },
      { key: 'is_compound', header: 'Compuesto', type: 'text' },
    ];

    await this.emitReport(res, 'impuestos_operativos', await this.context('Resumen de Impuestos', tz, query, { note: REFUND_NOTES.taxes }), [
      this.toSheet('Impuestos operativos', columns, rows, tz),
    ]);
  }

  @Get('financial/cash-sessions/export')
  @Permissions('store:analytics:read')
  async exportCashSessions(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const { sessions, methods, totals, truncated } =
      await this.financial_analytics_service.getCashSessionsForExport(query);
    // QUI-543: past the export cap the rows are cut but the totals still cover
    // the whole range, so the label says it instead of looking like a sum.
    const totalLabel = truncated ? 'TOTAL (rango completo)' : 'TOTAL';

    // QUI-543: same keys as the screen rows; money columns carry the totals
    // row (footer `sum`), computed over the whole range by the service.
    const sessionColumns: ReportColumn[] = [
      { key: 'opened_at', header: 'Apertura', type: 'date' },
      { key: 'closed_at', header: 'Cierre', type: 'date' },
      { key: 'register_name', header: 'Caja', type: 'text' },
      { key: 'opened_by_name', header: 'Abrió', type: 'text' },
      { key: 'closed_by_name', header: 'Cerró', type: 'text' },
      { key: 'opening_amount', header: 'Monto Apertura', type: 'currency' },
      { key: 'total_sales', header: 'Ventas', type: 'currency' },
      { key: 'total_expenses', header: 'Salidas de caja', type: 'currency' },
      {
        key: 'expected_closing_amount',
        header: 'Cierre Esperado',
        type: 'currency',
      },
      {
        key: 'actual_closing_amount',
        header: 'Cierre Real',
        type: 'currency',
      },
      { key: 'difference', header: 'Diferencia', type: 'currency' },
      { key: 'status', header: 'Estado', type: 'text' },
    ];
    const methodColumns: ReportColumn[] = [
      { key: 'register_name', header: 'Caja', type: 'text' },
      { key: 'opened_at', header: 'Apertura', type: 'date' },
      { key: 'closed_at', header: 'Cierre', type: 'date' },
      { key: 'opened_by_name', header: 'Abrió', type: 'text' },
      { key: 'method', header: 'Método de pago', type: 'text' },
      { key: 'method_count', header: 'Nº ventas', type: 'number' },
      { key: 'method_total', header: 'Total método', type: 'currency' },
    ];

    await this.emitReport(res, 'sesiones_caja', await this.context('Sesiones de caja', tz, query, { truncated: truncated ? sessions.length : undefined }), [
      this.toSheet('Sesiones', sessionColumns, sessions, tz, {
        register_name: totalLabel,
        opening_amount: totals.opening_amount,
        total_sales: totals.total_sales,
        total_expenses: totals.total_expenses,
        expected_closing_amount: totals.expected_closing_amount,
        actual_closing_amount: totals.actual_closing_amount,
        difference: totals.difference,
      }),
      this.toSheet('Detalle por método', methodColumns, methods, tz, {
        register_name: totalLabel,
        method_count: totals.method_count,
        method_total: totals.method_total,
      }),
    ]);
  }

  @Get('financial/expenses')
  @Permissions('store:analytics:read')
  async getExpensesSummary(@Query() query: AnalyticsQueryDto) {
    const result =
      await this.financial_analytics_service.getExpensesSummary(query);
    return this.response_service.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  }

  @Get('financial/expenses/export')
  @Permissions('store:analytics:read')
  async exportExpensesSummary(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows =
      await this.financial_analytics_service.getExpensesSummaryForExport(query);

    const columns: ReportColumn[] = [
      { key: 'category_name', header: 'Categoría', type: 'text' },
      { key: 'expense_count', header: 'Nº Gastos', type: 'number' },
      { key: 'total_amount', header: 'Total', type: 'currency' },
      { key: 'avg_expense', header: 'Promedio', type: 'currency' },
      { key: 'last_expense_date', header: 'Último Gasto', type: 'date-only' },
    ];

    await this.emitReport(res, 'resumen_gastos', await this.context('Resumen de gastos', tz, query, { dayOnly: true }), [
      this.toSheet('Resumen de Gastos', columns, rows, tz),
    ]);
  }

  // ==================== DISPATCH (CP-despachos-reportes B.1 + B.2) ====================
  // Reportes de lectura del módulo Despachos. Servicios devuelven crudo (Date
  // + números); el formato vive en estas columnas. Pantalla y export comparten
  // la misma fuente del servicio (ADR-03), con el mismo permiso analytics.

  @Get('dispatch/remisiones')
  @Permissions('store:analytics:read')
  async getDispatchRemisiones(@Query() query: DispatchRemisionesQueryDto) {
    const result =
      await this.dispatch_analytics_service.getRemisiones(query);
    return this.response_service.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  }

  @Get('dispatch/remisiones/export')
  @Permissions('store:analytics:read')
  async exportDispatchRemisiones(
    @Query() query: DispatchRemisionesQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const { rows, truncated } =
      await this.dispatch_analytics_service.getRemisionesForExport(query);

    const columns: ReportColumn[] = [
      { key: 'dispatch_number', header: 'Nº Remisión', type: 'text' },
      { key: 'emission_date', header: 'Emisión', type: 'date' },
      { key: 'status', header: 'Estado', type: 'text' },
      { key: 'subtype', header: 'Subtipo', type: 'text' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'grand_total', header: 'Total', type: 'currency' },
      { key: 'numero_ruta', header: 'Nº Ruta', type: 'text' },
      { key: 'placa_vehiculo', header: 'Placa', type: 'text' },
      { key: 'portador_nombre', header: 'Portador', type: 'text' },
      { key: 'portador_tipo', header: 'Tipo Portador', type: 'text' },
      { key: 'reasignada', header: 'Reasignada', type: 'text' },
      { key: 'parada_estado', header: 'Estado Parada', type: 'text' },
      { key: 'is_prepaid', header: 'Prepaga', type: 'text' },
      { key: 'metodo_pago', header: 'Método de Pago', type: 'text' },
      { key: 'delivered_at', header: 'Entrega', type: 'date' },
    ];

    const sheetRows = rows.map((r) => ({
      ...r,
      reasignada: r.reasignada ? 'Sí' : 'No',
      is_prepaid: r.is_prepaid ? 'Sí' : 'No',
    }));

    await this.emitReport(res, 'remisiones_despacho', await this.context('Remisiones de despacho', tz, query, { keys: ['status', 'subtype', 'search'], truncated: truncated ? rows.length : undefined }), [
      this.toSheet('Remisiones', columns, sheetRows, tz),
    ]);
  }

  @Get('dispatch/planillas')
  @Permissions('store:analytics:read')
  async getDispatchPlanillas(@Query() query: DispatchPlanillasQueryDto) {
    const result =
      await this.dispatch_analytics_service.getPlanillas(query);
    return this.response_service.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  }

  @Get('dispatch/planillas/export')
  @Permissions('store:analytics:read')
  async exportDispatchPlanillas(
    @Query() query: DispatchPlanillasQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const { rows, truncated } =
      await this.dispatch_analytics_service.getPlanillasForExport(query);

    const columns: ReportColumn[] = [
      { key: 'route_number', header: 'Nº Ruta', type: 'text' },
      { key: 'route_code', header: 'Código', type: 'text' },
      { key: 'status', header: 'Estado', type: 'text' },
      { key: 'planned_date', header: 'Fecha Planificada', type: 'date' },
      { key: 'conductor_nombre', header: 'Conductor', type: 'text' },
      { key: 'conductor_tipo', header: 'Tipo Conductor', type: 'text' },
      { key: 'placa_vehiculo', header: 'Placa', type: 'text' },
      { key: 'vehiculo', header: 'Vehículo', type: 'text' },
      { key: 'paradas_total', header: 'Paradas', type: 'number' },
      { key: 'paradas_entregadas', header: 'Entregadas', type: 'number' },
      { key: 'paradas_rechazadas', header: 'Rechazadas', type: 'number' },
      { key: 'paradas_liberadas', header: 'Liberadas', type: 'number' },
      { key: 'paradas_pendientes', header: 'Pendientes', type: 'number' },
      { key: 'total_to_collect', header: 'Por Cobrar', type: 'currency' },
      { key: 'total_collected', header: 'Recaudado', type: 'currency' },
      { key: 'total_prepaid', header: 'Prepago', type: 'currency' },
      { key: 'total_changes', header: 'Cambios', type: 'currency' },
      { key: 'total_withholdings', header: 'Retenciones', type: 'currency' },
      { key: 'declared_cash', header: 'Efectivo Declarado', type: 'currency' },
      { key: 'cash_variance', header: 'Diferencia', type: 'currency' },
      { key: 'closed_at', header: 'Cierre', type: 'date' },
    ];

    await this.emitReport(res, 'rutas_despacho', await this.context('Rutas de despacho', tz, query, { keys: ['status', 'search'], truncated: truncated ? rows.length : undefined }), [
      this.toSheet('Rutas', columns, rows, tz),
    ]);
  }

  @Get('dispatch/vehiculos')
  @Permissions('store:analytics:read')
  async getDispatchVehiculos(@Query() query: DispatchVehiculosQueryDto) {
    const result =
      await this.dispatch_analytics_service.getVehiculos(query);
    return this.response_service.paginated(
      result.data,
      result.total,
      result.page,
      result.limit,
    );
  }

  @Get('dispatch/vehiculos/export')
  @Permissions('store:analytics:read')
  async exportDispatchVehiculos(
    @Query() query: DispatchVehiculosQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const { rows } =
      await this.dispatch_analytics_service.getVehiculosForExport(query);

    const columns: ReportColumn[] = [
      { key: 'plate', header: 'Placa', type: 'text' },
      { key: 'type', header: 'Tipo', type: 'text' },
      { key: 'brand', header: 'Marca', type: 'text' },
      { key: 'model_name', header: 'Modelo', type: 'text' },
      { key: 'conductor_principal', header: 'Conductor Principal', type: 'text' },
      { key: 'rutas_activas', header: 'Rutas Activas', type: 'number' },
      { key: 'rutas_cerradas', header: 'Rutas Cerradas', type: 'number' },
      { key: 'rutas_total', header: 'Total Rutas', type: 'number' },
      { key: 'ultimo_uso', header: 'Último Uso', type: 'date' },
      { key: 'is_active', header: 'Activo', type: 'text' },
    ];

    const sheetRows = rows.map((r) => ({
      ...r,
      is_active: r.is_active ? 'Sí' : 'No',
    }));

    await this.emitReport(res, 'vehiculos_despacho', await this.context('Vehículos de despacho', tz, query, { keys: ['is_active', 'search'], period: false }), [
      this.toSheet('Vehículos', columns, sheetRows, tz),
    ]);
  }

  // ==================== DISPATCH ANALYTICS (KPIs) ====================
  // PLAN-analytics-despachos-2026-09-12 Paso 3. Mismo permiso que el resto
  // del módulo (`store:analytics:read`) — no se crea un permiso nuevo.

  @Get('dispatch/summary')
  @Permissions('store:analytics:read')
  async getDispatchSummary(@Query() query: DispatchAnalyticsQueryDto) {
    const result =
      await this.dispatch_analytics_service.getDispatchSummary(query);
    return this.response_service.success(result);
  }

  @Get('dispatch/trends')
  @Permissions('store:analytics:read')
  async getDispatchTrends(@Query() query: DispatchAnalyticsQueryDto) {
    const result =
      await this.dispatch_analytics_service.getDispatchTrends(query);
    return this.response_service.success(result);
  }

  @Get('dispatch/fulfillment')
  @Permissions('store:analytics:read')
  async getDispatchFulfillment(@Query() query: DispatchAnalyticsQueryDto) {
    const result =
      await this.dispatch_analytics_service.getDispatchFulfillment(query);
    return this.response_service.success(result);
  }

  @Get('dispatch/collections')
  @Permissions('store:analytics:read')
  async getDispatchCollections(@Query() query: DispatchAnalyticsQueryDto) {
    const result =
      await this.dispatch_analytics_service.getDispatchCollections(query);
    return this.response_service.success(result);
  }

  // ==================== SCREEN EXPORTS (QUI-1353) ====================
  // Each route calls the same service method as its screen, with the same
  // query and without pagination, and writes the columns the screen shows.

  @Get('overview/summary/export')
  @Permissions('store:analytics:read')
  async exportOverviewSummary(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const d = await this.overview_analytics_service.getOverviewSummary(query);
    await this.emitReport(res, 'resumen-general', await this.context('Resumen General', tz, query), [
      kpiSheet('Resumen General', [
        ['Ingresos Totales', d.total_income],
        ['Gastos Totales', d.total_expenses],
        ['Ganancia Neta', d.net_profit],
        ['Punto de Equilibrio', d.breakeven_ratio],
        ['Impuestos', d.total_taxes],
        ['Crec. Ingresos', d.income_growth],
        ['Crec. Gastos', d.expenses_growth],
        ['Crec. Ganancia', d.net_profit_growth],
        ['Crec. Impuestos', d.taxes_growth],
      ], tz),
    ]);
  }

  @Get('overview/trends/export')
  @Permissions('store:analytics:read')
  async exportOverviewTrends(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const rows = await this.overview_analytics_service.getOverviewTrends(query);
    const measures: ReportColumn[] = [
      { key: 'sales', header: 'Ventas', type: 'currency' },
      { key: 'expenses', header: 'Gastos', type: 'currency' },
      { key: 'taxes', header: 'Impuestos', type: 'currency' },
      { key: 'cost_of_goods', header: 'Costo de ventas', type: 'currency' },
      { key: 'gross_profit', header: 'Utilidad Bruta', type: 'currency' },
      { key: 'net_profit', header: 'Ganancia Neta', type: 'currency' },
    ];
    await this.emitReport(res, 'tendencia-general', await this.context('Tendencia del Resumen General', tz, query, { keys: ['granularity'] }), [
      this.toSheet(
        'Tendencia',
        [{ key: 'period', header: 'Fecha', type: 'text' }, ...measures],
        rows,
        tz,
        sumTotals('period', rows, measures.map((c) => c.key)),
      ),
    ]);
  }

  /** Most important export: same rows and totals as «Por Producto». */
  @Get('sales/by-product/export')
  @Permissions('store:analytics:read')
  async exportSalesByProduct(
    @Query() query: SalesAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result = await this.sales_analytics_service.getSalesByProduct({
      ...query,
      page: 1,
      limit: SCREEN_EXPORT_ROWS_CAP,
    });
    const rows = Array.isArray(result) ? result : result.data;
    const truncated =
      !Array.isArray(result) && result.meta.pagination.total > rows.length;
    // With a session selected the period does not cut the figures.
    const bySession = query.cash_session_id != null;
    const byCash = bySession || query.cash_register_id != null;

    const columns: ReportColumn[] = [
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'units_sold', header: 'Cantidad Vendida', type: 'number' },
      { key: 'units_returned', header: 'Devuelto', type: 'number' },
      { key: 'units_net', header: 'Neto', type: 'number' },
      { key: 'revenue', header: 'Ingreso Total', type: 'currency' },
      { key: 'net_amount', header: 'Monto Neto', type: 'currency' },
      { key: 'average_price', header: 'Precio Promedio', type: 'currency' },
      { key: 'profit_margin', header: 'Margen', type: 'number' },
    ];
    await this.emitReport(
      res,
      'sales_by_product',
      await this.context('Por Producto', tz, query, {
        keys: byCash
          ? ['cash_register_id', 'cash_session_id', 'seller_user_id']
          : ['category_id', 'channel'],
        period: !bySession,
        truncated: truncated ? rows.length : undefined,
      }),
      [
        this.toSheet(
          'Por Producto',
          columns,
          rows,
          tz,
          sumTotals(
            'product_name',
            rows,
            byCash
              ? ['units_sold', 'units_returned', 'units_net', 'revenue', 'net_amount']
              : ['units_sold', 'revenue'],
          ),
        ),
      ],
    );
  }

  @Get('sales/by-category/export')
  @Permissions('store:analytics:read')
  async exportSalesByCategory(
    @Query() query: SalesAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result = await this.sales_analytics_service.getSalesByCategory({
      ...query,
      page: undefined,
      limit: undefined,
    });
    const rows = Array.isArray(result) ? result : result.data;
    await this.emitReport(res, 'sales_by_category', await this.context('Por Categoría', tz, query, { keys: ['channel'] }), [
      this.toSheet(
        'Por Categoría',
        [
          { key: 'category_name', header: 'Categoría', type: 'text' },
          { key: 'units_sold', header: 'Unidades Vendidas', type: 'number' },
          { key: 'revenue', header: 'Total Ventas', type: 'currency' },
          { key: 'percentage_of_total', header: 'Participación', type: 'number' },
        ],
        rows,
        tz,
        sumTotals('category_name', rows, ['units_sold', 'revenue']),
      ),
    ]);
  }

  @Get('sales/by-customer/export')
  @Permissions('store:analytics:read')
  async exportSalesByCustomer(
    @Query() query: SalesAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result = await this.sales_analytics_service.getSalesByCustomer({
      ...query,
      page: 1,
      limit: SCREEN_EXPORT_ROWS_CAP,
    });
    const rows = Array.isArray(result) ? result : result.data;
    const truncated =
      !Array.isArray(result) && result.meta.pagination.total > rows.length;
    await this.emitReport(res, 'sales_by_customer', await this.context('Por Cliente', tz, query, { truncated: truncated ? rows.length : undefined }), [
      this.toSheet(
        'Por Cliente',
        [
          { key: 'customer_name', header: 'Cliente', type: 'text' },
          { key: 'total_spent', header: 'Total Compras', type: 'currency' },
          { key: 'total_orders', header: 'Cantidad Ordenes', type: 'number' },
          { key: 'average_order_value', header: 'Ticket Promedio', type: 'currency' },
          { key: 'last_order_date', header: 'Última Compra', type: 'date' },
        ],
        rows,
        tz,
        sumTotals('customer_name', rows, ['total_spent', 'total_orders']),
      ),
    ]);
  }

  @Get('sales/by-payment-method/export')
  @Permissions('store:analytics:read')
  async exportSalesByPaymentMethod(
    @Query() query: SalesAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result = await this.sales_analytics_service.getSalesByPaymentMethod({
      ...query,
      page: undefined,
      limit: undefined,
    });
    const rows = Array.isArray(result) ? result : result.data;
    await this.emitReport(res, 'sales_by_payment', await this.context('Por Método de Pago', tz, query), [
      this.toSheet(
        'Por Método de Pago',
        [
          { key: 'payment_method', header: 'Método de Pago', type: 'text' },
          { key: 'display_name', header: 'Nombre', type: 'text' },
          { key: 'total_amount', header: 'Monto Total', type: 'currency' },
          { key: 'transaction_count', header: 'Transacciones', type: 'number' },
          { key: 'percentage', header: 'Participación', type: 'number' },
        ],
        rows,
        tz,
        sumTotals('payment_method', rows, ['total_amount', 'transaction_count']),
      ),
    ]);
  }

  @Get('sales/trends/export')
  @Permissions('store:analytics:read')
  async exportSalesTrends(
    @Query() query: SalesAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const trends = await this.sales_analytics_service.getSalesTrends(query);
    const rows = trends.map((t) => ({
      date: t.period,
      total_sales: t.revenue,
      order_count: t.orders,
      avg_ticket: t.average_order_value,
    }));
    await this.emitReport(res, 'sales_trends', await this.context('Tendencias', tz, query, { keys: ['channel', 'granularity'] }), [
      this.toSheet(
        'Tendencias',
        [
          { key: 'date', header: 'Fecha', type: 'text' },
          { key: 'total_sales', header: 'Total Ventas', type: 'currency' },
          { key: 'order_count', header: 'Cantidad Ordenes', type: 'number' },
          { key: 'avg_ticket', header: 'Ticket Promedio', type: 'currency' },
        ],
        rows,
        tz,
        sumTotals('date', rows, ['total_sales', 'order_count']),
      ),
    ]);
  }

  @Get('products/top-sellers/export')
  @Permissions('store:analytics:read')
  async exportTopSellingProducts(
    @Query() query: ProductsAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    // Same top N as the screen: the service default applies without `limit`.
    const rows =
      await this.products_analytics_service.getTopSellingProducts(query);
    await this.emitReport(res, 'product_top_sellers', await this.context('Más Vendidos', tz, query, { keys: ['category_id'] }), [
      this.toSheet(
        'Más Vendidos',
        [
          { key: 'product_name', header: 'Producto', type: 'text' },
          { key: 'units_sold', header: 'Unidades Vendidas', type: 'number' },
          { key: 'revenue', header: 'Ingreso Total', type: 'currency' },
          { key: 'average_price', header: 'Precio Promedio', type: 'currency' },
          { key: 'profit_margin', header: 'Margen', type: 'number' },
        ],
        rows,
        tz,
        sumTotals('product_name', rows, ['units_sold', 'revenue']),
      ),
    ]);
  }

  @Get('inventory/summary/export')
  @Permissions('store:analytics:read')
  async exportInventorySummary(
    @Query() query: InventoryAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const d = await this.inventory_analytics_service.getInventorySummary(query);
    await this.emitReport(res, 'resumen-inventario', await this.context('Resumen de Inventario', tz, query, { keys: ['location_id'], period: false }), [
      kpiSheet('Resumen de Inventario', [
        ['Valor en Stock', d.total_stock_value],
        ['Unidades en Mano', d.total_quantity_on_hand],
        ['Bajo Stock', d.low_stock_count],
        ['Sin Stock', d.out_of_stock_count],
        ['SKU', d.total_sku_count],
        ['SKU sin costo registrado', d.skus_without_cost_layer],
      ], tz),
    ]);
  }

  @Get('inventory/valuation/export')
  @Permissions('store:analytics:read')
  async exportInventoryValuation(
    @Query() query: InventoryAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result =
      await this.inventory_analytics_service.getInventoryValuation(query);
    await this.emitReport(res, 'inventory_valuation', await this.context('Valoración', tz, query, { keys: ['location_id', 'as_of'], period: false }), [
      this.toSheet(
        'Valoración',
        [
          { key: 'location_name', header: 'Ubicación', type: 'text' },
          { key: 'total_quantity', header: 'Cantidad Total', type: 'number' },
          { key: 'average_cost', header: 'Costo Promedio', type: 'currency' },
          { key: 'total_value', header: 'Valor Total', type: 'currency' },
          { key: 'percentage_of_total', header: 'Participación', type: 'number' },
        ],
        result.rows,
        tz,
        {
          location_name: 'Total',
          total_quantity: result.totals.total_quantity,
          average_cost: result.totals.average_cost,
          total_value: result.totals.total_value,
        },
      ),
    ]);
  }

  @Get('inventory/movement-summary/export')
  @Permissions('store:analytics:read')
  async exportMovementSummary(
    @Query() query: InventoryAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const summary =
      await this.inventory_analytics_service.getMovementSummary(query);
    const rows = summary.map((r) => ({
      movement_type: MOVEMENT_TYPE_LABELS[r.movement_type] ?? r.movement_type,
      total_quantity: r.total_quantity,
      transaction_count: r.count,
      percentage: r.percentage,
    }));
    await this.emitReport(res, 'inventory_movement_analysis', await this.context('Análisis de Movimientos', tz, query, { keys: ['location_id'] }), [
      this.toSheet(
        'Análisis de Movimientos',
        [
          { key: 'movement_type', header: 'Tipo de Movimiento', type: 'text' },
          { key: 'total_quantity', header: 'Cantidad Total', type: 'number' },
          { key: 'transaction_count', header: 'Transacciones', type: 'number' },
          { key: 'percentage', header: 'Participación', type: 'number' },
        ],
        rows,
        tz,
        sumTotals('movement_type', rows, ['total_quantity', 'transaction_count']),
      ),
    ]);
  }

  @Get('customers/channels/export')
  @Permissions('store:analytics:read')
  async exportCustomersChannels(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result =
      await this.customers_analytics_service.getCustomersChannels(query);
    const rows = result.channels.map((c) => ({
      ...c,
      channel:
        ACQUISITION_CHANNEL_LABELS[c.channel] ?? (c.channel || 'Sin canal'),
    }));
    await this.emitReport(res, 'adquisicion-clientes', await this.context('Adquisición', tz, query), [
      this.toSheet(
        'Adquisición',
        [
          { key: 'channel', header: 'Canal', type: 'text' },
          { key: 'customers', header: 'Clientes', type: 'number' },
          { key: 'customers_percentage', header: '% clientes', type: 'number' },
          { key: 'orders', header: 'Órdenes', type: 'number' },
          { key: 'orders_percentage', header: '% órdenes', type: 'number' },
          { key: 'revenue', header: 'Ingreso', type: 'currency' },
          { key: 'revenue_percentage', header: '% ingreso', type: 'number' },
        ],
        rows,
        tz,
        sumTotals('channel', rows, ['customers', 'orders', 'revenue']),
      ),
    ]);
  }

  @Get('purchases/summary/export')
  @Permissions('store:analytics:read')
  async exportPurchasesSummary(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const d = await this.purchases_analytics_service.getPurchasesSummary(query);
    const rows = d.orders.map((o) => ({
      ...o,
      status: PURCHASE_ORDER_STATUS_LABELS[o.status] ?? o.status,
    }));
    await this.emitReport(
      res,
      'resumen-compras',
      await this.context('Resumen de Compras', tz, query, {
        truncated: d.orders_truncated ? rows.length : undefined,
      }),
      [
        this.toSheet(
          'Órdenes de compra',
          [
            { key: 'order_number', header: 'N° Orden', type: 'text' },
            { key: 'supplier_name', header: 'Proveedor', type: 'text' },
            { key: 'created_by_name', header: 'Creada por', type: 'text' },
            { key: 'order_day', header: 'Fecha', type: 'text' },
            { key: 'status', header: 'Estado', type: 'text' },
            { key: 'net_amount', header: 'Total sin IVA', type: 'currency' },
            { key: 'iva_amount', header: 'Total IVA', type: 'currency' },
            { key: 'total_with_iva', header: 'Total con IVA', type: 'currency' },
          ],
          rows,
          tz,
          sumTotals('order_number', rows, ['net_amount', 'iva_amount', 'total_with_iva']),
        ),
        kpiSheet('Resumen', [
          ['Total Compras', d.total_spent],
          ['Ordenes', d.total_orders],
          ['Completadas', d.completed_orders],
          ['Ticket Promedio', d.average_order_value],
        ], tz, { informative: true }),
      ],
    );
  }

  @Get('purchases/by-supplier/export')
  @Permissions('store:analytics:read')
  async exportPurchasesBySupplier(
    @Query() query: PurchasesBySupplierQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const result = await this.purchases_analytics_service.getPurchasesBySupplier(
      { ...query, page: undefined, limit: undefined },
    );
    const rows = Array.isArray(result) ? result : result.data;
    await this.emitReport(res, 'compras-por-proveedor', await this.context('Por Proveedor', tz, query, { keys: ['include_zero'] }), [
      this.toSheet(
        'Por Proveedor',
        [
          { key: 'supplier_name', header: 'Proveedor', type: 'text' },
          { key: 'order_count', header: 'Ordenes', type: 'number' },
          { key: 'total_spent', header: 'Total Comprado', type: 'currency' },
          { key: 'pending_orders', header: 'Pendientes', type: 'number' },
          { key: 'last_order_date', header: 'Última Orden', type: 'date' },
        ],
        rows,
        tz,
        sumTotals('supplier_name', rows, ['order_count', 'total_spent']),
      ),
    ]);
  }

  @Get('financial/refunds/export')
  @Permissions('store:analytics:read')
  async exportRefunds(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    // Same paginated read as the screen list, walked to the end.
    const readPage = (page: number) =>
      this.financial_analytics_service.getRefundsList({
        ...query,
        page,
        limit: 100,
      });
    let current = await readPage(1);
    const total = current.total;
    const list = [...current.data];
    for (let page = 2; list.length < Math.min(total, SCREEN_EXPORT_ROWS_CAP); page++) {
      current = await readPage(page);
      if (!current.data.length) break;
      list.push(...current.data);
    }
    const rows = list.map((r) => ({
      order_id: r.order_number ?? String(r.order_id),
      customer_name: r.customer_name,
      amount: r.amount,
      reason: r.reason,
      status: REFUND_STATE_LABELS[r.state] ?? r.state,
      created_at: r.created_at,
    }));
    const summary =
      await this.financial_analytics_service.getRefundsSummary(query);
    const settled: Awaited<
      ReturnType<FinancialAnalyticsService['getReturnsWithoutRefundList']>
    >['data'] = [];
    let settled_total = 0;
    for (let page = 1; settled.length < SCREEN_EXPORT_ROWS_CAP; page++) {
      const batch = await this.financial_analytics_service.getReturnsWithoutRefundList({
        ...query, page, limit: 100,
      });
      settled_total = batch.total;
      settled.push(...batch.data);
      if (!batch.data.length || settled.length >= batch.total) break;
    }
    const settled_rows = settled.map((row) => ({
      order_id: row.order_number,
      product: row.product_name,
      quantity: row.quantity,
      decision: returnDecisionLabel(row),
      reason: row.reason,
      decided_by: row.decided_by,
      store_cost: row.store_cost,
      created_at: row.created_at,
    }));
    const truncated = [
      total > rows.length ? rows.length : 0,
      settled_total > settled.length ? settled.length : 0,
    ].find((count) => count > 0);
    await this.emitReport(
      res,
      'reembolsos',
      await this.context('Reembolsos', tz, query, {
        note: REFUND_NOTES.refunds,
        truncated,
      }),
      [
        this.toSheet(
          'Reembolsos',
          [
            { key: 'order_id', header: 'Orden', type: 'text' },
            { key: 'customer_name', header: 'Cliente', type: 'text' },
            { key: 'amount', header: 'Monto', type: 'currency' },
            { key: 'reason', header: 'Motivo', type: 'text' },
            { key: 'status', header: 'Estado', type: 'text' },
            { key: 'created_at', header: 'Fecha', type: 'date' },
          ],
          rows,
          tz,
          sumTotals('order_id', rows, ['amount']),
        ),
        ...(settled_rows.length
          ? [
              this.toSheet(
                'Sin devolver dinero',
                [
                  { key: 'order_id', header: 'Orden', type: 'text' },
                  { key: 'product', header: 'Producto', type: 'text' },
                  { key: 'quantity', header: 'Unidades', type: 'number' },
                  { key: 'decision', header: 'Decisión', type: 'text' },
                  { key: 'reason', header: 'Motivo', type: 'text' },
                  { key: 'decided_by', header: 'Quién decidió', type: 'text' },
                  { key: 'store_cost', header: 'Costo asumido por la tienda', type: 'currency' },
                  { key: 'created_at', header: 'Fecha', type: 'date' },
                ],
                settled_rows,
                tz,
                sumTotals('order_id', settled_rows, ['quantity', 'store_cost']),
              ),
            ]
          : []),
        kpiSheet('Resumen', [
          ['Total Reembolsos', summary.total_refunds],
          ['Subtotal', summary.subtotal_refunds],
          ['Impuestos', summary.tax_refunds],
          ['Envíos', summary.shipping_refunds],
          ...(summary.interest_refunds > 0
            ? [['Intereses', summary.interest_refunds] as [string, number]]
            : []),
          ['Costo de reposiciones asumido por la tienda', summary.without_refund.store_cost],
        ], tz, { informative: true }),
      ],
    );
  }

  @Get('financial/profit-loss/export')
  @Permissions('store:analytics:read')
  async exportProfitLoss(
    @Query() query: AnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const d =
      await this.financial_analytics_service.getProfitLossSummary(query);
    // Same lines, order and signs as the screen.
    const lines: { concept: string; amount: number; percentage?: number | null }[] = [
      { concept: 'Ingresos Brutos', amount: d.revenue.gross_revenue },
      { concept: 'Descuentos', amount: -d.revenue.discounts },
      { concept: 'Envios', amount: d.revenue.shipping_revenue },
      { concept: 'Ingresos Netos', amount: d.revenue.net_revenue },
      { concept: 'Costo de Mercancía Vendida', amount: d.costs.cost_of_goods_sold },
      { concept: 'Utilidad Bruta', amount: d.costs.gross_profit, percentage: d.costs.gross_margin },
      ...(d.refunds.total_refunds > 0
        ? [{ concept: 'Total Devoluciones', amount: -d.refunds.total_refunds }]
        : []),
      { concept: 'Gastos Operativos', amount: d.operating_expenses },
      { concept: 'Utilidad Neta', amount: d.bottom_line.net_profit, percentage: d.bottom_line.net_margin },
    ];
    const hasData = lines.some((l) => Number(l.amount || 0) !== 0);
    await this.emitReport(res, 'profit_loss', await this.context('Estado de Resultados', tz, query), [
      this.toSheet(
        'Estado de Resultados',
        [
          { key: 'concept', header: 'Concepto', type: 'text' },
          { key: 'amount', header: 'Monto', type: 'currency' },
          { key: 'percentage', header: '%', type: 'number' },
        ],
        hasData ? lines : [],
        tz,
      ),
    ]);
  }

  @Get('dispatch/summary/export')
  @Permissions('store:analytics:read')
  async exportDispatchSummary(
    @Query() query: DispatchAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const d = await this.dispatch_analytics_service.getDispatchSummary(query);
    await this.emitReport(res, 'resumen_despacho', await this.context('Resumen de despacho', tz, query, { keys: ['route_type'] }), [
      kpiSheet('Resumen de despacho', [
        ['Remisiones', d.total_dispatch_notes],
        ['Entregas', d.total_deliveries],
        ['Rechazadas', d.total_rejected],
        ['Liberadas', d.total_released],
        ['Cumplimiento (%)', d.fulfillment_rate],
        ['Rutas', d.total_routes],
        ['Rutas activas', d.active_routes],
        ['Rutas cerradas', d.closed_routes],
        ['Paradas promedio por ruta', d.avg_stops_per_route],
        ['Horas de ciclo promedio', d.avg_cycle_hours],
        ['Valor entregado', d.delivered_value],
        ['Recaudo en caja', d.cash_collected],
        ['Retenciones', d.total_withholdings],
        ['Diferencia de caja', d.cash_variance],
      ], tz),
    ]);
  }

  @Get('dispatch/fulfillment/export')
  @Permissions('store:analytics:read')
  async exportDispatchFulfillment(
    @Query() query: DispatchAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const d =
      await this.dispatch_analytics_service.getDispatchFulfillment(query);
    await this.emitReport(
      res,
      'cumplimiento_despacho',
      await this.context('Cumplimiento de despacho', tz, query, {
        keys: ['route_type'],
        truncated: d.truncated ? d.carriers.length : undefined,
      }),
      [
        this.toSheet(
          'Cumplimiento',
          [
            { key: 'portador_nombre', header: 'Conductor / Transportadora', type: 'text' },
            { key: 'portador_tipo', header: 'Tipo', type: 'text' },
            { key: 'routes', header: 'Rutas', type: 'number' },
            { key: 'total_notes', header: 'Remisiones', type: 'number' },
            { key: 'deliveries', header: 'Entregas', type: 'number' },
            { key: 'rejected', header: 'Rechazadas', type: 'number' },
            { key: 'released', header: 'Liberadas', type: 'number' },
            { key: 'fulfillment_rate', header: 'Cumplimiento (%)', type: 'number' },
            { key: 'delivered_value', header: 'Valor entregado', type: 'currency' },
            { key: 'cash_collected', header: 'Recaudo', type: 'currency' },
          ],
          d.carriers.map((c) => ({
            ...c,
            portador_tipo: c.portador_tipo
              ? (CARRIER_TYPE_LABELS[c.portador_tipo] ?? c.portador_tipo)
              : 'Sin tipo',
          })),
          tz,
          { portador_nombre: 'Total', ...d.totals },
        ),
      ],
    );
  }

  @Get('dispatch/collections/export')
  @Permissions('store:analytics:read')
  async exportDispatchCollections(
    @Query() query: DispatchAnalyticsQueryDto,
    @Res() res: Response,
  ): Promise<void> {
    const tz = await this.resolveReportTz();
    const d =
      await this.dispatch_analytics_service.getDispatchCollections(query);
    const rows = d.routes.map((r) => ({
      ...r,
      status: DISPATCH_ROUTE_STATUS_LABELS[r.status] ?? r.status,
      route_type: r.is_carrier_route ? 'Repartidor' : 'DSD',
      retefuente: r.withholding_breakdown.retefuente,
      reteiva: r.withholding_breakdown.reteiva,
      reteica: r.withholding_breakdown.reteica,
    }));
    await this.emitReport(
      res,
      'recaudo_despacho',
      await this.context('Recaudo de despacho', tz, query, {
        keys: ['route_type'],
        truncated: d.truncated ? rows.length : undefined,
      }),
      [
        this.toSheet(
          'Recaudo',
          [
            { key: 'route_number', header: 'Ruta', type: 'text' },
            { key: 'status', header: 'Estado', type: 'text' },
            { key: 'planned_date', header: 'Fecha planeada', type: 'date-only' },
            { key: 'conductor_nombre', header: 'Conductor', type: 'text' },
            { key: 'placa_vehiculo', header: 'Placa', type: 'text' },
            { key: 'route_type', header: 'Tipo de ruta', type: 'text' },
            { key: 'delivered_value', header: 'Valor entregado', type: 'currency' },
            { key: 'cash_collected', header: 'Recaudo en caja', type: 'currency' },
            { key: 'total_prepaid', header: 'Prepagado', type: 'currency' },
            { key: 'total_withholdings', header: 'Retenciones', type: 'currency' },
            { key: 'retefuente', header: 'Retefuente', type: 'currency' },
            { key: 'reteiva', header: 'ReteIVA', type: 'currency' },
            { key: 'reteica', header: 'ReteICA', type: 'currency' },
            { key: 'declared_cash', header: 'Efectivo declarado', type: 'currency' },
            { key: 'cash_variance', header: 'Diferencia', type: 'currency' },
          ],
          rows,
          tz,
          { route_number: 'Total', ...d.totals },
        ),
      ],
    );
  }
}

/** Spanish labels for the financial-summary export sections. */
const FINANCIAL_SECTION_LABELS: Record<string, string> = {
  meta: 'Metadatos',
  revenue: 'Ingresos',
  costs: 'Costos',
  refunds: 'Devoluciones',
  expenses: 'Gastos',
  bottom_line: 'Resultado',
};

/** Spanish labels for the financial-summary export metrics. */
const FINANCIAL_METRIC_LABELS: Record<string, string> = {
  period_start: 'Fecha inicio',
  period_end: 'Fecha fin',
  currency: 'Moneda',
  gross_revenue: 'Ingresos brutos',
  discounts: 'Descuentos',
  net_revenue: 'Ingresos netos',
  shipping_revenue: 'Ingresos por envío',
  operating_revenue: 'Ingresos operacionales (sin IVA)',
  tax_collected: 'Impuestos recaudados',
  cost_of_goods_sold: 'Costo de ventas (COGS)',
  gross_profit: 'Utilidad bruta',
  gross_margin: 'Margen bruto',
  cost_coverage: 'Cobertura de costo',
  units_without_cost: 'Unidades sin costo registrado',
  total_refunds: 'Devoluciones totales',
  subtotal_refunds: 'Subtotal devuelto',
  tax_refunds: 'Impuestos devueltos',
  shipping_refunds: 'Envío devuelto',
  operating_expenses: 'Gastos operativos',
  net_profit: 'Utilidad neta',
  net_margin: 'Margen neto',
  order_count: 'Cantidad de órdenes',
};
