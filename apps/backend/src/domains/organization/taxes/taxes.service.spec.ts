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
});
