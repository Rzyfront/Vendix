import { isServiceOnlySale } from './service-only-sale.util';

describe('isServiceOnlySale (una reserva de servicio no es un pedido programado)', () => {
  const client = (rows: Array<{ id: number; product_type: string | null }>) => ({
    products: {
      findMany: jest.fn(async (args: { where: { id: { in: number[] } } }) =>
        rows.filter((r) => args.where.id.in.includes(r.id)),
      ),
    },
  });

  it('todas las líneas son servicios → true', async () => {
    const c = client([{ id: 1, product_type: 'service' }, { id: 2, product_type: 'service' }]);
    await expect(isServiceOnlySale(c, [{ product_id: 1 }, { product_id: 2 }, { product_id: 1 }])).resolves.toBe(true);
    expect(c.products.findMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2] } },
      select: { id: true, product_type: true },
    });
  });

  it('una línea física → false', async () => {
    const c = client([{ id: 1, product_type: 'service' }, { id: 2, product_type: 'physical' }]);
    await expect(isServiceOnlySale(c, [{ product_id: 1 }, { product_id: 2 }])).resolves.toBe(false);
  });

  it('línea sin producto (personalizada), sin líneas o producto de otra tienda → false', async () => {
    const c = client([{ id: 1, product_type: 'service' }]);
    await expect(isServiceOnlySale(c, [{ product_id: 1 }, { product_id: null }])).resolves.toBe(false);
    await expect(isServiceOnlySale(c, [])).resolves.toBe(false);
    await expect(isServiceOnlySale(c, undefined)).resolves.toBe(false);
    // Product 9 is not visible through the scoped client (another tenant).
    await expect(isServiceOnlySale(c, [{ product_id: 1 }, { product_id: 9 }])).resolves.toBe(false);
  });
});
