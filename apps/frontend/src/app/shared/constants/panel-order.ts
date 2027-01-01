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
 * It is only the menu: the screen each person starts in follows
 * `LANDING_MODULES` (frontend, `panel-order.util.ts`).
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
  // «Tienda en línea», or the «Apps» group that takes its place when Apps is on.
  { key: 'ecommerce', children: ['apps', 'ecommerce', 'customers_crm'] },
  {
    key: 'marketing',
    children: ['marketing_promotions', 'marketing_coupons', 'marketing_loyalty', 'marketing_anuncios'],
  },
  // Industry modules, together: a store only sees the ones of its industries.
  {
    key: 'memberships',
    children: ['memberships_access', 'memberships_members', 'memberships_plans'],
  },
  {
    key: 'manufacturing',
    children: [
      'manufacturing_orders',
      'manufacturing_formulas',
      'manufacturing_settings',
    ],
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
    key: 'restaurant_ops',
    children: [
      'restaurant_ops_tables',
      'restaurant_ops_kds',
      'restaurant_ops_recipes',
      'restaurant_ops_menus',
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
    key: 'help',
    children: [
      'help_learning_routes',
      'help_support',
      'help_pqrs',
      'help_center',
      'help_videos',
    ],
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
      'settings_imports',
      'settings_security',
      'settings_ai_agents',
      'settings_domains',
      'settings_legal_documents',
    ],
  },
];

/** Panels where a person can hide entries for themselves («Mi panel»). */
export type HideablePanel = 'STORE_ADMIN' | 'ORG_ADMIN';

/**
 * What a person hid from their own menu, in `user_settings.config`, by panel
 * and with the same keys as the order. It only ever subtracts: `panel_ui`
 * (what is switched on) and the permissions are never read or written here.
 */
export const PANEL_HIDDEN_KEY = 'panel_hidden';

/**
 * Entries of the organization sidebar, by their `hideKey`. That panel has no
 * order of its own, so they are only good for hiding.
 */
export const ORG_PANEL_NODES: readonly PanelOrderNode[] = [
  { key: 'dashboard' },
  { key: 'stores', children: ['stores_all'] },
  { key: 'users' },
  { key: 'help', children: ['help_pqrs'] },
  {
    key: 'inventory',
    children: [
      'purchase_orders',
      'inventory_stock_levels',
      'inventory_locations',
      'inventory_movements',
      'inventory_suppliers',
      'inventory_transfers',
      'inventory_adjustments',
      'inventory_serials',
      'inventory_batches',
    ],
  },
  { key: 'domains' },
  { key: 'roles' },
  { key: 'audit' },
  {
    key: 'reports',
    children: ['reports_sales', 'reports_inventory', 'reports_financial'],
  },
  {
    key: 'fiscal',
    children: [
      'fiscal_operations',
      'invoicing',
      'taxes',
      'accounting',
      'cartera_dashboard',
      'payroll',
      'fiscal_wizard',
    ],
  },
  {
    key: 'settings',
    children: [
      'settings_application',
      'settings_operations',
      'settings_fiscal_scope',
      'settings_payment_methods',
    ],
  },
];

export const HIDEABLE_PANEL_NODES: Readonly<
  Record<HideablePanel, readonly PanelOrderNode[]>
> = {
  STORE_ADMIN: RECOMMENDED_PANEL_ORDER,
  ORG_ADMIN: ORG_PANEL_NODES,
};

/**
 * `panel_ui` keys that show an entry when they are not its own key: any of
 * them is enough. Empty = it has no switch of its own.
 */
export const PANEL_ENTRY_SWITCHES: Readonly<
  Record<HideablePanel, Readonly<Record<string, readonly string[]>>>
> = {
  STORE_ADMIN: {
    orders_agenda: ['orders_reservations', 'orders_scheduled'],
    orders_payment_requests: ['orders_reservations'],
    hospitality_front_desk: ['hospitality_reservations'],
    hospitality_rack: ['hospitality_reservations'],
    hospitality_payment_requests: ['hospitality_reservations'],
    hospitality_housekeeping: ['hospitality_rooms'],
    hospitality_night_audit: ['hospitality_reservations'],
    hospitality_compliance: ['hospitality_reservations'],
    customers_ads: ['customers_segments'],
    finance: [],
    manufacturing: ['manufacturing', 'restaurant_ops_production'],
    manufacturing_orders: ['manufacturing_orders', 'restaurant_ops_production'],
    fiscal_wizard: ['settings'],
    reports_hospitality: ['hospitality_reservations'],
    help_learning_routes: ['help_center'],
    settings_printers: [],
    settings_bulk_uploads: ['settings_general'],
  },
  ORG_ADMIN: {
    stores: [],
    stores_all: ['stores'],
    inventory: [],
    roles: ['settings_roles'],
    reports: [],
    fiscal: [],
    fiscal_wizard: ['fiscal_operations'],
    settings_application: ['settings_application', 'settings'],
    settings_operations: ['settings_operations', 'settings'],
    settings_fiscal_scope: ['settings_fiscal_scope', 'settings'],
    settings_payment_methods: ['settings_payment_methods', 'settings'],
  },
};

/** Entries the owner always keeps, so they can never lock themselves out. */
export const OWNER_KEPT_ENTRIES: Readonly<
  Record<HideablePanel, readonly string[]>
> = {
  STORE_ADMIN: ['settings', 'settings_general', 'settings_users'],
  ORG_ADMIN: ['settings', 'settings_application'],
};
