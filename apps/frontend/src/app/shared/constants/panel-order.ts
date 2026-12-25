/**
 * QUI-1392 · Recommended order of the STORE_ADMIN panel, the ONLY source for
 * the sidebar and for the screens that order it.
 *
 * Two byte-identical copies (`panel-order.parity.spec.ts` fails on drift):
 *   - apps/backend/src/common/access/panel-order.ts  (canonical)
 *   - apps/frontend/src/app/shared/constants/panel-order.ts
 *
 * Keys are the `orderKey` of each sidebar entry, unique inside their group.
 * They match the `panel_ui` key when only one entry of the group uses it; they
 * say nothing about visibility. The backend accepts only these keys.
 *
 * Adding a module: put its key here, where new stores should see it. Orders
 * already saved are not touched: the entry shows up next to its neighbor.
 *
 * Pure data: no imports.
 */
export interface PanelOrderNode {
  readonly key: string;
  readonly children?: readonly string[];
}

/** Saved order. A list that is absent or empty follows the next source. */
export interface PanelOrder {
  modules: string[];
  submodules: Record<string, string[]>;
}

/** Key of the order in `store_settings.settings` and `user_settings.config`. */
export const PANEL_ORDER_KEY = 'panel_order';

export const RECOMMENDED_PANEL_ORDER: readonly PanelOrderNode[] = [
  { key: 'dashboard' },
  { key: 'pos' },
  {
    key: 'orders',
    children: [
      'orders_sales',
      'payments',
      'orders_purchase_orders',
      'orders_quotations',
      'orders_contracts',
      'orders_layaway',
      'orders_agenda',
      'orders_payment_requests',
      'orders_service_stations',
    ],
  },
  // Industry modules: a store only sees the ones of its industries.
  {
    key: 'restaurant_ops',
    children: [
      'restaurant_ops_tables',
      'restaurant_ops_kds',
      'restaurant_ops_production',
      'restaurant_ops_recipes',
      'restaurant_ops_menus',
    ],
  },
  {
    key: 'manufacturing',
    children: [
      'manufacturing_formulas',
      'manufacturing_orders',
      'manufacturing_settings',
    ],
  },
  {
    key: 'memberships',
    children: ['memberships_access', 'memberships_members', 'memberships_plans'],
  },
  {
    key: 'hospitality',
    children: [
      'hospitality_front_desk',
      'hospitality_rack',
      'hospitality_payment_requests',
      'hospitality_rooms',
      'hospitality_rates',
      'hospitality_housekeeping',
      'hospitality_night_audit',
      'hospitality_compliance',
    ],
  },
  {
    key: 'products',
    children: [
      'products_list',
      'products_categories',
      'products_brands',
      'products_option_groups',
      'settings_price_tiers',
    ],
  },
  {
    key: 'customers',
    children: [
      'customers_all',
      'customers_inbox',
      'customers_pipeline',
      'customers_tasks',
      'customers_segments',
      'customers_ads',
      'customers_reviews',
      'customers_data_collection',
      'customers_crm',
    ],
  },
  {
    key: 'inventory',
    children: [
      'inventory_pop',
      'inventory_adjustments',
      'inventory_transfers',
      'inventory_movements',
      'inventory_locations',
      'inventory_suppliers',
      'inventory_serials',
    ],
  },
  {
    key: 'dispatch',
    children: [
      'orders_dispatch_notes',
      'orders_dispatch_routes',
      'settings_shipping',
      'dispatch_fleet',
    ],
  },
  // «Tienda en línea», or the «Apps» group that takes its place when Apps is on.
  { key: 'ecommerce', children: ['apps', 'ecommerce', 'customers_crm'] },
  {
    key: 'marketing',
    children: ['marketing_promotions', 'marketing_coupons', 'marketing_anuncios'],
  },
  {
    key: 'finance',
    children: [
      'settings_cash_registers',
      'expenses',
      'taxes',
      'fiscal_operations',
      'invoicing',
      'accounting',
      'cartera_dashboard',
      'payroll',
      'fiscal_wizard',
    ],
  },
  {
    key: 'reports',
    children: [
      'reports_overview',
      'reports_sales',
      'reports_inventory',
      'reports_products',
      'reports_purchases',
      'reports_customers',
      'reports_reviews',
      'reports_financial',
      'reports_payments',
      'reports_accounting',
      'reports_payroll',
      'reports_attendance',
      'reports_dispatch',
      'reports_hospitality',
    ],
  },
  {
    key: 'analytics',
    children: [
      'analytics_overview',
      'analytics_sales',
      'analytics_inventory',
      'analytics_products',
      'analytics_purchases',
      'analytics_customers',
      'analytics_reviews',
      'analytics_financial',
      'analytics_payments',
      'analytics_dispatch',
    ],
  },
  {
    key: 'documents',
    children: [
      'documents_dossiers',
      'documents_search',
      'documents_folders',
      'documents_expiring',
      'documents_retention',
      'documents_templates',
    ],
  },
  {
    key: 'flows',
    children: [
      'flows_list',
      'flows_inbox',
      'flows_board',
      'flows_insights',
      'flows_templates',
      'flows_records',
      'flows_connectors',
      'flows_integrations',
      'flows_usage',
      'flows_audit',
      'flows_exports',
      'flows_help',
    ],
  },
  {
    key: 'help',
    children: ['help_support', 'help_pqrs', 'help_center', 'help_videos'],
  },
  {
    key: 'settings',
    children: [
      'settings_general',
      'settings_users',
      'settings_roles',
      'settings_payments',
      'settings_templates',
      'settings_printers',
      'marketing_social_sales',
      'settings_bulk_uploads',
      'settings_security',
      'settings_ai_agents',
      'settings_domains',
      'settings_legal_documents',
    ],
  },
];
