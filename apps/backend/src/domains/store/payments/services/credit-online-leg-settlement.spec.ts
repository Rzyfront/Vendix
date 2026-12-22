import { WebhookHandlerService } from './webhook-handler.service';
import { WompiReconciliationService } from './wompi-reconciliation.service';

/** QUI-1287 — aviso de Wompi y vencimiento del tramo en línea de un abono. */
const creditLeg = (overrides: Record<string, unknown> = {}) => ({
  id: 502,
  order_id: 1,
  store_id: 4,
  amount: 30000,
  state: 'pending',
  transaction_id: null,
  gateway_reference: 'vendix_4_1_502',
  gateway_response: { payment_type: 'online', credit_payment_leg: true },
  created_at: new Date(),
  store_payment_method: { custom_config: { any: true } },
  ...overrides,
});

describe('Webhook de Wompi sobre un abono a crédito', () => {
  const make = () => {
    const order = { id: 1, store_id: 4, state: 'processing' };
    const prisma: any = {
      withoutScope: () => ({
        orders: { findUnique: jest.fn(async () => order) },
        payments: { findFirst: jest.fn(async () => creditLeg()) },
      }),
      $transaction: jest.fn(),
    };
    const orderFlow: any = {
      settleOnlineCreditPayment: jest.fn(async () => ({
        transitioned: true, state: 'failed', reconciliationRequired: false,
      })),
    };
    const runner: any = { runInStoreContext: jest.fn((_store: number, fn: any) => fn()) };
    const handler = new WebhookHandlerService(
      prisma, { emit: jest.fn() } as any, runner, orderFlow, {} as any, {} as any, {} as any,
    );
    const cancel = jest.spyOn(handler as any, 'cancelOrderIfOpen').mockResolvedValue(undefined);
    const confirm = jest.spyOn(handler as any, 'confirmOrderPaid').mockResolvedValue(undefined);
    return { handler, prisma, orderFlow, runner, cancel, confirm };
  };

  it.each([
    ['APPROVED', 'succeeded'],
    ['DECLINED', 'failed'],
    ['VOIDED', 'cancelled'],
  ])('%s usa el cierre del abono y nunca confirma ni cancela la venta', async (wompi, status) => {
    const h = make();
    await h.handler.applyWompiTransaction({ id: 'w-1', reference: 'vendix_4_1_502', status: wompi });
    expect(h.runner.runInStoreContext).toHaveBeenCalledWith(4, expect.any(Function));
    expect(h.orderFlow.settleOnlineCreditPayment).toHaveBeenCalledWith(
      expect.objectContaining({ paymentId: 502, orderId: 1, storeId: 4, status }),
    );
    expect(h.prisma.$transaction).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.confirm).not.toHaveBeenCalled();
  });
});

describe('Vencimiento del tramo en línea de un abono', () => {
  const HOUR = 60 * 60 * 1000;
  const run = async (payment: any, lookup: () => Promise<any>) => {
    const webhook: any = {
      applyWompiTransaction: jest.fn(async () => 'succeeded'),
      expireCreditOnlinePayment: jest.fn(async () => true),
    };
    const findMany = jest.fn(async () => [payment]);
    const service = new WompiReconciliationService(
      { withoutScope: () => ({ payments: { findMany } }) } as any,
      { getClient: () => ({ getTransactionsByReference: jest.fn(lookup) }) } as any,
      { decryptConfig: () => ({ public_key: 'pk', private_key: 'sk' }) } as any,
      webhook,
    );
    await service.reconcilePendingWompiPayments();
    return { webhook, findMany };
  };
  const aged = (ms: number, extra = {}) => creditLeg({ created_at: new Date(Date.now() - ms), ...extra });
  const none = async () => ({ data: [] });
  const pending = async () => ({ data: [{ id: 'w-1', status: 'PENDING', created_at: new Date() }] });
  const down = async () => { throw new Error('fetch failed'); };

  it.each([
    ['Wompi no lo conoce tras 40 minutos', 40 * 60 * 1000, none, true],
    ['Wompi no lo conoce a los 10 minutos', 10 * 60 * 1000, none, false],
    ['sigue pendiente a las 5 horas', 5 * HOUR, pending, false],
    ['sigue pendiente a las 25 horas', 25 * HOUR, pending, true],
    ['Wompi no responde a las 25 horas', 25 * HOUR, down, false],
    ['Wompi no responde a las 73 horas', 73 * HOUR, down, true],
  ])('%s', async (_name, age, lookup, expires) => {
    const { webhook } = await run(aged(age), lookup);
    expect(webhook.expireCreditOnlinePayment).toHaveBeenCalledTimes(expires ? 1 : 0);
  });

  it('un pago aprobado se aplica en vez de vencer', async () => {
    const { webhook } = await run(aged(30 * HOUR), async () => ({
      data: [{ id: 'w-1', status: 'APPROVED', created_at: new Date() }],
    }));
    expect(webhook.applyWompiTransaction).toHaveBeenCalledTimes(1);
    expect(webhook.expireCreditOnlinePayment).not.toHaveBeenCalled();
  });

  it('los demás pagos Wompi no vencen aquí', async () => {
    const { webhook } = await run(aged(2 * HOUR, { gateway_response: { payment_type: 'online' } }), none);
    expect(webhook.expireCreditOnlinePayment).not.toHaveBeenCalled();
  });
});
