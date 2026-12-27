import { ReportCategory, ReportCategoryId, ReportDefinition, ReportType } from '../interfaces/report.interface';
import { formatCollectorMethods, formatPaymentMethods, formatPercentFromFraction, formatStockMoneyCell } from './report-formatters';
import { acquisitionChannelLabel } from '../../analytics/utils/acquisition-channel.util';

/** Etiquetas ES de los estados committed de una orden de compra. */
const PURCHASE_ORDER_STATUS_LABELS: Record<string, string> = {
  approved: 'Aprobada',
  partial: 'Recepción parcial',
  received: 'Recibida',
};

export const REPORT_CATEGORIES: ReportCategory[] = [
  { id: 'overview', label: 'Resumen', description: 'Reporte general consolidado del negocio', icon: 'layout-dashboard', color: 'var(--color-primary)' },
  { id: 'sales', label: 'Ventas', description: 'Reportes de ventas y facturación', icon: 'shopping-cart', color: 'var(--color-primary)' },
  { id: 'inventory', label: 'Inventario', description: 'Reportes de stock y movimientos', icon: 'warehouse', color: 'var(--color-warning)' },
  { id: 'products', label: 'Productos', description: 'Reportes de rendimiento y rentabilidad', icon: 'package', color: 'var(--color-accent)' },
  { id: 'customers', label: 'Clientes', description: 'Reportes de cartera y cuentas por cobrar', icon: 'users', color: 'var(--color-info)' },
  { id: 'purchases', label: 'Compras', description: 'Reportes de ordenes de compra y proveedores', icon: 'truck', color: 'var(--color-warning)' },
  { id: 'reviews', label: 'Reseñas', description: 'Reportes de reseñas y satisfacción de clientes', icon: 'star', color: 'var(--color-accent)' },
  { id: 'financial', label: 'Financiero', description: 'Reportes de gastos, perdidas y ganancias, caja y cuentas por pagar', icon: 'wallet', color: 'var(--color-destructive)' },
  { id: 'accounting', label: 'Contabilidad', description: 'Reportes contables: balance de prueba, balance general, libro mayor e impuestos', icon: 'scale', color: 'var(--color-info)' },
  { id: 'payroll', label: 'Nómina', description: 'Reportes de nómina: resumen por período, detalle por empleado y provisiones laborales', icon: 'banknote', color: 'var(--color-primary)' },
  { id: 'payments', label: 'Pagos', description: 'Reporte de pagos recibidos: método, estado, reembolsos, caja y comprobante', icon: 'credit-card', color: 'var(--color-primary)' },
  { id: 'dispatch', label: 'Despachos', description: 'Reportes de remisiones, rutas y vehículos de reparto', icon: 'truck', color: 'var(--color-warning)', panelUiKey: 'reports_dispatch' },
  // Agenda unificada F4: los reportes de hotel salieron de Hotelería. Solo
  // los ven las tiendas con la industria `hospitality` (report-industries.ts).
  { id: 'hospitality', label: 'Hotelería', description: 'Reportes del hotel: cierre del día, indicadores, ritmo de reservas, cancelaciones y Fontur', icon: 'hotel', color: 'var(--color-info)', panelUiKey: 'hospitality_reservations' },
];

export const REPORT_DEFINITIONS: ReportDefinition[] = [
  // ─── RESUMEN (1) ─────────────────────────────────────────────────────────────────

  {
    id: 'overview-summary',
    category: 'overview',
    title: 'Resumen General',
    description: 'Vista consolidada de ventas, inventario y clientes',
    detailedDescription: 'Reporte general que consolida las métricas principales del negocio: ventas totales, estado de inventario, clientes activos y indicadores clave de rendimiento.',
    icon: 'layout-dashboard',
    route: '/admin/reports/overview/overview-summary',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'mixed',
    type: 'summary' as ReportType,
    summaryLayout: {
      fields: [
        { key: 'total_income', label: 'Ingresos Totales', type: 'currency' },
        { key: 'total_expenses', label: 'Gastos Totales', type: 'currency' },
        { key: 'net_profit', label: 'Ganancia Neta', type: 'currency' },
        { key: 'total_taxes', label: 'Impuestos', type: 'currency' },
        { key: 'income_growth', label: 'Crecimiento Ingresos', type: 'percentage' },
        { key: 'net_profit_growth', label: 'Crecimiento Ganancia', type: 'percentage' },
      ],
    },
    columns: [
      { key: 'total_income', header: 'Ingresos Totales', type: 'currency' },
      { key: 'total_expenses', header: 'Gastos Totales', type: 'currency' },
      { key: 'net_profit', header: 'Ganancia Neta', type: 'currency' },
      { key: 'breakeven_ratio', header: 'Punto de Equilibrio', type: 'percentage' },
      { key: 'total_taxes', header: 'Impuestos', type: 'currency' },
      { key: 'income_growth', header: 'Crec. Ingresos', type: 'percentage' },
      { key: 'expenses_growth', header: 'Crec. Gastos', type: 'percentage' },
      { key: 'net_profit_growth', header: 'Crec. Ganancia', type: 'percentage' },
      { key: 'taxes_growth', header: 'Crec. Impuestos', type: 'percentage' },
    ],
    exportFilename: 'resumen_general',
    stats: [
      { key: 'total_income', label: 'Ingresos Totales', type: 'currency', icon: 'dollar-sign' },
      { key: 'total_expenses', label: 'Gastos Totales', type: 'currency', icon: 'trending-down' },
      { key: 'net_profit', label: 'Ganancia Neta', type: 'currency', icon: 'trending-up' },
      { key: 'total_taxes', label: 'Impuestos', type: 'currency', icon: 'percent' },
    ],
    dataEndpoint: 'store/analytics/overview/summary',
    exportEndpoint: 'store/analytics/overview/summary/export',
  },

  // ─── COMPRAS (5) ─────────────────────────────────────────────────────────────────

  {
    id: 'purchase-summary',
    category: 'purchases',
    title: 'Resumen de Compras',
    description: 'Totales de ordenes de compra y proveedores del periodo',
    detailedDescription: 'Reporte consolidado de todas las ordenes de compra realizadas, incluyendo total comprado, cantidad de ordenes, proveedores principales y comparativa con periodos anteriores.',
    icon: 'truck',
    route: '/admin/reports/purchases/purchase-summary',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'summary' as ReportType,
    summaryLayout: {
      fields: [
        { key: 'total_spent', label: 'Total Compras', type: 'currency' },
        { key: 'total_orders', label: 'Total Ordenes', type: 'number' },
        { key: 'completed_orders', label: 'Completadas', type: 'number' },
        { key: 'average_order_value', label: 'Ticket Promedio', type: 'currency' },
      ],
    },
    columns: [
      { key: 'order_number', header: 'N° Orden', type: 'text' },
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'created_by_name', header: 'Creada por', type: 'text' },
      { key: 'order_day', header: 'Fecha', type: 'text' },
      {
        key: 'status',
        header: 'Estado',
        type: 'text',
        badge: true,
        transform: (value: any) => PURCHASE_ORDER_STATUS_LABELS[value] ?? value,
        badgeConfig: {
          type: 'custom',
          colorMap: { approved: '#2563eb', partial: '#d97706', received: '#16a34a' },
          size: 'sm',
        },
      },
      { key: 'net_amount', header: 'Total sin IVA', type: 'currency', footer: 'sum' },
      { key: 'iva_amount', header: 'Total IVA', type: 'currency', footer: 'sum' },
      { key: 'total_with_iva', header: 'Total con IVA', type: 'currency', footer: 'sum' },
    ],
    exportFilename: 'resumen_compras',
    stats: [
      { key: 'total_spent', label: 'Total Compras', type: 'currency', icon: 'dollar-sign' },
      { key: 'total_orders', label: 'Ordenes', type: 'number', icon: 'file-text' },
      { key: 'completed_orders', label: 'Completadas', type: 'number', icon: 'check-circle' },
      { key: 'average_order_value', label: 'Ticket Promedio', type: 'currency', icon: 'calculator' },
    ],
    dataEndpoint: 'store/analytics/purchases/summary',
    exportEndpoint: 'store/analytics/purchases/summary/export',
  },
  {
    id: 'purchase-by-supplier',
    category: 'purchases',
    title: 'Por Proveedor',
    description: 'Desglose de compras agrupadas por proveedor',
    detailedDescription: 'Análisis detallado de las compras realizadas a cada proveedor, mostrando volumen, frecuencia y montos para evaluar relaciones comerciales.',
    icon: 'building-2',
    route: '/admin/reports/purchases/purchase-by-supplier',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    columns: [
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'order_count', header: 'Ordenes', type: 'number', footer: 'sum' },
      { key: 'total_spent', header: 'Total Comprado', type: 'currency', footer: 'sum' },
      { key: 'pending_orders', header: 'Pendientes', type: 'number' },
      { key: 'last_order_date', header: 'Última Orden', type: 'date' },
    ],
    exportFilename: 'compras_por_proveedor',
    stats: [
      { key: 'order_count', label: 'Total Ordenes', type: 'number', icon: 'file-text' },
      { key: 'total_spent', label: 'Total Comprado', type: 'currency', icon: 'dollar-sign' },
      { key: 'pending_orders', label: 'Pendientes', type: 'number', icon: 'clock' },
      { key: '_count', label: 'Proveedores', type: 'number', icon: 'building-2' },
    ],
    dataEndpoint: 'store/analytics/purchases/by-supplier',
    exportEndpoint: 'store/analytics/purchases/by-supplier/export',
  },

  {
    // QUI-547: Tendencias de compra a proveedores. Serie temporal agregada por
    // período (día, semana, mes) y proveedor, detallando número de órdenes de compra,
    // monto total comprado, ticket promedio y unidades recibidas.
    id: 'purchase-trends',
    category: 'purchases',
    title: 'Tendencias de Compra',
    description: 'Serie temporal de compras a proveedores por período',
    detailedDescription:
      'Evolución temporal de compras a proveedores por día, semana o mes: órdenes de compra emitidas, monto total comprado, ticket promedio y unidades recibidas.',
    icon: 'trending-up',
    route: '/admin/reports/purchases/purchase-trends',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'track_id',
    columns: [
      { key: 'period', header: 'Período', type: 'date' },
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'purchase_count', header: 'Nº OC', type: 'number', footer: 'sum' },
      { key: 'total_amount', header: 'Total Comprado', type: 'currency', footer: 'sum' },
      { key: 'avg_purchase', header: 'Ticket Promedio', type: 'currency', footer: 'average' },
      { key: 'items_received', header: 'Unidades Recibidas', type: 'number', footer: 'sum' },
    ],
    exportFilename: 'tendencias_compra',
    stats: [
      { key: 'total_amount', label: 'Total Comprado', type: 'currency', icon: 'dollar-sign' },
      { key: 'purchase_count', label: 'Nº Órdenes', type: 'number', icon: 'file-text' },
      { key: 'avg_purchase', label: 'Ticket Promedio', type: 'currency', icon: 'trending-up' },
      { key: 'items_received', label: 'Unidades Recibidas', type: 'number', icon: 'package' },
    ],
    dataEndpoint: 'store/analytics/purchases/trends',
    exportEndpoint: 'store/analytics/purchases/trends/export',
  },

  {
    // QUI-542: Cuentas por pagar a proveedores por edades (aging).
    // Saldo pendiente por proveedor distribuido en buckets (corriente, 1-30, 31-60, 61-90, >90 días).
    id: 'payable-aging',
    category: 'purchases',
    title: 'Cuentas por Pagar Proveedor',
    description: 'Saldo pendiente a proveedores por edades de vencimiento',
    detailedDescription:
      'Reporte de cartera a proveedores distribuida por antigüedad (corriente, 1-30, 31-60, 61-90 y más de 90 días). Permite priorizar la gestión de pagos y controlar la deuda comercial.',
    icon: 'clock',
    route: '/admin/reports/purchases/payable-aging',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'snapshot',
    type: 'list' as ReportType,
    serverPagination: true,
    trackKey: 'supplier_id',
    columns: [
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'supplier_document', header: 'Documento', type: 'text' },
      { key: 'total_paid', header: 'Total Abonado', type: 'currency', footer: 'sum' },
      { key: 'total_outstanding', header: 'Saldo Total', type: 'currency', footer: 'sum' },
      {
        key: 'due_in_days',
        header: 'Vencimiento',
        type: 'text',
        badge: true,
        badgeConfig: {
          type: 'custom',
          size: 'sm',
          colorFn: (value: any) => {
            if (value === null || value === undefined || value === '') return '#9ca3af';
            const num = Number(value);
            if (!Number.isFinite(num)) return '#9ca3af';
            if (num < 0) return '#ef4444';
            if (num === 0) return '#f97316';
            if (num <= 7) return '#f59e0b';
            return '#10b981';
          },
        },
        transform: (value: any, row?: any) => {
          const days = row?.due_in_days ?? value;
          if (days === null || days === undefined) return 'Sin fecha';
          const num = Number(days);
          if (!Number.isFinite(num)) return 'Sin fecha';
          if (num < 0) return `Vencida hace ${Math.abs(num)}d`;
          if (num === 0) return 'Vence hoy';
          return `Vence en ${num}d`;
        },
      },
      { key: 'last_payment_date', header: 'Último Pago', type: 'date' },
    ],
    exportFilename: 'cuentas_por_pagar_aging',
    stats: [
      { key: 'total_outstanding', label: 'Saldo Total', type: 'currency', icon: 'dollar-sign' },
      { key: 'current', label: 'Corriente', type: 'currency', icon: 'check-circle' },
      { key: 'days_over_90', label: 'Vencido >90d', type: 'currency', icon: 'alert-triangle' },
      { key: '_count', label: 'Proveedores', type: 'number', icon: 'building-2' },
    ],
    dataEndpoint: 'store/analytics/purchases/payable-aging',
    exportEndpoint: 'store/analytics/purchases/payable-aging/export',
  },

  {
    // QUI-684: página propia (`pages/support-documents/`) con filtros de tipo,
    // estado y proveedor y totales soporte vs ajuste. NO usa el viewer
    // genérico; el registry aporta catálogo + endpoints.
    id: 'support-documents',
    category: 'purchases',
    title: 'Documentos Soporte',
    description:
      'Documentos soporte y notas de ajuste por período, proveedor, estado y tipo.',
    detailedDescription:
      'Totales de subtotal, impuestos y total separando documentos soporte y notas de ajuste (las notas restan); los anulados y cancelados se listan pero no suman. Exporta el detalle completo a XLSX.',
    icon: 'file-text',
    route: '/admin/reports/purchases/support-documents',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'day',
    type: 'list' as ReportType,
    trackKey: 'id',
    serverPagination: true,
    columns: [
      { key: 'issue_date', header: 'Fecha emisión', type: 'date-only' },
      { key: 'type_label', header: 'Tipo', type: 'text' },
      { key: 'invoice_number', header: 'Número', type: 'text' },
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'supplier_tax_id', header: 'NIT / Documento', type: 'text' },
      { key: 'status', header: 'Estado', type: 'text' },
      { key: 'related_invoice_number', header: 'Documento original', type: 'text' },
      { key: 'subtotal_amount', header: 'Subtotal', type: 'currency' },
      { key: 'tax_amount', header: 'Impuestos', type: 'currency' },
      { key: 'withholding_amount', header: 'Retenciones', type: 'currency' },
      { key: 'total_amount', header: 'Total', type: 'currency' },
      { key: 'accepted_at', header: 'Aceptado DIAN', type: 'date' },
      { key: 'counts_label', header: 'En totales', type: 'text' },
    ],
    exportFilename: 'documentos_soporte',
    // Sin `stats`: los totales son anidados (`net.*`, `support.*`) y los pinta
    // la página propia; el visor genérico solo lee claves planas.
    dataEndpoint: 'store/analytics/support-documents',
    exportEndpoint: 'store/analytics/support-documents/export',
  },

  // ─── RESEÑAS (2) ──────────────────────────────────────────────────────────────────

  {
    id: 'reviews-summary',
    category: 'reviews',
    title: 'Resumen de Reseñas',
    description: 'Calificación promedio y distribución de reseñas',
    detailedDescription: 'Reporte consolidado de las reseñas recibidas, incluyendo calificación promedio, distribución por estrellas, productos mejor valorados y tendencias de satisfacción.',
    icon: 'star',
    route: '/admin/reports/reviews/reviews-summary',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'summary' as ReportType,
    summaryLayout: {
      fields: [
        { key: 'average_rating', label: 'Calificación Promedio', type: 'number' },
        { key: 'total_reviews', label: 'Total Reseñas', type: 'number' },
        { key: 'approved_reviews', label: 'Aprobadas', type: 'number' },
        { key: 'total_helpful_votes', label: 'Votos Útiles', type: 'number' },
      ],
    },
    columns: [
      { key: 'average_rating', header: 'Calificación Promedio', type: 'number' },
      { key: 'total_reviews', header: 'Total Reseñas', type: 'number' },
      { key: 'approved_reviews', header: 'Aprobadas', type: 'number' },
      { key: 'total_helpful_votes', header: 'Votos Útiles', type: 'number' },
    ],
    exportFilename: 'resumen_resenas',
    stats: [
      { key: 'average_rating', label: 'Calificación Promedio', type: 'number', icon: 'star' },
      { key: 'total_reviews', label: 'Total Reseñas', type: 'number', icon: 'message-square' },
      { key: 'approved_reviews', label: 'Aprobadas', type: 'number', icon: 'award' },
      { key: 'total_helpful_votes', label: 'Votos Útiles', type: 'number', icon: 'thumbs-up' },
    ],
    dataEndpoint: 'store/analytics/reviews/summary',
    exportEndpoint: 'store/analytics/reviews/export',
  },

  {
    // QUI-548: Reseñas por producto. Una fila por producto con total,
    // promedio, distribución de estrellas y conteo de verificadas.
    id: 'reviews-by-product',
    category: 'reviews',
    title: 'Reseñas por Producto',
    description: 'Calificación promedio y distribución de estrellas por producto',
    detailedDescription:
      'Detalle de reseñas agrupadas por producto: total, promedio (1 decimal), distribución 1-5 estrellas, cuántas son de compra verificada y cuántas siguen pendientes de moderación.',
    icon: 'star',
    route: '/admin/reports/reviews/reviews-by-product',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'product_id',
    columns: [
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'total_reviews', header: 'Reseñas', type: 'number', footer: 'sum' },
      { key: 'average_rating', header: 'Promedio', type: 'number' },
      { key: 'stars_5', header: '5★', type: 'number', footer: 'sum' },
      { key: 'stars_4', header: '4★', type: 'number', footer: 'sum' },
      { key: 'stars_3', header: '3★', type: 'number', footer: 'sum' },
      { key: 'stars_2', header: '2★', type: 'number', footer: 'sum' },
      { key: 'stars_1', header: '1★', type: 'number', footer: 'sum' },
      { key: 'verified_count', header: 'Verificadas', type: 'number', footer: 'sum' },
      { key: 'pending_count', header: 'Pendientes', type: 'number', footer: 'sum' },
      { key: 'last_review_date', header: 'Última Reseña', type: 'date' },
    ],
    exportFilename: 'resenas_por_producto',
    stats: [
      { key: 'total_reviews', label: 'Total Reseñas', type: 'number', icon: 'message-square' },
      {
        key: 'average_rating',
        label: 'Promedio General',
        type: 'number',
        icon: 'star',
        aggregate: 'weighted_avg',
        weightKey: 'total_reviews',
      },
      { key: 'verified_count', label: 'Verificadas', type: 'number', icon: 'check-circle' },
    ],
    dataEndpoint: 'store/analytics/reviews/by-product',
    exportEndpoint: 'store/analytics/reviews/by-product/export',
  },

  {
    // Tendencia de reseñas: una fila por periodo con productos y experiencia.
    id: 'reviews-trend',
    category: 'reviews',
    title: 'Tendencia de reseñas',
    description: 'Volumen y calificación de reseñas de productos y de experiencia de compra por periodo',
    detailedDescription:
      'Por periodo: cantidad y promedio de reseñas de productos y de reseñas de experiencia de compra. El archivo XLSX añade el detalle de experiencias y las etiquetas de reseña rápida.',
    icon: 'trending-up',
    route: '/admin/reports/reviews/reviews-trend',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'period',
    rowsPath: 'series',
    columns: [
      { key: 'period', header: 'Periodo', type: 'text' },
      { key: 'product_count', header: 'Reseñas productos', type: 'number', footer: 'sum' },
      { key: 'product_avg', header: 'Promedio productos', type: 'number' },
      { key: 'experience_count', header: 'Reseñas experiencia', type: 'number', footer: 'sum' },
      { key: 'experience_avg', header: 'Promedio experiencia', type: 'number' },
    ],
    exportFilename: 'resenas_tendencia',
    dataEndpoint: 'store/analytics/reviews/trend',
    exportEndpoint: 'store/analytics/reviews/trend/export',
  },

  // ─── VENTAS (6) ───────────────────────────────────────────────────────────────

  {
    id: 'sales-summary',
    category: 'sales',
    title: 'Resumen de Ventas',
    description: 'Totales de ventas, promedios y ticket promedio del periodo',
    detailedDescription:
      'Visualiza un resumen completo de las ventas del periodo seleccionado, incluyendo total facturado, cantidad de ordenes, ticket promedio, descuentos aplicados y comparativa con periodo anterior.',
    icon: 'bar-chart-3',
    route: '/admin/reports/sales/sales-summary',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'summary' as ReportType,
    summaryLayout: {
      fields: [
        { key: 'total_revenue', label: 'Ventas Totales', type: 'currency' },
        { key: 'total_orders', label: 'Total Pedidos', type: 'number' },
        { key: 'average_order_value', label: 'Ticket Promedio', type: 'currency' },
        { key: 'total_units_sold', label: 'Productos Vendidos', type: 'number' },
        { key: 'total_customers', label: 'Clientes Unicos', type: 'number' },
        { key: 'revenue_growth', label: 'Crecimiento Ingresos', type: 'percentage' },
        { key: 'orders_growth', label: 'Crecimiento Ordenes', type: 'percentage' },
      ],
    },
    columns: [
      { key: 'total_revenue', header: 'Ventas Totales', type: 'currency' },
      { key: 'total_orders', header: 'Total Pedidos', type: 'number' },
      { key: 'average_order_value', header: 'Ticket Promedio', type: 'currency' },
      { key: 'total_units_sold', header: 'Productos Vendidos', type: 'number' },
      { key: 'total_customers', header: 'Clientes', type: 'number' },
      { key: 'revenue_growth', header: 'Crecimiento', type: 'percentage' },
      { key: 'orders_growth', header: 'Crec. Ordenes', type: 'percentage' },
    ],
    exportFilename: 'resumen_ventas',
    stats: [
      { key: 'total_revenue', label: 'Ventas Totales', type: 'currency', icon: 'dollar-sign' },
      { key: 'total_orders', label: 'Total Pedidos', type: 'number', icon: 'shopping-cart' },
      { key: 'average_order_value', label: 'Ticket Promedio', type: 'currency', icon: 'calculator' },
      { key: 'total_units_sold', label: 'Productos Vendidos', type: 'number', icon: 'package' },
    ],
    dataEndpoint: 'store/analytics/sales/summary',
    exportEndpoint: 'store/analytics/sales/export',
  },

  {
    id: 'sales-by-product',
    category: 'sales',
    title: 'Por Producto',
    description: 'Ranking de productos vendidos con cantidades y montos',
    detailedDescription:
      'Identifica tus productos estrella con un ranking detallado por cantidad vendida e ingreso generado. Incluye margen de ganancia por producto.',
    icon: 'package-search',
    route: '/admin/reports/sales/sales-by-product',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    // QUI-1288: con Caja/Sesión hay una fila por producto y variante.
    trackKey: 'row_key',
    columns: [
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'units_sold', header: 'Cantidad Vendida', type: 'number', footer: 'sum' },
      // QUI-1288: Devuelto/Neto/Monto neto se llenan al filtrar por Caja o Sesión.
      { key: 'units_returned', header: 'Devuelto', type: 'number', footer: 'sum' },
      { key: 'units_net', header: 'Neto', type: 'number', footer: 'sum' },
      { key: 'revenue', header: 'Ingreso Total', type: 'currency', footer: 'sum' },
      { key: 'net_amount', header: 'Monto Neto', type: 'currency', footer: 'sum' },
      { key: 'average_price', header: 'Precio Promedio', type: 'currency', footer: 'average' },
      { key: 'profit_margin', header: 'Margen', type: 'percentage', footer: 'average' },
    ],
    // QUI-1288: misma cifra que «Productos vendidos» del detalle de la sesión.
    dataFilters: [
      { key: 'cash_register_id', label: 'Caja', placeholder: 'Todas', optionsSource: 'cash_registers' },
      { key: 'cash_session_id', label: 'Sesión de caja', placeholder: 'Todas', optionsSource: 'cash_sessions' },
    ],
    exportFilename: 'ventas_por_producto',
    stats: [
      { key: 'units_sold', label: 'Unidades Vendidas', type: 'number', icon: 'package' },
      { key: 'revenue', label: 'Ingreso Total', type: 'currency', icon: 'dollar-sign' },
      { key: 'average_price', label: 'Precio Promedio', type: 'currency', icon: 'calculator' },
      { key: 'profit_margin', label: 'Margen', type: 'percentage', icon: 'percent' },
    ],
    dataEndpoint: 'store/analytics/sales/by-product',
    exportEndpoint: 'store/analytics/sales/by-product/export',
  },

  {
    id: 'sales-by-category',
    category: 'sales',
    title: 'Por Categoría',
    description: 'Desglose de ventas por categoría de producto',
    detailedDescription:
      'Analiza qué categorías de productos generan más ingresos. Útil para decisiones de inventario y marketing.',
    icon: 'tags',
    route: '/admin/reports/sales/sales-by-category',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'category_id',
    columns: [
      { key: 'category_name', header: 'Categoría', type: 'text' },
      { key: 'units_sold', header: 'Unidades Vendidas', type: 'number', footer: 'sum' },
      { key: 'revenue', header: 'Total Ventas', type: 'currency', footer: 'sum' },
      { key: 'percentage_of_total', header: 'Participación', type: 'percentage' },
    ],
    exportFilename: 'ventas_por_categoria',
    stats: [
      { key: 'units_sold', label: 'Unidades Vendidas', type: 'number', icon: 'package' },
      { key: 'revenue', label: 'Total Ventas', type: 'currency', icon: 'dollar-sign' },
      { key: 'percentage_of_total', label: 'Participación', type: 'percentage', icon: 'pie-chart' },
      { key: '_count', label: 'Categorías', type: 'number', icon: 'tags' },
    ],
    dataEndpoint: 'store/analytics/sales/by-category',
    exportEndpoint: 'store/analytics/sales/by-category/export',
  },

  {
    id: 'sales-by-customer',
    category: 'sales',
    title: 'Por Cliente',
    description: 'Clientes con mayor facturación en el periodo',
    detailedDescription:
      'Descubre quienes son tus mejores clientes por volumen de compra. Incluye frecuencia de compra y ticket promedio por cliente.',
    icon: 'user-check',
    route: '/admin/reports/sales/sales-by-customer',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'customer_id',
    columns: [
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'total_spent', header: 'Total Compras', type: 'currency', footer: 'sum' },
      { key: 'total_orders', header: 'Cantidad Ordenes', type: 'number', footer: 'sum' },
      { key: 'average_order_value', header: 'Ticket Promedio', type: 'currency', footer: 'average' },
      { key: 'last_order_date', header: 'Última Compra', type: 'date' },
    ],
    exportFilename: 'ventas_por_cliente',
    stats: [
      { key: 'total_spent', label: 'Total Compras', type: 'currency', icon: 'dollar-sign' },
      { key: 'total_orders', label: 'Cantidad Ordenes', type: 'number', icon: 'shopping-cart' },
      { key: 'average_order_value', label: 'Ticket Promedio', type: 'currency', icon: 'calculator' },
      { key: '_count', label: 'Clientes', type: 'number', icon: 'users' },
    ],
    dataEndpoint: 'store/analytics/sales/by-customer',
    exportEndpoint: 'store/analytics/sales/by-customer/export',
  },

  {
    id: 'sales-by-payment',
    category: 'sales',
    title: 'Por Método de Pago',
    description: 'Distribución por efectivo, tarjeta, transferencia, etc.',
    detailedDescription:
      'Conoce cómo prefieren pagar tus clientes. Desglose por método de pago con porcentaje de participación y montos.',
    icon: 'credit-card',
    route: '/admin/reports/sales/sales-by-payment',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'payment_method',
    columns: [
      { key: 'payment_method', header: 'Método de Pago', type: 'text' },
      { key: 'display_name', header: 'Nombre', type: 'text' },
      { key: 'total_amount', header: 'Monto Total', type: 'currency', footer: 'sum' },
      { key: 'transaction_count', header: 'Transacciones', type: 'number', footer: 'sum' },
      { key: 'percentage', header: 'Participación', type: 'percentage' },
    ],
    exportFilename: 'ventas_por_medio_de_pago',
    stats: [
      { key: 'total_amount', label: 'Monto Total', type: 'currency', icon: 'dollar-sign' },
      { key: 'transaction_count', label: 'Transacciones', type: 'number', icon: 'credit-card' },
      { key: 'percentage', label: 'Participación', type: 'percentage', icon: 'pie-chart' },
      { key: '_count', label: 'Métodos', type: 'number', icon: 'wallet' },
    ],
    dataEndpoint: 'store/analytics/sales/by-payment-method',
    exportEndpoint: 'store/analytics/sales/by-payment-method/export',
  },

  {
    // QUI-549: Ventas por canal. groupBy de orders.channel con
    // COMPLETED_SALE_STATES, mostrando órdenes, ingresos y % de
    // participación por canal (POS, ecommerce, agent, whatsapp,
    // marketplace).
    id: 'sales-by-channel',
    category: 'sales',
    title: 'Por Canal',
    description: 'Distribución de ventas por canal: POS, ecommerce, agente, etc.',
    detailedDescription:
      'Conoce por dónde venden más: punto de venta, tienda online, agente IA, WhatsApp o marketplace. Distribución con conteo de órdenes, ingresos y % de participación.',
    icon: 'radio',
    route: '/admin/reports/sales/sales-by-channel',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'channel',
    columns: [
      { key: 'display_name', header: 'Canal', type: 'text' },
      { key: 'order_count', header: 'Órdenes', type: 'number', footer: 'sum' },
      { key: 'revenue', header: 'Ingresos', type: 'currency', footer: 'sum' },
      { key: 'percentage', header: '% Participación', type: 'percentage' },
    ],
    exportFilename: 'ventas_por_canal',
    stats: [
      { key: 'revenue', label: 'Ingresos Totales', type: 'currency', icon: 'dollar-sign' },
      { key: 'order_count', label: 'Órdenes Totales', type: 'number', icon: 'shopping-cart' },
    ],
    dataEndpoint: 'store/analytics/sales/by-channel',
    exportEndpoint: 'store/analytics/sales/by-channel/export',
  },

  {
    // QUI-1015: Gastos de reserva retenidos al cancelar pedidos programados.
    // Una fila por cancelación con retención (órdenes GR-*), filtrable por
    // fechas, con export a Excel.
    id: 'reservation-fees-retained',
    category: 'sales',
    title: 'Gastos de reserva retenidos',
    description: 'Dinero retenido al cancelar pedidos programados con anticipo.',
    detailedDescription:
      'Consulta cuánto dinero se retuvo como gastos de reserva al cancelar pedidos programados en el periodo: pedido cancelado, cliente, base, impuesto, total retenido, medio de pago, valor sugerido, si se ajustó, motivo, saldo a favor y valor devuelto.',
    icon: 'hand-coins',
    route: '/admin/reports/sales/reservation-fees-retained',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'order_number',
    columns: [
      { key: 'created_at', header: 'Fecha', type: 'date' },
      { key: 'order_number', header: 'Nº Gastos de reserva', type: 'text' },
      { key: 'source_order_number', header: 'Pedido cancelado', type: 'text' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'subtotal', header: 'Base', type: 'currency', footer: 'sum' },
      { key: 'tax', header: 'Impuesto', type: 'currency', footer: 'sum' },
      { key: 'total_retained', header: 'Total retenido', type: 'currency', footer: 'sum' },
      { key: 'payment_method', header: 'Medio de pago', type: 'text' },
      { key: 'suggested', header: 'Sugerido', type: 'currency' },
      { key: 'adjusted', header: 'Ajustado', type: 'text' },
      { key: 'reason', header: 'Motivo', type: 'text' },
      { key: 'store_credit', header: 'Saldo a favor', type: 'currency', footer: 'sum' },
      { key: 'refunded', header: 'Devuelto', type: 'currency', footer: 'sum' },
    ],
    exportFilename: 'gastos_de_reserva_retenidos',
    stats: [
      { key: 'total_retained', label: 'Total retenido', type: 'currency', icon: 'dollar-sign' },
      { key: '_count', label: 'Cancelaciones con retención', type: 'number', icon: 'x-circle' },
      { key: 'tax', label: 'Impuesto', type: 'currency', icon: 'file-text' },
    ],
    dataEndpoint: 'store/analytics/sales/reservation-fees',
    exportEndpoint: 'store/analytics/sales/reservation-fees/export',
  },

  {
    // QUI-551: Ventas por usuario / vendedor.
    // Muestra ventas desglosadas por vendedor con órdenes, unidades,
    // total vendido, ticket promedio y última venta.
    id: 'sales-by-user',
    category: 'sales',
    title: 'Por Vendedor',
    description:
      'Ventas desglosadas por vendedor: el dueño del código de vendedor o, si no hay, quien registró la orden',
    detailedDescription:
      'Analiza el rendimiento de tus vendedores por cantidad de pedidos, unidades vendidas, total vendido, devuelto y neto, y ticket promedio. «Devuelto» suma los reembolsos de las ventas incluidas; una orden reembolsada por completo sale del reporte y no suma ni en vendido ni en devuelto. El vendedor es el dueño del código registrado en la venta o, si no hay, quien registró la orden. Filtra por vendedor y por quién cobró. Exportable a Excel en 3 hojas: resumen, cruce por marca y cruce por proveedor.',
    icon: 'user-check',
    route: '/admin/reports/sales/sales-by-user',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'id',
    columns: [
      { key: 'user_name', header: 'Vendedor', type: 'text' },
      { key: 'user_email', header: 'Correo', type: 'text' },
      { key: 'orders_count', header: 'Órdenes', type: 'number', footer: 'sum' },
      { key: 'items_sold', header: 'Unidades Vendidas', type: 'number', footer: 'sum' },
      { key: 'grand_total', header: 'Total Vendido', type: 'currency', footer: 'sum' },
      { key: 'refunded_total', header: 'Devuelto', type: 'currency', footer: 'sum' },
      { key: 'net_total', header: 'Neto', type: 'currency', footer: 'sum' },
      { key: 'avg_order', header: 'Ticket Promedio', type: 'currency', footer: 'average' },
      { key: 'last_order_date', header: 'Última Venta', type: 'date' },
    ],
    dataFilters: [
      { key: 'seller_user_id', label: 'Vendedor', placeholder: 'Todos', optionsSource: 'staff' },
      { key: 'collected_by_user_id', label: 'Cobrado por', placeholder: 'Todos', optionsSource: 'staff' },
    ],
    exportFilename: 'ventas_por_vendedor',
    stats: [
      { key: 'grand_total', label: 'Total Vendido', type: 'currency', icon: 'dollar-sign' },
      { key: 'orders_count', label: 'Órdenes Totales', type: 'number', icon: 'shopping-cart' },
      { key: 'items_sold', label: 'Unidades Vendidas', type: 'number', icon: 'package' },
      {
        key: 'avg_order',
        label: 'Ticket Promedio',
        type: 'currency',
        icon: 'calculator',
        aggregate: 'weighted_avg',
        weightKey: 'orders_count',
      },
    ],
    dataEndpoint: 'store/analytics/sales/by-user',
    exportEndpoint: 'store/analytics/sales/by-user/export',
  },

  {
    // B10: Propinas por mesero. Lee únicamente `orders.tip_amount` /
    // `tip_waiter_id` (atribución de mesero); las cuentas divididas
    // (`order_financial_accounts.tip_amount`) no tienen mesero asociado y
    // quedan fuera a propósito para no arrastrar doble conteo.
    id: 'sales-tips-by-waiter',
    category: 'sales',
    title: 'Propinas por Mesero',
    description: 'Propinas desglosadas por el mesero asignado en cada orden',
    detailedDescription:
      'Analiza las propinas recibidas por cada mesero: órdenes con propina, total acumulado, propina promedio y fecha de la última propina registrada.',
    icon: 'hand-coins',
    route: '/admin/reports/sales/sales-tips-by-waiter',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'id',
    columns: [
      { key: 'waiter_name', header: 'Mesero', type: 'text' },
      { key: 'waiter_email', header: 'Correo', type: 'text' },
      { key: 'tipped_orders_count', header: 'Órdenes con propina', type: 'number', footer: 'sum' },
      { key: 'total_tips', header: 'Total propinas', type: 'currency', footer: 'sum' },
      { key: 'avg_tip', header: 'Propina promedio', type: 'currency', footer: 'average' },
      { key: 'last_tip_date', header: 'Última propina', type: 'date' },
    ],
    exportFilename: 'propinas_por_mesero',
    stats: [
      { key: 'total_tips', label: 'Total Propinas', type: 'currency', icon: 'dollar-sign' },
      { key: 'tipped_orders_count', label: 'Órdenes con Propina', type: 'number', icon: 'shopping-cart' },
      {
        key: 'avg_tip',
        label: 'Propina Promedio',
        type: 'currency',
        icon: 'calculator',
        aggregate: 'weighted_avg',
        weightKey: 'tipped_orders_count',
      },
    ],
    dataEndpoint: 'store/analytics/sales/tips-by-waiter',
    exportEndpoint: 'store/analytics/sales/tips-by-waiter/export',
  },

  {
    // QUI-1278: productos que no se preparan (agua, gaseosa) entregados desde
    // el KDS: quién los entregó, cuándo y desde qué estación.
    id: 'kds-deliveries',
    category: 'sales',
    title: 'Entregas por KDS',
    description: 'Productos entregados desde el KDS: quién, cuándo y desde qué estación',
    detailedDescription:
      'Lista cada producto que no se prepara y se entregó desde una estación del KDS en el periodo: fecha, pedido, producto, cantidad, estación y quién lo entregó. Exportable a Excel.',
    icon: 'package-check',
    route: '/admin/reports/sales/kds-deliveries',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'delivered_at',
    columns: [
      { key: 'delivered_at', header: 'Fecha', type: 'date' },
      { key: 'order_number', header: 'Pedido', type: 'text' },
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'quantity', header: 'Cantidad', type: 'number', footer: 'sum' },
      { key: 'kds_name', header: 'Estación', type: 'text' },
      { key: 'delivered_by_name', header: 'Entregó', type: 'text' },
    ],
    exportFilename: 'entregas_por_kds',
    dataEndpoint: 'store/analytics/kitchen/deliveries',
    exportEndpoint: 'store/analytics/kitchen/deliveries/export',
  },

  {
    id: 'sales-trends',
    category: 'sales',
    title: 'Tendencias',
    description: 'Evolución temporal de ventas (diario/semanal/mensual)',
    detailedDescription:
      'Observa como evolucionan tus ventas en el tiempo. Detecta patrones estacionales, días de mayor venta y tendencias de crecimiento.',
    icon: 'trending-up',
    route: '/admin/reports/sales/sales-trends',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    keyMapping: { period: 'date', revenue: 'total_sales', orders: 'order_count', average_order_value: 'avg_ticket' },
    trackKey: 'period',
    columns: [
      { key: 'date', header: 'Fecha', type: 'date' },
      { key: 'total_sales', header: 'Total Ventas', type: 'currency', footer: 'sum' },
      { key: 'order_count', header: 'Cantidad Ordenes', type: 'number', footer: 'sum' },
      { key: 'avg_ticket', header: 'Ticket Promedio', type: 'currency', footer: 'average' },
    ],
    exportFilename: 'tendencias_ventas',
    stats: [
      { key: 'total_sales', label: 'Total Ventas', type: 'currency', icon: 'dollar-sign' },
      { key: 'order_count', label: 'Cantidad Ordenes', type: 'number', icon: 'shopping-cart' },
      { key: 'avg_ticket', label: 'Ticket Promedio', type: 'currency', icon: 'calculator' },
      { key: '_count', label: 'Días con Ventas', type: 'number', icon: 'calendar' },
    ],
    dataEndpoint: 'store/analytics/sales/trends',
    exportEndpoint: 'store/analytics/sales/trends/export',
  },

  {
    // Vive en página propia (reusa SalesByDimensionComponent de analytics)
    // porque el visor genérico solo envía fechas y aquí hay filtro por
    // proveedor y vistas por producto/vendedor/cliente.
    id: 'sales-by-supplier',
    category: 'sales',
    title: 'Por Proveedor',
    description: 'Venta neta sin IVA por proveedor, con detalle por producto, vendedor y cliente.',
    detailedDescription:
      'Venta neta sin IVA por proveedor con detalle por producto, vendedor y cliente, clientes impactados y referencias vendidas. La venta se atribuye al proveedor asignado al producto o, si no tiene, al de su última orden de compra.',
    icon: 'truck',
    route: '/admin/reports/sales/sales-by-supplier',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    columns: [
      { key: 'dimension_name', header: 'Proveedor', type: 'text' },
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'units', header: 'Unidades', type: 'number' },
      { key: 'net_sales', header: 'Venta neta', type: 'currency' },
      { key: 'orders', header: 'Órdenes', type: 'number' },
      { key: 'customers', header: 'Clientes', type: 'number' },
    ],
    exportFilename: 'ventas_por_proveedor',
    stats: [
      { key: 'net_sales', label: 'Venta neta', type: 'currency', icon: 'dollar-sign' },
      { key: 'units', label: 'Unidades', type: 'number', icon: 'package' },
      { key: 'impacted_customers', label: 'Clientes impactados', type: 'number', icon: 'users' },
      { key: 'distinct_references', label: 'Referencias', type: 'number', icon: 'layers' },
    ],
    dataEndpoint: 'store/analytics/sales/by-dimension',
    exportEndpoint: 'store/analytics/sales/by-dimension/export',
  },

  {
    // Vive en página propia (reusa SalesByDimensionComponent de analytics)
    // porque el visor genérico solo envía fechas y aquí hay filtro por
    // marca y vistas por producto/vendedor/cliente.
    id: 'sales-by-brand',
    category: 'sales',
    title: 'Por Marca',
    description: 'Venta neta sin IVA por marca, con detalle por producto, vendedor y cliente.',
    detailedDescription:
      'Venta neta sin IVA por marca con detalle por producto, vendedor y cliente, clientes impactados y referencias vendidas.',
    icon: 'tag',
    route: '/admin/reports/sales/sales-by-brand',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    columns: [
      { key: 'dimension_name', header: 'Marca', type: 'text' },
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'units', header: 'Unidades', type: 'number' },
      { key: 'net_sales', header: 'Venta neta', type: 'currency' },
      { key: 'orders', header: 'Órdenes', type: 'number' },
      { key: 'customers', header: 'Clientes', type: 'number' },
    ],
    exportFilename: 'ventas_por_marca',
    stats: [
      { key: 'net_sales', label: 'Venta neta', type: 'currency', icon: 'dollar-sign' },
      { key: 'units', label: 'Unidades', type: 'number', icon: 'package' },
      { key: 'impacted_customers', label: 'Clientes impactados', type: 'number', icon: 'users' },
      { key: 'distinct_references', label: 'Referencias', type: 'number', icon: 'layers' },
    ],
    dataEndpoint: 'store/analytics/sales/by-dimension',
    exportEndpoint: 'store/analytics/sales/by-dimension/export',
  },

  // ─── INVENTARIO (7) ──────────────────────────────────────────────────────────

  {
    id: 'inventory-overview',
    category: 'inventory',
    title: 'Resumen de Inventario',
    description: 'Estado general del stock y alertas',
    detailedDescription: 'Vista consolidada del estado de tu inventario con alertas de stock bajo y surplus.',
    icon: 'package-search',
    route: '/admin/reports/inventory/inventory-overview',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'snapshot',
    type: 'summary' as ReportType,
    summaryLayout: {
      fields: [
        { key: 'total_stock_value', label: 'Valor en Stock', type: 'currency' },
        { key: 'total_quantity_on_hand', label: 'Unidades en Mano', type: 'number' },
        { key: 'low_stock_count', label: 'Bajo Stock', type: 'number' },
        { key: 'out_of_stock_count', label: 'Sin Stock', type: 'number' },
      ],
    },
    columns: [
      { key: 'total_stock_value', header: 'Valor en Stock', type: 'currency' },
      { key: 'total_quantity_on_hand', header: 'Unidades en Mano', type: 'number' },
      { key: 'low_stock_count', header: 'Bajo Stock', type: 'number' },
      { key: 'out_of_stock_count', header: 'Sin Stock', type: 'number' },
    ],
    exportFilename: 'resumen_inventario',
    stats: [
      { key: 'total_stock_value', label: 'Valor en Stock', type: 'currency', icon: 'dollar-sign' },
      { key: 'total_quantity_on_hand', label: 'Unidades en Mano', type: 'number', icon: 'layers' },
      { key: 'low_stock_count', label: 'Bajo Stock', type: 'number', icon: 'alert-triangle' },
      { key: 'out_of_stock_count', label: 'Sin Stock', type: 'number', icon: 'x-circle' },
    ],
    dataEndpoint: 'store/analytics/inventory/summary',
    exportEndpoint: 'store/analytics/inventory/summary/export',
  },
  {
    id: 'inventory-stock-info',
    category: 'inventory',
    title: 'Info de Stock',
    description: 'Niveles de stock por ubicación y producto',
    detailedDescription: 'Consulta niveles de inventario detallados por producto, ubicación y almacén.',
    icon: 'warehouse',
    route: '/admin/reports/inventory/inventory-stock-info',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'snapshot',
    type: 'list' as ReportType,
    trackKey: 'product_id',
    columns: [
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'quantity_on_hand', header: 'En Mano', type: 'number', footer: 'sum' },
      { key: 'quantity_available', header: 'Disponible', type: 'number', footer: 'sum' },
      // QUI-1086: mismo valor que Valoración; sin costo registrado → aviso.
      { key: 'cost_per_unit', header: 'Costo Unit.', type: 'currency', transform: formatStockMoneyCell },
      { key: 'total_value', header: 'Valor Total', type: 'currency', footer: 'sum', transform: formatStockMoneyCell },
    ],
    exportFilename: 'info_stock',
    stats: [
      { key: 'total_value', label: 'Valor Total', type: 'currency', icon: 'dollar-sign' },
      { key: 'quantity_on_hand', label: 'En Mano', type: 'number', icon: 'layers' },
      { key: 'quantity_available', label: 'Disponible', type: 'number', icon: 'check-circle' },
      { key: 'quantity_reserved', label: 'Reservado', type: 'number', icon: 'lock' },
    ],
    dataEndpoint: 'store/analytics/inventory/stock-levels',
    exportEndpoint: 'store/analytics/inventory/export',
  },

  {
    // QUI-545: Stock bajo / puntos de reorden. Reusa getLowStockAlerts del
    // service (que ya filtra qty <= reorder_point con el helper compartido)
    // y le agrega `stock_value_at_risk` para mostrar el impacto monetario de
    // reponer. QUI-1086: existencias y valor salen de la misma foto de
    // stock_levels que el Resumen y Valoración, no del catálogo.
    id: 'inventory-low-stock',
    category: 'inventory',
    title: 'Stock Bajo',
    description: 'Productos en o por debajo del punto de reorden',
    detailedDescription:
      'Productos activos con existencias (todas las bodegas de la tienda) ≤ punto de reorden, incluyendo el valor en riesgo al costo de Valoración para priorizar la reposición.',
    icon: 'alert-triangle',
    route: '/admin/reports/inventory/inventory-low-stock',
    requiresDateRange: false,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'product_id',
    dataFilters: [
      { key: 'order', label: 'Orden' },
      { key: 'category_id', label: 'Categoría', placeholder: 'Todas', optionsSource: 'categories' },
    ],
    columns: [
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'category_name', header: 'Categoría', type: 'text' },
      { key: 'stock_quantity', header: 'Stock Actual', type: 'number', footer: 'sum' },
      { key: 'min_stock_level', header: 'Stock Mínimo', type: 'number' },
      { key: 'reorder_point', header: 'Punto de Reorden', type: 'number' },
      {
        key: 'status',
        header: 'Estado',
        type: 'text',
        transform: (value: any) => {
          if (value === 'out_of_stock') return 'Agotado';
          if (value === 'low_stock') return 'Stock bajo';
          return value ?? '—';
        },
      },
      { key: 'stock_value_at_risk', header: 'Valor en Riesgo', type: 'currency', footer: 'sum', transform: formatStockMoneyCell },
    ],
    exportFilename: 'stock_bajo',
    stats: [
      { key: 'stock_quantity', label: 'Unidades en Riesgo', type: 'number', icon: 'layers' },
      { key: 'stock_value_at_risk', label: 'Valor en Riesgo', type: 'currency', icon: 'dollar-sign' },
    ],
    dataEndpoint: 'store/analytics/inventory/low-stock',
    exportEndpoint: 'store/analytics/inventory/low-stock/export',
  },

  {
    // CP-low-stock-by-supplier: operativo para el comprador. Une bajo stock
    // (ADR-1, contra `stock_levels.quantity_available` agregado) con
    // proveedor preferido (ADR-3), última OC (`PURCHASE_COMMITTED_STATES`)
    // y velocidad de rotación (`COMPLETED_SALE_STATES`). El selector de
    // proveedor con búsqueda vive en la página custom
    // `pages/inventory-low-stock-by-supplier/` (F.1), NO en el viewer
    // genérico.
    id: 'inventory-low-stock-by-supplier',
    category: 'inventory',
    title: 'Stock Bajo por Proveedor',
    description:
      'Productos con bajo stock o sin stock, agrupados por proveedor preferido, con última OC y días sin venta.',
    detailedDescription:
      'Filtra por proveedor, categoría y estado (bajo stock / sin stock). Útil para emitir un solo pedido agrupado: muestra qué hay que pedir, cuánto se va a tardar en rotar y cuándo fue la última compra.',
    icon: 'truck',
    route: '/admin/reports/inventory/inventory-low-stock-by-supplier',
    requiresDateRange: false,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'product_id',
    columns: [
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'current_stock', header: 'Stock Actual', type: 'number' },
      { key: 'min_threshold', header: 'Stock Mínimo', type: 'number' },
      {
        key: 'status',
        header: 'Estado',
        type: 'text',
        transform: (value: any) => {
          if (value === 'out_of_stock') return 'Agotado';
          if (value === 'low_stock') return 'Stock bajo';
          return value ?? '—';
        },
      },
      { key: 'last_purchase_date', header: 'Última Compra', type: 'date-only' },
      { key: 'days_without_sale', header: 'Días Sin Venta', type: 'number' },
    ],
    exportFilename: 'stock_bajo_por_proveedor',
    stats: [
      { key: 'total_low_stock', label: 'Productos Bajo Stock', type: 'number', icon: 'alert-triangle' },
      { key: 'total_value_at_risk', label: 'Valor en Riesgo', type: 'currency', icon: 'dollar-sign' },
      { key: 'products_without_supplier', label: 'Sin Proveedor', type: 'number', icon: 'package-x' },
      { key: 'avg_days_without_sale', label: 'Días Prom. Sin Venta', type: 'number', icon: 'clock' },
    ],
    dataEndpoint: 'store/analytics/inventory/low-stock-by-supplier',
    exportEndpoint: 'store/analytics/inventory/low-stock-by-supplier/export',
  },

  {
    id: 'inventory-by-supplier',
    category: 'inventory',
    title: 'Inventario por Proveedor',
    description:
      'Concentración de existencias, valorización a costo y producto principal agrupado por proveedor.',
    detailedDescription:
      'Muestra el capital invertido y las existencias en mano, reservadas y disponibles por cada proveedor comercial registrado en la tienda, permitiendo identificar la concentración de compras y el producto con mayor valor en stock.',
    icon: 'truck',
    route: '/admin/reports/inventory/inventory-by-supplier',
    requiresDateRange: false,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'supplier_id',
    columns: [
      { key: 'supplier_name', header: 'Proveedor', type: 'text' },
      { key: 'supplier_document', header: 'Documento', type: 'text' },
      { key: 'product_count', header: 'Productos', type: 'number', footer: 'sum' },
      { key: 'total_units_on_hand', header: 'En Mano', type: 'number', footer: 'sum' },
      { key: 'total_units_reserved', header: 'Reservadas', type: 'number', footer: 'sum' },
      { key: 'total_units_available', header: 'Disponibles', type: 'number', footer: 'sum' },
      { key: 'total_stock_value', header: 'Valor Stock', type: 'currency', footer: 'sum' },
      { key: 'avg_unit_cost', header: 'Costo Promedio', type: 'currency' },
      { key: 'top_product_name', header: 'Producto Principal', type: 'text' },
    ],
    exportFilename: 'inventario_por_proveedor',
    stats: [
      { key: 'product_count', label: 'Total Productos', type: 'number', icon: 'package' },
      { key: 'total_units_on_hand', label: 'Unidades en Mano', type: 'number', icon: 'boxes' },
      { key: 'total_units_available', label: 'Unidades Disponibles', type: 'number', icon: 'check-circle' },
      { key: 'total_stock_value', label: 'Valor Total Stock', type: 'currency', icon: 'dollar-sign' },
    ],
    dataEndpoint: 'store/analytics/inventory/by-supplier',
    exportEndpoint: 'store/analytics/inventory/by-supplier/export',
  },

  {
    id: 'inventory-valuation',
    category: 'inventory',
    title: 'Valoración',
    description: 'Valor total del inventario por costo y precio de venta',
    detailedDescription:
      'Calcula el valor total de tu inventario actual, tanto a precio de costo como a precio de venta. Incluye desglose por ubicación y categoría.',
    icon: 'calculator',
    route: '/admin/reports/inventory/inventory-valuation',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'snapshot',
    type: 'list' as ReportType,
    trackKey: 'location_id',
    columns: [
      { key: 'location_name', header: 'Ubicación', type: 'text' },
      { key: 'total_quantity', header: 'Cantidad Total', type: 'number', footer: 'sum' },
      { key: 'average_cost', header: 'Costo Promedio', type: 'currency', footer: 'average' },
      { key: 'total_value', header: 'Valor Total', type: 'currency', footer: 'sum' },
      { key: 'percentage_of_total', header: 'Participación', type: 'percentage' },
    ],
    exportFilename: 'valoracion_inventario',
    stats: [
      { key: 'total_quantity', label: 'Cantidad Total', type: 'number', icon: 'layers' },
      { key: 'total_value', label: 'Valor Total', type: 'currency', icon: 'dollar-sign' },
      { key: 'average_cost', label: 'Costo Promedio', type: 'currency', icon: 'calculator' },
      { key: 'total_locations', label: 'Ubicaciones', type: 'number', icon: 'map-pin' },
    ],
    dataEndpoint: 'store/analytics/inventory/valuation',
    exportEndpoint: 'store/analytics/inventory/valuation/export',
  },

  {
    id: 'inventory-movements',
    category: 'inventory',
    title: 'Movimientos',
    description: 'Entradas, salidas, ajustes y transferencias del periodo',
    detailedDescription:
      'Rastrea todos los movimientos de inventario: compras, ventas, ajustes manuales y transferencias entre ubicaciones. Ideal para auditorias.',
    icon: 'arrow-left-right',
    route: '/admin/reports/inventory/inventory-movements',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'id',
    columns: [
      { key: 'date', header: 'Fecha', type: 'date' },
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'movement_type', header: 'Tipo', type: 'text' },
      { key: 'quantity', header: 'Cantidad', type: 'number', footer: 'sum' },
      { key: 'from_location', header: 'Desde', type: 'text' },
      { key: 'to_location', header: 'Hacia', type: 'text' },
      { key: 'reason', header: 'Razón', type: 'text' },
    ],
    exportFilename: 'movimientos_inventario',
    stats: [
      { key: '_count', label: 'Total Movimientos', type: 'number', icon: 'arrow-left-right' },
      { key: 'quantity', label: 'Cantidad Total', type: 'number', icon: 'layers' },
      { key: 'product_id', label: 'Productos', type: 'number', icon: 'package' },
      { key: 'reference_id', label: 'Referencias', type: 'number', icon: 'file-text' },
    ],
    dataEndpoint: 'store/analytics/inventory/movements',
    exportEndpoint: 'store/analytics/inventory/movements/export',
  },

  {
    id: 'inventory-movement-analysis',
    category: 'inventory',
    title: 'Análisis de Movimientos',
    description: 'Resumen y tendencias de movimientos por tipo',
    detailedDescription:
      'Análisis agregado de movimientos de inventario por tipo y periodo. Identifica patrones de rotación y detecta anomalías.',
    icon: 'activity',
    route: '/admin/reports/inventory/inventory-movement-analysis',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    keyMapping: { count: 'transaction_count' },
    trackKey: 'movement_type',
    columns: [
      { key: 'movement_type', header: 'Tipo de Movimiento', type: 'text' },
      { key: 'total_quantity', header: 'Cantidad Total', type: 'number', footer: 'sum' },
      { key: 'transaction_count', header: 'Transacciones', type: 'number', footer: 'sum' },
      { key: 'percentage', header: 'Participación', type: 'percentage' },
    ],
    exportFilename: 'analisis_movimientos',
    stats: [
      { key: '_count', label: 'Tipos de Movimiento', type: 'number', icon: 'arrow-left-right' },
      { key: 'total_quantity', label: 'Cantidad Total', type: 'number', icon: 'layers' },
      { key: 'transaction_count', label: 'Transacciones', type: 'number', icon: 'list' },
      { key: 'percentage', label: 'Participación', type: 'percentage', icon: 'pie-chart' },
    ],
    dataEndpoint: 'store/analytics/inventory/movement-summary',
    exportEndpoint: 'store/analytics/inventory/movement-summary/export',
  },

  {
    id: 'inventory-ingredient-consumption',
    category: 'inventory',
    title: 'Consumo de Insumos',
    description: 'Insumos gastados y su costo consolidado por plato y receta',
    detailedDescription:
      'Vista consolidada de los insumos y materias primas consumidos en la cocina durante el período. Muestra cantidades gastadas, costo total y el desglose de qué platos o preparaciones requirieron cada insumo.',
    icon: 'utensils',
    route: '/admin/reports/inventory/inventory-ingredient-consumption',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'ingredient_id',
    columns: [
      { key: 'ingredient_name', header: 'Insumo / Ingrediente', type: 'text' },
      { key: 'dish_name', header: 'Plato / Preparación', type: 'text' },
      { key: 'dish_quantity', header: 'Cant. Platos', type: 'number', footer: 'sum' },
      { key: 'consumed_quantity', header: 'Cant. Consumida', type: 'number', footer: 'sum' },
      { key: 'unit', header: 'Unidad', type: 'text' },
      { key: 'unit_cost', header: 'Costo Unit.', type: 'currency' },
      { key: 'total_cost', header: 'Costo Total', type: 'currency', footer: 'sum' },
      { key: 'orders_count', header: 'Órdenes', type: 'number', footer: 'sum' },
    ],
    exportFilename: 'consumo_insumos',
    stats: [
      { key: 'total_cost', label: 'Costo Total Insumos', type: 'currency', icon: 'dollar-sign' },
      { key: 'total_ingredients', label: 'Insumos Utilizados', type: 'number', icon: 'package' },
      { key: 'total_dishes', label: 'Platos Preparados', type: 'number', icon: 'utensils' },
      { key: 'total_movements', label: 'Movimientos Consumo', type: 'number', icon: 'arrow-left-right' },
    ],
    dataEndpoint: 'store/analytics/inventory/ingredient-consumption',
    exportEndpoint: 'store/analytics/inventory/ingredient-consumption/export',
  },

  {
    id: 'inventory-production-by-plant',
    category: 'inventory',
    title: 'Producción por planta',
    description: 'Órdenes, cantidad y costos de producción separados por planta',
    detailedDescription:
      'Compara las plantas de la tienda en el período: órdenes producidas, cantidad producida, costo planificado de lo producido, costo real, variación y costo unitario promedio. Cada entrega cuenta en el período en que se produjo: una orden parcial reparte su producción entre los períodos de sus entregas.',
    icon: 'factory',
    route: '/admin/reports/inventory/inventory-production-by-plant',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'plant_id',
    dataFilters: [
      { key: 'plant_id', label: 'Planta', placeholder: 'Todas', optionsSource: 'plants' },
    ],
    columns: [
      { key: 'plant_name', header: 'Planta', type: 'text' },
      { key: 'orders_count', header: 'Órdenes producidas', type: 'number', footer: 'sum' },
      // Sin pie de suma: cada planta produce en sus propias unidades.
      { key: 'produced_qty', header: 'Cantidad producida', type: 'number' },
      { key: 'standard_cost', header: 'Costo planificado', type: 'currency', footer: 'sum' },
      { key: 'actual_cost', header: 'Costo real', type: 'currency', footer: 'sum' },
      { key: 'cost_variance', header: 'Variación', type: 'currency', footer: 'sum' },
      { key: 'avg_unit_cost', header: 'Costo unitario promedio', type: 'currency' },
    ],
    exportFilename: 'produccion_por_planta',
    stats: [
      { key: 'actual_cost', label: 'Costo real', type: 'currency', icon: 'dollar-sign' },
      { key: 'cost_variance', label: 'Variación de costo', type: 'currency', icon: 'trending-up' },
      { key: 'orders_count', label: 'Órdenes producidas', type: 'number', icon: 'clipboard-check' },
      { key: 'plants_count', label: 'Plantas', type: 'number', icon: 'factory' },
    ],
    dataEndpoint: 'store/manufacturing/reports/production-by-plant',
    exportEndpoint: 'store/manufacturing/reports/production-by-plant/export',
  },

  {
    id: 'inventory-consumption-by-plant',
    category: 'inventory',
    title: 'Consumo de insumos por planta',
    description: 'Insumos consumidos y su costo, por planta',
    detailedDescription:
      'Detalla qué insumos consumió cada planta en el período, con cantidad, unidad y costo. Usa las mismas entregas que el reporte de producción por planta, cada una en el período en que se produjo.',
    icon: 'factory',
    route: '/admin/reports/inventory/inventory-consumption-by-plant',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    // Clave compuesta `plant_id:product_id`: el mismo insumo sale en varias plantas.
    trackKey: 'row_key',
    dataFilters: [
      { key: 'plant_id', label: 'Planta', placeholder: 'Todas', optionsSource: 'plants' },
    ],
    columns: [
      { key: 'plant_name', header: 'Planta', type: 'text' },
      { key: 'supply_name', header: 'Insumo', type: 'text' },
      { key: 'sku', header: 'SKU', type: 'text' },
      { key: 'unit', header: 'Unidad', type: 'text' },
      // Sin pie de suma: g, kg y unidades no se suman entre sí.
      { key: 'consumed_qty', header: 'Cantidad consumida', type: 'number' },
      { key: 'total_cost', header: 'Costo', type: 'currency', footer: 'sum' },
    ],
    exportFilename: 'consumo_insumos_por_planta',
    stats: [
      { key: 'total_cost', label: 'Costo total insumos', type: 'currency', icon: 'dollar-sign' },
      { key: 'consumed_lines', label: 'Insumos', type: 'number', icon: 'package' },
      { key: 'plants_count', label: 'Plantas', type: 'number', icon: 'factory' },
    ],
    dataEndpoint: 'store/manufacturing/reports/consumption-by-plant',
    exportEndpoint: 'store/manufacturing/reports/consumption-by-plant/export',
  },

  // ─── PRODUCTOS (3) ────────────────────────────────────────────────────────────

  {
    id: 'product-performance',
    category: 'products',
    title: 'Rendimiento',
    description: 'Margen, rotación y rentabilidad por producto',
    detailedDescription:
      'Evaluación integral del rendimiento de cada producto: ventas, margen de ganancia, rotación de inventario e índice de rentabilidad.',
    icon: 'gauge',
    route: '/admin/reports/products/product-performance',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'product_id',
    columns: [
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'units_sold', header: 'Unidades Vendidas', type: 'number', footer: 'sum' },
      { key: 'revenue', header: 'Ingreso', type: 'currency', footer: 'sum' },
      { key: 'order_count', header: 'Ordenes', type: 'number', footer: 'sum' },
      { key: 'avg_units_per_order', header: 'Unid/Orden', type: 'number', footer: 'average' },
      { key: 'return_rate', header: 'Tasa Devolución', type: 'percentage' },
    ],
    exportFilename: 'rendimiento_productos',
    stats: [
      { key: 'units_sold', label: 'Unidades Vendidas', type: 'number', icon: 'package' },
      { key: 'revenue', label: 'Ingreso', type: 'currency', icon: 'dollar-sign' },
      { key: 'order_count', label: 'Ordenes', type: 'number', icon: 'shopping-cart' },
      { key: 'return_rate', label: 'Tasa Devolución', type: 'percentage', icon: 'rotate-ccw' },
    ],
    dataEndpoint: 'store/analytics/products/performance',
    exportEndpoint: 'store/analytics/products/performance/export',
  },

  {
    id: 'product-top-sellers',
    category: 'products',
    title: 'Más Vendidos',
    description: 'Top sellers por cantidad vendida y por ingreso generado',
    detailedDescription:
      'Los productos más exitosos de tu catálogo. Ranking dual: por unidades vendidas y por ingresos generados, para tomar decisiones de reabastecimiento.',
    icon: 'trophy',
    route: '/admin/reports/products/product-top-sellers',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'product_id',
    columns: [
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'units_sold', header: 'Unidades Vendidas', type: 'number', footer: 'sum' },
      { key: 'revenue', header: 'Ingreso Total', type: 'currency', footer: 'sum' },
      { key: 'average_price', header: 'Precio Promedio', type: 'currency', footer: 'average' },
      { key: 'profit_margin', header: 'Margen', type: 'percentage', footer: 'average' },
    ],
    exportFilename: 'productos_mas_vendidos',
    stats: [
      { key: 'units_sold', label: 'Unidades Vendidas', type: 'number', icon: 'trophy' },
      { key: 'revenue', label: 'Ingreso Total', type: 'currency', icon: 'dollar-sign' },
      { key: 'average_price', label: 'Precio Promedio', type: 'currency', icon: 'calculator' },
      { key: 'profit_margin', label: 'Margen', type: 'percentage', icon: 'percent' },
    ],
    dataEndpoint: 'store/analytics/products/top-sellers',
    exportEndpoint: 'store/analytics/products/top-sellers/export',
  },

  {
    id: 'product-profitability',
    category: 'products',
    title: 'Rentabilidad',
    description: 'Costo vs precio vs margen detallado de cada producto',
    detailedDescription:
      'Análisis de rentabilidad línea por línea. Compara precio de costo, precio de venta y margen real para optimizar tu catálogo de precios.',
    icon: 'percent',
    route: '/admin/reports/products/product-profitability',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'product_id',
    columns: [
      { key: 'product_name', header: 'Producto', type: 'text' },
      { key: 'revenue', header: 'Ingresos', type: 'currency', footer: 'sum' },
      { key: 'total_cost', header: 'Costo Total', type: 'currency', footer: 'sum' },
      { key: 'profit', header: 'Ganancia', type: 'currency', footer: 'sum' },
      { key: 'margin', header: 'Margen (%)', type: 'percentage', footer: 'average' },
      { key: 'units_sold', header: 'Unidades', type: 'number', footer: 'sum' },
    ],
    exportFilename: 'rentabilidad_productos',
    stats: [
      { key: 'revenue', label: 'Ingresos', type: 'currency', icon: 'dollar-sign' },
      { key: 'total_cost', label: 'Costo Total', type: 'currency', icon: 'trending-down' },
      { key: 'profit', label: 'Ganancia', type: 'currency', icon: 'trending-up' },
      { key: 'margin', label: 'Margen', type: 'percentage', icon: 'percent' },
    ],
    dataEndpoint: 'store/analytics/products/profitability',
    exportEndpoint: 'store/analytics/products/profitability/export',
  },

  // ─── CLIENTES (5) ─────────────────────────────────────────────────────────────

  {
    id: 'customer-summary',
    category: 'customers',
    title: 'Resumen de Clientes',
    description: 'Nuevos, activos, recurrentes y promedio de compra',
    detailedDescription:
      'Panorama general de tu base de clientes: cuantos son nuevos, cuantos repiten compra, y métricas clave como valor de vida del cliente y frecuencia de compra.',
    icon: 'users',
    route: '/admin/reports/customers/customer-summary',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'summary' as ReportType,
    summaryLayout: {
      fields: [
        { key: 'total_customers', label: 'Total Clientes', type: 'number' },
        { key: 'active_customers', label: 'Clientes Activos', type: 'number' },
        { key: 'new_customers', label: 'Clientes Nuevos', type: 'number' },
        { key: 'inactive_customers', label: 'Clientes Inactivos', type: 'number' },
        { key: 'average_spend', label: 'Gasto Promedio', type: 'currency' },
        { key: 'new_customers_growth', label: 'Crecimiento Nuevos', type: 'percentage' },
      ],
    },
    columns: [
      { key: 'metric', header: 'Métrica', type: 'text' },
      { key: 'value', header: 'Valor', type: 'number' },
      { key: 'change', header: 'Cambio', type: 'percentage' },
    ],
    exportFilename: 'resumen_clientes',
    stats: [
      { key: 'total_customers', label: 'Total Clientes', type: 'number', icon: 'users' },
      { key: 'active_customers', label: 'Clientes Activos', type: 'number', icon: 'user-check' },
      { key: 'new_customers', label: 'Clientes Nuevos', type: 'number', icon: 'user-plus' },
      { key: 'average_spend', label: 'Gasto Promedio', type: 'currency', icon: 'dollar-sign' },
    ],
    dataEndpoint: 'store/analytics/customers/summary',
    exportEndpoint: 'store/analytics/customers/export',
  },
  {
    id: 'customer-acquisition',
    category: 'customers',
    title: 'Adquisición',
    description: 'Nuevos clientes y canal de su primera compra',
    // QUI-627: filas = `channels` del endpoint; stats = su `summary`.
    detailedDescription:
      'Clientes nuevos por vinculación a la tienda y canal de su primera compra consumada. ' +
      'Canal de la primera compra (aproximación): no hay campo de origen del cliente. ' +
      '«Sin compra» agrupa a los vinculados en el período que aún no compran.',
    icon: 'user-plus',
    route: '/admin/reports/customers/customer-acquisition',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'channel',
    rowsPath: 'channels',
    columns: [
      {
        key: 'channel',
        header: 'Canal',
        type: 'text',
        transform: (value: string) => acquisitionChannelLabel(value),
      },
      { key: 'customers', header: 'Clientes', type: 'number', footer: 'sum' },
      { key: 'customers_percentage', header: '% clientes', type: 'percentage' },
      { key: 'orders', header: 'Órdenes', type: 'number', footer: 'sum' },
      { key: 'orders_percentage', header: '% órdenes', type: 'percentage' },
      { key: 'revenue', header: 'Ingreso', type: 'currency', footer: 'sum' },
      { key: 'revenue_percentage', header: '% ingreso', type: 'percentage' },
    ],
    exportFilename: 'adquisicion_clientes',
    stats: [
      { key: 'total_new_customers', label: 'Clientes nuevos', type: 'number', icon: 'user-plus' },
      { key: 'total_customers', label: 'Acumulado al cierre', type: 'number', icon: 'users' },
      { key: 'total_orders', label: 'Órdenes de la cohorte', type: 'number', icon: 'shopping-cart' },
      { key: 'total_revenue', label: 'Ingreso de la cohorte', type: 'currency', icon: 'dollar-sign' },
    ],
    dataEndpoint: 'store/analytics/customers/channels',
    exportEndpoint: 'store/analytics/customers/channels/export',
  },
  {
    id: 'customer-abandoned-carts',
    category: 'customers',
    title: 'Carritos Abandonados',
    description: 'Tasa de abandono y recuperación de carritos',
    detailedDescription: 'Analiza la tasa de abandono de carritos y recupera ventas potenciales.',
    icon: 'shopping-cart',
    route: '/admin/reports/customers/customer-abandoned-carts',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'summary' as ReportType,
    summaryLayout: {
      fields: [
        { key: 'total_abandoned_carts', label: 'Carritos Abandonados', type: 'number' },
        { key: 'total_abandoned_value', label: 'Valor Abandonado', type: 'currency' },
        { key: 'recovery_rate', label: 'Tasa Recuperación', type: 'percentage' },
        { key: 'recovered_value', label: 'Valor Recuperado', type: 'currency' },
      ],
    },
    columns: [
      { key: 'total_abandoned_carts', header: 'Carritos Abandonados', type: 'number' },
      { key: 'total_abandoned_value', header: 'Valor Abandonado', type: 'currency' },
      { key: 'recovery_rate', header: 'Tasa Recuperación', type: 'percentage' },
      { key: 'recovered_value', header: 'Valor Recuperado', type: 'currency' },
    ],
    exportFilename: 'carritos_abandonados',
    stats: [
      { key: 'total_abandoned_carts', label: 'Carritos Abandonados', type: 'number', icon: 'shopping-cart' },
      { key: 'total_abandoned_value', label: 'Valor Total', type: 'currency', icon: 'dollar-sign' },
      { key: 'recovery_rate', label: 'Tasa Recuperación', type: 'percentage', icon: 'rotate-ccw' },
      { key: 'recovered_value', label: 'Valor Recuperado', type: 'currency', icon: 'check-circle' },
    ],
    dataEndpoint: 'store/analytics/customers/abandoned-carts/summary',
    exportEndpoint: 'store/analytics/customers/abandoned-carts/export',
  },

  {
    // QUI-541: Top clientes por ventas. Reutiliza getTopCustomers (que ya
    // tiene groupBy sobre orders con COMPLETED_STATES) y exporta TODOS
    // los clientes con al menos una orden, no solo el top-10 que muestra
    // la pantalla. Diferencia con sales-by-customer: este vive en la
    // categoría 'customers' (análisis por cliente) y no incluye
    // ticket_promedio (eso lo calcula la vista de sales-by-customer).
    id: 'customers-top',
    category: 'customers',
    title: 'Top Clientes',
    description: 'Clientes con mayor gasto total en el período',
    detailedDescription:
      'Lista completa de clientes con al menos una orden completada en el período, ordenados por gasto total descendente. Útil para identificar clientes VIP y segmentar campañas.',
    icon: 'crown',
    route: '/admin/reports/customers/customers-top',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'id',
    columns: [
      { key: 'id', header: 'ID', type: 'number' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'email', header: 'Correo', type: 'text' },
      { key: 'total_orders', header: 'Órdenes', type: 'number', footer: 'sum' },
      { key: 'total_spent', header: 'Gasto Total', type: 'currency', footer: 'sum' },
      { key: 'last_order_date', header: 'Última Orden', type: 'date' },
    ],
    exportFilename: 'top_clientes',
    stats: [
      { key: 'total_spent', label: 'Gasto Total', type: 'currency', icon: 'dollar-sign' },
      { key: 'total_orders', label: 'Órdenes Totales', type: 'number', icon: 'shopping-cart' },
      { key: '_count', label: 'Clientes', type: 'number', icon: 'users' },
    ],
    dataEndpoint: 'store/analytics/customers/top',
    exportEndpoint: 'store/analytics/customers/top/export',
  },

  {
    // QUI-540: Cuentas por cobrar de clientes (open + partial) con
    // bucketing de antigüedad (0-30 / 31-60 / 61-90 / 90+).
    // Preview tabular paginado (type: 'list') con totales en el footer.
    id: 'customers-receivable',
    category: 'customers',
    title: 'Cuentas por Cobrar',
    description: 'Cartera abierta de clientes con bucketing de antigüedad',
    detailedDescription:
      'Listado de cuentas por cobrar pendientes o parciales con días de mora y bucketing de antigüedad (0-30, 31-60, 61-90, 90+ días). Permite priorizar la gestión de cobro.',
    icon: 'hand-coins',
    route: '/admin/reports/customers/customers-receivable',
    requiresDateRange: false,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    serverPagination: true,
    trackKey: 'id',
    columns: [
      { key: 'document_number', header: 'ID de Órdenes', type: 'text' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'due_date', header: 'Vencimiento', type: 'date' },
      { key: 'installment_info', header: 'Cuota', type: 'text' },
      { key: 'days_overdue', header: 'Días Mora', type: 'number' },
      { key: 'original_amount', header: 'Monto Original', type: 'currency', footer: 'sum' },
      { key: 'paid_amount', header: 'Pagado', type: 'currency', footer: 'sum' },
      { key: 'balance', header: 'Saldo', type: 'currency', footer: 'sum' },
      { key: 'status_label', header: 'Estado', type: 'text' },
    ],
    exportFilename: 'cuentas_por_cobrar',
    stats: [
      { key: 'balance', label: 'Saldo Total', type: 'currency', icon: 'dollar-sign' },
      { key: 'original_amount', label: 'Total Cartera', type: 'currency', icon: 'receipt' },
      { key: 'paid_amount', label: 'Total Recaudado', type: 'currency', icon: 'check-circle' },
      { key: '_count', label: 'Documentos', type: 'number', icon: 'file-text' },
    ],
    dataEndpoint: 'store/analytics/customers/receivable',
    exportEndpoint: 'store/analytics/customers/receivable/export',
  },

  // ─── CONTABILIDAD (12) ────────────────────────────────────────────────────────

  {
    id: 'trial-balance',
    category: 'accounting',
    title: 'Balance de Prueba',
    description: 'Sumas y saldos por cuenta contable',
    detailedDescription:
      'Reporte contable fundamental que muestra los débitos y créditos totales de cada cuenta. Verifica que la contabilidad esté balanceada.',
    icon: 'scale',
    route: '/admin/reports/accounting/trial-balance',
    requiresDateRange: false,
    requiresFiscalPeriod: true,
    periodMode: 'day',
    type: 'summary' as ReportType,
    summaryLayout: {
      fields: [
        { key: 'total_debit', label: 'Total Débitos', type: 'currency' },
        { key: 'total_credit', label: 'Total Créditos', type: 'currency' },
      ],
    },
    columns: [
      { key: 'account_code', header: 'Código', type: 'text' },
      { key: 'account_name', header: 'Cuenta', type: 'text' },
      { key: 'total_debit', header: 'Débito', type: 'currency', footer: 'sum' },
      { key: 'total_credit', header: 'Crédito', type: 'currency', footer: 'sum' },
      { key: 'balance', header: 'Saldo', type: 'currency', footer: 'sum' },
    ],
    exportFilename: 'balance_de_prueba',
    stats: [
      { key: 'totals_total_debit', label: 'Total Débitos', type: 'currency', icon: 'arrow-up' },
      { key: 'totals_total_credit', label: 'Total Créditos', type: 'currency', icon: 'arrow-down' },
      { key: '_count', label: 'Total Cuentas', type: 'number', icon: 'list' },
      { key: 'balance', label: 'Saldo Neto', type: 'currency', icon: 'scale' },
    ],
    dataEndpoint: 'store/accounting/reports/trial-balance',
    exportEndpoint: 'store/accounting/reports/trial-balance/export',
    // Muestra la pantalla de Contabilidad, que consulta por período fiscal.
    ownScreen: true,
    fullViewRoute: '/admin/accounting/reports/trial-balance',
  },

  {
    id: 'balance-sheet',
    category: 'accounting',
    title: 'Balance General',
    description: 'Activos, pasivos y patrimonio de la empresa',
    detailedDescription:
      'Estado de situación financiera: activos, pasivos y patrimonio neto. Fotografía de la salud financiera de tu negocio en un momento dado.',
    icon: 'landmark',
    route: '/admin/reports/accounting/balance-sheet',
    requiresDateRange: false,
    requiresFiscalPeriod: true,
    periodMode: 'day',
    type: 'nested' as ReportType,
    trackKey: 'account_code',
    columns: [
      { key: 'account_code', header: 'Código', type: 'text' },
      { key: 'account_name', header: 'Cuenta', type: 'text' },
      { key: 'balance', header: 'Monto', type: 'currency', footer: 'sum' },
    ],
    exportFilename: 'balance_general',
    stats: [
      { key: 'total_assets', label: 'Total Activos', type: 'currency', icon: 'trending-up' },
      { key: 'total_liabilities', label: 'Total Pasivos', type: 'currency', icon: 'trending-down' },
      { key: 'total_equity', label: 'Patrimonio', type: 'currency', icon: 'landmark' },
      { key: '_count', label: 'Total Cuentas', type: 'number', icon: 'list' },
    ],
    dataEndpoint: 'store/accounting/reports/balance-sheet',
    exportEndpoint: 'store/accounting/reports/balance-sheet/export',
    // Muestra la pantalla de Contabilidad, que consulta por período fiscal.
    ownScreen: true,
    fullViewRoute: '/admin/accounting/reports/balance-sheet',
  },

  {
    id: 'income-statement',
    category: 'accounting',
    title: 'Estado de Resultados',
    description: 'Ingresos menos gastos del periodo',
    detailedDescription:
      'Tu negocio genera ganancias? Este reporte muestra ingresos, costos y gastos para determinar la utilidad neta del periodo fiscal.',
    icon: 'file-bar-chart',
    route: '/admin/reports/accounting/income-statement',
    requiresDateRange: false,
    requiresFiscalPeriod: true,
    periodMode: 'day',
    type: 'nested' as ReportType,
    trackKey: 'account_code',
    columns: [
      { key: 'account_code', header: 'Código', type: 'text' },
      { key: 'account_name', header: 'Cuenta', type: 'text' },
      { key: 'balance', header: 'Monto', type: 'currency', footer: 'sum' },
    ],
    exportFilename: 'estado_de_resultados',
    stats: [
      { key: 'total_revenue', label: 'Ingresos', type: 'currency', icon: 'trending-up' },
      { key: 'total_costs', label: 'Costos', type: 'currency', icon: 'trending-down' },
      { key: 'net_income', label: 'Utilidad Neta', type: 'currency', icon: 'dollar-sign' },
      { key: '_count', label: 'Total Cuentas', type: 'number', icon: 'list' },
    ],
    dataEndpoint: 'store/accounting/reports/income-statement',
    exportEndpoint: 'store/accounting/reports/income-statement/export',
    // Muestra la pantalla de Contabilidad, que consulta por período fiscal.
    ownScreen: true,
    fullViewRoute: '/admin/accounting/reports/income-statement',
  },

  {
    id: 'general-ledger',
    category: 'accounting',
    title: 'Libro Mayor',
    description: 'Movimientos detallados por cuenta contable',
    detailedDescription:
      'Detalle completo de todos los movimientos contables por cuenta. Filtra por cuenta específica para ver cada débito y crédito registrado.',
    icon: 'book-open',
    route: '/admin/reports/accounting/general-ledger',
    requiresDateRange: false,
    requiresFiscalPeriod: true,
    periodMode: 'day',
    type: 'list' as ReportType,
    trackKey: 'entry_number',
    columns: [
      { key: 'entry_date', header: 'Fecha', type: 'date' },
      { key: 'entry_number', header: 'No. Asiento', type: 'text' },
      { key: 'entry_description', header: 'Descripción', type: 'text' },
      { key: 'debit_amount', header: 'Débito', type: 'currency', footer: 'sum' },
      { key: 'credit_amount', header: 'Crédito', type: 'currency', footer: 'sum' },
      { key: 'running_balance', header: 'Saldo', type: 'currency' },
    ],
    exportFilename: 'libro_mayor',
    stats: [
      { key: 'debit_amount', label: 'Total Débitos', type: 'currency', icon: 'arrow-up' },
      { key: 'credit_amount', label: 'Total Créditos', type: 'currency', icon: 'arrow-down' },
      { key: '_count', label: 'Total Asientos', type: 'number', icon: 'file-text' },
      { key: 'running_balance', label: 'Saldo', type: 'currency', icon: 'scale' },
    ],
    dataEndpoint: 'store/accounting/reports/general-ledger',
    exportEndpoint: 'store/accounting/reports/general-ledger/export',
    // Muestra la pantalla de Contabilidad, que consulta por período fiscal.
    ownScreen: true,
    fullViewRoute: '/admin/accounting/reports/general-ledger',
  },

  {
    // FT2 · RT4.1: libro auxiliar por cuenta y por tercero (pantalla propia,
    // pide cuenta o tercero antes de consultar).
    id: 'subsidiary-ledger',
    category: 'accounting',
    title: 'Libro Auxiliar',
    description: 'Movimientos por cuenta y por tercero con saldo inicial y final',
    detailedDescription:
      'Elige una cuenta (con sus subcuentas), un tercero por NIT o nombre, o los dos. Muestra el saldo inicial, cada movimiento con su documento origen y el saldo final según la naturaleza de la cuenta.',
    icon: 'book-open',
    route: '/admin/reports/accounting/subsidiary-ledger',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'day',
    type: 'list' as ReportType,
    trackKey: 'entry_number',
    columns: [
      { key: 'entry_date', header: 'Fecha', type: 'date' },
      { key: 'entry_number', header: 'No. Asiento', type: 'text' },
      { key: 'source', header: 'Documento origen', type: 'text' },
      { key: 'third_party_display', header: 'Tercero', type: 'text' },
      { key: 'store_name', header: 'Tienda', type: 'text' },
      { key: 'line_description', header: 'Descripción', type: 'text' },
      { key: 'debit_amount', header: 'Débito', type: 'currency', footer: 'sum' },
      { key: 'credit_amount', header: 'Crédito', type: 'currency', footer: 'sum' },
      { key: 'running_balance', header: 'Saldo', type: 'currency' },
    ],
    exportFilename: 'libro_auxiliar',
    dataEndpoint: 'store/accounting/reports/auxiliary-ledger',
    exportEndpoint: 'store/accounting/reports/auxiliary-ledger/export',
    // Sin cuenta ni tercero el endpoint responde 400: solo lo consulta su pantalla.
    ownScreen: true,
    fullViewRoute: '/admin/accounting/reports/subsidiary-ledger',
  },

  // ─── FINANCIERO (5) ───────────────────────────────────────────────────────────

  {
    id: 'tax-summary',
    category: 'financial',
    title: 'Resumen de Impuestos',
    description: 'Resumen operativo preliminar de impuestos registrados y reembolsos',
    detailedDescription:
      'Resumen operativo preliminar de impuestos registrados y reembolsos del periodo. El neto registrado no es el total a pagar a la DIAN ni una cifra lista para declarar; la elegibilidad de documentos recibidos, anticipos, arrastres o saldos a favor y otras jurisdicciones tributarias no se resuelve aquí.',
    icon: 'file-stack',
    route: '/admin/reports/financial/tax-summary',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'summary' as ReportType,
    summaryLayout: {
      fields: [
        { key: 'total_tax_collected', label: 'Impuestos Registrados', type: 'currency' },
        { key: 'total_tax_refunded', label: 'Impuestos Reembolsados', type: 'currency' },
        { key: 'net_tax', label: 'Neto Registrado (no DIAN)', type: 'currency' },
        { key: 'total_taxable_revenue', label: 'Base Registrada', type: 'currency' },
        { key: 'effective_tax_rate', label: 'Tasa Efectiva Indicativa', type: 'percentage' },
      ],
    },
    columns: [
      { key: 'tax_name', header: 'Tipo de Impuesto', type: 'text' },
      { key: 'taxable_amount', header: 'Base Registrada', type: 'currency', footer: 'sum' },
      { key: 'total_tax', header: 'Impuesto Registrado', type: 'currency', footer: 'sum' },
      { key: 'tax_rate', header: 'Tasa', type: 'percentage', transform: formatPercentFromFraction },
    ],
    exportFilename: 'resumen_impuestos',
    stats: [
      { key: 'total_tax_collected', label: 'Impuestos Registrados', type: 'currency', icon: 'dollar-sign' },
      { key: 'total_tax_refunded', label: 'Impuestos Reembolsados', type: 'currency', icon: 'rotate-ccw' },
      { key: 'net_tax', label: 'Neto Registrado (no DIAN)', type: 'currency', icon: 'calculator' },
      { key: 'effective_tax_rate', label: 'Tasa Efectiva Indicativa', type: 'percentage', icon: 'percent' },
    ],
    dataEndpoint: 'store/analytics/financial/tax-summary',
    exportEndpoint: 'store/analytics/financial/tax-summary/export',
  },

  {
    id: 'financial-refunds',
    category: 'financial',
    title: 'Reembolsos',
    description: 'Devoluciones y reembolsos procesados',
    detailedDescription: 'Controla las devoluciones y reembolsos para identificar problemas de calidad o servicio.',
    icon: 'rotate-ccw',
    route: '/admin/reports/financial/financial-refunds',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'refund_id',
    columns: [
      { key: 'order_id', header: 'Orden', type: 'text' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'amount', header: 'Monto', type: 'currency', footer: 'sum' },
      { key: 'reason', header: 'Motivo', type: 'text' },
      { key: 'status', header: 'Estado', type: 'text' },
      { key: 'created_at', header: 'Fecha', type: 'date' },
    ],
    exportFilename: 'reembolsos',
    stats: [
      { key: 'total_refunds', label: 'Total Reembolsos', type: 'currency', icon: 'dollar-sign' },
      { key: 'subtotal_refunds', label: 'Subtotal', type: 'currency', icon: 'rotate-ccw' },
      { key: 'tax_refunds', label: 'Impuestos', type: 'currency', icon: 'percent' },
      { key: 'shipping_refunds', label: 'Envíos', type: 'currency', icon: 'truck' },
    ],
    dataEndpoint: 'store/analytics/financial/refunds',
    exportEndpoint: 'store/analytics/financial/refunds/export',
  },

  {
    // QUI-543: Arqueo de caja. Listado de sesiones de caja con apertura,
    // cierre esperado vs real, y diferencia. El backend (FinancialAnalyticsService.
    // getCashSessionsForExport) ya devuelve los 12 campos en el shape canónico;
    // aquí solo se cablea el registry + ruta.
    id: 'cash-sessions',
    category: 'financial',
    title: 'Arqueo de Caja',
    description: 'Sesiones de caja con apertura, cierre esperado, real y diferencia',
    detailedDescription:
      'Detalle de cada sesión de caja: quién la abrió y cerró, monto de apertura, ventas con su desglose por método de pago, salidas de caja, cierre esperado vs real, y la diferencia (descuadre). Útil para auditar cuadres diarios y detectar fugas. El archivo incluye la hoja «Detalle por método».',
    icon: 'cash',
    route: '/admin/reports/financial/cash-sessions',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'opened_at',
    columns: [
      { key: 'opened_at', header: 'Apertura', type: 'date' },
      { key: 'closed_at', header: 'Cierre', type: 'date' },
      { key: 'register_name', header: 'Caja', type: 'text' },
      { key: 'opened_by_name', header: 'Abrió', type: 'text' },
      { key: 'closed_by_name', header: 'Cerró', type: 'text' },
      { key: 'opening_amount', header: 'Monto Apertura', type: 'currency', footer: 'sum' },
      { key: 'total_sales', header: 'Ventas', type: 'currency', footer: 'sum' },
      // QUI-543: desglose por método (misma fuente que el cierre de caja). En
      // el XLSX va en la hoja «Detalle por método».
      { key: 'payment_methods', header: 'Métodos', type: 'text', transform: formatPaymentMethods },
      // Llave `total_expenses` conservada por contrato (Vexi / registry): suma
      // los `cash_out` de la sesión, las salidas del cajón.
      { key: 'total_expenses', header: 'Salidas de caja', type: 'currency', footer: 'sum' },
      { key: 'expected_closing_amount', header: 'Cierre Esperado', type: 'currency', footer: 'sum' },
      { key: 'actual_closing_amount', header: 'Cierre Real', type: 'currency', footer: 'sum' },
      { key: 'difference', header: 'Diferencia', type: 'currency', footer: 'sum' },
      { key: 'status', header: 'Estado', type: 'text' },
    ],
    // QUI-543: preview reducido; el XLSX conserva todas las columnas.
    previewColumns: [
      'opened_at',
      'register_name',
      'opened_by_name',
      'total_sales',
      'payment_methods',
      'expected_closing_amount',
      'actual_closing_amount',
      'difference',
    ],
    // Consulta pesada (sesiones + movimientos): 5 min de caché por página/rango.
    cacheTtlMs: 5 * 60_000,
    exportFilename: 'arqueo_caja',
    stats: [
      { key: 'total_sales', label: 'Total Ventas', type: 'currency', icon: 'dollar-sign' },
      { key: 'total_expenses', label: 'Total Salidas de caja', type: 'currency', icon: 'trending-down' },
      { key: 'difference', label: 'Descuadre Total', type: 'currency', icon: 'alert-triangle' },
    ],
    dataEndpoint: 'store/analytics/financial/cash-sessions',
    exportEndpoint: 'store/analytics/financial/cash-sessions/export',
  },

  {
    // QUI-544: Resumen de gastos. Gastos agrupados por categoría en el
    // rango seleccionado, con conteo, monto total, promedio y última fecha.
    // Preview tabular paginado (type: 'list') con totales en el footer.
    id: 'expenses-summary',
    category: 'financial',
    title: 'Resumen de Gastos',
    description: 'Gastos agrupados por categoría con totales y promedios',
    detailedDescription:
      'Muestra los gastos del período agrupados por categoría, con número de gastos, monto total, promedio por gasto y la fecha del último registro. Filtra por estados reconocidos (aprobados y pagados).',
    icon: 'trending-down',
    route: '/admin/reports/financial/expenses-summary',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'day',
    type: 'list' as ReportType,
    trackKey: 'category_name',
    columns: [
      { key: 'category_name', header: 'Categoría', type: 'text' },
      { key: 'expense_count', header: 'Nº Gastos', type: 'number', footer: 'sum' },
      { key: 'total_amount', header: 'Total', type: 'currency', footer: 'sum' },
      { key: 'avg_expense', header: 'Promedio', type: 'currency', footer: 'average' },
      { key: 'last_expense_date', header: 'Último Gasto', type: 'date' },
    ],
    exportFilename: 'resumen_gastos',
    stats: [
      { key: 'total_amount', label: 'Total Gastos', type: 'currency', icon: 'dollar-sign' },
      { key: 'expense_count', label: 'Total Gastos (Nº)', type: 'number', icon: 'receipt' },
      { key: 'avg_expense', label: 'Gasto Promedio', type: 'currency', icon: 'calculator' },
      { key: '_count', label: 'Categorías', type: 'number', icon: 'tags' },
    ],
    dataEndpoint: 'store/analytics/financial/expenses',
    exportEndpoint: 'store/analytics/financial/expenses/export',
  },

  {
    id: 'profit-loss',
    category: 'financial',
    title: 'Estado de Resultados',
    description: 'Ingreso neto del negocio en el periodo',
    detailedDescription:
      'El reporte más importante para dueños de negocio: ¿cuánto ganaste realmente? Ingresos por ventas menos costos de mercancía, gastos operativos y otros gastos.',
    icon: 'trending-up',
    route: '/admin/reports/financial/profit-loss',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'mixed',
    type: 'nested' as ReportType,
    trackKey: 'account_code',
    columns: [
      { key: 'concept', header: 'Concepto', type: 'text' },
      { key: 'amount', header: 'Monto', type: 'currency', footer: 'sum' },
      { key: 'percentage', header: 'Porcentaje', type: 'percentage' },
    ],
    exportFilename: 'perdidas_y_ganancias',
    stats: [
      { key: 'gross_revenue', label: 'Ingresos Brutos', type: 'currency', icon: 'trending-up' },
      { key: 'cogs', label: 'Costo Mercancía', type: 'currency', icon: 'trending-down' },
      { key: 'net_profit', label: 'Utilidad Neta', type: 'currency', icon: 'dollar-sign' },
      { key: 'net_margin', label: 'Margen Neto', type: 'percentage', icon: 'percent' },
    ],
    dataEndpoint: 'store/analytics/financial/profit-loss',
    exportEndpoint: 'store/analytics/financial/profit-loss/export',
  },

  // ─── NÓMINA (3) ───────────────────────────────────────────────────────────────

  {
    id: 'payroll-summary',
    category: 'payroll',
    title: 'Resumen de Nómina',
    description: 'Devengados, deducciones, costos patronales y neto por período',
    detailedDescription:
      'Consolidado de las corridas de nómina del período: total devengado, deducciones, costos patronales, pago neto y número de empleados por período liquidado.',
    icon: 'banknote',
    route: '/admin/reports/payroll/payroll-summary',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'day',
    type: 'list' as ReportType,
    trackKey: 'payroll_number',
    columns: [
      { key: 'period', header: 'Período', type: 'text' },
      { key: 'payroll_number', header: 'No. Nómina', type: 'text' },
      { key: 'status_label', header: 'Estado', type: 'text' },
      { key: 'frequency_label', header: 'Frecuencia', type: 'text' },
      { key: 'payment_date', header: 'Fecha de pago', type: 'text' },
      { key: 'employee_count', header: 'Empleados', type: 'number', footer: 'sum' },
      { key: 'total_earnings', header: 'Devengado', type: 'currency', footer: 'sum' },
      { key: 'total_deductions', header: 'Deducciones', type: 'currency', footer: 'sum' },
      { key: 'employer_costs', header: 'Costos Patronales', type: 'currency', footer: 'sum' },
      { key: 'net_pay', header: 'Neto', type: 'currency', footer: 'sum' },
    ],
    exportFilename: 'resumen_nomina',
    stats: [
      { key: 'total_earnings', label: 'Total Devengado', type: 'currency', icon: 'banknote' },
      { key: 'total_deductions', label: 'Total Deducciones', type: 'currency', icon: 'trending-down' },
      { key: 'employer_costs', label: 'Costos Patronales', type: 'currency', icon: 'coins' },
      { key: 'net_pay', label: 'Total Neto', type: 'currency', icon: 'dollar-sign' },
    ],
    dataEndpoint: 'store/reports/payroll/summary',
    exportEndpoint: 'store/reports/payroll/summary/export',
    pdfEndpoint: 'store/reports/payroll/summary/export-pdf',
    defaultRangeMonthsBack: 1,
    rowAction: {
      label: 'Ver nómina',
      icon: 'eye',
      route: '/admin/payroll/runs',
      idKey: 'run_id',
      queryParam: 'run',
    },
  },

  {
    id: 'payroll-by-employee',
    category: 'payroll',
    title: 'Nómina por Empleado',
    description: 'Detalle de devengados, deducciones y neto por empleado',
    detailedDescription:
      'Desglose por empleado de la nómina liquidada en el período: salario base, días trabajados, devengados, deducciones y pago neto.',
    icon: 'users',
    route: '/admin/reports/payroll/payroll-by-employee',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'day',
    type: 'list' as ReportType,
    trackKey: 'employee_name',
    columns: [
      { key: 'employee_name', header: 'Empleado', type: 'text' },
      { key: 'position', header: 'Cargo', type: 'text' },
      { key: 'department', header: 'Departamento', type: 'text' },
      { key: 'payroll_period', header: 'Período', type: 'text' },
      { key: 'worked_days', header: 'Días trabajados', type: 'number' },
      { key: 'base_salary', header: 'Salario Base', type: 'currency' },
      { key: 'earnings', header: 'Devengado', type: 'currency', footer: 'sum' },
      { key: 'deductions', header: 'Deducciones', type: 'currency', footer: 'sum' },
      { key: 'net_pay', header: 'Neto', type: 'currency', footer: 'sum' },
    ],
    exportFilename: 'nomina_por_empleado',
    stats: [
      { key: 'earnings', label: 'Total Devengado', type: 'currency', icon: 'banknote' },
      { key: 'deductions', label: 'Total Deducciones', type: 'currency', icon: 'trending-down' },
      { key: 'net_pay', label: 'Total Neto', type: 'currency', icon: 'dollar-sign' },
      { key: '_count', label: 'Registros', type: 'number', icon: 'users' },
    ],
    dataEndpoint: 'store/reports/payroll/by-employee',
    exportEndpoint: 'store/reports/payroll/by-employee/export',
    pdfEndpoint: 'store/reports/payroll/by-employee/export-pdf',
    defaultRangeMonthsBack: 1,
  },

  {
    id: 'payroll-provisions',
    category: 'payroll',
    title: 'Provisiones Laborales',
    description: 'Cesantías, intereses, primas y vacaciones acumuladas',
    detailedDescription:
      'Provisiones laborales acumuladas por empleado activo: cesantías, intereses a las cesantías, prima de servicios y vacaciones, con el total provisionado.',
    icon: 'piggy-bank',
    route: '/admin/reports/payroll/payroll-provisions',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'day',
    type: 'list' as ReportType,
    trackKey: 'employee_name',
    columns: [
      { key: 'employee_name', header: 'Empleado', type: 'text' },
      { key: 'base_salary', header: 'Salario Base', type: 'currency' },
      { key: 'severance', header: 'Cesantías', type: 'currency', footer: 'sum' },
      { key: 'severance_interest', header: 'Int. Cesantías', type: 'currency', footer: 'sum' },
      { key: 'bonus', header: 'Prima', type: 'currency', footer: 'sum' },
      { key: 'vacation', header: 'Vacaciones', type: 'currency', footer: 'sum' },
      { key: 'total_provisions', header: 'Total Provisiones', type: 'currency', footer: 'sum' },
    ],
    exportFilename: 'provisiones_laborales',
    stats: [
      { key: 'severance', label: 'Cesantías', type: 'currency', icon: 'piggy-bank' },
      { key: 'bonus', label: 'Prima', type: 'currency', icon: 'coins' },
      { key: 'vacation', label: 'Vacaciones', type: 'currency', icon: 'calendar' },
      { key: 'total_provisions', label: 'Total Provisiones', type: 'currency', icon: 'dollar-sign' },
    ],
    dataEndpoint: 'store/reports/payroll/provisions',
    exportEndpoint: 'store/reports/payroll/provisions/export',
    pdfEndpoint: 'store/reports/payroll/provisions/export-pdf',
    defaultRangeMonthsBack: 1,
  },

  // ─── DESPACHOS (3) ──────────────────────────────────────────────────────────
  // CP-despachos-reportes C.1 (FB-01..FB-04, ADR-03): la categoría consume los
  // endpoints /store/analytics/dispatch/* vía report-viewer + el effect único
  // exportReport$. Sin CSV/XLSX en cliente: el export descarga el blob del
  // backend. Reutiliza report-viewer y filtros de fecha; solo señales zoneless.

  {
    // FB-01/FB-02: una línea por dispatch_note (ADR-02); portador resuelto por
    // cascada ADR-01. portador_nombre va PRIMERO para que siempre sea visible:
    // cardConfig deriva el título de la primera columna text y el viewer la
    // muestra tanto en tabla como en tarjeta móvil.
    id: 'dispatch-remisiones',
    category: 'dispatch',
    title: 'Remisiones',
    description: 'Órdenes remitidas con portador, ruta y vehículo del período',
    detailedDescription:
      'Una línea por remisión despachada: quién la llevó (portador por cascada ADR-01), tipo de portador, placa del vehículo, número de ruta y si fue reasignada. Útil para auditar entregas y conciliar el total despachado.',
    icon: 'file-text',
    route: '/admin/reports/dispatch/dispatch-remisiones',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'id',
    columns: [
      { key: 'portador_nombre', header: 'Portador', type: 'text' },
      { key: 'portador_tipo', header: 'Tipo Portador', type: 'text' },
      { key: 'placa_vehiculo', header: 'Placa', type: 'text' },
      { key: 'numero_ruta', header: 'Ruta', type: 'text' },
      { key: 'reasignada', header: 'Reasignada', type: 'text' },
      { key: 'dispatch_number', header: 'Remisión', type: 'text' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'emission_date', header: 'Fecha Emisión', type: 'date' },
      { key: 'grand_total', header: 'Total', type: 'currency', footer: 'sum' },
      { key: 'metodo_pago', header: 'Método de Pago', type: 'text' },
    ],
    exportFilename: 'remisiones_despacho',
    stats: [
      { key: '_count', label: 'Total Remisiones', type: 'number', icon: 'file-text' },
      { key: 'grand_total', label: 'Total Despachado', type: 'currency', icon: 'dollar-sign' },
    ],
    dataEndpoint: 'store/analytics/dispatch/remisiones',
    exportEndpoint: 'store/analytics/dispatch/remisiones/export',
  },

  {
    // FB-03: una línea por dispatch_route; cash_variance se MUESTRA, nunca se
    // recalcula (B.2). Montos de despacho, no de P&L: no tratarlos como ingreso.
    id: 'dispatch-planillas',
    category: 'dispatch',
    title: 'Rutas',
    description: 'Rutas con conductor, vehículo, paradas y varianza de caja',
    detailedDescription:
      'Una línea por ruta: conductor, placa, paradas, total por recaudar vs recaudado, efectivo declarado y diferencia de caja. Útil para liquidar rutas y detectar descuadres.',
    icon: 'clipboard-list',
    route: '/admin/reports/dispatch/dispatch-rutas',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'route_number',
    columns: [
      { key: 'route_number', header: 'Ruta', type: 'text' },
      { key: 'planned_date', header: 'Fecha', type: 'date' },
      { key: 'status', header: 'Estado', type: 'text' },
      { key: 'conductor_nombre', header: 'Conductor', type: 'text' },
      { key: 'placa_vehiculo', header: 'Placa', type: 'text' },
      { key: 'paradas_total', header: 'Paradas', type: 'number', footer: 'sum' },
      { key: 'total_to_collect', header: 'Por Recaudar', type: 'currency', footer: 'sum' },
      { key: 'total_collected', header: 'Recaudado', type: 'currency', footer: 'sum' },
      { key: 'declared_cash', header: 'Efectivo Declarado', type: 'currency', footer: 'sum' },
      { key: 'cash_variance', header: 'Diferencia', type: 'currency', footer: 'sum' },
    ],
    exportFilename: 'rutas_despacho',
    stats: [
      { key: 'total_collected', label: 'Total Recaudado', type: 'currency', icon: 'dollar-sign' },
      { key: 'cash_variance', label: 'Diferencia Total', type: 'currency', icon: 'alert-triangle' },
      { key: '_count', label: 'Rutas', type: 'number', icon: 'clipboard-list' },
    ],
    dataEndpoint: 'store/analytics/dispatch/planillas',
    exportEndpoint: 'store/analytics/dispatch/planillas/export',
  },

  {
    // FB-04: una línea por vehículo con uso agregado (rutas activas/cerradas).
    id: 'dispatch-vehiculos',
    category: 'dispatch',
    title: 'Vehículos',
    description: 'Uso de vehículos: rutas activas, cerradas y conductor principal',
    detailedDescription:
      'Un renglón por vehículo con su conductor principal y el conteo de rutas activas y cerradas del período. Útil para medir la utilización de la flota.',
    icon: 'truck',
    route: '/admin/reports/dispatch/dispatch-vehiculos',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    periodMode: 'snapshot',
    type: 'list' as ReportType,
    trackKey: 'plate',
    columns: [
      { key: 'plate', header: 'Placa', type: 'text' },
      { key: 'type', header: 'Tipo', type: 'text' },
      { key: 'conductor_principal', header: 'Conductor Principal', type: 'text' },
      { key: 'rutas_activas', header: 'Rutas Activas', type: 'number', footer: 'sum' },
      { key: 'rutas_cerradas', header: 'Rutas Cerradas', type: 'number', footer: 'sum' },
      { key: 'rutas_total', header: 'Total Rutas', type: 'number', footer: 'sum' },
      { key: 'is_active', header: 'Activo', type: 'text' },
    ],
    exportFilename: 'vehiculos_despacho',
    stats: [
      { key: 'rutas_total', label: 'Total Rutas', type: 'number', icon: 'truck' },
      { key: 'rutas_activas', label: 'Rutas Activas', type: 'number', icon: 'navigation' },
      { key: '_count', label: 'Vehículos', type: 'number', icon: 'clipboard-list' },
    ],
    dataEndpoint: 'store/analytics/dispatch/vehiculos',
    exportEndpoint: 'store/analytics/dispatch/vehiculos/export',
  },
  // ─── PAGOS (1) ───────────────────────────────────────────────────────────────────

  {
    // Página propia (`pages/payments/`): columnas ricas, filtros multi-select
    // fijables y paginación de servidor. NO usa el viewer genérico; el registry
    // aporta catálogo + endpoints.
    id: 'payments-list',
    category: 'payments',
    title: 'Pagos',
    description:
      'Listado de pagos recibidos con orden, cliente, método, estado, reembolsos, caja y comprobante.',
    detailedDescription:
      'Filtra por período, estado y método de pago; busca por orden, cliente o referencia; fija tus filtros por tienda y exporta el detalle completo a XLSX.',
    icon: 'credit-card',
    route: '/admin/reports/payments/payments-list',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'id',
    serverPagination: true,
    columns: [
      { key: 'effective_date', header: 'Fecha de pago', type: 'date' },
      { key: 'order_number', header: '# Orden', type: 'text' },
      { key: 'customer_name', header: 'Cliente', type: 'text' },
      { key: 'customer_document', header: 'Documento', type: 'text' },
      { key: 'payment_method', header: 'Método', type: 'text' },
      { key: 'state', header: 'Estado', type: 'text' },
      { key: 'amount', header: 'Monto', type: 'currency', footer: 'sum' },
      { key: 'refunded_amount', header: 'Reembolsado', type: 'currency', footer: 'sum' },
      { key: 'net_amount', header: 'Neto', type: 'currency', footer: 'sum' },
      { key: 'reference', header: 'Referencia', type: 'text' },
      { key: 'register_name', header: 'Caja', type: 'text' },
      { key: 'bank_account', header: 'Cuenta bancaria', type: 'text' },
      { key: 'has_receipt', header: 'Comprobante', type: 'text' },
    ],
    exportFilename: 'reporte_pagos',
    stats: [
      { key: 'total_collected', label: 'Recaudado', type: 'currency', icon: 'wallet' },
      { key: 'payments_count', label: '# Pagos', type: 'number', icon: 'credit-card' },
      { key: 'average_payment', label: 'Ticket promedio', type: 'currency', icon: 'receipt' },
      { key: 'total_refunded', label: 'Reembolsado', type: 'currency', icon: 'undo-2' },
    ],
    dataEndpoint: 'store/analytics/payments',
    exportEndpoint: 'store/analytics/payments/export',
  },

  {
    // QUI-1284: cobros agrupados por quien recibió el pago. La API no pagina.
    id: 'payments-by-collector',
    category: 'payments',
    title: 'Cobros por usuario',
    description: 'Cuánto cobró cada persona y por qué métodos de pago',
    detailedDescription:
      'Muestra, por cada persona que recibió pagos, cuántos pagos cobró, el total cobrado y el desglose por método. Los pagos en línea y los que no tienen registro aparecen en filas aparte. Filtra por vendedor y por quién cobró.',
    icon: 'user-check',
    route: '/admin/reports/payments/payments-by-collector',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'id',
    columns: [
      { key: 'collector_name', header: 'Cobrado por', type: 'text' },
      { key: 'payments_count', header: 'Pagos', type: 'number', footer: 'sum' },
      { key: 'total_collected', header: 'Total cobrado', type: 'currency', footer: 'sum' },
      // Los montos de by_method vienen en `collected_amount`, no en `total`.
      { key: 'by_method', header: 'Métodos', type: 'text', transform: formatCollectorMethods },
    ],
    dataFilters: [
      { key: 'seller_user_id', label: 'Vendedor', placeholder: 'Todos', optionsSource: 'staff' },
      { key: 'collected_by_user_id', label: 'Cobrado por', placeholder: 'Todos', optionsSource: 'staff' },
    ],
    exportFilename: 'cobros_por_usuario',
    stats: [
      { key: 'total_collected', label: 'Total cobrado', type: 'currency', icon: 'wallet' },
      { key: 'payments_count', label: 'Pagos', type: 'number', icon: 'credit-card' },
    ],
    dataEndpoint: 'store/analytics/payments/by-collector',
    exportEndpoint: 'store/analytics/payments/by-collector/export',
  },

  {
    // QUI-1284: una fila por pago con la orden, el vendedor y quién cobró.
    id: 'payments-sales-detail',
    category: 'payments',
    title: 'Detalle de ventas y cobros',
    description: 'Cada cobro con su orden, el vendedor, quién cobró, la caja y el método',
    detailedDescription:
      'Lista cada pago recibido con el número de orden, la fecha, el vendedor, quién lo cobró, la caja y el método de pago. Filtra por vendedor y por quién cobró; el archivo trae el rango completo.',
    icon: 'receipt',
    route: '/admin/reports/payments/payments-sales-detail',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    type: 'list' as ReportType,
    trackKey: 'id',
    serverPagination: true,
    columns: [
      { key: 'order_number', header: '# Orden', type: 'text' },
      { key: 'effective_date', header: 'Fecha', type: 'date' },
      { key: 'seller_name', header: 'Vendedor', type: 'text' },
      { key: 'collector_name', header: 'Cobrado por', type: 'text' },
      { key: 'register_name', header: 'Caja', type: 'text' },
      { key: 'method_name', header: 'Método de pago', type: 'text' },
      { key: 'amount', header: 'Monto', type: 'currency', footer: 'sum' },
    ],
    dataFilters: [
      { key: 'seller_user_id', label: 'Vendedor', placeholder: 'Todos', optionsSource: 'staff' },
      { key: 'collected_by_user_id', label: 'Cobrado por', placeholder: 'Todos', optionsSource: 'staff' },
    ],
    exportFilename: 'detalle_ventas_cobros',
    dataEndpoint: 'store/analytics/payments/detail',
    exportEndpoint: 'store/analytics/payments/detail/export',
  },

  // ─── HOTELERÍA (5) ───────────────────────────────────────────────────────────────
  // Páginas propias de Hotelería montadas dentro de Reportes (agenda unificada
  // F4). Cada página trae sus propios filtros, exportación y "Actualizar" en su
  // menú de opciones, así que la definición solo alimenta catálogo y pestañas:
  // sin columnas ni `exportEndpoint` (el visor genérico no las usa).

  {
    id: 'hotel-night-audit',
    category: 'hospitality',
    title: 'Cierre del día',
    description: 'Noches cargadas, no presentados, llegadas pendientes y descuadre del día hotelero',
    detailedDescription:
      'Revisa el día hotelero y ciérralo: se cargan las noches, las llegadas pendientes pasan a no presentadas y la fecha queda congelada hasta que un gerente la reabra con un motivo.',
    icon: 'moon',
    route: '/admin/reports/hospitality/hotel-night-audit',
    requiresDateRange: false,
    requiresFiscalPeriod: false,
    columns: [],
    exportFilename: 'cierre_del_dia',
    dataEndpoint: 'store/hospitality/night-audit',
  },
  {
    id: 'hotel-performance',
    category: 'hospitality',
    title: 'Indicadores',
    description: 'Ocupación, ADR y RevPAR por día o por mes',
    detailedDescription:
      'Ocupación, tarifa promedio (ADR) e ingreso por habitación disponible (RevPAR) por día hotelero o por mes, con gráfica de tendencia. Los días cerrados usan la foto congelada del cierre.',
    icon: 'chart-line',
    route: '/admin/reports/hospitality/hotel-performance',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    columns: [],
    exportFilename: 'indicadores_hotel',
    dataEndpoint: 'store/hospitality/reports/performance',
  },
  {
    id: 'hotel-pickup',
    category: 'hospitality',
    title: 'Ritmo de reservas',
    description: 'Noches reservadas a futuro, reservas recientes y ocupación proyectada',
    detailedDescription:
      'Para cada fecha de estadía futura: noches ya reservadas, cuántas entraron en los últimos 7 y 30 días y la ocupación proyectada, para decidir si subir o bajar la tarifa.',
    icon: 'calendar-clock',
    route: '/admin/reports/hospitality/hotel-pickup',
    requiresDateRange: false,
    requiresFiscalPeriod: false,
    columns: [],
    exportFilename: 'ritmo_de_reservas',
    dataEndpoint: 'store/hospitality/reports/pickup',
  },
  {
    id: 'hotel-cancellations',
    category: 'hospitality',
    title: 'Cancelaciones y no presentados',
    description: 'Reservas perdidas por canal, con valor de la estadía y penalidad',
    detailedDescription:
      'Reservas canceladas y no presentadas del período por canal, con el valor de la estadía y la penalidad de la política, para detectar fugas. Cada fila abre su reserva.',
    icon: 'calendar-x',
    route: '/admin/reports/hospitality/hotel-cancellations',
    requiresDateRange: true,
    requiresFiscalPeriod: false,
    columns: [],
    exportFilename: 'cancelaciones_hotel',
    dataEndpoint: 'store/hospitality/reports/cancellations',
  },
  {
    id: 'hotel-fontur',
    category: 'hospitality',
    title: 'Fontur',
    description: 'Ingresos de alojamiento del trimestre y contribución estimada a Fontur',
    detailedDescription:
      'Ingresos facturados de las estadías del trimestre por línea (tipo de habitación u otros cargos) y la contribución estimada a la tarifa de la tienda. Es informativo: no bloquea la operación.',
    icon: 'landmark',
    route: '/admin/reports/hospitality/hotel-fontur',
    requiresDateRange: false,
    requiresFiscalPeriod: false,
    columns: [],
    exportFilename: 'fontur',
    dataEndpoint: 'store/hospitality/reports/fontur',
  },
];

// ─── HELPERS ──────────────────────────────────────────────────────────────────

export function getReportById(id: string): ReportDefinition | undefined {
  return REPORT_DEFINITIONS.find((report) => report.id === id);
}

export function getReportsByCategory(categoryId: ReportCategoryId): ReportDefinition[] {
  return REPORT_DEFINITIONS.filter((report) => report.category === categoryId);
}

export function getCategoryById(id: ReportCategoryId): ReportCategory | undefined {
  return REPORT_CATEGORIES.find((category) => category.id === id);
}

export function getDefaultReportForCategory(categoryId: ReportCategoryId): ReportDefinition | undefined {
  return getReportsByCategory(categoryId)[0];
}
