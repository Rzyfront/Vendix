import { EventEmitter2 } from '@nestjs/event-emitter';
import { mockRequestContext } from 'src/testing/prisma-mock';
import { OrdersService } from './orders.service';

/** QUI-1284 · Corregir el vendedor de una orden deja quién, anterior y nuevo. */
describe('OrdersService.updateSeller', () => {
  const ana = { id: 2, first_name: 'Ana', last_name: 'Ruiz' };
  const juan = { id: 3, first_name: 'Juan', last_name: 'Paz' };
  const withRole = (person: object, name: string) => ({ ...person, user_roles: [{ roles: { name } }] });

  const build = (opts: { enabled?: boolean; member?: object | null } = {}) => {
    const prisma: any = {
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
      $queryRaw: jest.fn().mockResolvedValue([{ id: 10 }]),
      store_users: {
        findFirst: jest
          .fn()
          .mockResolvedValue(opts.member === undefined ? { user: ana } : opts.member),
      },
      orders: {
        findFirst: jest.fn().mockResolvedValue({
          users_orders_seller: null,
          users_orders_created_by: withRole(juan, 'cashier'),
        }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const history = { record: jest.fn().mockResolvedValue(null) };
    const service = new (OrdersService as any)(prisma, new EventEmitter2());
    Object.assign(service, {
      prisma,
      orderHistoryService: history,
      settingsService: {
        getSettings: jest.fn().mockResolvedValue({
          pos: { seller_code_enabled: opts.enabled ?? true },
        }),
      },
    });
    jest.spyOn(service, 'findOne').mockResolvedValue({ id: 10 });
    return { service, prisma, history };
  };

  beforeEach(() => {
    mockRequestContext({ store_id: 1, organization_id: 5, user_id: 7 });
  });
  afterEach(() => jest.restoreAllMocks());

  it('cambia el vendedor en la tienda del contexto y registra anterior y nuevo', async () => {
    const { service, prisma, history } = build();
    await service.updateSeller(10, 2);
    expect(prisma.orders.updateMany).toHaveBeenCalledWith({
      where: { id: 10, store_id: 1 },
      data: expect.objectContaining({ seller_user_id: 2 }),
    });
    expect(history.record).toHaveBeenCalledWith(
      prisma,
      expect.objectContaining({
        orderId: 10,
        storeId: 1,
        type: 'seller_changed',
        payload: {
          from_user_id: 3,
          from_label: 'Juan Paz',
          to_user_id: 2,
          to_label: 'Ana Ruiz',
        },
      }),
    );
  });

  it('detalle: la clienta que reservó en línea la registró, pero no es la vendedora', () => {
    const { service } = build();
    const order: any = {
      channel: 'ecommerce',
      users_orders_seller: null,
      users_orders_created_by: withRole({ id: 9, first_name: 'Carla', last_name: 'Mora' }, 'customer'),
      payments: [],
    };
    service.attachOrderPeople(order);
    expect(order.seller).toBeNull();
    expect(order.registered_by).toEqual({ user_id: 9, name: 'Carla Mora' });
  });

  it('elegir al mismo vendedor no escribe nada', async () => {
    const { service, prisma, history } = build({ member: { user: juan } });
    await service.updateSeller(10, 3);
    expect(prisma.orders.updateMany).not.toHaveBeenCalled();
    expect(history.record).not.toHaveBeenCalled();
  });

  it('rechaza a quien no es personal activo de la tienda y con la función apagada', async () => {
    const foreign = build({ member: null });
    await expect(foreign.service.updateSeller(10, 99)).rejects.toMatchObject({
      errorCode: 'SELLER_INVALID_001',
    });
    const off = build({ enabled: false });
    await expect(off.service.updateSeller(10, 2)).rejects.toMatchObject({
      errorCode: 'SELLER_FEATURE_OFF_001',
    });
    expect(off.prisma.orders.updateMany).not.toHaveBeenCalled();
  });
});
