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

/** Returns the route for a checklist `link_hint`, or null when nothing to open. */
export function fiscalChecklistRoute(
  linkHint: string | null | undefined,
  options: FiscalChecklistRouteOptions,
): string | null {
  const isStore = options.scope === 'store';
  const map: Record<string, string | null> = {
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
  return (linkHint ? map[linkHint] : null) ?? null;
}
