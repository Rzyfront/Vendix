import { WithholdingTaxService } from './withholding-tax.service';
import { AccountMappingService } from '../accounting/account-mappings/account-mapping.service';
import { RETEFUENTE_ACCOUNT_BY_APPLIES_TO } from 'src/common/services/data/default-account-mappings.data';

/**
 * Unit tests for the calculations audit list (`findAllCalculations`).
 * The scoped Prisma client is mocked — tenant scoping itself is owned by
 * StorePrismaService and is out of scope here. These tests pin down the
 * where-clause building (role / counterparty / year vs month-range filters)
 * and the pagination contract returned to the controller.
 */
describe('WithholdingTaxService.findAllCalculations', () => {
  const findMany = jest.fn();
  const count = jest.fn();

  const mock_prisma = {
    withholding_calculations: { findMany, count },
  };

  // Only `prisma` is exercised by findAllCalculations; other deps are unused.
  // Positional construction means every constructor widening lands here — the
  // count must match calculator, event_emitter, fiscalScope, fiscalGate,
  // withholdingFlow and accountMappings, in that order.
  const service = new WithholdingTaxService(
    mock_prisma as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
    undefined as any,
  );

  beforeEach(() => {
    findMany.mockReset().mockResolvedValue([{ id: 1 }]);
    count.mockReset().mockResolvedValue(1);
  });

  it('returns paginated envelope inputs with defaults (page=1, limit=20)', async () => {
    const result = await service.findAllCalculations({});

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {},
        orderBy: { created_at: 'desc' },
        skip: 0,
        take: 20,
      }),
    );
    expect(count).toHaveBeenCalledWith({ where: {} });
    expect(result).toEqual({ data: [{ id: 1 }], total: 1, page: 1, limit: 20 });
  });

  it('applies role, supplier and concept filters', async () => {
    await service.findAllCalculations({
      role: 'practiced',
      supplier_id: 7,
      concept_id: 3,
    });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { role: 'practiced', supplier_id: 7, concept_id: 3 },
      }),
    );
  });

  it('filters by year column when only year is provided', async () => {
    await service.findAllCalculations({ year: 2025 });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { year: 2025 } }),
    );
  });

  it('filters by created_at month range when year + month are provided', async () => {
    await service.findAllCalculations({ year: 2025, month: 3 });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          created_at: {
            gte: new Date(2025, 2, 1),
            lt: new Date(2025, 3, 1),
          },
        },
      }),
    );
  });

  it('computes skip/take from page and limit', async () => {
    await service.findAllCalculations({ page: 3, limit: 10 });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ skip: 20, take: 10 }),
    );
  });

  it('includes concept, supplier, customer and invoice relations', async () => {
    await service.findAllCalculations({});

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          concept: expect.anything(),
          supplier: expect.anything(),
          customer: expect.anything(),
          invoice: expect.anything(),
        }),
      }),
    );
  });
});

/**
 * QUI-576 — el preview de la retención sufrida del POS agrupa bienes y
 * servicios igual que el cobro (`resolveSufferedByOperation`), porque el POS
 * cobra el neto (total − esta retención) y ambos números deben coincidir.
 */
describe('WithholdingTaxService.previewWithholding — suffered por grupos', () => {
  const { RequestContextService } = jest.requireActual(
    '@common/context/request-context.service',
  );
  const resolveSufferedByOperation = jest.fn().mockResolvedValue({
    lines: [{ amount: 100 }, { amount: 25.5 }],
    uvt_value_used: 0,
    counterparty_type: null,
  });
  const service = new WithholdingTaxService(
    {} as any,
    undefined as any,
    undefined as any,
    undefined as any,
    { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
    { resolveSufferedByOperation } as any,
    {} as any,
  );

  beforeEach(() => {
    resolveSufferedByOperation.mockClear();
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 1, store_id: 2 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('con items: los pasa tal cual (bienes y servicios aparte)', async () => {
    const result = await service.previewWithholding({
      role: 'suffered',
      customer_id: 9,
      base: 1500,
      ivaAmount: 190,
      items: [
        { product_type: null, base: 1000, ivaAmount: 190 },
        { product_type: 'service', base: 500, ivaAmount: 0 },
      ],
    } as any);

    expect(resolveSufferedByOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        customer_id: 9,
        items: [
          { product_type: null, base: 1000, ivaAmount: 190 },
          { product_type: 'service', base: 500, ivaAmount: 0 },
        ],
      }),
    );
    expect(result.total_withholding).toBe(125.5);
  });

  it('sin items: un solo grupo con base/ivaAmount (histórico)', async () => {
    await service.previewWithholding({
      role: 'suffered',
      customer_id: 9,
      base: 1500,
      ivaAmount: 190,
    } as any);

    expect(resolveSufferedByOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [{ product_type: null, base: 1500, ivaAmount: 190 }],
      }),
    );
  });

  it('items: [] se trata como sin items: un solo grupo con base/ivaAmount', async () => {
    await service.previewWithholding({
      role: 'suffered',
      customer_id: 9,
      base: 1500,
      ivaAmount: 190,
      items: [],
    } as any);

    expect(resolveSufferedByOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        items: [{ product_type: null, base: 1500, ivaAmount: 190 }],
      }),
    );
  });

  it('practiced: el tipo de cada línea sale del catálogo y mandan base/ivaAmount (QUI-1208)', async () => {
    const resolvePracticed = jest.fn().mockResolvedValue({
      lines: [{ amount: 40, concept_id: 7, concept_code: 'SERV' }],
      uvt_value_used: 0,
      counterparty_type: null,
      review_concepts: ['Honorarios'],
      missing_purchase_concept: true,
    });
    const products = {
      findMany: jest.fn().mockResolvedValue([{ id: 9, product_type: 'service' }]),
    };
    const withholding_concepts = {
      findMany: jest.fn().mockResolvedValue([{ id: 7, name: 'Servicios generales' }]),
    };
    const practicedService = new WithholdingTaxService(
      { products, withholding_concepts } as any,
      undefined as any,
      undefined as any,
      undefined as any,
      { isAreaEnabled: jest.fn().mockResolvedValue(true) } as any,
      { resolveSufferedByOperation, resolvePracticed } as any,
      {} as any,
    );

    const result = await practicedService.previewWithholding({
      role: 'practiced',
      supplier_id: 4,
      base: 1500,
      ivaAmount: 190,
      items: [
        { product_id: 9, product_type: null, base: 1000, ivaAmount: 190 },
        { product_type: 'physical', base: 500 },
      ],
    } as any);

    expect(result.lines[0]).toMatchObject({ amount: 40, concept_name: 'Servicios generales' });
    expect(result.review_concepts).toEqual(['Honorarios']);
    expect(result.missing_purchase_concept).toBe(true);
    expect(withholding_concepts.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [7] }, organization_id: 1 } }),
    );
    expect(resolvePracticed).toHaveBeenCalledWith(
      expect.objectContaining({
        with_review: true,
        supplier_id: 4,
        base: 1500,
        ivaAmount: 190,
        items: [
          { product_type: 'service', base: 1000, ivaAmount: 190 },
          { product_type: 'physical', base: 500, ivaAmount: 0 },
        ],
      }),
    );
    expect(resolveSufferedByOperation).not.toHaveBeenCalled();
    expect(result.total_withholding).toBe(40);
  });
});

/**
 * QUI-576 (P2-4) — el DTO del preview rechaza bases e impuestos negativos.
 */
describe('PreviewWithholdingItemDto — @Min(0)', () => {
  const { validate } = jest.requireActual('class-validator');
  const { plainToInstance } = jest.requireActual('class-transformer');
  const { PreviewWithholdingItemDto } = jest.requireActual(
    './dto/preview-withholding.dto',
  );

  it('base o ivaAmount negativos son inválidos; 0 es válido', async () => {
    const errorsOf = async (plain: Record<string, unknown>) =>
      (await validate(plainToInstance(PreviewWithholdingItemDto, plain))).map(
        (error: { property: string }) => error.property,
      );

    expect(await errorsOf({ base: -1, ivaAmount: 0 })).toEqual(['base']);
    expect(await errorsOf({ base: 100, ivaAmount: -5 })).toEqual(['ivaAmount']);
    expect(await errorsOf({ base: 0, ivaAmount: 0 })).toEqual([]);
  });
});

describe('WithholdingTaxService — practiced vs suffered (RQ5.4)', () => {
  const aggregate = jest.fn();
  const calcFindMany = jest.fn();
  const update = jest.fn();
  const conceptFindFirst = jest.fn();
  const mappingFindFirst = jest.fn();
  const candidatesQueue: any[][] = [];

  const mock_prisma: any = {
    withholding_concepts: {
      count: jest.fn().mockResolvedValue(3),
      findFirst: conceptFindFirst,
      update,
    },
    uvt_values: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn(async ({ data }: any) => data),
    },
    official_uvt_values: {
      findMany: jest.fn().mockResolvedValue([]),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    accounting_account_mappings: { findFirst: mappingFindFirst },
    stores: {
      findFirst: jest.fn().mockResolvedValue({ id: 2 }),
      findMany: jest.fn().mockResolvedValue([{ id: 2 }]),
    },
    withholding_calculations: { aggregate, findMany: calcFindMany },
    suppliers: {
      findFirst: jest.fn().mockResolvedValue({ name: 'Proveedor', tax_id: '9' }),
    },
    chart_of_accounts: {
      // r6 H3: the plan is read with `loadPlanAccounts` (findMany): codes go
      // through the same table as findFirst, a prefix returns the next queued
      // candidate list (empty by default).
      findMany: jest.fn(async ({ where }: any): Promise<any[]> => {
        if (Array.isArray(where?.code?.in)) {
          const rows = await Promise.all(
            where.code.in.map((code: string) =>
              mock_prisma.chart_of_accounts.findFirst({ where: { code } }),
            ),
          );
          return rows.filter(Boolean);
        }
        return candidatesQueue.shift() ?? [];
      }),
      findFirst: jest.fn(async ({ where }: any) =>
        ({
          '2365': { code: '2365', name: 'Retención en la fuente', is_active: true, accepts_entries: false },
          '236540': { code: '236540', name: 'Compras', is_active: true, accepts_entries: true },
          '135515': { code: '135515', name: 'Retención en la fuente', is_active: true, accepts_entries: true },
          '236805': { code: '236805', name: 'ICA retenido', is_active: true, accepts_entries: true },
          '236515': { code: '236515', name: 'Honorarios', is_active: true, accepts_entries: true },
          '236520': { code: '236520', name: 'Servicios', is_active: true, accepts_entries: true },
          '236525': { code: '236525', name: 'Compras', is_active: true, accepts_entries: true },
          '236530': { code: '236530', name: 'Arrendamientos', is_active: true, accepts_entries: true },
        })[where.code as string] ?? null,
      ),
    },
  };
  (mock_prisma as any).withoutScope = () => mock_prisma;
  const fiscalScope = {
    resolveAccountingEntityForFiscal: jest.fn().mockResolvedValue({ id: 5 }),
    // develop: getStats filtra por visibilidad de tienda según el fiscal_scope.
    getFiscalScope: jest.fn().mockResolvedValue('STORE'),
    // The single mapping service reads the scope through `requireFiscalScope`.
    requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
  };
  // The REAL mapping service (the engine's resolver) over the mocked Prisma:
  // the concept decision must come from it, not from a copy.
  const accountMappings = new AccountMappingService(
    mock_prisma as any,
    { get: jest.fn().mockResolvedValue(undefined), set: jest.fn() } as any,
    { keys: jest.fn().mockResolvedValue([]), del: jest.fn() } as any,
    fiscalScope as any,
  );
  const service = new WithholdingTaxService(
    mock_prisma as any,
    undefined as any,
    undefined as any,
    fiscalScope as any,
    undefined as any,
    undefined as any,
    accountMappings,
  );
  const userRetefuenteRow = (code = '236540') => ({
    origin: 'user',
    account: { id: 1, code },
  });

  let RequestContextService: any;
  beforeAll(async () => {
    ({ RequestContextService } = await import(
      '@common/context/request-context.service'
    ));
  });

  const inContext = <T>(fn: () => Promise<T>) =>
    RequestContextService.run(
      { organization_id: 1, store_id: 2, is_super_admin: false },
      fn,
    );

  beforeEach(() => {
    aggregate
      .mockReset()
      .mockResolvedValue({ _sum: {}, _count: 0 });
    calcFindMany.mockReset().mockResolvedValue([]);
    update.mockReset().mockResolvedValue({ id: 9 });
    conceptFindFirst.mockReset().mockResolvedValue({ id: 9 });
    mappingFindFirst.mockReset().mockResolvedValue(null);
    fiscalScope.getFiscalScope.mockReset().mockResolvedValue('STORE');
    fiscalScope.requireFiscalScope.mockReset().mockResolvedValue('STORE');
    mock_prisma.stores.findFirst.mockReset().mockResolvedValue({ id: 2 });
    mock_prisma.stores.findMany.mockReset().mockResolvedValue([{ id: 2 }]);
  });

  it('getStats totals only practiced withholdings (monthly and yearly)', async () => {
    await inContext(() => service.getStats());
    expect(aggregate).toHaveBeenCalledTimes(2);
    for (const [args] of aggregate.mock.calls) {
      expect(args.where.role).toBe('practiced');
    }
  });

  it('QUI-1207: getStats marca que usa la UVT del año anterior', async () => {
    const year = new Date().getFullYear();
    mock_prisma.official_uvt_values.findFirst.mockResolvedValueOnce({
      year: year - 1,
      value_cop: 52374,
    });
    await expect(inContext(() => service.getStats())).resolves.toMatchObject({
      current_uvt_value: 52374,
      current_uvt_year: year - 1,
      current_uvt_is_fallback: true,
    });
  });

  it('QUI-1207: la lista combina las oficiales con el valor propio', async () => {
    const own = { accounting_entity_id: null, year: 2025, value_cop: 50000 };
    const officials: Record<number, number> = { 2025: 49799, 2026: 52374 };
    mock_prisma.uvt_values.findMany.mockImplementation(async ({ where }: any) =>
      !where.year || where.year.lte >= 2025 ? [own] : [],
    );
    mock_prisma.official_uvt_values.findMany.mockResolvedValueOnce(
      Object.entries(officials).map(([y, v]) => ({ year: Number(y), value_cop: v })),
    );
    mock_prisma.official_uvt_values.findFirst.mockImplementation(
      async ({ where }: any) => ({
        year: where.year.lte,
        value_cop: officials[where.year.lte],
      }),
    );

    const list = await inContext(() => service.findAllUvt());

    mock_prisma.uvt_values.findMany.mockResolvedValue([]);
    mock_prisma.official_uvt_values.findFirst.mockResolvedValue(null);
    expect(list).toEqual([
      { year: 2026, value_cop: 52374, source: 'official', official_value_cop: 52374 },
      { year: 2025, value_cop: 50000, source: 'organization', official_value_cop: 49799 },
    ]);
  });

  it('QUI-1207: sobrescribir y volver a heredar solo tocan la propia organización', async () => {
    await inContext(() => service.createUvt({ year: 2025, value_cop: 50000 }));
    expect(mock_prisma.uvt_values.updateMany.mock.calls[0][0].where).toEqual({
      organization_id: 1,
      year: 2025,
    });
    expect(mock_prisma.uvt_values.create.mock.calls[0][0].data).toMatchObject({
      organization_id: 1,
      accounting_entity_id: null,
      year: 2025,
    });

    await inContext(() => service.removeUvt(2025));
    expect(mock_prisma.uvt_values.deleteMany).toHaveBeenCalledWith({
      where: { organization_id: 1, year: 2025 },
    });
  });

  it('QUI-1207: con un NIT por tienda, guardar o quitar el valor propio alcanza las filas de todas las tiendas', async () => {
    const other_org = { id: 9, organization_id: 7, accounting_entity_id: null, year: 2026, value_cop: 70000 };
    let rows: any[] = [
      { id: 1, organization_id: 1, accounting_entity_id: 11, year: 2026, value_cop: 61000 },
      other_org,
    ];
    const matches = (row: any, where: any) =>
      Object.entries(where).every(([key, value]) => row[key] === value);
    const base = {
      uvt_values: {
        updateMany: async ({ where, data }: any) => {
          rows = rows.map((row) => (matches(row, where) ? { ...row, ...data } : row));
        },
        findFirst: async ({ where }: any) => rows.find((row) => matches(row, where)) ?? null,
        create: async ({ data }: any) => {
          rows.push({ id: rows.length + 10, ...data });
          return data;
        },
        deleteMany: async ({ where }: any) => {
          const before = rows.length;
          rows = rows.filter((row) => !matches(row, where));
          return { count: before - rows.length };
        },
      },
    };
    const spy = jest.spyOn(mock_prisma, 'withoutScope').mockReturnValue(base);
    try {
      await inContext(() => service.createUvt({ year: 2026, value_cop: 60000 }));
      expect(
        rows
          .filter((row) => row.organization_id === 1)
          .map((row) => [row.accounting_entity_id, Number(row.value_cop)]),
      ).toEqual([
        [11, 60000],
        [null, 60000],
      ]);

      await expect(inContext(() => service.removeUvt(2026))).resolves.toEqual({
        year: 2026,
        removed: 2,
      });
      expect(rows).toEqual([other_org]);
    } finally {
      spy.mockRestore();
    }
  });

  it('QUI-1207: si otra persona guardó a la vez el primer valor, corrige esa fila en vez de fallar', async () => {
    const row = { id: 5, organization_id: 1, accounting_entity_id: null, year: 2026, value_cop: 60000 };
    const uvt_values = {
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      findFirst: jest.fn().mockResolvedValueOnce(null).mockResolvedValueOnce(row),
      create: jest.fn().mockRejectedValue({ code: 'P2002' }),
    };
    const spy = jest
      .spyOn(mock_prisma as any, 'withoutScope')
      .mockReturnValue({ uvt_values });
    try {
      const save = () =>
        inContext(() => service.createUvt({ year: 2026, value_cop: 60000 }));
      await expect(save()).resolves.toEqual(row);
      expect(uvt_values.updateMany).toHaveBeenCalledTimes(2);

      uvt_values.findFirst.mockResolvedValue(null);
      uvt_values.create.mockRejectedValue(new Error('sin conexión'));
      await expect(save()).rejects.toThrow('sin conexión');
    } finally {
      spy.mockRestore();
    }
  });

  it('QUI-1207: el 31 de diciembre de noche las tarjetas y la calculadora siguen en el año de la tienda', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2027-01-01T01:00:00Z'));
    try {
      await inContext(() => service.getStats());
      const [monthly, yearly] = aggregate.mock.calls.map(([args]) => args.where);
      expect(monthly.year).toBe(2026);
      expect(monthly.created_at.gte.toISOString()).toBe('2026-12-01T05:00:00.000Z');
      expect(yearly.year).toBe(2026);

      const calculateWithholding = jest.fn().mockResolvedValue({ applies: false });
      const manual = new WithholdingTaxService(
        mock_prisma as any,
        { calculateWithholding } as any,
        undefined as any,
        undefined as any,
        undefined as any,
        undefined as any,
        undefined as any,
      );
      await inContext(() => manual.calculateWithholding(1_000_000, 'COMPRAS'));
      expect(calculateWithholding.mock.calls[0][0].year).toBe(2026);
    } finally {
      jest.useRealTimers();
    }
  });

  it('QUI-1207: aplicar retención a un documento de 2025 usa la UVT 2025', async () => {
    const calculateWithholding = jest.fn().mockResolvedValue({ applies: false });
    const prisma: any = {
      invoices: {
        findFirst: jest.fn().mockResolvedValue({
          id: 3,
          subtotal_amount: 1_000_000,
          issue_date: new Date('2025-12-31T00:00:00Z'),
        }),
      },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const own = new WithholdingTaxService(
      prisma,
      { calculateWithholding } as any,
      undefined as any,
      fiscalScope as any,
      undefined as any,
      undefined as any,
      undefined as any,
    );
    await inContext(() => own.applyWithholding(3, 'RTE_COMPRAS'));
    expect(calculateWithholding).toHaveBeenCalledWith(
      expect.objectContaining({ organization_id: 1, year: 2025 }),
    );
  });

  it('art. 381 certificate only sums practiced withholdings', async () => {
    await inContext(() => service.generateCertificate(7, 2026));
    expect(calcFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ role: 'practiced', supplier_id: 7 }),
      }),
    );
  });

  it('updateConcept persists is_active so the "Activo" switch saves', async () => {
    await inContext(() => service.updateConcept(9, { is_active: false } as any));
    expect(update).toHaveBeenCalledWith({
      where: { id: 9 },
      data: { is_active: false },
    });
  });

  it.each([
    ['2365', 'es de agrupación'],
    ['135515', 'retenciones por pagar'],
    ['999999', 'no existe en el plan de cuentas'],
  ])('H5: updateConcept rechaza la cuenta %s (%s) y no guarda', async (code, text) => {
    const error: any = await inContext(() =>
      service.updateConcept(9, { account_code: code } as any),
    ).catch((e: any) => e);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_ENTITY_ACCOUNT_001');
    expect(error.message).toContain(text);
    expect(update).not.toHaveBeenCalled();
  });

  it('H5: updateConcept guarda una auxiliar 2365xx y vaciarla vuelve al mapeo', async () => {
    await inContext(() => service.updateConcept(9, { account_code: ' 236540 ' } as any));
    // r7 H4: a new account sent by the merchant is their choice.
    expect(update).toHaveBeenLastCalledWith({ where: { id: 9 }, data: { account_code: '236540', account_origin: 'user' } });
    await inContext(() => service.updateConcept(9, { account_code: '' } as any));
    expect(update).toHaveBeenLastCalledWith({ where: { id: 9 }, data: { account_code: null } });
  });

  it('H5: createConcept rechaza una cuenta de agrupación antes de crear', async () => {
    const create = jest.fn();
    (mock_prisma.withholding_concepts as any).create = create;
    conceptFindFirst.mockResolvedValueOnce(null);
    const error: any = await inContext(() =>
      service.createConcept({ code: 'RF-X', name: 'X', rate: 2.5, applies_to: 'purchase', account_code: '2365' } as any),
    ).catch((e: any) => e);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_ENTITY_ACCOUNT_001');
    expect(create).not.toHaveBeenCalled();
  });
  it('r5 H3: un concepto retefuente rechaza una cuenta de ReteICA (2368)', async () => {
    conceptFindFirst.mockResolvedValue({ id: 9, withholding_type: 'retefuente', account_code: null });
    const error: any = await inContext(() =>
      service.updateConcept(9, { account_code: '236805' } as any),
    ).catch((e: any) => e);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_ENTITY_ACCOUNT_001');
    expect(error.message).toContain('2365');
    expect(update).not.toHaveBeenCalled();
  });

  it('r5 H3: un concepto reteica guarda 2368xx y rechaza 2365xx', async () => {
    conceptFindFirst.mockResolvedValue({ id: 9, withholding_type: 'reteica', account_code: null });
    await inContext(() => service.updateConcept(9, { account_code: '236805' } as any));
    expect(update).toHaveBeenLastCalledWith({ where: { id: 9 }, data: { account_code: '236805', account_origin: 'user' } });
    update.mockClear();
    const error: any = await inContext(() =>
      service.updateConcept(9, { account_code: '236540' } as any),
    ).catch((e: any) => e);
    expect(error.message).toContain('2368');
    expect(update).not.toHaveBeenCalled();
  });

  it('r5 H3: cambiar solo el tipo valida la cuenta que el concepto ya tiene', async () => {
    conceptFindFirst.mockResolvedValue({ id: 9, withholding_type: 'retefuente', account_code: '236540' });
    const error: any = await inContext(() =>
      service.updateConcept(9, { withholding_type: 'reteica' } as any),
    ).catch((e: any) => e);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_ENTITY_ACCOUNT_001');
    expect(update).not.toHaveBeenCalled();
  });

  it('r5 H3: createConcept reteica rechaza una cuenta 2365xx antes de crear', async () => {
    const create = jest.fn();
    (mock_prisma.withholding_concepts as any).create = create;
    conceptFindFirst.mockResolvedValueOnce(null);
    const error: any = await inContext(() =>
      service.createConcept({ code: 'ICA-X', name: 'X', rate: 0.966, applies_to: 'purchase', withholding_type: 'reteica', account_code: '236540' } as any),
    ).catch((e: any) => e);
    expect(JSON.stringify(error.getResponse())).toContain('ACC_ENTITY_ACCOUNT_001');
    expect(create).not.toHaveBeenCalled();
  });

  /**
   * r1 H6 — Como contador, si cambio el tipo de un concepto de retención
   * (honorarios → servicios) cuya cuenta puso el sistema, quiero que la cuenta
   * pase a la del nuevo tipo y que el modal me lo diga; si la cuenta la elegí
   * yo, se respeta.
   */
  describe('r1 H6: cambiar applies_to recalcula la cuenta que puso el sistema', () => {
    const concept = (account_code: string | null) => ({
      id: 9,
      applies_to: 'fees',
      withholding_type: 'retefuente',
      accounting_entity_id: 5,
      account_code,
    });

    it.each([
      ['sin reenviar la cuenta', {}],
      ['reenviando la misma cuenta (modal de edición)', { account_code: '236515' }],
    ])('cuenta del sistema 236515, %s → 236520 y aviso', async (_t, extra) => {
      conceptFindFirst.mockResolvedValueOnce(concept('236515'));
      update.mockImplementationOnce(async ({ data }: any) => ({ id: 9, ...data }));
      const result: any = await inContext(() =>
        service.updateConcept(9, { applies_to: 'service', ...extra } as any),
      );
      expect(update.mock.calls[0][0].data).toMatchObject({ applies_to: 'service', account_code: '236520' });
      expect(result.account_notice).toBe(
        'La cuenta 236515 correspondía al tipo anterior; el concepto ahora usa 236520.',
      );
    });

    it('una cuenta elegida por el comercio se respeta al cambiar el tipo', async () => {
      conceptFindFirst.mockResolvedValueOnce(concept('236540'));
      const result: any = await inContext(() =>
        service.updateConcept(9, { applies_to: 'service', account_code: '236540' } as any),
      );
      expect(update.mock.calls[0][0].data.account_code).toBe('236540');
      expect(result.account_notice).toBeUndefined();
    });

    it('si el comercio cambia tipo y cuenta a la vez, gana su cuenta', async () => {
      conceptFindFirst.mockResolvedValueOnce(concept('236515'));
      await inContext(() =>
        service.updateConcept(9, { applies_to: 'service', account_code: '236540' } as any),
      );
      expect(update.mock.calls[0][0].data.account_code).toBe('236540');
    });

    it('sin cambio de applies_to no toca la cuenta', async () => {
      conceptFindFirst.mockResolvedValueOnce(concept('236515'));
      await inContext(() => service.updateConcept(9, { name: 'Otro nombre' } as any));
      expect(update.mock.calls[0][0].data.account_code).toBeUndefined();
    });
  });

  /**
   * r7 H4 — Como contador, quiero que el sistema recuerde si la cuenta de un
   * concepto la puso él o la elegí yo: la del sistema se vuelve a validar por
   * significado cada vez que se contabiliza; la mía se respeta.
   */
  describe('r7 H4: origen de la cuenta del concepto', () => {
    const concept = (account_code: string | null, account_origin: 'system' | 'user') => ({
      id: 9,
      applies_to: 'fees',
      withholding_type: 'retefuente',
      accounting_entity_id: 5,
      account_code,
      account_origin,
    });

    it('crear sin cuenta guarda la auxiliar del sistema con origen system', async () => {
      const create = jest.fn(async ({ data }: any) => data);
      (mock_prisma.withholding_concepts as any).create = create;
      conceptFindFirst.mockResolvedValueOnce(null);
      await inContext(() =>
        service.createConcept({ code: 'RF-O1', name: 'O', rate: 10, applies_to: 'fees' } as any),
      );
      expect(create.mock.calls[0][0].data).toMatchObject({ account_code: '236515', account_origin: 'system' });
    });

    /**
     * Como comercio que eligió su 236540 para la retefuente en Mapeos, quiero
     * que un concepto nuevo sin cuenta no reciba la auxiliar del sistema, para
     * que sus retenciones sigan en mi cuenta.
     */
    it('crear sin cuenta con un mapeo de retefuente elegido por el comercio no asigna la auxiliar del sistema', async () => {
      const create = jest.fn(async ({ data }: any) => data);
      (mock_prisma.withholding_concepts as any).create = create;
      conceptFindFirst.mockResolvedValueOnce(null);
      mappingFindFirst.mockResolvedValueOnce(userRetefuenteRow());
      await inContext(() =>
        service.createConcept({ code: 'RF-O3', name: 'O', rate: 10, applies_to: 'fees' } as any),
      );
      expect(create.mock.calls[0][0].data).toMatchObject({ account_code: null, account_origin: 'user' });
      // STORE scope: the row of the concept's own store (context store 2).
      expect(mappingFindFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            organization_id: 1,
            store_id: 2,
            mapping_key: 'withholding.practiced.retefuente_payable',
            is_active: true,
          }),
        }),
      );
    });

    it('con fiscal_scope ORGANIZATION el mapeo que cuenta es el de la organización (store_id null)', async () => {
      const create = jest.fn(async ({ data }: any) => data);
      (mock_prisma.withholding_concepts as any).create = create;
      conceptFindFirst.mockResolvedValueOnce(null);
      mappingFindFirst.mockResolvedValueOnce(null);
      fiscalScope.requireFiscalScope.mockResolvedValueOnce('ORGANIZATION');
      await inContext(() =>
        service.createConcept({ code: 'RF-O4', name: 'O', rate: 10, applies_to: 'fees' } as any),
      );
      expect(mappingFindFirst.mock.calls[0][0].where.store_id).toBeNull();
      expect(create.mock.calls[0][0].data).toMatchObject({ account_code: '236515', account_origin: 'system' });
    });

    /**
     * H3 (r13) — Como contador de una organización con contabilidad por tienda,
     * al crear un concepto de retefuente desde Organización → Retenciones (sin
     * tienda en la petición) no quiero que el sistema decida una cuenta a
     * ciegas: queda sin cuenta propia y el modal me avisa.
     */
    it('fiscal STORE + petición de organización con varias tiendas: no asigna cuenta del sistema y avisa', async () => {
      const create = jest.fn(async ({ data }: any) => ({ id: 1, ...data }));
      (mock_prisma.withholding_concepts as any).create = create;
      conceptFindFirst.mockResolvedValueOnce(null);
      mock_prisma.stores.findMany.mockResolvedValueOnce([{ id: 2 }, { id: 3 }]);
      const result: any = await RequestContextService.run(
        { organization_id: 1, is_super_admin: false },
        () => service.createConcept({ code: 'RF-ORG', name: 'O', rate: 10, applies_to: 'fees' } as any),
      );
      expect(create.mock.calls[0][0].data).toMatchObject({ account_code: null, account_origin: 'user' });
      expect(result.account_notice).toContain('no se eligió una tienda');
      // Never reads the organization row (store_id null) on its own.
      expect(mappingFindFirst).not.toHaveBeenCalled();
    });

    it('fiscal STORE + petición de organización con una sola tienda: lee el mapeo de esa tienda como el motor', async () => {
      const create = jest.fn(async ({ data }: any) => data);
      (mock_prisma.withholding_concepts as any).create = create;
      conceptFindFirst.mockResolvedValueOnce(null);
      mappingFindFirst.mockResolvedValueOnce(userRetefuenteRow());
      mock_prisma.stores.findMany.mockResolvedValueOnce([{ id: 7 }]);
      await RequestContextService.run(
        { organization_id: 1, is_super_admin: false },
        () => service.createConcept({ code: 'RF-ORG2', name: 'O', rate: 10, applies_to: 'fees' } as any),
      );
      expect(mappingFindFirst.mock.calls[0][0].where).toMatchObject({ store_id: 7 });
      // The store chose its own retefuente account: the concept does not override it.
      expect(create.mock.calls[0][0].data).toMatchObject({ account_code: null, account_origin: 'user' });
    });

    it('crear con una cuenta elegida guarda origen user', async () => {
      const create = jest.fn(async ({ data }: any) => data);
      (mock_prisma.withholding_concepts as any).create = create;
      conceptFindFirst.mockResolvedValueOnce(null);
      await inContext(() =>
        service.createConcept({ code: 'RF-O2', name: 'O', rate: 10, applies_to: 'fees', account_code: '236540' } as any),
      );
      expect(create.mock.calls[0][0].data).toMatchObject({ account_code: '236540', account_origin: 'user' });
    });

    it('reenviar la misma cuenta (modal de edición) no la convierte en elección del comercio', async () => {
      conceptFindFirst.mockResolvedValueOnce(concept('236515', 'system'));
      await inContext(() => service.updateConcept(9, { name: 'Otro', account_code: '236515' } as any));
      expect(update.mock.calls[0][0].data.account_origin).toBeUndefined();
    });

    it('cambiar applies_to recalcula la cuenta del sistema y la deja con origen system', async () => {
      conceptFindFirst.mockResolvedValueOnce(concept('236515', 'system'));
      await inContext(() => service.updateConcept(9, { applies_to: 'service' } as any));
      expect(update.mock.calls[0][0].data).toMatchObject({ account_code: '236520', account_origin: 'system' });
    });

    it('r7 H7: reenviar la misma cuenta no la valida contra el plan de quien edita', async () => {
      conceptFindFirst.mockResolvedValueOnce(concept('236515', 'user'));
      const accountsFindFirst = mock_prisma.chart_of_accounts.findFirst;
      accountsFindFirst.mockClear();
      await inContext(() =>
        service.updateConcept(9, { name: 'Honorarios PJ', account_code: '236515', withholding_type: 'retefuente' } as any),
      );
      expect(accountsFindFirst).not.toHaveBeenCalled();
      expect(update.mock.calls[0][0].data).toMatchObject({ name: 'Honorarios PJ', account_code: '236515' });
      expect(update.mock.calls[0][0].data.account_origin).toBeUndefined();
    });

    it('cambiar applies_to no toca una cuenta con origen user aunque sea el número del sistema', async () => {
      conceptFindFirst.mockResolvedValueOnce(concept('236515', 'user'));
      const result: any = await inContext(() => service.updateConcept(9, { applies_to: 'service' } as any));
      expect(update.mock.calls[0][0].data.account_code).toBeUndefined();
      expect(result.account_notice).toBeUndefined();
    });
  });

  describe('r9 H1: un concepto retefuente nuevo sin cuenta toma la auxiliar de su applies_to', () => {
    const createWith = async (dto: Record<string, unknown>) => {
      const create = jest.fn(async ({ data }: any) => data);
      (mock_prisma.withholding_concepts as any).create = create;
      conceptFindFirst.mockResolvedValueOnce(null);
      await inContext(() =>
        service.createConcept({ code: 'RF-N', name: 'N', rate: 4, ...dto } as any),
      );
      return create.mock.calls[0][0].data;
    };

    it.each([
      ['fees', '236515'],
      ['service', '236520'],
      ['rent', '236530'],
      ['purchase', '236525'],
    ])('%s sin cuenta guarda %s', async (applies_to, expected) => {
      expect(RETEFUENTE_ACCOUNT_BY_APPLIES_TO[applies_to as 'fees']).toBe(expected);
      const data = await createWith({ applies_to });
      expect(data.account_code).toBe(expected);
    });

    it('una cuenta personalizada se respeta', async () => {
      const data = await createWith({ applies_to: 'fees', account_code: '236540' });
      expect(data.account_code).toBe('236540');
    });

    it('si la auxiliar no existe en el plan de la entidad queda vacía (mapeo)', async () => {
      const data = await createWith({ applies_to: 'other' });
      expect(data.account_code).toBeNull();
    });

    /**
     * S7 / r11 H1 — Como contador con plan importado (2650: 236520 =
     * «Comisiones»), al crear un concepto de servicios sin cuenta no quiero
     * que se guarde la cuenta del sistema por número: queda sin cuenta propia
     * (usa el mapeo de retención) y el modal me lo dice.
     */
    const withCode236520 = async (name: string, run: () => Promise<void>) => {
      const findFirst = mock_prisma.chart_of_accounts.findFirst;
      const original = findFirst.getMockImplementation()!;
      findFirst.mockImplementation(async (args: any) =>
        args.where.code === '236520'
          ? { code: '236520', name, is_active: true, accepts_entries: true }
          : original(args),
      );
      try {
        await run();
      } finally {
        findFirst.mockImplementation(original);
      }
    };

    it('plan importado: 236520 «Comisiones» no se guarda y la respuesta trae el aviso', async () => {
      await withCode236520('Comisiones', async () => {
        const create = jest.fn(async ({ data }: any) => ({ id: 1, ...data }));
        (mock_prisma.withholding_concepts as any).create = create;
        conceptFindFirst.mockResolvedValueOnce(null);
        const result: any = await inContext(() =>
          service.createConcept({ code: 'RF-S', name: 'S', rate: 4, applies_to: 'service' } as any),
        );
        expect(create.mock.calls[0][0].data.account_code).toBeNull();
        expect(result.account_notice).toContain('La cuenta del sistema 236520 no corresponde en tu plan');
        expect(result.account_notice).toContain('«Comisiones»');
        expect(result.account_notice).toContain('Partidas por Clasificar');
      });
    });

    it('plan importado con una única equivalente de «Servicios» en 2365: guarda la equivalente y avisa', async () => {
      await withCode236520('Comisiones', async () => {
        candidatesQueue.push([
          { code: '236520', name: 'Comisiones', is_active: true, accepts_entries: true },
          { code: '236525', name: 'Servicios', is_active: true, accepts_entries: true },
        ]);
        const create = jest.fn(async ({ data }: any) => ({ id: 1, ...data }));
        (mock_prisma.withholding_concepts as any).create = create;
        conceptFindFirst.mockResolvedValueOnce(null);
        const result: any = await inContext(() =>
          service.createConcept({ code: 'RF-S2', name: 'S', rate: 4, applies_to: 'service' } as any),
        );
        expect(create.mock.calls[0][0].data.account_code).toBe('236525');
        expect(result.account_notice).toContain('se usó 236525 «Servicios»');
      });
    });

    /**
     * r2 H3 — Como contador cuyo plan no tiene la auxiliar del sistema
     * (236520), al crear un concepto de servicios sin cuenta quiero que se
     * busque su equivalente y que el modal me diga qué pasó, igual que cuando
     * el número existe con otro significado.
     */
    const without236520 = async (run: () => Promise<void>) => {
      const findFirst = mock_prisma.chart_of_accounts.findFirst;
      const original = findFirst.getMockImplementation()!;
      findFirst.mockImplementation(async (args: any) =>
        args.where.code === '236520' ? null : original(args),
      );
      try {
        await run();
      } finally {
        findFirst.mockImplementation(original);
      }
    };
    const createService = async (code: string) => {
      const create = jest.fn(async ({ data }: any) => ({ id: 1, ...data }));
      (mock_prisma.withholding_concepts as any).create = create;
      conceptFindFirst.mockResolvedValueOnce(null);
      const result: any = await inContext(() =>
        service.createConcept({ code, name: 'S', rate: 4, applies_to: 'service' } as any),
      );
      return { data: create.mock.calls[0][0].data, result };
    };

    it('r2 H3: la auxiliar del sistema no existe y hay una equivalente: la guarda y avisa', async () => {
      await without236520(async () => {
        candidatesQueue.push([
          { code: '236525', name: 'Servicios', is_active: true, accepts_entries: true },
        ]);
        const { data, result } = await createService('RF-S3');
        expect(data.account_code).toBe('236525');
        expect(result.account_notice).toBe(
          'La cuenta del sistema 236520 no se puede usar en tu plan (la cuenta 236520 no existe en tu plan de cuentas); se usó 236525 «Servicios», su equivalente.',
        );
      });
    });

    it('r6 H3: la misma equivalente en el plan de la entidad y en el heredado no es ambigua', async () => {
      await without236520(async () => {
        candidatesQueue.push([
          { code: '236525', name: 'Servicios', is_active: true, accepts_entries: true, accounting_entity_id: null },
          { code: '236525', name: 'Servicios', is_active: true, accepts_entries: true, accounting_entity_id: 5 },
        ]);
        const { data, result } = await createService('RF-S5');
        expect(data.account_code).toBe('236525');
        expect(result.account_notice).toContain('se usó 236525 «Servicios», su equivalente');
      });
    });

    it('r2 H3: la auxiliar del sistema no existe y no hay equivalente: queda sin cuenta y avisa', async () => {
      await without236520(async () => {
        const { data, result } = await createService('RF-S4');
        expect(data.account_code).toBeNull();
        expect(result.account_notice).toBe(
          'La cuenta del sistema 236520 no se puede usar en tu plan (la cuenta 236520 no existe en tu plan de cuentas); el concepto queda sin cuenta propia: hasta que le elijas una, sus retenciones irán a Partidas por Clasificar (con aviso), o a la cuenta de retención en la fuente que elijas en Mapeos.',
        );
      });
    });

    it('plan de Vendix: guarda la auxiliar del sistema sin aviso', async () => {
      const create = jest.fn(async ({ data }: any) => ({ id: 1, ...data }));
      (mock_prisma.withholding_concepts as any).create = create;
      conceptFindFirst.mockResolvedValueOnce(null);
      const result: any = await inContext(() =>
        service.createConcept({ code: 'RF-H', name: 'H', rate: 4, applies_to: 'fees' } as any),
      );
      expect(create.mock.calls[0][0].data.account_code).toBe('236515');
      expect(result.account_notice).toBeUndefined();
    });

    it('un concepto ReteICA sin cuenta no recibe una auxiliar de 2365', async () => {
      const data = await createWith({ applies_to: 'fees', withholding_type: 'reteica' });
      expect(data.account_code).toBeNull();
    });
  });
});
