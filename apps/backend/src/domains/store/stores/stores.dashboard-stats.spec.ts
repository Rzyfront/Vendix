import { RequestContextService } from '@common/context/request-context.service';
import { StoresService } from './stores.service';
import { createPrismaMock } from '../../../testing/prisma-mock';

/** QUI-1396 — `GET /store/stores/dashboard/stats`: artículos por orden aparte. */
describe('StoresService.getDashboardStats', () => {
  const prisma = createPrismaMock({
    orders: ['findMany', 'count'],
    order_items: ['groupBy'],
    refunds: ['findMany'],
  });
  const service = new StoresService(
    prisma as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const stats = () =>
    RequestContextService.runIsolated(
      { store_id: 4, is_super_admin: false, is_owner: false },
      () => service.getDashboardStats(),
    );
  const order = (id: number) => ({
    id,
    grand_total: '1500.50',
    state: 'processing',
    created_at: new Date('2026-12-01T10:00:00Z'),
    shipping_method_id: null,
    shipping_method: null,
    delivery_type: 'pickup',
    users: null,
    payments: [{ state: 'succeeded' }],
  });

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.orders.count.mockResolvedValue(1);
    prisma.refunds.findMany.mockResolvedValue([]);
  });

  it('muestra la cantidad de artículos de cada orden, y 0 si no tiene', async () => {
    prisma.orders.findMany
      .mockResolvedValueOnce([order(1), order(2)])
      .mockResolvedValueOnce([order(1)]);
    prisma.order_items.groupBy.mockResolvedValue([
      { order_id: 1, _count: { id: 3 } },
    ]);

    const result = await stats();

    expect(result.recentOrders.map((o) => o.items)).toEqual([3, 0]);
    expect(result.dispatchPendingOrders.map((o) => o.items)).toEqual([3]);
    expect(result.recentOrders[0]).toMatchObject({
      id: '1',
      amount: 1500.5,
      isPaid: true,
      customerName: 'Cliente Anónimo',
    });
    expect(prisma.order_items.groupBy).toHaveBeenCalledTimes(1);
    expect(prisma.order_items.groupBy.mock.calls[0][0].where).toEqual({
      order_id: { in: [1, 2] },
    });
  });

  it('sin órdenes no cuenta artículos', async () => {
    prisma.orders.findMany.mockResolvedValue([]);

    const result = await stats();

    expect(result.recentOrders).toEqual([]);
    expect(prisma.order_items.groupBy).not.toHaveBeenCalled();
  });
});
