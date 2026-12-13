import { RequestContextService } from '@common/context/request-context.service';
import { TaxesService } from './taxes.service';
import { OrgTaxesService } from '../../organization/taxes/taxes.service';
import { TaxFiscalType, TaxType } from './dto';

/**
 * A3/A4/A5 (impuestos-venta): «Impuestos de venta» only holds IVA, INC and
 * ICA. Creating a withholding category, or changing one to that type, is
 * rejected with a clear Spanish error (the same one Vex and the fiscal wizard
 * get, since both go through these services). Legacy withholding rows stay in
 * the database but are no longer listed nor counted.
 */
const WITHHOLDING_TYPES = [
  TaxFiscalType.WITHHOLDING,
  TaxFiscalType.RETEIVA,
  TaxFiscalType.RETEICA,
];
const SALES_ONLY = {
  OR: [
    { tax_type: null },
    { tax_type: { notIn: ['withholding', 'reteiva', 'reteica'] } },
  ],
};
const MESSAGE =
  'Las retenciones no se crean como impuesto de venta. Las retenciones se configuran en Contabilidad → Retenciones y declaraciones.';

function expectRejected(error: any) {
  expect(error.status).toBe(400);
  const body = error.getResponse();
  expect(body.error_code ?? body.code ?? JSON.stringify(body)).toContain(
    'TAX_WITHHOLDING_NOT_SALES_TAX_001',
  );
  expect(JSON.stringify(body)).toContain(MESSAGE);
}

describe('TaxesService (tienda) — retenciones no son impuestos de venta', () => {
  let prisma: any;
  let service: TaxesService;

  beforeEach(() => {
    prisma = {
      withoutScope: () => prisma,
      tax_categories: {
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 1, ...data })),
        update: jest.fn().mockImplementation(async ({ data }) => ({ id: 7, ...data })),
      },
      tax_rates: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const fiscalScope: any = { requireFiscalScope: jest.fn().mockResolvedValue('STORE') };
    service = new TaxesService(prisma, fiscalScope);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(WITHHOLDING_TYPES)('create con tax_type=%s ⇒ 400 claro y no escribe nada', async (tax_type) => {
    const error = await service
      .create({ name: 'Retención 2.5%', type: TaxType.PERCENTAGE, tax_type, rate: 2.5 } as any, {})
      .catch((e) => e);
    expectRejected(error);
    expect(prisma.tax_categories.create).not.toHaveBeenCalled();
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
    expect(prisma.tax_rates.updateMany).not.toHaveBeenCalled();
  });

  it('create con IVA sigue funcionando', async () => {
    await service.create(
      { name: 'IVA 19%', type: TaxType.PERCENTAGE, tax_type: TaxFiscalType.IVA, rate: 19 } as any,
      {},
    );
    expect(prisma.tax_categories.create.mock.calls[0][0].data.tax_type).toBe('iva');
  });

  it.each(WITHHOLDING_TYPES)('update de un IVA a %s ⇒ 400 y no escribe', async (tax_type) => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'iva', tax_rates: [] });
    const error = await service.update(7, { tax_type } as any, {}).catch((e) => e);
    expectRejected(error);
    expect(prisma.tax_categories.update).not.toHaveBeenCalled();
  });

  it('update de una retención legada sin cambiar su tipo no rompe (nombre)', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    await service.update(7, { name: 'Retención vieja', tax_type: TaxFiscalType.WITHHOLDING } as any, {});
    expect(prisma.tax_categories.update.mock.calls[0][0].data).toEqual({
      name: 'Retención vieja',
      tax_type: 'withholding',
    });
  });

  it('update de una retención legada a IVA está permitido', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7, tax_type: 'withholding', tax_rates: [] });
    await service.update(7, { tax_type: TaxFiscalType.IVA } as any, {});
    expect(prisma.tax_categories.update.mock.calls[0][0].data).toEqual({ tax_type: 'iva' });
  });

  it('la lista con búsqueda excluye retenciones sin pisar el OR de la búsqueda', async () => {
    await service.findAll({ page: 1, limit: 10, search: 'ret' } as any);
    const { where } = prisma.tax_categories.findMany.mock.calls[0][0];
    expect(where.AND).toEqual([SALES_ONLY]);
    expect(where.OR).toEqual([{ name: { contains: 'ret', mode: 'insensitive' } }]);
    expect(prisma.tax_categories.count.mock.calls[0][0].where).toBe(where);
  });

  it('los KPIs no cuentan las retenciones legadas', async () => {
    await service.getStats();
    expect(prisma.tax_categories.findMany.mock.calls[0][0].where).toEqual(SALES_ONLY);
  });
});

describe('OrgTaxesService — retenciones no son impuestos de venta', () => {
  let base: any;
  let service: OrgTaxesService;

  beforeEach(() => {
    base = {
      stores: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      tax_categories: {
        findFirst: jest.fn().mockResolvedValue({ id: 7, tax_type: 'iva', tax_rates: [] }),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        create: jest.fn().mockImplementation(async ({ data }) => ({ id: 1, ...data })),
        update: jest.fn().mockImplementation(async ({ data }) => ({ id: 7, ...data })),
      },
      tax_rates: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const fiscalScope: any = { requireFiscalScope: jest.fn().mockResolvedValue('ORGANIZATION') };
    service = new OrgTaxesService({ withoutScope: () => base } as any, fiscalScope);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each(WITHHOLDING_TYPES)('create con tax_type=%s ⇒ 400 claro y no escribe', async (tax_type) => {
    const error = await service
      .create({ name: 'ReteX', type: TaxType.PERCENTAGE, tax_type, rate: 1 } as any, {})
      .catch((e) => e);
    expectRejected(error);
    expect(base.tax_categories.create).not.toHaveBeenCalled();
  });

  it.each(WITHHOLDING_TYPES)('update a %s ⇒ 400 y no escribe', async (tax_type) => {
    const error = await service.update(7, { tax_type } as any, {}).catch((e) => e);
    expectRejected(error);
    expect(base.tax_categories.update).not.toHaveBeenCalled();
  });

  it('la lista y los KPIs excluyen las retenciones legadas', async () => {
    await service.findAll({ page: 1, limit: 10 } as any);
    expect(base.tax_categories.findMany.mock.calls[0][0].where).toEqual({
      organization_id: 10,
      store_id: null,
      archived_at: null,
      ...SALES_ONLY,
    });
    await service.getStats();
    expect(base.tax_categories.findMany.mock.calls[1][0].where).toEqual({
      organization_id: 10,
      store_id: null,
      ...SALES_ONLY,
    });
  });
});
