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

  it('detalle: dos abonos de Cartera de personas distintas salen con su cobrador y monto', async () => {
    const { service, prisma } = build();
    const luisa = { id: 4, first_name: 'Luisa', last_name: 'Gil' };
    prisma.ar_payments = {
      findMany: jest.fn().mockResolvedValue([
        { id: 1, amount: 40000, payment_date: new Date('2026-12-01'), payment_method: 'cash', created_by: 3 },
        { id: 2, amount: 60000, payment_date: new Date('2026-12-02'), payment_method: 'transfer', created_by: 4 },
        { id: 3, amount: 5000, payment_date: new Date('2026-12-03'), payment_method: null, created_by: null },
      ]),
    };
    prisma.users = { findMany: jest.fn().mockResolvedValue([juan, luisa]) };
    const order: any = { id: 10, store_id: 1, channel: 'pos', payments: [] };

    await service.attachReceivableCollections(order);

    expect(prisma.ar_payments.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          payment_id: null,
          accounts_receivable: {
            store_id: 1,
            source_type: { in: ['credit_sale', 'order'] },
            source_id: 10,
          },
        },
      }),
    );
    expect(prisma.users.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [3, 4] } } }),
    );
    expect(
      order.receivable_collections.map((row: any) => [row.amount, row.collector]),
    ).toEqual([
      [40000, { kind: 'user', user_id: 3, name: 'Juan Paz' }],
      [60000, { kind: 'user', user_id: 4, name: 'Luisa Gil' }],
      [5000, { kind: 'unrecorded', user_id: null, name: 'Sin registro' }],
    ]);
  });

  it('QUI-1360: el abono hecho con saldo a favor se distingue del dinero recibido', async () => {
    const { service, prisma } = build();
    const row = { amount: 20000, payment_date: new Date('2026-12-01'), created_by: 3 };
    prisma.ar_payments = {
      findMany: jest.fn().mockResolvedValue([
        { ...row, id: 1, payment_method: null, reference: 'Saldo a favor · pago en línea #77' },
        { ...row, id: 2, payment_method: 'cash', reference: 'Recibo 12' },
        { ...row, id: 3, payment_method: null, reference: null },
      ]),
    };
    prisma.users = { findMany: jest.fn().mockResolvedValue([juan]) };
    const order: any = { id: 10, store_id: 1, payments: [] };
    await service.attachReceivableCollections(order);
    expect(order.receivable_collections.map((r: any) => r.from_customer_credit)).toEqual([true, false, false]);
  });

  it('detalle: sin abonos de Cartera no consulta personas', async () => {
    const { service, prisma } = build();
    prisma.ar_payments = { findMany: jest.fn().mockResolvedValue([]) };
    prisma.users = { findMany: jest.fn() };
    const order: any = { id: 10, store_id: 1, payments: [] };
    await service.attachReceivableCollections(order);
    expect(order.receivable_collections).toEqual([]);
    expect(prisma.users.findMany).not.toHaveBeenCalled();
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
