import { Prisma } from '@prisma/client';
import { mockRequestContext } from 'src/testing/prisma-mock';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { PaymentType } from './dto/pay-order.dto';
import { OrderFlowService } from './order-flow.service';

jest.mock('../../workflows/engine/workflow-trigger.outbox', () => ({
  recordTriggerEvent: jest.fn().mockResolvedValue(false),
}));

/**
 * «Registrar Pago» con «Pago Contra Entrega». En un domicilio la orden queda
 * como la deja el Punto de Venta: pago pendiente y saldo por cobrar, sin plata
 * recibida. En lo demás el servidor lo sigue rechazando.
 */
const COD = 9;
const CASH = 1;
const TRANSFER = 2;
const TOTAL = 100000;
const METHODS: Record<number, { type: string; processing_mode: string }> = {
  [COD]: { type: 'cash_on_delivery', processing_mode: 'ON_DELIVERY' },
  [CASH]: { type: 'cash', processing_mode: 'DIRECT' },
  [TRANSFER]: { type: 'bank_transfer', processing_mode: 'ONLINE' },
};

function harness(overrides: Record<string, any> = {}, settings: unknown = undefined) {
  const row: Record<string, any> = {
    id: 1,
    state: 'created',
    order_number: 'ORD-1',
    delivery_type: 'home_delivery',
    shipping_method_id: 7,
    payment_form: null,
    service_session_id: null,
    grand_total: TOTAL,
    subtotal_amount: TOTAL,
    tax_amount: 0,
    total_paid: 0,
    remaining_balance: 0,
    currency: 'COP',
    store_id: 4,
    channel: 'whatsapp',
    customer_id: 44,
    coupon_id: null,
    active_financial_split_id: null,
    order_items: [{ quantity: 1, products: { product_type: 'physical' } }],
    stores: { organization_id: 1, industries: [] },
    ...overrides,
  };
  const payments: any[] = overrides.payments ?? [];
  const withMethod = (payment: any) => ({
    ...payment,
    store_payment_method: { system_payment_method: METHODS[payment.store_payment_method_id] },
  });
  const read = () => ({ ...row, payments: payments.map(withMethod) });

  const prisma: any = {
    payments: {
      create: jest.fn(async ({ data }: any) => {
        const created = { id: 500 + payments.length, withheld_amount: 0, ...data };
        payments.push(created);
        return created;
      }),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const ids: number[] = where.id?.in ?? [where.id];
        const hit = payments.filter((p) => ids.includes(p.id) && p.state === where.state);
        hit.forEach((p) => Object.assign(p, data));
        return { count: hit.length };
      }),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn(async () => payments.map(withMethod)),
      count: jest.fn(async () => payments.filter((p) => p.state === 'succeeded').length),
    },
    orders: {
      findFirst: jest.fn(async () => read()),
      findUnique: jest.fn(async () => read()),
      update: jest.fn(async ({ data }: any) => {
        Object.assign(row, data);
        return read();
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const allowed = where.state?.in ?? [where.state];
        if (!allowed.includes(row.state)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      }),
    },
    store_payment_methods: {
      findFirst: jest.fn(async ({ where }: any) => ({
        id: where.id,
        system_payment_method: { display_name: 'Método', ...METHODS[where.id] },
      })),
    },
    order_items: { count: jest.fn().mockResolvedValue(overrides.unsent ?? 0) },
    order_events: { findMany: jest.fn().mockResolvedValue([]) },
    refunds: { findMany: jest.fn().mockResolvedValue([]) },
    stock_reservations: { count: jest.fn().mockResolvedValue(1) },
  };
  // Como la base: si la transacción falla, nada de lo escrito adentro queda.
  prisma.$transaction = jest.fn(async (run: any) => {
    const before = { row: { ...row }, payments: payments.map((p) => ({ ...p })) };
    try {
      return await run(prisma);
    } catch (error) {
      Object.assign(row, before.row);
      payments.splice(0, payments.length, ...before.payments);
      throw error;
    }
  });

  const emitter = { emit: jest.fn(), emitAsync: jest.fn().mockResolvedValue([]) };
  const service = new OrderFlowService(
    prisma as unknown as StorePrismaService,
    emitter as any,
    {} as any,
    { assertSessionForSales: jest.fn() } as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    { logCustom: jest.fn().mockResolvedValue(undefined) } as any,
  );
  const spy = (name: string, value?: unknown) =>
    jest.spyOn(service as any, name).mockResolvedValue(value);
  (service as any).settingsService = { getSettings: jest.fn().mockResolvedValue(settings) };
  jest.spyOn(service as any, 'getOrder').mockImplementation(async () => read());
  spy('generateTransactionId', 'TXN-1');
  spy('hasPendingKitchenItems', false);
  spy('computeAndPersistEta');
  spy('emitPosSaleCompletedIfFullyPaid');
  spy('projectPaidOrderToTable');
  spy('emitLegPaymentReceivedEvents');
  const cash = spy('recordPayOrderCashMovement');
  const coupon = spy('commitCouponUseForOrder');

  const pay = (method: number, extra: Record<string, any> = {}, fromHttp = true) =>
    service.payOrder(
      1,
      { store_payment_method_id: method, payment_type: PaymentType.DIRECT, ...extra } as any,
      fromHttp ? { allowCodPromise: true } : undefined,
    );
  return { service, prisma, emitter, row, payments, cash, coupon, pay };
}

const settled = (payments: any[]) =>
  payments.filter((p) => p.state === 'succeeded').reduce((sum, p) => sum + Number(p.amount), 0);

describe('payOrder — contra entrega desde «Registrar Pago»', () => {
  beforeEach(() => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: 7 });
  });
  afterEach(() => jest.restoreAllMocks());

  it('domicilio: queda por cobrar y despachable, sin plata recibida', async () => {
    const h = harness();

    const result: any = await h.pay(COD);

    expect(h.payments).toEqual([
      expect.objectContaining({ state: 'pending', amount: TOTAL, store_payment_method_id: COD }),
    ]);
    // `pending_payment` con saldo: lo que piden la remisión y la ruta para recaudar.
    expect(h.row).toMatchObject({
      state: 'pending_payment',
      total_paid: 0,
      remaining_balance: TOTAL,
    });
    expect(h.cash).not.toHaveBeenCalled();
    expect((h.service as any).emitLegPaymentReceivedEvents).not.toHaveBeenCalled();
    expect((h.service as any).emitPosSaleCompletedIfFullyPaid).not.toHaveBeenCalled();
    expect(h.emitter.emitAsync).not.toHaveBeenCalled();
    expect(h.coupon).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ payment_recorded: false, payment: { transaction_id: 'TXN-1' } });
  });

  it('con un abono vigente solo queda por cobrar el resto', async () => {
    const h = harness({
      total_paid: 30000,
      payments: [
        { id: 40, state: 'succeeded', amount: 30000, withheld_amount: 0, store_payment_method_id: CASH },
      ],
    });

    await h.pay(COD);

    expect(h.payments[1]).toMatchObject({ state: 'pending', amount: 70000 });
    expect(h.row).toMatchObject({ total_paid: 30000, remaining_balance: 70000 });
    expect(settled(h.payments)).toBe(30000);
    expect(h.cash).not.toHaveBeenCalled();
  });

  it('doble clic: queda una sola promesa de cobro', async () => {
    const h = harness();

    const clicks = await Promise.allSettled([h.pay(COD), h.pay(COD)]);
    expect(clicks.filter((c) => c.status === 'fulfilled')).toHaveLength(1);

    // Y un tercer intento ya con la orden por cobrar tampoco crea otra.
    await expect(h.pay(COD)).rejects.toBeDefined();
    expect(h.payments).toHaveLength(1);
    expect(h.row).toMatchObject({ state: 'pending_payment', remaining_balance: TOTAL });
  });

  it('al recibir la plata se cobra una sola vez y la promesa se anula', async () => {
    const h = harness();
    await h.pay(COD);

    await h.pay(CASH, { amount_received: TOTAL });

    expect(h.payments.map((p) => p.state)).toEqual(['cancelled', 'succeeded']);
    expect(settled(h.payments)).toBe(TOTAL);
    expect(h.cash).toHaveBeenCalledTimes(1);
    expect(h.row).toMatchObject({ state: 'processing', total_paid: TOTAL, remaining_balance: 0 });
  });

  it('si algo falla, la orden queda como estaba y se puede volver a intentar', async () => {
    const h = harness();
    h.coupon.mockRejectedValueOnce(new Error('cupón agotado'));

    await expect(h.pay(COD)).rejects.toThrow('cupón agotado');

    expect(h.payments).toHaveLength(0);
    expect(h.row).toMatchObject({ state: 'created', remaining_balance: 0 });
  });

  it.each([
    ['recoger en tienda', { delivery_type: 'pickup' }],
    ['mostrador', { delivery_type: 'direct_delivery' }],
    ['mesa', { delivery_type: 'dine_in' }],
    ['domicilio ya enviado', { state: 'shipped' }],
    ['venta a crédito', { payment_form: '2' }],
  ])('%s: se sigue rechazando y el mensaje no habla de varios métodos', async (_name, order) => {
    const h = harness(order);
    const before = { ...h.row };

    const error: any = await h.pay(COD).catch((e) => e);

    expect(error.errorCode).toBe('PAY_MULTI_TENDER_METHOD_NOT_ALLOWED');
    expect(error.message).not.toMatch(/multim[eé]todo|varios/i);
    expect(h.payments).toHaveLength(0);
    expect(h.row.state).toBe(before.state);
  });

  it('varios métodos con contra entrega se sigue rechazando', async () => {
    const h = harness();
    h.prisma.store_payment_methods.findMany = jest.fn(async () =>
      [COD, CASH].map((id) => ({ id, system_payment_method: METHODS[id] })),
    );

    await expect(
      h.pay(COD, {
        payments: [
          { store_payment_method_id: CASH, amount: 40000 },
          { store_payment_method_id: COD, amount: 60000 },
        ],
      }),
    ).rejects.toMatchObject({ errorCode: 'PAY_MULTI_TENDER_METHOD_NOT_ALLOWED' });
    expect(h.payments).toHaveLength(0);
  });

  it('«Procesar orden completa», Vex y los flujos automáticos no cambian: se rechaza', async () => {
    const h = harness();
    await expect(h.pay(COD, {}, false)).rejects.toMatchObject({
      errorCode: 'PAY_MULTI_TENDER_METHOD_NOT_ALLOWED',
    });
    expect(h.payments).toHaveLength(0);
    expect(h.row.state).toBe('created');
  });

  it('cobrar en efectivo un domicilio sigue igual', async () => {
    const h = harness();
    await h.pay(CASH, { amount_received: 120000 });
    expect(settled(h.payments)).toBe(TOTAL);
    expect(h.cash).toHaveBeenCalledTimes(1);
    expect(new Prisma.Decimal(h.row.remaining_balance).toNumber()).toBe(0);
  });
});

/** QUI-1488 — como cajero, un segundo intento no puede dañar la transferencia que ya espera al banco. */
describe('payOrder — con una transferencia que espera al banco', () => {
  beforeEach(() => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: 7 });
  });
  afterEach(() => jest.restoreAllMocks());

  it('otra transferencia con propina se rechaza y el total queda igual', async () => {
    const h = harness(
      {
        state: 'pending_payment', delivery_type: 'direct_delivery', remaining_balance: TOTAL,
        tip_amount: 0, tip_type: null, tip_value: null, tip_waiter_id: null,
        payments: [{
          id: 40, state: 'pending', amount: TOTAL, withheld_amount: 0, store_payment_method_id: TRANSFER,
          gateway_response: { metadata: { awaiting_bank: true } },
        }],
      },
      { transfer_verification: { on_charge: 'wait' }, pos: { tips: { enabled: true } } },
    );

    await expect(
      h.pay(TRANSFER, { tip_type: 'fixed', tip_value: 5000, tip_amount: 5000 }),
    ).rejects.toMatchObject({ errorCode: 'PAY_AWAIT_ONE_TRANSFER_001' });

    expect(h.prisma.orders.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ grand_total: TOTAL + 5000 }) }),
    );
    expect(h.row).toMatchObject({ state: 'pending_payment', grand_total: TOTAL, tip_amount: 0, tip_type: null });
    expect(h.payments).toHaveLength(1);
    expect(h.payments[0]).toMatchObject({ state: 'pending', amount: TOTAL });
  });

  describe('QUI-1519: con un aviso de pago', () => {
    const report = (metadata?: object) => ({
      id: 41, state: 'pending', amount: TOTAL, withheld_amount: 0, store_payment_method_id: TRANSFER,
      receipt_s3_key: 'r/41.png', receipt_uploaded_at: new Date('2026-12-29T09:00:00Z'), gateway_reference: 'REF-41',
      gateway_response: { reported_payment: { source: 'staff', by_user_id: 9, by_name: 'M', at: 'x' }, ...(metadata ? { metadata } : {}) },
    });
    const charge = async (metadata?: object, method = TRANSFER, on_charge = 'wait') => {
      const h = harness(
        { state: 'pending_payment', delivery_type: 'direct_delivery', remaining_balance: TOTAL, payments: [report(metadata)] },
        { transfer_verification: { on_charge } },
      );
      jest.spyOn(h.service as any, 'updateOrderState').mockImplementation(async (_id: any, state: any) => {
        h.row.state = state;
        return h.row;
      });
      mockRequestContext({ store_id: 4, organization_id: 1, user_id: 7, permissions: ['store:cash_registers:movements'] } as any);
      const result: any = await h.pay(method);
      return { h, result };
    };

    it('la transferencia avisada también espera al banco, con su comprobante, y el aviso se cierra', async () => {
      const { h, result } = await charge();
      expect(result.awaiting_transfer).toBe(true);
      expect(settled(h.payments)).toBe(0);
      expect(h.row.state).toBe('pending_payment');
      expect(h.payments.map((p) => p.state)).toEqual(['cancelled', 'pending']);
      expect(h.payments[1]).toMatchObject({
        amount: TOTAL, receipt_s3_key: 'r/41.png', gateway_reference: 'REF-41',
        gateway_response: { metadata: { awaiting_bank: true } },
      });
    });

    it('el que Pagos rechazó se anula y no le presta su comprobante al cobro nuevo', async () => {
      const { h } = await charge({ bank_rejected_at: '2026-12-29T10:00:00.000Z' }, TRANSFER, 'close');
      expect(settled(h.payments)).toBe(TOTAL);
      expect(h.payments.map((p) => p.state)).toEqual(['cancelled', 'succeeded']);
      expect(h.payments[1].receipt_s3_key ?? null).toBeNull();
      expect(h.payments[1].gateway_reference ?? null).toBeNull();
    });
  });
});

/** QUI-1484 — el `payOrder` real pide el envío a cocina; el aviso de estado no alcanza. */
describe('payOrder — «Enviar a cocina al pedir»', () => {
  beforeEach(() => {
    mockRequestContext({ store_id: 4, organization_id: 1, user_id: 7 });
  });
  afterEach(() => jest.restoreAllMocks());

  const sent = (h: ReturnType<typeof harness>) =>
    h.emitter.emit.mock.calls
      .filter(([event]) => event === 'kitchen.auto_fire_requested')
      .map(([, request]) => request);
  const ON = { restaurant: { kitchen_auto_fire: { enabled: true } } };
  const restaurant = { stores: { organization_id: 1, industries: ['restaurant'] } };

  it.each([
    ['whatsapp', 'delivery_chat'],
    ['ecommerce', 'online'],
    ['pos', 'counter'],
  ])('«Registrar pago» de un pedido %s lo pide una vez', async (channel, source) => {
    const h = harness({ channel });
    await h.pay(CASH, { amount_received: TOTAL });
    expect(h.row.state).toBe('processing');
    expect(sent(h)).toEqual([{ store_id: 4, order_id: 1, source }]);
  });

  it('contra entrega lo pide al quedar por cobrar', async () => {
    const h = harness();
    await h.pay(COD);
    expect(h.row.state).toBe('pending_payment');
    expect(sent(h)).toEqual([{ store_id: 4, order_id: 1, source: 'delivery_chat' }]);
  });

  it('una venta de mostrador con platos sin enviar no se cierra: espera a la cocina', async () => {
    const h = harness({ channel: 'pos', delivery_type: 'direct_delivery', unsent: 2, ...restaurant }, ON);
    await h.pay(CASH, { amount_received: TOTAL });
    expect(h.row.state).toBe('processing');
    expect(sent(h)).toHaveLength(1);
  });

  it.each([
    ['apagado', undefined],
    ['con la caja apagada', { restaurant: { kitchen_auto_fire: { enabled: true, sources: { counter: false } } } }],
  ])('%s: la venta de mostrador se cierra al cobrar, como antes', async (_name, settings) => {
    const h = harness({ channel: 'pos', delivery_type: 'direct_delivery', unsent: 2, ...restaurant }, settings);
    jest.spyOn(h.service as any, 'updateOrderState').mockImplementation(async (_id: any, state: any) => {
      h.row.state = state;
      return h.row;
    });
    await h.pay(CASH, { amount_received: TOTAL });
    expect(h.row.state).toBe('finished');
  });

  it('si el cobro falla no pide nada', async () => {
    const h = harness();
    await expect(h.pay(CASH, { amount_received: 1 })).rejects.toBeDefined();
    expect(sent(h)).toEqual([]);
  });
});
