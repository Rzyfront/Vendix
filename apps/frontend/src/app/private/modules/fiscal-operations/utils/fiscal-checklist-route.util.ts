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
    // C1 (Parte C): `fix_link_hint` de los controles del cierre del mes. Rutas
    // verificadas contra los routers (store_admin / accounting / invoicing /
    // payroll / cartera / fiscal-operations); tienda y organización comparten /admin.
    dian_invoices: '/admin/invoicing/invoices',
    support_documents: '/admin/invoicing/support-documents',
    payroll_runs: '/admin/payroll/runs',
    bank_reconciliations: '/admin/accounting/bank-reconciliation/reconciliations',
    inventory_valuation: '/admin/accounting/reports/inventory-reconciliation',
    tax_declarations: '/admin/fiscal/declarations',
    journal_entries: '/admin/accounting/journal-entries',
    trial_balance: '/admin/accounting/reports/trial-balance',
    receivables: '/admin/cartera/receivables',
    payables: '/admin/cartera/payables',
    fiscal_periods: '/admin/accounting/fiscal-periods',
  };
  return (linkHint ? map[linkHint] : null) ?? null;
}
