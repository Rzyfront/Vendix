import { RequestContextService } from '@common/context/request-context.service';
import { ResponseService } from '@common/responses/response.service';
import { TaxesController } from './taxes.controller';
import { TaxesService } from './taxes.service';

describe('TaxesController (FQ2 · RQ2.3) — rechazos con 4xx real, nunca 200', () => {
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
        delete: jest.fn().mockResolvedValue({ id: 7 }),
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

  it('eliminar una categoría en uso por productos ⇒ 409 TAX_CATEGORY_IN_USE_001 y no se borra', async () => {
    base.product_tax_assignments.count.mockResolvedValue(3);

    await expect(controller.remove(7, req)).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        error_code: 'TAX_CATEGORY_IN_USE_001',
        message:
          'Este impuesto está en uso por productos. Quítalo de esos productos o desactívalo en lugar de eliminarlo.',
      }),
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

  it('un éxito conserva la forma de siempre', async () => {
    const result = await controller.remove(7, req);

    expect(result).toEqual({
      success: true,
      data: null,
      message: 'Categoría de impuesto eliminada exitosamente',
    });
    expect(prisma.tax_categories.delete).toHaveBeenCalledWith({ where: { id: 7 } });
  });
});
