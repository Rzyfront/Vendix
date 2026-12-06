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
      // QUI-966: a past appointment, so the desk may mark it as no-show.
      findFirst: jest.fn(async () => ({
        order_id: 300, status: bookingStatus, product_id: 50, store_id: 1,
        date: new Date('2020-01-10T00:00:00.000Z'), end_date: null, start_time: '10:00', end_time: '11:00',
      })),
      count: jest.fn(async () => options.sharedWith ?? 0),
    },
    store_settings: { findFirst: jest.fn(async () => null) },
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

      expect(ordersService.update).toHaveBeenCalledWith(300, { state: 'cancelled', reason: 'Reserva cancelada' });
    });

    it('QUI-1151: an order cancelled from Reservas keeps the booking reason, not the orders-list one', async () => {
      const { service, ordersService } = build();

      await service.cancel(12);

      expect(ordersService.update).toHaveBeenCalledWith(300, expect.objectContaining({ reason: 'Reserva cancelada' }));
      expect(ordersService.update).not.toHaveBeenCalledWith(
        300,
        expect.objectContaining({ reason: 'Cancelada desde el listado de órdenes' }),
      );
    });

    it('a no-show (desk or job) never cancels its order, whatever the payment method: only the appointment is marked', async () => {
      const offline = { system_payment_method: { processing_mode: 'ON_DELIVERY' } };
      for (const payments of [[], [{ amount: 119000, state: 'pending', store_payment_method: offline }]]) {
        const desk = build({ orderState: 'pending_payment', payments });
        const deskResult: any = await desk.service.noShow(12);
        expect(deskResult.status).toBe('no_show');
        expect(desk.ordersService.update).not.toHaveBeenCalled();
        expect(desk.prisma.orders.update).not.toHaveBeenCalled();
        expect(desk.order.state).toBe('pending_payment');

        const job = build({ orderState: 'pending_payment', payments });
        await expect(job.service.archiveToNoShow(12)).resolves.toBe('archived');
        expect(job.ordersService.update).not.toHaveBeenCalled();
        expect(job.prisma.orders.update).not.toHaveBeenCalled();
        expect(job.order.state).toBe('pending_payment');
      }
    });

    it('cancelling a booking whose order also holds a no-show booking keeps the order for the desk', async () => {
      const { service, ordersService, prisma } = build({ sharedWith: 1 });

      await service.cancel(12);

      expect(prisma.bookings.count).toHaveBeenCalledWith({
        where: { order_id: 300, id: { not: 12 }, status: { not: 'cancelled' } },
      });
      expect(ordersService.update).not.toHaveBeenCalled();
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

      expect(ordersService.update).toHaveBeenCalledWith(300, { state: 'cancelled', reason: 'Reserva cancelada' });
    });

    it('an offline pending payment never keeps the order, an online or gateway one always does (cancelOrder cancels the pending rows)', async () => {
      const offline = { system_payment_method: { processing_mode: 'ON_DELIVERY' } };
      const atStore = { system_payment_method: { processing_mode: 'DIRECT' } };
      const online = { system_payment_method: { processing_mode: 'ONLINE' } };

      for (const store_payment_method of [offline, atStore]) {
        const { service, ordersService, prisma } = build({
          orderState: 'pending_payment',
          payments: [
            { amount: 119000, state: 'pending', store_payment_method },
            { amount: 0, state: 'failed', store_payment_method: online },
          ],
        });
        await service.cancel(12);
        expect(ordersService.update).toHaveBeenCalledWith(300, { state: 'cancelled', reason: 'Reserva cancelada' });
        // The payment rows are left to cancelOrder (its own transaction).
        expect(prisma.payments.updateMany).not.toHaveBeenCalled();
      }

      for (const payment of [
        { amount: 119000, state: 'pending', store_payment_method: online },
        { amount: 119000, state: 'pending', transaction_id: 'tx-1', store_payment_method: offline },
      ]) {
        const { service, ordersService } = build({ orderState: 'pending_payment', payments: [payment] });
        await service.cancel(12);
        expect(ordersService.update).not.toHaveBeenCalled();
      }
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
