import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { TaxesController } from './taxes.controller';
import { TaxesService } from './taxes.service';

describe('TaxesController (FQ2 · RQ2.3, FQ5 · RQ5.8) — 4xx real y archivar sin borrar', () => {
  let base: any;
  let prisma: any;
  let controller: TaxesController;
  const req: any = { user: {} };

  beforeEach(() => {
    base = {
      shipping_rates: { count: jest.fn().mockResolvedValue(0) },
      product_tax_assignments: { count: jest.fn().mockResolvedValue(0) },
    };
    prisma = {
      withoutScope: () => base,
      product_tax_assignments: base.product_tax_assignments,
      tax_categories: {
        findFirst: jest.fn().mockResolvedValue({ id: 7 }),
        update: jest.fn(({ data }) => Promise.resolve({ id: 7, ...data })),
        delete: jest.fn(),
      },
    };
    const fiscalScope: any = {
      requireFiscalScope: jest.fn().mockResolvedValue('STORE'),
    };
    const service = new TaxesService(prisma, fiscalScope);
    controller = new TaxesController(
      service,
      new ResponseService(),
      {} as any,
      fiscalScope,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('archivar una categoría en uso por productos la archiva (FQ5 RQ5.8), no la borra', async () => {
    base.product_tax_assignments.count.mockResolvedValue(3);

    const result = await controller.remove(7, req);

    expect(result).toMatchObject({
      success: true,
      message: 'Categoría de impuesto archivada. Puedes restaurarla cuando quieras.',
    });
    expect(prisma.tax_categories.delete).not.toHaveBeenCalled();
  });

  it('la categoría inexistente ⇒ 404 con error_code (no 200 con error)', async () => {
    prisma.tax_categories.findFirst.mockResolvedValue(null);

    await expect(controller.findOne(99, req)).rejects.toMatchObject({
      status: 404,
      response: expect.objectContaining({ error_code: 'CAT_FIND_001' }),
    });
  });

  it('restaurar responde 200 con la categoría activa', async () => {
    const result = await controller.restore(7, req);

    expect(result).toMatchObject({
      success: true,
      data: { id: 7, archived_at: null },
      message: 'Categoría de impuesto restaurada',
    });
  });
});
