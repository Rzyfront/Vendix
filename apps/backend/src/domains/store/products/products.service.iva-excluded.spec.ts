import { validateSync } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { ProductsService } from './products.service';
import { UpdateProductDto } from './dto';

const IVA_19 = { id: 1, tax_type: 'iva' };
const IVA_LEGACY = { id: 2, tax_type: null };
const INC = { id: 3, tax_type: 'inc' };

/** Excluido (no causa IVA) y exento (IVA 0 %) no son lo mismo (QUI-1208). */
describe('ProductsService: excluido de IVA y categoría fiscal (QUI-1208)', () => {
  const assigned = jest.fn();
  const categories = jest.fn();
  const versions = jest.fn();
  const service = Object.create(ProductsService.prototype) as any;
  service.prisma = {
    product_tax_assignments: { findMany: assigned },
    tax_categories: { findMany: categories },
    official_fiscal_versions: { findMany: versions },
  };

  beforeEach(() => {
    jest.resetAllMocks();
    categories.mockImplementation(async ({ where }: any) =>
      [IVA_19, IVA_LEGACY, INC].filter((c) => where.id.in.includes(c.id)),
    );
  });

  it('un producto que no es excluido no consulta nada ni cambia', async () => {
    await expect(
      service.resolveIvaExcluded({ current: false, tax_category_ids: [1], product_id: 7 }),
    ).resolves.toBeUndefined();
    expect(assigned).not.toHaveBeenCalled();
    expect(categories).not.toHaveBeenCalled();
  });

  it.each([
    ['en el mismo pedido', { tax_category_ids: [1] }],
    ['con una categoría vieja sin tipo, que es IVA', { tax_category_ids: [2] }],
    ['ya asignado al producto', { product_id: 7 }],
  ])('rechaza excluido con IVA %s', async (_name, over) => {
    assigned.mockResolvedValue([{ tax_category_id: 1 }]);
    await expect(
      service.resolveIvaExcluded({ requested: true, current: false, ...over }),
    ).rejects.toMatchObject({ errorCode: 'PROD_IVA_EXCLUDED_001' });
  });

  it('excluido sin impuestos, o con consumo, se acepta', async () => {
    const ask = (tax_category_ids: number[]) =>
      service.resolveIvaExcluded({ requested: true, current: false, tax_category_ids });
    await expect(ask([])).resolves.toBe(true);
    await expect(ask([3])).resolves.toBe(true);
  });

  it('asignarle IVA sin mencionar la marca (edición masiva) la quita', async () => {
    await expect(
      service.resolveIvaExcluded({ current: true, tax_category_ids: [1] }),
    ).resolves.toBe(false);
  });

  it('la categoría fiscal debe estar vigente', async () => {
    versions.mockResolvedValue([]);
    await expect(service.assertFiscalCategoryExists('HUEVOS')).rejects.toMatchObject({
      errorCode: 'PROD_FISCAL_CATEGORY_001',
    });
  });

  it('el DTO acepta quitar la categoría con null', () => {
    const dto = plainToInstance(UpdateProductDto, {
      fiscal_category_code: null,
      iva_excluded: true,
    });
    expect(validateSync(dto)).toEqual([]);
    // `iva_excluded: null` es «no lo cambies»: la columna no admite nulos.
    expect(plainToInstance(UpdateProductDto, { iva_excluded: null }).iva_excluded).toBeUndefined();
  });
});
