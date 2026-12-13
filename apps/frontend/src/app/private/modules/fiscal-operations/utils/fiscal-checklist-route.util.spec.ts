import { fiscalChecklistRoute } from './fiscal-checklist-route.util';

describe('fiscalChecklistRoute', () => {
  it('fiscal/dian va al asistente de activación en la tienda', () => {
    expect(fiscalChecklistRoute('fiscal/dian', { scope: 'store' })).toBe(
      '/admin/invoicing/activation',
    );
  });

  it('organización con fiscal_scope STORE lleva la DIAN a la vista por tienda', () => {
    expect(
      fiscalChecklistRoute('fiscal/dian', { scope: 'organization', orgDefersToStores: true }),
    ).toBe('/admin/invoicing/dian-config');
  });

  it('la nómina abre sus ajustes en la tienda y el módulo en la organización', () => {
    expect(fiscalChecklistRoute('payroll/settings', { scope: 'store' })).toBe(
      '/admin/payroll/settings',
    );
    expect(fiscalChecklistRoute('payroll/settings', { scope: 'organization' })).toBe(
      '/admin/payroll',
    );
  });

  it('taxes (impuestos de venta) va a /admin/taxes en tienda y organización', () => {
    expect(fiscalChecklistRoute('taxes', { scope: 'store' })).toBe('/admin/taxes');
    expect(fiscalChecklistRoute('taxes', { scope: 'organization' })).toBe('/admin/taxes');
  });

  it('retenciones y UVT siguen yendo a Retenciones y declaraciones', () => {
    expect(fiscalChecklistRoute('fiscal/withholding', { scope: 'store' })).toBe(
      '/admin/accounting/taxes/withholding',
    );
    expect(fiscalChecklistRoute('fiscal/uvt', { scope: 'store' })).toBe(
      '/admin/accounting/taxes/withholding',
    );
  });

  // C1 (Parte C): cada `fix_link_hint` del cierre del mes lleva a su pantalla real.
  // Tienda: store_admin.routes.ts + store/{invoicing,payroll,accounting,cartera}.
  const storeCloseHints: Record<string, string> = {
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
  Object.entries(storeCloseHints).forEach(([hint, route]) => {
    it(`tienda: fix_link_hint «${hint}» va a ${route}`, () => {
      expect(fiscalChecklistRoute(hint, { scope: 'store' })).toBe(route);
    });
  });

  // Organización: org_admin.routes.ts + organization/{invoicing,payroll,accounting,cartera}.
  // null = la organización no tiene esa pantalla, no se pinta «Ir a arreglar».
  const orgCloseHints: Record<string, string | null> = {
    dian_invoices: '/admin/invoicing/invoices',
    support_documents: '/admin/invoicing/support-documents',
    payroll_runs: '/admin/payroll/nominas',
    bank_reconciliations: null,
    inventory_valuation: null,
    tax_declarations: '/admin/fiscal/declarations',
    journal_entries: '/admin/accounting/journal-entries',
    trial_balance: '/admin/accounting/reports',
    receivables: '/admin/cartera/receivables',
    payables: '/admin/cartera/payables',
    fiscal_periods: '/admin/accounting/fiscal-periods',
  };
  Object.entries(orgCloseHints).forEach(([hint, route]) => {
    it(`organización: fix_link_hint «${hint}» va a ${route ?? 'ningún enlace'}`, () => {
      expect(fiscalChecklistRoute(hint, { scope: 'organization' })).toBe(route);
    });
  });

  it('sin fix_link_hint no hay destino', () => {
    expect(fiscalChecklistRoute(undefined, { scope: 'store' })).toBeNull();
  });

  it('un link_hint desconocido no tiene destino', () => {
    expect(fiscalChecklistRoute('desconocido', { scope: 'store' })).toBeNull();
  });
});
