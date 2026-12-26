import { FiscalEmissionPendingService } from './fiscal-emission-pending.service';

/**
 * F5-R1 (DT-5) · T5.1 — the single pending list. Sources are mocked at the
 * `FiscalStatusService.readEmissionPendingSources` seam, the same input of
 * `satisfied_steps`.
 */
describe('FiscalEmissionPendingService', () => {
  const future = new Date(Date.now() + 86_400_000 * 90).toISOString();

  const emptySources = () => ({
    fiscal_scope: 'STORE' as const,
    store_id: 10,
    fiscal_status: {},
    satisfied: new Set(),
    legal_data: null,
    legal_data_missing: ['legal_name'],
    legal_data_withholding_agent: null,
    accounting_entity_id: null,
    dian_config: null,
    resolution: null,
    puc: null,
    accounting_period: null,
    default_taxes: null,
    accounting_mappings: null,
    initial_inventory: null,
    payroll_config: null,
  });

  // Pollo Árabe-like: wizard finished, enabled in production, resolution active.
  const completeSources = () => ({
    ...emptySources(),
    legal_data: {
      nit: '900123456',
      nit_dv: '8',
      nit_type: 'NIT',
      fiscal_regime: 'ordinario',
    },
    legal_data_missing: [],
    legal_data_withholding_agent: false as boolean | null,
    dian_config: {
      software_id: '0f8fad5b-d9cb-469f-a165-70867728950e',
      has_software_pin: true,
      has_certificate: true,
      certificate_expiry: future,
      environment: 'production',
      enablement_status: 'enabled',
    },
    puc: { exists: true },
    accounting_period: { id: 1, name: '2026' },
    default_taxes: { total_categories: 2 },
    accounting_mappings: { total: 12, complete: true },
    payroll_config: { enabled: true, has_minimal: true },
  });

  const build = (sources: any, opts: { resolutions?: number; stores?: any[]; orgResolutions?: any[]; cache?: any } = {}) => {
    const client = {
      stores: {
        findUnique: jest.fn().mockResolvedValue({ name: 'Sede Centro' }),
        findMany: jest.fn().mockResolvedValue(opts.stores ?? []),
      },
      invoice_resolutions: {
        count: jest.fn().mockResolvedValue(opts.resolutions ?? 0),
        findMany: jest.fn().mockResolvedValue(opts.orgResolutions ?? []),
      },
    };
    const prisma = { withoutScope: () => client };
    const fiscalStatus = {
      readEmissionPendingSources: jest.fn().mockResolvedValue(sources),
    };
    const service = new FiscalEmissionPendingService(
      prisma as any,
      fiscalStatus as any,
      opts.cache,
    );
    return { service, fiscalStatus, client };
  };

  it('store with nothing configured → certificate, software, test set and resolution are pending and block emission', async () => {
    const { service } = build(emptySources());

    const items = await service.emissionPending({ organization_id: 1, store_id: 10 }, 'invoicing');
    const keys = items.map((i) => i.key);

    expect(keys).toEqual(
      expect.arrayContaining([
        'dian.certificate',
        'dian.software_id',
        'dian.test_set',
        'resolution.invoice',
        'legal_data.nit',
        'legal_data.tax_regime',
      ]),
    );
    const cert = items.find((i) => i.key === 'dian.certificate')!;
    expect(cert).toMatchObject({
      label: 'Certificado digital',
      family: 'invoicing',
      blocks_emission: true,
      action_route: '/admin/invoicing/activation',
      store_id: 10,
      store_name: 'Sede Centro',
    });
  });

  it('Pollo Árabe-like store (wizard finished, live, resolution) → nothing pending', async () => {
    const { service } = build(completeSources(), { resolutions: 1 });

    const all = await service.all({ organization_id: 1, store_id: 10 });

    expect(all).toEqual({ invoicing: [], accounting: [], payroll: [] });
  });

  it('F5-R5/F5-R10: invalid data is reported with its detail, never rejected', async () => {
    const sources = completeSources();
    sources.legal_data = { ...sources.legal_data, nit: '90012A456' } as any;
    (sources.dian_config as any).software_id = '9547';
    (sources.dian_config as any).has_software_pin = false;
    sources.legal_data_withholding_agent = null;
    const { service } = build(sources, { resolutions: 1 });

    const items = await service.emissionPending({ organization_id: 1, store_id: 10 }, 'invoicing');

    expect(items.find((i) => i.key === 'legal_data.nit')?.detail).toBe('El NIT tiene caracteres no válidos');
    expect(items.find((i) => i.key === 'dian.software_id')?.detail).toBe('no tiene formato válido');
    expect(items.find((i) => i.key === 'dian.pin')?.detail).toBe('Falta el PIN');
    expect(items.find((i) => i.key === 'legal_data.withholding_role')).toMatchObject({
      blocks_emission: false,
    });
  });

  it('F5-R10: a DV that does not match the DIAN algorithm is a pending item', async () => {
    const sources = completeSources();
    sources.legal_data = { ...sources.legal_data, nit_dv: '3' } as any;
    const { service } = build(sources, { resolutions: 1 });

    const items = await service.emissionPending({ organization_id: 1, store_id: 10 }, 'invoicing');

    expect(items.map((i) => i.key)).toEqual(['legal_data.nit_dv']);
  });

  it('organization with a store without resolution → the item names that store (R7, R8)', async () => {
    const sources = { ...completeSources(), fiscal_scope: 'ORGANIZATION' as const, store_id: null };
    const { service } = build(sources, {
      stores: [
        { id: 10, name: 'Sede Centro' },
        { id: 11, name: 'Sede Norte' },
      ],
      orgResolutions: [{ store_id: 10 }],
    });

    const items = await service.emissionPending({ organization_id: 1, store_id: null }, 'invoicing');

    expect(items).toEqual([
      expect.objectContaining({
        key: 'resolution.invoice',
        store_id: 11,
        store_name: 'Sede Norte',
        blocks_emission: true,
      }),
    ]);
  });

  it('accounting and payroll gaps never block emission (DT-40)', async () => {
    const sources = { ...completeSources(), puc: null, payroll_config: null };
    const { service } = build(sources, { resolutions: 1 });

    const all = await service.all({ organization_id: 1, store_id: 10 });

    expect(all.invoicing).toEqual([]);
    expect(all.accounting!.every((i) => i.blocks_emission === false)).toBe(true);
    expect(all.payroll!.map((i) => i.key)).toEqual(['payroll.config']);
  });

  it('H1: no sales tax applicable (O-49 without INC/ICA) → «Impuestos de venta» is not pending', async () => {
    const sources = {
      ...completeSources(),
      default_taxes: { total_categories: 0, no_sales_taxes_applicable: true },
    };
    const { service } = build(sources, { resolutions: 1 });

    const all = await service.all({ organization_id: 1, store_id: 10 });

    expect(all.invoicing!.map((i) => i.key)).not.toContain('taxes.default');
  });

  it('H1: zero sales-tax categories without the marker → «Impuestos de venta» stays pending', async () => {
    const sources = {
      ...completeSources(),
      default_taxes: { total_categories: 0, no_sales_taxes_applicable: false },
    };
    const { service } = build(sources, { resolutions: 1 });

    const all = await service.all({ organization_id: 1, store_id: 10 });

    expect(all.invoicing!.map((i) => i.key)).toContain('taxes.default');
  });

  it('caches 60 s and recomputes after invalidate (certificate saved)', async () => {
    const store = new Map<string, unknown>();
    const cache = {
      get: jest.fn(async (k: string) => store.get(k)),
      set: jest.fn(async (k: string, v: unknown, ttl: number) => {
        store.set(k, v);
        if (k.includes(':v1:')) expect(ttl).toBe(60_000);
      }),
    };
    const { service, fiscalStatus } = build(emptySources(), { cache });

    await service.all({ organization_id: 1, store_id: 10 });
    await service.all({ organization_id: 1, store_id: 10 });
    expect(fiscalStatus.readEmissionPendingSources).toHaveBeenCalledTimes(1);

    await service.invalidate(1);
    await service.all({ organization_id: 1, store_id: 10 });
    expect(fiscalStatus.readEmissionPendingSources).toHaveBeenCalledTimes(2);
  });

  it('QUI-1396: con las fuentes que ya leyó quien llama da la misma lista sin releer', async () => {
    const own = build(emptySources());
    const shared = build(emptySources());
    const ctx = { organization_id: 1, store_id: 10 };

    expect(await shared.service.all(ctx, async () => emptySources() as any)).toEqual(
      await own.service.all(ctx),
    );
    expect(shared.fiscalStatus.readEmissionPendingSources).not.toHaveBeenCalled();
  });
});
