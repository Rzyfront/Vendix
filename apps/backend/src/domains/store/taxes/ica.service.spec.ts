import { RequestContextService } from '@common/context/request-context.service';
import { IcaService } from './ica.service';

/**
 * ICA single rate source: rate and report resolve municipality
 * and CIIU the same way. CIIU follows `resolveCiiu` (r1 H6): store
 * fiscal_data `ciiu` > `ciiu_code` > store column > store `ica.ciiu_code`,
 * then the organization the same way.
 */
describe('IcaService (store)', () => {
  let global_prisma: any;
  let store_prisma: any;
  let service: IcaService;
  let store_row: any;
  let settings_row: any;

  const rate_for_ciiu = {
    rate_per_mil: 9.66,
    municipality_code: '11001',
    municipality_name: 'Bogotá',
    ciiu_code: '4711',
    ciiu_description: 'Comercio',
  };
  const generic_rate = { ...rate_for_ciiu, rate_per_mil: 4.14, ciiu_code: null };

  beforeEach(() => {
    store_row = {
      id: 1,
      name: 'Tienda Centro',
      organization_id: 10,
      municipality_code: '11001',
      ciiu_code: '9999',
    };
    settings_row = { settings: { fiscal_data: { ciiu: '4711' } } };
    global_prisma = {
      stores: { findUnique: jest.fn().mockImplementation(async () => store_row) },
      organizations: {
        findUnique: jest
          .fn()
          .mockResolvedValue({ ciiu_code: null, fiscal_responsibilities: [], name: 'Org' }),
      },
      store_settings: { findFirst: jest.fn().mockImplementation(async () => settings_row) },
      organization_settings: { findUnique: jest.fn().mockResolvedValue(null) },
      addresses: { findFirst: jest.fn().mockResolvedValue(null) },
      ica_municipal_rates: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) => {
          if (where.municipality_code !== '11001') return null;
          if (where.ciiu_code === '4711') return rate_for_ciiu;
          if (where.ciiu_code === null) return generic_rate;
          return null;
        }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
      },
    };
    store_prisma = {
      invoices: {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, invoice_type: 'sales_invoice', subtotal_amount: 1000000 },
        ]),
      },
    };
    service = new IcaService(store_prisma, global_prisma);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('resolve y reporte usan la misma tarifa (municipio y CIIU de la tienda)', async () => {
    const resolved: any = await service.resolveStoreIcaRate();
    const report: any = await service.getIcaReport('2026-01');

    expect(resolved.rate_per_mil).toBe(9.66);
    expect(report.breakdown[0].rate_per_mil).toBe(resolved.rate_per_mil);
    expect(report.total_ica).toBe(9660);
  });

  describe('CIIU con una sola regla (caso «dos CIIU», r1 H6)', () => {
    const A = '4711';
    const B = '4719';
    const C = '5611';

    it('JSON ciiu=A, columna=B, settings.ica=C → A', async () => {
      store_row.ciiu_code = B;
      settings_row = { settings: { fiscal_data: { ciiu: A }, ica: { ciiu_code: C } } };
      expect((await service.resolveStoreIcaContext(1)).ciiu_code).toBe(A);
    });

    it('solo columna → B; solo settings.ica → C', async () => {
      store_row.ciiu_code = B;
      settings_row = { settings: { fiscal_data: {} } };
      expect((await service.resolveStoreIcaContext(1)).ciiu_code).toBe(B);

      store_row.ciiu_code = null;
      settings_row = { settings: { fiscal_data: {}, ica: { ciiu_code: C } } };
      expect((await service.resolveStoreIcaContext(1)).ciiu_code).toBe(C);
    });

    it('la organización solo es respaldo: su JSON y su columna si la tienda no tiene CIIU', async () => {
      store_row.ciiu_code = null;
      settings_row = { settings: { fiscal_data: { legal_name: 'X' } } };
      global_prisma.organization_settings.findUnique.mockResolvedValue({
        settings: { fiscal_data: { ciiu: A } },
      });
      global_prisma.organizations.findUnique.mockResolvedValue({
        ciiu_code: B,
        fiscal_responsibilities: [],
        name: 'Org',
      });
      expect((await service.resolveStoreIcaContext(1)).ciiu_code).toBe(A);

      global_prisma.organization_settings.findUnique.mockResolvedValue(null);
      expect((await service.resolveStoreIcaContext(1)).ciiu_code).toBe(B);
    });

    it('la organización también lee el legado settings.ica.ciiu_code (último respaldo)', async () => {
      store_row.ciiu_code = null;
      settings_row = { settings: { fiscal_data: { legal_name: 'X' } } };
      global_prisma.organization_settings.findUnique.mockResolvedValue({
        settings: { fiscal_data: {}, ica: { ciiu_code: C } },
      });
      global_prisma.organizations.findUnique.mockResolvedValue({
        ciiu_code: null,
        fiscal_responsibilities: [],
        name: 'Org',
      });
      expect((await service.resolveStoreIcaContext(1)).ciiu_code).toBe(C);
    });
  });

  it('una tienda sin municipio no lanza en el contexto: queda pendiente con nombre legible', async () => {
    store_row.municipality_code = null;
    const ctx = await service.resolveStoreIcaContext(1);

    expect(ctx.status).toBe('PENDING_MUNICIPALITY');
    expect(ctx.store_name).toBe('Tienda Centro');
    expect(ctx.rate).toBeNull();
  });

  it('régimen SIMPLE (O-47): sin ICA independiente, con nota legible', async () => {
    settings_row = {
      settings: { fiscal_data: { tax_responsibilities: ['O-47'] } },
    };
    const resolved: any = await service.resolveStoreIcaRate();
    const report: any = await service.getIcaReport('2026-01');

    expect(resolved.status).toBe('SIMPLE_REGIME');
    expect(resolved.rate_per_mil).toBeNull();
    expect(resolved.note).toContain('Régimen Simple');
    expect(report.ica_not_applicable).toBe(true);
    expect(report.note).toContain('Régimen Simple');
    expect(report.total_ica).toBe(0);
    expect(report.warnings.map((w: any) => w.code)).toContain('ICA_SIMPLE_REGIME');
    expect(store_prisma.invoices.findMany).not.toHaveBeenCalled();
  });

  it('sin tarifa configurada: aviso ICA_RATE_NOT_CONFIGURED con nombre de la tienda', async () => {
    global_prisma.ica_municipal_rates.findFirst.mockResolvedValue(null);
    const report: any = await service.getIcaReport('2026-01');

    expect(report.warnings).toEqual([
      expect.objectContaining({
        code: 'ICA_RATE_NOT_CONFIGURED',
        store_name: 'Tienda Centro',
      }),
    ]);
  });

  it('periodicidad: bimestre en UTC; trimestre ya no se admite', async () => {
    await service.getIcaReport('2026-B1');
    const args = store_prisma.invoices.findMany.mock.calls[0][0];
    expect(args.where.issue_date.gte).toEqual(new Date(Date.UTC(2026, 0, 1)));
    expect(args.where.issue_date.lt).toEqual(new Date(Date.UTC(2026, 2, 1)));

    await expect(service.getIcaReport('2026-Q1')).rejects.toMatchObject({
      response: expect.objectContaining({ error_code: 'ICA_INVALID_PERIOD' }),
    });
  });

  it('findAllRates filtra por búsqueda y pagina', async () => {
    await service.findAllRates({ search: 'bogo', page: 2, limit: 10 });
    const args = global_prisma.ica_municipal_rates.findMany.mock.calls[0][0];

    expect(args.skip).toBe(10);
    expect(args.take).toBe(10);
    expect(args.where.OR).toEqual(
      expect.arrayContaining([
        { municipality_name: { contains: 'bogo', mode: 'insensitive' } },
      ]),
    );
  });
});
