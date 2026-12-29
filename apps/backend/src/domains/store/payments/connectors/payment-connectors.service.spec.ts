import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { PaymentEncryptionService } from '../services/payment-encryption.service';
import { DISCONNECTED_AT_KEY, LAST_CHECK_KEY, PAYMENT_GATEWAYS, PREVIOUS_KEYS_KEY } from './payment-gateways';
import { wompiAccounts } from '../processors/wompi/wompi-accounts';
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
  let openRefunds: number;
  let check: jest.SpyInstance;
  let prisma: any;
  let service: PaymentConnectorsService;
  const encryption = new PaymentEncryptionService({ get: () => 'a-test-key' } as any);

  beforeEach(() => {
    row = null;
    inFlight = 0;
    openRefunds = 0;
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
          if (same) write(data);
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
      refunds: { count: jest.fn(async () => openRefunds) },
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

  it('si otra ventana la conectó a la vez, cambia esas llaves en vez de fallar', async () => {
    prisma.store_payment_methods.create.mockImplementationOnce(async () => {
      active();
      throw Object.assign(new Error('unique'), { code: 'P2002' });
    });
    await expect(
      service.connect('wompi', { ...KEYS, events_secret: 'test_events_new' }),
    ).resolves.toMatchObject({ status: 'connected' });
    expect(prisma.store_payment_methods.create).toHaveBeenCalledTimes(1);
    expect(encryption.decryptConfig(row.custom_config, 'wompi').events_secret).toBe('test_events_new');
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
    await expect(service.connect('wompi', { private_key: 'prv_test_x' })).rejects.toThrow('no');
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

  it('al aceptar las llaves aclara que los secretos no se comprueban', async () => {
    active();
    const { ok, message } = await service.test('wompi');
    expect(ok).toBe(true);
    expect(message).toContain('no se pueden comprobar');
  });

  it('dice qué se afecta antes de desconectar', async () => {
    active();
    openRefunds = 1;
    expect(await service.disconnectImpact('wompi')).toEqual({
      method_enabled: true,
      pending_payments: { count: 2, amount: 50000 },
      open_refunds: 1,
      active_payment_links: 1,
    });
  });

  it('desconectar sin pagos en camino borra las llaves de una vez', async () => {
    active();
    const view = await service.disconnect('wompi');
    expect(row).toMatchObject({ state: 'requires_configuration', custom_config: null });
    expect(view).toMatchObject({ status: 'disconnected', keys_deleted_at: null });
  });

  it('Addi: un intento cerrado hace poco conserva las llaves para su aviso (QUI-1406)', async () => {
    row = { id: 1, state: 'enabled', custom_config: encryption.encryptConfig({ client_id: 'a' }, 'addi'), system_payment_method: { ...METHOD, type: 'addi' } };
    const view = await service.disconnect('addi');
    expect(view.keys_deleted_at).not.toBeNull();
    const [{ where }] = prisma.payment_links.count.mock.calls.at(-1);
    expect(where).not.toHaveProperty('status');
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

  it('con una devolución sin confirmar guarda las llaves hasta que se cierre', async () => {
    active();
    openRefunds = 1;
    await service.disconnect('wompi');
    row.custom_config[DISCONNECTED_AT_KEY] = new Date(Date.now() - 100 * HOUR).toISOString();
    await service.deleteOldKeys();
    expect(row.custom_config).not.toBeNull();
    openRefunds = 0;
    await service.deleteOldKeys();
    expect(row.custom_config).toBeNull();
  });

  it('las borra aunque alguien pulse «Desactivar» después de desconectar', async () => {
    active();
    inFlight = 1;
    await service.disconnect('wompi');
    row.state = 'disabled';
    row.custom_config[DISCONNECTED_AT_KEY] = new Date(Date.now() - 73 * HOUR).toISOString();
    await service.deleteOldKeys();
    expect(row).toMatchObject({ state: 'requires_configuration', custom_config: null });
  });

  it('un error con una tienda no detiene la limpieza de las demás', async () => {
    const old = new Date(Date.now() - 73 * HOUR).toISOString();
    prisma.store_payment_methods.findMany.mockResolvedValueOnce(
      [1, 2].map((id) => ({ id, custom_config: { [DISCONNECTED_AT_KEY]: old } })),
    );
    prisma.refunds.count.mockRejectedValueOnce(new Error('timeout'));
    prisma.store_payment_methods.updateMany = jest.fn();
    await service.deleteOldKeys();
    expect(prisma.store_payment_methods.updateMany).toHaveBeenCalledTimes(1);
    expect(prisma.store_payment_methods.updateMany.mock.calls[0][0].where.id).toBe(2);
  });

  describe('un pago sigue en camino según su último intento, no según cuándo se creó', () => {
    const DAY = 24 * HOUR;
    const NEXT = {
      ...KEYS,
      public_key: 'pub_test_next',
      private_key: 'prv_test_next',
      events_secret: 'test_events_next',
      integrity_secret: 'test_integrity_next',
    };
    /** One unpaid payment; answers what the database would for the filter it receives. */
    const payment = (createdDaysAgo: number, lastAttemptDaysAgo: number) => {
      const saved: Record<string, Date> = {
        created_at: new Date(Date.now() - createdDaysAgo * DAY),
        updated_at: new Date(Date.now() - lastAttemptDaysAgo * DAY),
      };
      const found = (where: any): number => {
        const matches = (part: any): boolean =>
          Object.entries(part).every(([key, value]: [string, any]) =>
            key === 'OR' ? value.some(matches) : key in saved ? saved[key] > value.gt : true,
          );
        return matches(where) ? 1 : 0;
      };
      prisma.payments.count.mockImplementation(async ({ where }: any) => found(where));
      prisma.payments.aggregate.mockImplementation(async ({ where }: any) => ({
        _count: { id: found(where) },
        _sum: { amount: found(where) * 50000 },
      }));
    };

    describe.each([
      ['creado hace 5 días y reintentado hoy', 5, 0, true],
      ['creado y con último intento hace 5 días', 5, 5, false],
      ['creado hoy', 0, 0, true],
    ])('%s', (_case, created, lastAttempt, onItsWay) => {
      beforeEach(() => {
        active();
        payment(created, lastAttempt);
      });

      it(`al cambiar de cuenta ${onItsWay ? 'conserva' : 'borra'} las llaves anteriores`, async () => {
        await service.connect('wompi', NEXT);
        const accounts = wompiAccounts(row.custom_config, encryption).map(({ config }) => config);
        expect(accounts).toEqual(onItsWay ? [NEXT, KEYS] : [NEXT]);
      });

      it(`al desconectar ${onItsWay ? 'lo avisa y conserva' : 'no lo avisa y borra'} las llaves`, async () => {
        const { pending_payments } = await service.disconnectImpact('wompi');
        expect(pending_payments).toEqual(onItsWay ? { count: 1, amount: 50000 } : { count: 0, amount: 0 });
        await service.disconnect('wompi');
        expect(row.custom_config !== null).toBe(onItsWay);
      });
    });
  });

  describe('al conectar otra cuenta', () => {
    const OTHER = {
      ...KEYS,
      public_key: 'pub_test_other',
      private_key: 'prv_test_other',
      events_secret: 'test_events_other',
      integrity_secret: 'test_integrity_other',
    };

    it.each(['private_key', 'events_secret', 'integrity_secret'])(
      'sin escribir %s no guarda ni prueba con el de la cuenta anterior',
      async (blank) => {
        active();
        const before = JSON.stringify(row);
        const input = { ...OTHER, [blank]: '' };
        await expect(service.connect('wompi', input)).rejects.toThrow('Falta');
        await expect(service.test('wompi', input)).rejects.toThrow('Falta');
        expect(check).not.toHaveBeenCalled();
        expect(JSON.stringify(row)).toBe(before);
      },
    );

    it.each([['desconectando antes', true], ['cambiando las llaves', false]])(
      '%s, con un pago en camino conserva las de la anterior y las borra a los 3 días',
      async (_how, disconnectFirst) => {
        active();
        inFlight = 1;
        if (disconnectFirst) await service.disconnect('wompi');
        const view = await service.connect('wompi', OTHER);
        expect(view).toMatchObject({ status: 'connected', keys_deleted_at: null });
        expect(JSON.stringify(view)).not.toContain(PREVIOUS_KEYS_KEY);
        expect(row.custom_config[DISCONNECTED_AT_KEY]).toBeUndefined();
        const [current, previous] = wompiAccounts(row.custom_config, encryption);
        expect(current.config).toEqual(OTHER);
        expect(previous.config).toEqual(KEYS);
        expect(JSON.stringify(row.custom_config)).not.toContain('secret1');

        await service.test('wompi');
        await service.deleteOldKeys();
        expect(row.custom_config[PREVIOUS_KEYS_KEY]).toHaveLength(1);
        row.custom_config[PREVIOUS_KEYS_KEY][0].replaced_at = new Date(Date.now() - 73 * HOUR).toISOString();
        await service.deleteOldKeys();
        expect(row.custom_config[PREVIOUS_KEYS_KEY]).toBeUndefined();
        expect((await service.list())[0].status).toBe('connected');
      },
    );

    describe('al pasar de pruebas a producción', () => {
      const LIVE = {
        public_key: 'pub_prod_x',
        private_key: 'prv_prod_x',
        events_secret: 'prod_events_x',
        integrity_secret: 'prod_integrity_x',
        environment: 'PRODUCTION',
      };
      const publicKeys = () =>
        wompiAccounts(row.custom_config, encryption).map(({ config }) => config.public_key);

      it.each([['desconectando antes', true], ['cambiando las llaves', false]])(
        '%s, no conserva las de pruebas aunque haya pagos en camino',
        async (_how, disconnectFirst) => {
          active();
          inFlight = 1;
          if (disconnectFirst) await service.disconnect('wompi');
          await service.connect('wompi', LIVE);
          expect(publicKeys()).toEqual([LIVE.public_key]);
        },
      );

      it('las de producción se conservan aunque en medio haya estado en pruebas', async () => {
        inFlight = 1;
        await service.connect('wompi', LIVE);
        await service.connect('wompi', KEYS);
        expect(publicKeys()).toEqual([KEYS.public_key, LIVE.public_key]);
        await service.connect('wompi', { ...LIVE, public_key: 'pub_prod_y' });
        expect(publicKeys()).toEqual(['pub_prod_y', LIVE.public_key]);
      });
    });

    it('sin nada en camino no guarda las anteriores', async () => {
      active();
      await service.connect('wompi', OTHER);
      expect(row.custom_config[PREVIOUS_KEYS_KEY]).toBeUndefined();
      expect(row.custom_config.public_key).toBe(OTHER.public_key);
    });

    it('cambiar los secretos de la misma cuenta no conserva los anteriores', async () => {
      active();
      inFlight = 1;
      await service.connect('wompi', { ...KEYS, events_secret: 'test_events_new' });
      expect(row.custom_config[PREVIOUS_KEYS_KEY]).toBeUndefined();
    });
  });

  it.each(PAYMENT_GATEWAYS.map((gateway) => [gateway.type, gateway] as const))(
    '%s: cada campo secreto se cifra y se oculta',
    (type, gateway) => {
      const secrets = gateway.fields.filter(({ secret }) => secret).map(({ key }) => key);
      expect([...encryption.getSensitiveKeys(type)].sort()).toEqual(secrets.sort());
      expect(gateway.fields.find(({ key }) => key === gateway.account_key)?.secret).toBe(false);
    },
  );

  it('una pasarela que no existe responde que no existe', async () => {
    await expect(service.connect('otra', {})).rejects.toMatchObject({ errorCode: 'PAY_GATEWAY_NOT_FOUND_001' });
  });
});
