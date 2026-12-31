import { PaymentsService } from '../payments.service';
import { WompiProcessor } from '../processors/wompi/wompi.processor';
import { PaymentGatewayService } from './payment-gateway.service';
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
    await h.handler.applyWompiTransaction({ id: 'w-1', reference: 'vendix_4_1_502', status: wompi }, 4);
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

  it.each(['failed', 'cancelled', 'partially_refunded', 'refunded'])('sin aprobar y ya cerrado aquí (%s) se sigue consultando: si Wompi lo aprobó se aplica, y nunca vence otra vez', async (state) => {
    const discarded = { state, paid_at: null };
    const paid = await run(aged(2 * HOUR, discarded), async () => ({
      data: [{ id: 'w-1', status: 'APPROVED', created_at: new Date() }],
    }));
    expect(paid.webhook.applyWompiTransaction).toHaveBeenCalledTimes(1);
    const [query] = paid.findMany.mock.calls[0] as any[];
    // Nunca aprobado y, si está `failed`, cerrado aquí: lo que Wompi rechazó no
    // vuelve a la cola. Condiciones positivas: negar una ruta JSON ausente
    // descartaría en silencio pagos que sí hay que consultar.
    expect(query.where.OR).toContainEqual({
      paid_at: null, created_at: { gt: expect.any(Date) },
      gateway_response: { path: ['credit_payment_leg'], equals: true },
      OR: [
        { state: { not: 'failed' } },
        { gateway_response: { path: ['gateway_event', 'source'], equals: 'manual_discard' } },
        { gateway_response: { path: ['gateway_event', 'source'], equals: 'credit_online_expired' } },
      ],
    });

    const unpaid = await run(aged(2 * HOUR, discarded), none);
    expect(unpaid.webhook.expireCreditOnlinePayment).not.toHaveBeenCalled();
  });

  it('los demás pagos Wompi no vencen aquí', async () => {
    const { webhook } = await run(aged(2 * HOUR, { gateway_response: { payment_type: 'online' } }), none);
    expect(webhook.expireCreditOnlinePayment).not.toHaveBeenCalled();
  });
});

describe('Página del banco de un abono por PSE', () => {
  const BACK = 'https://tienda.example/admin/orders/1';
  const BANK = 'https://banco.example/pse';
  const txn = (extra: Record<string, unknown> = {}, status = 'PENDING') => ({
    id: 'w-1', status, payment_method_type: 'PSE', redirect_url: BACK,
    payment_method: { type: 'PSE', extra },
  });

  describe('al crear el pago', () => {
    // Reloj simulado: con el real, una máquina lenta agotaba la espera y el test fallaba.
    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    const start = async (answers: Array<() => Promise<any>>) => {
      const getTransaction = jest.fn(() => (answers.shift() ?? (async () => ({ data: txn() })))());
      const processor = new WompiProcessor({ getClient: () => ({ getTransaction }) } as any, {} as any, {} as any);
      jest.spyOn(processor, 'processPayment').mockResolvedValue({
        success: true, status: 'pending', transactionId: 'w-1', gatewayResponse: txn(),
        nextAction: { type: 'redirect', url: BACK },
      } as any);
      const updateMany = jest.fn(async (_args: any) => ({ count: 1 }));
      const payment = creditLeg({
        orders: { currency: 'COP' },
        store_payment_method: { system_payment_method: { type: 'wompi' } },
      });
      const gateway = new PaymentGatewayService(
        { payments: { findFirst: jest.fn(async () => payment), updateMany } } as any,
        {} as any, {} as any,
        { decryptConfig: () => ({ public_key: 'pk', private_key: 'sk' }) } as any,
      );
      gateway.registerProcessor('wompi', processor);
      const processing = gateway.processReservedCreditPayment(502, 4, {
        wompi_payment_method: { type: 'PSE' }, return_url: BACK,
      });
      // Límite real de la espera: 10 s, con una consulta por segundo.
      await jest.advanceTimersByTimeAsync(10_000);
      const result = await processing;
      return { result, updateMany, getTransaction, saved: updateMany.mock.calls.at(-1)![0].data };
    };

    it('la respuesta inicial no la trae: consulta hasta obtenerla y la guarda', async () => {
      const h = await start([
        async () => ({ data: txn() }),
        async () => { throw new Error('fetch failed'); },
        async () => ({ data: txn({ async_payment_url: BANK }) }),
      ]);
      expect(h.getTransaction).toHaveBeenCalledTimes(3);
      expect(h.updateMany).toHaveBeenCalledTimes(2);
      expect(h.saved.gateway_response).toMatchObject({
        credit_payment_leg: true,
        provider_response: { payment_method: { extra: { async_payment_url: BANK } } },
      });
      expect(h.result.status).toBe('pending');
    });

    it('si el banco no la entrega a tiempo, el pago sigue pendiente', async () => {
      const h = await start([]);
      expect(h.result).toMatchObject({ status: 'pending', transactionId: 'w-1' });
      expect(h.saved.gateway_response).not.toHaveProperty('nextAction');
    });

    it('si Wompi lo rechaza mientras se espera, devuelve el rechazo', async () => {
      const h = await start([async () => ({ data: txn({}, 'DECLINED') })]);
      expect(h.result).toMatchObject({ success: false, status: 'failed', transactionId: 'w-1' });
    });

    it('una consulta colgada no pasa del límite de tiempo', async () => {
      const h = await start([() => new Promise(() => undefined)]);
      expect(h.result.status).toBe('pending');
      expect(h.getTransaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('«Verificar pago» y «Descartar»', () => {
    const make = (lookup: () => Promise<any>, row: Record<string, unknown> = {}) => {
      const payment: any = creditLeg({
        transaction_id: 'w-1',
        store_payment_method: { custom_config: {}, system_payment_method: { type: 'wompi' } },
        orders: { stores: { id: 4 } },
        ...row,
      });
      const service: any = Object.create(PaymentsService.prototype);
      Object.assign(service, {
        logger: { log: jest.fn(), warn: jest.fn() },
        prisma: { payments: {
          findUnique: jest.fn(async () => ({ ...payment })),
          updateMany: jest.fn(async ({ data }: any) => { Object.assign(payment, data); return { count: 1 }; }),
        } },
        paymentEncryption: { decryptConfig: () => ({ public_key: 'pk', private_key: 'sk' }) },
        wompiClientFactory: { getClient: () => ({ getTransaction: lookup, getTransactionsByReference: lookup }) },
        webhookHandler: {
          applyWompiTransaction: jest.fn(async (t: any) => {
            if (t.status !== 'APPROVED') return null;
            payment.state = 'succeeded';
            payment.gateway_response = {
              ...payment.gateway_response, reconciliation_required: true, applied_amount: 10000,
            };
            return 'succeeded';
          }),
          discardCreditOnlinePayment: jest.fn(async () => { payment.state = 'failed'; return true; }),
        },
        validateUserAccess: jest.fn(async () => undefined),
      });
      return { service, payment };
    };

    it('verificar guarda la página del banco mientras sigue pendiente', async () => {
      const h = make(async () => ({ data: txn({ async_payment_url: BANK }) }));
      const result = await h.service.confirmCreditWompiPayment(502, { id: 33 });
      expect(result).toMatchObject({ state: 'pending', next_action: { url: BANK }, unapplied_amount: 0 });
      expect(result).not.toHaveProperty('transaction');
      expect(h.payment.gateway_response).toMatchObject({
        credit_payment_leg: true, provider_response: { id: 'w-1' },
      });
    });

    it('verificar informa lo que no cupo en el saldo', async () => {
      const h = make(async () => ({ data: txn({}, 'APPROVED') }));
      const result = await h.service.confirmCreditWompiPayment(502, { id: 33 });
      expect(result).toMatchObject({ state: 'succeeded', next_action: null, unapplied_amount: 20000 });
    });

    it.each(['confirmPosWompiPayment', 'confirmCreditWompiPayment'])(
      '%s dice la orden y si esta consulta aplicó el pago',
      async (confirm) => {
        const h = make(async () => ({ data: txn({}, 'APPROVED') }));
        await expect(h.service[confirm](502, { id: 33 })).resolves
          .toMatchObject({ order_id: 1, state: 'succeeded', alreadyConfirmed: false });
        await expect(h.service[confirm](502, { id: 33 })).resolves
          .toMatchObject({ order_id: 1, state: 'succeeded', alreadyConfirmed: true });
        const waiting = make(async () => ({ data: [] }));
        await expect(waiting.service[confirm](502, { id: 33 })).resolves
          .toMatchObject({ order_id: 1, state: 'pending' });
      },
    );

    it('descartar un pago pendiente lo cierra y registra quién lo hizo', async () => {
      const h = make(async () => ({ data: txn() }));
      const result = await h.service.discardCreditWompiPayment(502, { id: 33 });
      expect(h.service.webhookHandler.discardCreditOnlinePayment)
        .toHaveBeenCalledWith(expect.objectContaining({ id: 502 }), 33);
      expect(h.service.validateUserAccess).toHaveBeenCalledWith({ id: 33 }, 4);
      expect(result.state).toBe('failed');
    });

    it('descartar uno que ya se pagó lo aplica en vez de descartarlo', async () => {
      const h = make(async () => ({ data: txn({}, 'APPROVED') }));
      const result = await h.service.discardCreditWompiPayment(502, { id: 33 });
      expect(h.service.webhookHandler.discardCreditOnlinePayment).not.toHaveBeenCalled();
      expect(result.state).toBe('succeeded');
    });

    it('si Wompi no responde, no descarta a ciegas', async () => {
      const h = make(async () => { throw new Error('fetch failed'); });
      const error = await h.service.discardCreditWompiPayment(502, { id: 33 }).catch((e: any) => e);
      expect(error.errorCode).toBe('PAY_CREDIT_DISCARD_UNVERIFIED');
      expect(h.payment.state).toBe('pending');
    });

    it('solo acepta pagos en línea de un abono', async () => {
      const h = make(async () => ({ data: txn() }), { gateway_response: { payment_type: 'online' } });
      await expect(h.service.discardCreditWompiPayment(502, { id: 33 })).rejects.toThrow();
    });
  });
});
