import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from 'src/common/errors';
import { ServiceDepositsService } from './service-deposits.service';

interface Row {
  id: number;
  store_id: number;
  booking_id: number | null;
  session_id: number | null;
  customer_id: number;
  kind: 'received' | 'applied' | 'refunded' | 'released';
  status: 'pending' | 'completed' | 'cancelled';
  amount: number;
  method?: string | null;
  request_id: string;
  payment_request_id?: number | null;
  wallet_transaction_id?: number | null;
  payment_id?: number | null;
  bank_account_id?: number | null;
}

const match = (row: any, where: any): boolean =>
  Object.entries(where ?? {}).every(([key, value]) => {
    if (key === 'OR') return (value as any[]).some((w) => match(row, w));
    if (value && typeof value === 'object' && 'in' in (value as any)) return (value as any).in.includes(row[key]);
    return row[key] === value;
  });

/**
 * Store 3, customer 9, a cava booking 70 with a $400.000 cash deposit.
 * The wallet of the customer holds `walletBalance`.
 */
function build(options: { walletBalance?: number; orderGrand?: number; orderPaid?: number; orderTax?: number } = {}) {
  const rows: Row[] = [];
  const wallet = { id: 60, store_id: 3, customer_id: 9, balance: options.walletBalance ?? 0, held_balance: 0 };
  const order = {
    id: 500,
    store_id: 3,
    organization_id: 1,
    customer_id: 9,
    order_number: 'SVC-500',
    currency: 'COP',
    grand_total: new Prisma.Decimal(options.orderGrand ?? 250000),
    subtotal_amount: new Prisma.Decimal((options.orderGrand ?? 250000) - (options.orderTax ?? 0)),
    tax_amount: new Prisma.Decimal(options.orderTax ?? 0),
    discount_amount: new Prisma.Decimal(0),
    shipping_cost: new Prisma.Decimal(0),
    shipping_tax_amount: new Prisma.Decimal(0),
    tip_amount: new Prisma.Decimal(0),
    total_paid: new Prisma.Decimal(options.orderPaid ?? 0),
    payments: [] as Array<{ amount: Prisma.Decimal; state: string }>,
  };
  if (options.orderPaid) order.payments.push({ amount: new Prisma.Decimal(options.orderPaid), state: 'succeeded' });
  const orderUpdates: any[] = [];
  const payments: any[] = [];
  const bankAccounts = [] as any[];
  const paymentMethods: Array<{ id: number; store_id: number; type: string; state?: string; processing_mode?: string; custom_config?: unknown }> = [
    { id: 4, store_id: 3, type: 'cash' },
    { id: 5, store_id: 3, type: 'card' },
    { id: 6, store_id: 3, type: 'bank_transfer', custom_config: { accounts: [{ bank_account_id: 8 }, { bank_account_id: 9 }] } },
    { id: 7, store_id: 3, type: 'cash', state: 'disabled' },
  ];

  const service_deposits = {
    findFirst: jest.fn(async ({ where }: any) => rows.find((r) => match(r, where)) ?? null),
    findMany: jest.fn(async ({ where }: any) => rows.filter((r) => match(r, where))),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: 40 + rows.length, on_order: false, ...data, amount: Number(data.amount) } as Row;
      rows.push(row);
      return { id: row.id, amount: row.amount };
    }),
    update: jest.fn(async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id)!, data)),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hit = rows.filter((r) => match(r, where));
      hit.forEach((row) => Object.assign(row, data));
      return { count: hit.length };
    }),
  };
  const tx = {
    $queryRaw: jest.fn(async () => [{ id: 500 }]),
    service_deposits,
    stores: { findUnique: jest.fn(async () => ({ organization_id: 1 })) },
    store_payment_methods: {
      findFirst: jest.fn(async ({ where }: any) => {
        const method = paymentMethods.find((m) => m.id === where.id && m.store_id === where.store_id && (m.state ?? 'enabled') === (where.state ?? (m.state ?? 'enabled')));
        return method ? { custom_config: method.custom_config ?? null, system_payment_method: { type: method.type, processing_mode: method.processing_mode ?? 'DIRECT' } } : null;
      }),
    },
    bank_accounts: {
      count: jest.fn(async () => bankAccounts.filter((a) => a.status === 'active').length),
      findFirst: jest.fn(async ({ where }: any) => bankAccounts.find((a) => a.id === where.id) ?? null),
    },
    wallets: { findFirst: jest.fn(async () => ({ ...wallet })) },
    orders: {
      findUnique: jest.fn(async () => order),
      update: jest.fn(async (args: any) => orderUpdates.push(args)),
    },
    payments: {
      // Other settled payments of the order (the one being applied is excluded by id).
      findMany: jest.fn(async ({ where }: any) =>
        payments.filter((p) => p.id !== where?.id?.not).map((p) => ({ amount: p.amount })),
      ),
      create: jest.fn(async ({ data }: any) => {
        const payment = { id: 900 + payments.length, ...data };
        payments.push(payment);
        return payment;
      }),
    },
  };
  const prisma = { service_deposits, $transaction: jest.fn(async (fn: any) => fn(tx)) };

  let walletTx = 800;
  const walletBalance = {
    creditInTransaction: jest.fn(async (_tx: unknown, _id: number, amount: number) => {
      wallet.balance += amount;
      return { transaction: { id: ++walletTx }, balance_after: wallet.balance };
    }),
    debitInTransaction: jest.fn(async (_tx: unknown, _id: number, amount: number) => {
      wallet.balance -= amount;
      return { transaction: { id: ++walletTx }, balance_after: wallet.balance };
    }),
  };
  const wallets = { getOrCreateWallet: jest.fn(async () => ({ id: 60 })) };
  const movements = { recordModuleCashMovement: jest.fn(async () => ({ id: 1 })) };
  const orderHistory = { record: jest.fn(async () => ({ id: 1 })) };
  const eventEmitter = { emit: jest.fn() };

  const service = new ServiceDepositsService(
    prisma as any,
    wallets as any,
    walletBalance as any,
    movements as any,
    orderHistory as any,
    eventEmitter as any,
  );
  // These cases pin the previous flow (deposit in the wallet), kept for attentions opened before the change.
  jest.spyOn(service, 'onOrderModeOf').mockResolvedValue(false);
  return { service, rows, wallet, order, orderUpdates, payments, bankAccounts, paymentMethods, tx: tx as any, walletBalance, wallets, movements, orderHistory, eventEmitter };
}

async function errorOf(promise: Promise<unknown>): Promise<VendixHttpException> {
  try {
    await promise;
  } catch (error) {
    return error as VendixHttpException;
  }
  throw new Error('expected the operation to fail');
}

const receive = (service: ServiceDepositsService, tx: any, extra: Record<string, unknown> = {}) =>
  service.receiveInTx(tx, {
    store_id: 3,
    customer_id: 9,
    booking_id: 70,
    amount: 400000,
    method: 'cash',
    store_payment_method_id: 4,
    request_id: 'dep-1',
    user_id: 42,
    ...extra,
  });

describe('ServiceDepositsService', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 3, user_id: 42 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('receiving', () => {
    it('credits the wallet, writes a completed received row, enters the register and returns the event', async () => {
      const { service, tx, rows, wallet, movements } = build();

      const result = await receive(service, tx);

      expect(result.created).toBe(true);
      expect(wallet.balance).toBe(400000);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        kind: 'received',
        status: 'completed',
        amount: 400000,
        booking_id: 70,
        customer_id: 9,
        method: 'cash',
        wallet_transaction_id: 801,
      });
      expect(movements.recordModuleCashMovement).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ direction: 'in', amount: 400000, payment_method: 'cash', source_type: 'service_deposit', include_non_cash: true }),
      );
      expect(result.event).toMatchObject({
        store_id: 3,
        deposit_id: rows[0].id,
        amount: 400000,
        payment_method_type: 'cash',
        customer_id: 9,
        booking_id: 70,
      });
    });

    it('a repeated request_id changes nothing and returns no event (double click)', async () => {
      const { service, tx, rows, wallet, walletBalance } = build();
      await receive(service, tx);

      const again = await receive(service, tx);

      expect(again.created).toBe(false);
      expect(again.event).toBeNull();
      expect(rows).toHaveLength(1);
      expect(wallet.balance).toBe(400000);
      expect(walletBalance.creditInTransaction).toHaveBeenCalledTimes(1);
    });

    it('M-2a: the same request_id on ANOTHER booking is rejected with 409 and writes nothing', async () => {
      const { service, tx, rows, walletBalance, movements } = build();
      await receive(service, tx);
      walletBalance.creditInTransaction.mockClear();
      movements.recordModuleCashMovement.mockClear();

      const error = await errorOf(receive(service, tx, { booking_id: 71 }));

      expect(error.errorCode).toBe('SERVICE_DEPOSIT_004');
      expect(error.getStatus()).toBe(409);
      expect((error.getResponse() as any).message).toBe(
        'Este anticipo ya quedó registrado en otra reserva. Vuelve a abrir el formulario para registrar uno nuevo.',
      );
      expect(rows).toHaveLength(1);
      expect(walletBalance.creditInTransaction).not.toHaveBeenCalled();
      expect(movements.recordModuleCashMovement).not.toHaveBeenCalled();
    });

    it('M-2a: a pending deposit with the request_id of another booking or session is rejected too', async () => {
      const { service, tx, rows } = build();
      await service.createPendingInTx(tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 400000, method: 'wompi', payment_request_id: 5, request_id: 'dep-p', user_id: 42 });
      await expect(
        service.createPendingInTx(tx, { store_id: 3, customer_id: 9, booking_id: 71, amount: 400000, method: 'wompi', payment_request_id: 6, request_id: 'dep-p', user_id: 42 }),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_DEPOSIT_004' });
      await expect(
        service.createPendingInTx(tx, { store_id: 3, customer_id: 9, session_id: 8, amount: 400000, method: 'wompi', payment_request_id: 6, request_id: 'dep-p', user_id: 42 }),
      ).rejects.toMatchObject({ errorCode: 'SERVICE_DEPOSIT_004' });
      expect(rows).toHaveLength(1);
    });

    it('M-2a: assertRequestFreeInTx lets a free key or a retry of the same booking pass', async () => {
      const { service, tx } = build();
      await receive(service, tx);
      await expect(service.assertRequestFreeInTx(tx, { store_id: 3, request_id: 'new', booking_id: 70 })).resolves.toBeUndefined();
      await expect(service.assertRequestFreeInTx(tx, { store_id: 3, request_id: 'dep-1', booking_id: 70 })).resolves.toBeUndefined();
      await expect(service.assertRequestFreeInTx(tx, { store_id: 3, request_id: 'dep-1', booking_id: 71 })).rejects.toMatchObject({ errorCode: 'SERVICE_DEPOSIT_004' });
    });

    it('rejects a deposit without an identified customer', async () => {
      const { service, tx, rows } = build();
      const error = await errorOf(receive(service, tx, { customer_id: null }));
      expect(error.errorCode).toBe('SERVICE_DEPOSIT_002');
      expect(rows).toHaveLength(0);
    });

    it('rejects a zero amount', async () => {
      const { service, tx } = build();
      const error = await errorOf(receive(service, tx, { amount: 0 }));
      expect(error.errorCode).toBe('SERVICE_DEPOSIT_001');
    });

    it('S14: a staff transfer deposit enters the user cash flow through the opt-in (the register helper decides)', async () => {
      const { service, tx, movements } = build();
      const result = await receive(service, tx, { method: 'bank_transfer', store_payment_method_id: 6 });
      expect(movements.recordModuleCashMovement).toHaveBeenCalledWith(
        tx,
        expect.objectContaining({ user_id: 42, direction: 'in', amount: 400000, payment_method: 'bank_transfer', source_type: 'service_deposit', include_non_cash: true }),
      );
      expect(result.event?.payment_method_type).toBe('bank_transfer');
    });

    it('r6 P3-1 (D3): in-person-only is checked against the RESOLVED method type: raw «cash» + a wompi store method is rejected and nothing is stored', async () => {
      const { service, tx, rows, paymentMethods } = build();
      paymentMethods.push({ id: 8, store_id: 3, type: 'wompi' }, { id: 9, store_id: 3, type: 'cash_on_delivery' });
      for (const id of [8, 9]) {
        const error = await errorOf(receive(service, tx, { method: 'cash', store_payment_method_id: id, in_person_only: true, request_id: `dep-d3-${id}` }));
        expect(error.errorCode).toBe('SERVICE_DEPOSIT_014');
      }
      expect(rows).toHaveLength(0);
      // A cash store method (or no restriction) still receives.
      await expect(receive(service, tx, { method: 'cash', store_payment_method_id: 4, in_person_only: true, request_id: 'dep-d3-ok' })).resolves.toMatchObject({ created: true });
    });

    it('r9 P3-4 (D3): a store method settled on delivery is rejected at the desk whatever its type', async () => {
      const { service, tx, rows, paymentMethods } = build();
      paymentMethods.push({ id: 10, store_id: 3, type: 'cash', processing_mode: 'ON_DELIVERY' });
      const error = await errorOf(receive(service, tx, { method: 'cash', store_payment_method_id: 10, in_person_only: true, request_id: 'dep-d3-od' }));
      expect(error.errorCode).toBe('SERVICE_DEPOSIT_014');
      expect(rows).toHaveLength(0);
    });

    it('S14: without a staff user (customer page, webhook) nothing is recorded', async () => {
      const { service, tx, movements } = build();
      await receive(service, tx, { method: 'card', store_payment_method_id: 5, user_id: null });
      expect(movements.recordModuleCashMovement).not.toHaveBeenCalled();
    });

    it('S14: a pending deposit confirmed by staff enters their cash flow; the webhook confirmation records nothing', async () => {
      const staff = build();
      await staff.service.createPendingInTx(staff.tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 400000, method: 'bank_transfer', payment_request_id: 5, request_id: 'dep-s', user_id: 42 });
      await staff.service.completePendingInTx(staff.tx, { payment_request_id: 5, store_id: 3, user_id: 42 });
      expect(staff.movements.recordModuleCashMovement).toHaveBeenCalledWith(
        staff.tx,
        expect.objectContaining({ user_id: 42, direction: 'in', payment_method: 'bank_transfer', include_non_cash: true }),
      );
      const hook = build();
      await hook.service.createPendingInTx(hook.tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 400000, method: 'wompi', payment_request_id: 6, request_id: 'dep-w', user_id: null });
      await hook.service.completePendingInTx(hook.tx, { payment_request_id: 6, store_id: 3 });
      expect(hook.movements.recordModuleCashMovement).not.toHaveBeenCalled();
    });
  });

  describe('balance', () => {
    it('received - applied - refunded over the completed rows of the booking and its session', async () => {
      const { service, tx, rows } = build();
      await receive(service, tx);
      rows.push({ id: 99, store_id: 3, booking_id: null, session_id: 8, customer_id: 9, kind: 'applied', status: 'completed', amount: 150000, request_id: 'a' });
      rows.push({ id: 98, store_id: 3, booking_id: 70, session_id: null, customer_id: 9, kind: 'received', status: 'pending', amount: 50000, request_id: 'p' });

      expect(await service.balanceOf({ bookingId: 70, sessionId: 8 })).toMatchObject({
        received: 400000,
        applied: 150000,
        refunded: 0,
        balance: 250000,
      });
      expect(await service.balanceOf({ bookingId: 70 })).toMatchObject({ balance: 400000 });
    });

    it('linking a booking to its session moves the booking deposits to the session', async () => {
      const { service, tx, rows } = build();
      await receive(service, tx);

      await service.linkBookingToSessionInTx(tx, 70, 8);

      expect(rows[0]).toMatchObject({ booking_id: 70, session_id: 8 });
      expect(await service.balanceOf({ sessionId: 8 })).toMatchObject({ balance: 400000 });
    });
  });

  describe('applying to an order', () => {
    it('applies min(deposit balance, order remaining, wallet available)', async () => {
      const { service, tx, rows, wallet, payments, orderUpdates, orderHistory } = build({ orderGrand: 250000 });
      await receive(service, tx);

      const result = await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, booking_id: 70, session_id: 8, user_id: 42 });

      expect(result.applied).toBe(true);
      expect(result.amount).toBe(250000);
      expect(wallet.balance).toBe(150000);
      expect(payments[0]).toMatchObject({ order_id: 500, amount: 250000, state: 'succeeded', collected_by_user_id: 42 });
      expect(payments[0].transaction_id).toMatch(/^SVC-/);
      const applied = rows.find((r) => r.kind === 'applied')!;
      expect(applied).toMatchObject({ amount: 250000, payment_id: payments[0].id, status: 'completed', booking_id: 70, session_id: 8 });
      expect(orderUpdates[0].data.total_paid).toEqual({ increment: 250000 });
      expect(Number(orderUpdates[0].data.remaining_balance)).toBe(0);
      expect(orderHistory.record).toHaveBeenCalledWith(tx, expect.objectContaining({ orderId: 500, type: 'payment_registered' }));
      expect(result.payment_received).toMatchObject({
        payment_id: payments[0].id,
        amount: 250000,
        accounting_method: 'wallet',
        order: expect.objectContaining({ id: 500, store_id: 3 }),
      });
      expect((await service.balanceOf({ bookingId: 70 })).balance).toBe(150000);
    });

    it('H-1: a partial application carries the proportional sale share, so the journal entry balances', async () => {
      const { service, tx } = build({ orderGrand: 500000, orderTax: 80000 });
      await receive(service, tx);

      const result = await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, booking_id: 70, session_id: 8, user_id: 42 });

      expect(result.amount).toBe(400000);
      const share = result.payment_received!.payment.sale_share!;
      expect(share).toMatchObject({ subtotal_amount: 336000, tax_amount: 64000, discount_amount: 0, tip_amount: 0 });
      // DR 400.000 = CR net + tax of the portion
      expect(share.subtotal_amount + share.tax_amount).toBe(400000);
    });

    it('H-1: the full application keeps the order totals as its sale share', async () => {
      const { service, tx } = build({ orderGrand: 250000, orderTax: 40000 });
      await receive(service, tx);

      const result = await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, booking_id: 70, session_id: 8, user_id: 42 });

      expect(result.amount).toBe(250000);
      expect(result.payment_received!.payment.sale_share).toMatchObject({ subtotal_amount: 210000, tax_amount: 40000 });
    });

    it('the payment reference of a booking-only apply is namespaced, so it never equals the session one with the same number', async () => {
      const booking = build({ orderGrand: 250000 });
      await receive(booking.service, booking.tx);
      await booking.service.applyToOrderInTx(booking.tx, { store_id: 3, order_id: 500, booking_id: 70, user_id: 42 });
      const session = build({ orderGrand: 250000 });
      await receive(session.service, session.tx);
      await session.service.applyToOrderInTx(session.tx, { store_id: 3, order_id: 500, booking_id: 70, session_id: 70, user_id: 42 });
      expect(booking.payments[0].transaction_id).toBe('RSV-70-DEPOSIT-1');
      // Session settle keeps its format (a retry computes the same id).
      expect(session.payments[0].transaction_id).toBe('SVC-70-DEPOSIT-1');
      expect(booking.payments[0].transaction_id).not.toBe(session.payments[0].transaction_id);
    });

    it('is capped by the deposit balance when the order is bigger', async () => {
      const { service, tx } = build({ orderGrand: 900000, walletBalance: 0 });
      await receive(service, tx);
      const result = await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, booking_id: 70, user_id: 42 });
      expect(result.amount).toBe(400000);
    });

    it('is capped by what the wallet still has free', async () => {
      const { service, tx, wallet } = build({ orderGrand: 900000 });
      await receive(service, tx);
      wallet.balance = 100000; // the customer spent part of the credit elsewhere
      const result = await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, booking_id: 70, user_id: 42 });
      expect(result.amount).toBe(100000);
    });

    it('is capped by the order remaining after earlier payments', async () => {
      const { service, tx } = build({ orderGrand: 250000, orderPaid: 100000 });
      await receive(service, tx);
      const result = await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, booking_id: 70, user_id: 42 });
      expect(result.amount).toBe(150000);
    });

    it('with nothing to apply it changes nothing (non strict)', async () => {
      const { service, tx, payments, walletBalance } = build();
      const result = await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, booking_id: 70, user_id: 42 });
      expect(result).toMatchObject({ applied: false, amount: 0, payment_received: null });
      expect(payments).toHaveLength(0);
      expect(walletBalance.debitInTransaction).not.toHaveBeenCalled();
    });

    it('with nothing to apply and strict it says the deposit does not cover', async () => {
      const { service, tx } = build();
      const error = await errorOf(
        service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, booking_id: 70, user_id: 42, strict: true }),
      );
      expect(error.errorCode).toBe('SERVICE_DEPOSIT_004');
    });

    it('debits the wallet of the order customer in this store', async () => {
      const { service, tx, walletBalance } = build();
      await receive(service, tx);
      await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, booking_id: 70, user_id: 42 });
      expect(walletBalance.debitInTransaction).toHaveBeenCalledWith(
        tx,
        60,
        250000,
        expect.objectContaining({ expected_store_id: 3, expected_customer_id: 9 }),
      );
    });
  });

  describe('refund and release', () => {
    it('a cash refund debits the wallet, writes a refunded row, moves cash out and returns the event', async () => {
      const { service, tx, rows, wallet, movements } = build();
      await receive(service, tx);

      const result = await service.refundInTx(tx, {
        store_id: 3,
        customer_id: 9,
        booking_id: 70,
        amount: 150000,
        method: 'cash',
        request_id: 'ref-1',
        user_id: 42,
      });

      expect(wallet.balance).toBe(250000);
      expect(rows.find((r) => r.kind === 'refunded')).toMatchObject({ amount: 150000, status: 'completed', wallet_transaction_id: 802 });
      expect(movements.recordModuleCashMovement).toHaveBeenLastCalledWith(
        tx,
        expect.objectContaining({ direction: 'out', amount: 150000, payment_method: 'cash', source_type: 'service_deposit', include_non_cash: true }),
      );
      expect(result.event).toMatchObject({ amount: 150000, payment_method_type: 'cash', customer_id: 9 });
      expect((await service.balanceOf({ bookingId: 70 })).balance).toBe(250000);
    });

    it('P2-1: a transfer refund stores the bank of the newest transfer deposit on the row and in the event', async () => {
      const { service, tx, rows, bankAccounts } = build();
      for (const id of [8, 9]) bankAccounts.push({ id, status: 'active', organization_id: 1, store_id: null, available_in_all_stores: true, store_assignments: [] });
      await receive(service, tx, { method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8, amount: 200000, request_id: 'dep-a' });
      await receive(service, tx, { method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 9, amount: 200000, request_id: 'dep-b' });

      const result = await service.refundInTx(tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 100000, method: 'bank_transfer', request_id: 'ref-b', user_id: 42 });

      expect(rows.find((r) => r.kind === 'refunded')).toMatchObject({ bank_account_id: 9 });
      expect(result.event).toMatchObject({ bank_account_id: 9, payment_method_type: 'bank_transfer' });
    });

    it('r9 P3-1: a caller-chosen refund account is validated like a receipt (inactive -> SERVICE_DEPOSIT_013, nothing stored)', async () => {
      const { service, tx, rows, bankAccounts } = build();
      bankAccounts.push(
        { id: 8, status: 'active', organization_id: 1, store_id: null, available_in_all_stores: true, store_assignments: [] },
        { id: 11, status: 'inactive', organization_id: 1, store_id: null, available_in_all_stores: true, store_assignments: [] },
      );
      await receive(service, tx, { method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8, amount: 200000, request_id: 'dep-v' });
      const error = await errorOf(
        service.refundInTx(tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 100000, method: 'bank_transfer', bank_account_id: 11, request_id: 'ref-v', user_id: 42 }),
      );
      expect(error.errorCode).toBe('SERVICE_DEPOSIT_013');
      expect(rows.filter((r) => r.kind === 'refunded')).toHaveLength(0);
      await service.refundInTx(tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 100000, method: 'bank_transfer', bank_account_id: 8, request_id: 'ref-v2', user_id: 42 });
      expect(rows.find((r) => r.kind === 'refunded')).toMatchObject({ bank_account_id: 8 });
    });

    it('P2-1: a cash refund carries no bank account', async () => {
      const { service, tx, rows } = build();
      await receive(service, tx);
      const result = await service.refundInTx(tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 100000, method: 'cash', request_id: 'ref-c', user_id: 42 });
      expect(rows.find((r) => r.kind === 'refunded')?.bank_account_id ?? null).toBeNull();
      expect(result.event).not.toHaveProperty('bank_account_id');
    });

    it('S14: a transfer refund goes out through the user cash flow with the opt-in', async () => {
      const { service, tx, movements } = build();
      await receive(service, tx);
      await service.refundInTx(tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 100000, method: 'bank_transfer', request_id: 'ref-t', user_id: 42 });
      expect(movements.recordModuleCashMovement).toHaveBeenLastCalledWith(
        tx,
        expect.objectContaining({ user_id: 42, direction: 'out', amount: 100000, payment_method: 'bank_transfer', include_non_cash: true }),
      );
    });

    it('cannot refund more than the deposit balance', async () => {
      const { service, tx, wallet } = build();
      await receive(service, tx);
      const error = await errorOf(
        service.refundInTx(tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 500000, method: 'cash', request_id: 'ref-2', user_id: 42 }),
      );
      expect(error.errorCode).toBe('SERVICE_DEPOSIT_004');
      expect(wallet.balance).toBe(400000);
    });

    it('a repeated refund request_id is a no-op', async () => {
      const { service, tx, rows } = build();
      await receive(service, tx);
      const input = { store_id: 3, customer_id: 9, booking_id: 70, amount: 100000, method: 'cash', request_id: 'ref-3', user_id: 42 };
      await service.refundInTx(tx, input);
      const again = await service.refundInTx(tx, input);
      expect(again.created).toBe(false);
      expect(again.event).toBeNull();
      expect(rows.filter((r) => r.kind === 'refunded')).toHaveLength(1);
    });

    it('releasing writes a released row only: the money stays as wallet credit and no event is due', async () => {
      const { service, tx, rows, wallet, walletBalance, movements } = build();
      await receive(service, tx);
      movements.recordModuleCashMovement.mockClear();

      const result = await service.releaseInTx(tx, { store_id: 3, customer_id: 9, session_id: 8, booking_id: 70, amount: 120000, request_id: 'rel-1', user_id: 42 });

      expect(result.created).toBe(true);
      expect(rows.find((r) => r.kind === 'released')).toMatchObject({ amount: 120000, status: 'completed' });
      expect(wallet.balance).toBe(400000);
      expect(walletBalance.debitInTransaction).not.toHaveBeenCalled();
      expect(movements.recordModuleCashMovement).not.toHaveBeenCalled();
      // Released money is free wallet credit now, no longer this deposit's balance.
      const balance = await service.balanceOfInTx(tx, { store_id: 3, bookingId: 70 });
      expect(balance.balance).toBe(280000);
    });
  });

  describe('pending request deposits', () => {
    it('a pending deposit is not money until it is completed, and completing twice credits once', async () => {
      const { service, tx, rows, wallet, walletBalance } = build();
      const pending = await service.createPendingInTx(tx, {
        store_id: 3,
        customer_id: 9,
        booking_id: 70,
        amount: 400000,
        method: 'wompi',
        payment_request_id: 15,
        request_id: 'req-15',
        user_id: null,
      });
      expect(rows[0]).toMatchObject({ kind: 'received', status: 'pending', payment_request_id: 15 });
      expect((await service.balanceOf({ bookingId: 70 })).balance).toBe(0);
      expect(wallet.balance).toBe(0);

      const first = await service.completePendingInTx(tx, { payment_request_id: 15 });
      const second = await service.completePendingInTx(tx, { deposit_id: pending.deposit.id });

      expect(first.claimed).toBe(true);
      expect(first.event).toMatchObject({ amount: 400000, payment_method_type: 'wompi', booking_id: 70, customer_id: 9 });
      expect(second).toMatchObject({ claimed: false, event: null, reason: 'already_completed' });
      expect(walletBalance.creditInTransaction).toHaveBeenCalledTimes(1);
      expect(wallet.balance).toBe(400000);
      expect(rows[0]).toMatchObject({ status: 'completed', wallet_transaction_id: 801 });
    });

    it.each([
      ['paid online: nobody collected it', null],
      ['transfer confirmed by staff: they collected it', 12],
    ])('QUI-1284: a deposit asked through a link is not of whoever opened the link (%s)', async (_case, confirmed_by_user_id) => {
      const { service, tx, rows, payments } = build({ orderGrand: 250000 });
      await service.createPendingInTx(tx, {
        store_id: 3, customer_id: 9, booking_id: 70, amount: 250000, method: 'wompi', payment_request_id: 15, request_id: 'req-15', user_id: 42,
      });
      (rows[0] as any).payment_request = { confirmed_by_user_id };
      await service.completePendingInTx(tx, { payment_request_id: 15, user_id: confirmed_by_user_id });

      await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, booking_id: 70, user_id: 42 });

      expect(payments[0].collected_by_user_id).toBe(confirmed_by_user_id);
      expect(payments[0].gateway_response.service_deposit.collected_online).toBe(confirmed_by_user_id == null ? true : undefined);
    });

    it('a cancelled pending deposit is not credited', async () => {
      const { service, tx, rows, wallet } = build();
      await service.createPendingInTx(tx, {
        store_id: 3, customer_id: 9, booking_id: 70, amount: 1000, method: 'wompi', payment_request_id: 16, request_id: 'req-16', user_id: null,
      });
      rows[0].status = 'cancelled';
      const result = await service.completePendingInTx(tx, { payment_request_id: 16 });
      expect(result).toMatchObject({ claimed: false, reason: 'cancelled' });
      expect(wallet.balance).toBe(0);
    });
  });

  describe('events', () => {
    it('announces received and refunded after commit', () => {
      const { service, eventEmitter } = build();
      const event = { store_id: 3, deposit_id: 1, amount: 10 } as any;
      service.announceReceived(event);
      service.announceRefunded(event);
      service.announceReceived(null);
      expect(eventEmitter.emit).toHaveBeenCalledWith('service_deposit.received', event);
      expect(eventEmitter.emit).toHaveBeenCalledWith('service_deposit.refunded', event);
      expect(eventEmitter.emit).toHaveBeenCalledTimes(2);
    });
  });
});


/**
 * Paquete estaciones (cierre): session 11 opened after the change (`deposit_on_order`), its account order 500
 * (customer 9). The deposit is a payment of that order from the moment it is received.
 */
function buildOnOrder(options: { orderGrand?: number } = {}) {
  const rows: any[] = [];
  const payments: any[] = [];
  const bankAccounts: any[] = [];
  const paymentMethods: Array<{ id: number; store_id: number; type: string; state?: string; custom_config?: unknown }> = [
    { id: 4, store_id: 3, type: 'cash' },
    { id: 5, store_id: 3, type: 'card' },
    { id: 6, store_id: 3, type: 'bank_transfer', custom_config: { accounts: [{ bank_account_id: 8 }, { bank_account_id: 9 }] } },
    { id: 7, store_id: 3, type: 'cash', state: 'disabled' },
  ];
  const order: any = {
    id: 500,
    store_id: 3,
    customer_id: 9,
    order_number: 'SVC-11',
    currency: 'COP',
    state: 'draft',
    grand_total: new Prisma.Decimal(options.orderGrand ?? 0),
    subtotal_amount: new Prisma.Decimal(options.orderGrand ?? 0),
    tax_amount: new Prisma.Decimal(0),
    discount_amount: new Prisma.Decimal(0),
    shipping_cost: new Prisma.Decimal(0),
    shipping_tax_amount: new Prisma.Decimal(0),
    tip_amount: new Prisma.Decimal(0),
    total_paid: new Prisma.Decimal(0),
    remaining_balance: new Prisma.Decimal(0),
  };
  const withPayments = () => ({ ...order, payments: payments.filter((p) => p.order_id === order.id) });
  const linked = (payment: any) => rows.some((row) => row.payment_id === payment.id);
  const service_deposits = {
    findFirst: jest.fn(async ({ where }: any) => rows.find((r) => match(r, where)) ?? null),
    findMany: jest.fn(async ({ where }: any) => rows.filter((r) => match(r, where))),
    create: jest.fn(async ({ data }: any) => {
      const row = { id: 40 + rows.length, on_order: false, ...data, amount: Number(data.amount) };
      rows.push(row);
      return { id: row.id };
    }),
  };
  const tx: any = {
    $queryRaw: jest.fn(async () => [{ id: 500 }]),
    service_deposits,
    service_sessions: { findFirst: jest.fn(async () => ({ deposit_on_order: true, order_id: 500 })) },
    stores: { findUnique: jest.fn(async () => ({ organization_id: 1 })) },
    store_payment_methods: {
      findFirst: jest.fn(async ({ where }: any) => {
        const method = paymentMethods.find((m) => m.id === where.id && m.store_id === where.store_id && (m.state ?? 'enabled') === (where.state ?? (m.state ?? 'enabled')));
        return method ? { custom_config: method.custom_config ?? null, system_payment_method: { type: method.type } } : null;
      }),
    },
    bank_accounts: {
      count: jest.fn(async () => bankAccounts.filter((a) => a.status === 'active').length),
      findFirst: jest.fn(async ({ where }: any) => bankAccounts.find((a) => a.id === where.id) ?? null),
    },
    bookings: { findFirst: jest.fn(async () => null) },
    wallets: { findFirst: jest.fn(async () => null) },
    orders: {
      findFirst: jest.fn(async () => ({ state: order.state })),
      findUnique: jest.fn(async () => withPayments()),
      findUniqueOrThrow: jest.fn(async () => withPayments()),
      update: jest.fn(async ({ data }: any) => Object.assign(order, data)),
    },
    payments: {
      count: jest.fn(async ({ where }: any) => payments.filter((p) => p.transaction_id.startsWith(where.transaction_id.startsWith)).length),
      findMany: jest.fn(async ({ where }: any) =>
        payments
          .filter((p) => (where?.id?.not == null || p.id !== where.id.not))
          .filter((p) => !where?.OR || (p.state === where.state && !linked(p) && where.OR.some((w: any) => p.transaction_id.startsWith(w.transaction_id.startsWith))))
          .map((p) => ({ ...p })),
      ),
      create: jest.fn(async ({ data }: any) => {
        const payment = { id: 900 + payments.length, withheld_amount: null, ...data, amount: new Prisma.Decimal(data.amount) };
        payments.push(payment);
        return payment;
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const payment = payments.find((p) => p.id === where.id);
        Object.assign(payment, data, data.amount != null ? { amount: new Prisma.Decimal(data.amount) } : {});
        return payment;
      }),
    },
  };
  const walletBalance = {
    creditInTransaction: jest.fn(async () => ({ transaction: { id: 801 } })),
    debitInTransaction: jest.fn(),
  };
  const wallets = { getOrCreateWallet: jest.fn(async () => ({ id: 60 })) };
  const movements = { recordModuleCashMovement: jest.fn(async () => ({ id: 1 })) };
  const orderHistory = { record: jest.fn(async () => ({ id: 1 })) };
  const service = new ServiceDepositsService(
    { service_deposits, $transaction: jest.fn(async (fn: any) => fn(tx)) } as any,
    wallets as any,
    walletBalance as any,
    movements as any,
    orderHistory as any,
    { emit: jest.fn() } as any,
  );
  return { service, rows, payments, order, tx, walletBalance, movements, bankAccounts, paymentMethods };
}

const receiveOnOrder = (service: ServiceDepositsService, tx: any, extra: Record<string, unknown> = {}) =>
  service.receiveInTx(tx, {
    store_id: 3,
    customer_id: 9,
    session_id: 11,
    amount: 400000,
    method: 'cash',
    store_payment_method_id: 4,
    request_id: 'dep-1',
    user_id: 42,
    ...extra,
  });

describe('ServiceDepositsService · deposit as a payment of the account (cierre)', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 3, organization_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  it('S1: received = a succeeded payment of the session order (Órdenes shows it paid), one cash entry, no wallet', async () => {
    const { service, tx, rows, payments, order, walletBalance, movements } = buildOnOrder();

    const result = await receiveOnOrder(service, tx);

    expect(walletBalance.creditInTransaction).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({ kind: 'received', status: 'completed', amount: 400000, on_order: true });
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ order_id: 500, state: 'succeeded', transaction_id: 'SVC-11-ADVANCE-1' });
    // QUI-1194: the advance payment carries the deposit's payment method.
    expect(payments[0].store_payment_method_id).toBe(4);
    expect(payments[0].bank_account_id).toBeNull();
    expect(Number(payments[0].amount)).toBe(400000);
    expect(Number(order.total_paid)).toBe(400000);
    expect(Number(order.remaining_balance)).toBe(0);
    // The drawer gets the deposit once (its own movement); the order payment adds none.
    expect(movements.recordModuleCashMovement).toHaveBeenCalledTimes(1);
    // Accounting at receipt stays DR caja / CR 2805 (`service_deposit.received`).
    expect(result.event).toMatchObject({ amount: 400000, payment_method_type: 'cash', session_id: 11 });
  });

  it('S1: settling recognizes only what the account uses; the rest leaves the order and stays held', async () => {
    const { service, tx, rows, payments, order } = buildOnOrder({ orderGrand: 250000 });
    await receiveOnOrder(service, tx);

    const applied = await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, session_id: 11, user_id: 42 });

    expect(applied.amount).toBe(250000);
    expect(Number(payments[0].amount)).toBe(250000);
    expect(Number(order.total_paid)).toBe(250000);
    expect(rows.find((r) => r.kind === 'applied')).toMatchObject({ amount: 250000, payment_id: payments[0].id, on_order: true });
    // Deferred `payment.received` with the wallet method (DR 2805), one per kept payment.
    expect(applied.payments_received).toHaveLength(1);
    expect(applied.payments_received[0]).toMatchObject({ amount: 250000, accounting_method: 'wallet', payment_id: payments[0].id });
    expect((await service.balanceOfInTx(tx, { store_id: 3, sessionId: 11 })).balance).toBe(150000);
  });

  it('S1: «saldo a favor» of the leftover is the only moment the wallet receives money', async () => {
    const { service, tx, rows, walletBalance } = buildOnOrder({ orderGrand: 250000 });
    await receiveOnOrder(service, tx);
    await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, session_id: 11, user_id: 42 });

    const released = await service.releaseInTx(tx, { store_id: 3, customer_id: 9, session_id: 11, request_id: 'rel-1', user_id: 42 });

    expect(released.amount).toBe(150000);
    expect(walletBalance.creditInTransaction).toHaveBeenCalledWith(tx, 60, 150000, expect.objectContaining({ reference_type: 'service_deposit' }));
    expect(rows.find((r) => r.kind === 'released')).toMatchObject({ amount: 150000, on_order: true, wallet_transaction_id: 801 });
  });

  it('S1: refunding a deposit still on the open account takes the payment off the order and moves cash out once', async () => {
    const { service, tx, payments, order, walletBalance, movements } = buildOnOrder();
    await receiveOnOrder(service, tx);

    const refunded = await service.refundInTx(tx, { store_id: 3, customer_id: 9, session_id: 11, request_id: 'ref-1', user_id: 42, method: 'cash' });

    expect(refunded.amount).toBe(400000);
    expect(payments[0].state).toBe('cancelled');
    expect(Number(order.total_paid)).toBe(0);
    expect(walletBalance.debitInTransaction).not.toHaveBeenCalled();
    expect(movements.recordModuleCashMovement).toHaveBeenLastCalledWith(tx, expect.objectContaining({ direction: 'out', amount: 400000 }));
    expect(refunded.event).toMatchObject({ amount: 400000 });
  });

  it('QUI-1194 (P2-1): the advance of the free money takes the method of the deposits still held, not of the ones already returned', async () => {
    const { service, tx } = buildOnOrder();
    await receiveOnOrder(service, tx, { amount: 400000, request_id: 'dep-cash' });
    await receiveOnOrder(service, tx, { amount: 100000, method: 'bank_transfer', store_payment_method_id: 6, request_id: 'dep-trf' });
    // The $100.000 returned went back through the transfer.
    await service.refundInTx(tx, { store_id: 3, customer_id: 9, session_id: 11, amount: 100000, request_id: 'ref-trf', user_id: 42, method: 'bank_transfer', store_payment_method_id: 6 });
    const tenders = await (service as any).advanceTendersInTx(tx, 3, { session_id: 11 }, 10000000);
    // 400.000 cash are still held, and 400.000 already pay the order: the free 100.000 cannot be labelled transfer.
    expect(tenders.map((t: any) => t.store_payment_method_id)).not.toContain(6);
  });

  it('QUI-1194 (P2-1): cash 400k + transfer 100k, the transfer is refunded and detached: a new attach is labelled cash', async () => {
    const { service, tx, payments } = buildOnOrder();
    await receiveOnOrder(service, tx, { amount: 400000, request_id: 'dep-cash' });
    await receiveOnOrder(service, tx, { amount: 100000, method: 'bank_transfer', store_payment_method_id: 6, request_id: 'dep-trf' });
    await service.refundInTx(tx, { store_id: 3, customer_id: 9, session_id: 11, amount: 100000, request_id: 'ref-trf', user_id: 42, method: 'bank_transfer', store_payment_method_id: 6 });
    // Free the cash from the order so the whole 400.000 is free again, then label it.
    payments.forEach((p) => { p.state = 'cancelled'; });
    const tenders = await (service as any).advanceTendersInTx(tx, 3, { session_id: 11 }, 40000000);
    expect(tenders).toEqual([{ cents: 40000000, store_payment_method_id: 4, bank_account_id: null, collected_by_user_id: 42, received: true }]);
  });

  it('QUI-1284: a paid link attached to the open account is online, not of whoever opened the link', async () => {
    const { service, tx, rows, payments } = buildOnOrder();
    rows.push({
      id: 40, store_id: 3, session_id: 11, booking_id: null, customer_id: 9, kind: 'received', status: 'completed', amount: 100000, on_order: true,
      store_payment_method_id: null, bank_account_id: null, created_by_user_id: 42, payment_request_id: 15, payment_request: { confirmed_by_user_id: null },
    });
    await (service as any).createAdvanceInTx(tx, { store_id: 3, session_id: 11, order_id: 500, user_id: 42 }, 10000000);
    expect(payments[0].collected_by_user_id).toBeNull();
    expect(payments[0].gateway_response.service_deposit.collected_online).toBe(true);
  });

  it('P3-3: cash deposit already recognized, then a transfer recharge attached: the new advance carries the transfer method, the recognized payment keeps cash', async () => {
    const { service, tx, payments } = buildOnOrder({ orderGrand: 400000 });
    await receiveOnOrder(service, tx, { amount: 400000, request_id: 'dep-cash' });
    await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, session_id: 11, user_id: 42 });
    await receiveOnOrder(service, tx, { amount: 100000, method: 'bank_transfer', store_payment_method_id: 6, request_id: 'dep-trf' });
    expect(payments.map((p) => [Number(p.amount), p.store_payment_method_id])).toEqual([[400000, 4], [100000, 6]]);
  });

  it('P3-a: a payment method of the store that is disabled is refused (SERVICE_DEPOSIT_014)', async () => {
    const { service, tx } = buildOnOrder();
    await expect(receiveOnOrder(service, tx, { store_payment_method_id: 7 })).rejects.toMatchObject({ errorCode: 'SERVICE_DEPOSIT_014' });
  });

  it('S3: a session opened before the change keeps the wallet (compatibility decided at opening)', async () => {
    const { service, tx, rows, payments, walletBalance } = buildOnOrder();
    tx.service_sessions.findFirst.mockResolvedValue({ deposit_on_order: false, order_id: 500 });

    await receiveOnOrder(service, tx);

    expect(walletBalance.creditInTransaction).toHaveBeenCalledTimes(1);
    expect(payments).toHaveLength(0);
    expect(rows[0].on_order).toBe(false);
  });
});


describe('ServiceDepositsService · QUI-1195 bank account of a transfer deposit', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 3, organization_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  const account = (extra: Record<string, unknown> = {}) => ({
    id: 8,
    status: 'active',
    organization_id: 1,
    store_id: null,
    available_in_all_stores: true,
    store_assignments: [],
    ...extra,
  });

  it('a transfer with a valid account stores it on the deposit and on the order payment', async () => {
    const { service, tx, rows, payments, bankAccounts } = buildOnOrder();
    bankAccounts.push(account());

    await receiveOnOrder(service, tx, { method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8 });

    expect(rows[0]).toMatchObject({ method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8 });
    expect(payments[0]).toMatchObject({ store_payment_method_id: 6, bank_account_id: 8 });
  });

  it('a wallet-flow transfer deposit stores the account too', async () => {
    const { service, tx, rows, bankAccounts } = build();
    bankAccounts.push(account());
    await receive(service, tx, { method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8 });
    expect(rows[0]).toMatchObject({ bank_account_id: 8 });
  });

  it('r11 P1-1 (D4): a legacy transfer method (accounts without id, or none) records the deposit without account even if the store has bank accounts', async () => {
    for (const custom_config of [{ accounts: [{ bank_name: 'Bancolombia', account_number: '123' }] }, { accounts: [] }, null]) {
      const { service, tx, rows, bankAccounts, paymentMethods } = buildOnOrder();
      bankAccounts.push(account());
      paymentMethods.push({ id: 60, store_id: 3, type: 'bank_transfer', custom_config });
      await receiveOnOrder(service, tx, { method: 'bank_transfer', store_payment_method_id: 60 });
      expect(rows).toEqual([expect.objectContaining({ kind: 'received', method: 'bank_transfer' })]);
      expect(rows[0].bank_account_id ?? null).toBeNull();
    }
  });

  it('D4: a transfer without account is rejected when the store has accounts (SERVICE_DEPOSIT_012) and writes nothing', async () => {
    const { service, tx, rows, payments, bankAccounts } = buildOnOrder();
    bankAccounts.push(account());

    const error = await errorOf(receiveOnOrder(service, tx, { method: 'bank_transfer', store_payment_method_id: 6 }));

    expect(error.errorCode).toBe('SERVICE_DEPOSIT_012');
    expect(rows).toHaveLength(0);
    expect(payments).toHaveLength(0);
  });

  it('D4: a transfer without account passes when the store has no accounts configured', async () => {
    const { service, tx, rows } = buildOnOrder();
    await receiveOnOrder(service, tx, { method: 'bank_transfer', store_payment_method_id: 6 });
    expect(rows[0].bank_account_id).toBeNull();
  });

  it('an inactive or foreign account is rejected (SERVICE_DEPOSIT_013)', async () => {
    const inactive = buildOnOrder();
    inactive.bankAccounts.push(account({ status: 'inactive' }));
    expect((await errorOf(receiveOnOrder(inactive.service, inactive.tx, { method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8 }))).errorCode).toBe('SERVICE_DEPOSIT_013');

    const otherOrg = buildOnOrder();
    otherOrg.bankAccounts.push(account({ organization_id: 2 }));
    expect((await errorOf(receiveOnOrder(otherOrg.service, otherOrg.tx, { method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8 }))).errorCode).toBe('SERVICE_DEPOSIT_013');

    const otherStore = buildOnOrder();
    otherStore.bankAccounts.push(account({ store_id: 99 }));
    expect((await errorOf(receiveOnOrder(otherStore.service, otherStore.tx, { method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8 }))).errorCode).toBe('SERVICE_DEPOSIT_013');

    const missing = buildOnOrder();
    expect((await errorOf(receiveOnOrder(missing.service, missing.tx, { method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8 }))).errorCode).toBe('SERVICE_DEPOSIT_013');
  });

  it('only a transfer keeps the account: a cash deposit ignores it', async () => {
    const { service, tx, rows } = buildOnOrder();
    await receiveOnOrder(service, tx, { method: 'cash', bank_account_id: 8 });
    expect(rows[0].bank_account_id).toBeNull();
  });

  it('a replay of already received money (skip_bank_account_check) needs no account', async () => {
    const { service, tx, rows, bankAccounts } = buildOnOrder();
    bankAccounts.push(account());
    await receiveOnOrder(service, tx, { method: 'bank_transfer', store_payment_method_id: 6, skip_bank_account_check: true });
    expect(rows[0].bank_account_id).toBeNull();
  });

  it('P3-1: a replay (skip_bank_account_check) that carries the original account keeps it on the deposit and its advance payment, even when the account is no longer available', async () => {
    const { service, tx, rows, payments } = buildOnOrder();
    await receiveOnOrder(service, tx, { method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8, skip_bank_account_check: true });
    expect(rows[0].bank_account_id).toBe(8);
    expect(payments[0]).toMatchObject({ bank_account_id: 8 });
  });

  it('a booking deposit with attach_to_order=false stays in the ledger and is not a payment of the sale order', async () => {
    const { service, tx, rows, payments } = buildOnOrder();
    tx.bookings.findFirst.mockResolvedValue({ order_id: 500 });
    await service.receiveInTx(tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 100000, method: 'cash', store_payment_method_id: 4, request_id: 'dep-pos-1', user_id: 42, attach_to_order: false });
    expect(rows[0]).toMatchObject({ booking_id: 70, on_order: true, amount: 100000 });
    expect(payments).toHaveLength(0);
  });
});

/**
 * QUI-1194 (S3.1, S3.2, S3.4, S3.5): deposit + recharge by another method + refund/settle. The order always shows the
 * same paid amount as the station balance, every payment carries its method and no cash movement is duplicated.
 */
describe('ServiceDepositsService · QUI-1194 deposit, recharge and charge end to end', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 3, organization_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  const live = (payments: any[]) => payments.filter((p) => p.state === 'succeeded');
  const liveSum = (payments: any[]) => live(payments).reduce((sum, p) => sum + Number(p.amount), 0);

  it('deposit $400.000 cash + recharge $100.000 transfer: order paid = station balance, each payment with its method', async () => {
    const { service, tx, payments, order, rows, movements, bankAccounts } = buildOnOrder({ orderGrand: 250000 });
    bankAccounts.push({ id: 8, status: 'active', organization_id: 1, store_id: null, available_in_all_stores: true, store_assignments: [] });

    await receiveOnOrder(service, tx, { request_id: 'dep-1' });
    await receiveOnOrder(service, tx, { amount: 100000, method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8, request_id: 'dep-2' });

    const balance = await service.balanceOfInTx(tx, { store_id: 3, sessionId: 11 });
    expect(balance.balance).toBe(500000);
    expect(liveSum(payments)).toBe(500000);
    expect(Number(order.total_paid)).toBe(500000);
    expect(payments.map((p) => [Number(p.amount), p.store_payment_method_id, p.bank_account_id])).toEqual([
      [400000, 4, null],
      [100000, 6, 8],
    ]);
    // One cash-flow entry per deposit, none from the order payments.
    expect(movements.recordModuleCashMovement).toHaveBeenCalledTimes(2);
    expect(movements.recordModuleCashMovement).toHaveBeenLastCalledWith(tx, expect.objectContaining({ amount: 100000, payment_method: 'bank_transfer' }));
    expect(rows.filter((r) => r.kind === 'received')).toHaveLength(2);
  });

  it('charging from the order recognizes the deposit once; the leftover refund leaves both sides at the same figure', async () => {
    const { service, tx, payments, order, rows, movements } = buildOnOrder({ orderGrand: 250000 });
    await receiveOnOrder(service, tx, { request_id: 'dep-1' });
    await receiveOnOrder(service, tx, { amount: 100000, method: 'bank_transfer', store_payment_method_id: 6, request_id: 'dep-2', skip_bank_account_check: true });

    const applied = await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, session_id: 11, user_id: 42 });
    // A second charge of the same account applies nothing more: no double application.
    const again = await service.applyToOrderInTx(tx, { store_id: 3, order_id: 500, session_id: 11, user_id: 42 });

    expect(applied.amount).toBe(250000);
    expect(again.applied).toBe(false);
    expect(liveSum(payments)).toBe(250000);
    expect(Number(order.total_paid)).toBe(250000);
    expect(rows.filter((r) => r.kind === 'applied').reduce((sum, r) => sum + Number(r.amount), 0)).toBe(250000);
    expect((await service.balanceOfInTx(tx, { store_id: 3, sessionId: 11 })).balance).toBe(250000);

    const refunded = await service.refundInTx(tx, { store_id: 3, customer_id: 9, session_id: 11, request_id: 'ref-1', user_id: 42, method: 'cash' });
    expect(refunded.amount).toBe(250000);
    expect((await service.balanceOfInTx(tx, { store_id: 3, sessionId: 11 })).balance).toBe(0);
    // Order keeps exactly what the account used; cash: 2 receipts + 1 refund, nothing duplicated by the charge.
    expect(liveSum(payments)).toBe(250000);
    expect(movements.recordModuleCashMovement).toHaveBeenCalledTimes(3);
  });
});

describe('ServiceDepositsService · estaciones anticipos review fixes', () => {
  beforeEach(() => {
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: 3, organization_id: 1 } as any);
  });
  afterEach(() => jest.restoreAllMocks());

  const bookingDeposit = (service: ServiceDepositsService, tx: any, extra: Record<string, unknown> = {}) =>
    service.receiveInTx(tx, { store_id: 3, customer_id: 9, booking_id: 70, amount: 100000, method: 'cash', store_payment_method_id: 4, request_id: 'dep-b', user_id: 42, ...extra });

  it('P2-1: a booking scheduled on a POS sale line never gets its deposit as a payment of the sale order, even with the default attach', async () => {
    const { service, tx, rows, payments } = buildOnOrder();
    tx.bookings.findFirst.mockResolvedValue({ order_id: 500, cart_item_id: 'cart-12' });
    await bookingDeposit(service, tx, { request_id: 'dep-pos' });
    // A later deposit from the agenda attaches by default: it must not move the POS deposit onto the sale.
    await bookingDeposit(service, tx, { request_id: 'dep-agenda', amount: 50000 });
    expect(rows.filter((r) => r.kind === 'received')).toHaveLength(2);
    expect(payments).toHaveLength(0);
  });

  it('P2-1: a booking with its own account order (no sale line) still attaches the deposit', async () => {
    const { service, tx, payments } = buildOnOrder();
    tx.bookings.findFirst.mockResolvedValue({ order_id: 500, cart_item_id: null });
    await bookingDeposit(service, tx);
    expect(payments).toHaveLength(1);
    expect(Number(payments[0].amount)).toBe(100000);
  });

  it('P3-2: a booking on a sale line never pays that sale with its deposit, with or without a cash session (POS without register, order editor)', async () => {
    const { service, tx, payments, order } = buildOnOrder();
    order.origin_cash_session_id = null;
    tx.bookings.findFirst.mockResolvedValue({ order_id: 500, cart_item_id: 'cart-12' });
    await bookingDeposit(service, tx, { request_id: 'dep-editor' });
    expect(payments).toHaveLength(0);
    expect(Number(order.total_paid ?? 0)).toBe(0);
  });

  it('hotfix prod 9-dic: the POS sale attaches the deposit of its booking as a payment of the SALE order (RSV advance), after receiving it', async () => {
    const { service, tx, rows, payments, order } = buildOnOrder();
    tx.bookings.findFirst.mockResolvedValue({ order_id: 500, cart_item_id: 'cart-12' });
    await bookingDeposit(service, tx, { attach_to_order: false, amount: 500000, request_id: 'pos-dep-64' });
    expect(rows).toEqual([expect.objectContaining({ kind: 'received', on_order: true, booking_id: 70 })]);
    expect(payments).toHaveLength(0);
    // `OrderLineBookingsService.attachSaleDepositsInTx` → the same move the agenda and «Iniciar» use.
    await service.moveToOrderInTx(tx, { store_id: 3, booking_id: 70, order_id: 500, user_id: 42 });
    expect(payments).toEqual([
      expect.objectContaining({ order_id: 500, state: 'succeeded', transaction_id: 'RSV-70-ADVANCE-1', store_payment_method_id: 4 }),
    ]);
    expect(Number(payments[0].amount)).toBe(500000);
    expect(Number(order.total_paid)).toBe(500000);
    // Idempotent: a second move pays nothing twice.
    await service.moveToOrderInTx(tx, { store_id: 3, booking_id: 70, order_id: 500, user_id: 42 });
    expect(payments).toHaveLength(1);
  });

  it('hotfix prod 9-dic: full cycle $0 sale → «Iniciar»: the RSV advance leaves the sale and the SVC account holds it once', async () => {
    const { service, tx, payments, order: sale } = buildOnOrder();
    // Two orders: the closed $0 POS sale (500) and the attention account opened at «Iniciar» (600).
    Object.assign(sale, { order_number: 'POS-2026-0009', state: 'finished' });
    const account: any = { ...sale, id: 600, order_number: 'SVC-11', state: 'draft', total_paid: new Prisma.Decimal(0) };
    const byId = (id: number) => (id === account.id ? account : sale);
    const withPayments = (id: number) => ({ ...byId(id), payments: payments.filter((p) => p.order_id === id) });
    tx.$queryRaw.mockImplementation(async (_sql: unknown, id: number) => [{ id }]);
    tx.orders.findUnique.mockImplementation(async ({ where }: any) => withPayments(where.id));
    tx.orders.findUniqueOrThrow.mockImplementation(async ({ where }: any) => withPayments(where.id));
    tx.orders.update.mockImplementation(async ({ where, data }: any) => Object.assign(byId(where.id), data));
    tx.bookings.findFirst.mockResolvedValue({ order_id: 500, cart_item_id: 'cart-12' });

    await bookingDeposit(service, tx, { attach_to_order: false, amount: 500000, request_id: 'pos-dep-64' });
    // The sale attaches it (attachSaleDepositsInTx).
    await service.moveToOrderInTx(tx, { store_id: 3, booking_id: 70, order_id: 500, user_id: 42 });
    expect(Number(sale.total_paid)).toBe(500000);
    // «Iniciar»: the session account takes it.
    await service.moveToOrderInTx(tx, { store_id: 3, booking_id: 70, session_id: 11, order_id: 600, user_id: 42 });

    const live = payments.filter((p) => p.state === 'succeeded');
    expect(live).toHaveLength(1);
    expect(live[0]).toMatchObject({ order_id: 600 });
    expect(Number(live[0].amount)).toBe(500000);
    expect(payments.find((p) => p.transaction_id === 'RSV-70-ADVANCE-1')).toMatchObject({ order_id: 500, state: 'cancelled' });
    expect(Number(sale.total_paid)).toBe(0);
    expect(Number(account.total_paid)).toBe(500000);
    // Replaying «Iniciar» pays nothing twice.
    await service.moveToOrderInTx(tx, { store_id: 3, booking_id: 70, session_id: 11, order_id: 600, user_id: 42 });
    expect(payments.filter((p) => p.state === 'succeeded')).toHaveLength(1);
  });

  it('S2.3: the POS deposit of a booking moves to the account of the session that opens from it', async () => {
    const { service, tx, payments, order } = buildOnOrder();
    tx.bookings.findFirst.mockResolvedValue({ order_id: 900, cart_item_id: 'cart-12' });
    await bookingDeposit(service, tx, { attach_to_order: false });
    expect(payments).toHaveLength(0);
    // The session (account order 500) links the booking deposit and moves it onto its account.
    await service.moveToOrderInTx(tx, { store_id: 3, booking_id: 70, session_id: 11, order_id: 500, user_id: 42 });
    expect(payments).toHaveLength(1);
    expect(payments[0]).toMatchObject({ order_id: 500, store_payment_method_id: 4 });
    expect(Number(order.total_paid)).toBe(100000);
  });

  it('P3-5: the store payment method is the source of truth: `method` omitted/cash + a transfer store method is stored as bank_transfer with its account', async () => {
    const t = buildOnOrder();
    t.bankAccounts.push({ id: 8, status: 'active', organization_id: 1, store_id: null, available_in_all_stores: true, store_assignments: [] });
    await receiveOnOrder(t.service, t.tx, { method: 'cash', store_payment_method_id: 6, bank_account_id: 8 });
    expect(t.rows[0]).toMatchObject({ method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8 });
    expect(t.payments[0]).toMatchObject({ store_payment_method_id: 6 });
    expect(t.movements.recordModuleCashMovement).not.toHaveBeenCalledWith(expect.objectContaining({ payment_method: 'cash' }));
    // The transfer rule still applies to the derived method: the account is required when the store has accounts.
    const noAccount = buildOnOrder();
    noAccount.bankAccounts.push({ id: 8, status: 'active', organization_id: 1, store_id: null, available_in_all_stores: true, store_assignments: [] });
    await expect(receiveOnOrder(noAccount.service, noAccount.tx, { method: 'cash', store_payment_method_id: 6 })).rejects.toBeDefined();
  });

  it('P2-4: a store payment method of another store, unknown, or disabled is rejected (SERVICE_DEPOSIT_014) and writes nothing', async () => {
    const wrongType = buildOnOrder();
    wrongType.paymentMethods.push({ id: 78, store_id: 3, type: 'cash', state: 'disabled' });
    expect((await errorOf(receiveOnOrder(wrongType.service, wrongType.tx, { method: 'cash', store_payment_method_id: 78 }))).errorCode).toBe('SERVICE_DEPOSIT_014');
    const foreign = buildOnOrder();
    foreign.paymentMethods.push({ id: 77, store_id: 99, type: 'cash' });
    expect((await errorOf(receiveOnOrder(foreign.service, foreign.tx, { store_payment_method_id: 77 }))).errorCode).toBe('SERVICE_DEPOSIT_014');
    const unknown = buildOnOrder();
    expect((await errorOf(receiveOnOrder(unknown.service, unknown.tx, { store_payment_method_id: 1234 }))).errorCode).toBe('SERVICE_DEPOSIT_014');
    expect(wrongType.rows).toHaveLength(0);
    expect(wrongType.payments).toHaveLength(0);
  });

  it('P2-4: no store method keeps working, and a replay of received money (skip_bank_account_check) is not re-validated', async () => {
    const plain = buildOnOrder();
    await receiveOnOrder(plain.service, plain.tx, { store_payment_method_id: null });
    expect(plain.rows).toHaveLength(1);
    const replay = buildOnOrder();
    await receiveOnOrder(replay.service, replay.tx, { method: 'cash', store_payment_method_id: 6, skip_bank_account_check: true });
    expect(replay.rows).toHaveLength(1);
  });

  it('P3-1: two deposits (cash then transfer) on the order, a partial refund: the payments left carry the method of the deposit left', async () => {
    const { service, tx, payments, rows, bankAccounts } = buildOnOrder();
    bankAccounts.push({ id: 8, status: 'active', organization_id: 1, store_id: null, available_in_all_stores: true, store_assignments: [] });
    // Both deposits are ledger-only first (booking of a POS sale), then the session account takes them in one move.
    tx.bookings.findFirst.mockResolvedValue({ order_id: 900, cart_item_id: 'cart-12' });
    await bookingDeposit(service, tx, { amount: 400000, request_id: 'dep-1' });
    await bookingDeposit(service, tx, { amount: 100000, method: 'bank_transfer', store_payment_method_id: 6, bank_account_id: 8, request_id: 'dep-2' });
    await service.moveToOrderInTx(tx, { store_id: 3, booking_id: 70, session_id: 11, order_id: 500, user_id: 42 });
    expect(payments.map((p) => [Number(p.amount), p.store_payment_method_id])).toEqual([[400000, 4], [100000, 6]]);

    // Partial refund of $100.000 (the newest deposit goes first on both sides).
    await service.refundInTx(tx, { store_id: 3, customer_id: 9, session_id: 11, booking_id: 70, amount: 100000, method: 'cash', request_id: 'ref-1', user_id: 42, skip_bank_account_check: true } as any);
    const live = payments.filter((p) => p.state === 'succeeded');
    expect(live.map((p) => [Number(p.amount), p.store_payment_method_id])).toEqual([[400000, 4]]);
    expect(rows.filter((r) => r.kind === 'received')).toHaveLength(2);
  });
});

it('QUI-1397: al recalcular los pagos de la orden, lo devuelto que el cliente sigue debiendo no se pierde', async () => {
  const { service, order, tx } = build({ orderGrand: 100000, walletBalance: 400000 });
  Object.assign(order, {
    payments: [{ id: 1, amount: new Prisma.Decimal(100000), withheld_amount: 0, state: 'partially_refunded' }],
    refunds: [{
      state: 'completed', amount: 20000, payment_id: 1, subtotal_refund: 0, tax_refund: 0, shipping_refund: 0,
      order_effect: 'owed', order_discount_amount: null, refund_items: [],
    }],
  });
  await (service as any).syncOrderPaidInTx(tx, 500);
  expect(tx.orders.update).toHaveBeenCalledWith(expect.objectContaining({
    data: expect.objectContaining({ total_paid: 80000, remaining_balance: 20000 }),
  }));
});
