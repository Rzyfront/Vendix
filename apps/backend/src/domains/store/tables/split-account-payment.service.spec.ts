import { Prisma } from '@prisma/client';
import { SplitAccountPaymentService } from './split-account-payment.service';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException, ErrorCodes } from 'src/common/errors';

/** Orchestration tests: real service, mocked infrastructure, no external charge. */
describe('SplitAccountPaymentService', () => {
  let service: SplitAccountPaymentService;
  let db: any;
  let gateway: any;
  let orderFlow: any;
  let events: any;
  let settings: any;
  let sessions: any;
  let tableSessions: any;
  let movementsService: any;
  let redis: any;
  let source: any;
  let accounts: any[];
  let payments: any[];
  let movements: any[];
  let methods: any[];
  let transactionOpen: boolean;
  const context = {
    store_id: 10,
    organization_id: 6,
    user_id: 15,
    is_super_admin: false,
    is_owner: true,
  };
  const makeRequest = (extra = {}) => ({
    amount: 100,
    store_payment_method_id: 1,
    idempotency_key: 'payment-key-001',
    ...extra,
  });
  const matches = (row: any, where: any): boolean =>
    Object.entries(where ?? {}).every(([key, value]: [string, any]) => {
      if (key === 'orders')
        return row.order_id === source.id && value.store_id === source.store_id;
      if (value && typeof value === 'object') {
        if ('in' in value) return value.in.includes(row[key]);
        if ('not' in value) return (row[key] ?? null) !== value.not;
      }
      return (row[key] ?? null) === value;
    });
  beforeEach(() => {
    transactionOpen = false;
    movements = [];
    source = {
      id: 100,
      store_id: 10,
      order_number: 'QA-F006',
      active_financial_split_id: 7,
      grand_total: '300.00',
      total_paid: '100.00',
      remaining_balance: '200.00',
      currency: 'COP',
      state: 'processing',
    };
    accounts = [11, 12].map((id) => ({
      id,
      store_id: 10,
      split_id: 7,
      role: 'payable',
      state: 'active',
      grand_total: '100.00',
      paid_snapshot: '0.00',
      customer_id: 8,
      subtotal_amount: '80.00',
      discount_amount: '0.00',
      tax_amount: '15.20',
      shipping_cost: '2.00',
      tip_amount: '2.80',
      split: { source_order_id: 100, state: 'active' },
      customer: {
        id: 8,
        first_name: 'QA',
        last_name: 'Payer',
        document_number: 'QA',
      },
      lines: [
        { taxes: [{ tax_type: 'iva', tax_rate: '0.19', tax_amount: '15.20' }] },
      ],
    }));
    methods = [
      'cash',
      'card',
      'bank_transfer',
      'wompi',
      'wallet',
      'cash_on_delivery',
      'voucher',
    ].map((type, index) => ({
      id: index + 1,
      store_id: 10,
      state: 'enabled',
      system_payment_method: {
        type,
        is_active: true,
        processing_mode:
          index < 3 ? 'DIRECT' : index === 5 ? 'ON_DELIVERY' : 'ONLINE',
      },
    }));
    payments = [
      {
        id: 1,
        order_id: 100,
        financial_account_id: null,
        amount: '100.00',
        state: 'succeeded',
      },
    ];
    db = {
      $queryRaw: jest.fn(async () => [{ id: 100 }]),
      $transaction: jest.fn(async (callback) => {
        transactionOpen = true;
        try {
          return await callback(db);
        } finally {
          transactionOpen = false;
        }
      }),
      orders: {
        findFirst: jest.fn(async ({ where }) =>
          matches(source, where) ? source : null,
        ),
        updateMany: jest.fn(async ({ data }) => {
          Object.assign(source, data);
          return { count: 1 };
        }),
      },
      order_financial_accounts: {
        findFirst: jest.fn(async ({ where }) =>
          accounts.find((a) => matches(a, where)),
        ),
      },
      store_payment_methods: {
        findFirst: jest.fn(async ({ where }) =>
          methods.find((m) => matches(m, where)),
        ),
      },
      payments: {
        findFirst: jest.fn(async ({ where, include }) => {
          const p = payments.find((p) => matches(p, where));
          return (
            p &&
            (include
              ? {
                  ...p,
                  store_payment_method: methods.find(
                    (m) => m.id === p.store_payment_method_id,
                  ),
                }
              : p)
          );
        }),
        findMany: jest.fn(async ({ where }) =>
          payments.filter((p) => matches(p, where)),
        ),
        create: jest.fn(async ({ data }) => {
          const p = {
            id: payments.length + 1,
            ...data,
            financial_effects_recorded_at: null,
          };
          payments.push(p);
          return p;
        }),
        updateMany: jest.fn(async ({ where, data }) => {
          const selected = payments.filter((p) => matches(p, where));
          selected.forEach((p) => Object.assign(p, data));
          return { count: selected.length };
        }),
      },
      users: { findFirst: jest.fn(async () => ({ id: 15 })) },
      cash_register_sessions: {
        findFirst: jest.fn(async ({ where }) => ({ id: where.id })),
      },
      cash_register_movements: {
        findFirst: jest.fn(async ({ where }) =>
          movements.find((m) => matches(m, where)),
        ),
        create: jest.fn(async ({ data }) => {
          const m = { id: movements.length + 1, ...data };
          movements.push(m);
          return m;
        }),
      },
      table_sessions: { findFirst: jest.fn(async () => null) },
    };
    gateway = {
      processReservedPayment: jest.fn(async (id) => {
        expect(transactionOpen).toBe(false);
        const payment = payments.find((p) => p.id === id);
        expect(payment.state).toBe('pending');
        payment.gateway_reference = `financial_10_${id}`;
        payment.gateway_response = {
          ...payment.gateway_response,
          nextAction: { type: 'redirect', url: 'https://example.test/pay' },
        };
        return { status: 'pending', success: false };
      }),
      resolveAndValidateBankAccount: jest.fn(async () => ({ id: 7 })),
    };
    events = {
      emitAsync: jest.fn(async () => {
        expect(transactionOpen).toBe(false);
      }),
    };
    settings = {
      getSettings: jest.fn(async () => ({
        pos: { cash_register: { enabled: false } },
      })),
    };
    sessions = {
      getActiveSession: jest.fn(async () => null),
      assertSessionForSales: jest.fn(async () => undefined),
    };
    // The real service creates the `sale` through `MovementsService` inside the
    // caller's transaction; the fake keeps that contract observable.
    movementsService = {
      recordSaleMovement: jest.fn(async (sessionId, data, tx) => {
        expect(transactionOpen).toBe(true);
        expect(tx).toBe(db);
        return tx.cash_register_movements.create({
          data: { session_id: sessionId, type: 'sale', ...data },
        });
      }),
    };
    // Projection runs OUTSIDE the money transaction (it opens its own and
    // emits its own SSE), so it must never receive the money tx.
    tableSessions = {
      projectOrderPaymentToTableSession: jest.fn(
        async (orderId, _paymentId, tx) => {
          expect(transactionOpen).toBe(false);
          expect(tx).toBeUndefined();
          expect(orderId).toBe(100);
          const session = await db.table_sessions.findFirst({
            where: { order_id: orderId, store_id: 10, closed_at: null },
          });
          return session ? { sessionId: session.id } : null;
        },
      ),
    };
    orderFlow = {
      settleFinancialSplitSource: jest.fn(async () => {
        expect(transactionOpen).toBe(false);
      }),
    };
    redis = { set: jest.fn(async () => 'OK'), eval: jest.fn(async () => 1) };
    jest.spyOn(RequestContextService, 'getContext').mockReturnValue(context);
    service = new SplitAccountPaymentService(
      db,
      gateway,
      { getSplit: jest.fn(async () => ({ source_order_id: 100 })) } as any,
      events,
      settings,
      sessions,
      tableSessions,
      redis,
      orderFlow,
      movementsService,
    );
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([1, 2, 3])(
    'collects manual method %s with canonical event and no gateway/stock/order status change',
    async (store_payment_method_id) => {
      const result = await service.pay(
        100,
        11,
        makeRequest({ store_payment_method_id }),
      );
      expect(result.payment.state).toBe('succeeded');
      expect(payments[1]).toMatchObject({
        order_id: 100,
        financial_account_id: 11,
        customer_id: 8,
      });
      expect(source.state).toBe('processing');
      expect(String(source.total_paid)).toBe('200');
      expect(String(source.remaining_balance)).toBe('100');
      expect(gateway.processReservedPayment).not.toHaveBeenCalled();
      expect(events.emitAsync).toHaveBeenCalledWith(
        'payment.received',
        expect.objectContaining({
          payment_id: 2,
          financial_account_id: 11,
          amount: 100,
          order_id: 100,
          customer: { id: 8, name: 'QA Payer', tax_id: 'QA' },
        }),
      );
      expect(
        tableSessions.projectOrderPaymentToTableSession,
      ).not.toHaveBeenCalled();
    },
  );

  it('reserves Wompi before provider and cannot manually confirm pending online payment', async () => {
    const result = await service.pay(
      100,
      11,
      makeRequest({
        store_payment_method_id: 4,
        wompi_payment_method: { type: 'NEQUI', phone_number: '3000000000' },
      }),
    );
    expect(result.payment).toMatchObject({
      state: 'pending',
      nextAction: { type: 'redirect' },
    });
    expect(gateway.processReservedPayment).toHaveBeenCalledTimes(1);
    expect(events.emitAsync).not.toHaveBeenCalled();
    await expect(service.confirm(100, 11, 2, {})).rejects.toThrow('proveedor');
    expect(payments[1].state).toBe('pending');
  });

  it('replay returns same payment, never another charge or duplicate cash/event', async () => {
    settings.getSettings.mockResolvedValue({
      pos: {
        cash_register: { enabled: true, require_session_for_sales: true },
      },
    });
    sessions.getActiveSession.mockResolvedValue({ id: 50 });
    const first = await service.pay(100, 11, makeRequest());
    sessions.getActiveSession.mockResolvedValue({ id: 90 });
    const replay = await service.pay(100, 11, makeRequest());
    expect(replay.payment.id).toBe(first.payment.id);
    expect(db.payments.create).toHaveBeenCalledTimes(1);
    expect(events.emitAsync).toHaveBeenCalledTimes(1);
    expect(movements).toHaveLength(1);
    expect(movements[0].session_id).toBe(50);
    expect(movements[0].payment_id).toBe(2);
  });

  it('locks the cash session before the order and rolls back if the session lock fails', async () => {
    settings.getSettings.mockResolvedValue({
      pos: { cash_register: { enabled: true, require_session_for_sales: true } },
    });
    sessions.getActiveSession.mockResolvedValue({ id: 50 });
    db.$queryRaw.mockResolvedValueOnce([]);

    await expect(service.pay(100, 11, makeRequest())).rejects.toThrow(
      'sesión de caja cambió',
    );

    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.$queryRaw.mock.calls[0][0].join('')).toContain(
      'cash_register_sessions',
    );
    expect(db.orders.findFirst).not.toHaveBeenCalled();
    expect(db.payments.create).not.toHaveBeenCalled();
    expect(movements).toHaveLength(0);
  });

  it('caja activa + track_non_cash_payments off: transferencia con sesión registra movimiento sale bank_transfer', async () => {
    settings.getSettings.mockResolvedValue({
      pos: {
        cash_register: {
          enabled: true,
          require_session_for_sales: false,
          track_non_cash_payments: false,
        },
      },
    });
    sessions.getActiveSession.mockResolvedValue({ id: 50 });
    await service.pay(
      100,
      11,
      makeRequest({
        store_payment_method_id: 3,
        payment_reference: 'TRF-1',
        idempotency_key: 'payment-key-transfer',
      }),
    );
    expect(sessions.assertSessionForSales).toHaveBeenCalled();
    expect(movements).toHaveLength(1);
    expect(movements[0]).toMatchObject({
      type: 'sale',
      session_id: 50,
      payment_method: 'bank_transfer',
    });
  });

  it('acepta datáfono (voucher) como cobro manual aunque su processing_mode sea ONLINE', async () => {
    settings.getSettings.mockResolvedValue({
      pos: {
        cash_register: {
          enabled: false,
          require_session_for_sales: false,
          track_non_cash_payments: false,
        },
      },
    });
    await service.pay(
      100,
      11,
      makeRequest({
        store_payment_method_id: 7,
        payment_reference: 'DAT-1',
        idempotency_key: 'payment-key-voucher',
      }),
    );
    expect(payments.some((p) => p.store_payment_method_id === 7)).toBe(true);
  });

  it('rejects same idempotency key with changed amount or reference', async () => {
    await service.pay(100, 11, makeRequest({ amount: 50 }));
    await expect(
      service.pay(100, 11, makeRequest({ amount: 40 })),
    ).rejects.toThrow('clave');
    await expect(
      service.pay(
        100,
        11,
        makeRequest({ amount: 50, payment_reference: 'other' }),
      ),
    ).rejects.toThrow('clave');
    expect(payments).toHaveLength(2);
  });

  it('budgets pending and authorized reservations; never reallocates another account capacity', async () => {
    payments.push({
      id: 2,
      order_id: 100,
      financial_account_id: 11,
      amount: '80.00',
      state: 'authorized',
    });
    await expect(
      service.pay(100, 11, makeRequest({ amount: 20.01 })),
    ).rejects.toThrow('saldo');
    await expect(
      service.pay(100, 12, makeRequest({ amount: 100.01 })),
    ).rejects.toThrow('saldo');
    expect(db.payments.create).not.toHaveBeenCalled();
  });

  it('also enforces root budget against money collected elsewhere', async () => {
    payments.push({
      id: 2,
      order_id: 100,
      financial_account_id: null,
      amount: '180.00',
      state: 'captured',
    });
    await expect(
      service.pay(100, 11, makeRequest({ amount: 21 })),
    ).rejects.toThrow('saldo');
  });

  it.each([0, -1, 0.001, NaN, Infinity])(
    'rejects invalid amount %s before reserving',
    async (amount) => {
      await expect(
        service.pay(100, 11, makeRequest({ amount })),
      ).rejects.toBeInstanceOf(VendixHttpException);
      expect(db.payments.create).not.toHaveBeenCalled();
    },
  );

  it('rejects foreign/retained account, insufficient cash, unsupported methods and required closed register', async () => {
    await expect(service.pay(100, 999, makeRequest())).rejects.toBeInstanceOf(
      VendixHttpException,
    );
    accounts[0].role = 'paid_original';
    await expect(service.pay(100, 11, makeRequest())).rejects.toThrow('abonos');
    accounts[0].role = 'payable';
    await expect(
      service.pay(100, 11, makeRequest({ amount_received: 90 })),
    ).rejects.toThrow('efectivo');
    await expect(
      service.pay(100, 11, makeRequest({ store_payment_method_id: 5 })),
    ).rejects.toThrow('integrado');
    await expect(
      service.pay(100, 11, makeRequest({ store_payment_method_id: 6 })),
    ).rejects.toThrow('integrado');
    settings.getSettings.mockResolvedValue({
      pos: {
        cash_register: { enabled: true, require_session_for_sales: true },
      },
    });
    // El gate migró al helper: la sesión ausente la reporta
    // `assertSessionForSales` con el código único de caja.
    sessions.assertSessionForSales.mockRejectedValueOnce(
      new VendixHttpException(ErrorCodes.CASH_SESSION_REQUIRED_001),
    );
    const gateError = await service
      .pay(100, 11, makeRequest())
      .catch((failure) => failure);
    expect(gateError).toBeInstanceOf(VendixHttpException);
    expect(gateError.errorCode).toBe('CASH_SESSION_REQUIRED_001');
    expect(db.payments.create).not.toHaveBeenCalled();
  });

  it('validates bank ownership before creating a payment', async () => {
    gateway.resolveAndValidateBankAccount.mockRejectedValue(
      new Error('foreign bank'),
    );
    await expect(
      service.pay(
        100,
        11,
        makeRequest({ store_payment_method_id: 3, bank_account_id: 999 }),
      ),
    ).rejects.toThrow('foreign bank');
    expect(db.payments.create).not.toHaveBeenCalled();
  });

  it('leaves uncertain provider result pending and replay does not repeat external request', async () => {
    gateway.processReservedPayment.mockImplementation(async (id) => {
      payments.find((p) => p.id === id).gateway_reference =
        `financial_10_${id}`;
      throw new Error('provider timeout');
    });
    const request = makeRequest({
      store_payment_method_id: 4,
      wompi_payment_method: { type: 'NEQUI', phone_number: '3000000000' },
    });
    await expect(service.pay(100, 11, request)).rejects.toThrow(
      'provider timeout',
    );
    expect(payments[1].state).toBe('pending');
    await service.pay(100, 11, request);
    expect(gateway.processReservedPayment).toHaveBeenCalledTimes(1);
    expect(events.emitAsync).not.toHaveBeenCalled();
  });

  it('resumes an undispatched pending reservation without duplicating its row', async () => {
    const request = makeRequest({
      store_payment_method_id: 4,
      wompi_payment_method: { type: 'NEQUI', phone_number: '3000000000' },
    });
    redis.set.mockResolvedValueOnce(null);
    await service.pay(100, 11, request);
    expect(gateway.processReservedPayment).not.toHaveBeenCalled();
    await service.pay(100, 11, request);
    expect(gateway.processReservedPayment).toHaveBeenCalledTimes(1);
    expect(payments).toHaveLength(2);
  });

  it('keeps Wompi idempotency stable across object-key order and rejects unrelated method fields', async () => {
    await service.pay(
      100,
      11,
      makeRequest({
        store_payment_method_id: 4,
        wompi_payment_method: { type: 'NEQUI', phone_number: '3000000000' },
      }),
    );
    await service.pay(
      100,
      11,
      makeRequest({
        store_payment_method_id: 4,
        wompi_payment_method: { phone_number: '3000000000', type: 'NEQUI' },
      }),
    );
    expect(payments).toHaveLength(2);
    expect(gateway.processReservedPayment).toHaveBeenCalledTimes(1);
    await expect(
      service.pay(
        100,
        12,
        makeRequest({
          store_payment_method_id: 4,
          idempotency_key: 'wompi-another',
          wompi_payment_method: {
            type: 'NEQUI',
            phone_number: '3000000000',
            token: 'tok_unused',
          },
        }),
      ),
    ).rejects.toThrow('campos');
  });

  it('keeps effects marker pending on event failure, retries post-commit without a new payment', async () => {
    events.emitAsync.mockRejectedValueOnce(new Error('accounting down'));
    // El dinero ya entró: el fallo de efectos no se propaga como error HTTP.
    await expect(service.pay(100, 11, makeRequest())).resolves.toBeDefined();
    expect(payments[1].state).toBe('succeeded');
    expect(payments[1].financial_effects_recorded_at).toBeNull();
    await service.reconcileReceivedForOrder(100);
    expect(payments[1].financial_effects_recorded_at).toBeInstanceOf(Date);
    expect(payments).toHaveLength(2);
    expect(gateway.processReservedPayment).not.toHaveBeenCalled();
    expect(redis.eval).toHaveBeenCalledTimes(2);
  });

  it('webhook reconciliation works without request user, preserving original actor', async () => {
    events.emitAsync.mockRejectedValueOnce(new Error('interrupted'));
    // El dinero ya entró: el fallo de efectos no se propaga como error HTTP.
    await expect(service.pay(100, 11, makeRequest())).resolves.toBeDefined();
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockReturnValue({ ...context, user_id: undefined });
    await service.reconcilePayment(2);
    expect(events.emitAsync).toHaveBeenLastCalledWith(
      'payment.received',
      expect.objectContaining({ user_id: 15 }),
    );
  });

  it('reconciliation only locks the source order and never creates a second movement', async () => {
    settings.getSettings.mockResolvedValue({
      pos: { cash_register: { enabled: true, require_session_for_sales: true } },
    });
    sessions.getActiveSession.mockResolvedValue({ id: 50 });
    events.emitAsync.mockRejectedValueOnce(new Error('retry reconciliation'));
    await service.pay(100, 11, makeRequest());
    expect(movements).toHaveLength(1);

    db.$queryRaw.mockClear();
    await service.reconcilePayment(2);

    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.$queryRaw.mock.calls[0][0].join('')).toContain('FROM orders');
    expect(movements).toHaveLength(1);
  });

  it('never attributes replay to a different organization actor', async () => {
    events.emitAsync.mockRejectedValueOnce(new Error('interrupted'));
    // El dinero ya entró: el fallo de efectos no se propaga como error HTTP.
    await expect(service.pay(100, 11, makeRequest())).resolves.toBeDefined();
    db.users.findFirst.mockResolvedValue(null);
    await expect(service.reconcilePayment(2)).rejects.toThrow('autorización');
    expect(payments[1].financial_effects_recorded_at).toBeNull();
  });

  it('marks table paid only when aggregate source is paid, without closing or stock', async () => {
    await service.pay(100, 11, makeRequest());
    db.table_sessions.findFirst.mockResolvedValue({ id: 3 });
    await service.pay(
      100,
      12,
      makeRequest({ idempotency_key: 'payment-key-002' }),
    );
    expect(tableSessions.projectOrderPaymentToTableSession).toHaveBeenCalledTimes(
      1,
    );
    expect(tableSessions.projectOrderPaymentToTableSession).toHaveBeenCalledWith(
      100,
      3,
    );
    expect(orderFlow.settleFinancialSplitSource).toHaveBeenCalledWith(100, 15);
    expect(String(source.remaining_balance)).toBe('0');
    expect(source.state).toBe('processing');
  });

  it('staff confirm delegates a fully paid split account to the same projection', async () => {
    await service.pay(100, 11, makeRequest());
    db.table_sessions.findFirst.mockResolvedValue({ id: 3 });
    payments.push({
      id: 3,
      order_id: 100,
      financial_account_id: 12,
      store_payment_method_id: 1,
      amount: '100.00',
      currency: 'COP',
      state: 'pending',
      gateway_response: {
        financial_request: { created_by_user_id: 15, authorized_store_id: 10 },
      },
      financial_effects_recorded_at: null,
    });

    await service.confirm(100, 12, 3, {});

    expect(payments[2].state).toBe('succeeded');
    expect(tableSessions.projectOrderPaymentToTableSession).toHaveBeenCalledWith(
      100,
      3,
    );
  });

  it('S01.3: si la proyección a mesa falla, el movimiento persiste, la orden se intenta promover y la respuesta avisa effects_pending', async () => {
    settings.getSettings.mockResolvedValue({
      pos: { cash_register: { enabled: true } },
    });
    sessions.getActiveSession.mockResolvedValue({ id: 50 });
    await service.pay(100, 11, makeRequest());
    tableSessions.projectOrderPaymentToTableSession.mockRejectedValueOnce(
      new VendixHttpException(
        ErrorCodes.POS_TABLE_SESSION_PROJECTION_FAILED_001,
      ),
    );
    const result: any = await service.pay(
      100,
      12,
      makeRequest({ idempotency_key: 'payment-key-002' }),
    );
    expect(result.effects_pending).toBe(true);
    expect(payments[2].state).toBe('succeeded');
    expect(payments[2].financial_effects_recorded_at).toBeNull();
    expect(movements.filter((m) => m.payment_id === 3)).toHaveLength(1);
    expect(orderFlow.settleFinancialSplitSource).toHaveBeenCalledWith(100, 15);
  });

  it('retries physical settlement failure without charging or duplicating the payment', async () => {
    await service.pay(100, 11, makeRequest());
    orderFlow.settleFinancialSplitSource.mockRejectedValueOnce(
      new Error('stock unavailable'),
    );
    const request = makeRequest({ idempotency_key: 'payment-key-002' });
    await expect(service.pay(100, 12, request)).resolves.toBeDefined();
    expect(payments[2].state).toBe('succeeded');
    expect(payments[2].financial_effects_recorded_at).toBeNull();
    await service.reconcileReceivedForOrder(100);
    expect(payments[2].financial_effects_recorded_at).toBeInstanceOf(Date);
    expect(payments).toHaveLength(3);
    expect(gateway.processReservedPayment).not.toHaveBeenCalled();
    expect(orderFlow.settleFinancialSplitSource).toHaveBeenCalledTimes(2);
  });

  it('maps simultaneous cross-source idempotency collision to canonical 409', async () => {
    db.$transaction.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('unique', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['financial_idempotency_key'] },
      }),
    );
    await expect(service.pay(100, 11, makeRequest())).rejects.toMatchObject({
      errorCode: 'SPLIT_IDEMPOTENCY_CONFLICT',
      status: 409,
    });
  });

  it('skips concurrent effects claim and never calls provider in reconciliation', async () => {
    redis.set.mockResolvedValue(null);
    await service.reconcileReceivedForOrder(100);
    await service.reconcilePayment(1);
    expect(events.emitAsync).not.toHaveBeenCalled();
    expect(gateway.processReservedPayment).not.toHaveBeenCalled();
  });

  describe('guard de stock al cobrar la última cuenta (mesa en draft)', () => {
    beforeEach(() => {
      source.state = 'draft';
      db.order_financial_accounts.findMany = jest.fn(async ({ where }) =>
        accounts.filter((a) => matches(a, where)),
      );
      orderFlow.assertSplitSourceSettleable = jest.fn(async () => undefined);
    });

    it('última cuenta abierta + faltante de stock: rechaza con INV_STOCK_INSUFFICIENT_LINES y no crea el pago', async () => {
      accounts[1].paid_snapshot = '100.00';
      orderFlow.assertSplitSourceSettleable.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.INV_STOCK_INSUFFICIENT_LINES),
      );
      await expect(service.pay(100, 11, makeRequest())).rejects.toMatchObject({
        errorCode: 'INV_STOCK_INSUFFICIENT_LINES',
      });
      expect(orderFlow.assertSplitSourceSettleable).toHaveBeenCalledWith(
        100,
        10,
        db,
      );
      expect(db.payments.create).not.toHaveBeenCalled();
    });

    it('cuenta intermedia (queda otra abierta sin pagar): no valida stock', async () => {
      await service.pay(100, 11, makeRequest());
      expect(orderFlow.assertSplitSourceSettleable).not.toHaveBeenCalled();
      expect(db.payments.create).toHaveBeenCalledTimes(1);
      // QUI-1284 — cobra quien está autenticado.
      expect(db.payments.create.mock.calls[0][0].data.collected_by_user_id).toBe(15);
    });

    it('si settle lanza dentro de reconcilePayment: no marca efectos ni emite payment.received, y pay resuelve', async () => {
      accounts[1].paid_snapshot = '100.00';
      payments[0].amount = '200.00'; // con este pago la fuente queda saldada
      orderFlow.settleFinancialSplitSource.mockRejectedValueOnce(
        new Error('stock unavailable'),
      );
      await expect(service.pay(100, 11, makeRequest())).resolves.toBeDefined();
      expect(payments[1].state).toBe('succeeded');
      expect(payments[1].financial_effects_recorded_at).toBeNull();
      expect(events.emitAsync).not.toHaveBeenCalled();
      expect(redis.eval).toHaveBeenCalledTimes(1);
    });
  });

  describe('B01/B28/S01.5: movimiento en la tx del pago y efectos fuera', () => {
    const cashEnabled = () =>
      settings.getSettings.mockResolvedValue({
        pos: { cash_register: { enabled: true } },
      });
    const pendingCash = (frozenSession: number | null = 50) => {
      payments.push({
        id: 2,
        order_id: 100,
        financial_account_id: 11,
        store_payment_method_id: 1,
        amount: '100.00',
        currency: 'COP',
        state: 'pending',
        gateway_response: {
          financial_request: {
            created_by_user_id: 15,
            authorized_store_id: 10,
            cash_session_id: frozenSession,
          },
        },
        financial_effects_recorded_at: null,
      });
    };

    it('crea el sale en la misma tx que pasa el pago a succeeded, con payment_id', async () => {
      cashEnabled();
      sessions.getActiveSession.mockResolvedValue({ id: 50 });
      await service.pay(100, 11, makeRequest());
      expect(movementsService.recordSaleMovement).toHaveBeenCalledTimes(1);
      expect(movementsService.recordSaleMovement).toHaveBeenCalledWith(
        50,
        expect.objectContaining({
          store_id: 10,
          user_id: 15,
          amount: 100,
          payment_method: 'cash',
          order_id: 100,
          payment_id: 2,
        }),
        db,
      );
      expect(payments[1].state).toBe('succeeded');
      expect(movements).toHaveLength(1);
    });

    it('bloquea la sesión de caja antes que la orden al confirmar', async () => {
      cashEnabled();
      pendingCash();
      sessions.getActiveSession.mockResolvedValue({ id: 50 });
      db.$queryRaw.mockClear();
      await service.confirm(100, 11, 2, {});
      expect(db.$queryRaw.mock.calls[0][0].join('')).toContain(
        'cash_register_sessions',
      );
      expect(db.$queryRaw.mock.calls[1][0].join('')).toContain('FROM orders');
    });

    it('sesión original cerrada entre la reserva y la confirmación: usa la sesión abierta actual, no la congelada', async () => {
      cashEnabled();
      pendingCash(50);
      sessions.getActiveSession.mockResolvedValue({ id: 60 });
      await service.confirm(100, 11, 2, {});
      expect(movements).toHaveLength(1);
      expect(movements[0]).toMatchObject({
        session_id: 60,
        payment_id: 2,
        type: 'sale',
      });
    });

    it('sin sesión abierta y caja habilitada: rechaza con CASH_SESSION_REQUIRED_001 y el pago sigue pendiente', async () => {
      cashEnabled();
      pendingCash();
      sessions.getActiveSession.mockResolvedValue(null);
      await expect(service.confirm(100, 11, 2, {})).rejects.toMatchObject({
        errorCode: 'CASH_SESSION_REQUIRED_001',
      });
      expect(payments[1].state).toBe('pending');
      expect(movements).toHaveLength(0);
    });

    it('QUI-1284: el pago pendiente queda cobrado por quien lo confirma', async () => {
      pendingCash();
      await service.confirm(100, 11, 2, {});
      expect(payments.find((p) => p.id === 2).collected_by_user_id).toBe(15);
    });

    it('caja deshabilitada: confirma sin movimiento ni sesión', async () => {
      pendingCash();
      await service.confirm(100, 11, 2, {});
      expect(payments[1].state).toBe('succeeded');
      expect(sessions.getActiveSession).not.toHaveBeenCalled();
      expect(movements).toHaveLength(0);
    });

    it('si el sale falla, el pago no queda succeeded (misma tx)', async () => {
      cashEnabled();
      pendingCash();
      sessions.getActiveSession.mockResolvedValue({ id: 50 });
      movementsService.recordSaleMovement.mockRejectedValueOnce(
        new Error('session closed under lock'),
      );
      db.$transaction.mockImplementationOnce(async (cb: any) => {
        const snapshot = payments.map((p) => ({ ...p }));
        try {
          return await cb(db);
        } catch (error) {
          payments.splice(0, payments.length, ...snapshot);
          throw error;
        }
      });
      await expect(service.confirm(100, 11, 2, {})).rejects.toThrow(
        'session closed under lock',
      );
      expect(payments[1].state).toBe('pending');
    });

    it('doble confirm secuencial: un solo movimiento', async () => {
      cashEnabled();
      pendingCash();
      sessions.getActiveSession.mockResolvedValue({ id: 50 });
      const first = await service.confirm(100, 11, 2, {});
      const second = await service.confirm(100, 11, 2, {});
      expect(movements).toHaveLength(1);
      // El segundo equipo no repite el ticket.
      expect(first).not.toHaveProperty('payment_confirmation_applied');
      expect(second).toMatchObject({ payment_confirmation_applied: false });
    });

    it('doble confirm concurrente: pierde el compare-and-set y no crea otro movimiento', async () => {
      cashEnabled();
      pendingCash();
      sessions.getActiveSession.mockResolvedValue({ id: 50 });
      await Promise.all([
        service.confirm(100, 11, 2, {}),
        service.confirm(100, 11, 2, {}),
      ]);
      expect(movements).toHaveLength(1);
    });

    it('error en settleFinancialSplitSource: el movimiento persiste, effects_pending y marcador nulo', async () => {
      cashEnabled();
      sessions.getActiveSession.mockResolvedValue({ id: 50 });
      payments[0].amount = '200.00';
      orderFlow.settleFinancialSplitSource.mockRejectedValueOnce(
        new Error('stock unavailable'),
      );
      const errorLog = jest
        .spyOn((service as any).logger, 'error')
        .mockImplementation(() => undefined);
      const result: any = await service.pay(100, 11, makeRequest());
      expect(result.effects_pending).toBe(true);
      expect(errorLog).toHaveBeenCalled();
      expect(movements).toHaveLength(1);
      expect(payments[1].state).toBe('succeeded');
      expect(payments[1].financial_effects_recorded_at).toBeNull();
    });

    it('tramo final con la mesa cerrada: proyección devuelve null y la orden se promueve igual', async () => {
      cashEnabled();
      sessions.getActiveSession.mockResolvedValue({ id: 50 });
      payments[0].amount = '200.00';
      db.table_sessions.findFirst.mockResolvedValue(null);
      const result: any = await service.pay(100, 11, makeRequest());
      expect(result.effects_pending).toBeUndefined();
      expect(movements).toHaveLength(1);
      expect(orderFlow.settleFinancialSplitSource).toHaveBeenCalledWith(
        100,
        15,
      );
      expect(payments[1].financial_effects_recorded_at).toBeInstanceOf(Date);
    });

    it('lock de efectos ocupado: no es silencioso, responde effects_pending', async () => {
      redis.set.mockResolvedValue(null);
      const result: any = await service.pay(100, 11, makeRequest());
      expect(result.effects_pending).toBe(true);
      expect(payments[1].state).toBe('succeeded');
    });

    it('respuesta normal no incluye effects_pending', async () => {
      const result: any = await service.pay(100, 11, makeRequest());
      expect(result).not.toHaveProperty('effects_pending');
    });
  });
});
