import { PaymentGatewayService } from './payment-gateway.service';
import { WompiProcessor } from '../processors/wompi/wompi.processor';
import { PAYMENT_GATEWAYS } from '../connectors/payment-gateways';
import { PaymentConnectorsService } from '../connectors/payment-connectors.service';

describe('PaymentGatewayService.processReservedPosPayment', () => {
  const make = (overrides: Record<string, unknown> = {}) => {
    const payment: any = {
      id: 77, order_id: 12, amount: 11900, currency: 'COP', state: 'pending',
      gateway_reference: null, store_payment_method_id: 4,
      gateway_response: { payment_type: 'online' },
      orders: { id: 12, store_id: 3, customer_id: 5, currency: 'COP',
        grand_total: 11900, payments: [{ id: 77, state: 'pending', amount: 11900 }],
        state: 'pending_payment', channel: 'pos', active_financial_split_id: null },
      store_payment_method: { id: 4, state: 'enabled', custom_config: {},
        system_payment_method: { type: 'wompi', is_active: true } },
      ...overrides,
    };
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 12, state: 'pending_payment' }]),
      payments: {
        findFirst: jest.fn().mockResolvedValue(payment),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const prisma: any = {
      payments: { findFirst: jest.fn().mockResolvedValue({ order_id: 12 }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      $transaction: jest.fn((fn) => fn(tx)),
    };
    const validator: any = { validateOrder: jest.fn().mockResolvedValue({ valid: true, order: payment.orders }),
      validatePaymentMethod: jest.fn().mockResolvedValue(true),
      validatePaymentAmount: jest.fn().mockResolvedValue(true),
      validateCurrency: jest.fn().mockResolvedValue(true) };
    const encryption: any = { decryptConfig: jest.fn().mockReturnValue({ public_key: 'pk' }) };
    const gateway = new PaymentGatewayService(prisma, validator, {} as any, encryption);
    const processor: any = { isEnabled: jest.fn().mockReturnValue(true), processPayment: jest.fn().mockResolvedValue({
      success: true, status: 'pending', transactionId: 'wompi-tx',
      gatewayResponse: { id: 'wompi-tx', reference: 'vendix_3_12_77', status: 'PENDING' },
      nextAction: { type: 'await' },
    }) };
    gateway.registerProcessor('wompi', processor);
    return { gateway, prisma, tx, validator, processor, encryption };
  };

  it('uses only the reserved order amount/currency and a stable provider key', async () => {
    const { gateway, tx, validator, processor } = make();
    await gateway.processReservedPosPayment(77, 3, { wompi_payment_method: { type: 'NEQUI', phone_number: '3001234567' } });
    expect(tx.payments.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ gateway_reference: 'vendix_3_12_77' }),
    }));
    expect(validator.validatePaymentAmount).toHaveBeenCalledWith(11900, 12, 77);
    expect(processor.processPayment).toHaveBeenCalledWith(expect.objectContaining({
      orderId: 12, amount: 11900, currency: 'COP', storeId: 3,
      idempotencyKey: 'pos-reserved-77',
      metadata: expect.objectContaining({ reference: 'vendix_3_12_77' }),
    }));
  });

  describe('la tienda cambió de cuenta de Wompi con el cobro en camino (QUI-1405)', () => {
    const REFUSED = { errorCode: 'PAY_GATEWAY_CHARGE_IN_PROGRESS_001' };
    const NEQUI = { wompi_payment_method: { type: 'NEQUI', phone_number: '3001234567' } };
    /** Account A had the payment; the store now charges with B. */
    const retry = (previous: () => Promise<any>, overrides: Record<string, unknown> = {}) => {
      const made = make({
        gateway_reference: 'vendix_3_12_77',
        created_at: new Date('2026-12-26T08:00:00Z'),
        store_payment_method: { id: 4, state: 'enabled',
          custom_config: { public_key: 'b', private_key: 'b',
            previous_keys: [{ public_key: 'a', private_key: 'a', replaced_at: '2026-12-26T09:00:00Z' }] },
          system_payment_method: { type: 'wompi', is_active: true } },
        ...overrides,
      });
      const encryption: any = { decryptConfig: (config: unknown) => config };
      const lookup = jest.fn((config: any) => (config.public_key === 'a' ? previous() : Promise.resolve({ data: [] })));
      const factory: any = {
        getClient: (_key: string, config: any) => ({ getTransactionsByReference: () => lookup(config) }),
      };
      const processor = new WompiProcessor(factory, {} as any, encryption);
      const charge = jest.spyOn(processor, 'processPayment').mockResolvedValue({ success: true, status: 'pending' } as any);
      jest.spyOn(processor, 'isEnabled').mockReturnValue(true);
      made.gateway.registerProcessor('wompi', processor);
      return { ...made, lookup, charge, run: () => made.gateway.processReservedPosPayment(77, 3, NEQUI) };
    };

    it.each(['PENDING', 'APPROVED'])('con el pago %s en la cuenta anterior no cobra en la nueva', async (status) => {
      const { run, charge, prisma } = retry(async () => ({ data: [{ id: 'txn-a', status }] }));
      await expect(run()).rejects.toMatchObject(REFUSED);
      expect(charge).not.toHaveBeenCalled();
      expect(prisma.payments.updateMany).not.toHaveBeenCalled();
    });

    it('si no se puede consultar, tampoco, y dice si las llaves ya no sirven', async () => {
      const down = retry(async () => { throw new Error('timeout'); });
      await expect(down.run()).rejects.toMatchObject({ ...REFUSED, message: expect.stringContaining('Vuelve a intentar') });
      expect(down.charge).not.toHaveBeenCalled();
      const revoked = retry(async () => { throw Object.assign(new Error('no'), { statusCode: 401 }); });
      await expect(revoked.run()).rejects.toMatchObject({ ...REFUSED, message: expect.stringContaining('ya no acepta las llaves') });
      expect(revoked.charge).not.toHaveBeenCalled();
    });

    it('un rechazo en una cuenta no basta si otra no responde', async () => {
      const { run, charge, lookup } = retry(async () => { throw new Error('timeout'); });
      const ask = lookup.getMockImplementation()!;
      lookup.mockImplementation((config: any) => config.public_key === 'b'
        ? Promise.resolve({ data: [{ id: 'txn-b', status: 'DECLINED' }] } as any) : ask(config));
      await expect(run()).rejects.toMatchObject(REFUSED);
      expect(charge).not.toHaveBeenCalled();
    });

    it.each([[[]], [[{ id: 'txn-a', status: 'DECLINED' }]]])('si allí no se pagó (%j), cobra en la nueva', async (data) => {
      const { run, charge } = retry(async () => ({ data }));
      await run();
      expect(charge).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['empezó en la cuenta nueva', { created_at: new Date('2026-12-26T10:00:00Z') }],
      ['nunca se le había pedido a Wompi', { gateway_reference: null }],
    ])('no consulta si %s', async (_case, overrides) => {
      const { run, charge, lookup } = retry(async () => ({ data: [] }), overrides);
      await run();
      expect(lookup).not.toHaveBeenCalled();
      expect(charge).toHaveBeenCalledTimes(1);
    });
  });

  it('un cobro de hace 5 días reintentado hoy: tras cambiar de cuenta, «Cobrar» consulta la anterior y no cobra doble (QUI-1405)', async () => {
    const DAY = 24 * 60 * 60 * 1000;
    const keys = (account: string) => ({
      public_key: `pub_test_${account}`, private_key: `prv_test_${account}`,
      events_secret: `test_events_${account}`, integrity_secret: `test_integrity_${account}`, environment: 'SANDBOX',
    });
    const method: any = { id: 4, state: 'enabled', custom_config: keys('a'),
      system_payment_method: { type: 'wompi', is_active: true } };
    const row: any = { created_at: new Date(Date.now() - 5 * DAY), updated_at: new Date(Date.now() - 5 * DAY) };
    const { gateway, tx } = make({
      gateway_reference: 'vendix_3_12_77', created_at: row.created_at, store_payment_method: method,
    });
    tx.payments.updateMany.mockImplementation(async ({ data }: any) => Object.assign(row, data));

    const encryption: any = {
      decryptConfig: (config: unknown) => config, encryptConfig: (config: unknown) => config,
      maskConfig: (config: unknown) => config,
    };
    /** Only the account that charged knows the payment. */
    const inWompi: Record<string, any[]> = { pub_test_a: [], pub_test_b: [] };
    const factory: any = { getClient: (_key: string, config: any) => ({
      getTransactionsByReference: async () => ({ data: inWompi[config.public_key] }),
    }) };
    const processor = new WompiProcessor(factory, {} as any, encryption);
    jest.spyOn(processor, 'isEnabled').mockReturnValue(true);
    const charge = jest.spyOn(processor, 'processPayment').mockImplementation(async () => {
      // Wompi charged and its answer was lost.
      inWompi[method.custom_config.public_key].push({ id: 'txn', status: 'PENDING' });
      throw new Error('timeout');
    });
    gateway.registerProcessor('wompi', processor);
    const pay = () => gateway.processReservedPosPayment(77, 3, { wompi_payment_method: { type: 'PSE' } } as any);
    await expect(pay()).rejects.toThrow('timeout');

    const check = jest.spyOn(PAYMENT_GATEWAYS[0], 'check').mockResolvedValue({ result: 'accepted' });
    const connectors = new PaymentConnectorsService({
      withoutScope() { return this; },
      store_payment_methods: {
        findMany: async () => [{ ...method }],
        update: async ({ data }: any) => Object.assign(method, data),
        updateMany: async ({ data }: any) => Object.assign(method, data),
      },
      payments: { count: async ({ where }: any) =>
        where.OR.some((part: any) => Object.entries(part).every(([key, { gt }]: any) => row[key] > gt)) ? 1 : 0 },
      refunds: { count: async () => 0 },
    } as any, encryption);
    await connectors.connect('wompi', keys('b'));
    check.mockRestore();
    expect(method.custom_config.public_key).toBe('pub_test_b');

    await expect(pay()).rejects.toMatchObject({ errorCode: 'PAY_GATEWAY_CHARGE_IN_PROGRESS_001' });
    expect(charge).toHaveBeenCalledTimes(1);
    expect(inWompi.pub_test_b).toEqual([]);
  });

  it('rejects a split source before calling the processor', async () => {
    const { gateway, processor } = make({ orders: { id: 12, store_id: 3,
      customer_id: 5, currency: 'COP', grand_total: 11900,
      payments: [{ id: 77, state: 'pending', amount: 11900 }],
      channel: 'pos', active_financial_split_id: 9 } });
    await expect(gateway.processReservedPosPayment(77, 3, { wompi_payment_method: { type: 'CARD' } }))
      .rejects.toThrow();
    expect(processor.processPayment).not.toHaveBeenCalled();
  });

  // QUI-1533: the store registered this order from the chat and charges it like a counter sale.
  it.each([[5, true], [null, false]])('WhatsApp order with author %s: charged at the counter = %s', async (created_by_user_id, charged) => {
    const { gateway, processor } = make({ orders: { id: 12, store_id: 3,
      customer_id: 5, currency: 'COP', grand_total: 11900, state: 'pending_payment',
      payments: [{ id: 77, state: 'pending', amount: 11900 }],
      channel: 'whatsapp', created_by_user_id, active_financial_split_id: null } });
    await gateway.processReservedPosPayment(77, 3, { wompi_payment_method: { type: 'NEQUI' } }).catch(() => undefined);
    expect(processor.processPayment).toHaveBeenCalledTimes(charged ? 1 : 0);
  });

  it('rejects wallet substitution on a resumed reservation', async () => {
    const { gateway } = make({ store_payment_method: { id: 4, state: 'enabled',
      system_payment_method: { type: 'wallet', is_active: true } },
      gateway_reference: 'pos_wallet_3_12_77',
      gateway_response: { payment_type: 'online', wallet_id: 6 } });
    await expect(gateway.processReservedPosPayment(77, 3, { wallet_id: 7 }))
      .rejects.toThrow();
  });

  it('rejects a reservation that no longer matches the locked unpaid balance', async () => {
    const { gateway, processor } = make({ orders: { id: 12, store_id: 3,
      customer_id: 5, currency: 'COP', grand_total: 12000,
      payments: [{ id: 77, state: 'pending', amount: 11900 }],
      channel: 'pos', active_financial_split_id: null } });
    await expect(gateway.processReservedPosPayment(77, 3,
      { wompi_payment_method: { type: 'NEQUI' } })).rejects.toThrow();
    expect(processor.processPayment).not.toHaveBeenCalled();
  });
});
