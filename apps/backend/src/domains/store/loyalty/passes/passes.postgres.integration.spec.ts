import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Client } from 'pg';
import {
  PLATFORM_INCIDENT_RECOVERED_EVENT,
  type PlatformIncidentInput,
  PlatformIncidentService,
} from '@common/incidents';
import { PlatformAlertService } from '@common/platform-alerts/platform-alert.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../testing/destructive-e2e.guard';
import { LoyaltySecretsService } from '../loyalty-secrets.service';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { endOfColombiaDay } from './issuer-expiry';
import { IssuerHealthService } from './issuer-health.service';
import { IssuerResolver } from './issuer-resolver.service';
import { IssuerWatchJob } from './issuer-watch.job';
import { IssuersService } from './issuers.service';
import { PassIssuerRevokedError, PassPlatformError } from './pass-platform';
import { FakePassPlatform, fakeServiceAccount } from './pass-platform.fakes-spec';
import { PASS_SYNC_BACKOFF_MINUTES, PASS_SYNC_BATCH, PassSyncJob } from './pass-sync.job';

const MIGRATION = join(
  __dirname,
  '../../../../../prisma/migrations/20270626090900_loyalty_passes/migration.sql',
);

/** QUI-1492 — emisores, cola y vigilancia contra Postgres, con una billetera de prueba. */
describeDestructiveE2E('Emisores y cola de pases contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(60_000);
  const run = Date.now();
  const env = process.env.LOYALTY_ENCRYPTION_KEY;
  const prisma = new GlobalPrismaService();
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const incidents: PlatformIncidentInput[] = [];
  const logs: unknown[] = [];
  const secrets = new LoyaltySecretsService();
  const settings = new LoyaltySettingsService(prisma, audit as never);
  let google: FakePassPlatform;
  let health: IssuerHealthService;
  let issuers: IssuersService;
  let watch: IssuerWatchJob;
  const resolver = new IssuerResolver(prisma, settings);
  const newJob = () => new PassSyncJob(prisma, settings, health);
  const shops = {} as Record<'a' | 'b', { organization_id: number; store_id: number }>;
  const accounts = {} as Record<'a' | 'b', number>;
  let serial = 0;

  const wire = (
    platforms: FakePassPlatform[],
    reporter: Pick<PlatformIncidentService, 'report' | 'recover'> = {
      report: async (input) => {
        incidents.push(input);
        return { ticketNumber: null, created: true, emailed: 0 };
      },
      recover: async () => undefined,
    },
  ) => {
    health = new IssuerHealthService(
      prisma,
      secrets,
      reporter as never,
      { getPlatformOrganizationId: async () => shops.a.organization_id } as never,
      platforms,
    );
    issuers = new IssuersService(prisma, secrets, health, audit as never);
    watch = new IssuerWatchJob(settings, health, new PassSyncJob(prisma, settings, health));
  };

  /** Nada de esto lleva la clave, ni en claro ni cifrada. */
  const expectNoSecret = async (...values: unknown[]) => {
    const text = JSON.stringify(values);
    expect(text).not.toMatch(/PRIVATE KEY|_enc|v1:[0-9a-f]{24}:/);
    for (const { key_enc } of await prisma.loyalty_wallet_issuers.findMany({ select: { key_enc: true } })) {
      if (!key_enc?.startsWith('v1:')) continue;
      expect(text).not.toContain(key_enc);
      expect(text).not.toContain(secrets.decrypt(key_enc).split('\n')[5]);
    }
  };

  const newIssuer = (shop: 'a' | 'b' | null = null, more: { expires_on?: string } = {}) =>
    issuers.create(
      {
        label: shop ? `Propio ${shop}` : 'Vendix',
        organization_id: shop && shops[shop].organization_id,
        issuer_id: '3388000000000000001',
        service_account_secret: fakeServiceAccount().file,
        ...more,
      },
      5,
    );
  const activeIssuer = async (...args: Parameters<typeof newIssuer>) =>
    issuers.activate((await newIssuer(...args)).id, 5);

  const newPass = async (issuer_id: number, shop: 'a' | 'b' = 'a', platform = 'google') => {
    serial += 1;
    const card = await prisma.loyalty_cards.create({
      data: {
        account_id: accounts[shop],
        token_hash: `${run}${serial}`.padStart(64, '0'),
        token_enc: 'x',
        scan_code: `VXP${run}${serial}`,
        created_via: 'pos',
      },
    });
    return prisma.loyalty_passes.create({
      data: { card_id: card.id, platform, issuer_id, content_version: 1 },
    });
  };
  const passes = (ids: number[]) =>
    prisma.loyalty_passes.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' } });
  const switchOn = (on = true) => settings.updatePlatform({ enabled: on, google: on }, null);

  beforeAll(async () => {
    assertDisposableDatabase();
    process.env.LOYALTY_ENCRYPTION_KEY = 'k'.repeat(40);
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => void logs.push(args));
    }
    // La base del CI sale del esquema: aquí se agregan los índices parciales de la migración.
    const db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    await db.query(readFileSync(MIGRATION, 'utf8'));
    await db.end();

    for (const key of ['a', 'b'] as const) {
      const { id: organization_id } = await prisma.organizations.create({
        data: { name: `Pases ${key}`, slug: `pas-${key}-${run}`, email: `pas-${key}-${run}@example.com` },
      });
      const { id: store_id } = await prisma.stores.create({
        data: { name: `Pases ${key}`, slug: `pas-${key}-${run}`, organization_id, industries: ['retail'] },
      });
      shops[key] = { organization_id, store_id };
      const customer = await prisma.users.create({
        data: {
          organization_id, email: `pas-${key}-${run}@example.com`, username: `pas-${key}-${run}`,
          password: 'x', first_name: 'Cliente', last_name: 'Prueba',
        },
      });
      const program = await prisma.loyalty_programs.create({
        data: { organization_id, owner_store_id: store_id, name: 'Prueba' },
      });
      const version = await prisma.loyalty_program_versions.create({
        data: {
          program_id: program.id, version: 1, earn_mode: 'purchase', stamps_required: 8,
          reward_type: 'percent', reward_value: 10, claim_days: 30,
        },
      });
      accounts[key] = (
        await prisma.loyalty_accounts.create({
          data: {
            organization_id, program_id: program.id, customer_id: customer.id,
            cycle_version_id: version.id, enrolled_store_id: store_id,
          },
        })
      ).id;
      await settings.setAllowed(store_id, true, null);
      await prisma.store_loyalty_settings.update({ where: { store_id }, data: { enabled: true } });
    }
  });

  beforeEach(async () => {
    await prisma.loyalty_passes.deleteMany({ where: { card: { account_id: { in: Object.values(accounts) } } } });
    await prisma.loyalty_wallet_issuers.deleteMany({ where: { label: { in: ['Vendix', 'Propio a', 'Propio b', 'Otro'] } } });
    google = new FakePassPlatform();
    wire([google]);
    incidents.length = 0;
    logs.length = 0;
    await switchOn();
    audit.log.mockClear();
  });

  afterAll(async () => {
    await switchOn(false);
    jest.restoreAllMocks();
    if (env === undefined) delete process.env.LOYALTY_ENCRYPTION_KEY;
    else process.env.LOYALTY_ENCRYPTION_KEY = env;
    await prisma.$disconnect();
  });

  describe('emisores', () => {
    it('la clave entra cifrada y no vuelve a salir por ningún lado', async () => {
      const account = fakeServiceAccount('leer');
      const created = await issuers.create(
        { label: 'Vendix', issuer_id: '3388000000000000001', service_account_secret: account.file, expires_on: '2099-01-31' },
        5,
      );
      expect(created).toMatchObject({
        status: 'draft', service_account_email: account.email, expires_on: '2099-01-31', organization: null,
      });
      const row = await prisma.loyalty_wallet_issuers.findUniqueOrThrow({ where: { id: created.id } });
      expect(row.key_enc).toMatch(/^v1:/);
      expect(secrets.decrypt(row.key_enc!)).toBe(account.private_key);

      const answers = [
        created,
        await issuers.list(),
        await issuers.test(created.id),
        await issuers.activate(created.id, 5),
        await issuers.update(created.id, { label: 'Otro', service_account_secret: fakeServiceAccount().file }, 5),
        await issuers.deactivate(created.id, 5),
      ];
      await expectNoSecret(answers, audit.log.mock.calls, logs, incidents);
      expect(JSON.stringify([answers, audit.log.mock.calls])).not.toContain(account.private_key.split('\n')[5]);
      expect(audit.log.mock.calls.map(([entry]) => entry.action)).toEqual([
        'LOYALTY_ISSUER_CREATED', 'LOYALTY_ISSUER_ACTIVATED', 'LOYALTY_ISSUER_UPDATED', 'LOYALTY_ISSUER_DEACTIVATED',
      ]);
    });

    it('sin la clave del servidor no guarda nada', async () => {
      delete process.env.LOYALTY_ENCRYPTION_KEY;
      try {
        await expect(newIssuer()).rejects.toMatchObject({ errorCode: 'LOYALTY_ENCRYPTION_KEY_MISSING' });
      } finally {
        process.env.LOYALTY_ENCRYPTION_KEY = 'k'.repeat(40);
      }
      expect(await prisma.loyalty_wallet_issuers.count({ where: { label: 'Vendix' } })).toBe(0);
    });

    it('si después falta la clave del servidor, el motivo se entiende', async () => {
      const { id } = await newIssuer();
      delete process.env.LOYALTY_ENCRYPTION_KEY;
      try {
        await expect(issuers.test(id)).rejects.toMatchObject({ errorCode: 'LOYALTY_ISSUER_CHECK_FAILED' });
      } finally {
        process.env.LOYALTY_ENCRYPTION_KEY = 'k'.repeat(40);
      }
      expect((await issuers.list())[0].last_error).toMatch(/^Falta en el servidor la clave/);
    });

    it('la prueba dice si llegó a la billetera o solo firmó', async () => {
      const { id } = await newIssuer();
      expect(await issuers.test(id)).toMatchObject({ scope: 'connection', issuer: { status: 'testing' } });
      wire([]);
      expect(await issuers.test(id)).toMatchObject({ scope: 'signature' });
    });

    it('si la prueba siguiente falla, deja de decir «Probado»', async () => {
      const { id } = await newIssuer();
      await issuers.test(id);
      google.onCheck = () => {
        throw new PassPlatformError('Google no responde');
      };
      await expect(issuers.test(id)).rejects.toMatchObject({ errorCode: 'LOYALTY_ISSUER_CHECK_FAILED' });
      expect((await issuers.list())[0]).toMatchObject({ status: 'draft', last_error: 'Google no responde' });
      // Uno activo sigue activo: solo lo detiene el rechazo de la billetera.
      google.onCheck = () => undefined;
      await issuers.activate(id, 5);
      google.onCheck = () => {
        throw new PassPlatformError('Google no responde');
      };
      await expect(issuers.test(id)).rejects.toMatchObject({ errorCode: 'LOYALTY_ISSUER_CHECK_FAILED' });
      expect((await issuers.list())[0].status).toBe('active');
    });

    it('no activa uno que falla, y guarda el motivo sin el texto del error', async () => {
      const { id } = await newIssuer();
      google.onCheck = ({ private_key }) => {
        throw new Error(`rechazada ${private_key}`);
      };
      const error = await issuers.activate(id, 5).catch((e) => e);
      expect(error).toMatchObject({ errorCode: 'LOYALTY_ISSUER_CHECK_FAILED' });
      const [row] = await issuers.list();
      expect(row).toMatchObject({ status: 'draft', last_error: 'Falla inesperada (Error)' });
      await expectNoSecret(error.getResponse(), row, logs, audit.log.mock.calls);
    });

    it('no activa una clave vencida', async () => {
      const { id } = await newIssuer(null, { expires_on: '2020-01-01' });
      await expect(issuers.activate(id, 5)).rejects.toMatchObject({ errorCode: 'LOYALTY_ISSUER_CHECK_FAILED' });
    });

    it('uno activo para Vendix y uno por organización', async () => {
      await activeIssuer();
      await activeIssuer('a');
      await activeIssuer('b');
      await expect(activeIssuer()).rejects.toMatchObject({ errorCode: 'LOYALTY_ISSUER_ACTIVE_EXISTS' });
      await expect(activeIssuer('a')).rejects.toMatchObject({ errorCode: 'LOYALTY_ISSUER_ACTIVE_EXISTS' });
    });

    it('al activo solo se le cambia la clave por una que sirva', async () => {
      const { id } = await activeIssuer();
      const before = await prisma.loyalty_wallet_issuers.findUniqueOrThrow({ where: { id } });
      google.onCheck = () => {
        throw new PassPlatformError('Google no la acepta');
      };
      const change = { service_account_secret: fakeServiceAccount('nueva').file };
      const error = await issuers.update(id, change, 5).catch((e) => e);
      expect(error.getResponse()).toMatchObject({ details: { reason: 'Google no la acepta' } });
      expect(await prisma.loyalty_wallet_issuers.findUnique({ where: { id } })).toEqual(before);
      google.onCheck = () => undefined;
      expect(await issuers.update(id, change, 5)).toMatchObject({ status: 'active', expires_on: null });
    });
  });

  describe('corregir un emisor', () => {
    it('el activo no acepta una fecha ya vencida, pero una vieja no impide cambiar el nombre', async () => {
      const { id } = await activeIssuer(null, { expires_on: '2099-01-31' });
      const expired = { errorCode: 'LOYALTY_ISSUER_CHECK_FAILED' };
      const service_account_secret = fakeServiceAccount('nueva').file;
      await expect(issuers.update(id, { expires_on: '2020-01-01' }, 5)).rejects.toMatchObject(expired);
      await expect(
        issuers.update(id, { expires_on: '2020-01-01', service_account_secret }, 5),
      ).rejects.toMatchObject(expired);
      expect((await issuers.list())[0].expires_on).toBe('2099-01-31');
      await prisma.loyalty_wallet_issuers.update({
        where: { id }, data: { cert_expires_at: endOfColombiaDay('2020-01-01') },
      });
      expect(await issuers.update(id, { label: 'Otro', expires_on: '2020-01-01' }, 5)).toMatchObject({ label: 'Otro' });
    });

    it('el ID se corrige mientras no tenga tarjetas, y en uno activo solo por uno que sirva', async () => {
      const [first, second, third] = ['3388000000000000002', '3388000000000000003', '3388000000000000004'];
      const { id } = await newIssuer();
      await issuers.test(id);
      expect(await issuers.update(id, { issuer_id: first }, 5)).toMatchObject({ issuer_id: first, status: 'draft' });
      await issuers.activate(id, 5);
      google.onCheck = ({ issuer_id }) => {
        if (issuer_id === second) throw new PassPlatformError('Google no lo conoce');
      };
      await expect(issuers.update(id, { issuer_id: second }, 5)).rejects.toMatchObject({
        errorCode: 'LOYALTY_ISSUER_CHECK_FAILED',
      });
      await prisma.loyalty_wallet_issuers.update({ where: { id }, data: { last_error: 'Google no lo conoce' } });
      expect(await issuers.update(id, { issuer_id: third }, 5)).toMatchObject({
        issuer_id: third, status: 'active', last_error: null,
      });
      await newPass(id);
      await expect(issuers.update(id, { issuer_id: first }, 5)).rejects.toMatchObject({
        errorCode: 'LOYALTY_ISSUER_HAS_PASSES',
      });
      expect(await issuers.update(id, { issuer_id: third, label: 'Otro' }, 5)).toMatchObject({ label: 'Otro' });
    });
  });

  describe('qué emisor firma', () => {
    const resolve = (shop: 'a' | 'b') => resolver.resolve('google', shops[shop].store_id);

    it('el de la organización y, si no hay, el de Vendix', async () => {
      expect(await resolve('a')).toBeNull();
      const vendix = await activeIssuer();
      const own = await activeIssuer('a');
      expect((await resolve('a'))?.id).toBe(own.id);
      expect((await resolve('b'))?.id).toBe(vendix.id);
      await issuers.deactivate(own.id, 5);
      expect((await resolve('a'))?.id).toBe(vendix.id);
      await issuers.deactivate(vendix.id, 5);
      expect(await resolve('a')).toBeNull();
    });

    it('ninguno con Vendix, Google Wallet o la tienda apagados', async () => {
      await activeIssuer();
      await settings.updatePlatform({ enabled: false }, null);
      expect(await resolve('a')).toBeNull();
      await settings.updatePlatform({ enabled: true, google: false }, null);
      expect(await resolve('a')).toBeNull();
      await switchOn();
      await settings.setAllowed(shops.a.store_id, false, null);
      expect(await resolve('a')).toBeNull();
      expect(await resolve('b')).not.toBeNull();
      await settings.setAllowed(shops.a.store_id, true, null);
      expect(await resolve('a')).not.toBeNull();
    });

    it('un emisor de Apple en la base no firma, no se lista y su cola no corre', async () => {
      const { id } = await prisma.loyalty_wallet_issuers.create({
        data: { platform: 'apple', owner: 'platform', label: 'Otro', status: 'active', key_enc: 'x' },
      });
      const pass = await newPass(id, 'a', 'apple');
      expect(await resolve('a')).toBeNull();
      expect(await issuers.list()).toEqual([]);
      await expect(issuers.activate(id, 5)).rejects.toMatchObject({ errorCode: 'LOYALTY_ISSUER_NOT_FOUND' });
      expect(await newJob().runBatch()).toBe(0);
      expect((await passes([pass.id]))[0]).toMatchObject({ attempts: 0, synced_version: 0n });
    });
  });

  describe('cola de pases', () => {
    it('apagada no toma nada; encendida pone al día los pendientes', async () => {
      const issuer = await activeIssuer();
      const pass = await newPass(issuer.id);
      google.checked.length = 0;
      for (const off of [{ enabled: false, google: true }, { enabled: true, google: false }]) {
        await settings.updatePlatform(off, null);
        await newJob().handle();
        await watch.run();
      }
      expect([google.synced, google.checked, incidents]).toEqual([[], [], []]);
      expect(await passes([pass.id])).toEqual([pass]);

      await switchOn();
      await newJob().handle();
      expect(google.synced.map(({ id }) => id)).toEqual([pass.id]);
      expect((await passes([pass.id]))[0]).toMatchObject({
        synced_version: 1n, attempts: 0, next_attempt_at: null, last_error: null,
      });
      await newJob().handle();
      expect(google.synced).toHaveLength(1);
    });

    it('sin billetera conectada ni siquiera consulta la base', async () => {
      wire([]);
      const spy = jest.spyOn(settings, 'platform');
      expect(await newJob().runBatch()).toBe(0);
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    it('si la tarjeta cambia mientras se envía, vuelve a enviarse', async () => {
      const pass = await newPass((await activeIssuer()).id);
      google.onSync = async () => {
        google.onSync = () => undefined;
        await prisma.loyalty_passes.update({ where: { id: pass.id }, data: { content_version: { increment: 1 } } });
      };
      await newJob().handle();
      expect(google.synced.map(({ content_version }) => content_version)).toEqual([1n, 2n]);
      expect((await passes([pass.id]))[0].synced_version).toBe(2n);
    });

    it('dos servidores a la vez no envían el mismo pase', async () => {
      const issuer = await activeIssuer();
      const ids: number[] = [];
      for (let i = 0; i < PASS_SYNC_BATCH + 5; i++) ids.push((await newPass(issuer.id)).id);
      google.onSync = () => new Promise((resolve) => setTimeout(resolve, 5));
      const taken = await Promise.all([newJob().runBatch(), newJob().runBatch(), newJob().runBatch()]);
      expect(taken.reduce((sum, count) => sum + count, 0)).toBe(ids.length);
      expect(google.synced.map(({ id }) => id).sort((x, y) => x - y)).toEqual(ids);
    });

    it('una falla espera cada vez más, no frena a los demás y no guarda el error crudo', async () => {
      const issuer = await activeIssuer();
      const [bad, good] = [await newPass(issuer.id), await newPass(issuer.id)];
      const { key_enc } = await prisma.loyalty_wallet_issuers.findUniqueOrThrow({ where: { id: issuer.id } });
      google.onSync = ({ id }) => {
        if (id === bad.id) throw new Error(`token ${secrets.decrypt(key_enc!)}`);
      };
      for (const [index, minutes] of [...PASS_SYNC_BACKOFF_MINUTES, 360].entries()) {
        const before = Date.now();
        await newJob().runBatch();
        const [row] = await passes([bad.id]);
        expect(row).toMatchObject({ attempts: index + 1, last_error: 'Falla inesperada (Error)', synced_version: 0n });
        const wait = (row.next_attempt_at!.getTime() - before) / 60_000;
        expect(wait).toBeGreaterThanOrEqual(minutes);
        expect(wait).toBeLessThan(minutes + 1);
        expect(await newJob().runBatch()).toBe(0);
        await prisma.loyalty_passes.update({ where: { id: bad.id }, data: { next_attempt_at: null } });
      }
      expect((await passes([good.id]))[0].synced_version).toBe(1n);
      expect(incidents.map(({ dedupeKey }) => dedupeKey)).toEqual([`loyalty-pass-sync:${issuer.id}`]);
      await expectNoSecret(incidents, logs, (await passes([bad.id]))[0].last_error);
    });

    it('un emisor rechazado se detiene solo; los demás siguen y con clave nueva se pone al día', async () => {
      const [rejected, other] = [await activeIssuer('a'), await activeIssuer('b')];
      const mine = [await newPass(rejected.id), await newPass(rejected.id)].map(({ id }) => id);
      const theirs = await newPass(other.id, 'b');
      google.onSync = ({ issuer_id }) => {
        if (issuer_id === rejected.id) throw new PassIssuerRevokedError('Google rechazó la clave');
      };
      await newJob().handle();
      expect(google.synced.filter(({ issuer_id }) => issuer_id === rejected.id)).toHaveLength(1);
      expect((await issuers.list()).find(({ id }) => id === rejected.id)).toMatchObject({
        status: 'revoked', last_error: 'Google rechazó la clave',
      });
      expect((await passes([theirs.id]))[0].synced_version).toBe(1n);
      for (const row of await passes(mine)) {
        expect(row).toMatchObject({ status: 'created', attempts: 0, next_attempt_at: null, synced_version: 0n });
      }
      // La tarjeta por enlace no cambia.
      expect(await prisma.loyalty_cards.count({ where: { passes: { some: { id: { in: mine } } }, revoked_at: null } })).toBe(2);
      expect(incidents).toEqual([expect.objectContaining({ severity: 'critical', organizationId: shops.a.organization_id })]);
      expect(await resolver.resolve('google', shops.a.store_id)).toBeNull();
      await expect(issuers.activate(rejected.id, 5)).rejects.toMatchObject({ errorCode: 'LOYALTY_ISSUER_REVOKED' });

      google.onSync = () => undefined;
      await issuers.update(rejected.id, { service_account_secret: fakeServiceAccount('nueva').file }, 5);
      expect(await newJob().runBatch()).toBe(0);
      await issuers.activate(rejected.id, 5);
      await newJob().handle();
      expect((await passes(mine)).map(({ synced_version }) => synced_version)).toEqual([1n, 1n]);
      await expectNoSecret(incidents, logs, audit.log.mock.calls);
    });

    it('un rechazo de la clave anterior no detiene la nueva', async () => {
      const { id } = await activeIssuer();
      const old = (await health.find(id))!;
      await issuers.update(id, { service_account_secret: fakeServiceAccount('nueva').file }, 5);
      await health.revoke(old, 'Google rechazó la clave');
      expect((await issuers.list())[0].status).toBe('active');
      expect(incidents).toEqual([]);
    });
  });

  describe('vigilancia diaria', () => {
    const morning = (day: string) => new Date(`${day}T08:00:00-05:00`);

    it('avisa una vez a los 60, 30, 15, 7 y 1 días y cuando ya venció', async () => {
      const { id } = await activeIssuer();
      await prisma.loyalty_wallet_issuers.update({
        where: { id }, data: { cert_expires_at: endOfColombiaDay('2027-06-30') },
      });
      const first = new Map<string, string>();
      const start = morning('2027-04-20').getTime();
      for (let day = 0; day < 75; day++) {
        const now = new Date(start + day * 86_400_000);
        incidents.length = 0;
        await watch.run(now);
        for (const incident of incidents) {
          // El servicio de incidentes no repite la misma `dedupeKey` mientras dura su plazo.
          if (!first.has(incident.dedupeKey)) first.set(incident.dedupeKey, now.toISOString().slice(0, 10));
          expect(incident.dedupeTtlSeconds).toBeGreaterThan(30 * 86_400);
          await expectNoSecret(incident);
        }
      }
      expect([...first.values()]).toEqual([
        '2027-05-01', '2027-05-31', '2027-06-15', '2027-06-23', '2027-06-29', '2027-07-01',
      ]);
    });

    /** Incidentes y bot reales; de mentira solo Redis, el correo y Telegram. */
    describe('con el bot de monitoreo', () => {
      const messages: string[] = [];
      let announced: unknown[] = [];
      let bot: PlatformAlertService;

      const fakeRedis = () => {
        const keys = new Map<string, { value: string; until: number }>();
        const get = (key: string) => {
          const entry = keys.get(key);
          return entry && entry.until > Date.now() ? entry : null;
        };
        return {
          get: async (key: string) => get(key)?.value ?? null,
          del: async (key: string) => Number(keys.delete(key)),
          set: async (key: string, value: string, mode: string, seconds?: number, only?: string) => {
            const current = get(key);
            if (only === 'NX' && current) return null;
            const until = mode === 'EX' ? Date.now() + seconds! * 1000 : (current?.until ?? Infinity);
            keys.set(key, { value, until });
            return 'OK';
          },
        };
      };

      beforeAll(async () => {
        // Dueño de los tickets.
        const name = 'super_admin';
        const role =
          (await prisma.roles.findFirst({ where: { name } })) ??
          (await prisma.roles.create({ data: { name, is_system_role: true } }));
        const user = await prisma.users.findFirstOrThrow({ where: { email: `pas-a-${run}@example.com` } });
        await prisma.users.update({ where: { id: user.id }, data: { state: 'active' } });
        await prisma.user_roles.create({ data: { user_id: user.id, role_id: role.id } });
      });

      beforeEach(async () => {
        await prisma.platform_alerts.deleteMany({ where: { error_type: 'loyalty_wallet' } });
        await prisma.support_tickets.deleteMany({ where: { source_channel: 'loyalty_wallet' } });
        messages.length = 0;
        const redis = fakeRedis() as never;
        const config = { get: (key: string) => (key === 'SUPPORT_INCIDENT_EMAILS' ? 'soporte@example.com' : undefined) };
        const reporter = new PlatformIncidentService(
          prisma,
          { sendEmail: async () => ({ success: true }) } as never,
          config as never,
          redis,
          {
            emit: (event: string, payload: never) =>
              announced.push(
                event === PLATFORM_INCIDENT_RECOVERED_EVENT
                  ? bot.onIncidentRecovered(payload)
                  : bot.onIncidentReported(payload),
              ),
          } as never,
        );
        bot = new PlatformAlertService(
          prisma,
          reporter,
          { getPlatformOrganizationId: async () => shops.a.organization_id } as never,
          {
            isEnabled: () => true,
            edit: async () => true,
            send: async (text: string) => {
              messages.push(`${new Date().toISOString().slice(0, 10)} ${text}`);
              return String(messages.length);
            },
          } as never,
          config as never,
          redis,
          { resolve: async () => Promise.reject(new Error('sin nombres')) } as never,
        );
        wire([google], reporter);
        jest.useFakeTimers({
          doNotFake: [
            'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate',
            'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout',
          ],
        });
      });

      afterEach(() => jest.useRealTimers());

      /** Cada mañana la vigilancia; el bot barre enseguida y otra vez a los 40 minutos. */
      const live = async (from: string, days: number, afterDay?: () => Promise<unknown>) => {
        const start = morning(from).getTime();
        for (let day = 0; day < days; day++) {
          const at = start + day * 86_400_000;
          jest.setSystemTime(at);
          await watch.run(new Date());
          await Promise.all(announced.splice(0));
          await bot.sweepOpenAlerts();
          jest.setSystemTime(at + 40 * 60_000);
          await bot.sweepOpenAlerts();
          await afterDay?.();
        }
      };
      const openAlerts = () => prisma.platform_alerts.count({ where: { error_type: 'loyalty_wallet', status: 'open' } });
      const tickets = () => prisma.support_tickets.count({ where: { source_channel: 'loyalty_wallet' } });

      it('75 días hasta vencer: seis mensajes con la fecha a la vista, aunque se cierre un ticket', async () => {
        const { id } = await activeIssuer();
        await prisma.loyalty_wallet_issuers.update({
          where: { id }, data: { cert_expires_at: endOfColombiaDay('2027-06-30') },
        });
        // El primer aviso se atiende: su ticket se cierra y no vuelve a salir.
        await live('2027-04-20', 75, () =>
          prisma.support_tickets.updateMany({
            where: { source_channel: 'loyalty_wallet', title: { contains: 'vence en 60 días' } },
            data: { status: 'CLOSED' },
          }),
        );
        expect(messages.map((text) => text.slice(0, 10))).toEqual([
          '2027-05-01', '2027-05-31', '2027-06-15', '2027-06-23', '2027-06-29', '2027-07-01',
        ]);
        for (const text of messages) expect(text).toContain('30 de junio de 2027');
        expect(messages.join()).not.toMatch(/RESUELTA/i);
        expect(await tickets()).toBe(6);
        await expectNoSecret(messages);
      });

      it('30 días con una clave rechazada y otra que falla: un mensaje de cada una y ninguna «RESUELTA»', async () => {
        const [rejected, broken] = [await activeIssuer('a'), await activeIssuer('b')];
        google.onCheck = ({ id }) => {
          if (id === rejected.id) throw new PassIssuerRevokedError('Google rechazó la clave');
          if (id === broken.id) throw new PassPlatformError('Google no responde');
        };
        await live('2027-04-20', 30);
        expect(messages.map((text) => text.slice(0, 10))).toEqual(['2027-04-20', '2027-04-20']);
        expect(messages.join()).toMatch(/rechazó la clave de «Propio a»/);
        expect(messages.join()).toMatch(/prueba diaria de Google Wallet: «Propio b»/);
        expect(messages.join()).not.toMatch(/RESUELTA/i);
        expect(await tickets()).toBe(2);
      });

      it('una prueba que falla, se arregla y vuelve a fallar avisa cada vez, con su ticket', async () => {
        await activeIssuer();
        const down = () => {
          throw new PassPlatformError('Google no responde');
        };
        google.onCheck = down;
        await live('2027-04-20', 2);
        google.onCheck = () => undefined;
        await live('2027-04-22', 1);
        expect(await openAlerts()).toBe(0);
        google.onCheck = down;
        await live('2027-04-23', 2);
        expect(messages.map((text) => text.slice(0, 10))).toEqual(['2027-04-20', '2027-04-23']);
        expect(await openAlerts()).toBe(1);
        expect(await tickets()).toBe(2);
      });

      it('las tarjetas atascadas avisan una vez, y otra solo si se ponen al día y vuelven a fallar', async () => {
        const { id } = await activeIssuer();
        const pass = await newPass(id);
        const queue = new PassSyncJob(prisma, settings, health);
        const down = () => {
          throw new PassPlatformError('Google no responde');
        };
        const work = async (attempts: number) => {
          await prisma.loyalty_passes.update({ where: { id: pass.id }, data: { attempts, next_attempt_at: null } });
          await queue.runBatch();
        };
        google.onSync = down;
        await work(PASS_SYNC_BACKOFF_MINUTES.length - 1);
        await live('2027-04-20', 2);
        expect([messages.length, await openAlerts(), await tickets()]).toEqual([1, 1, 1]);

        google.onSync = () => undefined;
        await work(PASS_SYNC_BACKOFF_MINUTES.length);
        await live('2027-04-22', 1);
        expect(await openAlerts()).toBe(0);

        google.onSync = down;
        await prisma.loyalty_passes.update({ where: { id: pass.id }, data: { content_version: 2 } });
        await work(PASS_SYNC_BACKOFF_MINUTES.length - 1);
        await live('2027-04-23', 1);
        expect([messages.length, await openAlerts(), await tickets()]).toEqual([2, 1, 2]);
      });
    });

    it('avisa si hay tarjetas eliminadas que siguen en Google porque su emisor está detenido', async () => {
      const issuer = await activeIssuer();
      const erased = await newPass(issuer.id);
      await newPass(issuer.id);
      await prisma.loyalty_passes.update({
        where: { id: erased.id }, data: { status: 'voided', object_ref: 'x.y' },
      });
      const waiting = () => incidents.filter(({ dedupeKey }) => dedupeKey === `loyalty-pass-erase:${issuer.id}`);
      // Con el emisor activo se borra sola: no hay nada que avisar.
      await watch.run();
      expect(waiting()).toEqual([]);

      await issuers.deactivate(issuer.id, 5);
      await watch.run();
      expect(waiting()).toEqual([
        expect.objectContaining({ severity: 'warning', summary: expect.stringMatching(/^Una persona eliminó/) }),
      ]);

      await issuers.activate(issuer.id, 5);
      await newJob().handle();
      await issuers.deactivate(issuer.id, 5);
      incidents.length = 0;
      await watch.run();
      expect(waiting()).toEqual([]);
    });

    it.each([
      ['la tarjeta de fidelidad', { enabled: false, google: true }],
      ['Google Wallet', { enabled: true, google: false }],
    ])('con %s en apagado también avisa de los borrados en espera, sin llamar a Google', async (_, off) => {
      const issuer = await activeIssuer();
      const erased = await newPass(issuer.id);
      await prisma.loyalty_passes.update({
        where: { id: erased.id }, data: { status: 'voided', object_ref: 'x.y' },
      });
      await settings.updatePlatform(off, null);
      google.checked.length = 0;
      await newJob().handle();
      await watch.run();
      expect([google.synced, google.checked]).toEqual([[], []]);
      expect(incidents).toEqual([
        expect.objectContaining({
          dedupeKey: `loyalty-pass-erase:${issuer.id}`,
          summary: expect.stringContaining('la función está apagada en Vendix'),
        }),
      ]);

      await switchOn();
      await newJob().handle();
      incidents.length = 0;
      await settings.updatePlatform(off, null);
      await watch.run();
      expect(incidents).toEqual([]);
    });

    it('prueba la clave: avisa si falla, detiene el rechazado y sigue con los demás', async () => {
      const [broken, rejected, good] = [await activeIssuer(), await activeIssuer('a'), await activeIssuer('b')];
      google.checked.length = 0;
      google.onCheck = ({ id }) => {
        if (id === broken.id) throw new PassPlatformError('Google no responde');
        if (id === rejected.id) throw new PassIssuerRevokedError('Google rechazó la clave');
      };
      await watch.run();
      expect(google.checked.map(({ id }) => id)).toEqual([broken.id, rejected.id, good.id]);
      const status = new Map((await issuers.list()).map((row) => [row.id, row]));
      expect(status.get(broken.id)).toMatchObject({ status: 'active', last_error: 'Google no responde' });
      expect(status.get(rejected.id)).toMatchObject({ status: 'revoked' });
      expect(status.get(good.id)).toMatchObject({ status: 'active', last_error: null });
      expect(new Set(incidents.map(({ dedupeKey }) => dedupeKey.split(':').slice(0, 2).join(':')))).toEqual(
        new Set([`loyalty-issuer-check:${broken.id}`, `loyalty-issuer-revoked:${rejected.id}`]),
      );
      await expectNoSecret(incidents, logs);
    });
  });
});
