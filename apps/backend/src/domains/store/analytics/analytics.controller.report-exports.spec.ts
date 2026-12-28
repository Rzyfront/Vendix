import 'reflect-metadata';
import { PATH_METADATA } from '@nestjs/common/constants';
import { Prisma } from '@prisma/client';
import { Workbook, type Worksheet } from 'exceljs';
import type { Response } from 'express';
import { AnalyticsController } from './analytics.controller';
import { REFUND_NOTES } from './utils/report-export.helpers';
import { PaymentsAnalyticsController } from './payments-analytics.controller';
import { SalesAnalyticsService } from './services/sales-analytics.service';
import type { SessionProductSalesDb } from './services/session-product-sales.calculator';
import { ResponseService } from '@common/responses/response.service';
import { RequestContextService } from '@common/context/request-context.service';
import { PERMISSIONS_KEY } from '../../auth/decorators/permissions.decorator';

/**
 * QUI-1354 — every screen export: same service method and filters as the
 * screen, same figures, file named with its range, refused when empty.
 */

type Handler = keyof AnalyticsController;
type Cell = string | number | null;
type ServiceName =
  | 'sales'
  | 'inventory'
  | 'products'
  | 'overview'
  | 'customers'
  | 'financial'
  | 'purchases'
  | 'reviews'
  | 'dispatch';

interface Case {
  path: string;
  screen: Handler;
  handler: Handler;
  service: ServiceName;
  method: string;
  result: unknown;
  empty: unknown;
  base: string;
  sheet: string;
  /** Header row, data rows and totals row, as written in the file. */
  cells: Cell[][];
  /** Reports without period carry only the download day in the name. */
  noPeriod?: boolean;
}

const RANGE = { date_from: '2026-12-01', date_to: '2026-12-12' };
const KPI_HEADER: Cell[] = ['Indicador', 'Valor'];

const profitLoss = (n: number) => ({
  revenue: { gross_revenue: n, discounts: 0, shipping_revenue: 0, net_revenue: n },
  costs: { cost_of_goods_sold: 0, gross_profit: n, gross_margin: n ? 100 : 0 },
  refunds: { total_refunds: 0 },
  operating_expenses: 0,
  bottom_line: { net_profit: n, net_margin: n ? 100 : 0 },
});

const CASES: Case[] = [
  {
    path: 'overview/summary/export',
    screen: 'getOverviewSummary',
    handler: 'exportOverviewSummary',
    service: 'overview',
    method: 'getOverviewSummary',
    result: {
      total_income: 100, total_expenses: 40, net_profit: 60, breakeven_ratio: 2.5,
      total_taxes: 19, income_growth: 10, expenses_growth: null,
      net_profit_growth: 5, taxes_growth: 0,
    },
    empty: { total_income: 0, total_expenses: 0, net_profit: 0 },
    base: 'resumen-general',
    sheet: 'Resumen General',
    cells: [
      KPI_HEADER,
      ['Ingresos Totales', 100], ['Gastos Totales', 40], ['Ganancia Neta', 60],
      ['Punto de Equilibrio', 2.5], ['Impuestos', 19], ['Crec. Ingresos', 10],
      ['Crec. Gastos', null], ['Crec. Ganancia', 5], ['Crec. Impuestos', 0],
    ],
  },
  {
    path: 'overview/trends/export',
    screen: 'getOverviewTrends',
    handler: 'exportOverviewTrends',
    service: 'overview',
    method: 'getOverviewTrends',
    result: [
      { period: '2026-12-01', sales: 10, expenses: 1, taxes: 2, cost_of_goods: 3, gross_profit: 7, net_profit: 6 },
      { period: '2026-12-02', sales: 20, expenses: 2, taxes: 4, cost_of_goods: 6, gross_profit: 14, net_profit: 12 },
    ],
    empty: [],
    base: 'tendencia-general',
    sheet: 'Tendencia',
    cells: [
      ['Fecha', 'Ventas', 'Gastos', 'Impuestos', 'Costo de ventas', 'Utilidad Bruta', 'Ganancia Neta'],
      ['2026-12-01', 10, 1, 2, 3, 7, 6],
      ['2026-12-02', 20, 2, 4, 6, 14, 12],
      ['Total', 30, 3, 6, 9, 21, 18],
    ],
  },
  {
    path: 'sales/by-category/export',
    screen: 'getSalesByCategory',
    handler: 'exportSalesByCategory',
    service: 'sales',
    method: 'getSalesByCategory',
    result: [
      { category_name: 'Bebidas', units_sold: 3, revenue: 30, percentage_of_total: 75 },
      { category_name: 'Panes', units_sold: 1, revenue: 10, percentage_of_total: 25 },
    ],
    empty: [],
    base: 'sales_by_category',
    sheet: 'Por Categoría',
    cells: [
      ['Categoría', 'Unidades Vendidas', 'Total Ventas', 'Participación'],
      ['Bebidas', 3, 30, 75],
      ['Panes', 1, 10, 25],
      ['Total', 4, 40, null],
    ],
  },
  {
    path: 'sales/by-customer/export',
    screen: 'getSalesByCustomer',
    handler: 'exportSalesByCustomer',
    service: 'sales',
    method: 'getSalesByCustomer',
    result: {
      data: [{ customer_name: 'Ana', total_spent: 50, total_orders: 2, average_order_value: 25, last_order_date: '2026-12-10T15:00:00.000Z' }],
      meta: { pagination: { total: 1 } },
    },
    empty: { data: [], meta: { pagination: { total: 0 } } },
    base: 'sales_by_customer',
    sheet: 'Por Cliente',
    cells: [
      ['Cliente', 'Total Compras', 'Cantidad Ordenes', 'Ticket Promedio', 'Última Compra'],
      ['Ana', 50, 2, 25, '2026-12-10'],
      ['Total', 50, 2, null, null],
    ],
  },
  {
    path: 'sales/by-payment-method/export',
    screen: 'getSalesByPaymentMethod',
    handler: 'exportSalesByPaymentMethod',
    service: 'sales',
    method: 'getSalesByPaymentMethod',
    result: [{ payment_method: 'cash', display_name: 'Efectivo', total_amount: 80, transaction_count: 4, percentage: 100 }],
    empty: [],
    base: 'sales_by_payment',
    sheet: 'Por Método de Pago',
    cells: [
      ['Método de Pago', 'Nombre', 'Monto Total', 'Transacciones', 'Participación'],
      ['cash', 'Efectivo', 80, 4, 100],
      ['Total', null, 80, 4, null],
    ],
  },
  {
    path: 'sales/trends/export',
    screen: 'getSalesTrends',
    handler: 'exportSalesTrends',
    service: 'sales',
    method: 'getSalesTrends',
    result: [{ period: '2026-12-01', revenue: 90, orders: 3, units_sold: 5, average_order_value: 30 }],
    empty: [],
    base: 'sales_trends',
    sheet: 'Tendencias',
    cells: [
      ['Fecha', 'Total Ventas', 'Cantidad Ordenes', 'Ticket Promedio'],
      ['2026-12-01', 90, 3, 30],
      ['Total', 90, 3, null],
    ],
  },
  {
    path: 'products/top-sellers/export',
    screen: 'getTopSellingProducts',
    handler: 'exportTopSellingProducts',
    service: 'products',
    method: 'getTopSellingProducts',
    result: [{ product_name: 'Café', units_sold: 4, revenue: 40, average_price: 10, profit_margin: 30 }],
    empty: [],
    base: 'product_top_sellers',
    sheet: 'Más Vendidos',
    cells: [
      ['Producto', 'Unidades Vendidas', 'Ingreso Total', 'Precio Promedio', 'Margen'],
      ['Café', 4, 40, 10, 30],
      ['Total', 4, 40, null, null],
    ],
  },
  {
    path: 'inventory/summary/export',
    screen: 'getInventorySummary',
    handler: 'exportInventorySummary',
    service: 'inventory',
    method: 'getInventorySummary',
    result: {
      total_stock_value: 500, total_quantity_on_hand: 20, low_stock_count: 1,
      out_of_stock_count: 0, total_sku_count: 6, skus_without_cost_layer: 2,
    },
    empty: { total_stock_value: 0 },
    base: 'resumen-inventario',
    sheet: 'Resumen de Inventario',
    noPeriod: true,
    cells: [
      KPI_HEADER,
      ['Valor en Stock', 500], ['Unidades en Mano', 20], ['Bajo Stock', 1], ['Sin Stock', 0],
      ['SKU', 6], ['SKU sin costo registrado', 2],
    ],
  },
  {
    path: 'inventory/valuation/export',
    screen: 'getInventoryValuation',
    handler: 'exportInventoryValuation',
    service: 'inventory',
    method: 'getInventoryValuation',
    result: {
      rows: [{ location_name: 'Principal', total_quantity: 10, average_cost: 5, total_value: 50, percentage_of_total: 100 }],
      totals: { total_quantity: 10, total_value: 50, average_cost: 5 },
    },
    empty: { rows: [], totals: { total_quantity: 0, total_value: 0, average_cost: 0 } },
    base: 'inventory_valuation',
    sheet: 'Valoración',
    noPeriod: true,
    cells: [
      ['Ubicación', 'Cantidad Total', 'Costo Promedio', 'Valor Total', 'Participación'],
      ['Principal', 10, 5, 50, 100],
      ['Total', 10, 5, 50, null],
    ],
  },
  {
    path: 'inventory/movement-summary/export',
    screen: 'getMovementSummary',
    handler: 'exportMovementSummary',
    service: 'inventory',
    method: 'getMovementSummary',
    result: [{ movement_type: 'sale', count: 3, total_quantity: 7, percentage: 100 }],
    empty: [],
    base: 'inventory_movement_analysis',
    sheet: 'Análisis de Movimientos',
    cells: [
      ['Tipo de Movimiento', 'Cantidad Total', 'Transacciones', 'Participación'],
      ['Venta', 7, 3, 100],
      ['Total', 7, 3, null],
    ],
  },
  {
    path: 'customers/channels/export',
    screen: 'getCustomersChannels',
    handler: 'exportCustomersChannels',
    service: 'customers',
    method: 'getCustomersChannels',
    result: {
      channels: [{
        channel: 'pos', customers: 2, customers_percentage: 100, orders: 3,
        orders_percentage: 100, revenue: 60, revenue_percentage: 100,
      }],
    },
    empty: { channels: [] },
    base: 'adquisicion-clientes',
    sheet: 'Adquisición',
    cells: [
      ['Canal', 'Clientes', '% clientes', 'Órdenes', '% órdenes', 'Ingreso', '% ingreso'],
      ['POS', 2, 100, 3, 100, 60, 100],
      ['Total', 2, null, 3, null, 60, null],
    ],
  },
  {
    path: 'purchases/summary/export',
    screen: 'getPurchasesSummary',
    handler: 'exportPurchasesSummary',
    service: 'purchases',
    method: 'getPurchasesSummary',
    result: {
      total_spent: 100, total_orders: 1, completed_orders: 1, average_order_value: 100,
      orders_truncated: false,
      orders: [{
        order_number: 'OC-1', supplier_name: 'Proveedor', created_by_name: 'Ana',
        order_day: '2026-12-02', status: 'received', net_amount: 100, iva_amount: 19, total_with_iva: 119,
      }],
    },
    empty: { orders: [], total_spent: 0 },
    base: 'resumen-compras',
    sheet: 'Órdenes de compra',
    cells: [
      ['N° Orden', 'Proveedor', 'Creada por', 'Fecha', 'Estado', 'Total sin IVA', 'Total IVA', 'Total con IVA'],
      ['OC-1', 'Proveedor', 'Ana', '2026-12-02', 'Recibida', 100, 19, 119],
      ['Total', null, null, null, null, 100, 19, 119],
    ],
  },
  {
    path: 'purchases/by-supplier/export',
    screen: 'getPurchasesBySupplier',
    handler: 'exportPurchasesBySupplier',
    service: 'purchases',
    method: 'getPurchasesBySupplier',
    result: [{ supplier_name: 'Proveedor', order_count: 2, total_spent: 70, pending_orders: 1, last_order_date: null }],
    empty: [],
    base: 'compras-por-proveedor',
    sheet: 'Por Proveedor',
    cells: [
      ['Proveedor', 'Ordenes', 'Total Comprado', 'Pendientes', 'Última Orden'],
      ['Proveedor', 2, 70, 1, null],
      ['Total', 2, 70, null, null],
    ],
  },
  {
    path: 'financial/profit-loss/export',
    screen: 'getProfitLossSummary',
    handler: 'exportProfitLoss',
    service: 'financial',
    method: 'getProfitLossSummary',
    result: profitLoss(100),
    empty: profitLoss(0),
    base: 'profit_loss',
    sheet: 'Estado de Resultados',
    cells: [
      ['Concepto', 'Monto', '%'],
      ['Ingresos Brutos', 100, null],
      ['Descuentos', 0, null],
      ['Envios', 0, null],
      ['Ingresos Netos', 100, null],
      ['Costo de Mercancía Vendida', 0, null],
      ['Utilidad Bruta', 100, 100],
      ['Gastos Operativos', 0, null],
      ['Utilidad Neta', 100, 100],
    ],
  },
  {
    path: 'dispatch/summary/export',
    screen: 'getDispatchSummary',
    handler: 'exportDispatchSummary',
    service: 'dispatch',
    method: 'getDispatchSummary',
    result: {
      total_dispatch_notes: 4, total_deliveries: 3, total_rejected: 1, total_released: 0,
      fulfillment_rate: 75, total_routes: 1, active_routes: 0, closed_routes: 1,
      avg_stops_per_route: 4, avg_cycle_hours: null, delivered_value: 300,
      cash_collected: 200, total_withholdings: 0, cash_variance: 0,
    },
    empty: { total_dispatch_notes: 0 },
    base: 'resumen_despacho',
    sheet: 'Resumen de despacho',
    cells: [
      KPI_HEADER,
      ['Remisiones', 4], ['Entregas', 3], ['Rechazadas', 1], ['Liberadas', 0],
      ['Cumplimiento (%)', 75], ['Rutas', 1], ['Rutas activas', 0], ['Rutas cerradas', 1],
      ['Paradas promedio por ruta', 4], ['Horas de ciclo promedio', null],
      ['Valor entregado', 300], ['Recaudo en caja', 200], ['Retenciones', 0],
      ['Diferencia de caja', 0],
    ],
  },
  {
    path: 'dispatch/fulfillment/export',
    screen: 'getDispatchFulfillment',
    handler: 'exportDispatchFulfillment',
    service: 'dispatch',
    method: 'getDispatchFulfillment',
    result: {
      carriers: [{
        portador_nombre: 'Luis', portador_tipo: 'conductor_interno', routes: 1, total_notes: 3,
        deliveries: 2, rejected: 1, released: 0, fulfillment_rate: 66.67,
        delivered_value: 100, cash_collected: 80,
      }],
      totals: { deliveries: 2, rejected: 1, released: 0, fulfillment_rate: 66.67 },
      truncated: false,
    },
    empty: { carriers: [], totals: {}, truncated: false },
    base: 'cumplimiento_despacho',
    sheet: 'Cumplimiento',
    cells: [
      ['Conductor / Transportadora', 'Tipo', 'Rutas', 'Remisiones', 'Entregas', 'Rechazadas', 'Liberadas', 'Cumplimiento (%)', 'Valor entregado', 'Recaudo'],
      ['Luis', 'Conductor interno', 1, 3, 2, 1, 0, 66.67, 100, 80],
      ['Total', null, null, null, 2, 1, 0, 66.67, null, null],
    ],
  },
  {
    path: 'dispatch/collections/export',
    screen: 'getDispatchCollections',
    handler: 'exportDispatchCollections',
    service: 'dispatch',
    method: 'getDispatchCollections',
    result: {
      routes: [{
        route_number: 'R-1', status: 'closed', is_carrier_route: false, planned_date: '2026-12-03T00:00:00.000Z',
        conductor_nombre: 'Luis', placa_vehiculo: 'ABC123', delivered_value: 100,
        cash_collected: 80, total_prepaid: 20, total_withholdings: 6,
        withholding_breakdown: { retefuente: 3, reteiva: 2, reteica: 1 },
        declared_cash: 80, cash_variance: 0,
      }],
      totals: {
        delivered_value: 100, cash_collected: 80, total_prepaid: 20, total_withholdings: 6,
        cash_variance: 0, retefuente: 3, reteiva: 2, reteica: 1,
      },
      truncated: false,
    },
    empty: { routes: [], totals: {}, truncated: false },
    base: 'recaudo_despacho',
    sheet: 'Recaudo',
    cells: [
      ['Ruta', 'Estado', 'Fecha planeada', 'Conductor', 'Placa', 'Tipo de ruta', 'Valor entregado', 'Recaudo en caja', 'Prepagado', 'Retenciones', 'Retefuente', 'ReteIVA', 'ReteICA', 'Efectivo declarado', 'Diferencia'],
      ['R-1', 'Cerrada', '2026-12-03', 'Luis', 'ABC123', 'DSD', 100, 80, 20, 6, 3, 2, 1, 80, 0],
      ['Total', null, null, null, null, null, 100, 80, 20, 6, 3, 2, 1, null, 0],
    ],
  },
  {
    path: 'financial/refunds/export',
    screen: 'getRefundsList',
    handler: 'exportRefunds',
    service: 'financial',
    method: 'getRefundsList',
    result: {
      data: [{ order_id: 5, order_number: 'ORD-5', customer_name: 'Ana', amount: 12, reason: 'Daño', state: 'completed', created_at: '2026-12-04T15:00:00.000Z' }],
      total: 1,
    },
    empty: { data: [], total: 0 },
    base: 'reembolsos',
    sheet: 'Reembolsos',
    cells: [
      ['Orden', 'Cliente', 'Monto', 'Motivo', 'Estado', 'Fecha'],
      ['ORD-5', 'Ana', 12, 'Daño', 'Completado', '2026-12-04'],
      ['Total', null, 12, null, null, null],
    ],
  },
];

const SERVICE_ORDER: ServiceName[] = [
  'sales', 'inventory', 'products', 'overview', 'customers',
  'financial', 'purchases', 'reviews', 'dispatch',
];

function buildController(services: Partial<Record<ServiceName, unknown>>): AnalyticsController {
  const args: unknown[] = [
    ...SERVICE_ORDER.map((name) => services[name] ?? {}),
    {},
    new ResponseService(),
    { store_settings: { findFirst: jest.fn().mockResolvedValue(null) } },
    {},
    {},
    { describe: jest.fn().mockResolvedValue([]) },
  ];
  return new (AnalyticsController as unknown as new (...a: unknown[]) => AnalyticsController)(...args);
}

function capture() {
  const out: { headers: Record<string, string>; body?: Buffer } = { headers: {} };
  const res = {
    set: jest.fn((values: Record<string, string>) => { Object.assign(out.headers, values); }),
    end: jest.fn((buffer: Buffer) => { out.body = buffer; }),
  } as unknown as Response;
  return { out, res };
}

async function load(body: Buffer): Promise<Workbook> {
  const book = new Workbook();
  await book.xlsx.load(body as unknown as ArrayBuffer);
  return book;
}

function cellsOf(sheet: Worksheet, width: number): Cell[][] {
  const rows: Cell[][] = [];
  for (let r = 1; r <= sheet.rowCount; r++) {
    rows.push(
      Array.from({ length: width }, (_, c) => {
        const value = sheet.getRow(r).getCell(c + 1).value;
        if (value === null || value === undefined) return null;
        if (value instanceof Date) return value.toISOString().slice(0, 10);
        return value as string | number;
      }),
    );
  }
  return rows;
}

const call = (
  controller: AnalyticsController,
  handler: Handler,
  ...args: unknown[]
): Promise<unknown> =>
  (controller[handler] as unknown as (...a: unknown[]) => Promise<unknown>).apply(controller, args);

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'performance', 'queueMicrotask'] });
  jest.setSystemTime(new Date('2026-12-20T15:00:00.000Z'));
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 1, organization_id: 1, is_super_admin: false, is_owner: false });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

describe.each(CASES)('AnalyticsController $path (QUI-1354)', (c) => {
  const build = (result: unknown) => {
    const reader = jest.fn().mockResolvedValue(result);
    const service: Record<string, jest.Mock> = { [c.method]: reader };
    if (c.path === 'financial/refunds/export') {
      service.getRefundsSummary = jest.fn().mockResolvedValue({
        total_refunds: 12, subtotal_refunds: 10, tax_refunds: 2, shipping_refunds: 0,
        without_refund: { replaced_units: 1, pending_units: 0, customer_units: 0, store_cost: 7 },
      });
      service.getReturnsWithoutRefundList = jest.fn().mockResolvedValue({ data: [], total: 0 });
    }
    return { reader, controller: buildController({ [c.service]: service }) };
  };

  it('is registered with the same permission as the screen', () => {
    const exportHandler = AnalyticsController.prototype[c.handler] as object;
    const screenHandler = AnalyticsController.prototype[c.screen] as object;
    expect(Reflect.getMetadata(PATH_METADATA, exportHandler)).toBe(c.path);
    expect(Reflect.getMetadata(PERMISSIONS_KEY, exportHandler)).toEqual(
      Reflect.getMetadata(PERMISSIONS_KEY, screenHandler),
    );
    expect(Reflect.getMetadata(PERMISSIONS_KEY, exportHandler)).toBeDefined();
  });

  it('writes the figures of the screen method, named with the range', async () => {
    const { reader, controller } = build(c.result);
    const { out, res } = capture();
    await call(controller, c.handler, { ...RANGE }, res);

    expect(reader).toHaveBeenCalledWith(expect.objectContaining(RANGE));
    const suffix = c.noPeriod ? '2026-12-20' : '2026-12-01_a_2026-12-12';
    expect(out.headers['Content-Disposition']).toContain(`${c.base}_${suffix}.xlsx`);
    const book = await load(out.body!);
    expect(cellsOf(book.getWorksheet(c.sheet)!, c.cells[0].length)).toEqual(c.cells);
    expect(book.worksheets[book.worksheets.length - 1].name).toBe('Filtros aplicados');
  });

  it('refuses an empty download', async () => {
    const { controller } = build(c.empty);
    const { res } = capture();
    await expect(call(controller, c.handler, { ...RANGE }, res)).rejects.toMatchObject({
      errorCode: 'REPORT_EXPORT_EMPTY',
    });
    expect(res.end).not.toHaveBeenCalled();
  });
});

/** Detail exports of the summary views: rows first, then what the cards show. */
const DETAIL_WITH_SUMMARY = [
  {
    handler: 'exportSalesAnalytics', service: 'sales', reader: 'getOrdersForExport',
    rows: { orders: [{ order_number: 'ORD-1', grand_total: 100 }], items: [] },
    none: { orders: [], items: [] }, first: 'Órdenes', summary: 'getSalesSummary',
    figures: { total_revenue: 100, total_orders: 4, average_order_value: 25, total_units_sold: 9, total_customers: 3, total_taxes: 19, total_tips: 0, revenue_growth: 1, orders_growth: 2 },
    cells: [['Ventas Totales', 100], ['Total Pedidos', 4], ['Ticket Promedio', 25], ['Productos Vendidos', 9], ['Clientes', 3], ['Impuestos', 19], ['Propinas', 0], ['Crecimiento', 1], ['Crec. Ordenes', 2]],
  },
  {
    handler: 'exportProductsAnalytics', service: 'products', reader: 'getProductsForExport',
    rows: [{ name: 'Café', revenue: 100 }], none: [], first: 'Productos', summary: 'getProductsSummary',
    figures: { total_products: 5, active_products: 4, total_revenue: 100, total_units_sold: 8, avg_revenue_per_product: 25, revenue_growth: 1, units_growth: 2 },
    cells: [['Total Productos', 5], ['Productos Activos', 4], ['Ingresos', 100], ['Unidades Vendidas', 8], ['Ingreso Promedio por Producto', 25], ['Crec. Ingresos', 1], ['Crec. Unidades', 2]],
  },
  {
    handler: 'exportCustomersAnalytics', service: 'customers', reader: 'getCustomersForExport',
    rows: [{ name: 'Ana', total_spent: 100 }], none: [], first: 'Clientes', summary: 'getCustomersSummary',
    figures: { total_customers: 10, active_customers: 6, new_customers: 2, inactive_customers: 4, average_spend: 15, new_customers_growth: null },
    cells: [['Total Clientes', 10], ['Clientes Activos', 6], ['Clientes Nuevos', 2], ['Clientes Inactivos', 4], ['Gasto Promedio', 15], ['Crecimiento Nuevos', null]],
  },
  {
    handler: 'exportAbandonedCarts', service: 'customers', reader: 'getAbandonedCartsForExport',
    rows: [{ id: 1, value: 30 }], none: [], first: 'Carritos Abandonados', summary: 'getAbandonedCartsSummary',
    figures: { total_abandoned_carts: 3, total_abandoned_value: 90, abandonment_rate: 50, recovered_carts: 1, recovered_value: 30, recovery_rate: 25, average_cart_value: 30 },
    cells: [['Carritos Abandonados', 3], ['Valor Abandonado', 90], ['Tasa de Abandono', 50], ['Carritos Recuperados', 1], ['Valor Recuperado', 30], ['Tasa Recuperación', 25], ['Valor Promedio por Carrito', 30]],
  },
  {
    handler: 'exportReviewsAnalytics', service: 'reviews', reader: 'getReviewsForExport',
    rows: { rows: [{ Producto: 'Café', Calificación: 5 }] }, none: { rows: [] }, first: 'Reseñas', summary: 'getReviewsSummary',
    figures: { average_rating: 4.5, total_reviews: 2, approved_reviews: 2, total_helpful_votes: 0 },
    cells: [['Calificación Promedio', 4.5], ['Total Reseñas', 2], ['Aprobadas', 2], ['Votos Útiles', 0]],
  },
  {
    handler: 'exportInventoryAnalytics', service: 'inventory', reader: 'getStockLevelsForExport',
    rows: [{ product_id: 1, product_name: 'Café', has_cost: true }], none: [], first: 'Inventario', summary: 'getInventorySummary',
    figures: { total_stock_value: 500, total_quantity_on_hand: 20, low_stock_count: 1, out_of_stock_count: 0, total_sku_count: 6, skus_without_cost_layer: 2 },
    cells: [['Valor en Stock', 500], ['Unidades en Mano', 20], ['Bajo Stock', 1], ['Sin Stock', 0], ['SKU', 6], ['SKU sin costo registrado', 2]],
  },
] satisfies {
  handler: Handler; service: ServiceName; reader: string; rows: unknown; none: unknown;
  first: string; summary: string; figures: object; cells: Cell[][];
}[];

describe.each(DETAIL_WITH_SUMMARY)('$handler: detail plus "Resumen" sheet', (c) => {
  const build = (rows: unknown) => {
    const summary = jest.fn().mockResolvedValue(c.figures);
    const service = { [c.reader]: jest.fn().mockResolvedValue(rows), [c.summary]: summary };
    return { summary, controller: buildController({ [c.service]: service }) };
  };

  it('keeps the detail first and adds the cards with the same filters', async () => {
    const { summary, controller } = build(c.rows);
    const { out, res } = capture();
    await call(controller, c.handler, { ...RANGE }, res);

    const book = await load(out.body!);
    expect(book.worksheets[0].name).toBe(c.first);
    expect(cellsOf(book.getWorksheet('Resumen')!, 2)).toEqual([KPI_HEADER, ...c.cells]);
    expect(summary).toHaveBeenCalledWith(expect.objectContaining(RANGE));
  });

  it('refuses the file without detail rows even if the cards have figures', async () => {
    const { controller } = build(c.none);
    const { res } = capture();
    await expect(call(controller, c.handler, { ...RANGE }, res)).rejects.toMatchObject({
      errorCode: 'REPORT_EXPORT_EMPTY',
    });
    expect(res.end).not.toHaveBeenCalled();
  });
});

describe('payments/export: detail plus "Por método" and "Por estado"', () => {
  it('writes the figures of the summary view with the same filters', async () => {
    const getSummary = jest.fn().mockResolvedValue({
      total_collected: 80, collected_count: 2,
      by_method: [
        { display_name: 'Efectivo', count: 1, collected_amount: 50 },
        { display_name: 'Tarjeta', count: 1, collected_amount: 30 },
      ],
      by_state: [{ state: 'desconocido', count: 1, amount: 5 }],
    });
    const getPaymentsForExport = jest.fn().mockResolvedValue([{
      effective_date: '2026-12-05T15:00:00.000Z', order: { order_number: 'ORD-1' },
      amount: 80, refunded_amount: 0, net_amount: 80, state: 'succeeded',
    }]);
    const controller = new PaymentsAnalyticsController(
      { getSummary, getPaymentsForExport } as never,
      new ResponseService(),
      { store_settings: { findFirst: jest.fn().mockResolvedValue(null) } } as never,
      { describe: jest.fn().mockResolvedValue([]) } as never,
    );
    const { out, res } = capture();
    await controller.exportPayments({ ...RANGE } as never, res);

    const book = await load(out.body!);
    expect(book.worksheets[0].name).toBe('Pagos');
    expect(cellsOf(book.getWorksheet('Por método')!, 3)).toEqual([
      ['Método', 'Cobros', 'Recaudado'],
      ['Efectivo', 1, 50],
      ['Tarjeta', 1, 30],
      ['Total', 2, 80],
    ]);
    expect(cellsOf(book.getWorksheet('Por estado')!, 3)).toEqual([
      ['Estado', 'Pagos', 'Monto'],
      ['desconocido', 1, 5],
    ]);
    expect(getSummary).toHaveBeenCalledWith(expect.objectContaining(RANGE));
    // Why «Reembolsado» of the sheet and of the screen may differ.
    expect(cellsOf(book.getWorksheet('Filtros aplicados')!, 2)).toContainEqual(['Nota', REFUND_NOTES.payments]);
  });

  it('«Cobros por usuario» y «Detalle de ventas y cobros» no llevan esa nota: no traen reembolsos', async () => {
    const controller = new PaymentsAnalyticsController(
      {
        getPaymentsByCollector: jest.fn().mockResolvedValue([
          { collector_name: 'Ana', total_collected: 80, payments_count: 1, by_method: [] },
        ]),
        getCollectedPaymentsForExport: jest.fn().mockResolvedValue([{
          effective_date: '2026-12-05T15:00:00.000Z', order: { order_number: 'ORD-1' }, amount: 80,
        }]),
      } as never,
      new ResponseService(),
      { store_settings: { findFirst: jest.fn().mockResolvedValue(null) } } as never,
      { describe: jest.fn().mockResolvedValue([]) } as never,
    );
    for (const handler of ['exportPaymentsByCollector', 'exportCollectedPayments'] as const) {
      const { out, res } = capture();
      await controller[handler]({ ...RANGE } as never, res);
      const book = await load(out.body!);
      const sheet = book.getWorksheet('Filtros aplicados');
      expect(sheet ? cellsOf(sheet, 2).map(([label]) => label) : []).not.toContain('Nota');
    }
  });
});

describe('sales/by-product/export: screen and file from the real service', () => {
  const D = (v: number) => new Prisma.Decimal(v);

  /** Session 10: (2 coffees + 1 bread) and (3 breads). */
  function sessionDb(): SessionProductSalesDb {
    const orders = [1, 2].map((id) => ({
      order_id: id, state: 'finished', payment_form: '1', origin_cash_session_id: 10,
      first_sale_session_id: 10, close_session_id: 10, seller_id: 7,
      subtotal_amount: D(id === 1 ? 8000 : 6000), discount_amount: D(0), tax_amount: D(0),
    }));
    const line = (id: number, order_id: number, pid: number, name: string, q: number, t: number) => ({
      order_item_id: id, order_id, product_id: pid, product_variant_id: null, line_name: name,
      line_sku: null, product_name: name, product_sku: `SKU-${pid}`, variant_name: null,
      variant_sku: null, quantity: q, weight: null, weight_unit: null, total_price: D(t),
      discount_amount: D(0), tax_amount_item: D(0), price_unit_quantity: null, taxes: null,
      cancelled: false, refunded_valid_qty: null,
    });
    const lines = [
      line(11, 1, 100, 'Café', 2, 6000),
      line(12, 1, 200, 'Pan', 1, 2000),
      line(21, 2, 200, 'Pan', 3, 6000),
    ];
    return {
      $queryRaw: ((strings: TemplateStringsArray) => {
        const sql = strings.join('?');
        if (sql.includes('WITH cand')) return Promise.resolve(orders);
        if (sql.includes('FROM order_items oi')) return Promise.resolve(lines);
        if (sql.includes('FROM cash_register_sessions')) {
          return Promise.resolve([{
            id: 10, opened_at: new Date('2026-12-10T13:00:00Z'),
            closed_at: new Date('2026-12-10T23:00:00Z'), opened_by: 7, closed_by: 7,
          }]);
        }
        return Promise.resolve([]);
      }) as unknown as SessionProductSalesDb['$queryRaw'],
    };
  }

  function setup() {
    const groups = [
      { product_id: 200, _sum: { quantity: 4, total_price: D(8000) } },
      { product_id: 100, _sum: { quantity: 2, total_price: D(6000) } },
    ];
    const prisma = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      cash_register_sessions: { findMany: jest.fn().mockResolvedValue([{ id: 10 }]) },
      order_items: { groupBy: jest.fn().mockResolvedValue(groups) },
      products: {
        findMany: jest.fn().mockResolvedValue([
          { id: 100, name: 'Café', sku: 'SKU-100', product_images: [], cost_price: D(0) },
          { id: 200, name: 'Pan', sku: 'SKU-200', product_images: [], cost_price: D(0) },
        ]),
      },
      withoutScope: jest.fn(() => sessionDb()),
    };
    const sales = new SalesAnalyticsService(prisma as never, {
      get: jest.fn().mockResolvedValue(undefined),
      set: jest.fn().mockResolvedValue(undefined),
    } as never);
    return { prisma, controller: buildController({ sales }) };
  }

  type ScreenRow = Record<string, string | number | null | undefined>;

  async function screenAndFile(query: Record<string, unknown>) {
    const { prisma, controller } = setup();
    const screen = (await call(controller, 'getSalesByProduct', { ...query, page: 1, limit: 50 })) as {
      data: ScreenRow[];
    };
    const { out, res } = capture();
    await call(controller, 'exportSalesByProduct', { ...query, page: 3, limit: 1 }, res);
    const sheet = (await load(out.body!)).getWorksheet('Por Producto')!;
    return { prisma, screen: screen.data, file: cellsOf(sheet, 8), disposition: out.headers['Content-Disposition'] };
  }

  const expectedRow = (r: ScreenRow): Cell[] =>
    ['product_name', 'units_sold', 'units_returned', 'units_net', 'revenue', 'net_amount', 'average_price', 'profit_margin']
      .map((key) => r[key] ?? null);

  const sum = (rows: ScreenRow[], key: string) => rows.reduce((acc, r) => acc + Number(r[key] ?? 0), 0);

  it('without session: same rows and totals, filtered by category and channel', async () => {
    const query = { ...RANGE, category_id: 4, channel: 'pos' };
    const { prisma, screen, file, disposition } = await screenAndFile(query);

    expect(screen).toHaveLength(2);
    expect(file.slice(1, -1)).toEqual(screen.map(expectedRow));
    expect(file[file.length - 1]).toEqual(['Total', sum(screen, 'units_sold'), null, null, sum(screen, 'revenue'), null, null, null]);
    expect(disposition).toContain('sales_by_product_2026-12-01_a_2026-12-12.xlsx');
    const wheres = prisma.order_items.groupBy.mock.calls.map((args: unknown[]) => (args[0] as { where: unknown }).where);
    expect(wheres.length).toBeGreaterThan(0);
    for (const where of wheres) expect(where).toEqual(wheres[0]);
    expect(prisma.cash_register_sessions.findMany).not.toHaveBeenCalled();
  });

  it('with a cash session: same rows and totals as the screen', async () => {
    const { prisma, screen, file, disposition } = await screenAndFile({ ...RANGE, cash_session_id: 10 });

    expect(screen).toHaveLength(2);
    expect(file.slice(1, -1)).toEqual(screen.map(expectedRow));
    expect(file[file.length - 1]).toEqual([
      'Total', sum(screen, 'units_sold'), sum(screen, 'units_returned'), sum(screen, 'units_net'),
      sum(screen, 'revenue'), sum(screen, 'net_amount'), null, null,
    ]);
    // A session is not cut by the period: the name carries the download day.
    expect(disposition).toContain('sales_by_product_2026-12-20.xlsx');
    expect(prisma.order_items.groupBy).not.toHaveBeenCalled();
  });
});
