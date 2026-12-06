import { RequestContextService } from '@common/context/request-context.service';
import { PriceResolverService } from '../products/services/price-resolver.service';
import { ReservationDepositsService } from './reservation-deposits.service';
import { ReservationsService } from './reservations.service';

jest.mock('../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));
// The deposit rule under test never notifies; cutting this import keeps the
// spec off the e-mail transport (not installed outside the container).
jest.mock('../notifications/notifications.service', () => ({
  NotificationsService: class {},
}));

/**
 * QUI-1160 — booking a "Sin costo" service ($0) from Reservas: the booking and
 * its order are born at $0. The station deposit is independent of the service
 * price: a station that requires one still asks for its own amount.
 *
 * The price resolver is the real one (a $0 base price must not fall back to
 * anything else) and the deposit rule runs the real `startInTx`.
 */
describe('Reserva de un servicio de $0 (QUI-1160)', () => {
  beforeEach(() => {
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1, user_id: 1, organization_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  const freeTour = {
    id: 100,
    name: 'Tour gratuito',
    requires_booking: true,
    requires_station: true,
    booking_mode: 'free_booking',
    base_price: '0.00',
    is_on_sale: false,
    sale_price: null,
    track_inventory: false,
    usage_nature: 'sale',
    is_ingredient: false,
    is_sellable: true,
    service_duration_minutes: 60,
  };

  function build(station: {
    deposit_policy: 'none' | 'optional' | 'required';
    deposit_amount: string | null;
  }) {
    const row: any = {
      id: 77,
      store_id: 1,
      customer_id: 1,
      product_id: 100,
      status: 'pending',
      order_id: 555,
      booking_number: 'BKG-1',
      deposit_decision_due_at: null,
      customer: { first_name: 'Lola', last_name: 'Pérez' },
      product: { name: 'Tour gratuito' },
    };
    const prisma: any = {
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      products: { findFirst: jest.fn().mockResolvedValue(freeTour) },
      service_stations: {
        findFirst: jest.fn().mockResolvedValue({
          ...station,
          hold_minutes: 30,
          name: 'Bus 1',
        }),
      },
      bookings: {
        findFirst: jest.fn(({ where }: any) =>
          Promise.resolve(where?.booking_number ? null : { ...row }),
        ),
        create: jest.fn(({ data }: any) =>
          Promise.resolve({ ...row, ...data }),
        ),
        update: jest.fn(({ data }: any) => {
          Object.assign(row, data);
          return Promise.resolve({ ...row });
        }),
        updateMany: jest.fn(({ where, data }: any) => {
          if (where.status !== undefined && where.status !== row.status) {
            return Promise.resolve({ count: 0 });
          }
          Object.assign(row, data);
          return Promise.resolve({ count: 1 });
        }),
        findUniqueOrThrow: jest.fn(() => Promise.resolve({ ...row })),
      },
      service_allocations: {
        findFirst: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      tables: { updateMany: jest.fn() },
      // QUI-966: the customer belongs to the store.
      store_users: { findFirst: jest.fn().mockResolvedValue({ id: 1 }) },
      $transaction: jest.fn(async (cb: any) => cb(prisma)),
    };
    const coordinator: any = {
      allocateBooking: jest.fn().mockResolvedValue({ id: 1, station_id: 5 }),
      releaseBooking: jest.fn().mockResolvedValue(undefined),
    };
    // The deposit rule is the real one; only the money-taking legs are stubbed.
    const realStart = ReservationDepositsService.prototype.startInTx;
    const deposits: any = {
      startInTx: jest.fn((tx: any, args: any) =>
        args.deposit?.mode === 'link' &&
        Number(args.deposit.amount) >= Number(station.deposit_amount ?? 0) &&
        station.deposit_policy !== 'none'
          ? Promise.resolve({ mode: 'link', publicToken: 'tok', event: null })
          : realStart.call({}, tx, args),
      ),
      startHoldInTx: jest.fn().mockResolvedValue(null),
      announceDeposit: jest.fn(),
      summary: jest.fn().mockResolvedValue(null),
      paymentPath: jest.fn((token: string) => `/pagar/${token}`),
      paymentUrl: jest.fn(
        async (_storeId: number, token: string) =>
          `https://tienda.co/pagar/${token}`,
      ),
      cancelWithDeposit: jest.fn().mockResolvedValue(null),
      deferNoShowIfDeposit: jest.fn().mockResolvedValue(false),
      decide: jest.fn().mockResolvedValue({ action: 'retain' }),
      assertCashGate: jest.fn().mockResolvedValue(undefined),
    };
    const ordersService: any = {
      create: jest.fn().mockResolvedValue({ id: 555 }),
    };
    const service = new ReservationsService(
      prisma,
      {
        isSlotAvailable: jest.fn().mockResolvedValue(true),
        validateNoOverlapForCustomer: jest.fn(),
      } as any,
      ordersService,
      { signUrl: jest.fn((u: string) => Promise.resolve(u)) } as any,
      { emit: jest.fn() } as any,
      new PriceResolverService(),
      {} as any,
      {} as any,
      { record: jest.fn() } as any,
      coordinator,
      deposits,
    );
    jest
      .spyOn(service as any, 'generateBookingNumber')
      .mockResolvedValue('BKG-1');
    return { service, prisma, deposits, ordersService };
  }

  const createDto: any = {
    customer_id: 1,
    product_id: 100,
    station_id: 5,
    date: '2099-09-01',
    start_time: '10:00',
    end_time: '11:00',
    channel: 'pos',
  };

  it('estación sin anticipo: crea la reserva y su orden en $0', async () => {
    const { service, ordersService } = build({
      deposit_policy: 'none',
      deposit_amount: null,
    });

    const result: any = await service.create(createDto);

    expect(result.id).toBe(77);
    expect(result.payment_path).toBeUndefined();
    expect(ordersService.create).toHaveBeenCalledTimes(1);
    const order = ordersService.create.mock.calls[0][0];
    expect(order.subtotal).toBe(0);
    expect(order.total_amount).toBe(0);
    expect(order.items[0]).toEqual(
      expect.objectContaining({
        booking_id: 77,
        unit_price: 0,
        total_price: 0,
      }),
    );
  });

  it('estación con anticipo obligatorio: sin anticipo se rechaza aunque el servicio valga $0', async () => {
    const { service, ordersService } = build({
      deposit_policy: 'required',
      deposit_amount: '50000.00',
    });

    await expect(service.create(createDto)).rejects.toMatchObject({
      errorCode: 'STATION_BOOKING_001',
    });
    expect(ordersService.create).not.toHaveBeenCalled();
  });

  it('estación con anticipo obligatorio: el anticipo es el de la estación, no el precio $0 del servicio', async () => {
    const { service, ordersService } = build({
      deposit_policy: 'required',
      deposit_amount: '50000.00',
    });

    await expect(
      service.create({
        ...createDto,
        deposit: { amount: 0, mode: 'link', request_id: 'req-0' },
      }),
    ).rejects.toMatchObject({ errorCode: 'STATION_BOOKING_003' });
    expect(ordersService.create).not.toHaveBeenCalled();
  });

  it('estación con anticipo obligatorio y anticipo pagado: la reserva $0 nace con su cobro de anticipo', async () => {
    const { service, ordersService, deposits } = build({
      deposit_policy: 'required',
      deposit_amount: '50000.00',
    });
    const deposit = { amount: 50000, mode: 'link', request_id: 'req-1' };

    const result: any = await service.create({ ...createDto, deposit });

    expect(deposits.startInTx).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ stationId: 5, deposit }),
    );
    expect(result.payment_path).toBe('/pagar/tok');
    const order = ordersService.create.mock.calls[0][0];
    expect(order.total_amount).toBe(0);
  });
});
