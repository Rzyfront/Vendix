import { colombiaToday } from '@common/services/official-fiscal-resolver';
import { FiscalConfigChecklistService } from './fiscal-config-checklist.service';

describe('FiscalConfigChecklistService', () => {
  const context = {
    organization_id: 1,
    store_id: 10,
    fiscal_scope: 'STORE' as const,
    operating_scope: 'STORE' as const,
    accounting_entity_id: 77,
    accounting_entity: {},
  };

  const completePrefill = {
    organization_id: 1,
    store_id: 10,
    fiscal_scope: 'STORE',
    legal_data: { nit: '900123456', nit_dv: '7', fiscal_regime: 'ordinario' },
    dian_config: {
      has_certificate: true,
      certificate_expiry: new Date(Date.now() + 86_400_000).toISOString(),
    },
    puc: { exists: true, total_accounts: 120, postable_accounts: 98 },
    accounting_period: { id: 1, name: 'FY2026' },
    default_taxes: { total_categories: 2, total_rates: 4, categories: [] },
    accounting_mappings: { total: 12, mapped_keys: [], suspense_keys: [], complete: true },
    initial_inventory: null,
    payroll_config: { enabled: false, has_minimal: true },
    satisfied_steps: ['dian_config'],
  };

  const activeStatus = {
    organization_id: 1,
    store_id: 10,
    fiscal_scope: 'STORE',
    fiscal_status: {
      invoicing: { state: 'ACTIVE' },
      accounting: { state: 'ACTIVE' },
      payroll: { state: 'ACTIVE' },
    },
  };

  const createService = (overrides: any = {}) => {
    const unscoped = {
      withholding_concepts: {
        count: jest.fn().mockResolvedValue(3),
      },
      invoice_resolutions: {
        count: jest.fn().mockResolvedValue(1),
      },
      uvt_values: { findMany: jest.fn().mockResolvedValue([]) },
      official_uvt_values: {
        findFirst: jest.fn().mockResolvedValue({
          year: Number(colombiaToday().slice(0, 4)),
          value_cop: '49799',
        }),
      },
      ...overrides.unscoped,
    };
    const prisma = { withoutScope: jest.fn(() => unscoped) };
    const fiscalStatus = {
      readChecklistSources: jest.fn().mockResolvedValue({
        prefill: overrides.prefill ?? completePrefill,
        emission_sources: overrides.status ?? activeStatus,
      }),
    };

    const pending = {
      all: jest.fn().mockResolvedValue(
        overrides.emission_pending ?? { invoicing: [], accounting: [], payroll: [] },
      ),
      emissionPending: jest.fn().mockResolvedValue([]),
    };

    return {
      service: new FiscalConfigChecklistService(
        prisma as any,
        fiscalStatus as any,
        pending as any,
      ),
      pending,
      prisma,
      unscoped,
      fiscalStatus,
    };
  };

  it('returns the 10 checklist items with 100% completion when everything is configured', async () => {
    const { service } = createService();

    const result = await service.build(context as any);

    expect(result.items.map((item) => item.key)).toEqual([
      'fiscal_identity',
      'dian_config',
      'puc',
      'accounting_period',
      'default_taxes',
      'accounting_mappings',
      'withholding_concepts',
      'invoice_resolution',
      'uvt_current_year',
      'payroll_config',
    ]);
    expect(result.items.every((item) => item.complete)).toBe(true);
    expect(result.completion_pct).toBe(100);
    for (const item of result.items) {
      expect(item.label).toBeTruthy();
      expect(item.detail).toBeTruthy();
      expect(item.link_hint).toBeTruthy();
    }
  });

  it('sin la UVT del año avisa que está usando la anterior (QUI-1207)', async () => {
    const year = Number(colombiaToday().slice(0, 4));
    const { service } = createService({
      unscoped: {
        official_uvt_values: {
          findFirst: jest
            .fn()
            .mockResolvedValue({ year: year - 1, value_cop: '49799' }),
        },
      },
    });

    const result = await service.build(context as any);
    const uvt = result.items.find((item) => item.key === 'uvt_current_year')!;

    expect(uvt.complete).toBe(false);
    expect(uvt.detail).toBe(
      `Falta la UVT ${year}: se está usando la de ${year - 1} (49799). Vendix la carga para todas las tiendas; no tienes que registrarla.`,
    );
    // Solo aviso: sin botón que invite a crear un valor propio.
    expect(uvt.action).toBeUndefined();
    expect(uvt.link_hint).toBe('');
  });

  it('el 31 de diciembre de noche no pide todavía la UVT del año siguiente (QUI-1207)', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2027-01-01T01:00:00Z'));
    try {
      const { service } = createService({
        unscoped: {
          store_settings: {
            findFirst: jest.fn().mockResolvedValue({
              settings: {},
              stores: { timezone: 'America/Bogota' },
            }),
          },
          official_uvt_values: {
            findFirst: jest
              .fn()
              .mockResolvedValue({ year: 2026, value_cop: '52374' }),
          },
        },
      });
      const result = await service.build(context as any);
      expect(
        result.items.find((item) => item.key === 'uvt_current_year')!.complete,
      ).toBe(true);
    } finally {
      jest.useRealTimers();
    }
  });

  it('computes a partial percentage when sources are missing', async () => {
    const { service } = createService({
      prefill: {
        ...completePrefill,
        legal_data: { nit: '900123456', nit_dv: null, fiscal_regime: null },
        dian_config: null,
        satisfied_steps: [],
        accounting_mappings: {
          total: 0,
          mapped_keys: [],
          suspense_keys: ['invoice.validated.revenue'],
          complete: false,
        },
      },
      unscoped: {
        official_uvt_values: { findFirst: jest.fn().mockResolvedValue(null) },
      },
    });

    const result = await service.build(context as any);
    const byKey = Object.fromEntries(
      result.items.map((item) => [item.key, item]),
    );

    expect(byKey.fiscal_identity.complete).toBe(false);
    expect(byKey.dian_config.complete).toBe(false);
    expect(byKey.accounting_mappings.complete).toBe(false);
    expect(byKey.uvt_current_year.complete).toBe(false);
    expect(byKey.uvt_current_year.action?.label).toBe('Registrar UVT');
    // 6 of 10 complete
    expect(result.completion_pct).toBe(60);
  });

  // r5 H1 — the defaults live in code (D4): a new organization has no rows.
  it('marks Mapeos complete without rows when the system accounts exist in the plan', async () => {
    const { service } = createService({
      prefill: {
        ...completePrefill,
        accounting_mappings: { total: 0, mapped_keys: [], suspense_keys: [], complete: true },
      },
    });
    const result = await service.build(context as any);
    const item = result.items.find((i) => i.key === 'accounting_mappings')!;
    expect(item.complete).toBe(true);
    expect(item.detail).toBe('Las cuentas del sistema existen en tu plan de cuentas');
  });

  it('names how many concepts would go to Partidas por Clasificar', async () => {
    const { service } = createService({
      prefill: {
        ...completePrefill,
        accounting_mappings: {
          total: 0,
          mapped_keys: [],
          suspense_keys: ['a', 'b'],
          complete: false,
        },
      },
    });
    const result = await service.build(context as any);
    const item = result.items.find((i) => i.key === 'accounting_mappings')!;
    expect(item.complete).toBe(false);
    expect(item.detail).toBe(
      '2 concepto(s) sin cuenta válida en tu plan: sus asientos van a Partidas por Clasificar',
    );
  });

  it('marks payroll and withholding as not-applicable (complete) when their areas are INACTIVE', async () => {
    const { service, unscoped } = createService({
      prefill: {
        ...completePrefill,
        payroll_config: null,
      },
      status: {
        ...activeStatus,
        fiscal_status: {
          invoicing: { state: 'ACTIVE' },
          accounting: { state: 'INACTIVE' },
          payroll: { state: 'INACTIVE' },
        },
      },
      unscoped: {
        withholding_concepts: { count: jest.fn().mockResolvedValue(0) },
      },
    });

    const result = await service.build(context as any);
    const byKey = Object.fromEntries(
      result.items.map((item) => [item.key, item]),
    );

    expect(byKey.payroll_config.complete).toBe(true);
    expect(byKey.payroll_config.detail).toContain('No aplica');
    expect(byKey.withholding_concepts.complete).toBe(true);
    expect(byKey.withholding_concepts.detail).toContain('No aplica');
    expect(unscoped.withholding_concepts.count).toHaveBeenCalled();
  });

  it('marks an expired DIAN certificate as incomplete', async () => {
    const { service } = createService({
      prefill: {
        ...completePrefill,
        dian_config: {
          has_certificate: true,
          certificate_expiry: new Date(Date.now() - 86_400_000).toISOString(),
        },
        satisfied_steps: [],
      },
    });

    const result = await service.build(context as any);
    const dian = result.items.find((item) => item.key === 'dian_config');

    expect(dian?.complete).toBe(false);
    expect(dian?.detail).toContain('vencido');
  });

  it('marks a valid certificate not yet in production as incomplete with the wizard hint', async () => {
    const { service } = createService({
      prefill: { ...completePrefill, satisfied_steps: [] },
    });

    const result = await service.build(context as any);
    const dian = result.items.find((item) => item.key === 'dian_config');

    expect(dian?.complete).toBe(false);
    expect(dian?.detail).toContain('aún no está en producción');
    expect(dian?.action?.label).toBe('Activar facturación electrónica');
  });

  it('reports missing certificate and complete production detail', async () => {
    const missing = await createService({
      prefill: {
        ...completePrefill,
        dian_config: { has_certificate: false, certificate_expiry: null },
        satisfied_steps: [],
      },
    }).service.build(context as any);
    expect(
      missing.items.find((i) => i.key === 'dian_config')?.detail,
    ).toBe('Falta cargar el certificado digital DIAN');

    const done = await createService().service.build(context as any);
    const dian = done.items.find((i) => i.key === 'dian_config');
    expect(dian?.complete).toBe(true);
    expect(dian?.detail).toContain('Factura electrónica en producción');
  });

  // F5-R2 (DT-5): the checklist carries the single pending list, unchanged.
  it('adds emission_pending from the single pending source', async () => {
    const emission_pending = {
      invoicing: [
        {
          key: 'dian.certificate',
          label: 'Certificado digital',
          family: 'invoicing',
          blocks_emission: true,
          action_route: '/admin/invoicing/activation',
        },
      ],
    };
    const { service, pending } = createService({ emission_pending });

    const result = await service.build(context as any);

    expect(pending.all).toHaveBeenCalledWith(
      { organization_id: 1, store_id: 10 },
      expect.any(Function),
    );
    expect(result.emission_pending).toEqual(emission_pending);
  });

  it('QUI-1396: lee las fuentes una sola vez y se las pasa a la lista de pendientes', async () => {
    const { service, pending, fiscalStatus } = createService();
    pending.all.mockImplementation(async (_ctx: unknown, read: () => Promise<unknown>) => {
      expect(await read()).toBe(activeStatus);
      return {};
    });

    await service.build(context as any);

    expect(fiscalStatus.readChecklistSources).toHaveBeenCalledTimes(1);
  });

  it('QUI-1396: si las fuentes no se pueden leer, el error sale igual', async () => {
    const { service, fiscalStatus } = createService();
    fiscalStatus.readChecklistSources.mockRejectedValue(
      new Error('store_id is required when fiscal_scope is STORE'),
    );
    await expect(service.build(context as any)).rejects.toThrow(
      'store_id is required when fiscal_scope is STORE',
    );
  });

  it('default_taxes is the sales-tax item with the sales-tax CTA', async () => {
    const { service } = createService({
      prefill: {
        ...completePrefill,
        default_taxes: { total_categories: 0, total_rates: 0, categories: [] },
      },
    });

    const result = await service.build(context as any);
    const item = result.items.find((i) => i.key === 'default_taxes')!;

    expect(item.label).toBe('Impuestos de venta configurados');
    expect(item.complete).toBe(false);
    expect(item.link_hint).toBe('taxes');
    expect(item.action?.label).toBe('Configurar impuestos de venta');
  });

  it('H1: default_taxes is complete when no sales tax applies to the fiscal entity', async () => {
    const { service } = createService({
      prefill: {
        ...completePrefill,
        default_taxes: {
          total_categories: 0,
          total_rates: 0,
          categories: [],
          no_sales_taxes_applicable: true,
        },
      },
    });

    const result = await service.build(context as any);
    const item = result.items.find((i) => i.key === 'default_taxes')!;

    expect(item.complete).toBe(true);
    expect(item.detail).toBe(
      'Tu RUT no tiene impuestos de venta que cobrar (sin IVA, INC ni ICA municipal)',
    );
  });
});
