import { RequestContextService } from '@common/context/request-context.service';
import { TaxesService } from './taxes.service';
import { TaxFiscalType, TaxType } from './dto';

/**
 * FQ5 (RQ5.2, RQ5.8): `is_inclusive` is persisted on BOTH `tax_categories` and
 * `tax_rates`; the upsert and the update persist the percentage; stats count
 * every row, not the current page.
 */
describe('TaxesService (FQ5) — persistencia de «Incluido», porcentaje y KPIs', () => {
  let prisma: any;
  let service: TaxesService;

  beforeEach(() => {
    prisma = {
      withoutScope: () => prisma,
      tax_categories: {
        findFirst: jest.fn(),
        findMany: jest.fn(),
        create: jest
          .fn()
          .mockImplementation(async ({ data }) => ({ id: 1, ...data })),
        update: jest
          .fn()
          .mockImplementation(async ({ data }) => ({ id: 7, ...data })),
      },
      tax_rates: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const fiscalScope: any = {
      requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
    };
    service = new TaxesService(prisma, fiscalScope);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  const baseDto = {
    name: 'IVA 19% Incluido',
    type: TaxType.PERCENTAGE,
    tax_type: TaxFiscalType.IVA,
    rate: 19,
  };

  it('create guarda is_inclusive=true en la categoría y en la tasa', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue(null);
    await service.create({ ...baseDto, is_inclusive: true } as any, {});
    const { data } = prisma.tax_categories.create.mock.calls[0][0];
    expect(data.is_inclusive).toBe(true);
    expect(data.tax_rates.create.is_inclusive).toBe(true);
    expect(data.tax_rates.create.rate).toBeCloseTo(0.19, 5);
  });

  it('create sin is_inclusive guarda Agregado (false) en ambas tablas', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue(null);
    await service.create({ ...baseDto } as any, {});
    const { data } = prisma.tax_categories.create.mock.calls[0][0];
    expect(data.is_inclusive).toBe(false);
    expect(data.tax_rates.create.is_inclusive).toBe(false);
  });

  it('el upsert (nombre existente) guarda porcentaje, tipo fiscal e Incluido', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7 });
    await service.create(
      { ...baseDto, rate: 5, is_inclusive: true } as any,
      {},
    );
    const { data } = prisma.tax_categories.update.mock.calls[0][0];
    expect(data.is_inclusive).toBe(true);
    expect(prisma.tax_rates.updateMany).toHaveBeenCalledWith({
      where: { tax_category_id: 7 },
      data: expect.objectContaining({ rate: 0.05, is_inclusive: true }),
    });
  });

  it('el upsert sin is_inclusive no reinicia «Incluido» en la categoría ni en sus tasas (P2-3)', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7 });
    await service.create({ ...baseDto, rate: 5 } as any, {});
    const { data } = prisma.tax_categories.update.mock.calls[0][0];
    expect(data).not.toHaveProperty('is_inclusive');
    const rateData = prisma.tax_rates.updateMany.mock.calls[0][0].data;
    expect(rateData).not.toHaveProperty('is_inclusive');
    expect(rateData.rate).toBe(0.05);
  });

  it('update sincroniza is_inclusive y el porcentaje en tax_rates sin mandar columnas inexistentes a la categoría', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7 });
    await service.update(
      7,
      { rate: 8, is_inclusive: true, tax_type: TaxFiscalType.INC } as any,
      {},
    );
    const { data } = prisma.tax_categories.update.mock.calls[0][0];
    expect(data).toEqual({ is_inclusive: true, tax_type: 'inc' });
    expect(prisma.tax_rates.updateMany).toHaveBeenCalledWith({
      where: { tax_category_id: 7 },
      data: { rate: 0.08, is_inclusive: true },
    });
  });

  it('update sin campos de tasa no toca tax_rates', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue({ id: 7 });
    await service.update(7, { description: 'x' } as any, {});
    expect(prisma.tax_rates.updateMany).not.toHaveBeenCalled();
  });

  it('getStats cuenta todas las categorías, no solo la página actual', async () => {
    const mk = (tax_type: any, rate: number, inc: boolean) => ({
      tax_type,
      is_inclusive: inc,
      tax_rates: [{ rate, is_inclusive: inc }],
    });
    prisma.tax_categories.findMany.mockResolvedValue([
      mk('iva', 0.19, true),
      mk('iva', 0.05, false),
      mk(null, 0, false),
      mk('inc', 0.08, true),
    ]);
    await expect(service.getStats()).resolves.toEqual({
      total: 4,
      active: 4,
      iva: 3,
      inc: 1,
      exempt: 1,
      inclusive: 2,
    });
    expect(prisma.tax_categories.findMany.mock.calls[0][0]).not.toHaveProperty(
      'take',
    );
  });

  it('PATCH parcial no reinicia compuesto, prioridad ni «Incluido» (FQ5 · B1)', async () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { plainToInstance } = require('class-transformer');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { UpdateTaxCategoryDto } = require('./dto');
    const dto = plainToInstance(UpdateTaxCategoryDto, { name: 'Renombrado' });
    expect(dto.is_compound).toBeUndefined();
    expect(dto.sort_order).toBeUndefined();
    expect(dto.is_inclusive).toBeUndefined();
    expect(dto.status).toBeUndefined();
  });

  it('los impuestos leídos en grupo dan lo mismo que producto por producto (QUI-1396)', async () => {
    const assignment = (product_id: number, id: number, rate: number, is_inclusive = false) => ({
      product_id,
      tax_category_id: id,
      tax_categories: {
        id, name: `C${id}`, tax_type: 'iva', is_inclusive,
        tax_rates: [{ id: id * 10, name: `T${id}`, rate, is_inclusive, is_compound: false }],
      },
    });
    const rows = [assignment(1, 1, 0.19), assignment(2, 2, 0.05, true), assignment(2, 3, 0.08)];
    const findMany = jest.fn(async ({ where }: any) =>
      rows.filter((r) => (where.product_id.in ?? [where.product_id]).includes(r.product_id)),
    );
    const client = { product_tax_assignments: { findMany } };

    const loaded = await service.loadProductTaxAssignments([1, 2, 3], { client, store_id: 5 });
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0][0].where).toEqual({
      product_id: { in: [1, 2, 3] },
      products: { store_id: 5 },
    });

    for (const id of [1, 2, 3]) {
      const alone = await service.calculateProductTaxes(id, 1000, { client, store_id: 5 });
      const calls = findMany.mock.calls.length;
      const grouped = await service.calculateProductTaxes(id, 1000, {
        client, store_id: 5, assignments: loaded.get(id) ?? [],
      });
      expect(grouped).toEqual(alone);
      expect(findMany).toHaveBeenCalledTimes(calls);
    }
  });
});
