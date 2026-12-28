import { WompiController } from '../../controllers/wompi.controller';
import { WompiReconciliationService } from '../../services/wompi-reconciliation.service';
import { WompiWebhookValidatorService } from '../../services/wompi-webhook-validator.service';
import { startedInPreviousAccount, wompiLookup } from './wompi-accounts';
import { WompiProcessor } from './wompi.processor';

const keys = (account: string) => ({
  public_key: `pub_test_${account}`,
  private_key: `prv_test_${account}`,
  events_secret: `test_events_${account}`,
  integrity_secret: `test_integrity_${account}`,
  environment: 'SANDBOX',
});
const REFERENCE = 'vendix_3_50_1';
const PAID = {
  id: 'txn-a', reference: REFERENCE, status: 'APPROVED', amount_in_cents: 20000000,
  payment_method_type: 'CARD', created_at: '2026-12-26T10:00:00Z',
};
/** The store went from account A to account B with a payment on its way in A. */
const CONFIG = { ...keys('b'), previous_keys: [{ ...keys('a'), replaced_at: '2026-12-26T09:00:00Z' }] };
const encryption = { decryptConfig: (config: unknown) => config } as any;

/** Each account only answers for its own payments. */
const accountClient = (config: any) => ({
  config,
  getTransaction: jest.fn(async () => {
    if (config.private_key !== 'prv_test_a') throw Object.assign(new Error('not found'), { statusCode: 404 });
    return { data: PAID };
  }),
  getTransactionsByReference: jest.fn(async () => ({
    data: config.private_key === 'prv_test_a' ? [PAID] : [],
  })),
  voidTransaction: jest.fn(async () => ({ data: { status: 'VOIDED' } })),
  validateWebhookSignature: (event: any) => event.signature === config.events_secret,
  getAcceptanceTokens: jest.fn(async () => ({})),
});

describe('En qué cuentas puede estar un pago', () => {
  // A until 26-dic 09:00, B until 27-dic 09:00, now C.
  const accounts: any[] = [null, new Date('2026-12-26T09:00:00Z'), new Date('2026-12-27T09:00:00Z')].map(
    (replaced_at) => ({ config: {}, replaced_at }),
  );

  it.each([
    ['creado en A, aunque el último intento sea en B o en C', '2026-12-26T08:00:00Z', ['s', 's-previous-1', 's-previous-2'], true],
    ['creado en B: A ya no podía cobrarlo', '2026-12-26T10:00:00Z', ['s', 's-previous-2'], true],
    ['creado en C', '2026-12-27T10:00:00Z', ['s'], false],
    ['sin fecha: en todas', null, ['s', 's-previous-1', 's-previous-2'], true],
  ])('%s', async (_case, createdAt, expected, previous) => {
    const startedAt = createdAt ? new Date(createdAt) : null;
    const asked: string[] = [];
    const factory: any = {
      getClient: (key: string) => ({
        getTransactionsByReference: async () => (asked.push(key), { data: [] }),
      }),
    };
    await wompiLookup(factory, 's', accounts, startedAt).getTransactionsByReference('r');
    expect(asked).toEqual(expected);
    expect(startedInPreviousAccount(accounts, startedAt)).toBe(previous);
  });
});

describe('Cuentas de Wompi de una tienda (QUI-1405)', () => {
  let clients: Map<string, ReturnType<typeof accountClient>>;
  let factory: any;

  beforeEach(() => {
    clients = new Map();
    factory = {
      getClient: (_key: string, config: any) => {
        if (!clients.has(config.public_key)) clients.set(config.public_key, accountClient(config));
        return clients.get(config.public_key);
      },
    };
  });

  describe('aviso de Wompi', () => {
    let method: any;
    let ownPayments: jest.Mock;
    const validate = (signature: string) =>
      new WompiWebhookValidatorService(
        {
          withoutScope: () => ({
            store_payment_methods: { findFirst: async () => method },
            payments: { count: ownPayments },
          }),
        } as any,
        factory,
        encryption,
      ).validate({ data: { transaction: { reference: REFERENCE } }, signature });

    beforeEach(() => {
      method = { state: 'enabled', custom_config: CONFIG };
      ownPayments = jest.fn(async () => 1);
    });

    it.each(['disabled', 'requires_configuration'])('con el método en %s sigue confirmando', async (state) => {
      method = { state, custom_config: { ...keys('a'), disconnected_at: '2026-12-26T09:00:00Z' } };
      await expect(validate('test_events_a')).resolves.toEqual({ valid: true, storeId: 3 });
      await expect(validate('test_events_x')).resolves.toMatchObject({ valid: false });
    });

    it('acepta el de la cuenta anterior solo para un pago que ya venía en camino', async () => {
      await expect(validate('test_events_a')).resolves.toMatchObject({ valid: true });
      expect(ownPayments.mock.calls[0][0].where).toMatchObject({
        orders: { store_id: 3 },
        // 5 minutes more: one prepared during the change was saved after it.
        created_at: { lte: new Date('2026-12-26T09:05:00Z') },
      });
      ownPayments.mockResolvedValue(0);
      await expect(validate('test_events_a')).resolves.toMatchObject({ valid: false });
    });

    it('el de la cuenta actual no depende de eso', async () => {
      ownPayments.mockResolvedValue(0);
      await expect(validate('test_events_b')).resolves.toMatchObject({ valid: true });
    });
  });

  it('la revisión automática encuentra en la cuenta anterior el pago que venía en camino', async () => {
    const applyWompiTransaction = jest.fn(async () => 'succeeded');
    const service = new WompiReconciliationService({} as any, factory, encryption, { applyWompiTransaction } as any);
    const outcome = await (service as any).reconcileOne({
      id: 8, orders: { store_id: 3 }, gateway_reference: REFERENCE, transaction_id: null,
      store_payment_method: { custom_config: CONFIG },
    });
    expect(outcome).toBe('transitioned');
    expect(applyWompiTransaction).toHaveBeenCalledWith(PAID, 3, expect.anything());
  });

  it('al confirmar, solo la cuenta anterior tiene un límite de espera', async () => {
    const service = new WompiReconciliationService({} as any, factory, encryption, {
      applyWompiTransaction: async () => 'succeeded',
    } as any);
    await (service as any).reconcileOne({
      id: 8, store_id: 3, gateway_reference: REFERENCE, transaction_id: null,
      store_payment_method: { custom_config: CONFIG },
    });
    expect(clients.get('pub_test_a')!.getTransactionsByReference).toHaveBeenCalledWith(REFERENCE, 10_000);
    expect(clients.get('pub_test_b')!.getTransactionsByReference).toHaveBeenCalledWith(REFERENCE, undefined);
  });

  it('si la cuenta anterior no responde, no da el pago por no encontrado', async () => {
    factory.getClient('', keys('a')).getTransactionsByReference.mockRejectedValue(new Error('timeout'));
    const service = new WompiReconciliationService({} as any, factory, encryption, {} as any);
    const outcome = await (service as any).reconcileOne({
      id: 8, store_id: 3, gateway_reference: REFERENCE, transaction_id: null,
      store_payment_method: { custom_config: CONFIG },
    });
    expect(outcome).toBe('lookup_failed');
  });

  describe('la cuenta anterior ya no acepta sus llaves', () => {
    const DECLINED = { ...PAID, id: 'txn-b', status: 'DECLINED' };
    const reconcile = (created_at: Date) => {
      const applyWompiTransaction = jest.fn(async () => 'failed');
      const service = new WompiReconciliationService({} as any, factory, encryption, { applyWompiTransaction } as any);
      return (service as any).reconcileOne({
        id: 8, store_id: 3, gateway_reference: REFERENCE, transaction_id: null, created_at,
        store_payment_method: { custom_config: CONFIG },
      });
    };

    beforeEach(() => {
      const refused = Object.assign(new Error('unauthorized'), { statusCode: 401 });
      factory.getClient('', keys('a')).getTransactionsByReference.mockRejectedValue(refused);
      factory.getClient('', keys('b')).getTransactionsByReference.mockResolvedValue({ data: [DECLINED] });
    });

    it('un pago que empezó en la nueva se resuelve sin preguntarle', async () => {
      await expect(reconcile(new Date('2026-12-26T10:00:00Z'))).resolves.toBe('transitioned');
      expect(clients.get('pub_test_a')!.getTransactionsByReference).not.toHaveBeenCalled();
    });

    it.each([
      ['antes del cambio', '2026-12-26T08:00:00Z'],
      ['mientras se cambiaban las llaves', '2026-12-26T09:00:10Z'],
    ])('uno que empezó %s sigue sin darse por rechazado', async (_when, startedAt) => {
      await expect(reconcile(new Date(startedAt))).resolves.toBe('lookup_failed');
    });

    it('si no se sabe qué cuenta recibió el pago, la devolución no se le pide a la actual', async () => {
      const payment = {
        store_id: 3, transaction_id: PAID.id, gateway_reference: REFERENCE,
        created_at: new Date('2026-12-26T08:00:00Z'), store_payment_method: { custom_config: CONFIG },
      };
      const processor = new WompiProcessor(factory, { payments: { findFirst: async () => payment } } as any, encryption);
      const result = await processor.refundPayment(PAID.id, 200000);
      expect(result).toMatchObject({ success: false, status: 'failed' });
      expect(result.message).toContain('No se pudo consultar el pago en Wompi');
      expect(clients.get('pub_test_b')!.voidTransaction).not.toHaveBeenCalled();
    });
  });

  it.each([
    ['', REFERENCE],
    [' aunque el pago sea antiguo y no tenga referencia', null],
  ])('la devolución se le pide a la cuenta que recibió el pago%s', async (_case, gateway_reference) => {
    const payment = {
      store_id: 3, transaction_id: PAID.id, gateway_reference,
      store_payment_method: { custom_config: CONFIG },
    };
    const processor = new WompiProcessor(factory, { payments: { findFirst: async () => payment } } as any, encryption);
    (processor as any).voidConfirmDelayMs = 0;
    await processor.refundPayment(PAID.id, 200000);
    expect(clients.get('pub_test_a')!.voidTransaction).toHaveBeenCalledTimes(1);
    expect(clients.get('pub_test_b')!.voidTransaction).not.toHaveBeenCalled();
    expect(clients.get('pub_test_b')!.getTransactionsByReference).toHaveBeenCalledTimes(1);
  });

  it('desconectada no prepara cobros, aunque el método haya quedado en otro estado', async () => {
    const getDecryptedConfig = jest.fn();
    const controller = new WompiController(
      factory,
      {
        getEnabledForStore: async () => [
          { id: 1, state: 'disabled', gateway_connected: false, system_payment_method: { type: 'wompi' } },
        ],
        getDecryptedConfig,
      } as any,
      {} as any,
    );
    await expect(controller.preparePayment({ order_id: 1, amount: 1 })).rejects.toThrow('no está configurado');
    expect(getDecryptedConfig).not.toHaveBeenCalled();
  });
});
