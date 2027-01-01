import { createHash } from 'crypto';
import { ErrorCodes, VendixHttpException } from 'src/common/errors';
import { RequestContextService } from '@common/context/request-context.service';
import {
  hashPaymentRequestToken,
  PaymentRequestsService,
} from './payment-requests.service';

describe('PaymentRequestsService', () => {
  let service: PaymentRequestsService;
  let tx: any;
  let prisma: any;
  let foreignLookup: jest.Mock;
  let events: { emit: jest.Mock; emitAsync: jest.Mock };
  let runner: { runInStoreContext: jest.Mock };
  let s3: any;
  let paymentLinks: any;
  let response: any;
  let sessions: any;
  let moduleRef: any;

  beforeEach(() => {
    tx = {
      payment_requests: {
        create: jest.fn().mockImplementation(({ data }) => Promise.resolve({ id: 1, ...data })),
        updateMany: jest.fn(),
        findFirst: jest.fn(),
      },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({
          settings: { hospitality: { booking_hold_minutes: 30, payment_resubmit_minutes: 45 } },
        }),
      },
      lodging_reservations: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    foreignLookup = jest.fn();
    prisma = {
      payment_requests: {
        findFirst: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
        count: jest.fn().mockResolvedValue(0),
        updateMany: jest.fn(),
      },
      withoutScope: () => ({
        payment_requests: { findFirst: foreignLookup },
        payment_links: { findFirst: jest.fn().mockResolvedValue(null) },
      }),
      $transaction: jest.fn((fn: any) => fn(tx)),
    };
    events = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) } as any;
    runner = { runInStoreContext: jest.fn((_id: number, cb: () => any) => cb()) };
    s3 = { getPresignedUrl: jest.fn().mockResolvedValue('https://signed') };
    paymentLinks = { deactivate: jest.fn() };
    response = { success: jest.fn((d: any) => ({ success: true, data: d })) };
    sessions = { assertSessionForSales: jest.fn().mockResolvedValue(undefined) };
    moduleRef = { get: jest.fn(() => sessions) };
    service = new PaymentRequestsService(
      prisma,
      events as any,
      runner as any,
      s3,
      paymentLinks,
      response,
      moduleRef as any,
    );
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(7);
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(3);
  });

  afterEach(() => jest.restoreAllMocks());

  describe('createInTx', () => {
    it('returns a base64url token and stores only its sha256', async () => {
      const { request, publicToken } = await service.createInTx(tx, {
        purpose: 'service_deposit',
        amount: 400000,
        description: 'Anticipo Cava 3',
        expires_at: new Date('2026-11-05T00:00:00Z'),
      });

      expect(publicToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const data = tx.payment_requests.create.mock.calls[0][0].data;
      expect(data.public_token_hash).toBe(createHash('sha256').update(publicToken).digest('hex'));
      expect(data.public_token_hash).toBe(hashPaymentRequestToken(publicToken));
      expect(JSON.stringify(data)).not.toContain(publicToken);
      expect(data.store_id).toBe(7);
      expect(request.id).toBe(1);
    });

    it('rejects a non positive amount', async () => {
      await expect(
        service.createInTx(tx, { purpose: 'x', amount: 0, description: 'd' }),
      ).rejects.toBeInstanceOf(VendixHttpException);
    });
  });

  describe('markPaidInTx', () => {
    const row = { id: 5, store_id: 7, purpose: 'service_deposit', amount: { toString: () => '400000' }, paid_at: new Date() };

    it('claims from pending/awaiting_confirmation and returns the event', async () => {
      tx.payment_requests.updateMany.mockResolvedValue({ count: 1 });
      tx.payment_requests.findFirst.mockResolvedValue(row);

      const event = await service.markPaidInTx(tx, 5, { method: 'transfer' });

      expect(tx.payment_requests.updateMany.mock.calls[0][0].where).toEqual({
        id: 5,
        status: { in: ['pending', 'awaiting_confirmation'] },
      });
      expect(event).toMatchObject({
        store_id: 7,
        payment_request_id: 5,
        purpose: 'service_deposit',
        amount: 400000,
        method: 'transfer',
      });
      expect(event!.paid_at).toBeInstanceOf(Date);
    });

    it('Wompi: the event carries the page link and Wompi transaction id; a transfer does not', async () => {
      tx.payment_requests.updateMany.mockResolvedValue({ count: 1 });
      tx.payment_requests.findFirst.mockResolvedValue({
        ...row,
        payment_link_id: 900,
        payment_link: { transaction_id: 'wompi-tx-1' },
      });

      const wompi = await service.markPaidInTx(tx, 5, { method: 'wompi', allow_late: true });
      expect(wompi).toMatchObject({ payment_link_id: 900, transaction_id: 'wompi-tx-1' });

      const transfer: any = await service.markPaidInTx(tx, 5, { method: 'transfer' });
      expect(transfer.payment_link_id).toBeUndefined();
      expect(transfer.transaction_id).toBeUndefined();
    });

    it('is a no-op the second time (claim lost) and emits nothing', async () => {
      tx.payment_requests.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      tx.payment_requests.findFirst.mockResolvedValue(row);

      const first = await service.markPaid(5, { method: 'wompi' });
      const second = await service.markPaid(5, { method: 'wompi' });

      expect(first).not.toBeNull();
      expect(second).toBeNull();
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(events.emit).toHaveBeenCalledWith('payment_request.paid', first);
    });

    it('emits only after the transaction committed', async () => {
      tx.payment_requests.updateMany.mockResolvedValue({ count: 1 });
      tx.payment_requests.findFirst.mockResolvedValue(row);
      prisma.$transaction.mockImplementation(async (fn: any) => {
        const out = await fn(tx);
        expect(events.emit).not.toHaveBeenCalled();
        return out;
      });

      await service.markPaid(5, { method: 'transfer' });

      expect(events.emit).toHaveBeenCalledTimes(1);
    });
  });

  describe('payment_link.paid listener', () => {
    it('ignores links that belong to no payment request', async () => {
      foreignLookup.mockResolvedValue(null);

      await service.onPaymentLinkPaid({ payment_link_id: 99, store_id: 7 });

      expect(runner.runInStoreContext).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    });

    it('pays its own request inside the store context and stays idempotent', async () => {
      foreignLookup.mockResolvedValue({ id: 5, store_id: 7 });
      tx.payment_requests.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      tx.payment_requests.findFirst.mockResolvedValue({
        id: 5, store_id: 7, purpose: 'p', amount: { toString: () => '10' }, paid_at: new Date(),
      });

      await service.onPaymentLinkPaid({ payment_link_id: 4, store_id: 7 });
      await service.onPaymentLinkPaid({ payment_link_id: 4, store_id: 7 });

      expect(runner.runInStoreContext).toHaveBeenCalledWith(7, expect.any(Function));
      expect(events.emit).toHaveBeenCalledTimes(1);
      expect(tx.payment_requests.updateMany.mock.calls[0][0].data).toMatchObject({ status: 'paid' });
    });

    describe('Wompi page replaced by Addi (QUI-1406)', () => {
      let addiLink: any;
      let requests: any;
      let findAddi: jest.Mock;
      beforeEach(() => {
        findAddi = jest.fn(async () => addiLink);
        addiLink = { id: 50, wompi_response: { payment_request_id: 5, replaces_link_id: 4 } };
        requests = {
          findFirst: jest.fn(async ({ where }: any) =>
            where.payment_link_id ? null : { amount: 10, description: 'Anticipo' }),
          updateMany: jest.fn(),
        };
        prisma.withoutScope = () => ({
          payment_requests: requests,
          payment_links: {
            findFirst: findAddi,
            updateMany: jest.fn(async ({ data }: any) => Object.assign(addiLink, data)),
          },
        });
      });

      it('still settles the request while it is open', async () => {
        requests.updateMany.mockResolvedValue({ count: 1 });
        tx.payment_requests.updateMany.mockResolvedValue({ count: 1 });
        tx.payment_requests.findFirst.mockResolvedValue({ id: 5, store_id: 7, purpose: 'p', amount: 10, paid_at: new Date() });
        await service.onPaymentLinkPaid({ payment_link_id: 4, store_id: 7 });
        expect(events.emit).toHaveBeenCalledWith('payment_request.paid', expect.objectContaining({ method: 'wompi' }));
      });

      it('looks for the page opened before Addi and for the one opened after it', async () => {
        requests.updateMany.mockResolvedValue({ count: 0 });
        await service.onPaymentLinkPaid({ payment_link_id: 4, store_id: 7 });
        expect(findAddi.mock.calls[0][0].where.OR).toEqual([
          { wompi_response: { path: ['replaces_link_id'], equals: 4 } },
          { wompi_response: { path: ['displaced_link_id'], equals: 4 } },
        ]);
        // A request whose own link is already paid is not taken over: it is a second payment.
        expect(requests.updateMany.mock.calls[0][0].where.OR).toEqual([
          { payment_link_id: null },
          { payment_link: { status: { not: 'paid' } } },
        ]);
      });

      it('tells the store of each page once', async () => {
        requests.updateMany.mockResolvedValue({ count: 0 });
        for (const payment_link_id of [4, 6, 4, 6]) {
          await service.onPaymentLinkPaid({ payment_link_id, store_id: 7 });
        }
        expect(events.emit).toHaveBeenCalledTimes(2);
      });

      it('tells the store once when the request was already paid', async () => {
        requests.updateMany.mockResolvedValue({ count: 0 });
        await service.onPaymentLinkPaid({ payment_link_id: 4, store_id: 7 });
        await service.onPaymentLinkPaid({ payment_link_id: 4, store_id: 7 });
        expect(events.emit).toHaveBeenCalledTimes(1);
        expect(events.emit).toHaveBeenCalledWith(
          'payment.online_money_attention',
          expect.objectContaining({ store_id: 7, reason: 'payment_request_paid_twice', payment_request_id: 5 }),
        );
      });
    });

    it('does not touch a request of another store', async () => {
      foreignLookup.mockResolvedValue({ id: 5, store_id: 8 });

      await service.onPaymentLinkPaid({ payment_link_id: 4, store_id: 7 });

      expect(runner.runInStoreContext).not.toHaveBeenCalled();
    });

    it('never throws into the event bus', async () => {
      foreignLookup.mockRejectedValue(new Error('db down'));
      await expect(
        service.onPaymentLinkPaid({ payment_link_id: 4, store_id: 7 }),
      ).resolves.toBeUndefined();
    });
  });

  describe('expireOverdue', () => {
    it('only expires pending requests: awaiting_confirmation never expires (A9)', async () => {
      prisma.payment_requests.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }]);
      prisma.payment_requests.updateMany.mockResolvedValue({ count: 2 });

      const ids = await service.expireOverdue(new Date('2026-11-05T00:00:00Z'));

      expect(ids).toEqual([1, 2]);
      const where = prisma.payment_requests.findMany.mock.calls[0][0].where;
      expect(where.status).toBe('pending');
      expect(prisma.payment_requests.updateMany.mock.calls[0][0].where.status).toBe('pending');
    });
  });

  describe('rotateTokenInTx', () => {
    it('writes only the new hash while the request is pending and returns the new token', async () => {
      tx.payment_requests.updateMany.mockResolvedValue({ count: 1 });
      const { publicToken } = await service.rotateTokenInTx(tx, 5);

      expect(publicToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const call = tx.payment_requests.updateMany.mock.calls[0][0];
      expect(call.where).toEqual({ id: 5, status: 'pending' });
      expect(call.data.public_token_hash).toBe(hashPaymentRequestToken(publicToken));
      expect(Object.keys(call.data).sort()).toEqual(['public_token_hash', 'updated_at']);
      expect(JSON.stringify(call)).not.toContain(publicToken);
    });

    it('refuses a request that is not pending (paid, expired, awaiting confirmation)', async () => {
      tx.payment_requests.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.rotateTokenInTx(tx, 5)).rejects.toMatchObject({
        errorCode: 'PAYMENT_REQUEST_INVALID_STATE',
      });
    });
  });

  describe('admin decisions', () => {
    it('confirm only works on a request awaiting confirmation', async () => {
      prisma.payment_requests.findFirst.mockResolvedValue({ id: 5, status: 'pending' });
      await expect(service.confirm(5)).rejects.toMatchObject({ errorCode: 'PAYMENT_REQUEST_INVALID_STATE' });
    });

    it('confirm runs the cash gate with the confirming user and carries that user on the event', async () => {
      prisma.payment_requests.findFirst
        .mockResolvedValueOnce({ id: 5, status: 'awaiting_confirmation' })
        .mockResolvedValueOnce({ id: 5, store_id: 7, purpose: 'service_rental:9', amount: 100, paid_at: new Date() });
      tx.payment_requests.updateMany.mockResolvedValue({ count: 1 });
      tx.payment_requests.findFirst = jest.fn().mockResolvedValue({ id: 5, store_id: 7, purpose: 'service_rental:9', amount: 100, paid_at: new Date() });
      const result: any = await service.confirm(5);
      expect(sessions.assertSessionForSales).toHaveBeenCalledWith(3);
      expect(result.data.confirmed_by_user_id).toBe(3);
    });

    const confirmPurpose = async (purpose: string, booking?: { order_id: number | null; status: string }) => {
      const row = { id: 5, store_id: 7, purpose, amount: 100, paid_at: new Date() };
      prisma.payment_requests.findFirst
        .mockResolvedValueOnce({ id: 5, status: 'awaiting_confirmation' })
        .mockResolvedValueOnce(row);
      tx.payment_requests.updateMany.mockResolvedValue({ count: 1 });
      tx.payment_requests.findFirst = jest.fn().mockResolvedValue(row);
      prisma.bookings = { findFirst: jest.fn().mockResolvedValue(booking) };
      return ((await service.confirm(5)) as any).data;
    };

    it('confirm de un cobro para reservar devuelve la orden que se paga', async () => {
      const data = await confirmPurpose('service_rental:9', { order_id: 412, status: 'pending' });
      expect(data).toMatchObject({ order_id: 412, await_payment: true, invoice: false });
      expect(prisma.bookings.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 9 } }));
    });

    it.each([
      ['otro motivo', 'service_deposit', { order_id: 412, status: 'pending' }],
      ['reserva cancelada', 'service_rental:9', { order_id: 412, status: 'cancelled' }],
      ['reserva sin asistencia', 'service_rental:9', { order_id: 412, status: 'no_show' }],
    ])('confirm sin orden pagada (%s) no devuelve order_id', async (_name, purpose, booking) => {
      expect(await confirmPurpose(purpose, booking)).not.toHaveProperty('order_id');
    });

    it('confirm without an open session (register on) is rejected with the gate code and pays nothing', async () => {
      sessions.assertSessionForSales.mockRejectedValue(new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001));
      prisma.payment_requests.findFirst.mockResolvedValue({ id: 5, status: 'awaiting_confirmation' });
      await expect(service.confirm(5)).rejects.toMatchObject({ errorCode: 'CASH_SESSION_REQUIRED_001' });
      expect(tx.payment_requests.updateMany).not.toHaveBeenCalled();
    });

    it('markPaid without a staff user (Wompi / customer page) carries no confirming user', async () => {
      tx.payment_requests.updateMany.mockResolvedValue({ count: 1 });
      tx.payment_requests.findFirst = jest.fn().mockResolvedValue({ id: 5, store_id: 7, purpose: 'x', amount: 1, paid_at: new Date() });
      const event: any = await service.markPaid(5, { method: 'wompi' });
      expect(event.confirmed_by_user_id).toBeUndefined();
      expect(sessions.assertSessionForSales).not.toHaveBeenCalled();
    });

    it('reject needs a reason and sends the request back to pending', async () => {
      await expect(service.reject(5, '  ')).rejects.toMatchObject({ errorCode: 'PAYMENT_REQUEST_REJECT_REASON' });

      prisma.payment_requests.findFirst.mockResolvedValue({ id: 5, status: 'awaiting_confirmation' });
      tx.payment_requests.updateMany.mockResolvedValue({ count: 1 });
      await service.reject(5, 'Monto incorrecto');

      expect(tx.payment_requests.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: 5, status: 'awaiting_confirmation' },
        data: { status: 'pending', rejection_reason: 'Monto incorrecto' },
      });
      // Not a hotel web hold: its deadline is left alone.
      expect(tx.payment_requests.updateMany.mock.calls[0][0].data.expires_at).toBeUndefined();
      expect(tx.lodging_reservations.updateMany).not.toHaveBeenCalled();
    });

    describe('QUI-1063c decision 7 — late rejection of a hotel web hold', () => {
      const now = new Date('2026-12-01T20:00:00Z');
      beforeEach(() => {
        jest.useFakeTimers().setSystemTime(now);
        tx.payment_requests.updateMany.mockResolvedValue({ count: 1 });
      });
      afterEach(() => jest.useRealTimers());

      it('past the deadline: the guest gets the store resubmit minutes (not the hold minutes) to send a new receipt, the hold follows', async () => {
        prisma.payment_requests.findFirst.mockResolvedValue({
          id: 5,
          store_id: 7,
          status: 'awaiting_confirmation',
          purpose: 'lodging_hold:42',
          expires_at: new Date('2026-12-01T18:00:00Z'),
        });

        const res: any = await service.reject(5, 'No se ve el valor');

        const deadline = new Date('2026-12-01T20:45:00Z');
        expect(tx.payment_requests.updateMany.mock.calls[0][0]).toMatchObject({
          where: { id: 5, status: 'awaiting_confirmation' },
          data: { status: 'pending', rejection_reason: 'No se ve el valor', expires_at: deadline },
        });
        expect(tx.lodging_reservations.updateMany).toHaveBeenCalledWith({
          where: { id: 42, store_id: 7, status: 'tentative' },
          data: expect.objectContaining({ hold_expires_at: deadline }),
        });
        expect(res.data).toMatchObject({ id: 5, status: 'pending', expires_at: deadline });
        // P2-1 — after commit, the guest is told the reason and the new deadline.
        expect(events.emit).toHaveBeenCalledWith('payment_request.rejected', {
          store_id: 7,
          payment_request_id: 5,
          purpose: 'lodging_hold:42',
          rejection_reason: 'No se ve el valor',
          expires_at: deadline,
        });
        expect(prisma.$transaction.mock.invocationCallOrder[0]).toBeLessThan(
          events.emit.mock.invocationCallOrder[0],
        );
      });

      it('a store without the setting gets the 120-minute base window', async () => {
        tx.store_settings.findFirst.mockResolvedValue({ settings: { hospitality: { booking_hold_minutes: 30 } } });
        prisma.payment_requests.findFirst.mockResolvedValue({
          id: 5,
          store_id: 7,
          status: 'awaiting_confirmation',
          purpose: 'lodging_hold:42',
          expires_at: new Date('2026-12-01T18:00:00Z'),
        });

        await service.reject(5, 'No se ve el valor');

        const deadline = new Date('2026-12-01T22:00:00Z');
        expect(tx.payment_requests.updateMany.mock.calls[0][0].data.expires_at).toEqual(deadline);
        expect(tx.lodging_reservations.updateMany).toHaveBeenCalledWith({
          where: { id: 42, store_id: 7, status: 'tentative' },
          data: expect.objectContaining({ hold_expires_at: deadline }),
        });
      });

      it('rejected in time (15-minute hold, 12 minutes left): the original deadline is kept, the hold is not lengthened', async () => {
        tx.store_settings.findFirst.mockResolvedValue({
          settings: { hospitality: { booking_hold_minutes: 15, payment_resubmit_minutes: 120 } },
        });
        const original = new Date('2026-12-01T20:12:00Z');
        prisma.payment_requests.findFirst.mockResolvedValue({
          id: 5,
          store_id: 7,
          status: 'awaiting_confirmation',
          purpose: 'lodging_hold:42',
          expires_at: original,
        });

        const res: any = await service.reject(5, 'Otro banco');

        expect(tx.payment_requests.updateMany.mock.calls[0][0].data.expires_at).toBeUndefined();
        expect(tx.lodging_reservations.updateMany).not.toHaveBeenCalled();
        expect(res.data).toMatchObject({ id: 5, status: 'pending', expires_at: original });
        // P2-1 — the guest still hears about it, with the deadline it already had.
        expect(events.emit).toHaveBeenCalledWith(
          'payment_request.rejected',
          expect.objectContaining({ rejection_reason: 'Otro banco', expires_at: original }),
        );
      });

      it('a lost claim (confirmed meanwhile) moves no deadline', async () => {
        prisma.payment_requests.findFirst.mockResolvedValue({
          id: 5,
          store_id: 7,
          status: 'awaiting_confirmation',
          purpose: 'lodging_hold:42',
          expires_at: new Date('2026-12-01T18:00:00Z'),
        });
        tx.payment_requests.updateMany.mockResolvedValue({ count: 0 });

        await expect(service.reject(5, 'x')).rejects.toMatchObject({
          errorCode: 'PAYMENT_REQUEST_INVALID_STATE',
        });
        expect(tx.lodging_reservations.updateMany).not.toHaveBeenCalled();
        expect(events.emit).not.toHaveBeenCalledWith('payment_request.rejected', expect.anything());
      });
    });

    it('QUI-1063c decision 10 — cancel announces it and waits for the consumers (the hotel frees the room)', async () => {
      prisma.payment_requests.findFirst.mockResolvedValue({
        id: 5,
        store_id: 7,
        status: 'pending',
        purpose: 'lodging_hold:42',
        payment_link_id: null,
      });
      prisma.payment_requests.updateMany.mockResolvedValue({ count: 1 });

      await service.cancel(5);

      expect(events.emitAsync).toHaveBeenCalledWith('payment_request.cancelled', {
        store_id: 7,
        payment_request_id: 5,
        purpose: 'lodging_hold:42',
      });
      // P2-3 — the request is cancelled BEFORE the event: the hotel's release
      // would refuse a request still awaiting confirmation.
      expect(prisma.payment_requests.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
        events.emitAsync.mock.invocationCallOrder[0],
      );
    });

    it('cancel of an already cancelled request announces nothing', async () => {
      prisma.payment_requests.findFirst.mockResolvedValue({ id: 5, status: 'cancelled', payment_link_id: null });
      await service.cancel(5);
      expect(events.emitAsync).not.toHaveBeenCalled();
    });

    it('cancel refuses a paid request', async () => {
      prisma.payment_requests.findFirst.mockResolvedValue({ id: 5, status: 'paid', payment_link_id: null });
      await expect(service.cancel(5)).rejects.toMatchObject({ errorCode: 'PAYMENT_REQUEST_ALREADY_PAID' });
    });
  });
});
