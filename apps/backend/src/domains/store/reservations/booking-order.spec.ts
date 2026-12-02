import { ReservationsService } from './reservations.service';

/**
 * QUI-1063 — the order of a service booking: born with its real pending
 * balance and cancelled with the booking when no money or other booking is
 * on it. Booking 12 → order 300 ($119.000).
 */
function build(
  options: {
    orderState?: string;
    payments?: Array<{
      id?: number;
      amount: number;
      state: string;
      transaction_id?: string | null;
      gateway_reference?: string | null;
      receipt_s3_key?: string | null;
      store_payment_method?: { system_payment_method: { processing_mode: string } };
    }>;
    sharedWith?: number;
    sessionId?: number | null;
    paymentForm?: string | null;
    remaining?: number;
    otherProductLines?: number;
  } = {},
) {
  const order = {
    id: 300,
    state: options.orderState ?? 'created',
    grand_total: 119000,
    remaining_balance: options.remaining ?? 0,
    payment_form: options.paymentForm ?? null,
    service_session_id: options.sessionId ?? null,
    payments: options.payments ?? [],
    order_items: [
      { product_id: 50 },
      ...Array.from({ length: options.otherProductLines ?? 0 }, (_, i) => ({ product_id: 900 + i })),
    ],
  };
  let bookingStatus = 'confirmed';
  const prisma = {
    bookings: {
      findFirst: jest.fn(async () => ({ order_id: 300, status: bookingStatus, product_id: 50 })),
      count: jest.fn(async () => options.sharedWith ?? 0),
    },
    orders: {
      findFirst: jest.fn(async () => order),
      update: jest.fn(async ({ data }: any) => Object.assign(order, data)),
    },
    payments: { updateMany: jest.fn(async () => ({ count: 1 })) },
  };
  const ordersService = { update: jest.fn(async () => ({})) };
  const eventEmitter = { emit: jest.fn() };
  const service = new ReservationsService(
    prisma as any,
    {} as any,
    ordersService as any,
    {} as any,
    eventEmitter as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  const booking = {
    id: 12,
    store_id: 3,
    booking_number: 'RSV-12',
    date: new Date('2026-11-30T00:00:00Z'),
    start_time: '10:00',
    customer: { first_name: 'Ana', last_name: 'Ruiz' },
    product: { name: 'Masaje' },
  };
  jest.spyOn(service as any, 'transition').mockImplementation(async (_id: unknown, to: unknown) => {
    bookingStatus = to as string;
    return { ...booking, status: to };
  });
  return { service, prisma, ordersService, order };
}

describe('Service booking order (QUI-1063)', () => {
  afterEach(() => jest.restoreAllMocks());

  describe('cancelled / no-show booking', () => {
    it('cancelling an unpaid booking cancels its order: it stays in Orders as "Cancelada"', async () => {
      const { service, ordersService } = build();

      await service.cancel(12);

      expect(ordersService.update).toHaveBeenCalledWith(300, { state: 'cancelled' });
    });

    it('a no-show (desk or job) cancels its unpaid order too', async () => {
      const desk = build();
      await desk.service.noShow(12);
      expect(desk.ordersService.update).toHaveBeenCalledWith(300, { state: 'cancelled' });

      const job = build();
      await job.service.archiveToNoShow(12);
      expect(job.ordersService.update).toHaveBeenCalledWith(300, { state: 'cancelled' });
    });

    it('an order with money paid, or a payment pending on a gateway, is left for the desk (no double charge, no lost money)', async () => {
      for (const payments of [[{ amount: 50000, state: 'succeeded' }], [{ amount: 119000, state: 'pending', gateway_reference: 'wompi-123' }], [{ amount: 119000, state: 'pending', receipt_s3_key: 'receipts/1.png' }], [{ amount: 119000, state: 'pending', store_payment_method: { system_payment_method: { processing_mode: 'ONLINE' } } }]]) {
        const { service, ordersService } = build({ payments });
        await service.cancel(12);
        expect(ordersService.update).not.toHaveBeenCalled();
      }
    });

    it('an ecommerce order whose only payment is an offline pending one (cash on delivery) is cancelled with its booking', async () => {
      const { service, ordersService } = build({
        orderState: 'pending_payment',
        payments: [{ amount: 119000, state: 'pending', transaction_id: null, gateway_reference: null, receipt_s3_key: null, store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY' } } }],
      });

      await service.cancel(12);

      expect(ordersService.update).toHaveBeenCalledWith(300, { state: 'cancelled' });
    });

    it('cancelling the order also cancels its offline pending payment (cash on delivery), not its other payments', async () => {
      const offline = { processing_mode: 'ON_DELIVERY' };
      const { service, prisma } = build({
        orderState: 'pending_payment',
        payments: [
          { id: 77, amount: 119000, state: 'pending', transaction_id: null, gateway_reference: null, receipt_s3_key: null, store_payment_method: { system_payment_method: offline } },
          { id: 78, amount: 0, state: 'failed', store_payment_method: { system_payment_method: { processing_mode: 'ONLINE' } } },
        ],
      });

      await service.cancel(12);

      expect(prisma.payments.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.payments.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [77] }, order_id: 300, state: 'pending' },
        data: { state: 'cancelled', updated_at: expect.any(Date) },
      });
    });

    it('a kept order, or a failed order cancellation, leaves every payment untouched', async () => {
      const gateway = build({ payments: [{ id: 80, amount: 119000, state: 'pending', gateway_reference: 'wompi-123' }] });
      await gateway.service.cancel(12);
      expect(gateway.prisma.payments.updateMany).not.toHaveBeenCalled();

      const refused = build({
        payments: [{ id: 81, amount: 119000, state: 'pending', store_payment_method: { system_payment_method: { processing_mode: 'ON_DELIVERY' } } }],
      });
      refused.ordersService.update.mockRejectedValueOnce(new Error('transition refused'));
      await refused.service.cancel(12);
      expect(refused.prisma.payments.updateMany).not.toHaveBeenCalled();
    });

    it('an order shared with another live booking, or already closed, stays as it is', async () => {
      for (const options of [{ sharedWith: 1 }, { orderState: 'finished' }, { sessionId: 8 }, { otherProductLines: 1 }]) {
        const { service, ordersService } = build(options);
        await service.cancel(12);
        expect(ordersService.update).not.toHaveBeenCalled();
      }
    });

    it('a failing order cancellation never fails the booking cancellation', async () => {
      const { service, ordersService } = build();
      ordersService.update.mockRejectedValueOnce(new Error('transition refused'));

      await expect(service.cancel(12)).resolves.toMatchObject({ status: 'cancelled' });
    });
  });

  describe('pending balance of the booking order', () => {
    it('an order born for the booking owes its total (not $0 "settled")', async () => {
      const { service, prisma, order } = build({ remaining: 0 });

      await (service as any).openBookingOrderBalance(300);

      expect(prisma.orders.update).toHaveBeenCalledTimes(1);
      expect(Number(order.remaining_balance)).toBe(119000);
    });

    it('what was already paid is discounted from the balance', async () => {
      const { service, order } = build({ payments: [{ amount: 19000, state: 'succeeded' }] });

      await (service as any).openBookingOrderBalance(300);

      expect(Number(order.remaining_balance)).toBe(100000);
    });

    it('a credit order (payment form 2) and a closed order keep their balance', async () => {
      for (const options of [{ paymentForm: '2' }, { orderState: 'finished' }]) {
        const { service, prisma } = build(options);
        expect(await (service as any).openBookingOrderBalance(300)).toBe(false);
        expect(prisma.orders.update).not.toHaveBeenCalled();
      }
    });
  });
});
