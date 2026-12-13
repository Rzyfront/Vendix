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
      ) => Promise<{ total_categories: number }>;
    }
  ).readDefaultTaxes;

  const salesOnly = {
    OR: [
      { tax_type: null },
      { tax_type: { notIn: ['withholding', 'reteiva', 'reteica'] } },
    ],
  };

  function client() {
    return { tax_categories: { findMany: jest.fn().mockResolvedValue([]) } };
  }

  it('tienda: filtra las categorías de tipo retención', async () => {
    const c = client();
    const result = await readDefaultTaxes.call({}, c, 1, 5);
    expect(c.tax_categories.findMany.mock.calls[0][0].where).toEqual({
      store_id: 5,
      ...salesOnly,
    });
    expect(result.total_categories).toBe(0);
  });

  it('organización: filtra las categorías de tipo retención', async () => {
    const c = client();
    await readDefaultTaxes.call({}, c, 1, null);
    expect(c.tax_categories.findMany.mock.calls[0][0].where).toEqual({
      organization_id: 1,
      store_id: null,
      ...salesOnly,
    });
  });
});
