import { refunds_state_enum } from '@prisma/client';
import { PaymentGatewayService } from './payment-gateway.service';

/**
 * Plan order-truth-and-invoice-tz — `PaymentGatewayService.refundPayment`
 * (carril HTTP: controller → PaymentsService → aquí) registra
 * `refund_resolved` en `updateOrderAfterRefund` cuando la pasarela deja el
 * reembolso en estado terminal. Sin `source` explícito: nunca 'webhook'
 * (regresión corregida en fd8e677c6).
 */
afterEach(() => {
  jest.restoreAllMocks();
});

describe('PaymentGatewayService.refundPayment — refund_resolved', () => {
  const ORDER_ID = 3100;
  const STORE_ID = 77;
  const PAYMENT_ID = 450;
  const REFUND_ID = 990;

  const build = (
    refundState: refunds_state_enum,
    opts: {
      refundAmount?: number; orderState?: string; paymentForm?: string;
      paid?: number; remaining?: number; receivables?: { paid_amount: number; balance: number }[];
    } = {},
  ) => {
    const refundAmount = opts.refundAmount ?? 15000;
    const prisma: any = {
      payments: {
        findFirst: jest.fn().mockResolvedValue({
          id: PAYMENT_ID, order_id: ORDER_ID, orders: { store_id: STORE_ID },
        }),
        findMany: jest.fn().mockResolvedValue([
          { id: PAYMENT_ID, state: 'succeeded', amount: 30000, withheld_amount: 0 },
        ]),
        update: jest.fn(),
      },
      accounts_receivable: {
        findMany: jest.fn().mockResolvedValue(opts.receivables ?? []),
      },
      refunds: {
        // La reserva; lo que responde la pasarela se guarda con updateMany.
        create: jest.fn().mockResolvedValue({ id: REFUND_ID, reason: 'cliente' }),
        findFirst: jest.fn().mockResolvedValue({ gateway_response: null }),
        findUnique: jest.fn().mockResolvedValue({ order_effect: null }),
        findMany: jest.fn().mockResolvedValue([]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      orders: {
        findUnique: jest.fn().mockResolvedValue({
          id: ORDER_ID,
          store_id: STORE_ID,
          state: opts.orderState ?? 'delivered',
          payment_form: opts.paymentForm ?? '1',
          grand_total: 30000 + (opts.remaining ?? 0),
          total_paid: opts.paid ?? 0,
          remaining_balance: opts.remaining ?? 0,
          payments: [{ id: PAYMENT_ID, state: 'succeeded', amount: 30000 }],
          refunds: [{ id: REFUND_ID, payment_id: PAYMENT_ID, state: refundState, amount: refundAmount }],
          stores: { organization_id: 8 },
        }),
        update: jest.fn(),
      },
      accounting_entry_failures: { create: jest.fn().mockResolvedValue({ id: 1 }) },
      $queryRaw: jest.fn().mockResolvedValue([{ id: ORDER_ID, state: 'delivered' }]),
    };
    prisma.$transaction = jest.fn((run: any) => run(prisma));
    const orderHistory = { record: jest.fn().mockResolvedValue(null) };
    const service = new PaymentGatewayService(
      prisma,
      {} as any,
      {} as any,
      undefined,
      orderHistory as any,
    );
    jest.spyOn(service, 'reversePaymentWithProcessor').mockResolvedValue({
      success: true,
      refundId: 'gw-rf-1',
      amount: refundAmount,
      status: refundState === 'completed' ? 'succeeded' : refundState === 'failed' ? 'failed' : 'pending',
    } as any);
    return { prisma, orderHistory, service };
  };

  it.each([refunds_state_enum.completed, refunds_state_enum.failed])('reembolso %s: registra refund_resolved con refund/payment/monto exactos y sin source', async (state) => {
    const { prisma, orderHistory, service } = build(state);

    await service.refundPayment('tx-1', 15000, 'cliente');

    expect(orderHistory.record).toHaveBeenCalledWith(prisma, {
      orderId: ORDER_ID,
      storeId: STORE_ID,
      organizationId: 8,
      type: 'refund_resolved',
      paymentId: PAYMENT_ID,
      amount: '15000',
      payload: {
        refund_id: REFUND_ID,
        target_state: state,
        payout_reference: 'gw-rf-1',
        payout_channel: 'gateway',
      },
    });
    for (const [, evt] of orderHistory.record.mock.calls) {
      expect(evt.source).toBeUndefined();
    }
  });

  const refundCreated = (state: refunds_state_enum, amount = '15000') => ({
    orderId: ORDER_ID,
    storeId: STORE_ID,
    organizationId: 8,
    type: 'refund_created',
    paymentId: PAYMENT_ID,
    amount,
    payload: {
      reason: 'cliente',
      refund_id: REFUND_ID,
      refund_method: 'original_payment',
      initial_state: state,
      payout_channel: 'gateway',
    },
  });

  it.each(['owed', 'discount'])('QUI-1397: refund_created dice la opción elegida (%s), como en efectivo', async (order_effect) => {
    const { prisma, orderHistory, service } = build(refunds_state_enum.processing);
    const order = await prisma.orders.findUnique();
    prisma.orders.findUnique.mockResolvedValue({
      ...order, refunds: [{ ...order.refunds[0], order_effect }],
    });
    await service.refundPayment('tx-1', 15000, 'cliente');
    const expected = refundCreated(refunds_state_enum.processing);
    expect(orderHistory.record.mock.calls[0][1]).toEqual({
      ...expected, payload: { ...expected.payload, order_effect },
    });
  });

  it('reembolso processing (pasarela pending): registra refund_created, sin refund_resolved ni transición', async () => {
    const { prisma, orderHistory, service } = build(refunds_state_enum.processing, {
      refundAmount: 30000,
    });

    await service.refundPayment('tx-1', 30000, 'cliente');

    expect(orderHistory.record.mock.calls.map(([, e]) => e)).toEqual([
      refundCreated(refunds_state_enum.processing, '30000'),
    ]);
    // Un reembolso total pero aún `processing` no cuenta como devuelto.
    expect(prisma.orders.update).not.toHaveBeenCalled();
  });

  it('reembolso parcial completed: refund_created + refund_resolved, sin state_changed', async () => {
    const { prisma, orderHistory, service } = build(refunds_state_enum.completed);

    await service.refundPayment('tx-1', 15000, 'cliente');

    expect(orderHistory.record.mock.calls.map(([, e]) => e.type)).toEqual([
      'refund_created',
      'refund_resolved',
    ]);
    expect(orderHistory.record.mock.calls[0][1]).toEqual(
      refundCreated(refunds_state_enum.completed),
    );
    expect(prisma.orders.update).not.toHaveBeenCalled();
  });

  it('reembolso total completed: la orden pasa a refunded y registra state_changed delivered→refunded', async () => {
    const { prisma, orderHistory, service } = build(refunds_state_enum.completed, {
      refundAmount: 30000,
    });

    await service.refundPayment('tx-1', 30000, 'cliente');

    expect(prisma.orders.update).toHaveBeenCalledTimes(1);
    expect(prisma.orders.update).toHaveBeenCalledWith({
      where: { id: ORDER_ID },
      data: { state: 'refunded', updated_at: expect.any(Date) },
    });
    expect(orderHistory.record.mock.calls.map(([, e]) => e.type)).toEqual([
      'refund_created',
      'refund_resolved',
      'state_changed',
    ]);
    expect(orderHistory.record.mock.calls[2]).toEqual([
      prisma,
      {
        orderId: ORDER_ID,
        storeId: STORE_ID,
        organizationId: 8,
        type: 'state_changed',
        fromState: 'delivered',
        toState: 'refunded',
      },
    ]);
  });

  it('reembolso total failed: no cuenta como devuelto, sin transición', async () => {
    const { prisma, orderHistory, service } = build(refunds_state_enum.failed, {
      refundAmount: 30000,
    });

    await service.refundPayment('tx-1', 30000, 'cliente');

    expect(prisma.orders.update).not.toHaveBeenCalled();
    expect(orderHistory.record.mock.calls.map(([, e]) => e.type)).toEqual([
      'refund_created',
      'refund_resolved',
    ]);
  });

  it('QUI-1361: devolver todo lo abonado a un crédito cancelado lo deja cancelado', async () => {
    const { prisma, service } = build(refunds_state_enum.completed, {
      refundAmount: 30000, orderState: 'cancelled', paymentForm: '2',
    });
    await service.refundPayment('tx-1', 30000, 'cliente');
    expect(prisma.orders.update).not.toHaveBeenCalled();
  });

  describe('QUI-1361: crédito activo', () => {
    const credit = { orderState: 'processing', paymentForm: '2' };

    it('devolver su único abono no lo cierra si todavía debe, y ese pago queda devuelto', async () => {
      const { prisma, orderHistory, service } = build(refunds_state_enum.completed, {
        ...credit, refundAmount: 30000, paid: 30000, remaining: 79000,
      });
      await service.refundPayment('tx-1', 30000, 'cliente');
      expect(prisma.orders.update).not.toHaveBeenCalled();
      expect(orderHistory.record.mock.calls.some(([, e]) => e.type === 'state_changed')).toBe(false);
      expect(prisma.payments.update).toHaveBeenCalledWith({
        where: { id: PAYMENT_ID }, data: { state: 'refunded', updated_at: expect.any(Date) },
      });
    });

    it('una devolución parcial del abono no da el pago por devuelto', async () => {
      const { prisma, service } = build(refunds_state_enum.completed, {
        ...credit, refundAmount: 10000, paid: 30000, remaining: 79000,
      });
      await service.refundPayment('tx-1', 10000, 'cliente');
      expect(prisma.orders.update).not.toHaveBeenCalled();
      expect(prisma.payments.update).not.toHaveBeenCalled();
    });

    it.each([
      ['en la orden', { paid: 30000, remaining: 0 }],
      ['en Cartera', { receivables: [{ paid_amount: 30000, balance: 0 }] }],
    ])('si ya no debe nada %s, pasa a «Reembolsada» como antes', async (_where, balance) => {
      const { prisma, service } = build(refunds_state_enum.completed, {
        ...credit, refundAmount: 30000, ...balance,
      });
      await service.refundPayment('tx-1', 30000, 'cliente');
      expect(prisma.orders.update).toHaveBeenCalledWith({
        where: { id: ORDER_ID }, data: { state: 'refunded', updated_at: expect.any(Date) },
      });
    });
  });

  it('QUI-1360: si su sobrante ya se devolvió o se abonó, la pasarela no devuelve el pago', async () => {
    const { prisma, service } = build(refunds_state_enum.completed, { paymentForm: '2' });
    prisma.payments.findMany.mockResolvedValue([{
      id: PAYMENT_ID, state: 'succeeded', amount: 30000, withheld_amount: 0,
      gateway_response: { applied_amount: 10000, surplus_resolutions: [{ kind: 'returned', amount: 20000 }] },
    }]);
    await expect(service.refundPayment('tx-1', 30000, 'cliente')).rejects.toMatchObject({
      errorCode: 'PAY_SURPLUS_RESOLVED_001',
    });
    expect(service.reversePaymentWithProcessor).not.toHaveBeenCalled();
    expect(prisma.refunds.create).not.toHaveBeenCalled();
  });

  it('orden ya refunded: no re-escribe ni duplica state_changed', async () => {
    const { prisma, orderHistory, service } = build(refunds_state_enum.completed, {
      refundAmount: 30000,
      orderState: 'refunded',
    });

    await service.refundPayment('tx-1', 30000, 'cliente');

    expect(prisma.orders.update).not.toHaveBeenCalled();
    expect(
      orderHistory.record.mock.calls.some(([, e]) => e.type === 'state_changed'),
    ).toBe(false);
  });

  it('devolver una parte del pago sin quitar productos la deja debiendo', async () => {
    const { prisma, service } = build(refunds_state_enum.completed, { refundAmount: 10000, paid: 30000 });
    const order = await prisma.orders.findUnique();
    prisma.orders.findUnique.mockResolvedValue({
      ...order,
      tip_amount: 0,
      refunds: [{ ...order.refunds[0], subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [] }],
    });
    await service.refundPayment('tx-1', 10000, 'cliente');
    expect(prisma.orders.update).toHaveBeenCalledWith({
      where: { id: ORDER_ID }, data: expect.objectContaining({ total_paid: 20000, remaining_balance: 10000 }),
    });
  });
});
