import { industryAllowsKey, MODULE_INDUSTRIES } from '../../../../common/access/module-industries';
import { escribir, leerRuta } from './mcp-config.text';
import { Rechazo, type Mirar } from './mcp-config.types';

/**
 * Los módulos del menú de la tienda, con el nombre que les da el editor de
 * módulos del panel (`app-modules.constant.ts`). Uno nuevo se agrega en los dos.
 */
export const MODULOS: Readonly<Record<string, string>> = {
  dashboard: 'Panel Principal',
  pos: 'Punto de Venta',
  products: 'Productos',
  products_list: 'Productos › Lista',
  products_categories: 'Productos › Categorías',
  products_brands: 'Productos › Marcas',
  products_option_groups: 'Productos › Adiciones',
  settings_price_tiers: 'Productos › Precios y Tarifas',
  ecommerce: 'E-commerce',
  apps: 'Apps',
  orders: 'Órdenes',
  orders_sales: 'Órdenes › Órdenes de Venta',
  payments: 'Órdenes › Pagos',
  orders_purchase_orders: 'Órdenes › Órdenes de Compra',
  orders_quotations: 'Órdenes › Cotizaciones',
  orders_contracts: 'Órdenes › Contratos',
  orders_layaway: 'Órdenes › Plan Separe',
  orders_reservations: 'Órdenes › Reservas',
  orders_scheduled: 'Órdenes › Pedidos programados',
  orders_service_stations: 'Órdenes › Estaciones de Servicio',
  dispatch: 'Despacho',
  orders_dispatch_notes: 'Despacho › Remisiones',
  orders_dispatch_routes: 'Despacho › Rutas',
  settings_shipping: 'Despacho › Métodos de Envío',
  dispatch_fleet: 'Despacho › Flota',
  inventory: 'Inventario',
  inventory_pop: 'Inventario › Punto de Compra',
  inventory_adjustments: 'Inventario › Ajustes de Stock',
  inventory_locations: 'Inventario › Ubicaciones',
  inventory_suppliers: 'Inventario › Proveedores',
  inventory_movements: 'Inventario › Movimientos',
  inventory_transfers: 'Inventario › Transferencias',
  inventory_serials: 'Inventario › Números de Serie',
  customers: 'Clientes',
  customers_all: 'Clientes › Todos los Clientes',
  customers_inbox: 'Clientes › Bandeja',
  customers_pipeline: 'Clientes › Pipeline',
  customers_tasks: 'Clientes › Tareas',
  customers_segments: 'Clientes › Segmentos',
  customers_reviews: 'Clientes › Reseñas',
  customers_data_collection: 'Clientes › Recolección de Datos',
  customers_crm: 'Clientes › Landing de captación',
  marketing: 'Marketing',
  marketing_promotions: 'Marketing › Promociones',
  marketing_coupons: 'Marketing › Cupones',
  marketing_loyalty: 'Marketing › Fidelidad',
  marketing_anuncios: 'Marketing › Anuncios',
  marketing_email_templates: 'Marketing › Plantillas de correo',
  marketing_social_sales: 'Marketing › Conectores',
  analytics: 'Analíticas',
  analytics_overview: 'Analíticas › Resumen',
  analytics_sales: 'Analíticas › Ventas',
  analytics_purchases: 'Analíticas › Compras',
  analytics_reviews: 'Analíticas › Reseñas',
  analytics_inventory: 'Analíticas › Analíticas de Inventario',
  analytics_products: 'Analíticas › Analíticas de Productos',
  analytics_customers: 'Analíticas › Analíticas de Clientes',
  analytics_financial: 'Analíticas › Financiero',
  analytics_dispatch: 'Analíticas › Despachos',
  expenses: 'Gastos',
  restaurant_ops: 'Restaurante',
  restaurant_ops_recipes: 'Restaurante › Recetas',
  restaurant_ops_kds: 'Restaurante › Comandas',
  restaurant_ops_tables: 'Restaurante › Mesas',
  restaurant_ops_menus: 'Restaurante › Cartas',
  manufacturing: 'Producción',
  manufacturing_orders: 'Producción › Órdenes de producción',
  restaurant_ops_production: 'Producción › Producción de cocina',
  manufacturing_formulas: 'Producción › Fórmulas',
  manufacturing_settings: 'Producción › Plantas',
  memberships: 'Zona Fit',
  memberships_plans: 'Zona Fit › Planes',
  memberships_members: 'Zona Fit › Miembros',
  memberships_access: 'Zona Fit › Accesos',
  hospitality: 'Hotelería',
  hospitality_rooms: 'Hotelería › Habitaciones',
  hospitality_reservations: 'Hotelería › Reservas',
  hospitality_rates: 'Hotelería › Tarifas',
  flows: 'Flujos',
  flows_list: 'Flujos › Todos los flujos',
  flows_inbox: 'Flujos › Mis tareas',
  flows_board: 'Flujos › Tablero general',
  flows_insights: 'Flujos › Analítica IA',
  flows_templates: 'Flujos › Galería de plantillas',
  flows_records: 'Flujos › Registros',
  flows_connectors: 'Flujos › Conectores',
  flows_integrations: 'Flujos › Integraciones',
  flows_usage: 'Flujos › Uso del plan',
  flows_audit: 'Flujos › Auditoría',
  flows_exports: 'Flujos › Exportación',
  flows_help: 'Flujos › Ayuda',
  documents: 'Documentos',
  documents_dossiers: 'Documentos › Expedientes',
  documents_search: 'Documentos › Búsqueda',
  documents_folders: 'Documentos › Carpetas',
  documents_expiring: 'Documentos › Por vencer',
  documents_retention: 'Documentos › Retención',
  documents_templates: 'Documentos › Plantillas de documentos',
  invoicing: 'Facturación',
  invoicing_invoices: 'Facturación › Facturas',
  invoicing_resolutions: 'Facturación › Resoluciones',
  invoicing_dian_config: 'Facturación › Configuración DIAN',
  reports: 'Reportes',
  reports_dispatch: 'Despachos',
  accounting: 'Contabilidad',
  accounting_journal_entries: 'Contabilidad › Asientos Contables',
  accounting_chart_of_accounts: 'Contabilidad › Plan de Cuentas',
  accounting_fiscal_periods: 'Contabilidad › Periodos Fiscales',
  accounting_account_mappings: 'Contabilidad › Mapeo de Cuentas',
  accounting_flows_dashboard: 'Contabilidad › Flujos Contables',
  cartera_dashboard: 'Contabilidad › Cartera',
  cartera_receivables: 'Contabilidad › Cuentas por Cobrar',
  cartera_payables: 'Contabilidad › Cuentas por Pagar',
  cartera_aging: 'Contabilidad › Cartera por Vencimiento',
  accounting_withholding_tax: 'Contabilidad › Retenciones',
  accounting_exogenous: 'Contabilidad › Info Exógena',
  taxes_ica: 'Contabilidad › ICA Municipal',
  taxes: 'Contabilidad › Impuestos de venta',
  payroll: 'Nómina',
  payroll_employees: 'Nómina › Empleados',
  payroll_runs: 'Nómina › Períodos de Nómina',
  payroll_settlements: 'Nómina › Liquidaciones',
  payroll_novelties: 'Nómina › Novedades',
  payroll_advances: 'Nómina › Adelantos',
  payroll_pila: 'Nómina › PILA',
  payroll_settings: 'Nómina › Configuración Nómina',
  fiscal_operations: 'Operación fiscal',
  fiscal_dashboard: 'Operación fiscal › Dashboard fiscal',
  fiscal_obligations: 'Operación fiscal › Obligaciones fiscales',
  fiscal_declarations: 'Operación fiscal › Declaraciones fiscales',
  fiscal_close: 'Operación fiscal › Cierre fiscal',
  fiscal_audit: 'Operación fiscal › Auditoría fiscal',
  fiscal_rules: 'Operación fiscal › Reglas fiscales',
  settings: 'Configuración',
  settings_general: 'Configuración › General',
  settings_payments: 'Configuración › Métodos de Pago',
  settings_templates: 'Configuración › Plantillas',
  settings_print_formats: 'Configuración › Formatos de Impresión',
  settings_imports: 'Configuración › Importación inteligente',
  settings_security: 'Configuración › Seguridad',
  settings_domains: 'Configuración › Dominios',
  settings_legal_documents: 'Configuración › Documentos Legales',
  settings_users: 'Configuración › Usuarios',
  settings_roles: 'Configuración › Roles',
  settings_cash_registers: 'Configuración › Cajas',
  help: 'Ayuda',
  help_support: 'Ayuda › Soporte',
  help_pqrs: 'Ayuda › PQRS',
  help_center: 'Ayuda › Centro de Ayuda',
  help_videos: 'Ayuda › Videos de Capacitación',
};

/** El mismo de `store-type-modules.constant.ts` en el panel. */
const OCULTOS_POR_TIPO: Readonly<Record<string, readonly string[]>> = {
  physical: ['ecommerce'],
  popup: ['ecommerce'],
  kiosko: ['ecommerce'],
  online: ['pos', 'settings_cash_registers'],
};

/** El panel no ofrece un módulo que la tienda no puede tener; aquí se dice cuál y por qué. */
export async function revisarModulos(
  mirar: Mirar,
  datos: Record<string, unknown>,
  actual: unknown,
): Promise<undefined> {
  const nuevos = Object.entries(datos)
    .filter(([path, value]) => value === true && leerRuta(actual, path) !== true)
    .map(([path]) => path.split('.').pop()!);
  if (!nuevos.length) return;
  const ajustes = await mirar('GET store/settings');
  const industrias = leerRuta(ajustes, 'general.industries') as string[] | undefined;
  const tipo = String(leerRuta(ajustes, 'general.store_type') ?? '');
  const cocina_fisica = leerRuta(ajustes, 'restaurant.kitchen_mode') === 'physical';
  const motivos = nuevos.flatMap((key) => {
    if (!industryAllowsKey(key, industrias)) {
      return `${MODULOS[key]} es para otro tipo de negocio (${escribir(MODULE_INDUSTRIES[key], 'industries')}). Los tipos de negocio se cambian en Negocio, ajuste \`datos\`.`;
    }
    if (OCULTOS_POR_TIPO[tipo]?.includes(key)) {
      return `${MODULOS[key]} no va en una tienda de tipo «${escribir(tipo, 'store_type')}». El tipo de tienda se cambia en Negocio, ajuste \`datos\`.`;
    }
    return cocina_fisica && key === 'restaurant_ops_kds'
      ? `${MODULOS[key]} no va con la cocina física, que imprime las comandas.`
      : [];
  });
  if (motivos.length) throw new Rechazo(`No se puede activar. ${motivos.join(' ')}`);
}
