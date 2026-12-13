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
  linkHint: string,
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
  };
  return map[linkHint] ?? null;
}
