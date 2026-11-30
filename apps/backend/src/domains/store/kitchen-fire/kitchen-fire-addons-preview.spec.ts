import { KitchenFireService } from './kitchen-fire.service';

jest.mock('../orders/order-flow/order-flow.service', () => ({
  OrderFlowService: class OrderFlowService {},
}));

/**
 * QUI-1000 — el modal "Verificar ticket para cocinar" (y el preview de envío)
 * no mencionaban las adiciones. Ambos leen las adiciones por el mismo helper,
 * `loadAddonsByItem`, que este spec cubre: una sola consulta para N líneas,
 * agrupada por `order_item_id`, con cantidad y nota, y `[]` cuando no hay.
 */
describe('KitchenFireService — adiciones del modal de verificación (QUI-1000)', () => {
  function build(rows: unknown[]) {
    const prisma = {
      order_item_options: { findMany: jest.fn().mockResolvedValue(rows) },
    };
    const service = new KitchenFireService(
      prisma as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as any,
      { pushToStore: jest.fn() } as any,
      {} as any,
    );
    return { service, prisma };
  }

  it('agrupa las adiciones por línea con cantidad, nombre y nota', async () => {
    const { service, prisma } = build([
      { order_item_id: 10, group_name: 'Cubierta', option_name: 'Ganache', quantity: '250.0000', note: 'Solo encima' },
      { order_item_id: 10, group_name: 'Velas', option_name: 'Vela de número', quantity: '1.0000', note: 'Número 7' },
      { order_item_id: 11, group_name: 'Frutas', option_name: 'Fresas', quantity: '120.0000', note: null },
    ]);

    const map = await (service as any).loadAddonsByItem([10, 11]);

    expect(prisma.order_item_options.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { order_item_id: { in: [10, 11] } },
        orderBy: { id: 'asc' },
      }),
    );
    expect(map.get(10)).toEqual([
      { group_name: 'Cubierta', option_name: 'Ganache', quantity: 250, note: 'Solo encima' },
      { group_name: 'Velas', option_name: 'Vela de número', quantity: 1, note: 'Número 7' },
    ]);
    expect(map.get(11)).toEqual([
      { group_name: 'Frutas', option_name: 'Fresas', quantity: 120, note: null },
    ]);
  });

  it('sin líneas no consulta la base y devuelve un mapa vacío', async () => {
    const { service, prisma } = build([]);

    const map = await (service as any).loadAddonsByItem([]);

    expect(map.size).toBe(0);
    expect(prisma.order_item_options.findMany).not.toHaveBeenCalled();
  });

  it('una línea sin adiciones no aparece en el mapa (el payload usa [])', async () => {
    const { service } = build([
      { order_item_id: 10, group_name: 'Cubierta', option_name: 'Ganache', quantity: 250, note: null },
    ]);

    const map = await (service as any).loadAddonsByItem([10, 11]);

    expect(map.has(10)).toBe(true);
    expect(map.has(11)).toBe(false);
  });
});
