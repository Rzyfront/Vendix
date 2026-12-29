import { DELIVERY_SETTLES_MS, OrderAutoFinishListener } from './order-auto-finish.listener';

describe('OrderAutoFinishListener (QUI-1489)', () => {
  const autoFinish = { attemptByPayment: jest.fn(), attemptByOrder: jest.fn() };
  const stores = { runInStoreContext: jest.fn((_id: number, fn: () => Promise<unknown>) => fn()) };
  const listener = new OrderAutoFinishListener(autoFinish as any, stores as any);

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
  });
  afterEach(() => jest.useRealTimers());

  it('intenta en la tienda del pago, y un fallo no sale de aquí', async () => {
    autoFinish.attemptByPayment.mockRejectedValueOnce(new Error('sin base'));
    await expect(
      listener.onPaymentConfirmed({ store_id: 5, payment_ref: 'order_payment:1' } as any),
    ).resolves.toBeUndefined();
    expect(stores.runInStoreContext).toHaveBeenCalledWith(5, expect.any(Function));
    expect(autoFinish.attemptByPayment).toHaveBeenCalledWith(5, 'order_payment:1');
  });

  it('solo «entregada» adelanta la orden, cuando quien entrega ya terminó', async () => {
    listener.onStatusChanged({ store_id: 5, order_id: 9, new_state: 'processing' });
    listener.onStatusChanged({ store_id: 5, order_id: 8, new_state: 'delivered' });
    expect(autoFinish.attemptByOrder).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(DELIVERY_SETTLES_MS);
    expect(autoFinish.attemptByOrder.mock.calls).toEqual([[5, 8]]);
  });
});
