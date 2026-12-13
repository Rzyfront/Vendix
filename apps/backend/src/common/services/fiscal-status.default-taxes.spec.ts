import { FiscalStatusService } from './fiscal-status.service';

/**
 * A4 (impuestos-venta): legacy withholding categories (e.g. the old seeded
 * «Retención en la Fuente 2.5%») are not sales taxes. The fiscal summary must
 * not count them, otherwise the «Impuestos de venta» step looks configured
 * while the module is empty.
 */
describe('FiscalStatusService.readDefaultTaxes — sin retenciones (A4)', () => {
  const readDefaultTaxes = (
    FiscalStatusService.prototype as unknown as {
      readDefaultTaxes: (
        client: unknown,
        organization_id: number,
        store_id: number | null,
      ) => Promise<{ total_categories: number; categories: unknown[] }>;
    }
  ).readDefaultTaxes;

  const salesOnly = {
    OR: [
      { tax_type: null },
      { tax_type: { notIn: ['withholding', 'reteiva', 'reteica'] } },
    ],
  };

  // Emulates the DB: only the sales-tax rows survive the where filter.
  const IVA = {
    id: 1,
    name: 'IVA 19%',
    tax_type: 'iva',
    _count: { tax_rates: 1 },
    tax_rates: [{ rate: 0.19 }],
  };

  function client() {
    return { tax_categories: { findMany: jest.fn().mockResolvedValue([IVA]) } };
  }

  it('tienda: filtra las categorías de tipo retención', async () => {
    const c = client();
    const result = await readDefaultTaxes.call({}, c, 1, 5);
    expect(c.tax_categories.findMany.mock.calls[0][0].where).toEqual({
      store_id: 5,
      AND: [salesOnly],
    });
    expect(result.total_categories).toBe(1);
    expect(result.categories).toEqual([
      expect.objectContaining({ id: 1, tax_type: 'iva', rate: 0.19 }),
    ]);
  });

  it('organización: filtra las categorías de tipo retención', async () => {
    const c = client();
    await readDefaultTaxes.call({}, c, 1, null);
    expect(c.tax_categories.findMany.mock.calls[0][0].where).toEqual({
      organization_id: 1,
      store_id: null,
      AND: [salesOnly],
    });
  });
});
