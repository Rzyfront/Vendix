import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { PaymentEncryptionService } from '../services/payment-encryption.service';
import { DISCONNECTED_AT_KEY, LAST_CHECK_KEY, PAYMENT_GATEWAYS } from './payment-gateways';
import { PaymentConnectorsService } from './payment-connectors.service';

const KEYS = {
  public_key: 'pub_test_abc',
  private_key: 'prv_test_secret1',
  events_secret: 'test_events_secret2',
  integrity_secret: 'test_integrity_secret3',
  environment: 'SANDBOX',
};
const METHOD = { id: 7, type: 'wompi', display_name: 'Wompi', is_active: true };
const HOUR = 60 * 60 * 1000;

/** One store with at most one Wompi row, over the real encryption. */
describe('PaymentConnectorsService (QUI-1405)', () => {
  let row: any;
  let inFlight: number;
  let check: jest.SpyInstance;
  let prisma: any;
  let service: PaymentConnectorsService;
  const encryption = new PaymentEncryptionService({ get: () => 'a-test-key' } as any);

  beforeEach(() => {
    row = null;
    inFlight = 0;
    jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(3);
    check = jest.spyOn(PAYMENT_GATEWAYS[0], 'check').mockResolvedValue({ result: 'accepted' });
    const write = (data: any) => {
      row = {
        ...row,
        ...data,
        ...(data.custom_config === Prisma.DbNull ? { custom_config: null } : {}),
      };
    };
    prisma = {
      withoutScope: () => prisma,
      store_payment_methods: {
        findMany: jest.fn(async () => (row ? [row] : [])),
        create: jest.fn(async ({ data }) => {
          row = { id: 1, ...data, system_payment_method: METHOD };
        }),
        update: jest.fn(async ({ data }) => write(data)),
        updateMany: jest.fn(async ({ where, data }) => {
          const same = JSON.stringify(where.custom_config.equals) === JSON.stringify(row.custom_config);
          if (same && (!where.state || where.state === row.state)) write(data);
        }),
      },
      system_payment_methods: {
        findMany: jest.fn(async () => [METHOD]),
        findFirst: jest.fn(async () => METHOD),
      },
      payments: {
        count: jest.fn(async () => inFlight),
        aggregate: jest.fn(async () => ({ _count: { id: 2 }, _sum: { amount: 50000 } })),
      },
      payment_links: { count: jest.fn(async () => 1) },
    };
    service = new PaymentConnectorsService(prisma, encryption);
  });

  afterEach(() => jest.restoreAllMocks());

  /** As the stores that already charge have it today. */
  const active = (extra: object = {}) => {
    row = {
      id: 1,
      state: 'enabled',
      custom_config: { ...encryption.encryptConfig(KEYS, 'wompi'), ...extra },
      system_payment_method: METHOD,
    };
  };

  it('una tienda que ya cobra aparece conectada, sin reconectar y sin mostrar secretos', async () => {
    active();
    const before = JSON.stringify(row);
    const [wompi] = await service.list();
    expect(wompi).toMatchObject({ status: 'connected', method_enabled: true, environment: { kind: 'test' } });
    expect(JSON.stringify(wompi)).not.toContain('secret1');
    expect(JSON.stringify(row)).toBe(before);
  });

  it('conectar guarda las llaves cifradas y deja el método apagado', async () => {
    const view = await service.connect('wompi', KEYS);
    expect(row.state).toBe('disabled');
    expect(row.store_id).toBe(3);
    expect(row.custom_config.private_key).not.toContain('prv_test');
    expect(view).toMatchObject({ status: 'connected', method_enabled: false });
  });

  it('cambiar una llave conserva las otras y no apaga el método', async () => {
    active();
    await service.connect('wompi', { ...KEYS, private_key: '', events_secret: 'test_events_new' });
    const saved = encryption.decryptConfig(row.custom_config, 'wompi');
    expect(saved).toMatchObject({ private_key: KEYS.private_key, events_secret: 'test_events_new' });
    expect(row.state).toBe('enabled');
  });

  it.each(['rejected', 'unreachable'] as const)('si Wompi responde %s no guarda nada', async (result) => {
    active();
    const before = JSON.stringify(row);
    check.mockResolvedValue({ result, message: 'no' });
    await expect(service.connect('wompi', { public_key: 'pub_test_x' })).rejects.toThrow('no');
    expect(JSON.stringify(row)).toBe(before);
  });

  it('no acepta llaves de pruebas en producción', async () => {
    await expect(service.connect('wompi', { ...KEYS, environment: 'PRODUCTION' })).rejects.toThrow('pub_prod_');
    expect(check).not.toHaveBeenCalled();
  });

  it('probar deja el problema en la tarjeta sin tocar llaves ni estado; sin respuesta no cambia nada', async () => {
    active();
    const keys = row.custom_config.private_key;
    check.mockResolvedValue({ result: 'unreachable', message: 'sin red' });
    expect((await service.test('wompi')).connector.status).toBe('connected');
    expect(row.custom_config[LAST_CHECK_KEY]).toBeUndefined();

    check.mockResolvedValue({ result: 'rejected', message: 'Wompi rechazó la llave privada.' });
    const { ok, connector } = await service.test('wompi');
    expect(ok).toBe(false);
    expect(connector).toMatchObject({ status: 'problem', problem: 'Wompi rechazó la llave privada.' });
    expect(row).toMatchObject({ state: 'enabled', custom_config: { private_key: keys } });
  });

  it('dice qué se afecta antes de desconectar', async () => {
    active();
    expect(await service.disconnectImpact('wompi')).toEqual({
      method_enabled: true,
      pending_payments: { count: 2, amount: 50000 },
      active_payment_links: 1,
    });
  });

  it('desconectar sin pagos en camino borra las llaves de una vez', async () => {
    active();
    const view = await service.disconnect('wompi');
    expect(row).toMatchObject({ state: 'requires_configuration', custom_config: null });
    expect(view).toMatchObject({ status: 'disconnected', keys_deleted_at: null });
  });

  it('con pagos en camino las guarda solo para confirmarlos y las borra a los 3 días', async () => {
    active();
    inFlight = 1;
    const view = await service.disconnect('wompi');
    expect(view).toMatchObject({ status: 'disconnected', values: {} });
    expect(view.keys_deleted_at).not.toBeNull();
    expect(row.state).toBe('requires_configuration');
    // Not reused when connecting again.
    await expect(service.connect('wompi', { public_key: 'pub_test_x' })).rejects.toThrow('Falta');

    await service.deleteOldKeys();
    expect(row.custom_config).not.toBeNull();
    row.custom_config[DISCONNECTED_AT_KEY] = new Date(Date.now() - 73 * HOUR).toISOString();
    await service.deleteOldKeys();
    expect(row.custom_config).toBeNull();
  });

  it('una pasarela que no existe responde que no existe', async () => {
    await expect(service.connect('otra', {})).rejects.toMatchObject({ errorCode: 'PAY_GATEWAY_NOT_FOUND_001' });
  });
});
