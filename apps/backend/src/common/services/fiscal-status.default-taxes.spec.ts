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
      { tax_type: { notIn: ['withholding', 'reteiva', 'reteica', 'ica'] } },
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

/**
 * H1 (impuestos-venta): an O-49 entity without INC and without a municipal ICA
 * rate seeds 0 sales-tax categories. With the seeder marker and a live
 * re-resolution that still finds nothing applicable, the step is satisfied.
 */
describe('FiscalStatusService — paso «Impuestos de venta» sin impuestos aplicables (H1)', () => {
  const proto = FiscalStatusService.prototype as unknown as {
    readDefaultTaxes: (
      client: unknown,
      organization_id: number,
      store_id: number | null,
    ) => Promise<{
      total_categories: number;
      no_sales_taxes_applicable?: boolean;
    }>;
    deriveSatisfiedSteps: (sources: Record<string, unknown>) => Set<string>;
  };

  const MARKER = { no_sales_taxes_confirmed_at: '2026-12-12T00:00:00.000Z' };

  function client(opts: {
    responsibilities: string[];
    marker: boolean;
    categories?: unknown[];
    scope?: 'STORE' | 'ORGANIZATION';
    /** Extra fiscal_data keys (e.g. `tax_regime`). */
    fiscalExtra?: Record<string, unknown>;
  }) {
    const settings = {
      settings: {
        fiscal_data: {
          tax_responsibilities: opts.responsibilities,
          municipality_code: '05001',
          ...opts.fiscalExtra,
        },
        ...(opts.marker ? { sales_taxes: MARKER } : {}),
      },
    };
    const isOrg = opts.scope === 'ORGANIZATION';
    return {
      tax_categories: {
        findMany: jest.fn().mockResolvedValue(opts.categories ?? []),
      },
      store_settings: {
        findUnique: jest.fn().mockResolvedValue(isOrg ? null : settings),
      },
      organization_settings: {
        findUnique: jest.fn().mockResolvedValue(isOrg ? settings : null),
      },
      addresses: { findFirst: jest.fn().mockResolvedValue(null) },
      ica_municipal_rates: { findFirst: jest.fn().mockResolvedValue(null) },
    };
  }

  const satisfiedWith = (default_taxes: unknown) =>
    proto.deriveSatisfiedSteps.call(
      {},
      {
        legal_data: null,
        legal_data_missing: [],
        dian_config: null,
        resolution: null,
        puc: null,
        accounting_period: null,
        default_taxes,
        accounting_mappings: null,
        initial_inventory: null,
        payroll_config: null,
      },
    );

  it('tienda O-49 con la marca y sin plantillas aplicables: el paso queda cumplido', async () => {
    const dt = await proto.readDefaultTaxes.call(
      {},
      client({ responsibilities: ['O-49'], marker: true }),
      1,
      5,
    );
    expect(dt.total_categories).toBe(0);
    expect(dt.no_sales_taxes_applicable).toBe(true);
    expect(satisfiedWith(dt).has('default_taxes')).toBe(true);
  });

  it('organización O-49 con la marca: el paso queda cumplido', async () => {
    const dt = await proto.readDefaultTaxes.call(
      {},
      client({ responsibilities: ['O-49'], marker: true, scope: 'ORGANIZATION' }),
      1,
      null,
    );
    expect(dt.no_sales_taxes_applicable).toBe(true);
    expect(satisfiedWith(dt).has('default_taxes')).toBe(true);
  });

  it('O-49 sin la marca: el paso sigue pendiente', async () => {
    const dt = await proto.readDefaultTaxes.call(
      {},
      client({ responsibilities: ['O-49'], marker: false }),
      1,
      5,
    );
    expect(dt.no_sales_taxes_applicable).toBe(false);
    expect(satisfiedWith(dt).has('default_taxes')).toBe(false);
  });

  it('SIMPLIFICADO con casilla 53 vacía (INC indeterminado) y sin ICA: el paso sigue pendiente aunque exista la marca', async () => {
    const dt = await proto.readDefaultTaxes.call(
      {},
      client({
        responsibilities: [],
        marker: true,
        fiscalExtra: { tax_regime: 'SIMPLIFICADO' },
      }),
      1,
      5,
    );
    expect(dt.total_categories).toBe(0);
    expect(dt.no_sales_taxes_applicable).toBe(false);
    expect(satisfiedWith(dt).has('default_taxes')).toBe(false);
  });

  it('con la marca pero ahora responsable de IVA (O-48): el paso vuelve a quedar pendiente', async () => {
    const dt = await proto.readDefaultTaxes.call(
      {},
      client({ responsibilities: ['O-48'], marker: true }),
      1,
      5,
    );
    expect(dt.no_sales_taxes_applicable).toBe(false);
    expect(satisfiedWith(dt).has('default_taxes')).toBe(false);
  });

  it('con categorías de venta el paso se cumple sin consultar la marca', async () => {
    const c = client({
      responsibilities: ['O-48'],
      marker: false,
      categories: [
        { id: 1, name: 'IVA 19%', tax_type: 'iva', _count: { tax_rates: 1 }, tax_rates: [{ rate: 0.19 }] },
      ],
    });
    const dt = await proto.readDefaultTaxes.call({}, c, 1, 5);
    expect(c.store_settings.findUnique).not.toHaveBeenCalled();
    expect(satisfiedWith(dt).has('default_taxes')).toBe(true);
  });
});
