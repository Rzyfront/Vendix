import { RequestContextService } from '@common/context/request-context.service';
import {
  AbandonedPlanBookingJob,
  ABANDONED_PLAN_BOOKING_MINUTES,
} from './abandoned-plan-booking.job';

(RequestContextService.getStoreId as jest.Mock) = jest.fn().mockReturnValue(1);

const PLAN = { service_pricing_type: 'package', requires_booking: true, requires_station: false };
const NOW = new Date('2026-12-02T12:00:00Z');

describe('AbandonedPlanBookingJob', () => {
  function build(rows: any[] = [{ id: 77, product: PLAN, product_variants: null }], openRequests: any[] = []) {
    const tx: any = {
      bookings: {
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        findFirst: jest.fn().mockResolvedValue({ store_id: 1, departure_id: 9, pax_adults: 3, pax_children: 1 }),
      },
      $executeRaw: jest.fn().mockResolvedValue(1),
    };
    const prisma: any = {
      stores: { findMany: jest.fn().mockResolvedValue([{ id: 1 }, { id: 2 }]) },
      bookings: { findMany: jest.fn().mockResolvedValue(rows) },
      payment_requests: { findMany: jest.fn().mockResolvedValue(openRequests) },
      $transaction: jest.fn(async (cb: any) => cb(tx)),
    };
    const coordinator: any = { releaseBooking: jest.fn().mockResolvedValue(undefined) };
    const emitter: any = { emit: jest.fn() };
    const runner: any = { runInStoreContext: jest.fn(async (_id: number, fn: () => Promise<unknown>) => fn()) };
    const orderHistory: any = { record: jest.fn().mockResolvedValue({ id: 1 }) };
    const job = new AbandonedPlanBookingJob(prisma, coordinator, emitter, runner, orderHistory);
    return { job, prisma, tx, coordinator, emitter, runner, orderHistory };
  }

  it('cancels an abandoned plan booking and releases its seats once', async () => {
    const { job, tx, coordinator, emitter } = build();
    await expect(job.releaseStore(NOW)).resolves.toBe(1);
    const cutoff = new Date(NOW.getTime() - ABANDONED_PLAN_BOOKING_MINUTES * 60_000);
    expect(tx.bookings.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 77, store_id: 1, status: 'pending', created_at: { lte: cutoff } }),
        data: expect.objectContaining({ status: 'cancelled' }),
      }),
    );
    expect(coordinator.releaseBooking).toHaveBeenCalledWith(tx, 1, 77, 'expired');
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(tx.$executeRaw.mock.calls[0].slice(1)).toEqual([4, 9, 1]);
    expect(emitter.emit).toHaveBeenCalledWith('booking.abandoned_released', { store_id: 1, booking_id: 77 });
  });

  it('selects only pending ecommerce plan bookings older than 30 minutes without payment or offline commitment', async () => {
    const { job, prisma } = build();
    await job.releaseStore(NOW);
    const { where, take } = prisma.bookings.findMany.mock.calls[0][0];
    expect(take).toBe(100);
    expect(where).toEqual(
      expect.objectContaining({
        store_id: 1,
        status: 'pending',
        channel: 'ecommerce',
        created_at: { lte: new Date(NOW.getTime() - 30 * 60_000) },
        product: { service_pricing_type: 'package', requires_booking: true, requires_station: false },
      }),
    );
    const orderRule = JSON.stringify(where.OR);
    expect(orderRule).toContain('"order_id":null');
    expect(orderRule).toContain('"state":{"in":["created","pending_payment","draft"]}');
    expect(orderRule).toContain('"succeeded","captured","authorized"');
    expect(orderRule).toContain('"processing_mode":{"not":"ONLINE"}');
    expect(orderRule).toContain('"gateway_reference":null');
  });

  it('never releases a booking paid by bank transfer / voucher awaiting review, or an order without any payment row', async () => {
    const { job, prisma } = build();
    await job.releaseStore(NOW);
    const { where } = prisma.bookings.findMany.mock.calls[0][0];
    const orderBranch = where.OR.find((branch: any) => branch.order).order;
    // Transfer and voucher are seeded as ONLINE methods but are paid outside a gateway:
    // a pending one (with or without its receipt) is a payment under review, not an abandonment.
    expect(orderBranch.payments.none.OR).toEqual(
      expect.arrayContaining([
        { state: 'pending', receipt_s3_key: { not: null } },
        { state: 'pending', store_payment_method: { system_payment_method: { type: { in: ['bank_transfer', 'voucher'] } } } },
      ]),
    );
    // WhatsApp checkout without assigned shipping has no payment row: the store collects outside.
    expect(orderBranch.payments.some).toEqual({});
  });

  it('never releases the booking of a $0 order (QUI-1160: a «Sin costo» plan has nothing to pay)', async () => {
    const { job, prisma } = build();
    await job.releaseStore(NOW);
    const { where } = prisma.bookings.findMany.mock.calls[0][0];
    const orderBranch = where.OR.find((branch: any) => branch.order).order;
    expect(orderBranch.grand_total).toEqual({ gt: 0 });
  });

  it('skips a booking with an open payment request (owned by the hold job)', async () => {
    const { job, prisma, tx } = build(undefined, [{ purpose: 'service_rental:77' }]);
    await expect(job.releaseStore(NOW)).resolves.toBe(0);
    expect(prisma.payment_requests.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { purpose: { in: ['service_rental:77'] }, status: 'pending' } }),
    );
    expect(tx.bookings.updateMany).not.toHaveBeenCalled();
  });

  it('skips a booking sold with a non-plan variant', async () => {
    const { job, tx } = build([{ id: 5, product: PLAN, product_variants: { service_pricing_type: 'hourly' } }]);
    await expect(job.releaseStore(NOW)).resolves.toBe(0);
    expect(tx.bookings.updateMany).not.toHaveBeenCalled();
  });

  it('writes the release of an order booking to the order history, in the same transaction (1512-r1 P1-1)', async () => {
    const { job, tx, orderHistory } = build([{ id: 77, order_id: 300, product: PLAN, product_variants: null }]);
    await expect(job.releaseStore(NOW)).resolves.toBe(1);
    expect(orderHistory.record).toHaveBeenCalledWith(tx, {
      orderId: 300,
      storeId: 1,
      type: 'bookings_auto_released',
      source: 'job',
      payload: { booking_ids: [77], reason: 'abandoned_plan_booking' },
    });
  });

  it('a released booking without order writes no order history', async () => {
    const { job, orderHistory } = build([{ id: 77, order_id: null, product: PLAN, product_variants: null }]);
    await expect(job.releaseStore(NOW)).resolves.toBe(1);
    expect(orderHistory.record).not.toHaveBeenCalled();
  });

  it('is idempotent: a booking already claimed releases nothing', async () => {
    const { job, tx, coordinator, emitter, orderHistory } = build();
    tx.bookings.updateMany.mockResolvedValue({ count: 0 });
    await expect(job.releaseStore(NOW)).resolves.toBe(0);
    expect(coordinator.releaseBooking).not.toHaveBeenCalled();
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
    expect(orderHistory.record).not.toHaveBeenCalled();
  });

  it('a failing store does not stop the others', async () => {
    const { job, runner } = build();
    runner.runInStoreContext
      .mockRejectedValueOnce(new Error('boom'))
      .mockImplementationOnce(async (_id: number, fn: () => Promise<unknown>) => fn());
    await expect(job.release()).resolves.toBeUndefined();
    expect(runner.runInStoreContext).toHaveBeenCalledTimes(2);
  });
});
