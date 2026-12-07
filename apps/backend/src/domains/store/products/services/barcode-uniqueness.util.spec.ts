import { findDuplicateBarcodes } from './barcode-uniqueness.util';

describe('findDuplicateBarcodes (QUI-1118)', () => {
  const build = (data: { products?: any[]; variants?: any[]; presentations?: any[] }) =>
    ({
      products: { findMany: jest.fn().mockResolvedValue(data.products ?? []) },
      product_variants: { findMany: jest.fn().mockResolvedValue(data.variants ?? []) },
      product_price_tier_assignments: {
        findMany: jest.fn().mockResolvedValue(data.presentations ?? []),
      },
    }) as any;

  it('agrupa el código compartido por un producto y la variante de otro', async () => {
    const prisma = build({
      products: [
        { id: 1, name: 'Producto A', sku: 'A-001', barcode: '7700000000001' },
        { id: 2, name: 'Producto Z', sku: 'Z-001', barcode: '7700000000005' },
      ],
      variants: [
        {
          id: 9,
          sku: 'B-001-V',
          barcode: '7700000000001 ',
          products: { id: 3, name: 'Producto B', sku: 'B-001' },
        },
      ],
    });

    const report = await findDuplicateBarcodes(prisma);

    expect(report.total_duplicated_codes).toBe(1);
    expect(report.duplicates).toEqual([
      {
        barcode: '7700000000001',
        count: 2,
        entries: [
          { type: 'product', product_id: 1, product_name: 'Producto A', product_sku: 'A-001' },
          {
            type: 'variant',
            product_id: 3,
            product_name: 'Producto B',
            product_sku: 'B-001',
            variant_id: 9,
            variant_sku: 'B-001-V',
          },
        ],
      },
    ]);
  });

  it('incluye presentaciones y excluye productos archivados en la consulta', async () => {
    const prisma = build({
      products: [{ id: 1, name: 'A', sku: null, barcode: '111' }],
      presentations: [
        { price_tier_id: 4, barcode: '111', product: { id: 5, name: 'Caja', sku: 'C' } },
      ],
    });

    const report = await findDuplicateBarcodes(prisma);

    expect(report.duplicates[0].entries.map((e) => e.type)).toEqual([
      'product',
      'presentation',
    ]);
    expect(prisma.products.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ state: { not: 'archived' } }),
      }),
    );
  });

  it('sin códigos repetidos devuelve una lista vacía', async () => {
    const prisma = build({
      products: [{ id: 1, name: 'A', sku: 'A', barcode: '111' }],
      variants: [{ id: 2, sku: 'V', barcode: '222', products: { id: 3, name: 'B', sku: 'B' } }],
    });

    await expect(findDuplicateBarcodes(prisma)).resolves.toEqual({
      total_duplicated_codes: 0,
      duplicates: [],
    });
  });
});
