import { OrderFlowService } from './order-flow.service';
import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { PaymentError, PaymentErrorCodes } from '../../payments/utils/payment-errors';
import { RefundFlowService } from './services/refund-flow.service';

/**
 * QUI-1287 — abono a crédito con varios métodos. La base es un doble en memoria
 * con rollback real, para comprobar saldos y no solo llamadas.
 */
const CASH = 1;
const TRANSFER = 2;
const WOMPI = 3;
const WALLET = 4;
const CARD_OFF = 5;
const COD = 6;

const METHODS: Record<number, any> = {
  [CASH]: { id: CASH, state: 'enabled', system_payment_method: { type: 'cash', processing_mode: 'DIRECT', is_active: true } },
  [TRANSFER]: { id: TRANSFER, state: 'enabled', system_payment_method: { type: 'bank_transfer', processing_mode: 'DIRECT', is_active: true } },
  [WOMPI]: { id: WOMPI, state: 'enabled', system_payment_method: { type: 'wompi', processing_mode: 'ONLINE', is_active: true } },
  [WALLET]: { id: WALLET, state: 'enabled', system_payment_method: { type: 'wallet', processing_mode: 'DIRECT', is_active: true } },
  [CARD_OFF]: { id: CARD_OFF, state: 'disabled', system_payment_method: { type: 'card', processing_mode: 'DIRECT', is_active: true } },
  [COD]: { id: COD, state: 'enabled', system_payment_method: { type: 'cash_on_delivery', processing_mode: 'ON_DELIVERY', is_active: true } },
};

/** Los Decimal se guardan como número: `structuredClone` no los copia. */
const plain = (data: any) => Object.fromEntries(
  Object.entries(data).map(([key, value]) => [key, Prisma.Decimal.isDecimal(value) ? Number(value) : value]),
);

const NEQUI = { type: 'NEQUI', phone_number: '3001234567' };

function build(overrides: Record<string, unknown> = {}) {
  let db: any = {
    order: {
      id: 1,
      order_number: 'CR-1',
      state: 'processing',
      store_id: 4,
      customer_id: 44,
      currency: 'COP',
      payment_form: '2',
      credit_type: 'installments',
      grand_total: 100000,
      total_paid: 0,
      remaining_balance: 100000,
      service_session_id: null,
      stores: { organization_id: 9 },
      ...overrides,
    },
    payments: [] as any[],
    installments: [1, 2].map((n) => ({
      id: 10 + n,
      order_id: 1,
      installment_number: n,
      amount_paid: 0,
      remaining_balance: 50000,
      state: 'pending',
      due_date: new Date(`2027-0${n}-15`),
    })),
    receivables: [] as any[],
    arPayments: [] as any[],
    movements: [] as any[],
    wallet: { id: 70, balance: 30000 },
  };
  let nextId = 500;

  const matches = (row: any, where: any): boolean =>
    Object.entries(where ?? {}).every(([key, value]: [string, any]) =>
      value && typeof value === 'object' && 'in' in value
        ? value.in.includes(row[key])
        : row[key] === value,
    );
  const orderView = () => ({
    ...db.order,
    payments: db.payments.map((row: any) => ({ ...row })),
    order_installments: db.installments,
  });
  const prisma: any = {
    $queryRaw: jest.fn(async () => [{ id: 1, state: db.order.state }]),
    orders: {
      findFirst: jest.fn(async () => orderView()),
      update: jest.fn(async ({ data }: any) =>
        Object.assign(db.order, plain(data))),
    },
    store_payment_methods: {
      findFirst: jest.fn(async ({ where }: any) => METHODS[where.id] ?? null),
    },
    payments: {
      findFirst: jest.fn(async ({ where }: any) => db.payments.find((row: any) => matches(row, where)) ?? null),
      findMany: jest.fn(async ({ where }: any) => db.payments.filter((row: any) => matches(row, where))),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: ++nextId, transaction_id: null, ...data };
        db.payments.push(row);
        return { ...row };
      }),
      update: jest.fn(async ({ where, data }: any) => ({
        ...Object.assign(db.payments.find((row: any) => row.id === where.id), data),
      })),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const rows = db.payments.filter((row: any) => matches(row, where));
        rows.forEach((row: any) => Object.assign(row, data));
        return { count: rows.length };
      }),
    },
    order_events: { findMany: jest.fn(async () => []) },
    order_installments: {
      findFirst: jest.fn(async ({ where }: any) => db.installments.find((row: any) => matches(row, where)) ?? null),
      findMany: jest.fn(async ({ where, orderBy }: any) => {
        const rows = db.installments.filter((row: any) => matches(row, where));
        return orderBy?.installment_number === 'desc' ? rows.reverse() : rows;
      }),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(db.installments.find((row: any) => row.id === where.id), data)),
    },
    cash_register_movements: {
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(db.movements.find((row: any) => row.id === where.id), data)),
    },
    wallets: { findFirst: jest.fn(async () => ({ held_balance: 0, ...db.wallet })) },
    accounts_receivable: {
      findMany: jest.fn(async () => db.receivables.map((ar: any) => ({
        ...ar, ar_payments: db.arPayments.filter((row: any) => row.accounts_receivable_id === ar.id),
      }))),
      findFirst: jest.fn(async ({ where }: any) =>
        db.receivables.find((ar: any) => where.status.in.includes(ar.status)) ?? null),
      update: jest.fn(async ({ where, data }: any) =>
        Object.assign(db.receivables.find((ar: any) => ar.id === where.id), plain(data))),
    },
    ar_payments: {
      // Sin `payment_id` en el filtro se piden todas las filas de la cartera.
      findMany: jest.fn(async ({ where }: any) =>
        db.arPayments.filter((row: any) => (!('payment_id' in where) && !where.OR) || row.payment_id == null)),
      findFirst: jest.fn(async () => db.arPayments.find((row: any) => row.payment_id == null) ?? null),
      deleteMany: jest.fn(async ({ where }: any) => {
        const before = db.arPayments.length;
        db.arPayments = db.arPayments.filter((row: any) => !where.id.in.includes(row.id));
        return { count: before - db.arPayments.length };
      }),
    },
  };
  prisma.$transaction = jest.fn(async (fn: any) => {
    const snapshot = structuredClone(db);
    try {
      return await fn(prisma);
    } catch (error) {
      db = snapshot;
      throw error;
    }
  });

  const emitter: any = { emit: jest.fn() };
  const movements: any = {
    recordSaleMovement: jest.fn(async (_session: number, data: any) => {
      const row = { id: 900 + db.movements.length, ...data };
      db.movements.push(row);
      return row;
    }),
  };
  const gateway: any = {
    processReservedCreditPayment: jest.fn(async () => ({
      success: true,
      status: 'pending',
      transactionId: 'w-1',
      gatewayResponse: { id: 'w-1', status: 'PENDING' },
      nextAction: { type: 'await' },
    })),
    resolveAndValidateBankAccount: jest.fn(async (id: number) => ({ id })),
  };
  const wallet: any = {
    debitInTransaction: jest.fn(async (_tx: any, _id: number, amount: number) => {
      const { BadRequestException } = jest.requireActual('@nestjs/common');
      if (amount > db.wallet.balance) throw new BadRequestException('Insufficient wallet balance.');
      db.wallet.balance -= amount;
      return { transaction: { id: 321 }, balance_after: db.wallet.balance };
    }),
  };
  const service = new OrderFlowService(
    prisma,
    emitter,
    { getSettings: jest.fn(async () => ({ pos: { cash_register: { enabled: true } } })) } as any,
    { assertSessionForSales: jest.fn(), getActiveSession: jest.fn(async () => ({ id: 77 })) } as any,
    movements,
    {} as any, {} as any, {} as any, {} as any,
  );
  (service as any).paymentGatewayService = gateway;
  (service as any).walletBalanceService = wallet;
  jest.spyOn(service as any, 'hasPendingKitchenItems').mockResolvedValue(false);
  const project = jest.spyOn(service as any, 'projectPaidOrderToTable').mockResolvedValue(undefined);
  const finish = jest.spyOn(service as any, 'updateOrderState').mockResolvedValue({ id: 1, state: 'finished' });

  const refunds: any = {
    recordCancellationPendingRefunds: jest.fn(async (_tx: any, _order: any, legs: any[]) => legs.map((leg) => ({ leg }))),
    completeCancellationNonCashRefunds: jest.fn(async () => undefined),
    recordCancellationCashRefund: jest.fn(async () => ({ refund: { id: 801 }, breakdown: {} })),
    completeCancellationCashRefund: jest.fn(async () => undefined),
    emitCancellationCashRefund: jest.fn(async () => undefined),
  };
  const run = <T>(fn: () => Promise<T>) =>
    RequestContextService.runIsolated(
      { store_id: 4, organization_id: 9, user_id: 33, roles: ['cashier'] } as any,
      fn,
    ) as Promise<T>;
  return {
    service, prisma, emitter, movements, gateway, wallet, project, finish,
    db: () => db,
    /** «Anular pago» real; solo se omiten sus guardas de caja, factura y anticipo. */
    voidPayments: (): Promise<any> => {
      const flow = service as any;
      jest.spyOn(flow, 'getOrder').mockImplementation(async () => {
        const order = orderView();
        order.payments.forEach((row: any) => { row.store_payment_method = METHODS[row.store_payment_method_id]; });
        return order;
      });
      jest.spyOn(flow, 'assertNoIssuedSalesInvoiceForPaymentCancel').mockResolvedValue(undefined);
      jest.spyOn(flow, 'assertCashSessionForCashOut').mockResolvedValue(undefined);
      jest.spyOn(flow, 'recordPaymentCompensationInTx').mockResolvedValue(undefined);
      return run(() => service.cancelPayment(1, { reason: 'Efectivo mal digitado' } as any, 'owner'));
    },
    /**
     * `createRefund` real en efectivo; la calculadora se simula (tiene su spec).
     * `method: 'original_payment'` lo reparte entre los pagos de la venta.
     */
    refundSale: (amount: number, full = false, method = 'cash'): Promise<any> => {
      prisma.refunds = {
        create: jest.fn(async ({ data }: any) => ({ id: 800, ...data })),
        findFirst: jest.fn(async () => ({ id: 800 })),
        update: jest.fn(async ({ data }: any) => ({ id: 800, ...data, refund_items: [] })),
      };
      prisma.ar_payments ??= { findFirst: jest.fn(async () => null) };
      prisma.stores = { findUnique: jest.fn(async () => ({ default_location_id: 5, organization_id: 9 })) };
      prisma.inventory_locations = { findFirst: jest.fn(async () => ({ id: 5 })) };
      prisma.order_items ??= {};
      prisma.order_items.findMany = jest.fn(async () => []);
      prisma.cash_register_movements.groupBy = jest.fn(async () => []);
      prisma.orders.findFirst.mockImplementation(async () => {
        const order = orderView();
        return {
          ...order, stores: { id: 4, organization_id: 9 }, order_items: [], refunds: [],
          payments: order.payments.map((row: any) => ({ ...row, store_payment_method: METHODS[row.store_payment_method_id] })),
        };
      });
      const calculation = {
        items: [], subtotal_refund: amount, tax_refund: 0, shipping_refund: 0, tip_refund: amount,
        total_refund: amount, is_full_refund: full, returns_whole_payment: full,
      };
      const refundFlow = new RefundFlowService(
        prisma, emitter, { calculate: jest.fn(async () => ({ ...calculation })) } as any,
        {} as any, {} as any, { assertSessionForSales: jest.fn() } as any,
        { recordRefundCashMovementDurable: jest.fn(), resolveSaleActor: jest.fn() } as any,
        {} as any, {} as any, {} as any, {} as any, gateway, {} as any,
      );
      return run(() => refundFlow.createRefund(1, {
        items: [], include_shipping: false, refund_method: method, reason: 'Devolvió un producto',
      } as any));
    },
    /** `cancelOrder` real: el pago recibido se devuelve y pasa a `cancelled`. */
    cancelSale: (): Promise<any> => {
      const flow = service as any;
      const withMethod = (row: any) => ({ ...row, store_payment_method: METHODS[row.store_payment_method_id] });
      jest.spyOn(flow, 'getOrder').mockImplementation(async () => {
        const order = orderView();
        return { ...order, grand_total: new Prisma.Decimal(order.grand_total), payments: order.payments.map(withMethod), order_items: [] };
      });
      const empty = () => ({ findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), updateMany: jest.fn(async () => ({ count: 0 })) });
      for (const model of ['order_items', 'kitchen_ticket_items', 'kitchen_tickets', 'accounts_receivable', 'ar_payments', 'invoices', 'table_sessions', 'order_promotions', 'refunds']) {
        prisma[model] ??= empty();
      }
      prisma.order_installments.updateMany = jest.fn(async ({ where, data }: any) => {
        const rows = db.installments.filter((row: any) => matches(row, where));
        rows.forEach((row: any) => Object.assign(row, data));
        return { count: rows.length };
      });
      prisma.orders.updateMany = jest.fn(async ({ where, data }: any) => {
        if (!where.state.in.includes(db.order.state)) return { count: 0 };
        Object.assign(db.order, data);
        return { count: 1 };
      });
      // Solo quedan pagos en línea recibidos: la consulta de efectivo no trae nada.
      const findPayments = prisma.payments.findMany.getMockImplementation();
      prisma.payments.findMany.mockImplementation(async (args: any) => {
        if (args.where.OR) return db.payments.filter((row: any) => args.where.id.in.includes(row.id)).map(withMethod);
        return args.where.store_payment_method ? [] : findPayments(args);
      });
      jest.spyOn(flow, 'assertCashSessionForCashOut').mockResolvedValue(undefined);
      jest.spyOn(flow, 'registerCancelCashOut').mockResolvedValue(undefined);
      jest.spyOn(flow, 'resolveCancelCashReversal').mockImplementation(async (order: any) => {
        const cash = order.payments.filter((p: any) => p.state === 'succeeded' && p.store_payment_method_id === CASH);
        if (cash.length === 0) return null;
        return {
          paymentIds: cash.map((p: any) => p.id),
          amount: new Prisma.Decimal(cash.reduce((sum: number, p: any) => sum + p.amount, 0)),
          withheld: new Prisma.Decimal(0),
        };
      });
      flow.stockLevelManager = { releaseReservationsByReference: jest.fn() };
      emitter.emitAsync = jest.fn(async () => []);
      flow.refundFlowService = refunds;
      return run(() => service.cancelOrder(1, { reason: 'El cliente desistió' } as any));
    },
    /** `reactivateOrder` real, sin productos que reservar. */
    reactivate: (): Promise<any> => {
      prisma.lodging_folios = { findFirst: jest.fn(async () => null) };
      prisma.orders.findFirst.mockImplementation(async () => ({ ...orderView(), order_items: [] }));
      finish.mockImplementation(async (_id: number, state: string) => Object.assign(db.order, { state }));
      return run(() => service.reactivateOrder(1, { reason: 'El cliente volvió' } as any));
    },
    refunds,
    forgive: (installmentId: number): Promise<any> => run(() => service.forgiveInstallment(1, installmentId)),
    /** Cartera al día con los pagos de la orden, como la deja `registerPayment`. */
    openReceivable: (manual = 0, original = 100000) => {
      const rows = [
        ...db.payments.filter((p: any) => p.state === 'succeeded')
          .map((p: any, i: number) => ({ id: 300 + i, payment_id: p.id, amount: p.amount })),
        ...(manual > 0 ? [{ id: 399, payment_id: null, amount: manual }] : []),
      ].map((row) => ({ ...row, accounts_receivable_id: 90, payment_date: new Date('2026-12-20') }));
      const paid = rows.reduce((sum, row) => sum + row.amount, 0);
      db.arPayments = rows;
      db.receivables = [{
        id: 90, original_amount: original, paid_amount: paid, cancelled_amount: 0,
        balance: original - paid, status: paid > 0 ? 'partial' : 'open',
      }];
    },
    pay: (dto: any): Promise<any> => run(() => service.registerCreditPayment(1, dto)),
    settle: (status: string, paymentId: number, response: any = {}): Promise<any> =>
      run(() => service.settleOnlineCreditPayment({
        paymentId, orderId: 1, storeId: 4, status: status as any, gatewayResponse: response,
      })),
    events: (name: string) => emitter.emit.mock.calls.filter((c: any[]) => c[0] === name).map((c: any[]) => c[1]),
  };
}

const combined = (payments: any[], extra: Record<string, unknown> = {}) => ({
  store_payment_method_id: payments[0].store_payment_method_id,
  payment_type: 'direct',
  payments,
  ...extra,
});
const leg = (store_payment_method_id: number, amount: number, extra = {}) => ({ store_payment_method_id, amount, ...extra });
const codeOf = (error: any) => error?.errorCode;

describe('Abono a crédito con varios métodos (QUI-1287)', () => {
  it('registra cada método por su monto, baja el saldo por el total y abona la cuota elegida', async () => {
    const h = build();
    const result = await h.pay(combined(
      [leg(CASH, 20000, { amount_received: 50000 }), leg(TRANSFER, 15000, { bank_account_id: 8 })],
      { installment_id: 12 },
    ));

    expect(h.db().payments.map((p: any) => [p.store_payment_method_id, p.amount, p.state])).toEqual([
      [CASH, 20000, 'succeeded'],
      [TRANSFER, 15000, 'succeeded'],
    ]);
    expect(h.db().order).toMatchObject({ total_paid: 35000, remaining_balance: 65000 });
    expect(h.db().installments.map((i: any) => i.remaining_balance)).toEqual([50000, 15000]);
    expect(result.payment).toMatchObject({ amount: 35000, change: 30000 });
    // Caja y asientos por tramo, cada uno ligado a su pago.
    expect(h.db().movements.map((m: any) => [m.payment_method, m.amount, m.payment_id])).toEqual([
      ['cash', 20000, 501],
      ['bank_transfer', 15000, 502],
    ]);
    expect(h.events('installment_payment.received')).toEqual([
      expect.objectContaining({ payment_id: 501, amount: 20000, store_payment_method_id: CASH }),
      expect.objectContaining({ payment_id: 502, amount: 15000, store_payment_method_id: TRANSFER, bank_account_id: 8 }),
    ]);
    expect(h.finish).not.toHaveBeenCalled();
  });

  it('la orden que devuelve no trae las llaves de la pasarela, ni cifradas (QUI-1405)', async () => {
    const h = build();
    await h.pay(combined([leg(CASH, 20000)]));
    const [response] = h.prisma.orders.findFirst.mock.calls.at(-1);
    expect(response.include.payments.include.store_payment_method.omit).toEqual({ custom_config: true });
  });

  it('si un método falla no queda registrado ninguno', async () => {
    const h = build();
    const error = await h.pay(combined([leg(CASH, 20000), leg(WALLET, 30001)])).catch((e) => e);
    expect(codeOf(error)).toBe('PAY_MULTI_TENDER_WALLET_INSUFFICIENT');
    expect(h.db().payments).toEqual([]);
    expect(h.db().movements).toEqual([]);
    expect(h.db().order.remaining_balance).toBe(100000);
    expect(h.emitter.emit).not.toHaveBeenCalled();
  });

  it('un abono combinado marca un solo aviso al cliente, por el total', async () => {
    const h = build();
    await h.pay(combined([leg(CASH, 20000), leg(TRANSFER, 15000)]));
    expect(h.events('installment_payment.received').map((e: any) => e.customer_notice_amount)).toEqual([35000, null]);
    await h.pay({ store_payment_method_id: CASH, amount: 5000 });
    expect(h.events('installment_payment.received')[2]).not.toHaveProperty('customer_notice_amount');
  });

  it('un abono de un solo método respeta la cuenta bancaria elegida', async () => {
    const h = build();
    await h.pay({ store_payment_method_id: TRANSFER, amount: 15000, bank_account_id: 8 });
    expect(h.gateway.resolveAndValidateBankAccount).toHaveBeenCalledWith(8, 4, expect.anything());
    expect(h.db().payments[0].bank_account_id).toBe(8);
    expect(h.events('installment_payment.received')[0]).toMatchObject({ amount: 15000, bank_account_id: 8 });
  });

  it.each([
    ['solo', { store_payment_method_id: COD, amount: 1000 }],
    ['combinado', combined([leg(CASH, 1000), leg(COD, 1000)])],
  ])('rechaza Contra entrega en un abono (%s) con un mensaje claro', async (_name, dto) => {
    const h = build();
    const error = await h.pay(dto).catch((e) => e);
    expect(codeOf(error)).toBe('PAY_MULTI_TENDER_METHOD_NOT_ALLOWED');
    expect(error.message).toContain('«Contra entrega» no sirve para abonar');
    expect(h.db().payments).toEqual([]);
    expect(h.db().order.remaining_balance).toBe(100000);
  });

  it('la Wallet se debita en la misma transacción y no deja movimiento de caja', async () => {
    const h = build();
    await h.pay(combined([leg(CASH, 10000), leg(WALLET, 30000)]));
    expect(h.db().wallet.balance).toBe(0);
    expect(h.db().payments[1]).toMatchObject({ state: 'succeeded', transaction_id: 'wallet_321' });
    expect(h.db().movements).toHaveLength(1);
    expect(h.db().order.remaining_balance).toBe(60000);
  });

  describe('con un anticipo retenido, que sale de la misma Wallet', () => {
    const withDeposit = () => {
      const h = build({ service_session_id: 77 });
      h.prisma.service_budgets = { findFirst: jest.fn(async () => ({ amount: 100000, currency: 'COP', is_system: true })) };
      jest.spyOn(h.service as any, 'previewServiceSessionHeldDeposit').mockResolvedValue(20000);
      const apply = jest.spyOn(h.service as any, 'applyServiceSessionHeldDeposit').mockImplementation(async () => {
        h.db().wallet.balance -= 20000;
        h.db().order.remaining_balance -= 20000;
        h.db().order.total_paid += 20000;
        return 20000;
      });
      return { h, apply };
    };

    it('si la Wallet no cubre el anticipo y el abono, se rechaza sin aplicar el anticipo', async () => {
      const { h, apply } = withDeposit();
      // Wallet 30.000 − anticipo 20.000 = 10.000 libres.
      const error = await h.pay(combined([leg(CASH, 5000), leg(WALLET, 10001)])).catch((e) => e);
      expect(codeOf(error)).toBe('PAY_MULTI_TENDER_WALLET_INSUFFICIENT');
      expect(apply).not.toHaveBeenCalled();
      expect(h.db().wallet.balance).toBe(30000);
      expect(h.db().order.remaining_balance).toBe(100000);
      expect(h.db().payments).toEqual([]);
    });

    it('si alcanza justo, aplica el anticipo y registra el abono', async () => {
      const { h, apply } = withDeposit();
      await h.pay(combined([leg(CASH, 5000), leg(WALLET, 10000)]));
      expect(apply).toHaveBeenCalledTimes(1);
      expect(h.db().wallet.balance).toBe(0);
      expect(h.db().order.remaining_balance).toBe(65000);
    });

    it('sin Wallet activa se rechaza sin aplicar el anticipo; sin tramo Wallet no se exige', async () => {
      const { h, apply } = withDeposit();
      h.prisma.wallets.findFirst.mockResolvedValue(null);
      const error = await h.pay(combined([leg(CASH, 5000), leg(WALLET, 1000)])).catch((e) => e);
      expect(error.message).toContain('no tiene una Wallet activa');
      expect(apply).not.toHaveBeenCalled();
      await h.pay(combined([leg(CASH, 5000), leg(TRANSFER, 1000)]));
      expect(apply).toHaveBeenCalledTimes(1);
    });
  });

  it('rechaza con un mensaje claro una suma mayor al saldo, sin guardar nada', async () => {
    const h = build();
    const error = await h.pay(combined([leg(CASH, 60000), leg(TRANSFER, 40000.01)])).catch((e) => e);
    expect(codeOf(error)).toBe('PAY_CREDIT_EXCEEDS_BALANCE');
    expect(error.message).toContain('supera el saldo pendiente');
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
  });

  it.each([
    ['dos tramos en efectivo', [leg(CASH, 1000), leg(CASH, 1000)], 'PAY_MULTI_TENDER_MULTIPLE_CASH'],
    ['efectivo recibido insuficiente', [leg(CASH, 1000, { amount_received: 500 }), leg(TRANSFER, 1000)], 'PAY_MULTI_TENDER_CASH_INSUFFICIENT'],
    ['método desactivado', [leg(CASH, 1000), leg(CARD_OFF, 1000)], 'PAY_MULTI_TENDER_METHOD_NOT_ALLOWED'],
    ['pago en línea sin medio elegido', [leg(CASH, 1000), leg(WOMPI, 1000)], 'PAY_MULTI_TENDER_METHOD_NOT_ALLOWED'],
  ])('rechaza %s', async (_name, payments, code) => {
    const h = build();
    expect(codeOf(await h.pay(combined(payments)).catch((e) => e))).toBe(code);
    expect(h.db().payments).toEqual([]);
  });

  it('una cuota ya condonada no recibe el abono: pasa a la siguiente', async () => {
    const h = build();
    Object.assign(h.db().installments[0], { state: 'forgiven', remaining_balance: 0 });
    await h.pay(combined([leg(CASH, 5000), leg(TRANSFER, 5000)], { installment_id: 11 }));
    expect(h.db().installments[0].state).toBe('forgiven');
    expect(h.db().installments[1].remaining_balance).toBe(40000);
  });

  it('al saldar todo cierra la venta; si aún no se puede cerrar, el abono igual queda', async () => {
    const paid = build();
    const result = await paid.pay(combined([leg(CASH, 40000), leg(TRANSFER, 60000)]));
    expect(result.finished).toBe(true);
    expect(paid.events('credit.completed')).toHaveLength(1);
    expect(paid.project).toHaveBeenCalledTimes(1);

    const draft = build({ state: 'pending_payment' });
    jest.spyOn(draft.service as any, 'validateTransition').mockImplementation(() => {
      throw new Error('Invalid state transition');
    });
    const kept = await draft.pay(combined([leg(CASH, 40000), leg(TRANSFER, 60000)]));
    expect(kept).toMatchObject({ payment_recorded: true, finished: false });
    expect(kept.finish_blocked_reason).toBeTruthy();
  });

  it('al saldar una venta ya finalizada no dice que falta la entrega', async () => {
    const h = build({ state: 'finished' });
    const result = await h.pay(combined([leg(CASH, 40000), leg(TRANSFER, 60000)]));
    expect(result).toMatchObject({ payment_recorded: true, finished: true });
    expect(result).not.toHaveProperty('finish_blocked_reason');
    expect(h.finish).not.toHaveBeenCalled();
  });

  describe('doble clic', () => {
    const dto = combined([leg(CASH, 20000), leg(TRANSFER, 10000)], { idempotency_key: 'k-1' });

    it('el segundo envío devuelve el mismo abono sin cobrar otra vez', async () => {
      const h = build();
      await h.pay(dto);
      const again = await h.pay(dto);
      expect(again.idempotent_replay).toBe(true);
      expect(again.payments).toHaveLength(2);
      expect(again.payment.amount).toBe(30000);
      expect(h.db().payments).toHaveLength(2);
      expect(h.db().order.remaining_balance).toBe(70000);
      expect(h.events('installment_payment.received')).toHaveLength(2);
    });

    it('dos envíos a la vez: el que pierde el turno deshace lo suyo', async () => {
      const h = build();
      await h.pay(dto);
      // El segundo leyó la orden antes de que el primero guardara.
      h.prisma.orders.findFirst.mockImplementationOnce(async () => ({
        ...h.db().order, remaining_balance: 100000, payments: [], order_installments: [],
      }));
      const again = await h.pay(dto);
      expect(again.idempotent_replay).toBe(true);
      expect(h.db().payments).toHaveLength(2);
      expect(h.db().movements).toHaveLength(2);
      expect(h.db().order.remaining_balance).toBe(70000);
    });

    it('la misma clave con otros montos se rechaza', async () => {
      const h = build();
      await h.pay(dto);
      const error = await h.pay({ ...dto, payments: [leg(CASH, 1), leg(TRANSFER, 2)] }).catch((e) => e);
      expect(codeOf(error)).toBe('PAY_CREDIT_IDEMPOTENCY_CONFLICT');
    });
  });

  describe('tramo en línea', () => {
    const dto = combined([leg(CASH, 20000), leg(WOMPI, 30000)], {
      wompi_payment_method: NEQUI,
      installment_id: 12,
    });

    it('queda pendiente y solo lo inmediato baja el saldo', async () => {
      const h = build();
      const result = await h.pay(dto);
      expect(h.db().order.remaining_balance).toBe(80000);
      expect(h.db().payments[1]).toMatchObject({ state: 'pending', gateway_reference: 'vendix_4_1_502' });
      expect(h.db().payments[1].gateway_response.payment_type).toBe('online');
      expect(result.online_payment).toMatchObject({ payment_id: 502, state: 'pending', next_action: { type: 'await' } });
      expect(h.events('installment_payment.received')).toHaveLength(1);
      expect(h.db().movements).toHaveLength(1);
    });

    it('aprobado: baja saldo y cuota una sola vez aunque Wompi avise dos veces', async () => {
      const h = build();
      await h.pay(dto);
      await h.settle('succeeded', 502, { transaction: { id: 'w-1' } });
      const repeated = await h.settle('succeeded', 502, { transaction: { id: 'w-1' } });
      expect(repeated.transitioned).toBe(false);
      expect(h.db().order).toMatchObject({ total_paid: 50000, remaining_balance: 50000 });
      expect(h.db().installments.map((i: any) => i.remaining_balance)).toEqual([50000, 0]);
      expect(h.events('installment_payment.received')).toHaveLength(2);
      expect(h.events('installment_payment.received')[1]).toMatchObject({ payment_id: 502, amount: 30000, user_id: 33 });
    });

    it('fallido: conserva el efectivo, no toca el saldo ni la venta y libera el cupo', async () => {
      const h = build();
      await h.pay(dto);
      await h.settle('failed', 502, { transaction: { status_message: 'Fondos insuficientes' } });
      expect(h.db().payments.map((p: any) => p.state)).toEqual(['succeeded', 'failed']);
      expect(h.db().order).toMatchObject({ state: 'processing', remaining_balance: 80000 });
      expect(h.events('payment.failed')).toEqual([expect.objectContaining({ payment_id: 502, reason: 'Fondos insuficientes' })]);
      await expect(h.pay(combined([leg(CASH, 50000), leg(TRANSFER, 30000)]))).resolves.toMatchObject({ finished: true });
    });

    it('PSE sin página del banco: nunca ofrece la dirección de retorno', async () => {
      const h = build();
      const back = 'https://tienda.example/admin/orders/1';
      h.gateway.processReservedCreditPayment.mockResolvedValue({
        success: true, status: 'pending', transactionId: 'w-1',
        nextAction: { type: 'redirect', url: back },
        gatewayResponse: {
          id: 'w-1', status: 'PENDING', payment_method_type: 'PSE', redirect_url: back,
          payment_method: { type: 'PSE', extra: {} },
        },
      });
      const result = await h.pay(dto);
      expect(result.online_payment.next_action).toEqual({
        type: 'await', url: null, qr_image: null, preparing: true,
      });
    });

    it('descartado: libera el cupo sin avisar un rechazo; si luego se paga, se aplica', async () => {
      const h = build();
      await h.pay(dto);
      await h.settle('failed', 502, { source: 'manual_discard', discarded_by_user_id: 33 });
      expect(h.db().payments[1].state).toBe('failed');
      expect(h.events('payment.failed')).toEqual([]);
      await h.pay({ store_payment_method_id: CASH, amount: 60000 });
      const late = await h.settle('succeeded', 502);
      expect(late.reconciliationRequired).toBe(true);
      expect(h.db().order.remaining_balance).toBe(0);
      expect(h.events('credit.online_payment_unapplied')).toEqual([
        expect.objectContaining({ payment_id: 502, amount: 30000, unapplied_amount: 10000 }),
      ]);
    });

    it.each([
      ['vencido', { source: 'credit_online_expired' }, true],
      ['rechazado', { transaction: { status_message: 'Fondos insuficientes' } }, undefined],
    ])('%s: el aviso distingue un vencimiento de un rechazo', async (_name, response, expired) => {
      const h = build();
      await h.pay(dto);
      await h.settle('failed', 502, response);
      expect(h.events('payment.failed')).toHaveLength(1);
      expect(h.events('payment.failed')[0].expired).toBe(expired);
    });

    it('un 4xx de Wompi sin texto no muestra el error técnico al cajero', async () => {
      const h = build();
      h.gateway.processReservedCreditPayment.mockResolvedValue({
        status: 'failed', message: 'Wompi API error: 422', gatewayResponse: { statusCode: 422 },
      });
      const result = await h.pay(dto);
      expect(result.online_payment.message).toContain('Wompi no aceptó el pago');
    });

    it('vencido y luego aprobado: el dinero igual se aplica', async () => {
      const h = build();
      await h.pay(dto);
      await h.settle('failed', 502);
      await h.settle('succeeded', 502);
      expect(h.db().order.remaining_balance).toBe(50000);
    });

    it('lo pendiente cuenta: otro abono no puede pasar del saldo disponible', async () => {
      const h = build();
      await h.pay(dto);
      const over = await h.pay({ store_payment_method_id: CASH, amount: 50001 }).catch((e) => e);
      expect(codeOf(over)).toBe('PAY_CREDIT_EXCEEDS_BALANCE');
      expect(over.message).toContain('por confirmar');
      // Sin monto, el abono toma lo disponible y no todo el saldo.
      const rest = await h.pay({ store_payment_method_id: CASH });
      expect(rest.payment.amount).toBe(50000);
      expect(rest.finished).toBe(false);
      await h.settle('succeeded', 502);
      expect(h.db().order.remaining_balance).toBe(0);
      expect(h.finish).toHaveBeenCalledTimes(1);
    });

    it('si el saldo bajó por otra vía, aplica lo que cabe y deja el resto por conciliar', async () => {
      const h = build();
      await h.pay(dto);
      Object.assign(h.db().order, { total_paid: 90000, remaining_balance: 10000 });
      const result = await h.settle('succeeded', 502);
      expect(result.reconciliationRequired).toBe(true);
      expect(h.db().order).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
      expect(h.db().payments[1].gateway_response).toMatchObject({ reconciliation_required: true, applied_amount: 10000 });
      expect(h.events('installment_payment.received')[1].amount).toBe(10000);
    });

    it('anulado y pagado después: baja la deuda una sola vez aunque Wompi repita el aviso', async () => {
      const h = build();
      await h.pay(dto);
      await h.voidPayments();
      expect(h.db().payments.map((p: any) => p.state)).toEqual(['cancelled', 'cancelled']);
      expect(h.db().order.remaining_balance).toBe(100000);

      const late = await h.settle('succeeded', 502, { transaction: { id: 'w-1' } });
      const repeated = await h.settle('succeeded', 502, { transaction: { id: 'w-1' } });
      expect(late).toMatchObject({ transitioned: true, reconciliationRequired: false });
      expect(repeated.transitioned).toBe(false);
      expect(h.db().order).toMatchObject({ total_paid: 30000, remaining_balance: 70000 });
      expect(h.db().payments[1]).toMatchObject({ state: 'succeeded', gateway_response: { applied_amount: 30000 } });
      expect(h.events('installment_payment.received').filter((e: any) => e.payment_id === 502)).toHaveLength(1);
      expect(h.events('credit.online_payment_unapplied')).toEqual([]);
    });

    it.each([
      ['sin saldo queda completo por conciliar', 100000, 0],
      ['con menos saldo aplica solo lo que alcanza', 90000, 10000],
    ])('anulado y pagado después, %s, y avisa una sola vez', async (_name, cash, applied) => {
      const h = build();
      await h.pay(dto);
      await h.voidPayments();
      await h.pay({ store_payment_method_id: CASH, amount: cash });
      const late = await h.settle('succeeded', 502);
      await h.settle('succeeded', 502);
      expect(late.reconciliationRequired).toBe(true);
      expect(h.db().order).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
      expect(h.db().payments[1].gateway_response).toMatchObject({ reconciliation_required: true, applied_amount: applied });
      expect(h.events('credit.online_payment_unapplied')).toEqual([
        expect.objectContaining({ payment_id: 502, unapplied_amount: 30000 - applied }),
      ]);
    });

    it.each([
      ['descartado', (h: any) => h.settle('failed', 502, { source: 'manual_discard' }), 0, 30000],
      ['anulado', (h: any) => h.voidPayments(), 0, 30000],
      ['anulado, con sobrante por conciliar', (h: any) => h.voidPayments(), 90000, 10000],
    ])('%s, pagado después y venta cancelada: Wompi repite «aprobado» y nada cambia', async (_name, drop, otherPaid, applied) => {
      const h = build();
      await h.pay({ store_payment_method_id: WOMPI, amount: 30000, wompi_payment_method: NEQUI });
      const online = () => h.db().payments.find((p: any) => p.id === 501);
      const approve = () => h.settle('succeeded', 501, { transaction: { id: 'w-1', status: 'APPROVED' } });
      await drop({ ...h, settle: (status: string, _id: number, response: any) => h.settle(status, 501, response) });
      expect(online().paid_at ?? null).toBeNull();
      // Lo abonado por Cuentas por cobrar baja el saldo sin dejar un pago en la orden.
      Object.assign(h.db().order, { total_paid: otherPaid, remaining_balance: 100000 - otherPaid });

      await approve();
      expect(online()).toMatchObject({ state: 'succeeded', gateway_response: { applied_amount: applied } });
      // Con fecha de pago, la revisión automática deja de consultarlo.
      expect(online().paid_at).toBeInstanceOf(Date);

      await h.cancelSale();
      expect(h.db().order.state).toBe('cancelled');
      expect(online().state).toBe('cancelled');
      // Solo se devuelve lo que entró a la venta; el sobrante es saldo a favor.
      expect(h.refunds.recordCancellationPendingRefunds.mock.calls[0][2]).toEqual([
        expect.objectContaining({ payment_id: 501, amount: new Prisma.Decimal(applied) }),
      ]);

      const before = structuredClone(h.db());
      h.emitter.emit.mockClear();
      const repeated = [await approve(), await approve()];
      expect(repeated).toEqual([
        { transitioned: false, state: 'cancelled', reconciliationRequired: false },
        { transitioned: false, state: 'cancelled', reconciliationRequired: false },
      ]);
      expect(h.db()).toEqual(before);
      expect(h.emitter.emit).not.toHaveBeenCalled();
      expect(h.refunds.recordCancellationPendingRefunds).toHaveBeenCalledTimes(1);
    });

    it.each(['cancelled', 'refunded', 'partially_refunded'])('un pago ya aprobado y devuelto (%s) no revive', async (state) => {
      const h = build();
      await h.pay(dto);
      await h.settle('succeeded', 502);
      Object.assign(h.db().payments[1], { state });
      await expect(h.settle('succeeded', 502)).resolves.toMatchObject({ transitioned: false, state });
      expect(h.db().payments[1].gateway_response.applied_amount).toBe(30000);
      expect(h.events('credit.online_payment_unapplied')).toEqual([]);
    });

    it('QUI-1311: aprobado cuando la orden ya no tiene ítems: guarda el dinero y no la cierra', async () => {
      const h = build();
      await h.pay(combined([leg(CASH, 50000), leg(WOMPI, 50000)], { wompi_payment_method: NEQUI }));
      h.db().order.order_items = [{ cancelled_at: new Date(), quantity: 1, refunded_qty: 0 }];
      await h.settle('succeeded', 502);
      expect(h.db().order).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
      expect(h.finish).not.toHaveBeenCalled();
      expect(h.project).not.toHaveBeenCalled();
    });

    it('venta cancelada mientras tanto: registra el dinero sin reabrir el crédito', async () => {
      const h = build();
      await h.pay(dto);
      h.db().order.state = 'cancelled';
      await h.settle('succeeded', 502);
      expect(h.db().order.remaining_balance).toBe(80000);
      expect(h.db().payments[1].gateway_response.reconciliation_required).toBe(true);
    });

    it.each([
      ['Wompi lo rechaza al instante', { status: 'failed', transactionId: 'w-1', gatewayResponse: { id: 'w-1', status: 'DECLINED' } }, 'failed'],
      ['datos inválidos (4xx)', { status: 'failed', gatewayResponse: { statusCode: 422 } }, 'failed'],
      ['sin respuesta de Wompi', { status: 'failed', gatewayResponse: new Error('fetch failed') }, 'pending'],
      ['error de Wompi (5xx)', { status: 'failed', gatewayResponse: { statusCode: 503 } }, 'pending'],
      ['aprobado al instante', { status: 'succeeded', transactionId: 'w-1', gatewayResponse: { id: 'w-1' } }, 'succeeded'],
    ])('%s', async (_name, response, state) => {
      const h = build();
      h.gateway.processReservedCreditPayment.mockResolvedValue(response);
      const result = await h.pay(dto);
      expect(result.online_payment.state).toBe(state);
      expect(h.db().payments.map((p: any) => p.state)).toEqual(['succeeded', state]);
      expect(h.db().order.remaining_balance).toBe(state === 'succeeded' ? 50000 : 80000);
    });

    it('si la tienda no tiene Wompi bien configurado, el efectivo queda y lo en línea falla', async () => {
      const h = build();
      h.gateway.processReservedCreditPayment.mockRejectedValue(
        new PaymentError(PaymentErrorCodes.PROCESSOR_ERROR, 'Wompi no está configurado para esta tienda'),
      );
      const result = await h.pay(dto);
      expect(result).toMatchObject({ payment_recorded: true, online_payment: { state: 'failed' } });
      expect(h.db().order.remaining_balance).toBe(80000);
    });

    it('un abono solo en línea no registra dinero hasta que se confirme', async () => {
      const h = build();
      const result = await h.pay({ store_payment_method_id: WOMPI, amount: 100000, wompi_payment_method: NEQUI });
      expect(result).toMatchObject({ payment_recorded: false, finished: false });
      expect(h.db().order.remaining_balance).toBe(100000);
      expect(h.finish).not.toHaveBeenCalled();
    });
  });

  describe('«Anular pago» de un abono', () => {
    const cartera = (h: any) => h.db().receivables[0];
    const cuotas = (h: any) => h.db().installments.map((i: any) => [i.amount_paid, i.remaining_balance, i.state]);

    it('devuelve el saldo a la orden, a las cuotas y a la cartera, una sola vez', async () => {
      const h = build({ state: 'delivered' });
      await h.pay(combined([leg(CASH, 50000), leg(TRANSFER, 20000)], { installment_id: 12 }));
      h.openReceivable();
      expect(cuotas(h)).toEqual([[20000, 30000, 'partial'], [50000, 0, 'paid']]);

      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid: 0, remaining_balance: 100000 });
      expect(cuotas(h)).toEqual([[0, 50000, 'pending'], [0, 50000, 'pending']]);
      expect(h.db().installments.map((i: any) => i.paid_at)).toEqual([null, null]);
      expect(cartera(h)).toMatchObject({
        paid_amount: 0, balance: 100000, status: 'open', last_payment_date: null, due_date: new Date('2027-01-15'),
      });
      expect(h.db().arPayments).toEqual([]);
      expect(h.events('payment.voided').map((e: any) => [e.payment_id, e.amount])).toEqual([[501, 50000], [502, 20000]]);

      const before = structuredClone(h.db());
      await expect(h.voidPayments()).rejects.toThrow('No active payment');
      expect(h.db()).toEqual(before);
      expect(h.events('payment.voided')).toHaveLength(2);
    });

    it('conserva lo abonado por Cuentas por cobrar', async () => {
      const h = build({ state: 'delivered' });
      await h.pay({ store_payment_method_id: CASH, amount: 40000 });
      Object.assign(h.db().order, { total_paid: 60000, remaining_balance: 40000 });
      Object.assign(h.db().installments[0], { amount_paid: 50000, remaining_balance: 0, state: 'paid' });
      Object.assign(h.db().installments[1], { amount_paid: 10000, remaining_balance: 40000, state: 'partial' });
      h.openReceivable(20000);

      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid: 20000, remaining_balance: 80000 });
      expect(cuotas(h)).toEqual([[20000, 30000, 'partial'], [0, 50000, 'pending']]);
      expect(cartera(h)).toMatchObject({ paid_amount: 20000, balance: 80000, status: 'partial' });
      expect(h.db().arPayments.map((row: any) => row.id)).toEqual([399]);
    });

    it('después de un reembolso parcial, orden, cuotas y cartera quedan debiendo lo mismo', async () => {
      const h = build({ state: 'delivered' });
      await h.pay(combined([leg(CASH, 40000), leg(TRANSFER, 60000)]));
      h.openReceivable();
      expect(h.db().order.remaining_balance).toBe(0);
      // Reembolso de 30.000 sobre el efectivo: ese pago ya no se puede anular.
      h.db().payments[0].state = 'partially_refunded';
      h.db().order.state = 'delivered';

      await h.voidPayments();
      expect(h.db().payments.map((p: any) => p.state)).toEqual(['partially_refunded', 'cancelled']);
      expect(h.db().order).toMatchObject({ total_paid: 40000, remaining_balance: 60000 });
      expect(cuotas(h)).toEqual([[40000, 10000, 'partial'], [0, 50000, 'pending']]);
      expect(cartera(h)).toMatchObject({ paid_amount: 40000, balance: 60000, status: 'partial' });
      expect(h.events('payment.voided').map((e: any) => [e.payment_id, e.amount])).toEqual([[502, 60000]]);
    });

    it.each([[true], [false]])('QUI-1397: lo devuelto que el cliente volvió a deber no cuenta como abonado (en cartera: %s)', async (mirrored) => {
      const h = build({ state: 'delivered' });
      await h.pay({ store_payment_method_id: CASH, amount: 50000 });
      await h.pay({ store_payment_method_id: TRANSFER, amount: 10000 });
      h.openReceivable();
      // Del primer abono se devolvieron 20.000 que «lo sigue debiendo»: pagado 40.000, debe 60.000.
      Object.assign(h.db().payments[0], {
        state: 'partially_refunded', gateway_response: { given_back_amount: 20000 },
      });
      Object.assign(h.db().order, { total_paid: 40000, remaining_balance: 60000, state: 'delivered' });
      Object.assign(h.db().installments[0], { amount_paid: 40000, remaining_balance: 10000, state: 'partial' });
      Object.assign(h.db().installments[1], { amount_paid: 0, remaining_balance: 50000, state: 'pending' });
      Object.assign(cartera(h), { paid_amount: 40000, balance: 60000, status: 'partial' });
      if (!mirrored) h.db().arPayments.shift();

      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid: 30000, remaining_balance: 70000 });
      expect(cuotas(h)).toEqual([[30000, 20000, 'partial'], [0, 50000, 'pending']]);
      expect(cartera(h)).toMatchObject({ paid_amount: 30000, balance: 70000 });
    });

    it('un pago con reembolso parcial que no está en la cartera sigue contando en la orden', async () => {
      const h = build({ state: 'delivered' });
      h.db().installments.forEach((i: any) => { i.remaining_balance = 40000; });
      // 20.000 de inicial, sin espejo en cartera, con reembolso parcial; luego un abono de 40.000.
      await h.pay({ store_payment_method_id: CASH, amount: 20000 });
      h.db().installments.forEach((i: any) => Object.assign(i, { amount_paid: 0, remaining_balance: 40000, state: 'pending' }));
      await h.pay({ store_payment_method_id: TRANSFER, amount: 40000 });
      h.openReceivable();
      h.db().arPayments.shift();
      Object.assign(h.db().receivables[0], { original_amount: 80000, paid_amount: 40000, balance: 40000 });
      h.db().payments[0].state = 'partially_refunded';

      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid: 20000, remaining_balance: 80000 });
      expect(cuotas(h)).toEqual([[0, 40000, 'pending'], [0, 40000, 'pending']]);
      expect(cartera(h)).toMatchObject({ paid_amount: 0, balance: 80000, status: 'open' });
    });

    it.each([
      ['processing', 0, 100000],
      ['completed', 0, 100000],
      ['failed', 40000, 60000],
    ])('en una venta reactivada, un abono de Cartera con devolución %s deja %d abonado', async (state, total_paid, remaining_balance) => {
      const h = build({ state: 'delivered' });
      Object.assign(h.db().order, { total_paid: 40000, remaining_balance: 60000 });
      await h.pay({ store_payment_method_id: CASH, amount: 30000 });
      h.openReceivable(40000);
      h.db().arPayments.find((row: any) => row.id === 399).refunds = { state };

      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid, remaining_balance });
    });

    it('en una venta reactivada, un pago devuelto al cancelar tampoco cuenta aunque siga en la cartera', async () => {
      const h = build({ state: 'delivered' });
      await h.pay({ store_payment_method_id: CASH, amount: 40000 });
      await h.pay({ store_payment_method_id: TRANSFER, amount: 30000 });
      h.openReceivable();
      h.db().payments[0].state = 'cancelled';

      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid: 0, remaining_balance: 100000 });
    });

    it('la cuota inicial anulada vuelve a la orden y a la cartera; las cuotas no cambian', async () => {
      const h = build({ state: 'delivered' });
      // Venta de 100.000: 20.000 de inicial (no está en ninguna cuota) y dos cuotas de 40.000.
      h.db().installments.forEach((i: any) => { i.remaining_balance = 40000; });
      await h.pay({ store_payment_method_id: CASH, amount: 20000 });
      h.db().installments.forEach((i: any) => Object.assign(i, { amount_paid: 0, remaining_balance: 40000, state: 'pending' }));
      h.openReceivable();

      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid: 0, remaining_balance: 100000 });
      expect(cuotas(h)).toEqual([[0, 40000, 'pending'], [0, 40000, 'pending']]);
      expect(cartera(h)).toMatchObject({ paid_amount: 0, balance: 100000, status: 'open' });
    });

    it('con intereses y una cuota condonada vuelve a la deuda vigente, no al total de la venta', async () => {
      const h = build({ state: 'delivered', remaining_balance: 110000 });
      Object.assign(h.db().installments[0], { remaining_balance: 60000 });
      await h.pay({ store_payment_method_id: CASH, amount: 25000 });
      h.openReceivable(0, 110000);
      await h.forgive(12);
      expect(h.db().order.remaining_balance).toBe(35000);
      expect(cartera(h)).toMatchObject({ paid_amount: 25000, cancelled_amount: 50000, balance: 35000 });

      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid: 0, remaining_balance: 60000 });
      expect(cuotas(h)).toEqual([[0, 60000, 'pending'], [0, 0, 'forgiven']]);
      expect(cartera(h)).toMatchObject({ paid_amount: 0, cancelled_amount: 50000, balance: 60000 });
    });
  });

  describe('anular un cobro cuando otro ya tiene devolución parcial, de contado', () => {
    /** 100.000 = 60.000 en efectivo (con devolución parcial) + 40.000 por transferencia. */
    const cashSale = (overrides: Record<string, unknown> = {}) => {
      const h = build({ state: 'delivered', payment_form: '1', total_paid: 100000, remaining_balance: 0, ...overrides });
      h.db().payments.push(
        { id: 501, store_payment_method_id: CASH, amount: 60000, state: 'partially_refunded' },
        { id: 502, store_payment_method_id: TRANSFER, amount: 40000, state: 'succeeded' },
      );
      h.prisma.refunds = { findMany: jest.fn(async () => []) };
      return h;
    };

    it('la orden solo vuelve a deber el cobro anulado', async () => {
      const h = cashSale();
      await h.voidPayments();
      expect(h.db().payments.map((p: any) => p.state)).toEqual(['partially_refunded', 'cancelled']);
      expect(h.db().order).toMatchObject({ total_paid: 60000, remaining_balance: 40000 });
    });

    it('con un abono de Cuentas por cobrar suma los dos', async () => {
      const h = cashSale({ total_paid: 110000, grand_total: 110000 });
      h.openReceivable(10000);
      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid: 70000, remaining_balance: 40000 });
    });

    it('lo devuelto por un producto sin entregar ya bajó el total: no paga el resto', async () => {
      // Se devolvieron 10.000 de un producto sin entregar: el total bajó a 90.000.
      const h = cashSale({ state: 'processing', grand_total: 90000 });
      h.prisma.refunds.findMany.mockResolvedValue([{
        state: 'completed', amount: 10000,
        refund_items: [{ refund_amount: 10000, tax_amount: 0, order_items: { cancelled_at: new Date() } }],
      }]);
      await h.voidPayments();
      // Quedan 50.000 en caja y 90.000 en productos.
      expect(h.db().order).toMatchObject({ state: 'created', total_paid: 50000, remaining_balance: 40000 });
    });

    it('sin otro cobro vigente vuelve a deber todo, como siempre', async () => {
      const h = cashSale();
      h.db().payments.shift();
      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid: 0, remaining_balance: 100000 });
    });
  });

  it('QUI-1360: el recaudo en ruta que espera a Wompi solo cobra lo que quedó debiendo', async () => {
    const h = build({ state: 'shipped' });
    await h.pay({ store_payment_method_id: WOMPI, amount: 70000, wompi_payment_method: NEQUI });
    let approved = false;
    h.prisma.$queryRaw.mockImplementation(async () => {
      if (!approved) {
        approved = true;
        await h.settle('succeeded', 501);
      }
      return [{ id: 1, state: h.db().order.state }];
    });
    h.prisma.orders.updateMany = jest.fn(async ({ data }: any) => {
      Object.assign(h.db().order, data);
      return { count: 1 };
    });
    h.prisma.dispatch_notes = { findFirst: jest.fn(async () => ({ order_id: 1 })) };
    const collect = () => h.service.applyDispatchCodPayment({
      storeId: 4, dispatchNoteId: 60, stopId: 7, amount: 100000, correlationKey: 'route-stop-7',
    });
    await collect();
    expect(approved).toBe(true);
    expect(h.db().order).toMatchObject({ total_paid: 100000, remaining_balance: 0 });
    expect(h.db().payments.map((p: any) => p.amount)).toEqual([70000, 30000]);
    expect(h.db().installments.map((i: any) => i.remaining_balance)).toEqual([0, 0]);

    // El mismo recaudo repetido no cobra otra vez.
    await collect();
    expect(h.db().payments).toHaveLength(2);
    expect(h.db().order.total_paid).toBe(100000);
  });

  describe('QUI-1361: abono sobre una venta cerrada', () => {
    it.each(['cancelled', 'refunded'])('en %s se rechaza sin aplicar el anticipo ni mover la caja', async (state) => {
      const h = build({ state, service_session_id: null });
      const before = structuredClone(h.db());
      expect(codeOf(await h.pay({ store_payment_method_id: CASH, amount: 40000 }).catch((e: any) => e)))
        .toBe('ORD_CREDIT_CLOSED_001');
      expect(h.db()).toEqual(before);
      expect(h.prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each(['cancelled', 'refunded'])('si pasa a %s mientras se cobra, deshace el abono y su movimiento de caja', async (state) => {
      const h = build();
      // La otra persona termina justo antes de que este cobro tome el bloqueo.
      h.prisma.$queryRaw.mockImplementation(async () => {
        h.db().order.state = state;
        return [{ id: 1, state }];
      });
      expect(codeOf(await h.pay(combined([leg(CASH, 20000), leg(TRANSFER, 10000)])).catch((e: any) => e)))
        .toBe('ORD_CREDIT_CLOSED_001');
      expect(h.movements.recordSaleMovement).toHaveBeenCalled();
      expect(h.db().payments).toEqual([]);
      expect(h.db().movements).toEqual([]);
      expect(h.db().order.remaining_balance).toBe(100000);
      expect(h.events('payment.received')).toEqual([]);
    });

    it('reintentar un abono que ya quedó, con la venta cancelada después, no cobra otra vez', async () => {
      const h = build();
      const dto = { store_payment_method_id: TRANSFER, amount: 40000, idempotency_key: 'a-1' };
      await h.pay(dto);
      h.db().order.state = 'cancelled';
      expect(await h.pay(dto)).toMatchObject({ idempotent_replay: true });
      expect(h.db().payments).toHaveLength(1);
    });
  });

  describe('condonar una cuota', () => {
    it('un pago en línea que entra mientras espera el bloqueo conserva su rebaja', async () => {
      const h = build({ state: 'delivered' });
      await h.pay({ store_payment_method_id: WOMPI, amount: 30000, wompi_payment_method: NEQUI });
      h.openReceivable();
      let approved = false;
      h.prisma.$queryRaw.mockImplementation(async () => {
        if (!approved) {
          approved = true;
          await h.settle('succeeded', 501);
        }
        return [{ id: 1, state: h.db().order.state }];
      });
      await h.forgive(12);
      expect(approved).toBe(true);
      // 100.000 − 30.000 de Wompi − 50.000 condonados.
      expect(h.db().order).toMatchObject({ total_paid: 30000, remaining_balance: 20000 });
      expect(h.db().installments.map((i: any) => [i.remaining_balance, i.state])).toEqual([[20000, 'partial'], [0, 'forgiven']]);
    });

    it('si el pago simultáneo ya saldó la cuota, no condona nada', async () => {
      const h = build({ state: 'delivered' });
      h.prisma.$queryRaw.mockImplementation(async () => {
        Object.assign(h.db().installments[0], { amount_paid: 50000, remaining_balance: 0, state: 'paid' });
        Object.assign(h.db().order, { total_paid: 50000, remaining_balance: 50000 });
        return [{ id: 1, state: 'delivered' }];
      });
      expect(codeOf(await h.forgive(11).catch((e) => e))).toBe('ORD_STATUS_001');
      expect(h.prisma.orders.update).not.toHaveBeenCalled();
      expect(h.prisma.order_installments.update).not.toHaveBeenCalled();
    });

    it.each([
      ['condonar', (h: ReturnType<typeof build>) => h.forgive(12)],
      ['abonar', (h: ReturnType<typeof build>) => h.pay({ store_payment_method_id: CASH, amount: 1000 })],
    ])('QUI-1311: %s mientras se cancela el último ítem: se rechaza con la orden bloqueada', async (_name, act) => {
      const h = build({ state: 'delivered' });
      h.openReceivable();
      h.prisma.$queryRaw.mockImplementation(async () => {
        h.db().order.order_items = [{ cancelled_at: new Date(), quantity: 1, refunded_qty: 0 }];
        return [{ id: 1, state: 'delivered' }];
      });
      expect(codeOf(await act(h).catch((e) => e))).toBe('ORD_EMPTIED_NO_ITEMS_001');
      expect(h.db().order).toMatchObject({ total_paid: 0, remaining_balance: 100000 });
      expect(h.db().payments).toEqual([]);
      expect(h.prisma.order_installments.update).not.toHaveBeenCalled();
    });

    it('condonar todo deja la cartera en cero y cierra la orden', async () => {
      const h = build({ state: 'delivered' });
      h.openReceivable();
      await h.forgive(11);
      expect(h.finish).not.toHaveBeenCalled();
      await h.forgive(12);
      expect(h.db().order.remaining_balance).toBe(0);
      expect(h.db().receivables[0]).toMatchObject({ cancelled_amount: 100000, balance: 0, status: 'cancelled' });
      expect(h.finish).toHaveBeenCalledWith(1, 'finished', expect.anything());
      expect(codeOf(await h.forgive(12).catch((e) => e))).toBe('ORD_STATUS_001');
    });

    it('en una venta ya finalizada también se puede condonar la última cuota', async () => {
      const h = build({ state: 'finished', remaining_balance: 50000 });
      Object.assign(h.db().installments[0], { amount_paid: 50000, remaining_balance: 0, state: 'paid' });
      await h.forgive(12);
      expect(h.db().order.remaining_balance).toBe(0);
      expect(h.finish).not.toHaveBeenCalled();
    });
  });

  it('QUI-1361: cancelar la venta a crédito avisa a contabilidad una vez, después de los reembolsos', async () => {
    const h = build();
    await h.pay({ store_payment_method_id: WOMPI, amount: 30000, wompi_payment_method: NEQUI });
    await h.settle('succeeded', 501);
    let refunded = false;
    h.refunds.completeCancellationNonCashRefunds.mockImplementation(async () => {
      expect(h.events('credit_sale.voided')).toHaveLength(0);
      refunded = true;
    });
    await h.cancelSale();
    expect(refunded).toBe(true);
    expect(h.events('credit_sale.voided')).toEqual([
      { order_id: 1, order_number: 'CR-1', organization_id: 9, store_id: 4, user_id: 33 },
    ]);
  });

  describe('QUI-1361: reactivar un crédito cancelado', () => {
    const cartera = (h: any) => h.db().receivables[0];
    const cuotas = (h: any) => h.db().installments.map((i: any) => [i.amount_paid, i.remaining_balance, i.state]);
    const legsOf = (h: any, call: number) => h.refunds.recordCancellationPendingRefunds.mock.calls[call]?.[2] ?? [];
    /** Venta de 119.000 en dos cuotas de 59.500, con un abono de 40.000. */
    const sale = async (via: 'cartera' | 'orden') => {
      const h = build({ grand_total: 119000, remaining_balance: 119000 });
      h.db().installments.forEach((i: any) => Object.assign(i, { amount: 59500, remaining_balance: 59500 }));
      if (via === 'orden') {
        await h.pay({ store_payment_method_id: TRANSFER, amount: 40000 });
        h.openReceivable(0, 119000);
      } else {
        Object.assign(h.db().order, { total_paid: 40000, remaining_balance: 79000 });
        Object.assign(h.db().installments[0], { amount_paid: 40000, remaining_balance: 19500, state: 'partial' });
        h.openReceivable(40000, 119000);
      }
      return h;
    };
    /** Cancela y deja el abono de Cartera con su reembolso, como en la base. */
    const cancel = async (h: any) => {
      await h.cancelSale();
      for (const call of h.refunds.recordCancellationPendingRefunds.mock.calls) {
        for (const leg of call[2]) {
          const row = h.db().arPayments.find((abono: any) => abono.id === leg.ar_payment_id);
          if (row) row.refunds = { state: 'completed' };
        }
      }
    };

    it.each(['cartera', 'orden'] as const)(
      'con 40.000 devueltos (abono desde %s): orden, cuotas y Cartera deben 79.000, una sola vez',
      async (via) => {
        const h = await sale(via);
        await cancel(h);
        expect(cartera(h)).toMatchObject({ balance: 0, cancelled_amount: 79000, status: 'cancelled' });
        expect(cuotas(h)).toEqual([[40000, 0, 'cancelled'], [0, 0, 'cancelled']]);

        await h.reactivate();
        expect(h.db().order).toMatchObject({ state: 'processing', total_paid: 0, remaining_balance: 79000 });
        expect(cartera(h)).toMatchObject({
          original_amount: 119000, paid_amount: 40000, cancelled_amount: 0, balance: 79000,
          status: 'partial', cancelled_at: null, cancellation_reason: null, due_date: new Date('2027-01-15'),
        });
        expect(cuotas(h)).toEqual([[40000, 19500, 'partial'], [0, 59500, 'pending']]);
        expect(h.events('credit_sale.reactivated')).toHaveLength(1);

        // Doble clic: el segundo no suma otra vez.
        const before = structuredClone(h.db());
        expect(codeOf(await h.reactivate().catch((e: any) => e))).toBe('ORD_STATUS_001');
        expect(h.db()).toEqual(before);
      },
    );

    it.each(['cartera', 'orden'] as const)(
      'volver a cancelar no devuelve otra vez el abono (desde %s) y Cartera queda en cero',
      async (via) => {
        const h = await sale(via);
        await cancel(h);
        expect(legsOf(h, 0)).toHaveLength(1);
        await h.reactivate();
        await cancel(h);
        expect(legsOf(h, 1)).toEqual([]);
        expect(cartera(h)).toMatchObject({ balance: 0, cancelled_amount: 79000, status: 'cancelled' });
        await h.reactivate();
        expect(h.db().order.remaining_balance).toBe(79000);
        expect(cartera(h).balance).toBe(79000);
      },
    );

    it('un abono que la pasarela ya devolvió no se devuelve otra vez al cancelar', async () => {
      const h = await sale('orden');
      h.db().payments[0].state = 'refunded';
      await cancel(h);
      expect(legsOf(h, 0)).toEqual([]);
      expect(cartera(h)).toMatchObject({ balance: 0, status: 'cancelled' });
    });

    it('abonar y anular ese pago después deja la misma deuda en las tres', async () => {
      const h = await sale('cartera');
      await cancel(h);
      await h.reactivate();
      h.db().order.state = 'delivered';
      await h.pay({ store_payment_method_id: CASH, amount: 30000 });
      expect(h.db().order).toMatchObject({ total_paid: 30000, remaining_balance: 49000 });
      const paid = h.db().payments.at(-1);
      h.db().arPayments.push({ id: 400, payment_id: paid.id, amount: 30000, accounts_receivable_id: 90, payment_date: new Date() });
      Object.assign(cartera(h), { paid_amount: 70000, balance: 49000 });

      await h.voidPayments();
      expect(h.db().order).toMatchObject({ total_paid: 0, remaining_balance: 79000 });
      expect(cartera(h).balance).toBe(79000);
      expect(cuotas(h).reduce((sum: number, row: any[]) => sum + row[1], 0)).toBe(79000);
    });

    it('pagado del todo desde Cartera y devuelto al cancelar: deja de aparecer como pagado', async () => {
      const h = build({ total_paid: 100000, remaining_balance: 0 });
      h.db().installments.forEach((i: any) => Object.assign(i, { amount: 50000, amount_paid: 50000, remaining_balance: 0, state: 'paid' }));
      h.openReceivable(100000);
      h.db().receivables[0].status = 'paid';
      await cancel(h);
      expect(legsOf(h, 0)).toEqual([expect.objectContaining({ ar_payment_id: 399 })]);
      const before = structuredClone(cuotas(h));

      await h.reactivate();
      expect(h.db().order).toMatchObject({ state: 'processing', total_paid: 0, remaining_balance: 0 });
      expect(cartera(h).balance).toBe(0);
      expect(cuotas(h)).toEqual(before);
    });

    it('una cuota condonada antes de cancelar no revive', async () => {
      const h = await sale('cartera');
      await h.forgive(12);
      await cancel(h);
      await h.reactivate();
      expect(h.db().order.remaining_balance).toBe(19500);
      expect(cartera(h)).toMatchObject({ balance: 19500, cancelled_amount: 59500 });
      expect(cuotas(h)).toEqual([[40000, 19500, 'partial'], [0, 0, 'forgiven']]);
    });

    it('una cuenta castigada sigue castigada, con su mismo saldo', async () => {
      const h = await sale('cartera');
      cartera(h).status = 'written_off';
      await cancel(h);
      await h.reactivate();
      expect(cartera(h)).toMatchObject({ status: 'written_off', balance: 79000, cancelled_amount: 0 });
      expect(h.db().order.remaining_balance).toBe(79000);
    });

    it('un pago en línea aprobado mientras estaba cancelada sigue por conciliar', async () => {
      const h = await sale('cartera');
      await h.pay({ store_payment_method_id: WOMPI, amount: 30000, wompi_payment_method: NEQUI });
      const online = h.db().payments.at(-1).id;
      await cancel(h);
      await h.settle('succeeded', online);
      await h.reactivate();
      expect(h.db().order).toMatchObject({ total_paid: 0, remaining_balance: 79000 });
      expect(cartera(h).balance).toBe(79000);
    });

    it('si la pasarela repite la aprobación de un pago ya devuelto, no vuelve a contar', async () => {
      const h = await sale('orden');
      await cancel(h);
      Object.assign(h.db().payments[0], {
        state: 'succeeded',
        gateway_response: { reconciliation_required: true, reconciliation_reason: 'approved_after_local_cancellation' },
      });
      await h.reactivate();
      expect(h.db().order).toMatchObject({ total_paid: 0, remaining_balance: 79000 });
      expect(cartera(h).balance).toBe(79000);
    });

    it('una venta de contado no toca Cartera ni cuotas', async () => {
      const h = build({ payment_form: '1' });
      await h.cancelSale();
      h.prisma.accounts_receivable.update.mockClear();
      await h.reactivate();
      expect(h.prisma.accounts_receivable.update).not.toHaveBeenCalled();
      expect(h.prisma.order_installments.update).not.toHaveBeenCalled();
      expect(h.events('credit_sale.reactivated')).toEqual([]);
    });
  });

  it('QUI-1361: cancelar una venta de contado no avisa de ninguna venta a crédito', async () => {
    const h = build({ payment_form: '1' });
    await h.cancelSale();
    expect(h.events('credit_sale.voided')).toEqual([]);
  });

  it('cancelar avisa cuánto hay que devolver a mano si la pasarela no lo hizo', async () => {
    const h = build();
    await h.pay({ store_payment_method_id: WOMPI, amount: 30000, wompi_payment_method: NEQUI });
    await h.settle('succeeded', 501);
    h.refunds.completeCancellationNonCashRefunds.mockResolvedValue({
      manual_payout_total: 30000, awaiting_gateway_total: 0, gateway_message: 'Pagó con Nequi.',
    });
    const result = await h.cancelSale();
    expect(h.refunds.completeCancellationNonCashRefunds.mock.calls[0][0]).toMatchObject({ payment_form: '2' });
    expect(result.warnings).toEqual([expect.stringContaining('la pasarela no devolvió $30.000 (Pagó con Nequi)')]);
  });

  /**
   * Regla única: el pago en línea es dinero solo desde que Wompi lo aprueba. Se
   * recorre cada acción y cada par ordenado de acciones antes de la aprobación.
   */
  describe('pago en línea tardío: ningún camino pierde el dinero', () => {
    const ONLINE = 501;
    const ONLINE_AMOUNT = 30000;
    type Harness = ReturnType<typeof build>;
    const online = (h: Harness) => h.db().payments.find((p: any) => p.id === ONLINE);

    const ACTIONS: Record<string, { state: string; run: (h: Harness) => Promise<any> }> = {
      'anular pago': { state: 'delivered', run: (h) => h.voidPayments() },
      'cancelar la orden': { state: 'processing', run: (h) => h.cancelSale() },
      'reembolso parcial': { state: 'delivered', run: (h) => h.refundSale(20000) },
      'reembolso total': { state: 'delivered', run: (h) => h.refundSale(50000, true) },
      'abonar en caja': { state: 'delivered', run: (h) => h.pay({ store_payment_method_id: CASH }) },
      'cerrar la orden': {
        state: 'delivered',
        run: async (h) => {
          if (!['processing', 'delivered'].includes(h.db().order.state)) throw new Error('no se puede cerrar');
          h.db().order.state = 'finished';
        },
      },
      descartar: { state: 'delivered', run: (h) => h.settle('failed', ONLINE, { source: 'manual_discard' }) },
      vencer: { state: 'delivered', run: (h) => h.settle('failed', ONLINE, { source: 'credit_online_expired' }) },
    };

    /** Nequi por confirmar (primer pago de la orden) y $50.000 en efectivo. */
    const start = async (state: string) => {
      const h = build({ state });
      await h.pay({ store_payment_method_id: WOMPI, amount: ONLINE_AMOUNT, wompi_payment_method: NEQUI });
      await h.pay({ store_payment_method_id: CASH, amount: 50000 });
      return h;
    };

    const approveAndCheck = async (h: Harness) => {
      // Sin aprobar no es dinero: nadie lo marcó como cobrado ni como devuelto,
      // y conserva lo que la conciliación usa para seguir consultándolo.
      expect(['pending', 'failed', 'cancelled']).toContain(online(h).state);
      expect(online(h).paid_at ?? null).toBeNull();
      expect(online(h).gateway_response.credit_payment_leg).toBe(true);

      const before = structuredClone(h.db().order);
      h.emitter.emit.mockClear();
      const approve = () => h.settle('succeeded', ONLINE, { transaction: { id: 'w-1', status: 'APPROVED' } });
      const late = await approve();

      expect(late.transitioned).toBe(true);
      const applied = before.remaining_balance - h.db().order.remaining_balance;
      const unapplied = ONLINE_AMOUNT - applied;
      const closed = ['cancelled', 'refunded'].includes(before.state);
      expect(applied).toBe(closed ? 0 : Math.min(ONLINE_AMOUNT, before.remaining_balance));
      expect(h.db().order.total_paid - before.total_paid).toBe(applied);
      expect(online(h)).toMatchObject({ state: 'succeeded', gateway_response: { applied_amount: applied } });
      // Lo que no bajó la deuda queda «Por conciliar» y el equipo recibe un aviso.
      expect(online(h).gateway_response.reconciliation_required ?? false).toBe(unapplied > 0);
      expect(h.events('credit.online_payment_unapplied').map((e: any) => e.unapplied_amount))
        .toEqual(unapplied > 0 ? [unapplied] : []);

      const after = structuredClone(h.db());
      await expect(approve()).resolves.toMatchObject({ transitioned: false });
      expect(h.db()).toEqual(after);
    };

    it.each(Object.keys(ACTIONS))('%s y pagado después', async (name) => {
      const h = await start(ACTIONS[name].state);
      await ACTIONS[name].run(h);
      await approveAndCheck(h);
    });

    const pairs = Object.keys(ACTIONS).flatMap((first) => Object.keys(ACTIONS).map((second) => [first, second]));
    it.each(pairs)('%s, luego %s, y pagado después', async (first, second) => {
      // Solo se cancela antes de entregar; solo se reembolsa después.
      const cancels = second === 'cancelar la orden' && !first.startsWith('reembolso');
      const h = await start(cancels ? 'processing' : ACTIONS[first].state);
      await ACTIONS[first].run(h);
      // Una segunda acción que la venta ya no admite no debe cambiar nada.
      await ACTIONS[second].run(h).catch((error) => {
        if (error instanceof TypeError) throw error;
      });
      await approveAndCheck(h);
    });

    it('reembolso parcial: se enlaza al efectivo recibido, no al pago en línea pendiente', async () => {
      const h = await start('delivered');
      await h.refundSale(20000, false, 'original_payment');
      expect(h.prisma.refunds.create.mock.calls[0][0].data.payment_id).toBe(502);
      expect(h.db().payments.map((p: any) => [p.id, p.state])).toEqual([[501, 'pending'], [502, 'partially_refunded']]);
    });

    describe('«Pago original» con un pago en línea aprobado', () => {
      const payOnline = async (h: Harness) => {
        await h.pay({ store_payment_method_id: WOMPI, amount: 50000, wompi_payment_method: NEQUI });
        await h.settle('succeeded', h.db().payments.at(-1).id, { transaction: { id: 'w-1', status: 'APPROVED' } });
      };
      const payCash = (h: Harness) => h.pay({ store_payment_method_id: CASH, amount: 50000 });

      it.each([
        ['efectivo → Wompi', [payCash, payOnline]],
        ['Wompi → efectivo', [payOnline, payCash]],
      ])('%s: se rechaza sin mover nada y en efectivo sí se devuelve', async (_name, pays) => {
        const h = build({ state: 'delivered' });
        for (const pay of pays) await pay(h);
        h.gateway.reversePaymentWithProcessor = jest.fn();

        const before = structuredClone(h.db());
        const error = await h.refundSale(100000, true, 'original_payment').catch((e) => e);
        expect(codeOf(error)).toBe('REFUND_ORIGINAL_MIXED_ONLINE_001');
        expect(error.message).toContain('Elige efectivo, transferencia o billetera');
        expect(h.prisma.refunds.create).not.toHaveBeenCalled();
        expect(h.gateway.reversePaymentWithProcessor).not.toHaveBeenCalled();
        expect(h.db()).toEqual(before);

        await h.refundSale(100000, true, 'cash');
        expect(h.db().order.state).toBe('refunded');
      });

      it('con un abono de Cuentas por cobrar también se rechaza', async () => {
        const h = build({ state: 'delivered' });
        await payOnline(h);
        h.prisma.ar_payments = { findFirst: jest.fn(async () => ({ id: 1 })) };
        const error = await h.refundSale(50000, false, 'original_payment').catch((e) => e);
        expect(codeOf(error)).toBe('REFUND_ORIGINAL_MIXED_ONLINE_001');
        expect(h.prisma.refunds.create).not.toHaveBeenCalled();
      });

      it.each([
        ['un abono, reembolso total', 1, 50000, true],
        ['un abono, reembolso parcial', 1, 20000, false],
        ['dos abonos, reembolso total', 2, 100000, true],
        ['dos abonos, reembolso parcial', 2, 50000, false],
      ])('venta a crédito toda por Wompi (%s): se rechaza y en efectivo sí se devuelve', async (_name, abonos, amount, full) => {
        const h = build({ state: 'delivered' });
        for (let i = 0; i < abonos; i++) await payOnline(h);
        h.gateway.reversePaymentWithProcessor = jest.fn();

        const before = structuredClone(h.db());
        const error = await h.refundSale(amount, full, 'original_payment').catch((e) => e);
        expect(codeOf(error)).toBe('REFUND_ORIGINAL_MIXED_ONLINE_001');
        expect(error.message).toContain('Elige efectivo, transferencia o billetera');
        expect(h.prisma.refunds.create).not.toHaveBeenCalled();
        expect(h.db()).toEqual(before);

        await h.refundSale(amount, full, 'cash');
        expect(h.prisma.refunds.create).toHaveBeenCalledTimes(1);
        expect(h.gateway.reversePaymentWithProcessor).not.toHaveBeenCalled();

        // Lo ya devuelto en parte sigue siendo un abono en línea.
        if (!full) {
          const again = await h.refundSale(10000, false, 'original_payment').catch((e) => e);
          expect(codeOf(again)).toBe('REFUND_ORIGINAL_MIXED_ONLINE_001');
        }
      });

      it('venta de contado toda por Wompi: se sigue pidiendo a Wompi', async () => {
        const h = build({ state: 'delivered' });
        await payOnline(h);
        // Un pago de contado no lleva las marcas de abono a crédito.
        h.db().payments[0].gateway_response = { id: 'w-1', status: 'APPROVED' };
        h.gateway.reversePaymentWithProcessor = jest.fn(async () => ({ success: true, status: 'succeeded', refundId: 'r-1' }));
        h.gateway.ensureWompiTransactionId = jest.fn(async (payment: any) => payment.transaction_id);
        await h.refundSale(50000, true, 'original_payment');
        expect(h.prisma.refunds.create).toHaveBeenCalledTimes(1);
        expect(h.gateway.reversePaymentWithProcessor).toHaveBeenCalledTimes(1);
      });
    });

    it('un sobrante por conciliar sigue visible después de reembolsar toda la venta', async () => {
      const h = await start('delivered');
      await h.settle('failed', ONLINE, { source: 'manual_discard' });
      await h.pay({ store_payment_method_id: CASH, amount: 40000 });
      await h.settle('succeeded', ONLINE);
      expect(online(h).gateway_response).toMatchObject({ applied_amount: 10000, reconciliation_required: true });

      await h.refundSale(100000, true);
      expect(h.db().order.state).toBe('refunded');
      expect(h.db().payments.map((p: any) => p.state)).toEqual(['partially_refunded', 'refunded', 'refunded']);
    });

    it('un pago en línea entero por conciliar no se usa para devolver la venta', async () => {
      const h = await start('delivered');
      await h.settle('failed', ONLINE, { source: 'manual_discard' });
      await h.pay({ store_payment_method_id: CASH });
      await h.settle('succeeded', ONLINE);
      await h.refundSale(100000, true, 'original_payment');
      expect(h.prisma.refunds.create.mock.calls[0][0].data.payment_id).toBe(502);
      expect(online(h)).toMatchObject({ state: 'succeeded', gateway_response: { applied_amount: 0 } });
    });
  });
});
