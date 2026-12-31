import { APP_MODULES, type AppModule } from './app-modules.constant';
import { RECOMMENDED_PANEL_ORDER } from './panel-order';
import { STORE_ADMIN_MENU_ITEMS } from '../../private/layouts/store-admin/store-admin-menu-items';
import { applyAppsMenu } from '../../private/layouts/store-admin/apps-menu.util';
import type { MenuItem } from '../components/sidebar/sidebar.component';

/** An entry of the store panel as the screens that order it show it (QUI-1392). */
export interface PanelCatalogEntry {
  /** Identity in the saved order (`orderKey`), not a `panel_ui` key. */
  key: string;
  label: string;
  icon: string;
  description: string;
  /**
   * `panel_ui` keys that show it. Several entries can share one («Recepción»
   * and «Rack») and «Asistente fiscal» borrows `settings`; a group without its
   * own switch (Finanzas) or a screen opened by permission alone has none.
   */
  panelKeys: readonly string[];
  /** Another `panel_ui` key that also has to be on (`panelUiSectionKey`): «Cajas» needs `settings`. */
  sectionKey?: string;
  /** One switch for all its `panelKeys` (`panelUiOneSwitch`). */
  oneSwitch?: boolean;
  /** Key that shows it in a store whose industries lack its own (`panelUiIndustryFallback`). */
  industryFallback?: string;
  children: readonly PanelCatalogEntry[];
}

/** One short line per module: what the person finds inside. */
export const PANEL_MODULE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  dashboard: 'Resumen de tu negocio',
  pos: 'Vende y cobra en caja',
  orders: 'Ventas, pagos, compras y cotizaciones',
  restaurant_ops: 'Mesas, comandas, recetas y cartas',
  manufacturing: 'Órdenes, fórmulas y plantas',
  memberships: 'Accesos, miembros y planes',
  hospitality: 'Recepción, habitaciones y tarifas',
  products: 'Lista, categorías, marcas y precios',
  customers: 'Tus clientes, bandeja y seguimiento',
  inventory: 'Existencias, compras y proveedores',
  dispatch: 'Remisiones, rutas y flota',
  ecommerce: 'Tu tienda para vender por internet',
  marketing: 'Promociones, cupones y anuncios',
  finance: 'Cajas, gastos, facturación e impuestos',
  reports: 'Informes para revisar y descargar',
  analytics: 'Gráficas de ventas, clientes y productos',
  documents: 'Expedientes, carpetas y plantillas',
  flows: 'Procesos, tareas y aprobaciones',
  help: 'Soporte, guías y videos',
  settings: 'Ajustes de la tienda',
};

/** Submodules the «Módulos del Panel» editor does not list with a line of their own. */
const SUBMODULE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  apps: 'Catálogo de apps para tu negocio',
  orders_agenda: 'Calendario de reservas y pedidos programados',
  orders_payment_requests: 'Comprobantes de pago por aprobar',
  hospitality_front_desk: 'Llegadas, salidas y reservas del día',
  hospitality_rack: 'Ocupación de las habitaciones por fecha',
  hospitality_payment_requests: 'Comprobantes de pago por aprobar',
  hospitality_housekeeping: 'Estado de limpieza de las habitaciones',
  hospitality_night_audit: 'Cierre diario del hotel',
  hospitality_compliance: 'Registro de huéspedes ante el MinCIT',
  customers_ads: 'Anuncios para llegar a tus clientes',
  analytics_payments: 'Pagos recibidos por método',
  reports_overview: 'Todos los reportes en un solo lugar',
  reports_sales: 'Reportes de ventas',
  reports_inventory: 'Reportes de existencias y movimientos',
  reports_products: 'Reportes de productos',
  reports_purchases: 'Reportes de compras y proveedores',
  reports_customers: 'Reportes de clientes',
  reports_reviews: 'Reportes de reseñas',
  reports_financial: 'Reportes de ingresos, costos y márgenes',
  reports_payments: 'Reportes de pagos',
  reports_accounting: 'Reportes contables',
  reports_payroll: 'Reportes de nómina',
  reports_attendance: 'Entradas, salidas y ausencias del equipo',
  reports_hospitality: 'Reportes del hotel',
  help_learning_routes: 'Presentaciones cortas para aprender Vendix',
  fiscal_wizard: 'Configura tus obligaciones paso a paso',
  settings_printers: 'Impresión directa en cada impresora',
  settings_bulk_uploads: 'Archivos cargados y su resultado',
  settings_ai_agents: 'Vex y Vexi en tu tienda',
};

const MODULE_DESCRIPTIONS: ReadonlyMap<string, string> = new Map(
  APP_MODULES.STORE_ADMIN.flatMap((module: AppModule) => [module, ...(module.children ?? [])]).map(
    (module) => [module.key, module.description ?? ''],
  ),
);

function toEntry(item: MenuItem, description: string): PanelCatalogEntry {
  const key = item.orderKey ?? '';
  const ownKeys = key === 'finance' || item.permissionOnly ? [] : [key];
  return {
    key,
    label: item.label,
    icon: item.icon,
    description,
    panelKeys: item.panelUiAnyOf ?? (item.panelUiKey ? [item.panelUiKey] : ownKeys),
    sectionKey: item.panelUiSectionKey,
    oneSwitch: item.panelUiOneSwitch,
    industryFallback: item.panelUiIndustryFallback,
    children: (item.children ?? []).map((child) =>
      toEntry(
        child,
        SUBMODULE_DESCRIPTIONS[child.orderKey ?? ''] ?? MODULE_DESCRIPTIONS.get(child.orderKey ?? '') ?? '',
      ),
    ),
  };
}

function buildCatalog(items: readonly MenuItem[]): readonly PanelCatalogEntry[] {
  return RECOMMENDED_PANEL_ORDER.flatMap(({ key }) => {
    const item = items.find((entry) => entry.orderKey === key);
    return item ? [toEntry(item, PANEL_MODULE_DESCRIPTIONS[key] ?? '')] : [];
  });
}

/**
 * Modules and submodules of the store panel in the recommended order, taken
 * from the sidebar itself so a card and its menu entry can never disagree. It
 * lists every industry: what a store or a person may see is still decided by
 * `MenuFilterService`.
 */
export const PANEL_CATALOG = buildCatalog(STORE_ADMIN_MENU_ITEMS);

/** The same with the «Apps» group, for the stores that switched it on. */
export const PANEL_CATALOG_WITH_APPS = buildCatalog(applyAppsMenu([...STORE_ADMIN_MENU_ITEMS], true)).map(
  (entry) => (entry.key === 'ecommerce' ? { ...entry, description: 'Tus apps y tu tienda en línea', panelKeys: [] } : entry),
);
