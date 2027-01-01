import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { Prisma } from '@prisma/client';
import Redis from 'ioredis';
import { Client } from 'pg';
import { GlobalPrismaService } from '../../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../../testing/destructive-e2e.guard';
import { termsVersion } from '../../../../ecommerce/loyalty/loyalty-terms';
import { EcommerceLoyaltyService } from '../../../../ecommerce/loyalty/ecommerce-loyalty.service';
import { CustomersService } from '../../../customers/customers.service';
import { OrderHistoryService } from '../../../orders/order-history/order-history.service';
import { LoyaltyCardsService } from '../../cards/loyalty-cards.service';
import { LoyaltyTurnService } from '../../cards/loyalty-turn.service';
import { LoyaltyLedgerService } from '../../ledger/loyalty-ledger.service';
import { LoyaltyCatalogService } from '../../programs/loyalty-catalog.service';
import { LoyaltyProgramsService } from '../../programs/loyalty-programs.service';
import { LoyaltySecretsService } from '../../loyalty-secrets.service';
import { LoyaltySettingsService } from '../../settings/loyalty-settings.service';
import { IssuerHealthService } from '../issuer-health.service';
import { IssuerResolver } from '../issuer-resolver.service';
import { IssuersService } from '../issuers.service';
import { fakeServiceAccount } from '../pass-platform.fakes-spec';
import { PassSyncJob } from '../pass-sync.job';
import { GooglePassPlatform } from './google-pass.platform';
import { GooglePassService } from './google-pass.service';
import { GoogleWalletClient } from './google-wallet.client';
import { FakeGoogleWallet } from './google-wallet.fakes-spec';
import { GoogleWalletLimiter } from './google-wallet.limiter';

const migration = (name: string) =>
  readFileSync(join(__dirname, `../../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
const LONG_AGO = new Date('2026-01-01T00:00:00Z');
/** El Redis de este trabajo de CI; en otra parte, el local. */
const REDIS_PORT = Number(process.env.QUERY_BUDGET_REDIS_PORT ?? 6379);

/** QUI-1492 — del botón a la billetera, con un Google falso y Postgres y Redis de verdad. */
describeDestructiveE2E('Tarjeta en Google Wallet contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(120_000);
  const run = Date.now();
  const previous_key = process.env.LOYALTY_ENCRYPTION_KEY;
  const google = new FakeGoogleWallet();
  const redis = new Redis({ host: 'localhost', port: REDIS_PORT, db: 9, maxRetriesPerRequest: 3 });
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
  const resolver = new IssuerResolver(prisma, settings);
  let loyalty: EcommerceLoyaltyService;
  let wallet: GooglePassService;
  let queue: PassSyncJob;
  let issuers: IssuersService;
  let organization_id: number;
  let customer_role_id: number;
  let vendix_issuer: number;
  let next = 0;
  const report = jest.fn();
  const recover = jest.fn();

  beforeAll(async () => {
    assertDisposableDatabase();
    process.env.LOYALTY_ENCRYPTION_KEY = 'clave-de-prueba-solo-para-este-spec-0002';
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    const db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    await db.query(migration('20270626090000_loyalty_core'));
    await db.query(migration('20270626090900_loyalty_passes'));
    await db.end();
    await prisma.loyalty_passes.deleteMany({});
    await prisma.loyalty_wallet_issuers.deleteMany({});
    await google.start();
    organization_id = (
      await prisma.organizations.create({
        data: { name: 'Google', slug: `google-${run}`, email: `google-${run}@example.com` },
      })
    ).id;
    const role = { name: 'customer', organization_id: null, is_system_role: true };
    customer_role_id = ((await raw.roles.findFirst({ where: role })) ?? (await raw.roles.create({ data: role }))).id;
  });

  beforeEach(async () => {
    google.reset();
    report.mockReset();
    recover.mockReset();
    await redis.flushdb();
    await prisma.loyalty_passes.deleteMany({});
    await prisma.loyalty_wallet_issuers.deleteMany({});
    await settings.updatePlatform({ enabled: true, all_stores: true, google: true }, null);
    const client = new GoogleWalletClient(new GoogleWalletLimiter(redis), google.urls);
    const images = { publicUrl: async (id: number) => `https://api.example.com/logo-${id}.png` };
    const platform = new GooglePassPlatform(prisma, cards, turns, images as never, client, redis);
    const health = new IssuerHealthService(
      prisma, secrets,
      { report, recover } as never,
      { getPlatformOrganizationId: async () => organization_id } as never,
      [platform],
    );
    queue = new PassSyncJob(prisma, settings, health);
    issuers = new IssuersService(prisma, secrets, health, audit as never);
    wallet = new GooglePassService(prisma, resolver, health, queue, turns, client);
    loyalty = new EcommerceLoyaltyService(
      prisma, settings, cards,
      { checkEnroll: async () => undefined } as never,
      { announceTableChanged: jest.fn() } as never,
      {} as never,
      { isEnforce: () => false } as never,
      { signUrl: async () => undefined } as never,
      wallet,
      {} as never,
    );
    loyalty.enroll_floor_ms = 0;
    vendix_issuer = await activeIssuer(null);
    google.requests.length = 0;
  });

  afterAll(async () => {
    await prisma.loyalty_passes.deleteMany({});
    await prisma.loyalty_wallet_issuers.deleteMany({});
    await settings.updatePlatform({ enabled: false, all_stores: false, google: false }, null);
    if (previous_key === undefined) delete process.env.LOYALTY_ENCRYPTION_KEY;
    else process.env.LOYALTY_ENCRYPTION_KEY = previous_key;
    jest.restoreAllMocks();
    await google.stop();
    await redis.quit();
    await store_prisma.$disconnect();
    await prisma.$disconnect();
  });

  const activeIssuer = async (owner: number | null) => {
    const { id } = await issuers.create(
      {
        label: `Emisor ${++next}`, organization_id: owner,
        issuer_id: `33880000000000${String(next).padStart(5, '0')}`,
        service_account_secret: fakeServiceAccount().file,
      } as never,
      null,
    );
    await issuers.activate(id, null);
    return id;
  };
  const newPhone = () => `301${String(run % 1000).padStart(3, '0')}${String(++next).padStart(4, '0')}`;

  /** Una tienda con su programa: 8 sellos, uno de regalo. */
  const world = async () => {
    const key = `${run}-${++next}`;
    const { id: store_id } = await prisma.stores.create({
      data: { name: `Tienda ${key}`, slug: `google-${key}`, organization_id, industries: ['retail'], timezone: 'America/Bogota' },
    });
    await prisma.store_loyalty_settings.create({ data: { store_id, enabled: true } });
    const program = await prisma.loyalty_programs.create({
      data: {
        organization_id, owner_store_id: store_id, name: 'Club de prueba', status: 'active', bg_color: '#1E1B4B',
        stores: { create: [{ store_id, joined_at: LONG_AGO }] },
      },
    });
    const version = await prisma.loyalty_program_versions.create({
      data: {
        program_id: program.id, version: 1, earn_mode: 'purchase', stamps_required: 8, welcome_stamps: 1,
        reward_type: 'percent', reward_value: 10, claim_days: 30,
      },
    });
    await prisma.loyalty_programs.update({ where: { id: program.id }, data: { current_version_id: version.id } });
    return { store_id, store_name: `Tienda ${key}`, program_public_id: program.public_id, version_id: version.id };
  };
  type World = Awaited<ReturnType<typeof world>>;
  const site = (w: World, customer_id: number | null = null) => ({ store_id: w.store_id, organization_id, customer_id });

  const newCustomer = async (store_id: number, phone: string) => {
    const key = `${run}-${++next}`;
    return (
      await prisma.users.create({
        data: {
          organization_id, email: `g-${key}@example.com`, username: `g-${key}`, password: 'x',
          first_name: 'Guardado', last_name: 'Reservado', phone,
          user_roles: { create: { role_id: customer_role_id } }, store_users: { create: { store_id } },
        },
      })
    ).id;
  };
  const enroll = async (w: World, phone = newPhone(), customer_id: number | null = null) =>
    (
      await loyalty.enroll(
        site(w, customer_id),
        {
          first_name: 'Laura', last_name: 'Gómez', phone, marketing_opt_in: false,
          terms_version: termsVersion(w.version_id, true), source: 'store_qr',
        },
        { ip: '10.0.0.1' },
      )
    ).card_token;
  const save = (w: World, token: string) => loyalty.saveToGoogle(site(w), token);
  const linkOf = (token: string) =>
    prisma.loyalty_cards.findUniqueOrThrow({
      where: { token_hash: secrets.hmac('token', token) },
      include: { account: true, passes: true },
    });
  /** `card_id`: la compra entró por ese enlace. */
  const buy = async (w: World, customer_id: number | null, card_id?: number) => {
    const { id } = await prisma.orders.create({
      data: {
        store_id: w.store_id, customer_id, order_number: `G-${run}-${++next}`, state: 'finished',
        subtotal_amount: 20_000, grand_total: 20_000,
        order_items: { create: { product_name: 'Producto', quantity: 1, unit_price: 20_000, total_price: 20_000 } },
        payments: { create: { amount: 20_000, state: 'succeeded', paid_at: new Date() } },
        ...(card_id && { loyalty_card_orders: { create: { card_id } } }),
      },
    });
    await ledger.evaluate({ type: 'order', id });
    return id;
  };
  /** Pasa el minuto de espera y corre la cola. */
  const drain = async () => {
    await prisma.loyalty_passes.updateMany({ data: { next_attempt_at: null } });
    await queue.handle();
  };
  const onlyObject = () => {
    expect(google.objects.size).toBe(1);
    return [...google.objects.values()][0];
  };

  it('guardar crea la clase y el objeto, y el enlace lleva solo identificadores', async () => {
    const w = await world();
    const phone = newPhone();
    const token = await enroll(w, phone);
    await expect(loyalty.card(site(w), token)).resolves.toMatchObject({ wallets: { google: true } });

    const { url } = await save(w, token);
    const object = onlyObject();
    const claims = new JwtService({}).decode(url.split('/').pop()!) as Record<string, unknown>;
    expect(claims.payload).toEqual({ loyaltyObjects: [{ id: object.id, classId: object.classId }] });
    expect(object).toMatchObject({ state: 'ACTIVE', accountName: 'Laura G.', loyaltyPoints: { balance: { string: '1 de 8' } } });
    expect(google.classes.get(object.classId)).toMatchObject({
      issuerName: w.store_name,
      programName: 'Club de prueba', reviewStatus: 'UNDER_REVIEW', hexBackgroundColor: '#1E1B4B',
    });
    const sent = JSON.stringify(google.requests);
    expect(sent).not.toContain(token);
    expect(sent).not.toContain(phone);
    expect(sent).not.toContain('Gómez');
  });

  it('lleva el producto de la sede donde se activó y el último día, y cambia cuando la tienda los cambia', async () => {
    const [owner, branch] = [await world(), await world()];
    await prisma.loyalty_program_stores.updateMany({ where: { store_id: branch.store_id }, data: { active: false } });
    const { id: program_id } = await prisma.loyalty_programs.findUniqueOrThrow({ where: { public_id: owner.program_public_id } });
    const product = async (store_id: number, name: string) =>
      (await prisma.products.create({ data: { store_id, name, slug: `google-${run}-${++next}`, base_price: 20_000 } })).id;
    await prisma.loyalty_program_versions.update({
      where: { id: owner.version_id },
      data: { reward_type: 'product', reward_value: null, reward_product_id: await product(owner.store_id, 'Hamburguesa') },
    });
    const programs = new LoyaltyProgramsService(
      prisma, settings, new LoyaltyCatalogService(prisma, { signUrl: async () => undefined } as never), audit as never,
    );
    const actor = {
      store_id: owner.store_id, organization_id, is_super_admin: true,
      user_id: await newCustomer(owner.store_id, newPhone()),
    };
    const share = async (name: string) =>
      programs.share(actor, program_id, {
        store_id: branch.store_id, reward_product_id: await product(branch.store_id, name), reward_variant_id: null, earn_product_ids: [],
      });
    await share('Hamburguesa Norte');

    const guest = { ...branch, version_id: owner.version_id };
    const token = await enroll(guest);
    await save(guest, token);
    const texts = () =>
      Object.fromEntries((onlyObject().textModulesData as Array<{ id: string; body: string }>).map(({ id, body }) => [id, body]));
    expect(texts()).toMatchObject({ meta: 'Hamburguesa Norte gratis' });
    expect(texts()).not.toHaveProperty('fin');

    await programs.end(actor, program_id, '2099-07-31');
    await drain();
    expect(texts().fin).toBe('31 de julio de 2099. Los premios ganados valen hasta su fecha.');
    await share('Perro Norte');
    await drain();
    expect(texts().meta).toBe('Perro Norte gratis');
    await expect(loyalty.card(site(guest), token)).resolves.toMatchObject({ reward: { name: 'Perro Norte' }, ends_on: '2099-07-31' });
    await programs.clearEnd(actor, program_id);
    await drain();
    expect(texts()).not.toHaveProperty('fin');

    await programs.pause(actor, program_id);
    await drain();
    expect(texts()).toHaveProperty('pausa');
    expect(JSON.stringify(onlyObject().textModulesData)).toContain('Tu tarjeta está en pausa');
    await programs.activate(actor, program_id, true);
    await drain();
    expect(texts()).not.toHaveProperty('pausa');
  });

  it('una compra cambia el avance sola, sin sonar ni crear otro pase', async () => {
    const w = await world();
    const token = await enroll(w);
    await save(w, token);
    await buy(w, (await linkOf(token)).account.customer_id);
    await drain();
    expect(onlyObject().loyaltyPoints.balance.string).toBe('2 de 8');
    expect(google.writes('loyaltyClass')).toHaveLength(1);
    expect(JSON.stringify(google.requests)).not.toMatch(/notifyPreference|addMessage|TEXT_AND_NOTIFY/);
    expect((await linkOf(token)).passes[0]).toMatchObject({ attempts: 0, last_error: null });
  });

  it('sin confirmar: el pase no muestra el nombre guardado ni el avance del dueño; al confirmar en caja, sí', async () => {
    const w = await world();
    const phone = newPhone();
    const owner = await newCustomer(w.store_id, phone);
    await enroll(w, phone, owner);
    await buy(w, owner);
    await buy(w, owner);
    const token = await enroll(w, phone);
    await save(w, token);
    const page = await loyalty.card(site(w), token);
    expect(page).toMatchObject({ verified: false, stamps: 1 });
    expect(onlyObject().loyaltyPoints.balance.string).toBe('1 de 8');
    expect(JSON.stringify(google.requests)).not.toMatch(/Guardado|Reservado/);

    await cards.confirmAtCounter({ card_public_id: (await linkOf(token)).public_id, store_id: w.store_id, user_id: owner });
    await drain();
    expect(onlyObject().loyaltyPoints.balance.string).toBe('3 de 8');
  });

  it('el dueño abre con su cuenta un enlace ajeno: ese pase se vence y el botón guarda el suyo', async () => {
    const w = await world();
    const phone = newPhone();
    const owner = await newCustomer(w.store_id, phone);
    const strange = await enroll(w, phone);
    await save(w, strange);
    const strange_object = onlyObject();
    await buy(w, owner);

    const view = await loyalty.card(site(w, owner), strange);
    const own = view.card_token!;
    expect(own).toEqual(expect.any(String));
    expect(own).not.toBe(strange);
    expect(view.terms.accepted_at).toBeNull();
    expect(view.terms.text.join(' ')).toMatch(/Google recibe/);
    await expect(save(w, strange)).rejects.toMatchObject({ errorCode: 'LOYALTY_CARD_NOT_FOUND' });

    await loyalty.saveToGoogle(site(w, owner), own);
    await drain();
    const expired = google.objects.get(strange_object.id)!;
    expect(expired.state).toBe('EXPIRED');
    for (const field of ['accountName', 'loyaltyPoints', 'barcode']) expect(expired).not.toHaveProperty(field);
    expect((await linkOf(strange)).passes[0].status).toBe('voided');

    const [pass] = (await linkOf(own)).passes;
    expect(pass.object_ref).not.toBe(strange_object.id);
    expect(google.objects.size).toBe(2);
    expect(google.objects.get(pass.object_ref!)).toMatchObject({
      state: 'ACTIVE', loyaltyPoints: { balance: { string: '2 de 8' } },
    });

    // Las compras siguientes solo llegan al pase del dueño.
    await buy(w, owner);
    await drain();
    expect(google.objects.get(pass.object_ref!)!.loyaltyPoints.balance.string).toBe('3 de 8');
    expect(google.objects.get(strange_object.id)).not.toHaveProperty('loyaltyPoints');
  });

  it('sin confirmar, la compra de ese enlace suma en el pase aunque la orden siga sin cliente', async () => {
    const w = await world();
    const phone = newPhone();
    await newCustomer(w.store_id, phone);
    const token = await enroll(w, phone);
    await save(w, token);
    await buy(w, null, (await linkOf(token)).id);
    await drain();
    expect(onlyObject().loyaltyPoints.balance.string).toBe('2 de 8');
  });

  it('sabe si la persona la guardó, si la quitó y si la volvió a guardar', async () => {
    const w = await world();
    const token = await enroll(w);
    await save(w, token);
    const passes = async () => (await linkOf(token)).passes[0];
    expect(await passes()).toMatchObject({ status: 'created', installed_at: null });
    // Al minuto se vuelve a mirar, aunque no haya comprado.
    expect((await passes()).content_version > (await passes()).synced_version).toBe(true);
    onlyObject().hasUsers = true;
    await drain();
    expect(await passes()).toMatchObject({ status: 'installed', installed_at: expect.any(Date) });

    onlyObject().hasUsers = false;
    await buy(w, (await linkOf(token)).account.customer_id);
    await drain();
    expect(await passes()).toMatchObject({ status: 'removed', removed_at: expect.any(Date) });

    await save(w, token);
    expect(await passes()).toMatchObject({ status: 'created', removed_at: null });
    expect(onlyObject().loyaltyPoints.balance.string).toBe('2 de 8');
  });

  it('quien tarda en guardarla: se mira otra vez a los 10 minutos y al día, sin repetir ni frenar una compra', async () => {
    const w = await world();
    const token = await enroll(w);
    await save(w, token);
    await drain();
    /** Como si el primer toque hubiera sido hace `minutes` y desde entonces solo se miró a tiempo. */
    const later = (minutes: number, looked: number) => prisma.$executeRaw(Prisma.sql`
      UPDATE loyalty_passes
         SET created_at = now() - make_interval(mins => ${minutes}::int),
             updated_at = now() - make_interval(mins => ${minutes - looked}::int)`);
    const looks = async () => {
      const before = google.writes('loyaltyObject').length;
      await queue.handle();
      await queue.handle();
      return google.writes('loyaltyObject').length - before;
    };
    await later(9, 1);
    expect(await looks()).toBe(0);
    await later(11, 1);
    expect(await looks()).toBe(1);
    await later(1_439, 11);
    expect(await looks()).toBe(0);
    // La espera de la última mirada no es de la cola: la compra sale enseguida.
    await buy(w, (await linkOf(token)).account.customer_id);
    expect(await looks()).toBe(1);
    expect(onlyObject().loyaltyPoints.balance.string).toBe('2 de 8');

    onlyObject().hasUsers = true;
    await later(1_441, 11);
    expect(await looks()).toBe(1);
    expect((await linkOf(token)).passes[0]).toMatchObject({ status: 'installed' });
    await later(3_000, 11);
    expect(await looks()).toBe(0);
  });

  it('eliminar la tarjeta vence el pase y borra el nombre, aunque la hubiera quitado del celular', async () => {
    const w = await world();
    const token = await enroll(w);
    await save(w, token);
    await prisma.loyalty_passes.updateMany({ data: { status: 'removed' } });
    await loyalty.close(site(w), token);
    await drain();
    const object = onlyObject();
    expect(object.state).toBe('EXPIRED');
    for (const field of ['accountName', 'loyaltyPoints', 'barcode']) expect(object).not.toHaveProperty(field);
    expect((await linkOf(token)).passes[0].status).toBe('voided');
  });

  it('dos toques a la vez crean un solo objeto', async () => {
    const w = await world();
    const token = await enroll(w);
    const [first, second] = await Promise.all([save(w, token), save(w, token)]);
    expect(first.url).toMatch(/^https:\/\/pay\.google\.com/);
    expect(second.url).toMatch(/^https:\/\/pay\.google\.com/);
    expect(google.requests.filter(({ method, path }) => method === 'POST' && path === 'loyaltyObject')).toHaveLength(1);
    expect((await linkOf(token)).passes).toHaveLength(1);
  });

  it('si Google rechaza la clase de un comercio, los demás siguen', async () => {
    const [bad, good] = [await world(), await world()];
    const tokens = [await enroll(bad), await enroll(good)];
    for (const [index, w] of [bad, good].entries()) await save(w, tokens[index]);
    for (const [id, saved] of google.classes) {
      if (id.endsWith(bad.program_public_id)) saved.reviewStatus = 'REJECTED';
    }
    await redis.flushdb();
    for (const [index, w] of [bad, good].entries()) await buy(w, (await linkOf(tokens[index])).account.customer_id);
    await drain();
    expect((await linkOf(tokens[0])).passes[0].last_error).toMatch(/^Google rechazó la tarjeta de esta tienda/);
    const saved = [...google.objects.values()].find(({ classId }) => classId.endsWith(good.program_public_id))!;
    expect(saved.loyaltyPoints.balance.string).toBe('2 de 8');
    expect(await wallet.available(good.store_id)).toBe(true);
    // Vendix sabe cuál tienda es desde el primer intento, sin tapar el rechazo de otra.
    const { program_id } = (await linkOf(tokens[0])).account;
    const dedupeKey = `loyalty-pass-rejected:${program_id}`;
    expect(report.mock.calls).toEqual([
      [expect.objectContaining({
        dedupeKey, title: expect.stringContaining(`«${bad.store_name}»`),
        details: expect.objectContaining({ Tienda: bad.store_name }),
      })],
    ]);
    expect(recover).not.toHaveBeenCalled();

    for (const saved of google.classes.values()) saved.reviewStatus = 'APPROVED';
    await drain();
    expect((await linkOf(tokens[0])).passes[0]).toMatchObject({ attempts: 0, last_error: null });
    expect(recover.mock.calls).toEqual([[expect.objectContaining({ dedupeKey })]]);
  });

  it('anular la venta quita el sello también en la billetera', async () => {
    const w = await world();
    const token = await enroll(w);
    await save(w, token);
    const id = await buy(w, (await linkOf(token)).account.customer_id);
    await drain();
    expect(onlyObject().loyaltyPoints.balance.string).toBe('2 de 8');
    await prisma.orders.update({ where: { id }, data: { state: 'cancelled' } });
    await ledger.evaluate({ type: 'order', id });
    await drain();
    expect(onlyObject().loyaltyPoints.balance.string).toBe('1 de 8');
  });

  it('si Google no responde, lo dice, no da enlace y la cola lo intenta después', async () => {
    const w = await world();
    const token = await enroll(w);
    google.onRequest = () => ({ status: 503 });
    await expect(save(w, token)).rejects.toMatchObject({ errorCode: 'LOYALTY_WALLET_FAILED' });
    await expect(loyalty.card(site(w), token)).resolves.toMatchObject({ stamps: 1 });
    google.onRequest = () => undefined;
    await drain();
    expect(onlyObject().state).toBe('ACTIVE');
  });

  it('insistir con Google caído no gasta intentos ni corre la espera de la cola', async () => {
    const w = await world();
    const token = await enroll(w);
    google.onRequest = () => ({ status: 503 });
    const pass = async () => (await linkOf(token)).passes[0];
    for (let tap = 0; tap < 6; tap++) {
      await redis.flushdb(); // Ya pasó el plazo entre un toque y otro.
      await expect(save(w, token)).rejects.toMatchObject({ errorCode: 'LOYALTY_WALLET_FAILED' });
    }
    expect(await pass()).toMatchObject({ attempts: 0, next_attempt_at: null, last_error: 'Google respondió 503' });

    await queue.handle();
    const waiting = await pass();
    expect(waiting.attempts).toBe(1);
    await redis.flushdb();
    await expect(save(w, token)).rejects.toMatchObject({ errorCode: 'LOYALTY_WALLET_FAILED' });
    expect(await pass()).toMatchObject({ attempts: 1, next_attempt_at: waiting.next_attempt_at });
  });

  it('toques seguidos dan el enlace sin volver a escribir en Google', async () => {
    const w = await world();
    const token = await enroll(w);
    await save(w, token);
    const sent = google.requests.length;
    for (let tap = 0; tap < 5; tap++) {
      expect((await save(w, token)).url).toMatch(/^https:\/\/pay\.google\.com/);
    }
    expect(google.requests).toHaveLength(sent);
  });

  it('si la tienda quita su color, Google también lo olvida', async () => {
    const w = await world();
    const token = await enroll(w);
    await save(w, token);
    const { classId } = onlyObject();
    await prisma.loyalty_programs.update({ where: { public_id: w.program_public_id }, data: { bg_color: null } });
    await buy(w, (await linkOf(token)).account.customer_id);
    await drain();
    expect(google.classes.get(classId)).not.toHaveProperty('hexBackgroundColor');
    const written = google.writes('loyaltyClass').length;
    await redis.flushdb();
    await buy(w, (await linkOf(token)).account.customer_id);
    await drain();
    expect(google.writes('loyaltyClass')).toHaveLength(written);
  });

  it('clave rechazada: la tarjeta pasa al emisor nuevo al volver a guardarla', async () => {
    const w = await world();
    const token = await enroll(w);
    await save(w, token);
    const before = onlyObject().id;
    await prisma.loyalty_wallet_issuers.update({ where: { id: vendix_issuer }, data: { status: 'revoked' } });
    await expect(save(w, token)).rejects.toMatchObject({ errorCode: 'LOYALTY_WALLET_NOT_AVAILABLE' });
    await expect(loyalty.card(site(w), token)).resolves.toMatchObject({ wallets: { google: false } });

    const replacement = await activeIssuer(null);
    await save(w, token);
    const [pass] = (await linkOf(token)).passes;
    expect(pass.issuer_id).toBe(replacement);
    expect(pass.object_ref).not.toBe(before);
    expect(google.objects.has(pass.object_ref!)).toBe(true);
  });

  it.each([
    ['Vendix apagado', { enabled: false }, 'LOYALTY_NOT_AVAILABLE'],
    ['Google Wallet apagado', { google: false }, 'LOYALTY_WALLET_NOT_AVAILABLE'],
  ])('%s: ni botón, ni pase, ni una petición', async (_, off, errorCode) => {
    const w = await world();
    const token = await enroll(w);
    await settings.updatePlatform(off, null);
    expect(await wallet.available(w.store_id)).toBe(false);
    await expect(save(w, token)).rejects.toMatchObject({ errorCode });
    await queue.handle();
    expect(google.requests).toEqual([]);
    expect(await prisma.loyalty_passes.count()).toBe(0);
    if (errorCode === 'LOYALTY_WALLET_NOT_AVAILABLE') {
      const offer = await loyalty.offer(site(w));
      expect(offer!.terms.version).toBe(termsVersion(w.version_id));
      expect(JSON.stringify(offer)).not.toMatch(/Google/);
    }
  });

  it('entre varios servidores, nunca más de 10 peticiones en un segundo', async () => {
    const servers = [1, 2, 3].map(() => new GoogleWalletLimiter(redis));
    const times: number[] = [];
    await Promise.all(
      Array.from({ length: 30 }, async (_, index) => {
        await servers[index % 3].wait(AbortSignal.timeout(20_000));
        times.push(performance.now());
      }),
    );
    times.sort((a, b) => a - b);
    for (let index = 10; index < times.length; index++) {
      expect(times[index] - times[index - 10]).toBeGreaterThan(1_000);
    }
  });
});
