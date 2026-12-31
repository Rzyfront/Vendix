import { EventEmitter2 } from '@nestjs/event-emitter';
import { RequestContextService } from '@common/context/request-context.service';
import { CarrierDeliveryService } from './carrier-delivery.service';

/** Release #1900, P1-1 — the carrier must see the datáfono still to be charged. */
describe('CarrierDeliveryService — por cobrar con datáfono', () => {
  const order = (type: string, state: string, remaining_balance = 0) => ({
    id: 40,
    order_number: 'ORD-40',
    state: 'shipped',
    grand_total: 120000,
    remaining_balance,
    payments: [
      { state, amount: 120000, store_payment_method: { system_payment_method: { type } } },
    ],
  });

  let prisma: any;
  let service: CarrierDeliveryService;

  beforeEach(() => {
    prisma = {
      dispatch_routes: { findFirst: jest.fn() },
      dispatch_route_stops: { findMany: jest.fn().mockResolvedValue([]) },
      orders: { findMany: jest.fn(), count: jest.fn().mockResolvedValue(1) },
      user_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    service = new CarrierDeliveryService(
      prisma,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      { emit: jest.fn() } as unknown as EventEmitter2,
      {} as any,
      {} as any,
      {} as any,
    );
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 10, user_id: 5 } as any);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    ['datáfono pendiente', order('voucher', 'pending'), '0', '120000'],
    ['datáfono confirmado', order('voucher', 'succeeded'), '0', '0'],
    ['contra entrega', order('cash_on_delivery', 'pending', 120000), '120000', '0'],
    ['transferencia', order('bank_transfer', 'pending'), '0', '0'],
  ])('pool, %s', async (_name, row, to_collect, card_due) => {
    prisma.orders.findMany.mockResolvedValue([row]);
    const { data } = await service.listPool({});
    expect(data[0]).toMatchObject({
      total_to_collect: to_collect,
      card_due_amount: card_due,
    });
  });

  it.each([
    ['pending', 120000],
    ['succeeded', 0],
  ])('Mi ruta con el pago %s: card_due_amount %d, sin exponer la orden', async (state, due) => {
    prisma.dispatch_routes.findFirst.mockResolvedValue({
      id: 7,
      stops: [
        {
          id: 1,
          is_prepaid: true,
          dispatch_note: { id: 9, grand_total: 120000, order: order('voucher', state) },
        },
      ],
    });
    const { route, stops } = await service.getActiveRouteWithPayout();
    expect(stops[0]).toMatchObject({ is_prepaid: true, card_due_amount: due });
    expect(stops[0].dispatch_note).not.toHaveProperty('order');
    expect(route?.stops).toEqual(stops);
  });
});
