import { CustomersController } from './customers.controller';

/** QUI-1281 — estadísticas de clientes de la tienda de la sesión. */
describe('CustomersController · estadísticas (QUI-1281)', () => {
  const build = () => {
    const getStats = jest.fn().mockResolvedValue({ total: 3 });
    const response = { success: jest.fn((data) => ({ data })), error: jest.fn() };
    const none = {} as never;
    const controller = new CustomersController(
      { getStats } as never, none, none, response as never, none, none,
    );
    return { getStats, read: (controller as any).getCustomerStats.bind(controller) };
  };

  it('responde las de la tienda de la sesión', async () => {
    const { getStats, read } = build();
    await expect(read(7, { user: { store_id: 7 } })).resolves.toEqual({ data: { total: 3 } });
    expect(getStats).toHaveBeenCalledWith(7);
  });

  it.each([7, null])('con sesión en %s y otra tienda en la ruta responde 404', async (store_id) => {
    const { getStats, read } = build();
    await expect(read(8, { user: { store_id } })).rejects.toMatchObject({ status: 404 });
    expect(getStats).not.toHaveBeenCalled();
  });
});
