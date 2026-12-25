import { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import { fiscalSetupPermissionsFor } from '../../../core/models/fiscal-status.model';
import {
  TEMPLATES_ANY_READ_PERMISSION,
  TEMPLATES_PANEL_KEY,
  TEMPLATES_ROUTE,
} from '../../../shared/constants/templates-module.constant';
import { PRINTERS_ROUTE } from '../../modules/store/settings/center/settings-center.constant';

/**
 * Every possible entry of the STORE_ADMIN sidebar, in render order. A plain
 * literal (no component state), so the menu filter and its specs can run the
 * real tree without mounting the layout. Visibility is decided by
 * `MenuFilterService`; the Apps regrouping by `applyAppsMenu`.
 */
export const STORE_ADMIN_MENU_ITEMS: readonly MenuItem[] = [
  {
    label: 'Panel Principal',
    icon: 'home',
    route: '/admin/dashboard',
  },
  {
    label: 'Punto de Venta',
    icon: 'store',
    route: '/admin/pos',
  },
  {
    // Restaurant Operations (Restaurant Suite — Fase I). The whole group
    // is hidden by INDUSTRY_HIDDEN_MODULES for retail/manufacturing/service
    // stores; visible only when the store's industry includes `restaurant`.
    // Industry gating runs upstream in MenuFilterService.getModulesHiddenByIndustries.
    label: 'Operaciones de Restaurante',
    icon: 'utensils-crossed',
    children: [
      {
        label: 'Mesas',
        icon: 'square-stack',
        route: '/admin/restaurant-ops/tables',
      },
      {
        label: 'Comandas',
        icon: 'flame',
        route: '/admin/restaurant-ops/kds',
      },
      {
        label: 'Producción',
        icon: 'chef-hat',
        route: '/admin/restaurant-ops/production',
      },
      {
        label: 'Recetas',
        icon: 'book-open',
        route: '/admin/restaurant-ops/recipes',
      },
      {
        label: 'Cartas',
        icon: 'menu-square',
        route: '/admin/restaurant-ops/menus',
      },
    ],
  },
  {
    // Manufactura (MVP). Hidden by INDUSTRY_HIDDEN_MODULES for every
    // industry except `manufacturing`. Labels map to panel_ui keys via
    // MenuFilterService ('Manufactura' → manufacturing, 'Fórmulas' →
    // manufacturing_formulas, 'Órdenes de producción' → manufacturing_orders,
    // 'Planta' → manufacturing_settings).
    label: 'Manufactura',
    icon: 'factory',
    children: [
      {
        label: 'Fórmulas',
        icon: 'flask-conical',
        route: '/admin/manufacturing/formulas',
      },
      {
        label: 'Órdenes de producción',
        icon: 'clipboard-list',
        route: '/admin/manufacturing/orders',
      },
      {
        label: 'Planta',
        icon: 'settings',
        route: '/admin/manufacturing/settings',
      },
    ],
  },
  {
    // Memberships (Membership Suite). Hidden by INDUSTRY_HIDDEN_MODULES for
    // every industry except `gym` and `service`; visible only when the
    // store's industry includes `gym` or `service`. Labels map to panel_ui
    // keys via MenuFilterService ('Zona Fit' → memberships, Accesos →
    // memberships_access, Miembros → memberships_members, Planes →
    // memberships_plans).
    label: 'Zona Fit',
    icon: 'dumbbell',
    children: [
      {
        label: 'Accesos',
        icon: 'door-open',
        route: '/admin/memberships/access',
      },
      {
        label: 'Miembros',
        icon: 'users',
        route: '/admin/memberships/members',
      },
      {
        label: 'Planes',
        icon: 'tag',
        route: '/admin/memberships/plans',
      },
    ],
  },
  {
    // Hotelería (Hospitality Suite, H0.1). Hidden by INDUSTRY_HIDDEN_MODULES
    // for every industry except `hospitality`. Labels map to panel_ui keys
    // via MenuFilterService ('Hotelería' → hospitality, Habitaciones →
    // hospitality_rooms). R1: only daily operation, in front-desk order;
    // settings left the group: iCal → Configuración → General → Hotelería
    // (R2), VAT-exempt services → Configuración → General → Facturación (R3);
    // hotel reports live in Reportes → Hotelería (agenda F4).
    // Agenda F2: hotel reservations are the main tab of Recepción
    // (?tab=reservations); the old "Reservas de hotel" entry left the menu.
    label: 'Hotelería',
    icon: 'hotel',
    children: [
      {
        // H3.3 — front desk board of the day.
        label: 'Recepción',
        icon: 'concierge-bell',
        route: '/admin/hospitality/front-desk',
        panelUiKey: 'hospitality_reservations',
      },
      {
        // H1.3 — occupancy rack.
        label: 'Rack',
        icon: 'layout-grid',
        route: '/admin/hospitality/rack',
        panelUiKey: 'hospitality_reservations',
      },
      {
        // QUI-1063: transfer receipts of online hotel reservations are
        // approved here. Same screen as Órdenes → Solicitudes de pago, on the
        // hotel key: a hotel-only store has no `orders_reservations` (service
        // industry) and a receptionist may lack the Órdenes group. The URL
        // answers to either key (`MODULE_ROUTE_ANY_OF`).
        label: 'Solicitudes de pago',
        icon: 'receipt',
        route: '/admin/reservations/payment-requests',
        panelUiKey: 'hospitality_reservations',
      },
      {
        label: 'Habitaciones',
        icon: 'bed-double',
        route: '/admin/hospitality/rooms',
      },
      {
        // H2.1 — rate plans and nightly prices.
        label: 'Tarifas',
        icon: 'tag',
        route: '/admin/hospitality/rates',
        panelUiKey: 'hospitality_rates',
      },
      {
        // H5.1 — room status board: same panel_ui key as Habitaciones, so
        // the Camarera preset (hospitality_rooms) already shows it.
        label: 'Limpieza',
        icon: 'sparkles',
        route: '/admin/hospitality/housekeeping',
        panelUiKey: 'hospitality_rooms',
      },
      {
        // Agenda F4 — the hotel reports moved to Reportes → Hotelería, but the
        // night audit is daily operation (close the day, no-shows) that the
        // receptionist runs without the `reports` key: it keeps its entry
        // here, on the hotel key, and opens the report in its new home.
        label: 'Cierre del día',
        icon: 'moon',
        route: '/admin/reports/hospitality/hotel-night-audit',
        panelUiKey: 'hospitality_reservations',
      },
      {
        // H4.1 — TRA (MinCIT) guest reports.
        label: 'Cumplimiento',
        icon: 'shield-check',
        route: '/admin/hospitality/compliance',
        panelUiKey: 'hospitality_reservations',
      },
    ],
  },
  {
    // Administración (flujos-documental S6). Industry `administration`,
    // always enforced: stores without it keep both groups visible with a lock
    // (`_planLocked` rendering) and the URL opens the industry paywall.
    // P5.7: every screen of the module is a child with its own panel_ui key
    // (opt-out, `DEFAULT_ON_PANEL_KEYS`) and permission prefilter
    // (`ADMINISTRATION_PERMISSION_ROUTES`); the sticky header no longer
    // navigates between them.
    label: 'Flujos',
    icon: 'git-branch',
    panelUiKey: 'flows',
    children: [
      {
        label: 'Todos los flujos',
        icon: 'git-branch',
        route: '/admin/workflows',
        panelUiKey: 'flows_list',
        exactActive: true,
      },
      {
        label: 'Mis tareas',
        icon: 'inbox',
        route: '/admin/workflows/inbox',
        panelUiKey: 'flows_inbox',
      },
      {
        label: 'Tablero general',
        icon: 'layout-dashboard',
        route: '/admin/workflows/board',
        panelUiKey: 'flows_board',
      },
      {
        label: 'Analítica IA',
        icon: 'sparkles',
        route: '/admin/workflows/insights',
        panelUiKey: 'flows_insights',
      },
      {
        label: 'Galería de plantillas',
        icon: 'layout-template',
        route: '/admin/workflows/templates',
        panelUiKey: 'flows_templates',
      },
      {
        label: 'Registros',
        icon: 'database',
        route: '/admin/workflows/records',
        panelUiKey: 'flows_records',
      },
      {
        label: 'Conectores',
        icon: 'zap',
        route: '/admin/workflows/connectors',
        panelUiKey: 'flows_connectors',
      },
      {
        label: 'Integraciones',
        icon: 'plug',
        route: '/admin/workflows/integrations',
        panelUiKey: 'flows_integrations',
      },
      {
        label: 'Uso del plan',
        icon: 'gauge',
        route: '/admin/workflows/usage',
        panelUiKey: 'flows_usage',
      },
      {
        label: 'Auditoría',
        icon: 'shield-check',
        route: '/admin/workflows/audit',
        panelUiKey: 'flows_audit',
      },
      {
        label: 'Exportación',
        icon: 'download',
        route: '/admin/workflows/exports',
        panelUiKey: 'flows_exports',
      },
      {
        label: 'Ayuda',
        icon: 'help-circle',
        route: '/admin/workflows/help',
        panelUiKey: 'flows_help',
      },
    ],
  },
  {
    label: 'Documentos',
    icon: 'folder-open',
    panelUiKey: 'documents',
    children: [
      {
        label: 'Expedientes',
        icon: 'folder-open',
        route: '/admin/documents',
        panelUiKey: 'documents_dossiers',
        exactActive: true,
      },
      {
        label: 'Búsqueda',
        icon: 'search',
        route: '/admin/documents/search',
        panelUiKey: 'documents_search',
      },
      {
        label: 'Carpetas',
        icon: 'folder',
        route: '/admin/documents/folders',
        panelUiKey: 'documents_folders',
      },
      {
        label: 'Por vencer',
        icon: 'calendar-clock',
        route: '/admin/documents/expiring',
        panelUiKey: 'documents_expiring',
      },
      {
        label: 'Retención',
        icon: 'archive',
        route: '/admin/documents/retention',
        panelUiKey: 'documents_retention',
      },
      {
        // QUI-1199 (D1): renamed so it does not clash with Configuración →
        // Plantillas (print, email and WhatsApp).
        label: 'Plantillas de documentos',
        icon: 'file-text',
        route: '/admin/documents/templates',
        panelUiKey: 'documents_templates',
      },
    ],
  },
  {
    label: 'Órdenes',
    icon: 'cart',
    children: [
      {
        label: 'Ordenes de Venta',
        icon: 'circle',
        route: '/admin/orders/sales',
      },
      {
        // QUI-1197: módulo Pagos (todas las industrias). La clave explícita
        // evita el choque de etiqueta con «Analíticas/Reportes > Pagos».
        label: 'Pagos',
        icon: 'wallet',
        route: '/admin/payments',
        panelUiKey: 'payments',
      },
      {
        label: 'Ordenes de Compra',
        icon: 'circle',
        route: '/admin/orders/purchase-orders',
      },
      {
        label: 'Cotizaciones',
        icon: 'circle',
        route: '/admin/orders/quotations',
      },
      {
        label: 'Contratos',
        icon: 'circle',
        route: '/admin/orders/contracts',
      },
      {
        label: 'Plan Separe',
        icon: 'circle',
        route: '/admin/orders/layaway',
      },
      {
        // Agenda unificada F1: UN módulo con Calendario | Programación |
        // Configuración. Reemplaza «Reservas», «Pedidos programados» y
        // «Equipo de Servicio» (sus URLs redirigen a la pestaña que les
        // corresponde). Se ve si la tienda tiene cualquiera de los dos módulos.
        label: 'Agenda',
        icon: 'calendar-days',
        route: '/admin/orders/agenda',
        panelUiAnyOf: ['orders_reservations', 'orders_scheduled'],
      },
      {
        // Same panel_ui module as reservations (`orders_reservations`): the payment requests belong to its flow.
        label: 'Solicitudes de pago',
        icon: 'receipt',
        route: '/admin/reservations/payment-requests',
        panelUiKey: 'orders_reservations',
      },
      {
        label: 'Estaciones de Servicio',
        icon: 'warehouse',
        route: '/admin/services/stations',
      },
    ],
  },
  {
    label: 'Despacho',
    icon: 'truck',
    children: [
      {
        label: 'Remisiones',
        icon: 'circle',
        route: '/admin/orders/dispatch-notes',
      },
      {
        label: 'Rutas',
        icon: 'truck',
        route: '/admin/orders/rutas',
      },
      {
        label: 'Métodos de Envío',
        icon: 'circle',
        route: '/admin/settings/shipping',
      },
      {
        label: 'Flota',
        icon: 'circle',
        route: '/admin/orders/fleet',
      },
    ],
  },
  {
    label: 'Productos',
    icon: 'package',
    children: [
      { label: 'Lista', icon: 'list', route: '/admin/products' },
      {
        label: 'Categorías',
        icon: 'layers',
        route: '/admin/products/categories',
      },
      { label: 'Marcas', icon: 'tag', route: '/admin/products/brands' },
      {
        label: 'Adiciones',
        icon: 'plus-circle',
        route: '/admin/products/option-groups',
        // Restaurant-only module (RESTAURANT in module-industries); the key
        // makes the sidebar gate explicit instead of relying on the label map.
        panelUiKey: 'products_option_groups',
      },
      {
        label: 'Precios y Tarifas',
        icon: 'circle',
        route: '/admin/price-tiers',
      },
    ],
  },
  {
    label: 'Inventario',
    icon: 'warehouse',
    children: [
      {
        label: 'Punto de Compra',
        icon: 'circle',
        route: '/admin/inventory/pop',
      },
      {
        label: 'Ajustes de Stock',
        icon: 'circle',
        route: '/admin/inventory/adjustments',
      },
      {
        label: 'Transferencias',
        icon: 'circle',
        route: '/admin/inventory/transfers',
      },
      {
        label: 'Movimientos',
        icon: 'circle',
        route: '/admin/inventory/movements',
      },
      {
        label: 'Ubicaciones',
        icon: 'circle',
        route: '/admin/inventory/locations',
      },
      {
        label: 'Proveedores',
        icon: 'circle',
        route: '/admin/inventory/suppliers',
      },
      {
        label: 'Números de Serie',
        icon: 'fingerprint',
        route: '/admin/inventory/serials',
      },
    ],
  },
  {
    label: 'Clientes',
    icon: 'users',
    children: [
      {
        label: 'Todos los Clientes',
        icon: 'circle',
        route: '/admin/customers/all',
      },
      {
        // Opt-out panel_ui key (DEFAULT_ON_PANEL_KEYS, apps-module T0) on top
        // of the permission gate in MenuFilterService.
        label: 'Bandeja',
        icon: 'inbox',
        route: '/admin/customers/inbox',
        panelUiKey: 'customers_inbox',
      },
      {
        label: 'Pipeline',
        icon: 'trending-up',
        route: '/admin/customers/pipeline',
        panelUiKey: 'customers_pipeline',
      },
      {
        label: 'Tareas',
        icon: 'check-square',
        route: '/admin/customers/tasks',
        panelUiKey: 'customers_tasks',
      },
      {
        label: 'Segmentos',
        icon: 'users',
        route: '/admin/customers/segments',
        panelUiKey: 'customers_segments',
      },
      {
        // Same panel_ui key as the CRM segments entry (QUI-1216).
        label: 'Anuncios',
        icon: 'megaphone',
        route: '/admin/customers/ads',
        panelUiKey: 'customers_segments',
      },
      {
        label: 'Reseñas',
        icon: 'star',
        route: '/admin/customers/reviews',
      },
      {
        label: 'Recolección de Datos',
        icon: 'circle',
        route: '/admin/data-collection',
      },
      {
        // Internal module `crm` (QUI-719); visible name frees "CRM" for the
        // customer CRM. Same panel_ui key as before. Since apps-vistas-f1
        // (S4) its view lives in Apps; with Apps on, `applyAppsMenu` moves
        // this entry out of Clientes (with Apps off it stays here).
        label: 'Landing de captación',
        icon: 'sparkles',
        route: '/admin/apps/landing',
        panelUiKey: 'customers_crm',
      },
    ],
  },
  {
    label: 'Tienda en línea',
    icon: 'shopping-bag',
    route: '/admin/ecommerce',
  },
  {
    label: 'Marketing',
    icon: 'megaphone',
    children: [
      {
        label: 'Promociones',
        icon: 'circle',
        route: '/admin/marketing/promotions',
      },
      {
        label: 'Cupones',
        icon: 'circle',
        route: '/admin/marketing/coupons',
      },
      {
        label: 'Anuncios',
        icon: 'image',
        route: '/admin/marketing/anuncios',
      },
    ],
  },
  {
    // C5 (H5): every child asks for the permission of the endpoints its page
    // calls (store/analytics/** → store:analytics:read), so a role without it
    // does not get entries that answer 403. `permissionAnyOf` never hides what
    // the user's own panel_ui explicitly shows (DT-33).
    label: 'Analíticas',
    icon: 'chart-line',
    children: [
      {
        label: 'Resumen',
        icon: 'circle',
        route: '/admin/analytics/overview',
        panelUiKey: 'analytics_overview',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Ventas',
        icon: 'circle',
        route: '/admin/analytics/sales',
        panelUiKey: 'analytics_sales',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Inventario',
        icon: 'circle',
        route: '/admin/analytics/inventory',
        panelUiKey: 'analytics_inventory',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Productos',
        icon: 'circle',
        route: '/admin/analytics/products',
        panelUiKey: 'analytics_products',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Compras',
        icon: 'shopping-cart',
        route: '/admin/analytics/purchases',
        panelUiKey: 'analytics_purchases',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Clientes',
        icon: 'circle',
        route: '/admin/analytics/customers',
        panelUiKey: 'analytics_customers',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Reseñas',
        icon: 'star',
        route: '/admin/analytics/reviews',
        panelUiKey: 'analytics_reviews',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Financiero',
        icon: 'circle',
        route: '/admin/analytics/financial',
        panelUiKey: 'analytics_financial',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Pagos',
        icon: 'circle',
        route: '/admin/analytics/payments',
        panelUiKey: 'analytics_payments',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Despachos',
        icon: 'circle',
        route: '/admin/analytics/dispatch',
        // Two sidebar children are labeled "Despachos" (this one and the
        // Reportes one below). `moduleKeyMap` in menu-filter.service.ts is
        // indexed by label, so a flat map cannot tell them apart. This
        // explicit `panelUiKey` (the same field catalog-derived nodes
        // already use — see MenuItem.panelUiKey) wins over the label
        // lookup in filterItemsRecursive's Case 2.
        panelUiKey: 'analytics_dispatch',
        permissionAnyOf: ['store:analytics:read'],
      },
    ],
  },
  {
    // C5 (H5): same rule as Analíticas. Endpoints → permission:
    // store/analytics/** and store/manufacturing/reports/** → store:analytics:read;
    // store/accounting/reports/** → store:accounting:reports:read;
    // store/reports/payroll/** → store:payroll:read; store/hospitality/reports/**
    // → store:lodging:reports:read (night audit: store:lodging:night_audit:close).
    label: 'Reportes',
    icon: 'file-bar-chart',
    children: [
      {
        label: 'Resumen',
        icon: 'circle',
        route: '/admin/reports/overview',
        panelUiKey: 'reports_overview',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Ventas',
        icon: 'circle',
        route: '/admin/reports/sales',
        panelUiKey: 'reports_sales',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Inventario',
        icon: 'circle',
        route: '/admin/reports/inventory',
        panelUiKey: 'reports_inventory',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Productos',
        icon: 'circle',
        route: '/admin/reports/products',
        panelUiKey: 'reports_products',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Compras',
        icon: 'circle',
        route: '/admin/reports/purchases',
        panelUiKey: 'reports_purchases',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Clientes',
        icon: 'circle',
        route: '/admin/reports/customers',
        panelUiKey: 'reports_customers',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Reseñas',
        icon: 'circle',
        route: '/admin/reports/reviews',
        panelUiKey: 'reports_reviews',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Financiero',
        icon: 'circle',
        route: '/admin/reports/financial',
        panelUiKey: 'reports_financial',
        panelUiOptOut: true,
        // C5 (H14): the permission its endpoints ask for (store/analytics/
        // financial/* → store:analytics:read), so a role without it (e.g. the
        // accountant) does not get a menu entry that answers 403.
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Pagos',
        icon: 'circle',
        route: '/admin/reports/payments',
        panelUiKey: 'reports_payments',
        panelUiOptOut: true,
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        label: 'Contabilidad',
        icon: 'circle',
        route: '/admin/reports/accounting',
        panelUiKey: 'reports_accounting',
        panelUiOptOut: true,
        permissionAnyOf: ['store:accounting:reports:read'],
      },
      {
        label: 'Nómina',
        icon: 'circle',
        route: '/admin/reports/payroll',
        panelUiKey: 'reports_payroll',
        panelUiOptOut: true,
        // C5 (H14): store/reports/payroll/* asks for store:payroll:read.
        permissionAnyOf: ['store:payroll:read'],
      },
      {
        // QUI-1375 · Only with the feature on (`MenuFilterService`).
        label: 'Asistencia',
        icon: 'circle',
        route: '/admin/reports/attendance',
        panelUiKey: 'reports_attendance',
        panelUiOptOut: true,
        permissionAnyOf: ['store:attendance:read'],
      },
      {
        label: 'Despachos',
        icon: 'circle',
        route: '/admin/reports/dispatch',
        // Same label collision as the Analíticas → Despachos entry above;
        // this explicit panelUiKey disambiguates it in
        // filterItemsRecursive's Case 2 (menu-filter.service.ts).
        panelUiKey: 'reports_dispatch',
        permissionAnyOf: ['store:analytics:read'],
      },
      {
        // Agenda F4 — hotel reports (left the Hotelería group). Same key as
        // Recepción: hidden outside the `hospitality` industry and for roles
        // without hotel reservations; the label "Hotelería" alone would map
        // to the parent `hospitality` key, so the explicit key wins.
        label: 'Hotelería',
        icon: 'hotel',
        route: '/admin/reports/hospitality',
        panelUiKey: 'hospitality_reservations',
        permissionAnyOf: ['store:lodging:reports:read', 'store:lodging:night_audit:close'],
      },
    ],
  },
  {
    // Finanzas (formerly "Fiscal"): money and fiscal obligations. No panel_ui
    // key, same as the old group: it shows when any child is visible.
    // Cajas goes first (QUI-1228), then Gastos: opening the group lands on the
    // first one the user sees.
    //
    // F3 (R1, R3): in a store that owns its fiscal scope every Finanzas module
    // shows and opens in any plan and any state of the fiscal wizard
    // (`MenuFilterService.isStoreFiscalOpen`); only the role's and the store's
    // panel_ui decide, and inside each module the tabs follow the role's
    // permissions. Emission stays blocked by its own checks, not by the menu.
    //
    // `requiredFiscalScope: 'STORE'` is TEMPORARY until F3b (DT-32): the store
    // under an ORGANIZATION fiscal scope keeps today's menu and URLs (the
    // read-only «Documentos recibidos» fallback included).
    label: 'Finanzas',
    icon: 'landmark',
    children: [
      {
        // QUI-1228: moved from Configuración («Caja Registradora»). Same key
        // and route; `panelUiSectionKey` keeps the closing it inherited there.
        label: 'Cajas',
        icon: 'monitor',
        route: '/admin/cash-registers',
        panelUiKey: 'settings_cash_registers',
        panelUiSectionKey: 'settings',
      },
      {
        label: 'Gastos',
        icon: 'wallet',
        route: '/admin/expenses',
      },
      {
        label: 'Impuestos de venta',
        icon: 'receipt',
        route: '/admin/taxes',
      },
      {
        // Before any area is active the hub shows the setup band above its
        // tabs (F3-R4); it never replaces the module.
        label: 'Operación fiscal',
        icon: 'clipboard-list',
        route: '/admin/fiscal',
        requiredFiscalScope: 'STORE',
      },
      {
        label: 'Facturación',
        icon: 'file-text',
        route: '/admin/invoicing',
        requiredFiscalScope: 'STORE',
        // Only reached under an ORGANIZATION fiscal scope (temporary, F3b).
        fiscalReadFallback: {
          permission: 'invoicing:received:read',
          route: '/admin/invoicing/received-documents',
        },
      },
      {
        label: 'Contabilidad',
        icon: 'book-open',
        route: '/admin/accounting',
        requiredFiscalScope: 'STORE',
      },
      {
        // QUI-1113: Cartera is its own module; visibility keeps the existing
        // `cartera_*` panel_ui keys (label map in MenuFilterService).
        label: 'Cartera',
        icon: 'wallet',
        route: '/admin/cartera',
        requiredFiscalScope: 'STORE',
      },
      {
        label: 'Nómina',
        icon: 'banknote',
        route: '/admin/payroll',
        requiredFiscalScope: 'STORE',
      },
      {
        // R8 (DT-86): entry to the fiscal wizard, also once areas are active.
        // C6 (Parte C): sale del menú cuando la configuración está completa
        // (`hiddenWhenFiscalSetupComplete`); sigue abriendo por URL y desde
        // Operación fiscal › Configuración fiscal. No es el ocultado por
        // «hay un área activa» que quitaron #1624/#1612.
        // Same key and permission as the wizard route
        // (MODULE_ROUTE_ALIASES.settings, fiscalManagementGuard); hidden from
        // whoever cannot manage fiscal setup (DT-20).
        label: 'Asistente fiscal',
        icon: 'list-checks',
        route: '/admin/fiscal/wizard',
        panelUiKey: 'settings',
        requiredFiscalScope: 'STORE',
        fiscalSetupPermissions: fiscalSetupPermissionsFor('/admin/fiscal'),
        hiddenWhenFiscalSetupComplete: true,
      },
    ],
  },
  {
    label: 'Ayuda',
    icon: 'help-circle',
    children: [
      {
        label: 'Soporte',
        icon: 'circle',
        route: '/admin/help/support',
      },
      {
        label: 'PQRS',
        icon: 'message-square',
        route: '/admin/pqrs',
      },
      {
        label: 'Centro de Ayuda',
        icon: 'circle',
        route: '/admin/help/center',
      },
      {
        label: 'Videos de Capacitación',
        icon: 'video',
        route: '/admin/help/videos',
        panelUiOptOut: true,
        panelUiKey: 'help_videos',
      },
    ],
  },
  {
    // QUI-1213: the `settings` key is honored like any other module: a user
    // whose admin switched Configuración off (or a store ceiling `false`)
    // does not see it. The only exception is explicit: the owner keeps the
    // group, General and Usuarios (`ownerAlwaysVisible`), the screens needed
    // to manage users and undo a block. Usuarios keeps its role gate
    // (`canManageUsers`).
    label: 'Configuración',
    icon: 'settings',
    panelUiKey: 'settings',
    panelUiOptOut: true,
    ownerAlwaysVisible: true,
    children: [
      {
        label: 'General',
        icon: 'circle',
        route: '/admin/settings/general',
        ownerAlwaysVisible: true,
      },
      {
        label: 'Usuarios',
        icon: 'circle',
        route: '/admin/settings/users',
        ownerAlwaysVisible: true,
      },
      {
        label: 'Roles',
        icon: 'circle',
        route: '/admin/settings/roles',
      },
      {
        label: 'Métodos de Pago',
        icon: 'circle',
        route: '/admin/settings/payments',
      },
      {
        // QUI-1199: one module for print, email and WhatsApp templates. It
        // replaces «Formatos de Impresión», «Plantillas de correo» and
        // «Plantillas WhatsApp»; the key is opt-out and inherits from theirs
        // (D4), and any read permission of a tab opens it (D3).
        label: 'Plantillas',
        icon: 'layout-template',
        route: TEMPLATES_ROUTE,
        panelUiKey: TEMPLATES_PANEL_KEY,
        permissionAnyOf: TEMPLATES_ANY_READ_PERMISSION,
      },
      {
        // Vendix Print: solo para quien configura las impresoras
        // (`ADMINISTRATION_PERMISSION_ROUTES`), aunque tenga apagada Configuración o Plantillas. El resto del personal resuelve las
        // fallas desde el aviso del panel (`app-print-issues-notice`).
        label: 'Impresoras',
        icon: 'printer',
        route: PRINTERS_ROUTE,
        permissionOnly: true,
      },
      {
        // Moved from the former "Integraciones" group (one child): configured
        // once. Reuses the persisted panel_ui key of the former "Social Sales"
        // entry so stores keep their visibility without a data migration.
        label: 'Canales',
        icon: 'message-circle',
        route: '/admin/integrations/channels',
        panelUiKey: 'marketing_social_sales',
      },
      {
        // QUI-1004: a leaf without a panel key is dropped by the filter's
        // defensive fallback (only groups with children survive), so it
        // reuses the general-settings key.
        label: 'Historial de cargas',
        icon: 'circle',
        route: '/admin/settings/bulk-uploads',
        panelUiKey: 'settings_general',
      },
      // Importador universal: la entrada de menú llega en la entrega O5 (u5-01).
      {
        // QUI-1228: sessions and audit of the staff; without the permission the
        // screen has nothing to show, so the entry is not offered.
        label: 'Seguridad',
        icon: 'circle',
        route: '/admin/settings/security',
        permissionAnyOf: ['store:security:read'],
      },
      {
        // apps-f4 S2: key `settings_ai_agents` (new, not offered in the
        // panel editor yet) and opt-out (QUI-1213): visible unless switched
        // off explicitly; the parent `settings` still closes it.
        // Its real gate is still `passesAuthorizationGates` (owner/admin),
        // which runs before every case.
        label: 'Agentes IA',
        icon: 'bot',
        route: '/admin/settings/ai-agents',
        panelUiKey: 'settings_ai_agents',
        panelUiOptOut: true,
      },
      {
        label: 'Dominios',
        icon: 'circle',
        route: '/admin/settings/domains',
      },
      {
        label: 'Documentos Legales',
        icon: 'circle',
        route: '/admin/settings/legal-documents',
      },
    ],
  },
];
