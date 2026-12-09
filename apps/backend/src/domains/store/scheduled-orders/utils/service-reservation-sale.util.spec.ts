import { isServiceReservationSale } from './service-reservation-sale.util';

describe('isServiceReservationSale (una reserva de servicio no es un pedido programado)', () => {
  const client = (rows: Array<{ id: number; product_type: string | null }>) => ({
    products: {
      findMany: jest.fn(async (args: { where: { id: { in: number[] } } }) =>
        rows.filter((r) => args.where.id.in.includes(r.id)),
      ),
    },
  });

  it('reserva + todas las líneas son servicios → true', async () => {
    const c = client([{ id: 1, product_type: 'service' }, { id: 2, product_type: 'service' }]);
    await expect(
      isServiceReservationSale(c, [{ product_id: 1 }, { product_id: 2 }, { product_id: 1 }], true),
    ).resolves.toBe(true);
    expect(c.products.findMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2] } },
      select: { id: true, product_type: true },
    });
  });

  it('servicios sin reserva → false, sin consultar productos (sigue siendo pedido programado si se programa)', async () => {
    const c = client([{ id: 1, product_type: 'service' }]);
    await expect(isServiceReservationSale(c, [{ product_id: 1 }], false)).resolves.toBe(false);
    expect(c.products.findMany).not.toHaveBeenCalled();
  });

  it('una línea física → false', async () => {
    const c = client([{ id: 1, product_type: 'service' }, { id: 2, product_type: 'physical' }]);
    await expect(isServiceReservationSale(c, [{ product_id: 1 }, { product_id: 2 }], true)).resolves.toBe(false);
  });

  it('línea sin producto (personalizada), sin líneas o producto de otra tienda → false', async () => {
    const c = client([{ id: 1, product_type: 'service' }]);
    await expect(isServiceReservationSale(c, [{ product_id: 1 }, { product_id: null }], true)).resolves.toBe(false);
    await expect(isServiceReservationSale(c, [], true)).resolves.toBe(false);
    await expect(isServiceReservationSale(c, undefined, true)).resolves.toBe(false);
    // Product 9 is not visible through the scoped client (another tenant).
    await expect(isServiceReservationSale(c, [{ product_id: 1 }, { product_id: 9 }], true)).resolves.toBe(false);
  });
});
