/**
 * Maps the semantic `link_hint` of a `config-checklist` item (backend
 * `FiscalConfigChecklistService`) to a concrete route of the store or
 * organization panel. Shared by Operación fiscal and the store home card
 * (QUI-1084) so both send the user to the same screen.
 */
export interface FiscalChecklistRouteOptions {
  /** `store` panel (store admin) vs `organization` panel (org admin). */
  scope: 'store' | 'organization';
  /** Organization under fiscal_scope STORE: DIAN is managed per store. */
  orgDefersToStores?: boolean;
}

/**
 * C1 (H9): `fix_link_hint` values the backend emits for the month-close checks
 * (`FISCAL_CLOSE_CHECK_DEFINITIONS`). The route spec pins this list against a
 * mirror of the backend so a new hint without a route fails.
 */
export const FISCAL_CLOSE_FIX_LINK_HINTS = [
  'dian_invoices',
  'support_documents',
  'payroll_runs',
  'bank_reconciliations',
  'inventory_valuation',
  'tax_declarations',
  'journal_entries',
  'trial_balance',
  'receivables',
  'payables',
  'fiscal_periods',
] as const;

/** `link_hint` values of the configuration checklist (`FiscalConfigChecklistService`). */
export const FISCAL_CONFIG_LINK_HINTS = [
  'settings/fiscal',
  'fiscal/dian',
  'accounting/chart-of-accounts',
  'accounting/periods',
  'taxes',
  'accounting/mappings',
  'fiscal/withholding',
  'invoicing/resolutions',
  'fiscal/uvt',
  'payroll/settings',
] as const;

export type FiscalCloseFixLinkHint = (typeof FISCAL_CLOSE_FIX_LINK_HINTS)[number];
export type FiscalConfigLinkHint = (typeof FISCAL_CONFIG_LINK_HINTS)[number];

/** Returns the route for a checklist `link_hint`, or null when nothing to open. */
export function fiscalChecklistRoute(
  linkHint: string | null | undefined,
  options: FiscalChecklistRouteOptions,
): string | null {
  if (!linkHint) return null;
  const map = fiscalChecklistRouteMap(options);
  return Object.prototype.hasOwnProperty.call(map, linkHint)
    ? map[linkHint as FiscalCloseFixLinkHint | FiscalConfigLinkHint]
    : null;
}

/**
 * Every known hint with its route for one panel (null = that panel has no
 * screen for it). Typed exhaustively: a hint added to either list above must
 * get an entry here.
 */
export function fiscalChecklistRouteMap(
  options: FiscalChecklistRouteOptions,
): Record<FiscalCloseFixLinkHint | FiscalConfigLinkHint, string | null> {
  const isStore = options.scope === 'store';
  return {
    'settings/fiscal': '/admin/fiscal/wizard',
    // Single linear activation wizard (store and organization).
    'fiscal/dian': options.orgDefersToStores
      ? '/admin/invoicing/dian-config'
      : '/admin/invoicing/activation',
    'accounting/chart-of-accounts': '/admin/accounting/chart-of-accounts',
    'accounting/periods': '/admin/accounting/fiscal-periods',
    // Sales-tax categories/rates (IVA, INC, ICA) live in Impuestos de venta;
    // withholdings have their own hints (fiscal/withholding, fiscal/uvt).
    taxes: '/admin/taxes',
    'accounting/mappings': '/admin/accounting/configuration/mappings',
    'fiscal/withholding': '/admin/accounting/taxes/withholding',
    'invoicing/resolutions': '/admin/invoicing/resolutions',
    // The current UVT is managed inside the withholding module.
    'fiscal/uvt': '/admin/accounting/taxes/withholding',
    'payroll/settings': isStore ? '/admin/payroll/settings' : '/admin/payroll',
    // C1 (Parte C): `fix_link_hint` of the month-close checks. Verified against the
    // store routers (store_admin + store/{invoicing,payroll,accounting,cartera})
    // and the organization routers (org_admin + organization/{invoicing,payroll,
    // accounting,cartera}). Both panels mount under /admin, but their children
    // differ: the organization has no bank reconciliation nor inventory
    // reconciliation screen (null = no «Ir a arreglar» link), runs live under
    // `nominas`, and the trial balance is a tab of Contabilidad › Reportes.
    dian_invoices: '/admin/invoicing/invoices',
    support_documents: '/admin/invoicing/support-documents',
    payroll_runs: isStore ? '/admin/payroll/runs' : '/admin/payroll/nominas',
    bank_reconciliations: isStore
      ? '/admin/accounting/bank-reconciliation/reconciliations'
      : null,
    inventory_valuation: isStore
      ? '/admin/accounting/reports/inventory-reconciliation'
      : null,
    tax_declarations: '/admin/fiscal/declarations',
    journal_entries: '/admin/accounting/journal-entries',
    trial_balance: isStore
      ? '/admin/accounting/reports/trial-balance'
      : '/admin/accounting/reports',
    receivables: '/admin/cartera/receivables',
    payables: '/admin/cartera/payables',
    fiscal_periods: '/admin/accounting/fiscal-periods',
  };
}
