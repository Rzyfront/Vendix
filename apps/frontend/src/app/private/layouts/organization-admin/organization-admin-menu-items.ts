import { MenuItem } from '../../../shared/components/sidebar/sidebar.component';
import { fiscalSetupPermissionsFor } from '../../../core/models/fiscal-status.model';

/**
 * F6 (S9): children of the organization «Fiscal» group, exported for the
 * layout spec and the route spec. Permission names are the exact ones of
 * `permissions-roles.seed.ts`.
 */
export const ORG_FISCAL_MENU_CHILDREN: MenuItem[] = [
  {
    label: 'Operación fiscal',
    icon: 'clipboard-list',
    route: '/admin/fiscal',
    hideKey: 'fiscal_operations',
    panelUiKey: 'fiscal_operations',
    panelUiOptOut: true,
    permissionAnyOf: [
      'organization:fiscal:dashboard:read',
      'organization:fiscal:supervise',
      'organization:fiscal:obligations:read',
      'organization:fiscal:declarations:read',
      'organization:fiscal:close:read',
      'organization:fiscal:evidence:read',
      'organization:fiscal:history:read',
      'organization:fiscal:rules:read',
    ],
  },
  {
    label: 'Facturación',
    icon: 'receipt',
    route: '/admin/invoicing',
    hideKey: 'invoicing',
    panelUiKey: 'invoicing',
    panelUiOptOut: true,
    permissionAnyOf: [
      'organization:invoicing:read',
      'organization:invoicing:resolutions:read',
      'organization:invoicing:dian:read',
      'organization:invoicing:received:read',
    ],
  },
  {
    label: 'Impuestos de venta',
    icon: 'receipt',
    route: '/admin/taxes',
    hideKey: 'taxes',
    panelUiKey: 'taxes',
    panelUiOptOut: true,
    permissionAnyOf: ['organization:taxes:read'],
  },
  {
    label: 'Contabilidad',
    icon: 'book-open',
    route: '/admin/accounting',
    hideKey: 'accounting',
    panelUiKey: 'accounting',
    panelUiOptOut: true,
    permissionAnyOf: [
      'organization:accounting:chart_of_accounts:read',
      'organization:accounting:journal_entries:read',
      'organization:accounting:fiscal_periods:read',
      'organization:accounting:account_mappings:read',
    ],
  },
  {
    label: 'Cartera',
    icon: 'wallet',
    route: '/admin/cartera',
    hideKey: 'cartera_dashboard',
    panelUiKey: 'cartera_dashboard',
    panelUiOptOut: true,
    permissionAnyOf: [
      'organization:accounts_receivable:read',
      'organization:accounts_payable:read',
    ],
  },
  {
    label: 'Nómina',
    icon: 'banknote',
    route: '/admin/payroll',
    hideKey: 'payroll',
    panelUiKey: 'payroll',
    panelUiOptOut: true,
    permissionAnyOf: [
      'organization:payroll:read',
      'organization:payroll:settings:read',
      'organization:payroll:reports:read',
      // F7b: operating payroll from the organization (employees, runs).
      'organization:payroll:employees:read',
      'organization:payroll:runs:read',
    ],
  },
  {
    // DT-86 (R13): the wizard Estrella named in Phase 0, visible with any
    // area state (DT-20: who opens it does not change). C6 (Parte C): sale del
    // menú con la configuración completa (`hiddenWhenFiscalSetupComplete`);
    // la URL sigue abriendo. Same requirement as
    // its route (`fiscalManagementGuard`): owner, trusted role or
    // `organization:settings:fiscal_status:write`. Configures the entity
    // through `organization/settings/fiscal-status`.
    label: 'Asistente fiscal',
    icon: 'list-checks',
    route: '/admin/fiscal/wizard',
    hideKey: 'fiscal_wizard',
    panelUiKey: 'fiscal_operations',
    panelUiOptOut: true,
    fiscalSetupPermissions: fiscalSetupPermissionsFor('/admin/fiscal'),
    hiddenWhenFiscalSetupComplete: true,
  },
];

/**
 * Every entry of the organization panel sidebar, before the panel_ui filter.
 * Kept out of the layout (like `STORE_ADMIN_MENU_ITEMS`) so `orgPanelUiGuard`
 * can apply the same opt-out verdict to a direct link before the layout
 * mounts (QUI-1213). The layout appends the stores dynamically.
 */
export const ORG_ADMIN_MENU_ITEMS: MenuItem[] = [
  {
    label: 'Panel Principal',
    icon: 'home',
    route: '/admin/dashboard',
    hideKey: 'dashboard',
  },
  {
    label: 'Tiendas',
    icon: 'store',
    hideKey: 'stores',
    children: [
      {
        label: 'Ver Todas las Tiendas',
        icon: '',
        route: '/admin/stores',
        hideKey: 'stores_all',
        panelUiKey: 'stores',
        panelUiOptOut: true,
      },
    ],
  },
  {
    label: 'Usuarios',
    icon: 'users',
    route: '/admin/users',
    hideKey: 'users',
  },
  {
    // Aggregated PQR oversight across all stores in the requesting
    // org. Read-only at the org-admin level — response work happens
    // per-store. Group with a single child ("PQRs") so the entry
    // matches the super-admin sidebar shape: click the group to
    // expand, click the child to navigate.
    //
    label: 'Soporte',
    icon: 'headset',
    hideKey: 'help',
    // apps-f4 S2: the parent and the PQRs child were `alwaysVisible`
    // because the org `panel_ui` does not always carry `help_*`. They carry
    // their real keys and are opt-out (QUI-1213): shown unless the user or
    // the organization ceiling switches the key off explicitly.
    panelUiKey: 'help',
    panelUiOptOut: true,
    children: [
      {
        label: 'PQRS',
        icon: 'message-square',
        route: '/admin/support/pqrs',
        hideKey: 'help_pqrs',
        panelUiKey: 'help_pqrs',
        panelUiOptOut: true,
      },
    ],
  },
  {
    label: 'Inventario',
    icon: 'warehouse',
    hideKey: 'inventory',
    children: [
      {
        label: 'Compras',
        icon: 'shopping-bag',
        route: '/admin/purchase-orders',
        hideKey: 'purchase_orders',
        panelUiKey: 'purchase_orders',
        panelUiOptOut: true,
        requiredOperatingScope: 'ORGANIZATION',
        showLocked: true,
        lockedBadge: 'ORG',
        lockedTooltip:
          'Disponible solo en modo ORGANIZATION. Selecciona una tienda.',
      },
      {
        label: 'Niveles de Stock',
        icon: '',
        route: '/admin/inventory/stock-levels',
        hideKey: 'inventory_stock_levels',
        panelUiKey: 'inventory_stock_levels',
        panelUiOptOut: true,
        requiredOperatingScope: 'ORGANIZATION',
        showLocked: true,
        lockedBadge: 'ORG',
        lockedTooltip:
          'Disponible solo en modo ORGANIZATION. Selecciona una tienda.',
      },
      {
        label: 'Ubicaciones',
        icon: '',
        route: '/admin/inventory/locations',
        hideKey: 'inventory_locations',
        panelUiKey: 'inventory_locations',
        panelUiOptOut: true,
        requiredOperatingScope: 'ORGANIZATION',
        showLocked: true,
        lockedBadge: 'ORG',
        lockedTooltip: 'Disponible en modo ORGANIZATION',
      },
      {
        label: 'Movimientos',
        icon: '',
        route: '/admin/inventory/movements',
        hideKey: 'inventory_movements',
        panelUiKey: 'inventory_movements',
        panelUiOptOut: true,
        requiredOperatingScope: 'ORGANIZATION',
        showLocked: true,
        lockedBadge: 'ORG',
        lockedTooltip: 'Disponible en modo ORGANIZATION',
      },
      {
        label: 'Proveedores',
        icon: '',
        route: '/admin/inventory/suppliers',
        hideKey: 'inventory_suppliers',
        panelUiKey: 'inventory_suppliers',
        panelUiOptOut: true,
        requiredOperatingScope: 'ORGANIZATION',
        showLocked: true,
        lockedBadge: 'ORG',
        lockedTooltip: 'Disponible en modo ORGANIZATION',
      },
      {
        label: 'Transferencias',
        icon: '',
        route: '/admin/inventory/transfers',
        hideKey: 'inventory_transfers',
        panelUiKey: 'inventory_transfers',
        panelUiOptOut: true,
        requiredOperatingScope: 'ORGANIZATION',
        showLocked: true,
        lockedBadge: 'ORG',
        lockedTooltip: 'Disponible en modo ORGANIZATION',
      },
      {
        label: 'Ajustes de Stock',
        icon: '',
        route: '/admin/inventory/adjustments',
        hideKey: 'inventory_adjustments',
        panelUiKey: 'inventory_adjustments',
        panelUiOptOut: true,
        requiredOperatingScope: 'ORGANIZATION',
        showLocked: true,
        lockedBadge: 'ORG',
        lockedTooltip: 'Disponible en modo ORGANIZATION',
      },
      {
        label: 'Números de Serie',
        icon: '',
        route: '/admin/inventory/serial-numbers',
        hideKey: 'inventory_serials',
        panelUiKey: 'inventory_serials',
        panelUiOptOut: true,
        requiredOperatingScope: 'ORGANIZATION',
        showLocked: true,
        lockedBadge: 'ORG',
        lockedTooltip: 'Disponible en modo ORGANIZATION',
      },
      {
        label: 'Lotes',
        icon: 'layers',
        route: '/admin/inventory/batches',
        hideKey: 'inventory_batches',
        panelUiKey: 'inventory_batches',
        panelUiOptOut: true,
        requiredOperatingScope: 'ORGANIZATION',
        showLocked: true,
        lockedBadge: 'ORG',
        lockedTooltip: 'Disponible en modo ORGANIZATION',
      },
    ],
  },
  {
    label: 'Dominios',
    icon: 'globe',
    route: '/admin/domains',
    hideKey: 'domains',
  },
  {
    label: 'Roles',
    icon: 'shield',
    route: '/admin/roles',
    hideKey: 'roles',
  },
  {
    label: 'Auditoría y Cumplimiento',
    icon: 'eye',
    route: '/admin/audit/logs',
    hideKey: 'audit',
  },
  {
    label: 'Reportes',
    icon: 'bar-chart',
    hideKey: 'reports',
    children: [
      {
        label: 'Ventas',
        icon: '',
        route: '/admin/reports/sales',
        hideKey: 'reports_sales',
        panelUiKey: 'reports_sales',
        panelUiOptOut: true,
      },
      {
        label: 'Inventario',
        icon: '',
        route: '/admin/reports/inventory',
        hideKey: 'reports_inventory',
        panelUiKey: 'reports_inventory',
        panelUiOptOut: true,
      },
      {
        label: 'Financiero',
        icon: '',
        route: '/admin/reports/financial',
        hideKey: 'reports_financial',
        panelUiKey: 'reports_financial',
        panelUiOptOut: true,
      },
    ],
  },
  {
    // Fiscal umbrella (ORG). F6 (R2, R3 · DT-15, DT-37): the group shows in
    // ANY fiscal_scope, any plan and any wizard state; each module renders
    // its sub-sections as internal tabs and picks the establishment in its
    // own selector (always a store under fiscal_scope STORE). No fiscal
    // scope, area or stage gate here: only the role (DT-1) decides, through
    // `permissionAnyOf` with the exact `organization:*` seed names, so a user
    // without any fiscal permission sees no fiscal entry. The org panel_ui
    // layer is opt-out (QUI-1213). No Vex fiscal entry (R10 · DT-58).
    label: 'Fiscal',
    icon: 'landmark',
    hideKey: 'fiscal',
    children: ORG_FISCAL_MENU_CHILDREN,
  },
  {
    label: 'Configuración',
    icon: 'settings',
    hideKey: 'settings',
    children: [
      {
        label: 'General',
        icon: 'sliders',
        route: '/admin/config/application',
        hideKey: 'settings_application',
      },
      {
        label: 'Modo operativo',
        icon: 'building',
        route: '/admin/settings/operating-scope',
        hideKey: 'settings_operations',
      },
      {
        label: 'Modo fiscal',
        icon: 'receipt',
        route: '/admin/settings/fiscal-scope',
        hideKey: 'settings_fiscal_scope',
      },
      {
        label: 'Métodos de Pago',
        icon: 'credit-card',
        route: '/admin/config/payment-methods',
        hideKey: 'settings_payment_methods',
      },
    ],
  },
];
