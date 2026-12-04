import { RequestContextService } from '@common/context/request-context.service';
import { OrgTaxesService } from './taxes.service';

/**
 * FQ2 · P2-2 (r2) — el panel de organización no tiene la ruta de productos de
 * la tienda (`/admin/products`), así que el rechazo de organización no ofrece
 * esa acción: un botón que lleva a una ruta inexistente es peor que ninguno.
 */
describe('TaxesService (organización).remove — categoría usada por productos', () => {
  let base: any;
  let service: OrgTaxesService;

  beforeEach(() => {
    base = {
      stores: { findMany: jest.fn().mockResolvedValue([{ id: 1 }]) },
      tax_categories: {
        findFirst: jest.fn().mockResolvedValue({ id: 7, tax_rates: [] }),
        delete: jest.fn().mockResolvedValue({ id: 7 }),
      },
      product_tax_assignments: { count: jest.fn().mockResolvedValue(3) },
    };
    const prisma: any = { withoutScope: () => base };
    service = new OrgTaxesService(prisma, {} as any);
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ organization_id: 10 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it('rechaza con 409 TAX_CATEGORY_IN_USE_001, sin la acción de la tienda, y no borra', async () => {
    let caught: any;
    await service.remove(7, {}).catch((error) => (caught = error));

    expect(caught.getStatus()).toBe(409);
    const body = caught.getResponse();
    expect(body.error_code).toBe('TAX_CATEGORY_IN_USE_001');
    expect(body.details?.suggested_action).toBeUndefined();
    expect(JSON.parse(JSON.stringify(body)).details ?? {}).not.toHaveProperty('suggested_action');
    expect(base.tax_categories.delete).not.toHaveBeenCalled();
  });

  it('sin productos que la usen la elimina (no regresión)', async () => {
    base.product_tax_assignments.count.mockResolvedValue(0);
    await expect(service.remove(7, {})).resolves.toEqual({ id: 7 });
    expect(base.tax_categories.delete).toHaveBeenCalledWith({ where: { id: 7 } });
  });
});
