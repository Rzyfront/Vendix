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

  it('un link_hint desconocido no tiene destino', () => {
    expect(fiscalChecklistRoute('desconocido', { scope: 'store' })).toBeNull();
  });
});
