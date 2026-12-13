import { RequestContextService } from '@common/context/request-context.service';
import { OrgTaxesService } from './taxes.service';
import { TaxFiscalType, TaxType } from '../../store/taxes/dto';

/** FQ5 (RQ5.2, RQ5.8): the organization can change `tax_type`; «Incluido» is persisted on both tables. */
describe('OrgTaxesService (FQ5) — tipo fiscal e Incluido', () => {
  let base: any;
  let service: OrgTaxesService;

  beforeEach(() => {
    base = {
      stores: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      tax_categories: {
        findFirst: jest.fn().mockResolvedValue({ id: 7, tax_rates: [] }),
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

  it('create guarda is_inclusive en la categoría y en la tasa', async () => {
    base.tax_categories.findFirst.mockResolvedValue(null); // no name collision
    await service.create(
      { name: 'IVA 19% Incluido', type: TaxType.PERCENTAGE, rate: 19, is_inclusive: true } as any,
      {},
    );
    const { data } = base.tax_categories.create.mock.calls[0][0];
    expect(data.is_inclusive).toBe(true);
    expect(data.tax_rates.create.is_inclusive).toBe(true);
  });

  it('update cambia tax_type e is_inclusive, y sincroniza la tasa', async () => {
    await service.update(7, { tax_type: TaxFiscalType.INC, is_inclusive: true, rate: 8 } as any, {});
    expect(base.tax_categories.update.mock.calls[0][0].data).toEqual({
      tax_type: 'inc',
      is_inclusive: true,
    });
    expect(base.tax_rates.updateMany).toHaveBeenCalledWith({
      where: { tax_category_id: 7 },
      data: { rate: 0.08, is_inclusive: true },
    });
  });

  describe('F7-R1 aislamiento: categoría de otra organización', () => {
    beforeEach(() => {
      base.tax_categories.findFirst.mockResolvedValue(null);
    });

    it.each([
      ['findOne', (svc: OrgTaxesService) => svc.findOne(99, {})],
      ['update', (svc: OrgTaxesService) => svc.update(99, { name: 'x' } as any, {})],
      ['remove', (svc: OrgTaxesService) => svc.remove(99, {})],
      ['restore', (svc: OrgTaxesService) => svc.restore(99, {})],
    ])('%s → 404 sin tocar datos', async (_name, run) => {
      const error: any = await run(service).catch((e) => e);
      expect(error.errorCode).toBe('CAT_FIND_001');
      expect(error.getStatus()).toBe(404);
      expect(base.tax_categories.update).not.toHaveBeenCalled();
      expect(base.tax_rates.updateMany).not.toHaveBeenCalled();
    });

    it('la búsqueda se limita a la organización del token y a sus tiendas', async () => {
      await service.findOne(99, {}).catch(() => undefined);
      const { where } = base.tax_categories.findFirst.mock.calls[0][0];
      expect(where.OR).toEqual([
        { organization_id: 10, store_id: null },
        { store_id: { in: [1] } },
      ]);
    });
  });

  it('crear desde la organización (alcance ORGANIZATION) guarda la categoría de la entidad: store_id null', async () => {
    base.tax_categories.findFirst.mockResolvedValue(null); // no name collision
    await service.create({ name: 'IVA 5%', rate: 5 } as any, {});
    const { data } = base.tax_categories.create.mock.calls[0][0];
    expect(data.store_id).toBeNull();
    expect(data.organization_id).toBe(10);
    expect(data.tax_rates.create.store_id).toBeNull();
  });

  it('F7-R1: bajo alcance STORE, una tienda de otra organización responde 404 y no crea nada', async () => {
    base.stores.findFirst = jest.fn().mockResolvedValue(null);
    const fiscalScope: any = { requireFiscalScope: jest.fn().mockResolvedValue('STORE') };
    service = new OrgTaxesService({ withoutScope: () => base } as any, fiscalScope);
    await expect(
      service.create({ name: 'IVA 19%', rate: 19, store_id: 99 } as any, {}),
    ).rejects.toMatchObject({ status: 404 });
    expect(base.stores.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ id: 99, organization_id: 10 }) }),
    );
    expect(base.tax_categories.create).not.toHaveBeenCalled();
  });
});
