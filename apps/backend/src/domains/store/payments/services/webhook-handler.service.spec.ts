import { WebhookHandlerService } from './webhook-handler.service';

describe('WebhookHandlerService payment.failed notice event', () => {
  const make = () => {
    const order: any = {
      id: 12,
      store_id: 3,
      order_number: 'ORD-12',
      customer_id: 5,
      state: 'pending_payment',
    };
    const payment: any = {
      id: 77,
      order_id: 12,
      amount: 11900,
      state: 'pending',
      gateway_reference: 'vendix_3_12_77',
      gateway_response: {},
    };
    const tx: any = {
      $queryRaw: jest.fn(async () => [{ id: 12, state: order.state }]),
      payments: {
        findFirst: jest.fn(async () => payment),
        updateMany: jest.fn(async ({ where, data }) => {
          if (where.state?.notIn?.includes(payment.state)) return { count: 0 };
          payment.state = data.state;
          return { count: 1 };
        }),
      },
      orders: { updateMany: jest.fn(), findUnique: jest.fn() },
      wallet_transactions: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma: any = {
      withoutScope: () => ({ orders: { findUnique: jest.fn(async () => order) } }),
      $transaction: jest.fn((fn) => fn(tx)),
    };
    const storeRunner: any = { runInStoreContext: jest.fn((_s, fn) => fn()) };
    const emitter: any = { emit: jest.fn() };
    const handler = new WebhookHandlerService(
      prisma,
      emitter,
      storeRunner,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
    );
    jest.spyOn(handler as any, 'cancelOrderIfOpen').mockResolvedValue(undefined);
    jest.spyOn(handler as any, 'confirmOrderPaid').mockResolvedValue(undefined);
    jest.spyOn(handler as any, 'emitPaymentReceivedAccounting').mockResolvedValue(undefined);
    return { handler, payment, emitter };
  };

  const apply = (handler: any, status: string, response: any) =>
    handler.updatePaymentStatus('vendix_3_12_77', status, response, {
      matchedPayment: { id: 77, order_id: 12, amount: 11900 },
    });

  it('emits payment.failed once with the agreed payload when the failure wins the CAS', async () => {
    const { handler, emitter } = make();
    await apply(handler, 'failed', { transaction: { id: 'w-1', status: 'DECLINED', status_message: 'Fondos insuficientes' } });
    const failed = emitter.emit.mock.calls.filter((c: any[]) => c[0] === 'payment.failed');
    expect(failed).toHaveLength(1);
    expect(failed[0][1]).toEqual({
      store_id: 3,
      order_id: 12,
      order_number: 'ORD-12',
      payment_id: 77,
      amount: 11900,
      reason: 'Fondos insuficientes',
      customer_id: 5,
    });
  });

  it('does not repeat the event when the failure is replayed', async () => {
    const { handler, emitter } = make();
    await apply(handler, 'failed', { transaction: { status: 'DECLINED' } });
    await apply(handler, 'failed', { transaction: { status: 'DECLINED' } });
    expect(emitter.emit.mock.calls.filter((c: any[]) => c[0] === 'payment.failed')).toHaveLength(1);
  });

  it('sends a null reason when the gateway gave none and does not fire for cancelled payments', async () => {
    const { handler, emitter } = make();
    await apply(handler, 'failed', { transaction: { status: 'ERROR' } });
    expect(emitter.emit).toHaveBeenCalledWith('payment.failed', expect.objectContaining({ reason: null }));
    const second = make();
    await apply(second.handler, 'cancelled', {});
    expect(second.emitter.emit).not.toHaveBeenCalledWith('payment.failed', expect.anything());
  });

  it('keeps the payment flow intact when the emitter throws', async () => {
    const { handler, emitter, payment } = make();
    emitter.emit.mockImplementation(() => {
      throw new Error('boom');
    });
    await expect(apply(handler, 'failed', {})).resolves.toEqual(expect.objectContaining({ transitioned: true }));
    expect(payment.state).toBe('failed');
  });
});

describe('WebhookHandlerService — pago rechazado y cancelación automática (QUI-1311)', () => {
  const reject = async (cancelled_at: Date | null, payments: unknown[] = []) => {
    const cancelOrder = jest.fn().mockResolvedValue({});
    const order = {
      id: 12, store_id: 3, state: 'pending_payment', active_financial_split_id: null,
      order_items: [{ cancelled_at, quantity: 1, refunded_qty: 0 }],
      payment_form: '1', grand_total: 100000, payments,
    };
    const handler = new WebhookHandlerService(
      { withoutScope: () => ({ orders: { findUnique: async () => order } }) } as any,
      {} as any,
      { runInStoreContext: (_id: number, fn: () => unknown) => fn() } as any,
      { cancelOrder } as any,
      {} as any, {} as any, {} as any,
    );
    await (handler as any).cancelOrderIfOpen(12, 'failed', {});
    return cancelOrder;
  };

  it('no cierra sola una orden sin ítems activos', async () => {
    expect(await reject(new Date())).not.toHaveBeenCalled();
  });

  it('una orden con ítems activos se sigue cancelando', async () => {
    expect(await reject(null)).toHaveBeenCalledTimes(1);
  });

  it('si otro pago ya cubre la orden, el rechazo no la cancela ni devuelve ese pago', async () => {
    const paid = { id: 1, state: 'succeeded', amount: 100000, withheld_amount: 0 };
    const declined = { id: 2, state: 'failed', amount: 100000, withheld_amount: 0 };
    expect(await reject(null, [paid, declined])).not.toHaveBeenCalled();
    expect(await reject(null, [declined])).toHaveBeenCalledTimes(1);
  });
});
