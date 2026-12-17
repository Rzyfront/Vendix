import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { AuditAction } from '../../common/audit/audit.service';
import { bucketHash } from '@common/utils/client-ip.util';
import { LOGIN_LOCKED_MESSAGE, loginAccountBucketKey } from '@common/utils/login-lockout.util';
import { TestLoginLockoutService } from '../../testing/fake-lockout-redis';

// Correo fuera del alcance: se comprueba qué se le pide enviar.
jest.mock('../../email/email.service', () => ({ EmailService: class {} }));

/**
 * QUI-1264 — como usuario del panel o cliente de una tienda, cuando mi cuenta
 * se bloquea por intentos fallidos quiero recibir un correo que me deje cambiar
 * la contraseña y entrar enseguida; y nadie puede averiguar con el ingreso si
 * mi correo tiene cuenta.
 */
describe('AuthService — bloqueo del ingreso (QUI-1264)', () => {
  const PASSWORD = 'Correcta#2026';
  const NEW_PASSWORD = 'Nueva#Clave2026';
  const CLIENT = {
    ip_address: '190.1.2.3',
    user_agent: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit Chrome/140.0 Safari/537.36',
  };
  let hash: string;
  let service: AuthService;
  let lockout: TestLoginLockoutService;
  let account: any;
  let accounts: any[];
  let tokens: any[];
  let prisma: any;
  let email: { sendEmail: jest.Mock };
  let audit: { logAuth: jest.Mock };

  const SURFACES = ['panel', 'tienda'] as const;
  type Surface = (typeof SURFACES)[number];

  beforeAll(async () => {
    hash = await bcrypt.hash(PASSWORD, 4);
  });

  beforeEach(() => {
    account = {
      id: 41,
      email: 'ana@x.com',
      first_name: 'Ana',
      password: hash,
      state: 'active',
      email_verified: true,
      organization_id: 12,
      main_store_id: 22,
      failed_login_attempts: 0,
      locked_until: null,
      updated_at: new Date(),
      organizations: { id: 12, name: 'Org', slug: 'org', logo_url: null },
      store_users: [{ id: 1 }],
    };
    accounts = [account];
    tokens = [];

    const matches = (where: any): any[] =>
      accounts.filter(
        (a) =>
          (!where.OR ||
            where.OR.some((or: any) => matches({ id: a.id, ...or }).length > 0)) &&
          (!where.updated_at || a.updated_at <= where.updated_at.lte) &&
          (where.failed_login_attempts?.gt === undefined ||
            a.failed_login_attempts > where.failed_login_attempts.gt) &&
          (where.failed_login_attempts?.gte === undefined ||
            a.failed_login_attempts >= where.failed_login_attempts.gte) &&
          (!where.email || (where.email.equals ?? where.email) === a.email) &&
          (!where.id || (where.id.in ?? [where.id]).includes(a.id)) &&
          (where.locked_until === undefined ||
            (where.locked_until === null
              ? !a.locked_until
              : a.locked_until && a.locked_until <= where.locked_until.lte)) &&
          (!where.state?.in || where.state.in.includes(a.state)) &&
          !where.state?.notIn?.includes(a.state),
      );
    prisma = {
      users: {
        findMany: jest.fn(async ({ where }) => matches(where)),
        findFirst: jest.fn(async ({ where }) => matches(where)[0] ?? null),
        findUnique: jest.fn(async ({ where }) => matches(where)[0] ?? null),
        update: jest.fn(async ({ where, data }) => {
          const row = matches(where)[0];
          const attempts = data.failed_login_attempts;
          return Object.assign(row, data, {
            failed_login_attempts: attempts?.increment
              ? row.failed_login_attempts + attempts.increment
              : (attempts ?? row.failed_login_attempts),
          });
        }),
        updateMany: jest.fn(async ({ where, data }) => {
          const found = matches(where);
          found.forEach((a) => Object.assign(a, data));
          return { count: found.length };
        }),
      },
      stores: {
        findUnique: jest.fn(async () => ({
          id: 22,
          name: 'Café Luna',
          organization_id: 12,
          timezone: 'America/Bogota',
        })),
        findFirst: jest.fn(async () => null),
      },
      store_users: { findFirst: jest.fn(async () => ({ store_id: 22 })) },
      login_attempts: { create: jest.fn() },
      user_settings: { findUnique: jest.fn(async () => null) },
      user_roles: { findFirst: jest.fn(async () => ({ id: 1 })), findMany: jest.fn(async () => []) },
      refresh_tokens: { create: jest.fn(), deleteMany: jest.fn() },
      password_reset_tokens: {
        updateMany: jest.fn(async ({ where, data }) => {
          const found = tokens.filter(
            (t) =>
              (where.id ? t.id === where.id : t.user_id === where.user_id) &&
              (where.used === undefined || t.used === where.used),
          );
          found.forEach((t) => Object.assign(t, data));
          return { count: found.length };
        }),
        create: jest.fn(async ({ data }) => {
          tokens.push({ id: tokens.length + 1, used: false, ...data });
        }),
        findUnique: jest.fn(async ({ where }) => {
          const token = tokens.find((t) => t.token === where.token);
          return token
            ? { ...token, users: { ...accounts.find((a) => a.id === token.user_id) } }
            : null;
        }),
      },
      $transaction: jest.fn((run) => run(prisma)),
    };
    email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
    audit = { logAuth: jest.fn().mockResolvedValue(undefined) };
    lockout = new TestLoginLockoutService();
    service = new AuthService(
      prisma,
      { sign: jest.fn(() => 'jwt') } as never,
      email as never,
      {
        getNames: jest.fn().mockResolvedValue({ storeName: 'Café Luna', organizationName: 'Org' }),
        getStoreBranding: jest.fn().mockResolvedValue({ primary_color: '#112233' }),
        getStoreEcommerceUrl: jest.fn().mockResolvedValue('https://luna.test'),
      } as never,
      { get: jest.fn() } as never,
      audit as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      lockout,
    );
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.useRealTimers());

  function use(surface: Surface) {
    account.user_roles = [
      { roles: { name: surface === 'panel' ? 'owner' : 'customer', role_permissions: [] } },
    ];
  }

  /** Lo que ve quien intenta ingresar. */
  async function attempt(surface: Surface, address: string, password = 'mala') {
    try {
      await (surface === 'panel'
        ? service.login({ email: address, password }, CLIENT)
        : service.loginCustomer({ email: address, password, store_id: 22 }, CLIENT));
      return 'dentro';
    } catch (error: any) {
      return { status: error.getStatus(), body: error.getResponse() };
    }
  }

  async function attempts(surface: Surface, address: string, times: number) {
    const seen: Awaited<ReturnType<typeof attempt>>[] = [];
    for (let i = 0; i < times; i++) seen.push(await attempt(surface, address));
    // Los efectos sobre la cuenta corren fuera de la respuesta.
    for (let i = 0; i < 30; i++) await Promise.resolve();
    await new Promise((done) => setImmediate(done));
    return seen;
  }

  const audited = (action: AuditAction, method?: string) =>
    audit.logAuth.mock.calls.filter(
      ([, a, meta]) => a === action && (!method || meta.method === method),
    );
  const sentToken = () =>
    /token=([0-9a-f]+)/.exec(email.sendEmail.mock.calls.at(-1)[3])![1];
  const reset = (surface: Surface, token: string, password = NEW_PASSWORD) =>
    surface === 'panel'
      ? service.resetPassword(token, password)
      : service.resetCustomerPassword(token, password, 22);

  describe.each(SURFACES)('%s', (surface) => {
    beforeEach(() => use(surface));

    it('el quinto fallo bloquea, envía un solo correo y lo audita; insistir no envía más', async () => {
      const seen: any[] = await attempts(surface, 'ana@x.com', 8);

      expect(seen.slice(0, 4).every((r) => r.status === 401)).toBe(true);
      for (const response of seen.slice(4)) {
        expect(response.status).toBe(423);
        expect(response.body).toEqual({
          error_code: 'AUTH_ACCOUNT_LOCKED_001',
          message: LOGIN_LOCKED_MESSAGE,
        });
      }
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      const [to, , html, text, , options] = email.sendEmail.mock.calls[0];
      expect(to).toBe('ana@x.com');
      expect(text).toContain(
        surface === 'panel' ? 'la organización Org' : 'la tienda Café Luna',
      );
      expect(text.match(/190\.1\.2\.3 · Dispositivo: Chrome en Windows/g)).toHaveLength(5);
      expect(text).toContain(
        surface === 'panel'
          ? '/auth/reset-owner-password?token='
          : 'https://luna.test/reset-password?token=',
      );
      // Marca: la tienda para sus clientes, Vendix para el panel.
      expect(html.includes('#112233')).toBe(surface === 'tienda');
      expect(options?.outbound_log?.store_id).toBe(surface === 'tienda' ? 22 : undefined);

      expect(account.failed_login_attempts).toBe(5);
      // En la tienda no se cortan las sesiones abiertas del cliente.
      if (surface === 'panel') {
        expect(account.locked_until.getTime()).toBeGreaterThan(Date.now());
      } else {
        expect(account.locked_until).toBeNull();
      }
      expect(audited(AuditAction.ACCOUNT_LOCKED)).toHaveLength(1);
      expect(audited(AuditAction.PASSWORD_RESET, 'account_locked_email')[0][2]).toMatchObject({
        email_sent: true,
        organization_id: 12,
        store_id: 22,
      });
    });

    it('un correo sin cuenta ve exactamente lo mismo, con el mismo trabajo, y no recibe correo', async () => {
      const compare = jest.spyOn(lockout, 'compareWithoutAccount');
      const settle = jest.spyOn(lockout, 'settle');
      const real = await attempts(surface, 'ana@x.com', 7);
      const settledReal = settle.mock.calls.length;
      email.sendEmail.mockClear();
      const unknown = await attempts(surface, 'nadie@x.com', 7);

      expect(unknown).toEqual(real);
      expect(compare).toHaveBeenCalledTimes(5);
      expect(settle.mock.calls.length - settledReal).toBe(settledReal);
      expect(email.sendEmail).not.toHaveBeenCalled();
    });

    it('bloqueada, la contraseña correcta tampoco entra', async () => {
      await attempts(surface, 'ana@x.com', 5);
      expect(await attempt(surface, 'ana@x.com', PASSWORD)).toMatchObject({ status: 423 });
      expect(prisma.refresh_tokens.create).not.toHaveBeenCalled();
    });

    it('el correo no demora la respuesta', async () => {
      email.sendEmail.mockReturnValue(new Promise(() => undefined));
      const seen: any[] = await attempts(surface, 'ana@x.com', 5);
      expect(seen[4].status).toBe(423);
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['rechaza', () => Promise.resolve({ success: false, error: 'bounce ana@x.com' })],
      ['lanza', () => Promise.reject(new Error('smtp down'))],
    ])('si el proveedor %s, el bloqueo sigue y queda registrado sin el correo', async (_, send) => {
      email.sendEmail.mockImplementation(send);
      await attempts(surface, 'ana@x.com', 5);

      expect(await attempt(surface, 'ana@x.com', PASSWORD)).toMatchObject({ status: 423 });
      const [, , meta] = audited(AuditAction.PASSWORD_RESET, 'account_locked_email')[0];
      expect(meta.email_sent).toBe(false);
      expect(meta.email_failure_reason).toMatch(/^provider_/);
      expect(meta.email_failure_reason).not.toContain('ana@x.com');
    });

    it('cambiar la contraseña desbloquea, verifica el correo, activa y cierra sesiones', async () => {
      account.state = 'pending_verification';
      account.email_verified = false;
      await attempts(surface, 'ana@x.com', 5);
      const exec = jest.spyOn(lockout.fakeRedis, 'multi');

      await reset(surface, sentToken());

      expect(account).toMatchObject({
        state: 'active',
        email_verified: true,
        failed_login_attempts: 0,
        locked_until: null,
      });
      expect(await bcrypt.compare(NEW_PASSWORD, account.password)).toBe(true);
      expect(prisma.refresh_tokens.deleteMany).toHaveBeenCalledWith({ where: { user_id: 41 } });
      expect(audited(AuditAction.ACCOUNT_UNLOCKED, 'password_reset')).toHaveLength(1);
      expect(exec.mock.calls.flat(3)).toContain(loginAccountBucketKey('ana@x.com'));
      // Vuelve a haber 5 intentos, sin esperar los 30 minutos.
      expect(await attempt(surface, 'ana@x.com')).toMatchObject({ status: 401 });
    });

    it('un enlace usado, vencido, reemplazado o de un correo anterior no funciona', async () => {
      const invalid = { errorCode: 'AUTH_RESET_TOKEN_001' };
      await attempts(surface, 'ana@x.com', 5);
      const first = sentToken();

      account.email = 'nuevo@x.com';
      await expect(reset(surface, first)).rejects.toMatchObject(invalid);
      account.email = 'ana@x.com';

      tokens[0].expires_at = new Date(Date.now() - 1);
      await expect(reset(surface, first)).rejects.toMatchObject(invalid);
      tokens[0].expires_at = new Date(Date.now() + 60_000);

      const second = await (service as any).issuePasswordResetToken(account);
      await expect(reset(surface, first)).rejects.toMatchObject(invalid);
      expect(account.password).toBe(hash);

      await reset(surface, second);
      await expect(reset(surface, second, 'Otra#Clave2026')).rejects.toMatchObject(invalid);
    });

    it.each(['suspended', 'archived', 'inactive'])(
      'una cuenta %s no recibe el correo ni se reactiva con un enlace previo',
      async (state) => {
        const token = await (service as any).issuePasswordResetToken(account);
        account.state = state;
        const seen: any[] = await attempts(surface, 'ana@x.com', 5);

        expect(seen[4].status).toBe(423);
        expect(email.sendEmail).not.toHaveBeenCalled();
        await expect(reset(surface, token)).rejects.toBeDefined();
        expect(account).toMatchObject({ state, password: hash });
      },
    );

    it('una cuenta suspendida entre abrir y guardar no cambia', async () => {
      const token = await (service as any).issuePasswordResetToken(account);
      prisma.$transaction.mockImplementation((run: any) => {
        account.state = 'suspended';
        return run(prisma);
      });
      await expect(reset(surface, token)).rejects.toMatchObject({
        errorCode: 'AUTH_RESET_TOKEN_001',
      });
      expect(account).toMatchObject({ state: 'suspended', password: hash });
    });

    it('un bloqueo vencido reinicia el conteo y queda auditado', async () => {
      account.failed_login_attempts = 5;
      account.locked_until = new Date(Date.now() - 1000);
      const [seen]: any[] = await attempts(surface, 'ana@x.com', 1);
      expect(seen.status).toBe(401);
      expect(account).toMatchObject({ failed_login_attempts: 1, locked_until: null });
      expect(audited(AuditAction.ACCOUNT_UNLOCKED, 'lock_expired')).toHaveLength(1);
    });

    it('sin Redis, la cuenta se bloquea igual y la respuesta no la delata', async () => {
      lockout.fakeRedis.down = true;
      email.sendEmail.mockReturnValue(new Promise(() => undefined));
      const real: any[] = await attempts(surface, 'ana@x.com', 7);
      const unknown = await attempts(surface, 'nadie@x.com', 7);

      expect(real.every((r) => r.status === 401)).toBe(true);
      expect(unknown).toEqual(real);
      expect(account.failed_login_attempts).toBe(5);
      expect(await attempt(surface, 'ana@x.com', PASSWORD)).toEqual(real[0]);
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['4 fallos de hace más de 2 horas', 4, 121],
      ['un bloqueo de la tienda en línea ya vencido', 5, 31],
    ])('sin Redis, %s no bloquea con un solo error', async (_, failures, minutes) => {
      lockout.fakeRedis.down = true;
      account.failed_login_attempts = failures;
      account.updated_at = new Date(Date.now() - minutes * 60_000);

      await attempts(surface, 'ana@x.com', 1);
      expect(account).toMatchObject({ failed_login_attempts: 1, locked_until: null });
      expect(email.sendEmail).not.toHaveBeenCalled();

      await attempts(surface, 'ana@x.com', 4);
      expect(account.locked_until).not.toBeNull();
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('sin Redis, los fallos recientes sí siguen contando', async () => {
      await attempts(surface, 'ana@x.com', 4);
      lockout.fakeRedis.down = true;
      await attempts(surface, 'ana@x.com', 1);
      expect(account.locked_until).not.toBeNull();
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('sin Redis, el ingreso correcto solo lo consulta una vez', async () => {
      lockout.fakeRedis.down = true;
      const run = jest.fn().mockResolvedValue('dentro');
      await expect(
        (service as any).runGuardedLogin('panel', 'ana@x.com', CLIENT, run),
      ).resolves.toBe('dentro');
      expect(lockout.fakeRedis.calls).toBe(1);
    });

    it('si no se puede guardar el intento, el bloqueo igual se avisa y se audita', async () => {
      prisma.users.update.mockRejectedValue(new Error('db'));
      await attempts(surface, 'ana@x.com', 5);
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(audited(AuditAction.ACCOUNT_LOCKED)).toHaveLength(1);
    });
  });

  it('el token del enlace lleva la huella del correo, no el correo', async () => {
    const token = await (service as any).issuePasswordResetToken(account);
    expect(token).toMatch(/^[0-9a-f]{96}$/);
    expect(token.endsWith(bucketHash('ana@x.com'))).toBe(true);
  });

  it('una cuenta de personal no se bloquea ni recibe correo por intentos en la tienda en línea', async () => {
    use('panel');
    const seen: any[] = await attempts('tienda', 'ana@x.com', 5);
    expect(seen[4].status).toBe(423);
    expect(account.locked_until).toBeNull();
    expect(email.sendEmail).not.toHaveBeenCalled();
  });

  it('la contraseña correcta en otra tienda no cuenta como intento fallido', async () => {
    use('panel');
    prisma.stores.findUnique.mockResolvedValue(null);
    for (let i = 0; i < 7; i++) {
      await expect(
        service.login(
          { email: 'ana@x.com', password: PASSWORD, store_slug: 'otra' } as any,
          CLIENT,
        ),
      ).rejects.toMatchObject({ errorCode: 'AUTH_CREDENTIALS_001' });
    }
    expect(account.failed_login_attempts).toBe(0);
    expect(email.sendEmail).not.toHaveBeenCalled();
  });

  it.each([
    ['de su organización', 12, 'la tienda Sede Norte', 33],
    ['de otra organización', 99, 'la organización Org', 22],
  ])('panel con una tienda %s: el correo nombra dónde fue el intento', async (_, org, place, storeId) => {
    use('panel');
    prisma.stores.findFirst.mockResolvedValue({
      id: 33,
      name: 'Sede Norte',
      organization_id: org,
      organizations: { slug: 'org' },
    });
    for (let i = 0; i < 5; i++) {
      await service
        .login({ email: 'ana@x.com', password: 'mala', store_slug: 'norte' } as any, CLIENT)
        .catch(() => undefined);
    }
    await new Promise((done) => setImmediate(done));

    expect(email.sendEmail.mock.calls[0][3]).toContain(place);
    expect(audited(AuditAction.ACCOUNT_LOCKED)[0][2]).toMatchObject({ store_id: storeId });
  });

  it('varias cuentas del panel: el selector exige la contraseña y el bloqueo avisa una vez', async () => {
    use('panel');
    accounts.push({
      ...account,
      id: 42,
      organization_id: 13,
      organizations: { id: 13, name: 'Otra', slug: 'otra', logo_url: null },
    });
    expect(await attempt('panel', 'ana@x.com', PASSWORD)).toMatchObject({ status: 300 });
    const seen: any[] = await attempts('panel', 'ana@x.com', 5);
    expect(seen.map((r) => r.status)).toEqual([401, 401, 401, 401, 423]);
    expect(email.sendEmail).toHaveBeenCalledTimes(1);
  });
});
