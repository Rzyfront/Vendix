import { PRINTERS_ROUTE } from '../../private/modules/store/settings/center/settings-center.constant';
import { APP_MODULES, AppModule } from './app-modules.constant';

/**
 * A store module as Vexi needs to talk about it: what it is called, what it is
 * for, and — the part the repo never had in one place — where it lives.
 */
export interface StoreModuleCatalogEntry {
  /** `panel_ui` key. The join key for every visibility layer. */
  key: string;
  /** Spanish label as rendered in the sidebar. */
  label: string;
  /** Absolute router path, already resolved past legacy redirects. */
  route: string;
  /** One line on what the module does, for the model to paraphrase. */
  description: string;
  /** Present on submodules; the `key` of the group they hang from. */
  parentKey?: string;
}

/**
 * `panel_ui` key → canonical absolute route.
 *
 * This map is the missing third source. `APP_MODULES` has keys, labels and
 * descriptions but no routes; the sidebar has labels and routes but no keys;
 * `MenuFilterService.moduleKeyMap` joins the first two **by Spanish label**,
 * which is why the join is already broken in production — "Inventario",
 * "Productos", "Clientes", "Reseñas", "Compras", "Ventas", "Resumen",
 * "Financiero", "Contabilidad" and "Nómina" each name two different sidebar
 * entries (the module itself and its analytics/reports tab). Keying on the
 * `panel_ui` key instead makes the join total and unambiguous.
 *
 * Parent groups have no route of their own in the sidebar, so they point at
 * their most useful child: sending the user to "Inventario" has to land
 * somewhere, and a dead group header is a worse answer than its first tab.
 *
 * Routes are the **canonical** ones. Several older flat paths still resolve
 * via `redirectTo` (`/admin/accounting/aging` → `cartera/aging`,
 * `/admin/taxes/ica` → `accounting/taxes/ica`); this map records the target,
 * not the redirect, so Vexi never navigates through a bounce.
 */
export const MODULE_ROUTES: Record<string, string> = {
  dashboard: '/admin/dashboard',
  pos: '/admin/pos',

  // Productos
  products: '/admin/products',
  products_list: '/admin/products',
  products_categories: '/admin/products/categories',
  products_brands: '/admin/products/brands',
  products_option_groups: '/admin/products/option-groups',
  settings_price_tiers: '/admin/price-tiers',

  ecommerce: '/admin/ecommerce',
  // Apps catalog and every app view `/admin/apps/:kind` (apps-vistas-f1 S3).
  apps: '/admin/apps',

  // Órdenes
  orders: '/admin/orders/sales',
  orders_sales: '/admin/orders/sales',
  orders_purchase_orders: '/admin/orders/purchase-orders',
  orders_quotations: '/admin/orders/quotations',
  // Contratos de obra (A.2, ADR-02). La pagina llega con C.2; la ruta
  // canonica se reserva desde ahora para que `resolveKeysForRoute` y
  // `panelUiGuard` cubran la URL en cuanto exista.
  orders_contracts: '/admin/orders/contracts',
  orders_layaway: '/admin/orders/layaway',
  // QUI-1197: módulo Pagos (pestañas y detalle bajo el mismo prefijo).
  payments: '/admin/payments',
  orders_reservations: '/admin/reservations',
  orders_scheduled: '/admin/scheduled-orders',
  orders_service_stations: '/admin/services/stations',

  // Despacho
  dispatch: '/admin/orders/dispatch-notes',
  orders_dispatch_notes: '/admin/orders/dispatch-notes',
  orders_dispatch_routes: '/admin/orders/rutas',
  settings_shipping: '/admin/settings/shipping',
  dispatch_fleet: '/admin/orders/fleet',

  // Inventario
  inventory: '/admin/inventory/pop',
  inventory_pop: '/admin/inventory/pop',
  inventory_adjustments: '/admin/inventory/adjustments',
  inventory_locations: '/admin/inventory/locations',
  inventory_suppliers: '/admin/inventory/suppliers',
  inventory_movements: '/admin/inventory/movements',
  inventory_transfers: '/admin/inventory/transfers',
  inventory_serials: '/admin/inventory/serials',

  // Clientes
  customers: '/admin/customers/all',
  customers_all: '/admin/customers/all',
  customers_inbox: '/admin/customers/inbox',
  customers_pipeline: '/admin/customers/pipeline',
  customers_tasks: '/admin/customers/tasks',
  customers_segments: '/admin/customers/segments',
  customers_reviews: '/admin/customers/reviews',
  customers_data_collection: '/admin/data-collection',
  // Landing de captación: its view is the landing app since apps-vistas-f1
  // (S4). Longest prefix wins, so `/admin/apps/landing` is governed by
  // `customers_crm` and every other `/admin/apps/:kind` by `apps`.
  customers_crm: '/admin/apps/landing',

  // Marketing
  marketing: '/admin/marketing/promotions',
  marketing_promotions: '/admin/marketing/promotions',
  marketing_coupons: '/admin/marketing/coupons',
  marketing_loyalty: '/admin/marketing/loyalty',
  marketing_anuncios: '/admin/marketing/anuncios',
  marketing_email_templates: '/admin/marketing/email-templates',
  // Configuración → Conectores (key kept from the former Social Sales module)
  marketing_social_sales: '/admin/integrations/connectors',

  // Analíticas
  analytics: '/admin/analytics/overview',
  analytics_overview: '/admin/analytics/overview',
  analytics_sales: '/admin/analytics/sales',
  analytics_purchases: '/admin/analytics/purchases',
  analytics_reviews: '/admin/analytics/reviews',
  analytics_inventory: '/admin/analytics/inventory',
  analytics_products: '/admin/analytics/products',
  analytics_customers: '/admin/analytics/customers',
  analytics_financial: '/admin/analytics/financial',
  analytics_dispatch: '/admin/analytics/dispatch',

  expenses: '/admin/expenses',

  // Restaurante
  restaurant_ops: '/admin/restaurant-ops/tables',
  restaurant_ops_recipes: '/admin/restaurant-ops/recipes',
  restaurant_ops_kds: '/admin/restaurant-ops/kds',
  restaurant_ops_tables: '/admin/restaurant-ops/tables',
  restaurant_ops_menus: '/admin/restaurant-ops/menus',

  // Producción (QUI-1532): manufacturing and restaurants share the orders.
  manufacturing: '/admin/manufacturing/orders',
  restaurant_ops_production: '/admin/manufacturing/orders',
  manufacturing_formulas: '/admin/manufacturing/formulas',
  manufacturing_orders: '/admin/manufacturing/orders',
  manufacturing_settings: '/admin/manufacturing/settings',

  // Membresías
  memberships: '/admin/memberships/members',
  memberships_plans: '/admin/memberships/plans',
  memberships_members: '/admin/memberships/members',
  memberships_access: '/admin/memberships/access',

  // Hotelería
  hospitality: '/admin/hospitality/rooms',
  hospitality_rooms: '/admin/hospitality/rooms',
  hospitality_reservations: '/admin/hospitality/front-desk',
  hospitality_rates: '/admin/hospitality/rates',

  // Administración (flujos-documental S1). P5.7: one key per sidebar child.
  flows: '/admin/workflows',
  flows_list: '/admin/workflows',
  flows_inbox: '/admin/workflows/inbox',
  flows_board: '/admin/workflows/board',
  flows_insights: '/admin/workflows/insights',
  flows_templates: '/admin/workflows/templates',
  flows_records: '/admin/workflows/records',
  flows_connectors: '/admin/workflows/connectors',
  flows_integrations: '/admin/workflows/integrations',
  flows_usage: '/admin/workflows/usage',
  flows_audit: '/admin/workflows/audit',
  flows_exports: '/admin/workflows/exports',
  flows_help: '/admin/workflows/help',
  documents: '/admin/documents',
  documents_dossiers: '/admin/documents',
  documents_search: '/admin/documents/search',
  documents_folders: '/admin/documents/folders',
  documents_expiring: '/admin/documents/expiring',
  documents_retention: '/admin/documents/retention',
  documents_templates: '/admin/documents/templates',

  // Facturación electrónica
  invoicing: '/admin/invoicing',
  invoicing_invoices: '/admin/invoicing/invoices',
  invoicing_resolutions: '/admin/invoicing/resolutions',
  invoicing_dian_config: '/admin/invoicing/dian-config',

  reports: '/admin/reports/overview',
  reports_dispatch: '/admin/reports/dispatch',

  // Contabilidad. Los sub-tabs viven bajo super-pestañas
  // (configuration / cartera / taxes); las rutas planas antiguas redirigen.
  accounting: '/admin/accounting',
  accounting_journal_entries: '/admin/accounting/journal-entries',
  accounting_chart_of_accounts: '/admin/accounting/chart-of-accounts',
  accounting_fiscal_periods: '/admin/accounting/fiscal-periods',
  accounting_account_mappings: '/admin/accounting/configuration/mappings',
  accounting_flows_dashboard: '/admin/accounting/configuration/flows',
  cartera_dashboard: '/admin/cartera/dashboard',
  cartera_receivables: '/admin/cartera/receivables',
  cartera_payables: '/admin/cartera/payables',
  cartera_aging: '/admin/cartera/aging',
  accounting_withholding_tax: '/admin/accounting/taxes/withholding',
  accounting_exogenous: '/admin/accounting/taxes/exogenous',
  taxes_ica: '/admin/accounting/taxes/ica',
  taxes: '/admin/taxes',

  // Nómina
  payroll: '/admin/payroll',
  payroll_employees: '/admin/payroll/employees',
  payroll_runs: '/admin/payroll/runs',
  payroll_settlements: '/admin/payroll/settlements',
  payroll_novelties: '/admin/payroll/novelties',
  payroll_advances: '/admin/payroll/advances',
  payroll_pila: '/admin/payroll/pila',
  payroll_settings: '/admin/payroll/settings',

  // Operación fiscal
  fiscal_operations: '/admin/fiscal',
  fiscal_dashboard: '/admin/fiscal/dashboard',
  fiscal_obligations: '/admin/fiscal/obligations',
  fiscal_declarations: '/admin/fiscal/declarations',
  fiscal_close: '/admin/fiscal/close',
  fiscal_audit: '/admin/fiscal/audit',
  fiscal_rules: '/admin/fiscal/rules',

  // Configuración
  settings: '/admin/settings/general',
  settings_general: '/admin/settings/general',
  settings_payments: '/admin/settings/payments',
  settings_print_formats: '/admin/settings/print-formats',
  // QUI-1199: Configuración → Plantillas (print, email and WhatsApp tabs).
  settings_templates: '/admin/settings/templates',
  settings_imports: '/admin/settings/imports',
  settings_appearance: '/admin/settings/appearance',
  settings_security: '/admin/settings/security',
  settings_domains: '/admin/settings/domains',
  settings_legal_documents: '/admin/settings/legal-documents',
  settings_users: '/admin/settings/users',
  settings_roles: '/admin/settings/roles',
  settings_cash_registers: '/admin/cash-registers',

  // Ayuda
  help: '/admin/help/center',
  help_support: '/admin/help/support',
  help_pqrs: '/admin/pqrs',
  help_center: '/admin/help/center',
  help_videos: '/admin/help/videos',
};

/**
 * Extra routes governed by a module key besides its canonical `MODULE_ROUTES`
 * entry. Only the route-to-key index of the URL guard reads them (longest
 * prefix wins); Vexi navigation and the catalog keep the canonical route.
 *
 * `/admin/apps/ecommerce` hosts the online store inside Apps (apps-f2 S1), so
 * it answers to `ecommerce`, not to `apps`.
 */
export const MODULE_ROUTE_ALIASES: Record<string, string[]> = {
  ecommerce: ['/admin/apps/ecommerce'],
  // QUI-1532: the group also governs its screens, and the kitchen orders keep
  // the key they had under `/admin/restaurant-ops/production`.
  manufacturing: ['/admin/manufacturing/formulas', '/admin/manufacturing/settings'],
  restaurant_ops_production: ['/admin/manufacturing/kitchen'],
  // F3-R3: `/admin/invoicing/activation` answers to `invoicing` (the prefix
  // `/admin/invoicing`), the same key as the Facturación entry, so whoever sees
  // Facturación opens it. The access gate keeps its own plan-exempt index
  // (`MODULE_GATE_ROUTES`).
  // QUI-680 (review P2-1): the fiscal wizard and its activation panel are
  // onboarding (they were `/admin/settings/fiscal`), open on every plan:
  // `settings` is plan exempt and wins over `fiscal_operations: '/admin/fiscal'`
  // (longest prefix) in the enforced URL index and in the access gate alike.
  // Why `settings` (also for panel_ui): the wizard is guarded by
  // `fiscalManagementGuard`, i.e. the `*:settings:fiscal_status:write`
  // permission, a Settings permission; whoever may run it administers
  // Settings, not the fiscal operation tabs (`fiscal_operations`).
  settings: ['/admin/fiscal/wizard', '/admin/fiscal/activation'],
  // P5.7: the parent key also governs every child route, so switching off
  // "Flujos" or "Documentos" closes the whole group. An instance opens from
  // "Mis tareas", the boards and the dossiers: it answers only to `flows`,
  // never to the `flows_list` child.
  flows: [
    '/admin/workflows/instances',
    '/admin/workflows/inbox',
    '/admin/workflows/board',
    '/admin/workflows/insights',
    '/admin/workflows/templates',
    '/admin/workflows/records',
    '/admin/workflows/connectors',
    '/admin/workflows/integrations',
    '/admin/workflows/usage',
    '/admin/workflows/audit',
    '/admin/workflows/exports',
    '/admin/workflows/help',
  ],
  documents: [
    '/admin/documents/search',
    '/admin/documents/folders',
    '/admin/documents/expiring',
    '/admin/documents/retention',
    '/admin/documents/templates',
  ],
};

/**
 * Routes governed by alternative module keys: the route opens when ANY of its
 * keys is open (OR), unlike a route whose keys are parent and child (AND).
 * Being more specific than the canonical route of its section, it only widens
 * that exact screen; the rest of the section keeps its own key.
 *
 * QUI-1063: the payment requests screen confirms both service bookings and
 * online hotel reservations, so a hotel-only store (no `orders_reservations`,
 * service industry only) opens it through `hospitality_reservations`. The
 * rest of `/admin/reservations/*` stays on `orders_reservations`.
 */
export const MODULE_ROUTE_ANY_OF: Record<string, string[]> = {
  '/admin/reservations/payment-requests': [
    'orders_reservations',
    'hospitality_reservations',
  ],
  // QUI-1532: one list for the plant and the kitchen orders.
  '/admin/manufacturing/orders': ['manufacturing_orders', 'restaurant_ops_production'],
  // u5-05: one history for the importer and the template loads. Whoever turned
  // the importer off still opens it from «Historial de cargas».
  '/admin/settings/imports/history': ['settings_imports', 'settings_general'],
};

/**
 * Routes apps-f4 (S3) adds to the access-gate index so that no STORE_ADMIN
 * route is left without a key. Longest prefix wins, so a section root
 * (`/admin/orders`) governs every detail page under it.
 *
 * They are kept apart from `MODULE_ROUTES`/`MODULE_ROUTE_ALIASES` on purpose:
 * the URL guard keeps enforcing only the pre-F4 index, and these routes only
 * feed `canSeeKey` in audit mode. Before F4 nobody was stopped at these URLs,
 * so enforcing them now would block live stores; the audit log measures what
 * they would block. F5 merges them into the enforced index after the backfill.
 *
 * Keys that exist only here (`vex`, `subscription`, `consultations`,
 * `reports_*`, `analytics_payments`, `settings_ai_agents`) are also new in the
 * positive map and are not offered in the "Módulos del Panel" editor yet (F5).
 */
export const MODULE_GATE_ROUTES: Record<string, string[]> = {
  vex: ['/admin/vex'],
  subscription: ['/admin/subscription'],
  consultations: ['/admin/consultations'],
  products: ['/admin/products'],
  orders: ['/admin/orders'],
  // Agenda unificada F1: Órdenes → Agenda reúne Reservas y Pedidos
  // programados; la gobiernan las dos keys (OR en `applyAccessGate`).
  orders_reservations: ['/admin/orders/agenda'],
  orders_scheduled: ['/admin/orders/agenda'],
  inventory: ['/admin/inventory'],
  customers: ['/admin/customers'],
  marketing: ['/admin/marketing'],
  marketing_social_sales: ['/admin/integrations'],
  analytics: ['/admin/analytics'],
  analytics_payments: ['/admin/analytics/payments'],
  reports: ['/admin/reports'],
  reports_overview: ['/admin/reports/overview'],
  reports_sales: ['/admin/reports/sales'],
  reports_inventory: ['/admin/reports/inventory'],
  reports_products: ['/admin/reports/products'],
  reports_purchases: ['/admin/reports/purchases'],
  reports_customers: ['/admin/reports/customers'],
  reports_reviews: ['/admin/reports/reviews'],
  reports_financial: ['/admin/reports/financial'],
  reports_payments: ['/admin/reports/payments'],
  reports_accounting: ['/admin/reports/accounting'],
  reports_payroll: ['/admin/reports/payroll'],
  reports_attendance: ['/admin/reports/attendance'],
  // The fiscal wizard routes answer to `settings` through
  // `MODULE_ROUTE_ALIASES` (QUI-680), which this index also reads.
  // QUI-1228: `settingsCenterGuard` decides who opens `/admin/configuracion`.
  settings: ['/admin/settings', '/admin/configuracion'],
  settings_ai_agents: ['/admin/settings/ai-agents'],
  help: ['/admin/help'],
  restaurant_ops: ['/admin/restaurant-ops'],
  manufacturing: ['/admin/manufacturing'],
  restaurant_ops_production: [
    '/admin/manufacturing',
    '/admin/manufacturing/formulas',
    '/admin/manufacturing/settings',
  ],
  memberships: ['/admin/memberships'],
  hospitality: ['/admin/hospitality'],
  hospitality_reservations: [
    '/admin/hospitality/front-desk',
    '/admin/hospitality/rack',
    // Agenda F4: hotel reports (and the night audit) live in Reportes →
    // Hotelería but answer to the hotel key, not to `reports`.
    '/admin/reports/hospitality',
  ],
  hospitality_rooms: ['/admin/hospitality/housekeeping'],
  flows: ['/admin/workflows'],
  documents: ['/admin/documents'],
  // QUI-1113: the Cartera shell (redirects to its dashboard) answers to the
  // same key as its menu item; each sub-tab keeps its own `cartera_*` key.
  cartera_dashboard: ['/admin/cartera'],
};

/**
 * ORG_ADMIN `panel_ui` key → routes (apps-f4 S3/S5). The organization panel
 * had no URL guard before F4; `orgPanelUiGuard` resolves through this map and,
 * in audit mode, only records.
 */
export const ORG_MODULE_ROUTES: Record<string, string[]> = {
  dashboard: ['/admin/dashboard'],
  stores: ['/admin/stores'],
  help_pqrs: ['/admin/support/pqrs'],
  users: ['/admin/users'],
  orders: ['/admin/orders'],
  audit: ['/admin/audit'],
  settings_application: ['/admin/config', '/admin/config/application'],
  settings_payment_methods: ['/admin/config/payment-methods'],
  domains: ['/admin/domains'],
  settings_roles: ['/admin/roles'],
  accounting: ['/admin/accounting'],
  // QUI-1113: Cartera is its own Fiscal module, gated by its menu key.
  cartera_dashboard: ['/admin/cartera'],
  inventory: ['/admin/inventory'],
  inventory_stock_levels: ['/admin/inventory/stock-levels'],
  inventory_locations: ['/admin/inventory/locations'],
  inventory_movements: ['/admin/inventory/movements'],
  inventory_suppliers: ['/admin/inventory/suppliers'],
  inventory_transfers: ['/admin/inventory/transfers'],
  inventory_adjustments: ['/admin/inventory/adjustments'],
  inventory_serials: ['/admin/inventory/serial-numbers'],
  inventory_batches: ['/admin/inventory/batches'],
  reports: ['/admin/reports'],
  reports_sales: ['/admin/reports/sales'],
  reports_inventory: ['/admin/reports/inventory'],
  reports_financial: ['/admin/reports/financial'],
  fiscal_operations: ['/admin/fiscal'],
  // F6-R4: Impuestos of the organization (read-only until F7c).
  taxes: ['/admin/taxes'],
  purchase_orders: ['/admin/purchase-orders'],
  invoicing: ['/admin/invoicing'],
  // QUI-680: fiscal onboarding (activation wizard, DIAN config, resolutions) is
  // open on every plan (since QUI-1092 no plan blocks any module); the plan only stops emission.
  invoicing_dian_config: ['/admin/invoicing/activation', '/admin/invoicing/dian-config'],
  invoicing_resolutions: ['/admin/invoicing/resolutions'],
  // QUI-680b: accounting configuration is fiscal onboarding, open on every
  // plan (since QUI-1092 no plan blocks any module); longest prefix wins over `accounting`.
  // Journal entries, taxes and consolidation stay on `accounting`.
  accounting_chart_of_accounts: ['/admin/accounting/chart-of-accounts'],
  accounting_fiscal_periods: ['/admin/accounting/fiscal-periods'],
  accounting_account_mappings: [
    '/admin/accounting/configuration/mappings',
    '/admin/accounting/account-mappings',
  ],
  // The org payroll settings are a section of the `/admin/payroll` screen (no
  // own route): they stay on `payroll`; the fiscal wizard configures them.
  payroll: ['/admin/payroll'],
  subscription: ['/admin/subscriptions'],
  settings_operating_scope: ['/admin/settings/operating-scope'],
  settings_fiscal_scope: ['/admin/settings/fiscal-scope'],
  // QUI-680: fiscal wizard and activation panel, open on every plan (see the
  // store index).
  settings: ['/admin/fiscal/wizard', '/admin/fiscal/activation'],
};

/**
 * QUI-1199: modules whose screen moved into Configuración → Plantillas.
 * Vexi and the catalog navigate straight to the new URL instead of bouncing
 * through the legacy redirect. `MODULE_ROUTES` keeps the legacy path on purpose:
 * it is also the route-to-key index of the URL guard (longest prefix wins), and
 * pointing it under `/admin/settings/templates` would make the old
 * `settings_print_formats` / `marketing_email_templates` keys govern the new
 * screens instead of `settings_templates`.
 */
export const MODULE_CATALOG_ROUTE_OVERRIDES: Readonly<Record<string, string>> = {
  settings_print_formats: '/admin/settings/templates/print',
  marketing_email_templates: '/admin/settings/templates/email',
};

function flatten(
  modules: AppModule[],
  parentKey: string | undefined,
  into: StoreModuleCatalogEntry[],
): void {
  for (const module of modules) {
    const route = MODULE_CATALOG_ROUTE_OVERRIDES[module.key] ?? MODULE_ROUTES[module.key];
    // A module with no route is not addressable, so it cannot be offered as a
    // destination. It is skipped rather than emitted with an empty route: the
    // spec asserts the catalog has no orphans, and a silent `''` would let a
    // missing entry reach `ui_navigate` as a navigation to nowhere.
    if (route) {
      into.push({
        key: module.key,
        label: module.label,
        route,
        description: module.description ?? module.label,
        ...(parentKey ? { parentKey } : {}),
      });
    }
    if (module.children?.length) {
      flatten(module.children, module.key, into);
    }
  }
}

/**
 * Flat catalog of every addressable STORE_ADMIN module.
 *
 * Derived, not hand-written: labels and descriptions come from `APP_MODULES`
 * (the same source the "Módulos del Panel" editor renders), routes come from
 * `MODULE_ROUTES`. Adding a module to `APP_MODULES` and giving it a route is
 * all it takes for Vexi to know about it — there is no third list to remember.
 */
export const STORE_MODULE_CATALOG: StoreModuleCatalogEntry[] = (() => {
  const entries: StoreModuleCatalogEntry[] = [];
  flatten(APP_MODULES.STORE_ADMIN, undefined, entries);
  // Not a module that can be switched off: only its permission opens it.
  entries.push({
    key: 'settings_printers',
    label: 'Impresoras',
    route: PRINTERS_ROUTE,
    description: 'Vendix Print: imprime directo en cada impresora, sin el cuadro del navegador',
    parentKey: 'settings',
  });
  return entries;
})();

/** Index by `panel_ui` key, for the O(1) lookups the UI dispatcher needs. */
export const STORE_MODULE_BY_KEY: Record<string, StoreModuleCatalogEntry> =
  STORE_MODULE_CATALOG.reduce(
    (acc, entry) => {
      acc[entry.key] = entry;
      return acc;
    },
    {} as Record<string, StoreModuleCatalogEntry>,
  );

/** Previous names (normalized) people still use for a renamed module. */
const FORMER_MODULE_LABELS: Record<string, string> = {
  canales: 'marketing_social_sales',
  'caja registradora': 'settings_cash_registers',
  manufactura: 'manufacturing',
  planta: 'manufacturing_settings',
  'operaciones de restaurante': 'restaurant_ops',
  'vendix print': 'settings_printers',
};

/**
 * Best-effort resolution of free text ("punto de compra", "compras", "pop")
 * onto a module. Used when the model passes a name instead of a key.
 *
 * Deliberately conservative: exact key, then exact label, then a single
 * unambiguous substring hit. An ambiguous match returns `null` so the caller
 * asks instead of guessing — landing the user in the wrong module is worse
 * than one extra question.
 */
export function resolveStoreModule(
  query: string,
): StoreModuleCatalogEntry | null {
  const needle = query
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
  if (!needle) return null;

  const normalize = (value: string) =>
    value
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '');

  const byKey = STORE_MODULE_BY_KEY[query.trim()];
  if (byKey) return byKey;

  const formerKey = FORMER_MODULE_LABELS[needle];
  if (formerKey) return STORE_MODULE_BY_KEY[formerKey] ?? null;

  const exactLabel = STORE_MODULE_CATALOG.filter(
    (entry) => normalize(entry.label) === needle,
  );
  if (exactLabel.length === 1) return exactLabel[0];

  const partial = STORE_MODULE_CATALOG.filter(
    (entry) =>
      normalize(entry.label).includes(needle) ||
      normalize(entry.key).includes(needle),
  );
  return partial.length === 1 ? partial[0] : null;
}
