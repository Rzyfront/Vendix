import * as bcrypt from 'bcrypt';
import { AuthService } from './auth.service';
import { AuditAction } from '../../common/audit/audit.service';
import { bucketHash } from '@common/utils/client-ip.util';
import {
  LOGIN_LOCKED_MESSAGE,
  loginAccountBucketKey,
  loginLockoutKeys,
} from '@common/utils/login-lockout.util';
import { TestLoginLockoutService } from '../../testing/fake-lockout-redis';
import { RequestContextService } from '@common/context/request-context.service';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { GeoIpService } from '@common/geoip/geoip.service';
import { buildMmdbFixture } from '../../testing/mmdb-fixture';
import { AdminPasswordUnlockService } from './services/admin-password-unlock.service';
import { UsersService as OrganizationUsersService } from '../organization/users/users.service';
import { StoreUserManagementService } from '../store/store-users/store-user-management.service';
import { UsersService as SuperadminUsersService } from '../superadmin/users/users.service';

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
    ip_address: '203.0.113.7',
    user_agent: 'Mozilla/5.0 (Windows NT 10.0) AppleWebKit Chrome/140.0 Safari/537.36',
  };
  const EDITED_AT = new Date('2026-01-15T10:00:00Z');
  let hash: string;
  let service: AuthService;
  let lockout: TestLoginLockoutService;
  let geoIp: GeoIpService;
  let geoIpDir: string;
  let geoIpPath: string;
  let account: any;
  let accounts: any[];
  let tokens: any[];
  /** Filas de auditoría de ingresos fallidos, la fuente del conteo sin Redis. */
  let failures: any[];
  let prisma: any;
  let email: { sendEmail: jest.Mock };
  let audit: { logAuth: jest.Mock };

  const SURFACES = ['panel', 'tienda'] as const;
  type Surface = (typeof SURFACES)[number];

  beforeAll(async () => {
    hash = await bcrypt.hash(PASSWORD, 4);
    // Base de ubicación de prueba: solo direcciones de documentación.
    geoIpDir = mkdtempSync(join(tmpdir(), 'geoip-'));
    geoIpPath = join(geoIpDir, 'fixture.mmdb');
    writeFileSync(
      geoIpPath,
      buildMmdbFixture([
        {
          network: '203.0.113.0/24',
          data: {
            city: { names: { en: 'Example City', es: 'Ciudad Ejemplo' } },
            subdivisions: [{ names: { en: 'Example Region', es: 'Región Ejemplo' } }],
            country: { names: { en: 'Example Country', es: 'País Ejemplo' } },
          },
        },
      ]),
    );
  });

  afterAll(() => rmSync(geoIpDir, { recursive: true, force: true }));

  beforeEach(async () => {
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
      updated_at: EDITED_AT,
      organizations: { id: 12, name: 'Org', slug: 'org', logo_url: null },
      store_users: [{ id: 1 }],
    };
    accounts = [account];
    tokens = [];
    failures = [];

    const matches = (where: any): any[] =>
      accounts.filter(
        (a) =>
          (!where.organization_id || where.organization_id === a.organization_id) &&
          (!where.email || (where.email.equals ?? where.email) === a.email) &&
          (!where.id ||
            (where.id.not !== undefined
              ? a.id !== where.id.not
              : (where.id.in ?? [where.id]).includes(a.id))) &&
          (!where.user_roles ||
            (a.user_roles ?? []).some(
              (r: any) => r.roles?.name !== where.user_roles.some.roles.name.not,
            )) &&
          (!where.state?.in || where.state.in.includes(a.state)) &&
          !where.state?.notIn?.includes(a.state),
      );
    const copy = (row?: any) => (row ? { ...row } : null);
    // Una transacción a la vez: equivale a retener la fila de la cuenta.
    let queue: Promise<unknown> = Promise.resolve();
    prisma = {
      users: {
        // Copias, como la base: lo leído no cambia con las escrituras posteriores.
        findMany: jest.fn(async ({ where }) => matches(where).map((a) => ({ ...a }))),
        findFirst: jest.fn(async ({ where }) => copy(matches(where)[0])),
        findUnique: jest.fn(async ({ where }) => copy(matches(where)[0])),
        update: jest.fn(async ({ where, data }) => {
          const row = matches(where)[0];
          const attempts = data.failed_login_attempts;
          return copy(
            Object.assign(row, data, {
              failed_login_attempts: attempts?.increment
                ? row.failed_login_attempts + attempts.increment
                : (attempts ?? row.failed_login_attempts),
            }),
          );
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
      user_settings: {
        findUnique: jest.fn(async () => ({ app_type: 'ORG_ADMIN', config: {} })),
      },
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
      audit_logs: {
        findFirst: jest.fn(async ({ where }) =>
          copy(
            failures
              .filter(
                (f) =>
                  f.user_id === where.user_id &&
                  f.action === where.action &&
                  f.created_at > where.created_at.gt &&
                  f.metadata[where.metadata.path[0]] === where.metadata.equals,
              )
              .at(-1),
          ),
        ),
        create: jest.fn(async ({ data }) => failures.push(data)),
      },
      store_api_keys: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      $transaction: jest.fn((run) => {
        const result = queue.then(() => run(prisma));
        queue = result.catch(() => undefined);
        return result;
      }),
    };
    email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
    audit = {
      logAuth: jest.fn(async (user_id, action, metadata) => {
        if (action === AuditAction.LOGIN_FAILED) {
          failures.push({ user_id, action, metadata, created_at: new Date() });
        }
      }),
    };
    lockout = new TestLoginLockoutService();
    geoIp = new GeoIpService();
    jest.spyOn((geoIp as any).logger, 'log').mockImplementation(() => undefined);
    // La base se lee de forma asíncrona: queda cargada antes de cada caso.
    await geoIp.load(geoIpPath);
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
      { generatePanelUI: jest.fn().mockResolvedValue({ panel_ui: {} }) } as never,
      { signUrl: jest.fn().mockResolvedValue(null) } as never,
      {} as never,
      {} as never,
      { newSessionKey: jest.fn(() => 'sid') } as never,
      {} as never,
      lockout,
      geoIp,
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
    await effects();
    return seen;
  }

  async function effects() {
    // Los efectos sobre la cuenta corren fuera de la respuesta.
    for (let i = 0; i < 30; i++) await Promise.resolve();
    await new Promise((done) => setImmediate(done));
  }

  /** Adelanta solo el reloj; los temporizadores siguen siendo reales. */
  function advance(minutes: number) {
    const now = Date.now();
    jest.useFakeTimers({
      doNotFake: [
        'setTimeout',
        'clearTimeout',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'nextTick',
        'queueMicrotask',
        'performance',
        'hrtime',
      ],
      now: now + minutes * 60_000,
    });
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
      expect(
        text.match(
          /203\.0\.113\.7 · Dispositivo: Chrome en Windows · Ubicación: Ciudad Ejemplo, Región Ejemplo, País Ejemplo \(aproximada\)/g,
        ),
      ).toHaveLength(5);
      // La licencia de la base pide atribución, discreta, al pie.
      expect(text).toContain('IP Geolocation by DB-IP (https://db-ip.com)');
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

    it('al vencer el bloqueo, otro error empieza de cero y el desbloqueo se audita una vez', async () => {
      await attempts(surface, 'ana@x.com', 5);
      advance(31);
      const seen: any[] = await attempts(surface, 'ana@x.com', 2);

      expect(seen.map((r) => r.status)).toEqual([401, 401]);
      expect(account).toMatchObject({ failed_login_attempts: 2, locked_until: null });
      expect(audited(AuditAction.ACCOUNT_UNLOCKED)).toHaveLength(1);
      expect(audited(AuditAction.ACCOUNT_UNLOCKED, 'lock_expired')).toHaveLength(1);
    });

    it('al vencer el bloqueo, el ingreso correcto también audita el desbloqueo', async () => {
      await attempts(surface, 'ana@x.com', 5);
      advance(31);
      expect(await attempt(surface, 'ana@x.com', PASSWORD)).toBe('dentro');

      expect(account).toMatchObject({ failed_login_attempts: 0, locked_until: null });
      expect(audited(AuditAction.ACCOUNT_UNLOCKED)).toHaveLength(1);
      expect(audited(AuditAction.ACCOUNT_UNLOCKED, 'lock_expired')).toHaveLength(1);
    });

    it('menos de 5 errores y un ingreso correcto no auditan ningún desbloqueo', async () => {
      await attempts(surface, 'ana@x.com', 4);
      expect(await attempt(surface, 'ana@x.com', PASSWORD)).toBe('dentro');
      expect(account.failed_login_attempts).toBe(0);
      expect(audited(AuditAction.ACCOUNT_UNLOCKED)).toHaveLength(0);
    });

    it.each([
      ['con Redis', false],
      ['sin Redis', true],
    ])('%s, un ingreso fallido no cambia la fecha de última edición', async (_, down) => {
      lockout.fakeRedis.down = down;
      await attempts(surface, 'ana@x.com', 6);
      advance(31);
      await attempts(surface, 'ana@x.com', 1);

      expect(account.failed_login_attempts).toBe(1);
      expect(account.updated_at).toBe(EDITED_AT);
      const writes = [...prisma.users.update.mock.calls, ...prisma.users.updateMany.mock.calls];
      expect(writes.length).toBeGreaterThan(0);
      for (const [{ data }] of writes) expect(data).not.toHaveProperty('updated_at');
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
      ['4 fallos de hace más de 2 horas', 4, 121, false],
      ['4 fallos sin Redis de hace más de 2 horas', 4, 121, true],
      ['un bloqueo ya vencido', 5, 31, false],
      ['un bloqueo sin Redis ya vencido', 5, 31, true],
    ])('sin Redis, %s no bloquea con un solo error', async (_, times, minutes, down) => {
      lockout.fakeRedis.down = down;
      await attempts(surface, 'ana@x.com', times);
      email.sendEmail.mockClear();
      lockout.fakeRedis.down = true;
      advance(minutes);

      await attempts(surface, 'ana@x.com', 1);
      expect(account).toMatchObject({ failed_login_attempts: 1, locked_until: null });
      expect(email.sendEmail).not.toHaveBeenCalled();

      await attempts(surface, 'ana@x.com', 4);
      expect(account.locked_until).not.toBeNull();
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
    });

    it('sin Redis, dos errores simultáneos tras un conteo vencido lo reinician una sola vez', async () => {
      await attempts(surface, 'ana@x.com', 4);
      lockout.fakeRedis.down = true;
      advance(121);
      await Promise.all([attempt(surface, 'ana@x.com'), attempt(surface, 'ana@x.com')]);
      await effects();
      expect(account.failed_login_attempts).toBe(2);
    });

    it('sin Redis, varios errores simultáneos bloquean una vez y envían un solo correo', async () => {
      lockout.fakeRedis.down = true;
      await Promise.all(Array.from({ length: 8 }, () => attempt(surface, 'ana@x.com')));
      await effects();
      expect(account.locked_until).not.toBeNull();
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(audited(AuditAction.ACCOUNT_LOCKED)).toHaveLength(1);
    });

    it('sin Redis, tras un ingreso correcto vuelve a haber 5 intentos', async () => {
      await attempts(surface, 'ana@x.com', 4);
      lockout.fakeRedis.down = true;
      expect(await attempt(surface, 'ana@x.com', PASSWORD)).toBe('dentro');
      await attempts(surface, 'ana@x.com', 1);
      expect(account).toMatchObject({ failed_login_attempts: 1, locked_until: null });
    });

    it('si Redis cae durante un bloqueo, sigue hasta su misma hora sin otro correo ni otro enlace', async () => {
      await attempts(surface, 'ana@x.com', 5);
      const lockedAt = Date.now();
      const token = sentToken();
      advance(5);
      lockout.fakeRedis.down = true;
      await attempts(surface, 'ana@x.com', 2);

      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(audited(AuditAction.ACCOUNT_LOCKED)).toHaveLength(1);
      expect(Math.abs(account.locked_until.getTime() - lockedAt - 30 * 60_000)).toBeLessThan(5000);
      expect(await attempt(surface, 'ana@x.com', PASSWORD)).toMatchObject({ status: 401 });
      await expect(reset(surface, token)).resolves.toBeDefined();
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

  it('sin Redis, los errores en la tienda no suman a los del panel de la misma cuenta', async () => {
    account.user_roles = ['owner', 'customer'].map((name) => ({
      roles: { name, role_permissions: [] },
    }));
    await attempts('tienda', 'ana@x.com', 4);
    lockout.fakeRedis.down = true;
    await attempts('panel', 'ana@x.com', 1);
    expect(account).toMatchObject({ failed_login_attempts: 1, locked_until: null });
    expect(email.sendEmail).not.toHaveBeenCalled();
  });

  it('sin Redis, los errores de un correo en otra organización no suman', async () => {
    use('tienda');
    const other = { ...account, id: 42, organization_id: 13 };
    accounts.push(other);
    await attempts('tienda', 'ana@x.com', 4);
    lockout.fakeRedis.down = true;
    prisma.stores.findUnique.mockResolvedValue({ id: 30, name: 'Otra', organization_id: 13 });
    await attempts('tienda', 'ana@x.com', 1);
    expect(other).toMatchObject({ failed_login_attempts: 1, locked_until: null });
    expect(account.failed_login_attempts).toBe(4);
    expect(email.sendEmail).not.toHaveBeenCalled();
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
  it('sin la base de ubicación, el correo dice «No disponible» y no atribuye', async () => {
    use('panel');
    jest.spyOn((geoIp as any).logger, 'warn').mockImplementation(() => undefined);
    await geoIp.load(join(geoIpDir, 'no-existe.mmdb'));
    await attempts('panel', 'ana@x.com', 5);
    const text: string = email.sendEmail.mock.calls[0][3];
    expect(text.match(/Ubicación: No disponible/g)).toHaveLength(5);
    expect(text).not.toContain('aproximada');
    expect(text).not.toContain('DB-IP');
  });

  /**
   * Como administrador, cuando le fijo una contraseña nueva a alguien con el
   * ingreso bloqueado, quiero que pueda entrar enseguida con ella.
   */
  describe('un administrador cambia la contraseña', () => {
    const ADMIN_ID = 7;
    const ADMIN_PASSWORD = 'Admin#Fija2026';

    function unlocker() {
      return new AdminPasswordUnlockService(lockout, audit as never, {
        withoutScope: () => prisma,
      } as never);
    }

    const PATHS: Record<string, () => Promise<unknown>> = {
      'organización · restablecer': () =>
        new OrganizationUsersService(
          prisma,
          {} as never,
          { logUpdate: jest.fn() } as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          unlocker(),
        ).resetPassword(41, {
          new_password: ADMIN_PASSWORD,
          confirm_password: ADMIN_PASSWORD,
        }),
      'organización · editar': () => {
        const users = new OrganizationUsersService(
          prisma,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          unlocker(),
        );
        jest
          .spyOn(users, 'findOne')
          .mockResolvedValue({ organization_id: 12, user_roles: [] } as never);
        return users.update(41, { password: ADMIN_PASSWORD } as never);
      },
      'tienda · restablecer': () => {
        const users = new StoreUserManagementService(
          prisma,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          unlocker(),
        );
        jest.spyOn(users, 'findOne').mockResolvedValue({} as never);
        return users.resetPassword(41, {
          new_password: ADMIN_PASSWORD,
          confirm_password: ADMIN_PASSWORD,
        });
      },
      'superadmin · editar': () =>
        new SuperadminUsersService(
          prisma,
          {} as never,
          {} as never,
          {} as never,
          {} as never,
          lockout,
          audit as never,
          unlocker(),
        ).update(41, { password: ADMIN_PASSWORD } as never),
    };

    async function asAdmin(path: string) {
      const context = jest
        .spyOn(RequestContextService, 'getContext')
        .mockReturnValue({ user_id: ADMIN_ID } as never);
      try {
        await PATHS[path]();
      } finally {
        context.mockRestore();
      }
    }

    describe.each(SURFACES)('%s', (surface) => {
      beforeEach(() => use(surface));

      it.each(Object.keys(PATHS))(
        '%s: desbloquea y se entra de inmediato con la nueva',
        async (path) => {
          account.email_verified = false;
          await attempts(surface, 'ana@x.com', 5);
          expect(await attempt(surface, 'ana@x.com', PASSWORD)).toMatchObject({
            status: 423,
          });

          await asAdmin(path);

          expect(account).toMatchObject({
            failed_login_attempts: 0,
            locked_until: null,
            // Solo el enlace del correo verifica el correo.
            email_verified: false,
            state: 'active',
          });
          expect(lockout.fakeRedis.keys()).toEqual([]);
          // También se desconectan sus inteligencias artificiales (QUI-1385).
          expect(prisma.store_api_keys.updateMany).toHaveBeenCalledWith({
            where: expect.objectContaining({
              acting_user_id: 41,
              revoked_at: null,
              prefix: { startsWith: 'vdx_mcp_' },
            }),
            data: { revoked_at: expect.any(Date) },
          });
          const unlocked = audited(
            AuditAction.ACCOUNT_UNLOCKED,
            'admin_password_change',
          );
          expect(unlocked).toHaveLength(1);
          expect(unlocked[0][0]).toBe(41);
          expect(unlocked[0][2]).toMatchObject({
            unlocked_by: ADMIN_ID,
            organization_id: 12,
          });
          expect(await attempt(surface, 'ana@x.com', ADMIN_PASSWORD)).toBe(
            'dentro',
          );
        },
      );
    });

    it.each(Object.keys(PATHS))(
      '%s: una cuenta suspendida o archivada sigue igual',
      async (path) => {
        use('panel');
        for (const state of ['suspended', 'archived']) {
          account.state = state;
          await asAdmin(path);
          expect(account.state).toBe(state);
        }
      },
    );

    /** Bloqueo del panel y cubeta por cuenta de ese correo, de otra cuenta. */
    async function lockPanelOf(email: string) {
      const panel = loginLockoutKeys('panel', email);
      await lockout.fakeRedis
        .multi([
          ['set', panel.locked, '1', 'PX', 60_000],
          ['set', loginAccountBucketKey(email), '5', 'PX', 60_000],
        ])
        .exec();
      return [panel.locked, loginAccountBucketKey(email)];
    }

    it.each(Object.keys(PATHS))(
      '%s: un cliente no borra el bloqueo del panel ni la cubeta de su correo',
      async (path) => {
        use('tienda');
        await attempts('tienda', 'ana@x.com', 5);
        const foreign = await lockPanelOf('ana@x.com');

        await asAdmin(path);

        // Solo se borra lo de la tienda en línea de su organización.
        expect(lockout.fakeRedis.keys().sort()).toEqual([...foreign].sort());
        expect(await attempt('tienda', 'ana@x.com', ADMIN_PASSWORD)).toBe(
          'dentro',
        );
        expect(
          audited(AuditAction.ACCOUNT_UNLOCKED, 'admin_password_change'),
        ).toHaveLength(1);
      },
    );

    it.each(Object.keys(PATHS))(
      '%s: un cliente sin bloqueo propio no audita el bloqueo ajeno del panel',
      async (path) => {
        use('tienda');
        const foreign = await lockPanelOf('ana@x.com');

        await asAdmin(path);

        expect(lockout.fakeRedis.keys().sort()).toEqual([...foreign].sort());
        expect(audited(AuditAction.ACCOUNT_UNLOCKED)).toHaveLength(0);
      },
    );

    it.each(Object.keys(PATHS))(
      '%s: un usuario del panel sí borra el bloqueo del panel y su cubeta',
      async (path) => {
        use('panel');
        await lockPanelOf('ana@x.com');

        await asAdmin(path);

        expect(lockout.fakeRedis.keys()).toEqual([]);
        expect(
          audited(AuditAction.ACCOUNT_UNLOCKED, 'admin_password_change'),
        ).toHaveLength(1);
      },
    );

    it.each(Object.keys(PATHS))(
      '%s: otra cuenta del panel con el mismo correo conserva su bloqueo y su cubeta',
      async (path) => {
        use('panel');
        accounts.push({
          ...account,
          id: 42,
          organization_id: 13,
          main_store_id: 23,
          user_roles: [{ roles: { name: 'owner', role_permissions: [] } }],
        });
        const foreign = await lockPanelOf('ana@x.com');

        await asAdmin(path);

        expect(lockout.fakeRedis.keys().sort()).toEqual([...foreign].sort());
        expect(audited(AuditAction.ACCOUNT_UNLOCKED)).toHaveLength(0);
      },
    );

    it.each(Object.keys(PATHS))(
      '%s: sin bloqueo no audita ningún desbloqueo',
      async (path) => {
        use('panel');
        await asAdmin(path);
        expect(audited(AuditAction.ACCOUNT_UNLOCKED)).toHaveLength(0);
        expect(account.failed_login_attempts).toBe(0);
      },
    );
  });
});
