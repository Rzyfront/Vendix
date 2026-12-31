import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import Redis from 'ioredis';
import { Client } from 'pg';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { CustomersService } from '../../customers/customers.service';
import { OrderHistoryService } from '../../orders/order-history/order-history.service';
import { LoyaltyCardsService } from '../cards/loyalty-cards.service';
import { LoyaltyTurnService } from '../cards/loyalty-turn.service';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { LoyaltySecretsService } from '../loyalty-secrets.service';
import { googleObjectId, rewardText } from '../passes/google/google-pass.content';
import { GooglePassPlatform } from '../passes/google/google-pass.platform';
import { GoogleWalletClient } from '../passes/google/google-wallet.client';
import { FakeGoogleWallet } from '../passes/google/google-wallet.fakes-spec';
import { GoogleWalletLimiter } from '../passes/google/google-wallet.limiter';
import { IssuerHealthService } from '../passes/issuer-health.service';
import { IssuersService } from '../passes/issuers.service';
import { fakeServiceAccount } from '../passes/pass-platform.fakes-spec';
import { PassSyncJob } from '../passes/pass-sync.job';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { LoyaltyNoticeMessages } from './loyalty-notice-messages.service';
import { LoyaltyNoticePlanner } from './loyalty-notice-planner.service';
import { LoyaltyNoticeSettingsService } from './loyalty-notice-settings.service';
import { LoyaltyNoticesJob } from './loyalty-notices.job';
import { noticeKey, type NoticeKind } from './notice-rules';

const migration = (name: string) =>
  readFileSync(join(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
const REDIS_PORT = Number(process.env.QUERY_BUDGET_REDIS_PORT ?? 6379);
const TZ = 'America/Bogota';
/** Hora de Bogotá. */
const at = (day: string, time: string) => new Date(`${day}T${time}:00-05:00`);
const WEDNESDAY = '2027-07-07';
const THURSDAY = '2027-07-08';
const FRIDAY = '2027-07-09';
const SUNDAY = '2027-07-11';
const MONDAY = '2027-07-12';
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

const TEMPLATE = [{ type: 'BODY', text: 'Hola {{1}}: {{2}} Responde BAJA para no recibir más.', example: { body_text: [['Ana', 'Tu premio vence']] } }];

/** QUI-1492 §11 — de la tarjeta al teléfono, con Google y mensajería falsos y Postgres y Redis de verdad. */
describeDestructiveE2E('Avisos de la tarjeta contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(120_000);
  const run = Date.now();
  const previous_key = process.env.LOYALTY_ENCRYPTION_KEY;
  const google = new FakeGoogleWallet();
  const redis = new Redis({ host: 'localhost', port: REDIS_PORT, db: 10, maxRetriesPerRequest: 3 });
  const prisma = new GlobalPrismaService();
  const raw = prisma.withoutScope();
  const store_prisma = new StorePrismaService();
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const secrets = new LoyaltySecretsService();
  const settings = new LoyaltySettingsService(prisma, audit as never);
  const ledger = new LoyaltyLedgerService(prisma, settings, { report: jest.fn() } as never, { announce: jest.fn() } as never);
  const turns = new LoyaltyTurnService(redis);
  const cards = new LoyaltyCardsService(
    prisma, settings, secrets, ledger,
    new CustomersService(store_prisma, { emit: jest.fn() } as never),
    new OrderHistoryService(store_prisma),
    turns,
    { wake: async () => undefined } as never,
  );
  const send = jest.fn();
  const access = { canUseModule: jest.fn() };
  const planner = new LoyaltyNoticePlanner(prisma, settings);
  const messages = new LoyaltyNoticeMessages(
    prisma, { send } as never,
    { appendFooter: (body: string) => `${body}\n\nDarte de baja` } as never,
    { get: () => undefined } as never,
  );
  let now: Date;
  let job: LoyaltyNoticesJob;
  let newJob: () => LoyaltyNoticesJob;
  let issuer_id: number;
  let issuer_ref: string;
  let organization_id: number;
  let next = 0;

  beforeAll(async () => {
    assertDisposableDatabase();
    process.env.LOYALTY_ENCRYPTION_KEY = 'clave-de-prueba-solo-para-este-spec-0003';
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    const db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    await db.query(migration('20270626090000_loyalty_core'));
    await db.query(migration('20270626090900_loyalty_passes'));
    // Dos veces: se puede repetir.
    await db.query(migration('20270705090000_loyalty_notice_delivery'));
    await db.query(migration('20270705090000_loyalty_notice_delivery'));
    await db.query(migration('20270706100000_crm_channel_loyalty_card'));
    await db.end();
    await google.start();
  });

  beforeEach(async () => {
    google.reset();
    // Cada envío con su número, como el proveedor de verdad: la base no admite dos iguales.
    send.mockReset().mockImplementation(async () => ({
      status: 'sent', provider: 'ses_email', provider_message_id: `m-${run}-${++next}`, retryable: false,
    }));
    access.canUseModule.mockReset().mockResolvedValue({ mode: 'allow' });
    await redis.flushdb();
    await clean();
    await settings.updatePlatform(
      { enabled: true, all_stores: true, google: true, mute_reward_ready: false, mute_reward_expiring: false }, null,
    );
    const key = `${run}-${++next}`;
    organization_id = (
      await prisma.organizations.create({ data: { name: 'Avisos', slug: `avisos-${key}`, email: `avisos-${key}@example.com` } })
    ).id;
    const platform = new GooglePassPlatform(
      prisma, cards, turns,
      { publicUrl: async (id: number) => `https://api.example.com/logo-${id}.png` } as never,
      new GoogleWalletClient(new GoogleWalletLimiter(redis), google.urls), redis,
    );
    const health = new IssuerHealthService(
      prisma, secrets, { report: jest.fn(), recover: jest.fn() } as never,
      { getPlatformOrganizationId: async () => organization_id } as never, [platform],
    );
    const passes = new PassSyncJob(prisma, settings, health);
    newJob = () => {
      const made = new LoyaltyNoticesJob(
        prisma, settings, planner, messages, health, passes, { isEnforce: () => true } as never, access as never,
      );
      made.clock = () => now;
      return made;
    };
    job = newJob();
    const issuers = new IssuersService(prisma, secrets, health, audit as never);
    issuer_ref = `33880000000000${String(++next).padStart(5, '0')}`;
    issuer_id = (
      await issuers.create(
        { label: 'Vendix', organization_id: null, issuer_id: issuer_ref, service_account_secret: fakeServiceAccount().file } as never,
        null,
      )
    ).id;
    await issuers.activate(issuer_id, null);
    google.requests.length = 0;
    now = at(FRIDAY, '10:00');
  });

  const clean = async () => {
    await prisma.loyalty_notices.deleteMany({});
    await prisma.loyalty_passes.deleteMany({});
    await prisma.loyalty_wallet_issuers.deleteMany({});
    await prisma.store_loyalty_settings.updateMany({ data: { enabled: false } });
  };

  afterAll(async () => {
    await clean();
    await settings.updatePlatform({ enabled: false, all_stores: false, google: false }, null);
    if (previous_key === undefined) delete process.env.LOYALTY_ENCRYPTION_KEY;
    else process.env.LOYALTY_ENCRYPTION_KEY = previous_key;
    jest.restoreAllMocks();
    await google.stop();
    await redis.quit();
    await store_prisma.$disconnect();
    await prisma.$disconnect();
  });

  /** Una sede con su programa de 3 sellos. */
  const world = async (notices: Record<string, unknown> = {}) => {
    const key = `${run}-${++next}`;
    const { id: store_id } = await prisma.stores.create({
      data: { name: `Tienda ${key}`, slug: `avisos-${key}`, organization_id, industries: ['retail'], timezone: TZ },
    });
    await prisma.store_loyalty_settings.create({ data: { store_id, enabled: true, ...notices } });
    const program = await prisma.loyalty_programs.create({
      data: {
        organization_id, owner_store_id: store_id, name: 'Club de prueba', status: 'active',
        stores: { create: [{ store_id, joined_at: new Date('2026-01-01T00:00:00Z') }] },
      },
    });
    const version = await prisma.loyalty_program_versions.create({
      data: {
        program_id: program.id, version: 1, earn_mode: 'purchase', stamps_required: 3,
        reward_type: 'percent', reward_value: 10, claim_days: 30,
      },
    });
    await prisma.loyalty_programs.update({ where: { id: program.id }, data: { current_version_id: version.id } });
    return { store_id, name: `Tienda ${key}`, program_id: program.id, version_id: version.id };
  };
  type World = Awaited<ReturnType<typeof world>>;

  /** Otra sede en la misma tarjeta; una sede solo puede tener una activa. */
  const branch = async (w: World, over: { active?: boolean; left_at?: Date } = {}): Promise<World> => {
    const { store_id, name } = await world();
    await prisma.loyalty_program_stores.deleteMany({ where: { store_id } });
    await prisma.loyalty_program_stores.create({
      data: { program_id: w.program_id, store_id, joined_at: new Date('2026-01-01T00:00:00Z'), ...over },
    });
    return { ...w, store_id, name };
  };

  const customer = async (consent: Record<string, 'opted_in' | 'opted_out' | 'unknown'> = {}, stores: World[] = []) => {
    const key = `${run}-${++next}`;
    const { id } = await prisma.users.create({
      data: {
        organization_id, email: `a-${key}@example.com`, username: `a-${key}`, password: 'x',
        first_name: 'Laura', last_name: 'Gómez', phone: `300${String(next).padStart(7, '0')}`,
        store_users: { create: stores.map(({ store_id }) => ({ store_id, ...consent })) },
      },
    });
    return id;
  };

  /** Una tarjeta; con `wallet`, guardada en Google. */
  const card = async (
    w: World,
    options: { customer_id?: number; wallet?: boolean; link?: string; stamps?: number; last?: Date; consent?: Record<string, 'opted_in'> } = {},
  ) => {
    const { wallet = true, link = 'confirmed', stamps = 2, last = new Date(now.getTime() - HOUR) } = options;
    const customer_id = options.customer_id ?? (await customer(options.consent, [w]));
    const account = await prisma.loyalty_accounts.create({
      data: {
        organization_id, program_id: w.program_id, customer_id, cycle_version_id: w.version_id,
        enrolled_store_id: w.store_id, stamps_balance: stamps, last_earned_at: last,
      },
    });
    if (stamps > 0) {
      await prisma.loyalty_ledger.create({
        data: {
          account_id: account.id, organization_id, store_id: w.store_id, cycle_no: 1, kind: 'purchase', stamps,
          source_type: 'order', source_id: 900_000 + ++next, idempotency_key: `avisos-${run}-${next}`,
        },
      });
    }
    const token = secrets.hmac('token', `${run}-${++next}`);
    const saved = await prisma.loyalty_cards.create({
      data: {
        account_id: account.id, token_hash: token, token_enc: 'x', scan_code: `T${run % 1e8}${next}`,
        link_status: link, created_via: 'store_qr', store_id: w.store_id, holder_name: 'Laura Gómez',
      },
    });
    let object_ref: string | null = null;
    if (wallet) {
      object_ref = googleObjectId(issuer_ref, saved.public_id);
      google.objects.set(object_ref, { id: object_ref, hasUsers: true });
      await prisma.loyalty_passes.create({
        data: { card_id: saved.id, platform: 'google', issuer_id, object_ref, status: 'installed', installed_at: last },
      });
    }
    return { account_id: account.id, customer_id, card_id: saved.id, object_ref };
  };
  type Card = Awaited<ReturnType<typeof card>>;

  const reward = (w: World, c: Card, over: Record<string, unknown> = {}) =>
    prisma.loyalty_rewards.create({
      data: {
        organization_id, account_id: c.account_id, program_version_id: w.version_id, cycle_no: ++next, source: 'cycle',
        earned_store_id: w.store_id, reward_type: 'percent', reward_value: 10, created_at: now,
        expires_at: new Date(now.getTime() + 30 * DAY), ...over,
      },
    });
  /** Un aviso ya anotado, para mirar solo el envío. */
  const schedule = async (kind: NoticeKind, w: World, c: Card, over: Record<string, unknown> = {}) => {
    const account = await prisma.loyalty_accounts.findUniqueOrThrow({ where: { id: c.account_id } });
    return prisma.loyalty_notices.create({
      data: {
        organization_id, store_id: w.store_id, account_id: c.account_id, kind,
        class: kind === 'reward_ready' ? 'service' : 'commercial', channel: 'card', created_at: now,
        dedupe_key:
          kind === 'away' ? noticeKey.away(c.account_id, account.last_earned_at!) : noticeKey.one_left(c.account_id, 1),
        ...over,
      },
    });
  };
  const rewardNotice = async (kind: 'reward_ready' | 'reward_expiring', w: World, c: Card, over: Record<string, unknown> = {}) => {
    // El que está por vencer se ganó hace semanas: no estrena «Premio listo».
    const old = { created_at: new Date(now.getTime() - 26 * DAY), expires_at: new Date(now.getTime() + 4 * DAY) };
    const { id, expires_at } = await reward(w, c, { ...(kind === 'reward_expiring' && old), ...over });
    return schedule(kind, w, c, {
      reward_id: id,
      dedupe_key: kind === 'reward_ready' ? noticeKey.reward_ready(id) : noticeKey.reward_expiring(id, expires_at!),
    });
  };
  const noticeOf = (id: number) => prisma.loyalty_notices.findUniqueOrThrow({ where: { id } });
  const all = () => prisma.loyalty_notices.findMany({ orderBy: { id: 'asc' } });
  const rang = (c: Card) => (google.objects.get(c.object_ref!)?.messages ?? []) as Array<Record<string, any>>;

  it('con Vendix apagado no pasa nada, aunque la tienda la tenga encendida', async () => {
    const w = await world();
    const c = await card(w);
    await reward(w, c);
    const waiting = await schedule('one_left', w, c);
    await settings.updatePlatform({ enabled: false }, null);
    await job.handle();
    await job.planCommercial();
    expect(await all()).toEqual([waiting]);
    expect(google.requests).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('la compra que completa la tarjeta hace sonar «Premio listo» una sola vez, a cualquier hora', async () => {
    const w = await world();
    const c = await card(w, { stamps: 0 });
    now = new Date();
    for (let i = 0; i < 3; i++) {
      const { id } = await prisma.orders.create({
        data: {
          store_id: w.store_id, customer_id: c.customer_id, order_number: `A-${run}-${++next}`, state: 'finished',
          subtotal_amount: 20_000, grand_total: 20_000,
          order_items: { create: { product_name: 'Producto', quantity: 1, unit_price: 20_000, total_price: 20_000 } },
          payments: { create: { amount: 20_000, state: 'succeeded', paid_at: new Date() } },
        },
      });
      await ledger.evaluate({ type: 'order', id });
    }
    now = new Date();
    await job.prompt();
    await job.handle();
    await newJob().handle();
    expect(rang(c)).toEqual([
      expect.objectContaining({
        header: 'Tu premio está listo', body: expect.stringContaining('10 % de descuento'), messageType: 'TEXT_AND_NOTIFY',
      }),
    ]);
    // La tarjeta ya mostraba el premio cuando sonó.
    const calls = google.requests.map(({ path }) => path);
    expect(calls.findIndex((path) => path.endsWith('/addMessage'))).toBe(calls.length - 1);
    expect(JSON.stringify(google.objects.get(c.object_ref!)!.textModulesData)).toContain('Premio listo');
    expect(await all()).toMatchObject([{ kind: 'reward_ready', class: 'service', channel: 'google', status: 'sent', attempts: 1 }]);
    expect(send).not.toHaveBeenCalled();
  });

  it('un premio en saldo a favor, que se acredita solo, también avisa', async () => {
    const w = await world();
    const c = await card(w);
    await reward(w, c, { reward_type: 'store_credit', reward_value: 5_000, status: 'credited', expires_at: null });
    await job.handle();
    expect(rang(c)).toMatchObject([{ header: 'Tu premio está listo', body: expect.stringMatching(/^Ya tienes .*5\.000 de saldo a favor/) }]);
  });

  it('una compra vieja que se midió de noche espera el horario', async () => {
    const w = await world();
    const c = await card(w);
    now = at(FRIDAY, '02:00');
    const { id } = await prisma.orders.create({
      data: {
        store_id: w.store_id, customer_id: c.customer_id, order_number: `A-${run}-${++next}`, state: 'finished',
        subtotal_amount: 20_000, grand_total: 20_000,
        payments: { create: { amount: 20_000, state: 'succeeded', paid_at: at(THURSDAY, '12:00') } },
      },
    });
    await reward(w, c, { earned_source_type: 'order', earned_source_id: id });
    await job.handle();
    expect(rang(c)).toHaveLength(0);
    expect((await all())[0]).toMatchObject({ status: 'scheduled', not_before: at(FRIDAY, '07:00') });
    now = at(FRIDAY, '07:00');
    await job.handle();
    expect(rang(c)).toHaveLength(1);
  });

  it('uno comercial del domingo sale el lunes a las 7 a. m.', async () => {
    const w = await world();
    now = at(SUNDAY, '10:00');
    const c = await card(w);
    const { id } = await schedule('one_left', w, c);
    await job.handle();
    expect(await noticeOf(id)).toMatchObject({ status: 'scheduled', sent_at: null, not_before: at(MONDAY, '07:00') });
    expect(google.requests).toHaveLength(0);
    now = at(MONDAY, '07:00');
    await job.handle();
    expect(rang(c)).toMatchObject([{ header: 'Te falta 1 sello', body: `Uno más en ${w.name} y ganas: 10 % de descuento.` }]);
  });

  it('entre sedes: uno al día, dos por semana y primero el más urgente', async () => {
    now = at(WEDNESDAY, '10:00');
    const [a, b, d] = [await world(), await world(), await world()];
    const first = await card(a);
    const { customer_id } = first;
    const second = await card(b, { customer_id });
    const third = await card(d, { customer_id });
    const away = await schedule('away', a, first);
    const one_left = await schedule('one_left', b, second);
    const expiring = await rewardNotice('reward_expiring', d, third);

    // Dos servidores a la vez.
    await Promise.all([job.handle(), newJob().handle()]);
    expect(await noticeOf(expiring.id)).toMatchObject({ status: 'sent' });
    expect([rang(first), rang(second), rang(third)].map((list) => list.length)).toEqual([0, 0, 1]);

    now = at(THURSDAY, '07:00');
    await job.handle();
    expect(await noticeOf(one_left.id)).toMatchObject({ status: 'sent' });
    expect(await noticeOf(away.id)).toMatchObject({ status: 'scheduled', not_before: at(MONDAY, '07:00') });

    now = at(FRIDAY, '10:00');
    await job.handle();
    expect(rang(first)).toHaveLength(0);
    now = at(MONDAY, '07:00');
    await job.handle();
    expect(rang(first)).toHaveLength(1);
  });

  it('una campaña grande de otra tienda no demora el «Premio listo» ni deja a las demás para el final', async () => {
    const [big, other, small] = [await world(), await world(), await world()];
    const crowd: { id: number }[] = [];
    for (let i = 0; i < 8; i++) crowd.push(await schedule('one_left', big, await card(big)));
    const waiting = await schedule('one_left', small, await card(small));
    const ready = await rewardNotice('reward_ready', other, await card(other));
    expect(await job.runBatch()).toBe(5);
    expect(await noticeOf(ready.id)).toMatchObject({ status: 'sent' });
    expect(await noticeOf(waiting.id)).toMatchObject({ status: 'sent' });
    const sent = await Promise.all(crowd.map(({ id }) => noticeOf(id)));
    expect(sent.map(({ status }) => status)).toEqual([...Array(3).fill('sent'), ...Array(5).fill('scheduled')]);
  });

  it('el premio que se gana con la cola corriendo sale en el lote siguiente', async () => {
    const [big, other] = [await world(), await world()];
    for (let i = 0; i < 11; i++) await schedule('one_left', big, await card(big));
    const buyer = await card(other);
    let bought = false;
    google.onRequest = () => {
      if (bought) return;
      bought = true;
      void reward(other, buyer).then(() => job.prompt());
    };
    await job.handle();
    const rings = google.requests.filter(({ path }) => path.endsWith('/addMessage')).map(({ path }) => path);
    expect(rings).toHaveLength(12);
    expect(rings.findIndex((path) => path.includes(buyer.object_ref!))).toBeLessThan(11);
  });

  it('quien no terminó de guardar la tarjeta recibe el segundo de la semana por el mismo medio', async () => {
    now = at(WEDNESDAY, '10:00');
    const w = await world({ notice_channel: 'email' });
    const c = await card(w, { consent: { email_consent: 'opted_in' } });
    google.objects.get(c.object_ref!)!.hasUsers = false;
    await prisma.loyalty_passes.updateMany({ where: { card_id: c.card_id }, data: { status: 'created', installed_at: null } });
    await schedule('one_left', w, c);
    await job.handle();
    expect(send).toHaveBeenCalledTimes(1);
    now = at(FRIDAY, '10:00');
    // Vence el domingo: esperar al lunes era perderlo sin aviso.
    const expiring = await rewardNotice('reward_expiring', w, c, { expires_at: at(SUNDAY, '20:00') });
    await job.handle();
    expect(await noticeOf(expiring.id)).toMatchObject({ channel: 'email', status: 'sent' });
    expect(send).toHaveBeenCalledTimes(2);
    expect(rang(c)).toHaveLength(0);
  });

  it('suena por un solo medio; si quitó la tarjeta, sale por el que eligió la tienda y ese es el de la semana', async () => {
    now = at(WEDNESDAY, '10:00');
    const w = await world({ notice_channel: 'email' });
    const c = await card(w, { consent: { email_consent: 'opted_in' } });
    const first = await schedule('one_left', w, c);
    await job.handle();
    expect(rang(c)).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
    expect(await noticeOf(first.id)).toMatchObject({ channel: 'google', status: 'sent' });

    // Otra persona: quitó la tarjeta y Google lo dice al mirar.
    const e = await card(w, { consent: { email_consent: 'opted_in' } });
    google.objects.get(e.object_ref!)!.hasUsers = false;
    const by_email = await schedule('one_left', w, e);
    await job.handle();
    expect(rang(e)).toHaveLength(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      channel: 'email', marketing: true, subject: 'Te falta 1 sello', body: expect.stringContaining('Darte de baja'),
    });
    const sent = await noticeOf(by_email.id);
    expect(sent).toMatchObject({ channel: 'email', status: 'sent', attempts: 1 });
    expect(await prisma.crm_messages.findUniqueOrThrow({ where: { id: sent.crm_message_id! } })).toMatchObject({
      status: 'sent', is_automatic: true, origin_key: 'loyalty_notice',
    });

    // La vuelve a guardar: el siguiente de esa semana no cambia de canal.
    google.objects.get(e.object_ref!)!.hasUsers = true;
    await prisma.loyalty_passes.updateMany({ where: { card_id: e.card_id }, data: { status: 'installed' } });
    now = at(FRIDAY, '10:00');
    const expiring = await rewardNotice('reward_expiring', w, e);
    await job.handle();
    expect(await noticeOf(expiring.id)).toMatchObject({ status: 'scheduled', not_before: at(MONDAY, '07:00') });
    expect(rang(e)).toHaveLength(0);
  });

  it('Google: dos en 24 horas; el tercero solo para «Premio listo»', async () => {
    const w = await world();
    const c = await card(w);
    for (let i = 0; i < 2; i++) await rewardNotice('reward_ready', w, c);
    await job.handle();
    expect(rang(c)).toHaveLength(2);
    const one_left = await schedule('one_left', w, c);
    await job.handle();
    expect(await noticeOf(one_left.id)).toMatchObject({ status: 'scheduled' });
    expect(rang(c)).toHaveLength(2);
    await rewardNotice('reward_ready', w, c);
    const fourth = await rewardNotice('reward_ready', w, c);
    await job.handle();
    expect(rang(c)).toHaveLength(3);
    expect((await noticeOf(fourth.id)).status).toBe('scheduled');
  });

  it('un enlace sin confirmar no recibe nada', async () => {
    const w = await world({ notice_channel: 'email' });
    const c = await card(w, { link: 'unconfirmed', consent: { email_consent: 'opted_in' } });
    const ready = await rewardNotice('reward_ready', w, c);
    const one_left = await schedule('one_left', w, c);
    await job.handle();
    for (const { id } of [ready, one_left]) {
      expect(await noticeOf(id)).toMatchObject({ status: 'skipped', skip_reason: 'unconfirmed_link' });
    }
    expect(google.requests).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  });

  it('quien se da de baja entre programar y enviar no lo recibe', async () => {
    const w = await world({ notice_channel: 'email' });
    const off = await card(w);
    const no_promos = await card(w, { wallet: false, consent: { email_consent: 'opted_in' } });
    const during = await card(w);
    const notices = [
      await schedule('one_left', w, off),
      await schedule('one_left', w, no_promos),
      await schedule('one_left', w, during),
    ];
    await prisma.loyalty_accounts.update({ where: { id: off.account_id }, data: { notices_enabled: false } });
    await prisma.store_users.updateMany({ where: { user_id: no_promos.customer_id }, data: { email_consent: 'opted_out' } });
    // Este la apaga cuando su aviso ya estaba apartado.
    const passes = job['passes'];
    const sync = jest.spyOn(passes, 'syncNow').mockImplementation(async () => {
      await prisma.loyalty_accounts.update({ where: { id: during.account_id }, data: { notices_enabled: false } });
    });
    await job.handle();
    sync.mockRestore();
    expect((await Promise.all(notices.map(({ id }) => noticeOf(id)))).map((n) => [n.status, n.skip_reason])).toEqual([
      ['skipped', 'notices_off'], ['skipped', 'no_consent'], ['skipped', 'notices_off'],
    ]);
    expect(google.objects.get(during.object_ref!)!.messages).toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('sin haber aceptado promociones no sale por correo ni WhatsApp', async () => {
    const w = await world({ notice_channel: 'email' });
    const c = await card(w, { wallet: false });
    const { id } = await schedule('one_left', w, c);
    await job.handle();
    expect(await noticeOf(id)).toMatchObject({ status: 'skipped', skip_reason: 'no_consent' });
  });

  it('Google lo recibió pero la respuesta se perdió: el reintento no vuelve a sonar', async () => {
    const w = await world();
    const c = await card(w);
    const { id } = await schedule('one_left', w, c);
    let lost = true;
    google.onRequest = ({ path, body }) => {
      if (!lost || !path.endsWith('/addMessage')) return;
      lost = false;
      google.objects.get(c.object_ref!)!.messages = [body.message];
      return { status: 503 };
    };
    await job.handle();
    expect(await noticeOf(id)).toMatchObject({ status: 'scheduled', attempts: 1 });
    now = new Date(now.getTime() + 2 * 60_000);
    await job.handle();
    expect(await noticeOf(id)).toMatchObject({ status: 'sent', attempts: 2 });
    expect(rang(c)).toHaveLength(1);
    expect(google.requests.filter(({ path }) => path.endsWith('/addMessage'))).toHaveLength(1);
  });

  it('lo que Google rechazó no gasta el cupo, y si el emisor se detiene sale por correo', async () => {
    const w = await world({ notice_channel: 'email' });
    const c = await card(w, { consent: { email_consent: 'opted_in' } });
    const { id } = await schedule('one_left', w, c);
    google.onRequest = ({ path }) => (path.endsWith('/addMessage') ? { status: 400 } : undefined);
    await job.handle();
    expect(await noticeOf(id)).toMatchObject({ status: 'scheduled', attempts: 1, sent_at: null });
    await prisma.loyalty_wallet_issuers.updateMany({ where: { id: issuer_id }, data: { status: 'disabled' } });
    now = new Date(now.getTime() + 2 * 60_000);
    await job.handle();
    expect(await noticeOf(id)).toMatchObject({ status: 'sent', channel: 'email' });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('si falla antes de mandarlo no cuenta como contacto; si no se supo, sí', async () => {
    const w = await world();
    const [before, unknown] = [await card(w), await card(w)];
    const a = await schedule('one_left', w, before);
    const b = await schedule('one_left', w, unknown);
    google.onRequest = ({ method, path }) => {
      if (method === 'GET' && path.includes(before.object_ref!)) return { status: 400 };
      if (path.endsWith('/addMessage')) return { status: 503 };
    };
    await job.handle();
    expect(await noticeOf(a.id)).toMatchObject({ status: 'scheduled', attempts: 1, sent_at: null });
    expect(await noticeOf(b.id)).toMatchObject({ status: 'scheduled', attempts: 1, sent_at: now });
  });

  it('un correo que pudo llegar no se repite; uno frenado por el límite del proveedor, sí', async () => {
    const w = await world({ notice_channel: 'email' });
    const consent = { email_consent: 'opted_in' } as const;
    const fail = (error_code: string) => ({ status: 'failed', provider: 'ses_email', error_code, retryable: true });
    const cut = await schedule('one_left', w, await card(w, { wallet: false, consent }));
    send.mockResolvedValueOnce(fail('PROVIDER_ERROR'));
    await job.handle();
    const first = now;
    now = new Date(now.getTime() + HOUR);
    await job.handle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await noticeOf(cut.id)).toMatchObject({ status: 'failed', sent_at: first });

    const limited = await schedule('one_left', w, await card(w, { wallet: false, consent }));
    send.mockResolvedValueOnce(fail('RATE_LIMITED'));
    await job.handle();
    expect(await noticeOf(limited.id)).toMatchObject({ status: 'scheduled', sent_at: null });
    now = new Date(now.getTime() + 2 * 60_000);
    await job.handle();
    expect(await noticeOf(limited.id)).toMatchObject({ status: 'sent' });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('el correo que salió queda como enviado aunque falle guardar sus datos; si no se supo, los dos quedan cerrados', async () => {
    const w = await world({ notice_channel: 'email' });
    const consent = { email_consent: 'opted_in' } as const;
    const messageOf = async (id: number) =>
      prisma.crm_messages.findUniqueOrThrow({ where: { id: (await noticeOf(id)).crm_message_id! } });
    // El segundo repite el número del primero y la base lo rechaza.
    const repeated = { status: 'sent', provider: 'ses_email', provider_message_id: `r-${run}`, retryable: false };
    for (let i = 0; i < 2; i++) {
      const { id } = await schedule('one_left', w, await card(w, { wallet: false, consent }));
      send.mockResolvedValueOnce(repeated);
      await job.handle();
      expect(await noticeOf(id)).toMatchObject({ status: 'sent', channel: 'email' });
      expect(await messageOf(id)).toMatchObject({ status: 'sent', provider_message_id: i ? null : `r-${run}` });
    }
    const { id } = await schedule('one_left', w, await card(w, { wallet: false, consent }));
    send.mockRejectedValueOnce(new Error('se cortó'));
    await job.handle();
    expect(await noticeOf(id)).toMatchObject({ status: 'failed', sent_at: now });
    expect(await messageOf(id)).toMatchObject({ status: 'failed', error_code: 'UNKNOWN' });
  });

  it('tres intentos y queda registrado', async () => {
    const w = await world();
    const c = await card(w);
    const { id } = await schedule('one_left', w, c);
    google.onRequest = ({ path }) => (path.endsWith('/addMessage') ? { status: 400 } : undefined);
    for (let i = 0; i < 5; i++) {
      await job.handle();
      now = new Date(now.getTime() + 15 * 60_000);
    }
    expect(await noticeOf(id)).toMatchObject({ status: 'failed', attempts: 3, last_error: 'Google respondió 400' });
    expect(google.requests.filter(({ path }) => path.endsWith('/addMessage'))).toHaveLength(3);
  });

  it('si el servidor se apaga a la mitad: Google se retoma, un correo no se repite', async () => {
    const w = await world({ notice_channel: 'email' });
    const g = await card(w);
    const e = await card(w, { wallet: false, consent: { email_consent: 'opted_in' } });
    const by_google = await schedule('one_left', w, g, { status: 'sending', channel: 'google', attempts: 1, sent_at: now });
    const by_email = await schedule('one_left', w, e, { status: 'sending', channel: 'email', attempts: 1, sent_at: now });
    await job.handle();
    expect((await all()).map(({ status }) => status)).toEqual(['sending', 'sending']);
    await prisma.$executeRaw(Prisma.sql`UPDATE loyalty_notices SET updated_at = now() - interval '6 minutes'`);
    await job.handle();
    await job.handle();
    expect(await noticeOf(by_google.id)).toMatchObject({ status: 'sent' });
    expect(rang(g)).toHaveLength(1);
    expect(await noticeOf(by_email.id)).toMatchObject({ status: 'failed' });
    expect(send).not.toHaveBeenCalled();
  });

  it('un beneficio terminado o cancelado se omite con motivo; anunciarlo dos veces avisa una', async () => {
    const w = await world();
    const c = await card(w);
    const benefit = (ends_at: Date) =>
      prisma.loyalty_benefits.create({
        data: {
          program_id: w.program_id, store_id: w.store_id, kind: 'double_stamp', multiplier: 2, message: 'Hoy tus sellos valen doble',
          starts_at: at(WEDNESDAY, '00:00'), ends_at, accounts: { create: { account_id: c.account_id } },
        },
      });
    const over = await benefit(at(SUNDAY, '22:00'));
    now = at(SUNDAY, '10:00');
    expect(await planner.announceBenefit(over.id, null, now)).toBe(1);
    expect(await planner.announceBenefit(over.id, null, now)).toBe(0);
    await job.handle();
    expect(await all()).toMatchObject([{ status: 'skipped', skip_reason: 'ended', sent_at: null }]);
    expect(google.requests).toHaveLength(0);

    now = at(MONDAY, '10:00');
    const current = await benefit(at('2027-07-20', '00:00'));
    await planner.announceBenefit(current.id, null, now);
    await job.handle();
    expect(rang(c)).toMatchObject([{ body: 'Hoy tus sellos valen doble' }]);
  });

  it('los resultados de la campaña dicen si el aviso sonó, no sonó o falló', async () => {
    const w = await world();
    const campaign = await prisma.crm_campaigns.create({
      data: { store_id: w.store_id, name: 'Doble sello', channel: 'loyalty_card', status: 'sent' },
    });
    const cards_ = [await card(w), await card(w, { link: 'unconfirmed' }), await card(w)];
    const benefit = await prisma.loyalty_benefits.create({
      data: {
        program_id: w.program_id, store_id: w.store_id, campaign_id: campaign.id, kind: 'double_stamp', multiplier: 2,
        message: 'Doble sello', starts_at: at(WEDNESDAY, '00:00'), ends_at: at(MONDAY, '00:00'),
        accounts: { create: cards_.map(({ account_id }) => ({ account_id })) },
      },
    });
    const messages_: number[] = [];
    for (const { account_id } of cards_) {
      const address = `loyalty:${account_id}`;
      const chat = await prisma.crm_conversations.create({
        data: { store_id: w.store_id, channel: 'loyalty_card', contact_address: address },
      });
      const { id } = await prisma.crm_messages.create({
        data: {
          store_id: w.store_id, conversation_id: chat.id, campaign_id: campaign.id, direction: 'outbound',
          channel: 'loyalty_card', status: 'sent', provider: 'loyalty_card', sent_at: now,
        },
      });
      messages_.push(id);
    }
    google.onRequest = ({ path }) =>
      path.endsWith('/addMessage') && path.includes(cards_[2].object_ref!) ? { status: 400 } : undefined;
    expect(await planner.announceBenefit(benefit.id, null, now)).toBe(3);
    for (let i = 0; i < 5; i++) {
      await job.handle();
      now = new Date(now.getTime() + 15 * 60_000);
    }
    const seen = await prisma.crm_messages.findMany({ where: { id: { in: messages_ } }, orderBy: { id: 'asc' } });
    expect(seen).toMatchObject([
      { status: 'delivered', status_reason_code: null },
      { status: 'sent', status_reason_code: expect.stringMatching(/^notice_/) },
      { status: 'failed', error_code: 'NOTICE_FAILED' },
    ]);
  });

  it('Vendix silencia cada aviso sin publicar', async () => {
    const w = await world();
    const c = await card(w);
    const ready = await rewardNotice('reward_ready', w, c);
    const expiring = await rewardNotice('reward_expiring', w, c);
    await settings.updatePlatform({ mute_reward_ready: true }, null);
    await job.handle();
    expect(await noticeOf(ready.id)).toMatchObject({ status: 'skipped', skip_reason: 'muted' });
    expect(await noticeOf(expiring.id)).toMatchObject({ status: 'sent' });
    await settings.updatePlatform({ mute_reward_expiring: true }, null);
    now = at(MONDAY, '10:00');
    const other = await rewardNotice('reward_expiring', w, c);
    await job.handle();
    expect(await noticeOf(other.id)).toMatchObject({ status: 'skipped', skip_reason: 'muted' });
  });

  it('con la suscripción suspendida no hay avisos', async () => {
    const w = await world();
    const { id } = await schedule('one_left', w, await card(w));
    access.canUseModule.mockResolvedValue({ mode: 'block' });
    await job.handle();
    expect(await noticeOf(id)).toMatchObject({ status: 'skipped', skip_reason: 'store_suspended' });
  });

  it('anota una sola vez lo que toca, y no a quien ya no aplica', async () => {
    const w = await world();
    const soon = await card(w, { stamps: 2 });
    const away = await card(w, { stamps: 1, last: new Date(now.getTime() - 31 * DAY) });
    // Llevan meses sin volver: encender los avisos no les escribe de golpe.
    await card(w, { stamps: 1, last: new Date(now.getTime() - 90 * DAY) });
    const holder = await card(w, { stamps: 0, last: new Date(now.getTime() - 10 * DAY) });
    const old = { created_at: new Date(now.getTime() - 20 * DAY) };
    const expiring = await reward(w, holder, { ...old, expires_at: at(MONDAY, '23:59') });
    await reward(w, holder, { ...old, expires_at: at('2027-07-13', '23:59') });
    await reward(w, holder, { ...old, expires_at: at(MONDAY, '23:59'), status: 'used' });
    await reward(w, holder, { created_at: new Date(now.getTime() - DAY), expires_at: at(SUNDAY, '10:00') });
    await job.planCommercial();
    await job.planCommercial();
    expect((await all()).map(({ kind, account_id, reward_id }) => ({ kind, account_id, reward_id }))).toEqual([
      { kind: 'reward_expiring', account_id: holder.account_id, reward_id: expiring.id },
      { kind: 'one_left', account_id: soon.account_id, reward_id: null },
      { kind: 'away', account_id: away.account_id, reward_id: null },
    ]);
    // Volvió antes de que saliera.
    await prisma.loyalty_accounts.update({ where: { id: away.account_id }, data: { last_earned_at: now } });
    await job.handle();
    expect((await all()).map(({ status, skip_reason }) => status + (skip_reason ?? ''))).toEqual(['sent', 'sent', 'skippedcame_back']);
    expect(rang(holder)).toMatchObject([{ header: 'Tu premio vence el 12 de julio' }]);
  });

  it.each([
    ['se retiró de la tarjeta', (store_id: number) =>
      prisma.loyalty_program_stores.updateMany({ where: { store_id }, data: { active: false, left_at: now } })],
    ['apagó la fidelidad', (store_id: number) =>
      prisma.store_loyalty_settings.updateMany({ where: { store_id }, data: { enabled: false } })],
  ])('si la sede que dio el premio %s, el aviso nombra otra que sí lo entrega', async (_, leave) => {
    const sur = await world();
    const norte = await branch(sur);
    const c = await card(norte, { stamps: 0 });
    // Uno anotado antes de que la sede saliera y otro que se anota después.
    const ready = await rewardNotice('reward_ready', norte, c);
    await leave(norte.store_id);
    const old = { created_at: new Date(now.getTime() - 20 * DAY), expires_at: at(MONDAY, '23:59') };
    const expiring = await reward(norte, c, old);
    await job.planCommercial();
    await job.planCommercial();
    await job.handle();
    expect(rang(c).map(({ body }) => body)).toEqual([
      expect.stringContaining(`en ${sur.name}.`), expect.stringContaining(`Úsalo en ${sur.name}.`),
    ]);
    const sent = await all();
    expect(sent.map(({ reward_id }) => reward_id)).toEqual([ready.reward_id, expiring.id]);
    expect(sent.map((notice) => [notice.store_id, notice.status])).toEqual([[sur.store_id, 'sent'], [sur.store_id, 'sent']]);
  });

  /** Dos sedes y un premio en producto: la dueña da hamburguesa y la otra, su limonada. */
  const productWorld = async () => {
    const sur = await world();
    const norte = await branch(sur);
    const product = async (store_id: number, name: string, sku: string) =>
      prisma.products.create({
        data: {
          store_id, name, slug: `p-${run}-${++next}`, base_price: 5_000, state: 'active',
          product_variants: { create: { sku: `${sku}-${next}` } },
        },
        include: { product_variants: true },
      });
    const burger = await product(sur.store_id, 'Hamburguesa', 'HAM');
    const lemonade = await product(norte.store_id, 'Limonada', 'LIM');
    await prisma.loyalty_program_versions.update({
      where: { id: sur.version_id },
      data: {
        reward_type: 'product', reward_value: null,
        reward_product_id: burger.id, reward_variant_id: burger.product_variants[0].id,
      },
    });
    await prisma.loyalty_program_store_items.create({
      data: { version_id: sur.version_id, store_id: norte.store_id, role: 'reward', product_id: lemonade.id },
    });
    /** Lo que se guarda al ganarlo en esa sede. */
    const won = (product: typeof burger, variant = false) => ({
      reward_type: 'product', reward_value: null, product_id: product.id, product_name: product.name, fallback_value: 5_000,
      variant_id: variant ? product.product_variants[0].id : null,
    });
    return { sur, norte, burger, lemonade, won };
  };

  it('con varias sedes, cada aviso promete el producto de la sede que nombra', async () => {
    const { sur, norte, burger, lemonade, won } = await productWorld();
    // Una presentación sin nombre se dice por su SKU, como en la tarjeta.
    const burger_name = `Hamburguesa · ${burger.product_variants[0].sku}`;
    for (const [w, name, mine] of [[sur, burger_name, won(burger, true)], [norte, 'Limonada', won(lemonade)]] as const) {
      const near = await card(w);
      await schedule('one_left', w, near);
      const away = await card(w, { stamps: 1, last: new Date(now.getTime() - 31 * DAY) });
      await schedule('away', w, away);
      const winner = await card(w, { stamps: 0 });
      await rewardNotice('reward_ready', w, winner, mine);
      await job.handle();
      expect(rang(near)).toMatchObject([{ header: 'Te falta 1 sello', body: `Uno más en ${w.name} y ganas: ${name} gratis.` }]);
      expect(rang(away)).toMatchObject([{ header: `Te esperamos en ${w.name}`, body: `Llevas 1 de 3 sellos para ganar: ${name} gratis.` }]);
      expect(rang(winner)).toMatchObject([
        { header: 'Tu premio está listo', body: expect.stringContaining(`${name} gratis en ${w.name}.`) },
      ]);
    }
  });

  it('si otra sede entrega el premio ganado, el aviso dice lo que esa sede da en la caja', async () => {
    const { sur, norte, burger, lemonade, won } = await productWorld();
    const leave = (store_id: number, active: boolean) =>
      prisma.loyalty_program_stores.updateMany({ where: { store_id }, data: { active, left_at: active ? null : now } });

    // Ganado en la dueña, lo entrega la otra: su equivalente.
    const first = await card(sur, { stamps: 0 });
    await rewardNotice('reward_ready', sur, first, won(burger, true));
    await leave(sur.store_id, false);
    await job.handle();
    expect(rang(first)).toMatchObject([{ body: expect.stringContaining(`Limonada gratis en ${norte.name}.`) }]);

    // Al revés no hay equivalente: la caja descuenta lo que valía al ganarlo.
    await leave(sur.store_id, true);
    const second = await card(norte, { stamps: 0 });
    await rewardNotice('reward_expiring', norte, second, won(lemonade));
    await leave(norte.store_id, false);
    await job.handle();
    expect(rang(second)).toMatchObject([
      { body: `${rewardText({ type: 'fixed', name: null, value: 5_000, max_discount: null }, 'COP')}. Úsalo en ${sur.name}.` },
    ]);
  });

  it.each([
    ['se retiró de la tarjeta', (store_id: number) =>
      prisma.loyalty_program_stores.updateMany({ where: { store_id }, data: { active: false, left_at: now } })],
    ['está desactivada', (store_id: number) => prisma.stores.updateMany({ where: { id: store_id }, data: { is_active: false } })],
  ])('no invita a sumar sellos en una sede que %s', async (_, leave) => {
    const norte = await branch(await world());
    const benefit = await prisma.loyalty_benefits.create({
      data: {
        program_id: norte.program_id, store_id: norte.store_id, kind: 'double_stamp', multiplier: 2, message: 'Sellos dobles',
        starts_at: at(WEDNESDAY, '00:00'), accounts: { create: { account_id: (await card(norte, { stamps: 0 })).account_id } },
      },
    });
    // Anotados antes de que la sede saliera.
    await schedule('one_left', norte, await card(norte));
    await schedule('away', norte, await card(norte, { stamps: 1, last: new Date(now.getTime() - 31 * DAY) }));
    await leave(norte.store_id);
    // Y después no se anota ninguno más.
    await card(norte);
    await card(norte, { stamps: 1, last: new Date(now.getTime() - 31 * DAY) });
    await job.planCommercial();
    expect(await planner.announceBenefit(benefit.id, null, now)).toBe(0);
    await job.handle();
    expect((await all()).map(({ status, skip_reason }) => [status, skip_reason])).toEqual([
      ['skipped', 'store_left'], ['skipped', 'store_left'],
    ]);
    expect(google.requests.filter(({ path }) => path.endsWith('/addMessage'))).toHaveLength(0);
  });

  it('un beneficio anunciado para dentro de dos semanas sale ese día; si no pudo, vence diez días después', async () => {
    const w = await world();
    const [c, late] = [await card(w), await card(w)];
    const launch = new Date(now.getTime() + 14 * DAY);
    const announce = async (account_id: number) => {
      const { id } = await prisma.loyalty_benefits.create({
        data: {
          program_id: w.program_id, store_id: w.store_id, kind: 'double_stamp', multiplier: 2, message: 'Sellos dobles',
          starts_at: launch, accounts: { create: { account_id } },
        },
      });
      expect(await planner.announceBenefit(id, launch, now)).toBe(1);
    };
    await announce(c.account_id);
    await job.handle();
    expect(rang(c)).toHaveLength(0);
    now = launch;
    await job.handle();
    expect(rang(c)).toMatchObject([{ body: 'Sellos dobles' }]);

    now = new Date(launch.getTime() - 14 * DAY);
    await announce(late.account_id);
    now = new Date(launch.getTime() + 11 * DAY);
    await job.handle();
    expect(await prisma.loyalty_notices.findFirstOrThrow({ where: { account_id: late.account_id } })).toMatchObject({
      status: 'skipped', skip_reason: 'too_late',
    });
  });

  it('el saldo a favor se anuncia en la sede que lo dio, aunque ya no esté en la tarjeta', async () => {
    const sur = await world();
    const norte = await branch(sur, { active: false, left_at: now });
    const c = await card(norte, { stamps: 0 });
    await reward(norte, c, { reward_type: 'store_credit', reward_value: 5_000, status: 'credited', expires_at: null });
    await job.handle();
    expect(rang(c)).toMatchObject([{ body: expect.stringContaining(`en ${norte.name}.`) }]);
  });

  it('«Te esperamos» mira la última compra, aunque no haya dado sello', async () => {
    const w = await world();
    const bought = async (c: Card, days: number, reason_code: string) =>
      prisma.withoutScope().loyalty_evaluations.create({
        data: {
          source_type: 'order', source_id: 900_000 + ++next, store_id: w.store_id, account_id: c.account_id,
          status: 'done', reason_code, paid_at: new Date(now.getTime() - days * DAY),
        },
      });
    const old = { stamps: 1, last: new Date(now.getTime() - 31 * DAY) };
    const [recent, voided, later] = [await card(w, old), await card(w, old), await card(w, { ...old, last: new Date(now.getTime() - 60 * DAY) })];
    await bought(recent, 1, 'below_minimum');
    await bought(voided, 1, 'sale_void');
    await bought(later, 31, 'cooldown');
    await job.planCommercial();
    expect((await all()).map(({ kind, account_id }) => [kind, account_id])).toEqual(
      expect.arrayContaining([['away', voided.account_id], ['away', later.account_id]]),
    );
    expect(await all()).toHaveLength(2);
    // Compra sin sello antes de que salga.
    await bought(later, 0, 'below_minimum');
    await job.handle();
    expect((await prisma.loyalty_notices.findFirstOrThrow({ where: { account_id: voided.account_id } })).status).toBe('sent');
    expect(await prisma.loyalty_notices.findFirstOrThrow({ where: { account_id: later.account_id } })).toMatchObject({
      status: 'skipped', skip_reason: 'came_back',
    });
  });

  it('la tienda elige medio y tope; WhatsApp pide una plantilla que sirva', async () => {
    const service = new LoyaltyNoticeSettingsService(prisma, settings, audit as never);
    const w = await world();
    const owner = { store_id: w.store_id, organization_id, user_id: await customer() };
    await expect(service.read(w.store_id)).resolves.toEqual({ channel: null, template_id: null, per_week: 2, away_days: 30 });
    await expect(service.update(owner, { channel: 'whatsapp' })).rejects.toMatchObject({ errorCode: 'LOYALTY_NOTICE_TEMPLATE_INVALID' });
    const social = await prisma.social_channels.create({ data: { store_id: w.store_id } });
    const template = (name: string, over = {}) =>
      prisma.crm_message_templates.create({
        data: {
          store_id: w.store_id, social_channel_id: social.id, name, language: 'es', category: 'MARKETING',
          status: 'APPROVED', components: TEMPLATE, ...over,
        },
      });
    const wrong = await template('corta', { components: [{ type: 'BODY', text: 'Hola {{1}}.', example: { body_text: [['Ana']] } }] });
    await expect(service.update(owner, { channel: 'whatsapp', template_id: wrong.id })).rejects.toMatchObject({
      errorCode: 'LOYALTY_NOTICE_TEMPLATE_INVALID',
    });
    const silent = await template('sin_salida', { components: [{ ...TEMPLATE[0], text: 'Hola {{1}}: {{2}} Gracias.' }] });
    await expect(service.update(owner, { channel: 'whatsapp', template_id: silent.id })).rejects.toMatchObject({
      errorCode: 'LOYALTY_NOTICE_TEMPLATE_INVALID',
    });
    // Sin elegir WhatsApp, una que no sirve tampoco se guarda en silencio.
    await expect(service.update(owner, { template_id: silent.id })).rejects.toMatchObject({
      errorCode: 'LOYALTY_NOTICE_TEMPLATE_INVALID',
    });
    const good = await template('aviso_tarjeta');
    const elsewhere = await world();
    const other_social = await prisma.social_channels.create({ data: { store_id: elsewhere.store_id } });
    await template('de_otra_tienda', { store_id: elsewhere.store_id, social_channel_id: other_social.id });
    await template('de_servicio', { category: 'UTILITY' });
    // La pantalla ofrece las propias, la que sirve primero, y dice qué les falta a las demás.
    await expect(service.templates(w.store_id)).resolves.toEqual([
      { id: good.id, name: 'aviso_tarjeta', language: 'es', problem: null },
      { id: wrong.id, name: 'corta', language: 'es', problem: expect.stringContaining('dos datos') },
      { id: silent.id, name: 'sin_salida', language: 'es', problem: expect.stringContaining('Responde BAJA') },
    ]);
    await expect(
      service.update(owner, { channel: 'whatsapp', template_id: good.id, per_week: 1, away_days: null }),
    ).resolves.toEqual({ channel: 'whatsapp', template_id: good.id, per_week: 1, away_days: null });
    // Pasar a correo y volver no pierde la plantilla.
    await expect(service.update(owner, { channel: 'email' })).resolves.toMatchObject({ channel: 'email', template_id: good.id });
    await expect(service.update(owner, { channel: 'whatsapp' })).resolves.toMatchObject({ channel: 'whatsapp', template_id: good.id });

    // Meta suspende la plantilla: el límite se puede bajar; volver a elegirla, no.
    await prisma.crm_message_templates.update({ where: { id: good.id }, data: { status: 'PAUSED' } });
    await expect(service.update(owner, { per_week: 2, away_days: 45 })).resolves.toMatchObject({ per_week: 2, away_days: 45 });
    await expect(service.update(owner, { per_week: 1, away_days: null })).resolves.toMatchObject({ channel: 'whatsapp', per_week: 1, away_days: null });
    await service.update(owner, { channel: 'email' });
    await expect(service.update(owner, { channel: 'whatsapp' })).rejects.toMatchObject({ errorCode: 'LOYALTY_NOTICE_TEMPLATE_INVALID' });
    await prisma.crm_message_templates.update({ where: { id: good.id }, data: { status: 'APPROVED' } });
    await service.update(owner, { channel: 'whatsapp' });

    const c = await card(w, { wallet: false, consent: { whatsapp_consent: 'opted_in' } });
    const { id } = await schedule('one_left', w, c);
    // Meta no respondió a tiempo: pudo llegar, así que no se repite.
    send.mockResolvedValueOnce({ status: 'failed', provider: 'meta_cloud', error_code: 'TIMEOUT', retryable: true });
    await job.handle();
    now = new Date(now.getTime() + HOUR);
    await job.handle();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toMatchObject({
      channel: 'whatsapp', marketing: true,
      template: { name: 'aviso_tarjeta', variables: ['Laura', `Te falta 1 sello. Uno más en ${w.name} y ganas: 10 % de descuento.`] },
    });
    expect(await noticeOf(id)).toMatchObject({ status: 'failed', last_error: 'TIMEOUT' });

    await settings.updatePlatform({ enabled: false }, null);
    await expect(service.read(w.store_id)).rejects.toMatchObject({ errorCode: 'LOYALTY_NOT_AVAILABLE' });
    await expect(service.templates(w.store_id)).rejects.toMatchObject({ errorCode: 'LOYALTY_NOT_AVAILABLE' });
  });

  it('un mensaje terminado se quita y los que siguen no vuelven a sonar', async () => {
    const w = await world();
    const c = await card(w);
    google.objects.get(c.object_ref!)!.messages = [
      { id: 'viejo', messageType: 'TEXT_AND_NOTIFY', displayInterval: { end: { date: '2020-01-01T00:00:00Z' } } },
      { id: 'vigente', messageType: 'TEXT_AND_NOTIFY', displayInterval: { end: { date: '2999-01-01T00:00:00Z' } } },
    ];
    const { id } = await schedule('one_left', w, c);
    await job.handle();
    expect(rang(c).map((message) => [message.id, message.messageType])).toEqual([
      ['vigente', 'TEXT'], [`aviso_${id}`, 'TEXT_AND_NOTIFY'],
    ]);
  });
});
