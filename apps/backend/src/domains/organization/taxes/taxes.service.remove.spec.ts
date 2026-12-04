import { RequestContextService } from '@common/context/request-context.service';
import { OrgTaxesService } from './taxes.service';

/** FQ5 (RQ5.8 · I-08): en la organización «Archivar» tampoco borra. */
describe('TaxesService (organización).remove / restore — archivar sin borrar', () => {
  let base: any;
  let service: OrgTaxesService;

  beforeEach(() => {
    base = {
      stores: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      tax_categories: {
        findFirst: jest.fn().mockResolvedValue({ id: 7, tax_rates: [] }),
        update: jest.fn(({ data }) => Promise.resolve({ id: 7, ...data })),
        delete: jest.fn(),
      },
    };
    const prisma: any = { withoutScope: () => base };
    service = new OrgTaxesService(prisma, {} as any);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('archivar marca archived_at y no borra', async () => {
    const result = await service.remove(7, {});
    expect(result.archived_at).toBeInstanceOf(Date);
    expect(base.tax_categories.delete).not.toHaveBeenCalled();
  });

  it('restaurar limpia archived_at', async () => {
    await expect(service.restore(7, {})).resolves.toMatchObject({ archived_at: null });
  });
});
