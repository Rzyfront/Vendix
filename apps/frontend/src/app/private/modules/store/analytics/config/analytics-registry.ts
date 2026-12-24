/**
 * Analytics Registry - Central configuration for all analytics views and categories.
 *
 * Single source of truth for:
 * - Sidebar tabs per module
 * - Analytics catalog in the Overview page
 * - Breadcrumb generation
 * - Panel UI visibility mapping
 *
 * To add a new analytics view:
 * 1. Add entry to ANALYTICS_VIEWS array
 * 2. Add child route in analytics.routes.ts
 * 3. No other files need modification
 */

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export type AnalyticsCategoryId =
  | 'overview'
  | 'sales'
  | 'inventory'
  | 'products'
  | 'purchases'
  | 'customers'
  | 'reviews'
  | 'financial'
  | 'dispatch'
  | 'payments';

export interface AnalyticsCategory {
  id: AnalyticsCategoryId;
  label: string;
  description: string;
  icon: string;
  color: string;
  /** Opcional: la categoría Pagos no tiene clave de panel_ui propia (no se filtra por módulo). */
  panelUiKey?: string;
}

export interface AnalyticsView {
  key: string;
  title: string;
  description: string;
  detailedDescription?: string;
  route: string;
  category: AnalyticsCategoryId;
  icon: string;
  comingSoon?: boolean;
}

// ─────────────────────────────────────────────
// Categories (10 total)
// ─────────────────────────────────────────────

export const ANALYTICS_CATEGORIES: AnalyticsCategory[] = [
  {
    id: 'overview',
    label: 'Resumen',
    description: 'Vista general del negocio',
    icon: 'layout-dashboard',
    color: 'var(--color-primary)',
    panelUiKey: 'analytics_overview',
  },
  {
    id: 'sales',
    label: 'Ventas',
    description: 'Análisis de ingresos y tendencias',
    icon: 'trending-up',
    color: 'var(--color-success)',
    panelUiKey: 'analytics_sales',
  },
  {
    id: 'inventory',
    label: 'Inventario',
    description: 'Stock, movimientos y valoración',
    icon: 'package',
    color: 'var(--color-warning)',
    panelUiKey: 'analytics_inventory',
  },
  {
    id: 'products',
    label: 'Productos',
    description: 'Rendimiento y rentabilidad',
    icon: 'box',
    color: 'var(--color-info)',
    panelUiKey: 'analytics_products',
  },
  {
    id: 'purchases',
    label: 'Compras',
    description: 'Ordenes de compra y proveedores',
    icon: 'shopping-cart',
    color: 'var(--color-secondary)',
    panelUiKey: 'analytics_purchases',
  },
  {
    id: 'customers',
    label: 'Clientes',
    description: 'Adquisición y comportamiento',
    icon: 'users',
    color: '#8b5cf6',
    panelUiKey: 'analytics_customers',
  },
  {
    id: 'reviews',
    label: 'Reseñas',
    description: 'Opiniones y valoraciones',
    icon: 'message-square',
    color: '#ec4899',
    panelUiKey: 'analytics_reviews',
  },
  {
    id: 'financial',
    label: 'Financiero',
    description: 'Estado de resultados e impuestos',
    icon: 'landmark',
    color: 'var(--color-text-primary)',
    panelUiKey: 'analytics_financial',
  },
  {
    id: 'dispatch',
    label: 'Despachos',
    description: 'Cumplimiento de entrega, portadores y recaudo de rutas',
    icon: 'truck',
    color: 'var(--color-warning)',
    panelUiKey: 'analytics_dispatch',
  },
  {
    id: 'payments',
    label: 'Pagos',
    description: 'Recaudo, estados y participación por método de pago',
    icon: 'credit-card',
    color: 'var(--color-success)',
  },
];

// ─────────────────────────────────────────────
// Views (35 total)
// ─────────────────────────────────────────────

export const ANALYTICS_VIEWS: AnalyticsView[] = [
  // Overview (1)
  {
    key: 'overview_summary',
    title: 'Resumen General',
    description: 'Métricas clave del negocio en un solo vistazo',
    detailedDescription: 'Visualiza los indicadores más importantes de tu negocio: ingresos, gastos, impuestos y ganancia neta.',
    route: '/admin/analytics/overview',
    category: 'overview',
    icon: 'layout-dashboard',
  },

  // Sales (6)
  {
    key: 'sales_summary',
    title: 'Resumen de Ventas',
    description: 'Ingresos totales, comparativas y KPIs principales',
    detailedDescription: 'Analiza el rendimiento de ventas con métricas de evolución, comparativas por periodo y participación.',
    route: '/admin/analytics/sales/summary',
    category: 'sales',
    icon: 'bar-chart-3',
  },
  {
    key: 'sales_by_product',
    title: 'Por Producto',
    description: 'Ranking de productos más vendidos y su contribución',
    detailedDescription: 'Descubre qué productos están generando más ingresos y cuál es su participación en las ventas totales.',
    route: '/admin/analytics/sales/by-product',
    category: 'sales',
    icon: 'package',
  },
  {
    key: 'sales_by_category',
    title: 'Por Categoría',
    description: 'Distribución de ventas por categoría de producto',
    detailedDescription: 'Compara el rendimiento de ventas entre categorías para identificar oportunidades de crecimiento.',
    route: '/admin/analytics/sales/by-category',
    category: 'sales',
    icon: 'tags',
  },
  {
    key: 'sales_trends',
    title: 'Tendencias',
    description: 'Evolución temporal de ventas con análisis de patrones',
    detailedDescription: 'Identifica patrones estacionales y tendencias para planificar inventario y estrategias comerciales.',
    route: '/admin/analytics/sales/trends',
    category: 'sales',
    icon: 'activity',
  },
  {
    key: 'sales_by_customer',
    title: 'Por Cliente',
    description: 'Top clientes por volumen de compra y frecuencia',
    detailedDescription: 'Conoce a tus mejores clientes, su volumen de compra y frecuencia para estrategias de retención.',
    route: '/admin/analytics/sales/by-customer',
    category: 'sales',
    icon: 'user-round',
  },
  {
    key: 'sales_by_payment',
    title: 'Por Método de Pago',
    description: 'Distribución de ventas según forma de pago',
    detailedDescription: 'Analiza quais métodos de pago seus clientes preferem usar no checkout.',
    route: '/admin/analytics/sales/by-payment',
    category: 'sales',
    icon: 'credit-card',
  },
  {
    key: 'sales_by_user',
    title: 'Por Vendedor',
    description: 'Rendimiento y ventas por usuario o vendedor',
    detailedDescription: 'Analiza el volumen de ventas, órdenes y ticket promedio generado por cada vendedor del equipo.',
    route: '/admin/analytics/sales/by-user',
    category: 'sales',
    icon: 'user-check',
  },
  {
    key: 'sales_by_supplier',
    title: 'Por Proveedor',
    description: 'Ventas (sell-out) por proveedor',
    detailedDescription: 'Ventas netas, unidades y clientes impactados por proveedor, con detalle por producto, vendedor o cliente. Se atribuyen al proveedor asignado al producto o, si no tiene, al de su última orden de compra.',
    route: '/admin/analytics/sales/by-supplier',
    category: 'sales',
    icon: 'truck',
  },
  {
    key: 'sales_by_brand',
    title: 'Por Marca',
    description: 'Ventas (sell-out) por marca',
    detailedDescription: 'Ventas netas, unidades y clientes impactados por marca, con detalle por producto, vendedor o cliente.',
    route: '/admin/analytics/sales/by-brand',
    category: 'sales',
    icon: 'tag',
  },

  // Inventory (5)
  {
    key: 'inventory_overview',
    title: 'Resumen de Inventario',
    description: 'Estado general del stock y alertas',
    detailedDescription: 'Vista consolidada del estado de tu inventario con alertas de stock bajo y en surplus.',
    route: '/admin/analytics/inventory/overview',
    category: 'inventory',
    icon: 'package-search',
  },
  {
    key: 'inventory_stock_info',
    title: 'Info de Stock',
    description: 'Niveles de stock por ubicación y producto',
    detailedDescription: 'Consulta niveles de inventario detallados por producto, ubicación y almacén.',
    route: '/admin/analytics/inventory/stock-info',
    category: 'inventory',
    icon: 'warehouse',
  },
  {
    key: 'inventory_movements',
    title: 'Movimientos',
    description: 'Historial de entradas y salidas de inventario',
    detailedDescription: 'Revisa el historial completo de movimientos de inventario con filtros por tipo y fecha.',
    route: '/admin/analytics/inventory/movements',
    category: 'inventory',
    icon: 'arrow-left-right',
  },
  {
    key: 'inventory_valuation',
    title: 'Valoración',
    description: 'Valor total del inventario por método contable',
    detailedDescription: 'Calcula el valor de tu inventario usando diferentes métodos de valoración contable.',
    route: '/admin/analytics/inventory/valuation',
    category: 'inventory',
    icon: 'calculator',
  },
  {
    key: 'inventory_movement_analysis',
    title: 'Análisis de Movimientos',
    description: 'Patrones y tendencias en movimientos de stock',
    detailedDescription: 'Analiza patrones de movimiento de inventario para optimizar reposición y evitar faltantes.',
    route: '/admin/analytics/inventory/movement-analysis',
    category: 'inventory',
    icon: 'line-chart',
  },

  {
    // CP-low-stock-by-supplier / Phase H — analytics shell for FB-06.
    key: 'inventory_low_stock_by_supplier',
    title: 'Stock Bajo por Proveedor',
    description: 'Análisis de bajo stock agrupado por proveedor y categoría',
    detailedDescription: 'Vista analítica del reporte operativo de stock bajo: distribución por proveedor, por categoría y serie histórica.',
    route: '/admin/analytics/inventory/low-stock-by-supplier',
    category: 'inventory',
    icon: 'truck',
  },
  {
    key: 'inventory_ingredient_consumption',
    title: 'Consumo de Insumos',
    description: 'Insumos gastados y materias primas por plato y receta',
    detailedDescription: 'Analiza el gasto de materia prima e insumos de cocina en el período seleccionado. Visualiza el total consolidado de cada ingrediente consumido y el desglose por plato.',
    route: '/admin/analytics/inventory/ingredient-consumption',
    category: 'inventory',
    icon: 'utensils',
  },
  {
    key: 'inventory_production_by_plant',
    title: 'Producción por planta',
    description: 'Costo real vs planificado y producción por planta',
    detailedDescription: 'Compara las plantas de la tienda en el período: costo real contra costo planificado, cantidad producida, órdenes producidas y costo de insumos por planta.',
    route: '/admin/analytics/inventory/production-by-plant',
    category: 'inventory',
    icon: 'factory',
  },

  // Products (3)
  {
    key: 'products_performance',
    title: 'Rendimiento',
    description: 'Métricas de rendimiento por producto',
    detailedDescription: 'Evalúa el desempeño de cada producto con métricas de ventas, margen y rotación.',
    route: '/admin/analytics/products/performance',
    category: 'products',
    icon: 'zap',
  },
  {
    key: 'products_top_sellers',
    title: 'Top Sellers',
    description: 'Productos más vendidos del periodo',
    detailedDescription: 'Identifica los productos estrella que generan mayor volumen de ventas.',
    route: '/admin/analytics/products/top-sellers',
    category: 'products',
    icon: 'trophy',
  },
  {
    key: 'products_profitability',
    title: 'Rentabilidad',
    description: 'Margen de ganancia por producto y categoría',
    detailedDescription: 'Analiza el margen de ganancia real por producto considerando costos y gastos asociados.',
    route: '/admin/analytics/products/profitability',
    category: 'products',
    icon: 'coins',
  },

  // Purchases (4)
  {
    key: 'purchases_summary',
    title: 'Resumen de Compras',
    description: 'Ordenes de compra y gastos en proveedores',
    detailedDescription: 'Consolida todas tus ordenes de compra y analiza el gasto por proveedor y periodo.',
    route: '/admin/analytics/purchases/summary',
    category: 'purchases',
    icon: 'receipt',
  },
  {
    key: 'purchases_by_supplier',
    title: 'Por Proveedor',
    description: 'Análisis de compras por proveedor',
    detailedDescription: 'Compara el volumen de compras entre proveedores para negociar mejores condiciones.',
    route: '/admin/analytics/purchases/by-supplier',
    category: 'purchases',
    icon: 'truck',
  },
  {
    key: 'purchases_trends',
    title: 'Tendencias de Compra',
    description: 'Evolución temporal del gasto en proveedores y órdenes',
    detailedDescription: 'Analiza la evolución temporal de compras, volumen de órdenes, ticket promedio y unidades recibidas por período.',
    route: '/admin/analytics/purchases/trends',
    category: 'purchases',
    icon: 'trending-up',
  },
  {
    // QUI-542: Cuentas por pagar a proveedores por edades de mora
    key: 'purchases_payable_aging',
    title: 'Cuentas por Pagar Proveedor',
    description: 'Cartera a proveedores y saldos por edades de vencimiento',
    detailedDescription:
      'Gestiona las cuentas por pagar a proveedores con distribución de mora por edades (corriente, 1-30, 31-60, 61-90 y >90 días) y detalle por proveedor.',
    route: '/admin/analytics/purchases/payable-aging',
    category: 'purchases',
    icon: 'clock',
  },

  // Customers (4)
  {
    key: 'customers_summary',
    title: 'Resumen de Clientes',
    description: 'Base de clientes y métricas principales',
    detailedDescription: 'Ten una visión completa de tu base de clientes con métricas de crecimiento y actividad.',
    route: '/admin/analytics/customers/summary',
    category: 'customers',
    icon: 'users',
  },
  {
    key: 'customers_acquisition',
    title: 'Adquisición',
    description: 'Nuevos clientes y canales de adquisición',
    detailedDescription: 'Rastrea nuevos clientes e identifica quais canais estao trazendo mais conversoes.',
    route: '/admin/analytics/customers/acquisition',
    category: 'customers',
    icon: 'user-plus',
  },
  {
    key: 'customers_abandoned_carts',
    title: 'Carritos Abandonados',
    description: 'Tasa de abandono y recuperación de carritos',
    detailedDescription: 'Analiza la tasa de abandono de carritos y recupera ventas potenciales con campañas automatizadas.',
    route: '/admin/analytics/customers/abandoned-carts',
    category: 'customers',
    icon: 'shopping-cart',
  },
  {
    // QUI-540: Cuentas por cobrar de clientes
    key: 'customers_receivable',
    title: 'Cuentas por Cobrar',
    description: 'Cartera abierta y morosidad de clientes',
    detailedDescription: 'Gestiona las cuentas por cobrar pendientes de clientes con distribución por antigüedad de mora y detalle de saldos.',
    route: '/admin/analytics/customers/receivable',
    category: 'customers',
    icon: 'hand-coins',
  },

  // Reviews (3)
  {
    key: 'reviews_summary',
    title: 'Resumen de Reseñas',
    description: 'Opiniones, valoraciones y satisfacción del cliente',
    detailedDescription: 'Monitorea las reseñas de tus clientes para mejorar productos y atención al cliente.',
    route: '/admin/analytics/reviews/summary',
    category: 'reviews',
    icon: 'message-square',
  },
  {
    key: 'reviews_by_product',
    title: 'Reseñas por Producto',
    description: 'Promedio y distribución de estrellas por producto',
    detailedDescription: 'Calificación promedio, distribución 1-5 estrellas, verificadas y pendientes por producto.',
    route: '/admin/analytics/reviews/by-product',
    category: 'reviews',
    icon: 'star',
  },
  {
    key: 'reviews_trend',
    title: 'Tendencia de reseñas',
    description: 'Volumen y calificación de reseñas de productos y de experiencia de compra en el tiempo',
    detailedDescription: 'Evolución de reseñas de productos y de la experiencia de compra: volumen, promedio, distribución de estrellas y reseña rápida.',
    route: '/admin/analytics/reviews/trend',
    category: 'reviews',
    icon: 'trending-up',
  },

  // Financial (4)
  {
    key: 'financial_profit_loss',
    title: 'Estado de Resultados',
    description: 'Ingresos, costos y utilidad neta del periodo',
    detailedDescription: 'Genera estados de resultados para analizar la rentabilidad de tu negocio por periodo.',
    route: '/admin/analytics/financial/profit-loss',
    category: 'financial',
    icon: 'landmark',
  },
  {
    key: 'financial_tax_summary',
    title: 'Resumen de Impuestos',
    description: 'Desglose de impuestos recaudados y pagados',
    detailedDescription: 'Ten claridad sobre tus obligaciones tributarias con reportes detallados de impuestos.',
    route: '/admin/analytics/financial/tax-summary',
    category: 'financial',
    icon: 'file-text',
  },
  {
    key: 'financial_refunds',
    title: 'Reembolsos',
    description: 'Devoluciones y reembolsos procesados',
    detailedDescription: 'Controla las devoluciones y reembolsos para identificar problemas de calidad o servicio.',
    route: '/admin/analytics/financial/refunds',
    category: 'financial',
    icon: 'rotate-ccw',
  },
  {
    key: 'financial_sale_reversals',
    title: 'Devoluciones y cancelaciones',
    description: 'Qué se canceló y qué se devolvió en cada venta',
    detailedDescription: 'Revisa venta por venta qué se canceló o se devolvió, cuándo, por cuánto, por qué y quién lo hizo.',
    route: '/admin/analytics/financial/reversals',
    category: 'financial',
    icon: 'undo-2',
  },

  // Dispatch (3)
  {
    key: 'dispatch_summary',
    title: 'Resumen de Despachos',
    description: 'Cumplimiento de entrega y recaudo del periodo',
    detailedDescription: 'Visualiza el cumplimiento de entrega, el valor entregado y el recaudo en caja de tus rutas de despacho.',
    route: '/admin/analytics/dispatch/summary',
    category: 'dispatch',
    icon: 'truck',
  },
  {
    key: 'dispatch_fulfillment',
    title: 'Cumplimiento por Portador',
    description: 'Ranking de conductores y repartidores por cumplimiento',
    detailedDescription: 'Compara el cumplimiento de entrega entre conductores internos, conductores externos, auxiliares y domiciliarios.',
    route: '/admin/analytics/dispatch/fulfillment',
    category: 'dispatch',
    icon: 'user-round',
  },
  {
    key: 'dispatch_collections',
    title: 'Recaudo de Rutas',
    description: 'Recaudo en caja, retenciones y diferencia de caja por ruta',
    detailedDescription: 'Concilia el recaudo en caja, el valor entregado y las retenciones practicadas por cada ruta cerrada.',
    route: '/admin/analytics/dispatch/collections',
    category: 'dispatch',
    icon: 'wallet',
  },

  // Payments (2)
  {
    key: 'payments_overview',
    title: 'Resumen de Pagos',
    description: 'Recaudo, cantidad de pagos, tendencia y estados del periodo',
    detailedDescription: 'Visualiza cuánto se recaudó, el ticket promedio, lo reembolsado, la tendencia por periodo y el desglose por estado de pago.',
    route: '/admin/analytics/payments/overview',
    category: 'payments',
    icon: 'credit-card',
  },
  {
    key: 'payments_by_method',
    title: 'Por Método de Pago',
    description: 'Participación del recaudo por método de pago',
    detailedDescription: 'Compara cuánto recauda cada método de pago y qué porcentaje aporta al total recaudado del periodo.',
    route: '/admin/analytics/payments/by-method',
    category: 'payments',
    icon: 'pie-chart',
  },
];

// ─────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────

export function getViewsByCategory(categoryId: AnalyticsCategoryId): AnalyticsView[] {
  return ANALYTICS_VIEWS.filter((v) => v.category === categoryId);
}

export function getCategoryById(id: AnalyticsCategoryId): AnalyticsCategory | undefined {
  return ANALYTICS_CATEGORIES.find((c) => c.id === id);
}

export function getViewByKey(key: string): AnalyticsView | undefined {
  return ANALYTICS_VIEWS.find((v) => v.key === key);
}

export function getDefaultViewForCategory(categoryId: AnalyticsCategoryId): AnalyticsView | undefined {
  return getViewsByCategory(categoryId)[0];
}

export function getSidebarEntries(): {
  label: string;
  route: string;
  icon: string;
  panelUiKey: string | undefined;
  viewCount: number;
}[] {
  return ANALYTICS_CATEGORIES.map((cat) => ({
    label: cat.label,
    route: getDefaultViewForCategory(cat.id)?.route ?? `/admin/analytics/${cat.id}`,
    icon: cat.icon,
    panelUiKey: cat.panelUiKey,
    viewCount: getViewsByCategory(cat.id).length,
  }));
}
