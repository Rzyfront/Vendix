import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { ProductVariantService } from '../../products/services/product-variant.service';
import { LoyaltyCustomersService } from '../cards/loyalty-customers.service';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { quoteLoyaltyCoupon } from '../rewards/loyalty-coupon.validation';
import { LoyaltyRewardsService } from '../rewards/loyalty-rewards.service';
import { LoyaltySalesService } from '../sales/loyalty-sales.service';
import type { LoyaltyActor } from '../settings/loyalty-actor';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { LoyaltyStoreSettingsService } from '../settings/loyalty-store-settings.service';
import { LoyaltyCatalogService } from './loyalty-catalog.service';
import { LoyaltyProgramsService } from './loyalty-programs.service';
import { EXAMPLE_RULES, type LoyaltyProgramRules, loyaltyProgramState } from './program-rules';

const CORE = join(__dirname, '../../../../../prisma/migrations/20270626090000_loyalty_core/migration.sql');
const NOW = new Date('2027-07-05T17:00:00Z');
const DAY = 86_400_000;
const later = (days: number) => new Date(NOW.getTime() + days * DAY);
const DESIGN = {
  name: 'Tarjeta', card_title: null, icon: 'star', bg_color: '#A5301E', fg_color: '#FFFFFF', accent_color: '#FFFFFF',
};
const code = (name: string) => expect.objectContaining({ errorCode: name });

describeDestructiveE2E('Configurar la fidelidad contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(120_000);
  const prisma = new GlobalPrismaService();
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const settings = new LoyaltySettingsService(prisma, audit as never);
  const ledger = new LoyaltyLedgerService(prisma, settings, { report: jest.fn() } as never, { announce: jest.fn() } as never);
  const catalog = new LoyaltyCatalogService(prisma, { signUrl: async (key?: string | null) => key ?? undefined } as never);
  const programs = new LoyaltyProgramsService(prisma, settings, catalog, audit as never);
  const customers = new LoyaltyCustomersService(prisma, programs, ledger, audit as never);
  const rewards = new LoyaltyRewardsService(prisma, settings);
  const sales = new LoyaltySalesService(prisma, settings, ledger);
  const qr = { generateDataUrl: jest.fn().mockResolvedValue('data:image/png;base64,AA==') };
  const options = new LoyaltyStoreSettingsService(prisma, settings, audit as never, qr as never);
  const variants = new ProductVariantService(prisma as never, {} as never, {} as never, {} as never, {} as never);
  const run = Date.now();
  let db: Client;
  let organization_id: number;
  let role_id: number;
  let next = 0;

  beforeAll(async () => {
    assertDisposableDatabase();
    db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    // Los únicos parciales y el disparador del libro solo están en la migración.
    await db.query(readFileSync(CORE, 'utf8'));
    // Igual que la migración 20260917113922_pos_search_extensions.
    await db.query('CREATE EXTENSION IF NOT EXISTS unaccent');
    await db.query(`
      CREATE OR REPLACE FUNCTION public.immutable_unaccent(text) RETURNS text
      LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT AS $func$
        SELECT replace(replace(unaccent('unaccent'::regdictionary,
          replace(replace($1, 'ñ', chr(57344)), 'Ñ', chr(57345))), chr(57344), 'ñ'), chr(57345), 'Ñ')
      $func$`);
    organization_id = (
      await prisma.organizations.create({
        data: { name: 'Fidelidad', slug: `fid-${run}`, email: `fid-${run}@example.com` },
      })
    ).id;
    const role = await db.query<{ id: number }>('INSERT INTO roles (name, organization_id) VALUES ($1, $2) RETURNING id', [
      `fid-${run}`, organization_id,
    ]);
    role_id = role.rows[0].id;
    const permission = await db.query<{ id: number }>(
      `INSERT INTO permissions (name, path, method) VALUES ('store:loyalty:manage', '/fid-${run}', 'PATCH')
       ON CONFLICT (name) DO UPDATE SET status = 'active' RETURNING id`,
    );
    await db.query('INSERT INTO role_permissions (role_id, permission_id) VALUES ($1, $2)', [role_id, permission.rows[0].id]);
    await settings.updatePlatform({ enabled: true, all_stores: true }, null);
  });

  afterAll(async () => {
    await db.end();
    await prisma.$disconnect();
  });

  const newUser = async (first_name = 'Persona') => {
    const key = `${run}-${++next}`;
    return (
      await prisma.users.create({
        data: {
          organization_id, email: `f-${key}@example.com`, username: `f-${key}`, password: 'x',
          first_name, last_name: 'Prueba', phone: '3000000000',
        },
      })
    ).id;
  };
  const newStore = async (name = 'Sede') => {
    const key = `${run}-${++next}`;
    const { id } = await prisma.stores.create({
      data: { name, slug: `fid-${key}`, organization_id, industries: ['retail'], timezone: 'America/Bogota' },
    });
    return id;
  };
  const newProduct = async (store_id: number, name: string, extra: Record<string, unknown> = {}) =>
    (
      await prisma.products.create({
        data: { store_id, name, slug: `p-${run}-${++next}`, base_price: 22_000, cost_price: 9_000, ...extra },
      })
    ).id;
  const allow = (user_id: number, store_id: number) =>
    db.query('INSERT INTO user_roles (user_id, role_id, store_id) VALUES ($1, $2, $3)', [user_id, role_id, store_id]);

  /** Una sede con su dueño y su producto, sin programa todavía. */
  const newShop = async () => {
    const store_id = await newStore();
    const user_id = await newUser('Dueño');
    await allow(user_id, store_id);
    const actor: LoyaltyActor = { store_id, organization_id, user_id, is_super_admin: false };
    const reward_product_id = await newProduct(store_id, 'Hamburguesa');
    const rules: LoyaltyProgramRules = { ...EXAMPLE_RULES, reward_product_id };
    return { actor, store_id, rules };
  };
  const activeShop = async (change: Partial<LoyaltyProgramRules> = {}) => {
    const shop = await newShop();
    const draft = await programs.create(shop.actor, { design: DESIGN, rules: { ...shop.rules, ...change } }, NOW);
    const program = await programs.activate(shop.actor, draft.id, true, NOW);
    return { ...shop, rules: program.rules, program };
  };
  const newCard = async (program_id: number, store_id: number) => {
    const { current_version_id } = await prisma.loyalty_programs.findUniqueOrThrow({ where: { id: program_id } });
    return (
      await prisma.loyalty_accounts.create({
        data: {
          organization_id, program_id, customer_id: await newUser('Clienta'), cycle_version_id: current_version_id!,
          enrolled_store_id: store_id, created_at: NOW,
        },
      })
    ).id;
  };
  let keys = 0;
  const adjust = (actor: LoyaltyActor, card: number, stamps: number, idempotency_key = `ajuste-${++keys}-x`) =>
    customers.adjust(actor, card, { stamps, reason: 'Corrección de prueba', idempotency_key }, NOW);

  const rewardIn = async (card: number) =>
    (await prisma.loyalty_rewards.findFirstOrThrow({ where: { account_id: card }, orderBy: { id: 'desc' } })).id;
  /** La caja de esa sede prepara el premio, como al escanear la tarjeta. */
  const claim = (store_id: number, reward_id: number) =>
    RequestContextService.runIsolated({ store_id, organization_id, is_super_admin: false, is_owner: true } as never, () =>
      rewards.prepare(reward_id, store_id),
    );
  /** Lo que descuenta el premio si en la venta va ese producto. */
  const discount = async (
    store_id: number, card: number, line: { product_id: number; variant_id: number | null; line_total: number },
  ) => {
    const { customer_id } = await prisma.loyalty_accounts.findUniqueOrThrow({ where: { id: card } });
    const { discount_amount } = await quoteLoyaltyCoupon(
      prisma.withoutScope() as never,
      { store_id, loyalty_reward_id: await rewardIn(card), max_units: 1 },
      { customer_id, order_id: null, subtotal: line.line_total, items: [{ ...line, quantity: 1 }] },
    );
    return discount_amount;
  };

  it('apagada en Vendix o bloqueada en la tienda, nada responde ni se guarda', async () => {
    const { actor, store_id, rules } = await newShop();
    const everything = () => [
      programs.overview(actor, NOW),
      programs.create(actor, { design: DESIGN, rules }, NOW),
      programs.assertAvailable(store_id),
      customers.list(actor, { page: 1, limit: 20, filter: 'all' }, NOW),
      customers.detail(actor, 1, NOW),
      adjust(actor, 1, 1),
      options.read(store_id),
      options.update(actor, { enabled: true }),
      options.ownQr(actor, NOW),
    ];
    const refuses = async () => {
      for (const attempt of await Promise.allSettled(everything())) {
        expect(attempt).toMatchObject({ status: 'rejected', reason: code('LOYALTY_NOT_AVAILABLE') });
      }
      expect(await prisma.loyalty_programs.count({ where: { owner_store_id: store_id } })).toBe(0);
    };
    await settings.updatePlatform({ enabled: false }, null);
    try {
      await refuses();
      expect(await prisma.store_loyalty_settings.count({ where: { store_id } })).toBe(0);
    } finally {
      await settings.updatePlatform({ enabled: true }, null);
    }
    await prisma.store_loyalty_settings.create({ data: { store_id, blocked: true } });
    await refuses();
  });

  it('abre con un ejemplo; el borrador se guarda incompleto y no se activa hasta tener premio y aceptar la marca', async () => {
    const { actor, store_id, rules } = await newShop();
    const first = await programs.overview(actor, NOW);
    expect(first).toMatchObject({ program: null, previous: null, example: { rules: { stamps_required: 8 } } });

    const draft = await programs.create(actor, { design: DESIGN, rules: EXAMPLE_RULES }, NOW);
    expect(draft).toMatchObject({ status: 'draft', version: 1, missing: 'Escoge el producto que se gana.' });
    await expect(programs.create(actor, { design: DESIGN, rules }, NOW)).rejects.toEqual(code('LOYALTY_PROGRAM_STATE'));
    await expect(programs.activate(actor, draft.id, true, NOW)).rejects.toEqual(code('LOYALTY_RULES_INVALID'));
    await programs.update(actor, draft.id, { rules }, NOW);
    await expect(programs.activate(actor, draft.id, false, NOW)).rejects.toEqual(code('LOYALTY_RULES_INVALID'));
    expect((await options.read(store_id)).enabled).toBe(false);

    const active = await programs.activate(actor, draft.id, true, NOW);
    expect(active).toMatchObject({ status: 'active', version: 1, reward_label: 'Hamburguesa gratis', missing: null });
    expect((await options.read(store_id)).enabled).toBe(true);
    await expect(programs.create(actor, { design: DESIGN, rules }, NOW)).rejects.toEqual(code('LOYALTY_STORE_HAS_PROGRAM'));
  });

  it('dos personas que crean a la vez dejan un solo borrador', async () => {
    const { actor, store_id, rules } = await newShop();
    const tries = await Promise.allSettled([1, 2, 3].map(() => programs.create(actor, { design: DESIGN, rules }, NOW)));
    expect(tries.filter((one) => one.status === 'fulfilled')).toHaveLength(1);
    expect(await prisma.loyalty_programs.count({ where: { owner_store_id: store_id } })).toBe(1);
  });

  it('no acepta un premio de otra tienda, por peso o apagado, ni colores que no se leen', async () => {
    const { actor, store_id, rules } = await newShop();
    const other = await newShop();
    for (const reward_product_id of [
      other.rules.reward_product_id,
      await newProduct(store_id, 'Queso', { pricing_type: 'weight' }),
      await newProduct(store_id, 'Viejo', { state: 'archived' }),
    ]) {
      await expect(
        programs.create(actor, { design: DESIGN, rules: { ...rules, reward_product_id } }, NOW),
      ).rejects.toEqual(code('LOYALTY_RULES_INVALID'));
    }
    await expect(
      programs.create(actor, { design: { ...DESIGN, fg_color: '#A5301E' }, rules }, NOW),
    ).rejects.toEqual(code('LOYALTY_RULES_INVALID'));
  });

  it('cambiar las reglas crea una versión y no toca la tarjeta empezada; el diseño no crea ninguna', async () => {
    const { actor, store_id, rules, program } = await activeShop();
    const started = await newCard(program.id, store_id);
    await adjust(actor, started, 2);

    const painted = await programs.update(actor, program.id, { design: { ...DESIGN, name: 'Otra' }, rules }, NOW);
    expect(painted).toMatchObject({ version: 1, design: { name: 'Otra' } });
    const changed = await programs.update(actor, program.id, { rules: { ...rules, stamps_required: 5 } }, NOW);
    expect(changed).toMatchObject({ version: 2, rules: { stamps_required: 5 } });

    expect(await customers.detail(actor, started, NOW)).toMatchObject({ stamps: 2, stamps_required: 8 });
    const fresh = await newCard(program.id, store_id);
    expect(await customers.detail(actor, fresh, NOW)).toMatchObject({ stamps: 0, stamps_required: 5 });
  });

  it('terminar cuenta las tarjetas a medias, anuncia la fecha y deja abrir otra tarjeta', async () => {
    const { actor, store_id, rules, program } = await activeShop();
    await adjust(actor, await newCard(program.id, store_id), 2);
    await newCard(program.id, store_id);
    await expect(programs.end(actor, program.id, '2027-07-04', NOW)).rejects.toEqual(code('LOYALTY_RULES_INVALID'));
    await expect(programs.end(actor, program.id, '2027-02-31', NOW)).rejects.toEqual(code('LOYALTY_RULES_INVALID'));

    const ending = await programs.end(actor, program.id, '2027-07-10', NOW);
    expect(ending).toMatchObject({ ends_on: '2027-07-10', counts: { cards: 2, half_way: 1, live_rewards: 0 } });
    // 11:59 p. m. de la tienda.
    expect(ending.ends_at).toEqual(new Date('2027-07-11T04:59:59.999Z'));
    expect(ending.conditions.join(' ')).toContain('Termina el 10/07/2027');
    expect(await programs.clearEnd(actor, program.id, NOW)).toMatchObject({ status: 'active', ends_on: null });

    await programs.end(actor, program.id, '2027-07-10', NOW);
    await expect(programs.update(actor, program.id, { rules }, later(10))).rejects.toEqual(code('LOYALTY_PROGRAM_STATE'));
    const after = await programs.overview(actor, later(10));
    expect(after).toMatchObject({ program: null, previous: { id: program.id } });
    const second = await programs.create(actor, { design: DESIGN, rules }, later(10));
    expect(await programs.activate(actor, second.id, true, later(10))).toMatchObject({ status: 'active' });
    expect((await prisma.loyalty_programs.findUniqueOrThrow({ where: { id: program.id } })).status).toBe('ended');
  });

  it('pausar y reanudar conservan la fecha de fin; solo se quita al pedirlo, también en pausa', async () => {
    const { actor, program } = await activeShop();
    await programs.end(actor, program.id, '2027-07-10', NOW);
    await programs.pause(actor, program.id, later(1));
    const resumed = await programs.activate(actor, program.id, true, later(2));
    expect(resumed).toMatchObject({ status: 'active', ends_on: '2027-07-10' });
    expect(resumed.conditions.join(' ')).toContain('Termina el 10/07/2027');
    // Reanudar dos veces, desde otra pestaña, tampoco la borra.
    expect((await programs.activate(actor, program.id, true, later(2))).ends_on).toBe('2027-07-10');

    await programs.pause(actor, program.id, later(3));
    expect(await programs.clearEnd(actor, program.id, later(3))).toMatchObject({ status: 'paused', ends_on: null });
    await programs.end(actor, program.id, '2027-07-10', later(3));
    await expect(programs.clearEnd(actor, program.id, later(10))).rejects.toEqual(code('LOYALTY_PROGRAM_STATE'));
  });

  it('con una tarjeta nueva activa, los clientes y premios de la anterior se siguen viendo', async () => {
    const { actor, store_id, rules, program } = await activeShop({ stamps_required: 3, welcome_stamps: 0 });
    const old = await newCard(program.id, store_id);
    await adjust(actor, old, 3);
    // Una sede que se retiró antes del final no conserva las tarjetas.
    const branch = await newStore('Sede Sur');
    await allow(actor.user_id, branch);
    const reward_product_id = await newProduct(branch, 'Hamburguesa Sur');
    await programs.share(
      actor, program.id, { store_id: branch, reward_product_id, reward_variant_id: null, earn_product_ids: [] }, NOW,
    );
    await programs.unshare(actor, program.id, branch, NOW);
    await programs.end(actor, program.id, '2027-07-10', NOW);
    const second = await programs.create(actor, { design: DESIGN, rules }, later(10));
    await programs.activate(actor, second.id, true, later(10));
    const fresh = await newCard(second.id, store_id);

    expect(await programs.overview(actor, later(10))).toMatchObject({
      program: { id: second.id }, previous: { id: program.id, live_rewards: 1 }, has_past_cards: true,
    });
    const ids = async (who: LoyaltyActor, filter: 'all' | 'past') =>
      (await customers.list(who, { page: 1, limit: 20, filter }, later(10))).data.map(({ id }) => id);
    expect(await ids(actor, 'all')).toEqual([fresh]);
    expect(await ids(actor, 'past')).toEqual([old]);
    expect(await customers.detail(actor, old, later(10))).toMatchObject({ rewards: 1, voidable_rewards: 1 });
    expect(
      await customers.adjust(
        actor, old, { stamps: -1, reason: 'Corrección de prueba', idempotency_key: 'anterior-1' }, later(10),
      ),
    ).toMatchObject({ stamps: 2, rewards: 0 });

    const guest = { ...actor, store_id: branch };
    expect(await programs.overview(guest, later(10))).toMatchObject({ previous: null, has_past_cards: false });
    expect(await ids(guest, 'past')).toEqual([]);
    await expect(customers.detail(guest, old, later(10))).rejects.toEqual(code('LOYALTY_CARD_NOT_FOUND'));
  });

  it('un premio apartado en una cuenta se ve, pero un ajuste no lo puede anular', async () => {
    const { actor, store_id, program } = await activeShop({ stamps_required: 3, welcome_stamps: 0 });
    const card = await newCard(program.id, store_id);
    await adjust(actor, card, 3);
    await prisma.loyalty_rewards.updateMany({ where: { account_id: card }, data: { status: 'reserved' } });
    expect(await customers.detail(actor, card, NOW)).toMatchObject({ rewards: 1, voidable_rewards: 0 });
    await expect(adjust(actor, card, -1)).rejects.toEqual(code('LOYALTY_ADJUST_NOT_ALLOWED'));
  });

  it('compartir pide permiso en las dos sedes y el producto equivalente', async () => {
    const { actor, store_id, rules, program } = await activeShop();
    const branch = await newStore('Sede Norte');
    const equal = await newProduct(branch, 'Hamburguesa Norte');
    const share = (reward_product_id: number | null) =>
      programs.share(
        actor, program.id,
        { store_id: branch, reward_product_id, reward_variant_id: null, earn_product_ids: [] }, NOW,
      );
    expect(await programs.candidates(actor, program.id, NOW)).toContainEqual({
      store_id: branch, name: 'Sede Norte', blocked: 'no_permission', older_cards: 0,
    });
    await expect(share(equal)).rejects.toEqual(code('LOYALTY_SHARE_FORBIDDEN'));

    await allow(actor.user_id, branch);
    await expect(share(null)).rejects.toEqual(code('LOYALTY_STORE_ITEMS_MISSING'));
    // El producto de la dueña no existe en la otra sede.
    await expect(share(rules.reward_product_id)).rejects.toEqual(code('LOYALTY_RULES_INVALID'));
    expect(await prisma.loyalty_program_stores.count({ where: { program_id: program.id } })).toBe(1);

    const shared = await share(equal);
    expect(shared.stores).toEqual([
      expect.objectContaining({ store_id, is_owner: true }),
      expect.objectContaining({ store_id: branch, reward_product: expect.objectContaining({ id: equal }) }),
    ]);

    // La otra sede la ve, pero no la cambia.
    const guest = { ...actor, store_id: branch };
    const seen = (await programs.overview(guest, NOW)).program!;
    expect(seen).toMatchObject({
      id: program.id, is_owner: false, reward_label: 'Hamburguesa Norte gratis', reward_product: { id: equal },
    });
    expect(seen.conditions).toContain('Con 8 sellos ganas: Hamburguesa Norte gratis.');
    expect((await programs.overview(actor, NOW)).program).toMatchObject({ reward_label: 'Hamburguesa gratis' });
    await expect(programs.pause(guest, program.id, NOW)).rejects.toEqual(code('LOYALTY_PROGRAM_NOT_OWNER'));

    // Otro premio: cada sede escoge el suyo. Otra regla: conserva el que tenía.
    expect(await programs.update(actor, program.id, { rules: { ...rules, stamps_required: 9 } }, NOW)).toMatchObject({
      version: 2, stores: [{}, { reward_product: { id: equal } }],
    });
    const other = { ...rules, reward_product_id: await newProduct(store_id, 'Perro') };
    await expect(programs.update(actor, program.id, { rules: other }, NOW)).rejects.toEqual(code('LOYALTY_STORE_ITEMS_MISSING'));

    const alone = await programs.unshare(actor, program.id, branch, NOW);
    expect(alone.stores).toHaveLength(1);
    expect((await programs.overview(guest, NOW)).program).toBeNull();
  });

  it('al agregar una sede dice cuántas tarjetas empezadas siguen con el premio de antes', async () => {
    const { actor, store_id, rules, program } = await activeShop();
    await newCard(program.id, store_id);
    const [before, after] = [await newStore('Sede Antes'), await newStore('Sede Después')];
    const share = async (branch: number) =>
      programs.share(
        actor, program.id,
        { store_id: branch, reward_product_id: await newProduct(branch, 'Igual'), reward_variant_id: null, earn_product_ids: [] },
        NOW,
      );
    const older = async () =>
      Object.fromEntries((await programs.candidates(actor, program.id, NOW)).map((row) => [row.store_id, row.older_cards]));
    await allow(actor.user_id, before);
    await allow(actor.user_id, after);
    // Esta sí escogió su equivalente del premio viejo.
    await share(before);
    await programs.unshare(actor, program.id, before, NOW);

    // Otra regla con el mismo premio no deja a nadie atrás.
    await programs.update(actor, program.id, { rules: { ...rules, stamps_required: 9 } }, NOW);
    expect(await older()).toMatchObject({ [before]: 0, [after]: 0 });

    const other = { ...rules, reward_product_id: await newProduct(store_id, 'Perro') };
    await programs.update(actor, program.id, { rules: other }, NOW);
    await newCard(program.id, store_id);
    expect(await older()).toMatchObject({ [before]: 0, [after]: 1 });
  });

  const newVariant = async (product_id: number, name: string) =>
    (await prisma.product_variants.create({ data: { product_id, name, sku: `v-${run}-${++next}` } })).id;

  it('la presentación que es premio no se borra mientras alguien la pueda ganar; después sí', async () => {
    const shop = await newShop();
    const { actor, store_id } = shop;
    const reward_variant_id = await newVariant(shop.rules.reward_product_id!, 'Grande');
    const rules = { ...shop.rules, reward_variant_id };
    const draft = await programs.create(actor, { design: DESIGN, rules }, NOW);
    const remove = () => variants.removeVariant(reward_variant_id);
    const inUse = (text: string) => ({ errorCode: 'LOYALTY_REWARD_VARIANT_IN_USE', message: expect.stringContaining(text) });
    await expect(remove()).rejects.toMatchObject(inUse('«Grande» es el premio de tu tarjeta'));
    await programs.activate(actor, draft.id, true, NOW);
    const card = await newCard(draft.id, store_id);
    await adjust(actor, card, 2);

    // Otro premio para las nuevas: la empezada todavía gana la de antes.
    await programs.update(actor, draft.id, { rules: { ...rules, reward_variant_id: null } }, NOW);
    await expect(remove()).rejects.toMatchObject(inUse('Hay 1 tarjeta de fidelidad en curso'));
    expect(await prisma.loyalty_program_versions.count({ where: { reward_variant_id } })).toBe(1);

    for (const stamps of [3, 3]) await adjust(actor, card, stamps);
    // Ya la ganó: se puede quitar, avisa y el cliente conserva lo prometido.
    await expect(remove()).resolves.toMatchObject({
      id: reward_variant_id,
      loyalty_notice: expect.stringMatching(/^Queda 1 premio de fidelidad sin reclamar de «Grande»\./),
    });
    expect((await customers.detail(actor, card, NOW)).reward_history).toEqual([
      expect.objectContaining({ label: 'Hamburguesa · Grande gratis', status: 'available' }),
    ]);
    expect(await prisma.loyalty_rewards.findFirst({ where: { account_id: card } })).toMatchObject({ product_id: null, variant_id: null });
    expect(await prisma.loyalty_program_versions.count({ where: { program_id: draft.id } })).toBe(2);
    expect((await customers.detail(actor, card, NOW)).rewards).toBe(1);
  });

  it('el premio de una presentación borrada descuenta lo que valía, no cualquier otra', async () => {
    const { actor, store_id, rules } = await newShop();
    const product_id = rules.reward_product_id!;
    const priced = async (parent: number, name: string, price_override: number) => {
      const id = await newVariant(parent, name);
      await prisma.product_variants.update({ where: { id }, data: { price_override } });
      return id;
    };
    const [small, large] = [await priced(product_id, 'Pequeño', 6_000), await priced(product_id, 'Grande', 14_000)];
    const chosen = { ...rules, reward_variant_id: small, stamps_required: 3, welcome_stamps: 0 };
    const draft = await programs.create(actor, { design: DESIGN, rules: chosen }, NOW);
    await programs.activate(actor, draft.id, true, NOW);
    const branch = await newStore('Sede Norte');
    await allow(actor.user_id, branch);
    const branch_product = await newProduct(branch, 'Hamburguesa Norte');
    const [mini, maxi] = [await priced(branch_product, 'Mini', 5_000), await priced(branch_product, 'Maxi', 18_000)];
    const equal = { store_id: branch, reward_product_id: branch_product, earn_product_ids: [] };
    await programs.share(actor, draft.id, { ...equal, reward_variant_id: mini }, NOW);
    const card = await newCard(draft.id, store_id);
    await adjust(actor, card, 2);

    // Las nuevas ganan otra cosa; la empezada completa con la suya y ya nadie más la va a ganar.
    const other = { ...chosen, reward_product_id: await newProduct(store_id, 'Perro'), reward_variant_id: null };
    const reward_product_id = await newProduct(branch, 'Perro Norte');
    await programs.update(
      actor, draft.id,
      { rules: other, equivalents: [{ store_id: branch, reward_product_id, reward_variant_id: null, earn_product_ids: [] }] },
      NOW,
    );
    await adjust(actor, card, 1);

    const here = { product_id, variant_id: large, line_total: 14_000 };
    const there = { product_id: branch_product, variant_id: maxi, line_total: 18_000 };
    await expect(discount(store_id, card, here)).rejects.toEqual(code('LOYALTY_REWARD_PRODUCT_MISSING'));
    await expect(discount(branch, card, there)).rejects.toEqual(code('LOYALTY_REWARD_PRODUCT_MISSING'));

    // Se ganó en la otra sede y aquí se entrega con esta: también se avisa.
    await expect(variants.removeVariant(mini)).resolves.toMatchObject({
      loyalty_notice: 'Queda 1 premio de fidelidad ganado en otra sede que aquí se entrega con «Mini». En la caja descontará lo que valía al ganarlo.',
    });
    expect(await discount(branch, card, there)).toBe(6_000);
    await variants.removeVariant(small);
    expect(await discount(store_id, card, here)).toBe(6_000);
    expect(await claim(store_id, await rewardIn(card))).toMatchObject({ product_id: null, variant_id: null });
  });

  it('la sede que compartía la tarjeta hasta el final entrega sus premios al abrir otra; la que se retiró antes, no', async () => {
    const { actor, store_id, program } = await activeShop({ stamps_required: 3, welcome_stamps: 0 });
    const join = async (name: string) => {
      const branch = await newStore(name);
      await allow(actor.user_id, branch);
      const reward_product_id = await newProduct(branch, name);
      await programs.share(actor, program.id, { store_id: branch, reward_product_id, reward_variant_id: null, earn_product_ids: [] }, NOW);
      return { branch, reward_product_id };
    };
    const [stayed, left] = [await join('Sede Norte'), await join('Sede Sur')];
    const card = await newCard(program.id, store_id);
    await adjust(actor, card, 3);
    const reward_id = await rewardIn(card);
    await programs.unshare(actor, program.id, left.branch, NOW);
    await programs.end(actor, program.id, '2027-07-10', NOW);

    const guest = { ...actor, store_id: stayed.branch };
    const rules = { ...EXAMPLE_RULES, reward_product_id: stayed.reward_product_id };
    const own = await programs.create(guest, { design: DESIGN, rules }, later(10));
    await programs.activate(guest, own.id, true, later(10));
    expect(await programs.overview(guest, later(10))).toMatchObject({ previous: { id: program.id, live_rewards: 1 } });
    expect(await claim(stayed.branch, reward_id)).toMatchObject({ product_id: stayed.reward_product_id });
    const line = { product_id: stayed.reward_product_id, variant_id: null, line_total: 22_000 };
    expect(await discount(stayed.branch, card, line)).toBe(22_000);

    // La caja de esa sede se lo lista, aunque la clienta todavía no tenga la tarjeta nueva.
    const { customer_id } = await prisma.loyalty_accounts.findUniqueOrThrow({ where: { id: card } });
    const listed = async (branch: number, status: 'active' | 'blocked' = 'active') => {
      await prisma.loyalty_accounts.update({ where: { id: card }, data: { status } });
      const preview = await sales.preview(branch, { customer_id, items: [{ quantity: 1, total: 22_000 }] });
      expect(preview.card).toBeNull();
      return preview.rewards.map(({ id }) => id);
    };
    expect(await listed(stayed.branch)).toEqual([reward_id]);
    expect(await listed(stayed.branch, 'blocked')).toEqual([]);
    expect(await listed(left.branch)).toEqual([]);

    // También después de que la dueña abre la suya.
    const next_card = await programs.create(actor, { design: DESIGN, rules: program.rules }, later(10));
    await programs.activate(actor, next_card.id, true, later(10));
    expect(await claim(stayed.branch, reward_id)).toMatchObject({ product_id: stayed.reward_product_id });
    expect(await claim(store_id, reward_id)).toMatchObject({ product_id: program.rules.reward_product_id });
    await expect(claim(left.branch, reward_id)).rejects.toEqual(code('LOYALTY_REWARD_STORE'));
    expect(await listed(store_id)).toEqual([reward_id]);

    // Sin ninguna sede activa en el programa viejo, el premio igual vence en su fecha.
    expect(await prisma.loyalty_program_stores.count({ where: { program_id: program.id, active: true } })).toBe(0);
    await prisma.loyalty_rewards.update({ where: { id: reward_id }, data: { expires_at: later(20) } });
    await ledger.expire(card, later(21));
    expect(await prisma.loyalty_rewards.findUnique({ where: { id: reward_id } })).toMatchObject({ status: 'expired' });
  });

  it('donde Vendix no ofrece la función, la presentación se quita aunque sea el premio de hoy', async () => {
    const inUse = { errorCode: 'LOYALTY_REWARD_VARIANT_IN_USE' };
    const awarded = async () => {
      const shop = await newShop();
      const reward_variant_id = await newVariant(shop.rules.reward_product_id!, 'Grande');
      const draft = await programs.create(shop.actor, { design: DESIGN, rules: { ...shop.rules, reward_variant_id } }, NOW);
      await programs.activate(shop.actor, draft.id, true, NOW);
      await newCard(draft.id, shop.store_id);
      await expect(variants.removeVariant(reward_variant_id)).rejects.toMatchObject(inUse);
      return { ...shop, program_id: draft.id, reward_variant_id };
    };
    const block = (store_id: number) =>
      prisma.store_loyalty_settings.upsert({ where: { store_id }, create: { store_id, blocked: true }, update: { blocked: true } });

    const [one, two, three] = [await awarded(), await awarded(), await awarded()];
    for (const off of [{ enabled: false }, { all_stores: false }]) {
      const { reward_variant_id } = off.enabled === false ? one : two;
      await settings.updatePlatform(off, null);
      try {
        const removed = await variants.removeVariant(reward_variant_id);
        expect(removed).toMatchObject({ id: reward_variant_id });
        expect(removed).not.toHaveProperty('loyalty_notice');
      } finally {
        await settings.updatePlatform({ enabled: true, all_stores: true }, null);
      }
    }

    // Bloqueada solo la dueña: tampoco se frena la sede que comparte su tarjeta.
    const branch = await newStore('Sede Norte');
    await allow(three.actor.user_id, branch);
    const reward_product_id = await newProduct(branch, 'Hamburguesa Norte');
    const equivalent = await newVariant(reward_product_id, 'Doble');
    await programs.share(
      three.actor, three.program_id,
      { store_id: branch, reward_product_id, reward_variant_id: equivalent, earn_product_ids: [] }, NOW,
    );
    await expect(variants.removeVariant(equivalent)).rejects.toMatchObject(inUse);
    await block(three.store_id);
    await expect(variants.removeVariant(equivalent)).resolves.toMatchObject({ id: equivalent });
    await expect(variants.removeVariant(three.reward_variant_id)).resolves.toMatchObject({ id: three.reward_variant_id });
  });

  it('con el programa terminado la presentación se puede borrar', async () => {
    const shop = await newShop();
    const reward_variant_id = await newVariant(shop.rules.reward_product_id!, 'Grande');
    const draft = await programs.create(shop.actor, { design: DESIGN, rules: { ...shop.rules, reward_variant_id } }, NOW);
    await programs.activate(shop.actor, draft.id, true, NOW);
    await newCard(draft.id, shop.store_id);
    await prisma.loyalty_programs.update({ where: { id: draft.id }, data: { ends_at: new Date(Date.now() - DAY) } });
    await expect(variants.removeVariant(reward_variant_id)).resolves.toMatchObject({ id: reward_variant_id });
  });

  it('la presentación equivalente de otra sede tampoco se borra hasta que la sede deja la tarjeta', async () => {
    const { actor, program } = await activeShop();
    const branch = await newStore('Sede Norte');
    await allow(actor.user_id, branch);
    const reward_product_id = await newProduct(branch, 'Hamburguesa Norte');
    const reward_variant_id = await newVariant(reward_product_id, 'Doble');
    await programs.share(
      actor, program.id, { store_id: branch, reward_product_id, reward_variant_id, earn_product_ids: [] }, NOW,
    );
    await expect(variants.removeVariant(reward_variant_id)).rejects.toMatchObject({
      message: expect.stringContaining('«Doble» es el premio de la tarjeta de fidelidad que comparte tu tienda'),
    });
    await programs.unshare(actor, program.id, branch, NOW);
    await expect(variants.removeVariant(reward_variant_id)).resolves.toMatchObject({ id: reward_variant_id });
  });

  it('el borrador de una sede que hoy usa otra tarjeta no impide quitar la presentación; al retomarlo pide el premio', async () => {
    const { actor, program } = await activeShop();
    const branch = await newShop();
    await allow(actor.user_id, branch.store_id);
    const reward_variant_id = await newVariant(branch.rules.reward_product_id!, 'Grande');
    const rules = { ...branch.rules, reward_variant_id };
    const draft = await programs.create(branch.actor, { design: DESIGN, rules }, NOW);
    await expect(variants.removeVariant(reward_variant_id)).rejects.toMatchObject({ errorCode: 'LOYALTY_REWARD_VARIANT_IN_USE' });
    const equal = { reward_product_id: branch.rules.reward_product_id, reward_variant_id: null, earn_product_ids: [] };
    await programs.share(actor, program.id, { store_id: branch.store_id, ...equal }, NOW);
    await expect(variants.removeVariant(reward_variant_id)).resolves.toMatchObject({ id: reward_variant_id });
    await programs.unshare(actor, program.id, branch.store_id, NOW);
    expect((await programs.overview(branch.actor, NOW)).program).toMatchObject({
      id: draft.id, missing: 'Escoge el producto que se gana.',
    });
  });

  it('una sede desactivada no frena el cambio de premio y se puede quitar', async () => {
    const { actor, store_id, rules, program } = await activeShop();
    const branch = await newStore('Sede Cerrada');
    await allow(actor.user_id, branch);
    const equal = await newProduct(branch, 'Hamburguesa Norte');
    const input = { store_id: branch, reward_product_id: equal, reward_variant_id: null, earn_product_ids: [] };
    await programs.share(actor, program.id, input, NOW);
    await prisma.stores.update({ where: { id: branch }, data: { is_active: false } });

    // Con el mismo premio conserva su producto; con otro, queda por escoger.
    expect(await programs.update(actor, program.id, { rules: { ...rules, stamps_required: 9 } }, NOW)).toMatchObject({
      stores: [{ is_active: true }, { is_active: false, reward_product: { id: equal } }],
    });
    const other = { ...rules, reward_product_id: await newProduct(store_id, 'Perro') };
    expect(await programs.update(actor, program.id, { rules: other }, NOW)).toMatchObject({
      stores: [{}, { store_id: branch, reward_product: null }],
    });
    await expect(programs.share(actor, program.id, input, NOW)).rejects.toEqual(code('LOYALTY_SHARE_FORBIDDEN'));
    const stranger = { ...actor, user_id: await newUser('Otra') };
    await expect(programs.unshare(stranger, program.id, branch, NOW)).rejects.toEqual(code('LOYALTY_SHARE_FORBIDDEN'));
    expect((await programs.unshare(actor, program.id, branch, NOW)).stores).toHaveLength(1);
  });

  it('una sede que se reactiva dice que le faltan los productos que suman', async () => {
    const shop = await newShop();
    const { actor, store_id } = shop;
    const rules = {
      ...shop.rules, earn_mode: 'product' as const, earn_product_ids: [await newProduct(store_id, 'Café')],
      reward_type: 'percent' as const, reward_value: 10,
    };
    const draft = await programs.create(actor, { design: DESIGN, rules }, NOW);
    await programs.activate(actor, draft.id, true, NOW);
    const branch = await newStore('Sede Cerrada');
    await allow(actor.user_id, branch);
    const earns = await newProduct(branch, 'Café Norte');
    const input = { store_id: branch, reward_product_id: null, reward_variant_id: null, earn_product_ids: [earns] };
    await programs.share(actor, draft.id, input, NOW);
    const active = (is_active: boolean) => prisma.stores.update({ where: { id: branch }, data: { is_active } });
    const seen = async () => (await programs.overview(actor, NOW)).program!.stores[1];
    await active(false);
    await programs.update(actor, draft.id, { rules: { ...rules, earn_product_ids: [await newProduct(store_id, 'Té')] } }, NOW);
    await active(true);
    expect(await seen()).toMatchObject({ store_id: branch, is_active: true, earn_products: [] });
    await programs.share(actor, draft.id, input, NOW);
    expect(await seen()).toMatchObject({ earn_products: [{ id: earns }] });
  });

  it('las condiciones salen en la moneda de cada tienda', async () => {
    const { actor, store_id, program } = await activeShop({ reward_type: 'fixed', reward_value: 5, stamps_required: 3, welcome_stamps: 0 });
    const branch = await newStore('Sede Norte');
    await allow(actor.user_id, branch);
    await programs.share(
      actor, program.id, { store_id: branch, reward_product_id: null, reward_variant_id: null, earn_product_ids: [] }, NOW,
    );
    await prisma.store_settings.create({ data: { store_id, settings: { general: { currency: 'USD' } } } });
    expect((await programs.overview(actor, NOW)).program).toMatchObject({
      reward_label: 'USD 5 de descuento', conditions: expect.arrayContaining(['Con 3 sellos ganas: USD 5 de descuento.']),
    });
    // Sin moneda guardada, pesos.
    expect((await programs.overview({ ...actor, store_id: branch }, NOW)).program).toMatchObject({ reward_label: '$5 de descuento' });
    const card = await newCard(program.id, store_id);
    await adjust(actor, card, 3);
    expect((await customers.detail(actor, card, NOW)).reward_history).toMatchObject([{ label: 'USD 5 de descuento' }]);
  });

  it('un cliente se encuentra con tilde o sin ella, por nombre, apellido o celular', async () => {
    const { actor, store_id, program } = await activeShop();
    const card = await newCard(program.id, store_id);
    const other = await newCard(program.id, store_id);
    const { customer_id } = await prisma.loyalty_accounts.findUniqueOrThrow({ where: { id: card } });
    await prisma.users.update({ where: { id: customer_id }, data: { first_name: 'José', last_name: 'Núñez', phone: '3015557788' } });
    const found = async (search: string) => {
      const { data, total } = await customers.list(actor, { page: 1, limit: 20, search, filter: 'all' }, NOW);
      expect(total).toBe(data.length);
      return data.map(({ id }) => id);
    };
    for (const search of ['jose', 'JOSÉ', 'jóse', 'núñez jose', '5557788', ' jose  5557 ']) {
      expect(await found(search)).toEqual([card]);
    }
    expect(await found('')).toEqual(expect.arrayContaining([card, other]));
    for (const search of ['josefa', '%', '_']) expect(await found(search)).toEqual([]);
    // Otra tienda no lo encuentra.
    const stranger = await activeShop();
    expect((await customers.list(stranger.actor, { page: 1, limit: 20, search: 'jose', filter: 'all' }, NOW)).total).toBe(0);
  });

  it('un producto se busca por su número, solo en su tienda', async () => {
    const { store_id, rules } = await newShop();
    await newProduct(store_id, 'Hamburguesa doble');
    const id = rules.reward_product_id!;
    expect((await catalog.products(store_id, '', id)).map((product) => product.id)).toEqual([id]);
    expect(await catalog.products(await newStore(), '', id)).toEqual([]);
  });

  it('busca productos y categorías con tilde o sin ella, solo en su tienda', async () => {
    const { store_id } = await newShop();
    const coffee = await newProduct(store_id, 'Café con leche');
    await newProduct(await newStore(), 'Café ajeno');
    for (const text of ['cafe', 'CAFÉ', 'leche café', ' café con ']) {
      for (const use of ['reward', 'earn'] as const) {
        expect((await catalog.products(store_id, text, undefined, use)).map(({ id }) => id)).toEqual([coffee]);
      }
    }
    expect(await catalog.products(store_id, '%')).toEqual([]);
    const category = await prisma.categories.create({ data: { store_id, name: 'Panadería', slug: `c-${run}-${++next}` } });
    expect(await catalog.categories(store_id, 'panaderia')).toEqual([{ id: category.id, name: 'Panadería' }]);
    expect(await catalog.categories(store_id)).toHaveLength(1);
  });

  it('lo que se vende por peso puede sumar sellos, pero no ser el premio', async () => {
    const { store_id } = await newShop();
    const cheese = await newProduct(store_id, 'Queso', { pricing_type: 'weight' });
    await newProduct(store_id, 'Queso viejo', { pricing_type: 'weight', state: 'archived' });
    expect(await catalog.products(store_id, 'queso')).toEqual([]);
    expect((await catalog.products(store_id, 'queso', undefined, 'earn')).map(({ id }) => id)).toEqual([cheese]);
  });

  it('una sede de otro dueño no ve ni toca el programa ni sus tarjetas', async () => {
    const { store_id, program, rules } = await activeShop();
    const card = await newCard(program.id, store_id);
    const stranger = (await activeShop()).actor;
    await expect(programs.update(stranger, program.id, { rules }, NOW)).rejects.toEqual(code('LOYALTY_PROGRAM_NOT_FOUND'));
    await expect(customers.detail(stranger, card, NOW)).rejects.toEqual(code('LOYALTY_CARD_NOT_FOUND'));
    await expect(adjust(stranger, card, 1)).rejects.toEqual(code('LOYALTY_CARD_NOT_FOUND'));
    expect((await customers.list(stranger, { page: 1, limit: 20, filter: 'all' }, NOW)).total).toBe(0);
  });

  it('el ajuste escribe motivo y persona, una sola vez, y no deja la tarjeta en contra', async () => {
    const { actor, store_id, program } = await activeShop();
    const card = await newCard(program.id, store_id);
    const expected = { cycle_no: 1, stamps: 0 };
    const approved = { stamps: 2, reason: 'Corrección de prueba', idempotency_key: 'la-misma-llave', expected };
    await customers.adjust(actor, card, approved, NOW);
    // Aprobado con otro avance: no escribe. La misma llave ya guardada sí responde.
    await expect(customers.adjust(actor, card, { ...approved, idempotency_key: 'otra-llave' }, NOW)).rejects.toEqual(
      code('LOYALTY_ADJUST_NOT_ALLOWED'),
    );
    const detail = await adjust(actor, card, 2, 'la-misma-llave');
    expect(detail).toMatchObject({ stamps: 2, phone: '••• 0000' });
    expect(detail.ledger).toEqual([
      expect.objectContaining({ kind: 'manual', stamps: 2, reason: 'Corrección de prueba', actor: 'Dueño Prueba' }),
    ]);
    await expect(adjust(actor, card, 4)).rejects.toEqual(code('LOYALTY_ADJUST_NOT_ALLOWED'));
    await expect(adjust(actor, card, -3)).rejects.toEqual(code('LOYALTY_ADJUST_NOT_ALLOWED'));
    await expect(
      customers.adjust(actor, card, { stamps: 1, reason: 'corto', idempotency_key: 'otra-llave' }, NOW),
    ).rejects.toEqual(code('LOYALTY_ADJUST_NOT_ALLOWED'));
    expect((await customers.detail(actor, card, NOW)).stamps).toBe(2);
  });

  it('completar a mano entrega el premio; quitar después lo anula y devuelve el avance', async () => {
    const { actor, store_id, program } = await activeShop({ stamps_required: 3, welcome_stamps: 0 });
    const card = await newCard(program.id, store_id);
    const full = await adjust(actor, card, 3);
    expect(full).toMatchObject({ stamps: 0, rewards: 1, reward_history: [{ label: 'Hamburguesa gratis', status: 'available' }] });
    expect((await customers.list(actor, { page: 1, limit: 20, filter: 'with_reward', search: 'clienta' }, NOW)).total).toBe(1);
    expect(await adjust(actor, card, -1)).toMatchObject({ stamps: 2, rewards: 0, reward_history: [{ status: 'voided' }] });
  });

  it('Vex: los premios por vencer son de esta tienda, sin los usados ni los vencidos, y con el celular oculto', async () => {
    const { actor, store_id, program } = await activeShop({ stamps_required: 3, welcome_stamps: 0, claim_days: 10 });
    const [first, second, used] = [
      await newCard(program.id, store_id), await newCard(program.id, store_id), await newCard(program.id, store_id),
    ];
    for (const card of [second, first, used]) await adjust(actor, card, 3);
    await prisma.loyalty_rewards.updateMany({ where: { account_id: first }, data: { expires_at: later(2) } });
    await prisma.loyalty_rewards.updateMany({ where: { account_id: second }, data: { status: 'reserved', expires_at: later(5) } });
    await prisma.loyalty_rewards.updateMany({ where: { account_id: used }, data: { status: 'voided', expires_at: later(1) } });

    const week = await customers.expiringRewards(actor, { days: 7, limit: 10 }, NOW);
    expect(week.total).toBe(2);
    expect(week.data).toMatchObject([
      { card_id: first, label: 'Hamburguesa gratis', reserved: false },
      { card_id: second, reserved: true },
    ]);
    expect(JSON.stringify(week)).not.toContain('3000000000');
    expect(await customers.expiringRewards(actor, { days: 3, limit: 10 }, NOW)).toMatchObject({ total: 1 });
    expect(await customers.expiringRewards(actor, { days: 7, limit: 1 }, NOW)).toMatchObject({ total: 2, data: [{ card_id: first }] });
    expect(await customers.expiringRewards(actor, { days: 7, limit: 10 }, later(3))).toMatchObject({ total: 1 });
    const stranger = await newShop();
    expect(await customers.expiringRewards(stranger.actor, { days: 7, limit: 10 }, NOW)).toEqual({ total: 0, data: [] });
  });

  it('Vex: si la tarjeta cambió después de aprobarla, al guardar no se aplica nada', async () => {
    const { actor, rules, program } = await activeShop();
    const approved = loyaltyProgramState(program);
    const cheaper = { ...rules, min_purchase: 5_000 };
    const attempts = () => [
      programs.update(actor, program.id, { rules: cheaper }, NOW, approved),
      programs.pause(actor, program.id, NOW, approved),
      programs.activate(actor, program.id, true, NOW, approved),
    ];
    for (const change of [
      () => programs.update(actor, program.id, { design: { ...DESIGN, name: 'Otra' } }, NOW),
      () => programs.update(actor, program.id, { design: DESIGN, rules: { ...rules, min_purchase: 30_000 } }, NOW),
    ]) {
      const { rules: kept, design } = await change();
      for (const attempt of await Promise.allSettled(attempts())) {
        expect(attempt).toMatchObject({ status: 'rejected', reason: code('LOYALTY_PROGRAM_STATE') });
      }
      expect((await programs.overview(actor, NOW)).program).toMatchObject({ status: 'active', rules: kept, design });
    }
    // Aprobado sobre lo que hay hoy, sí se guarda.
    const today = loyaltyProgramState((await programs.overview(actor, NOW)).program!);
    expect(await programs.update(actor, program.id, { rules: cheaper }, NOW, today)).toMatchObject({
      rules: { min_purchase: 5_000 },
    });
  });

  it('Vex: el costo del ajuste es el del premio prometido a esa tarjeta, no el de las reglas nuevas', async () => {
    const { actor, store_id, rules, program } = await activeShop();
    const card = await newCard(program.id, store_id);
    await adjust(actor, card, 1);
    const reward_product_id = await newProduct(store_id, 'Malteada', { cost_price: 4_000 });
    await programs.update(actor, program.id, { rules: { ...rules, reward_product_id } }, NOW);
    expect(await programs.rewardOfCard(store_id, card, NOW)).toMatchObject({
      label: 'Hamburguesa gratis', estimate: { reward_cost: 9_000 }, ended: false,
    });
    const names = await catalog.itemNames(store_id, { ...rules, reward_product_id });
    expect(names).toEqual({ reward: 'Malteada', earn_products: [], earn_categories: [] });
    const stranger = await newShop();
    await expect(programs.rewardOfCard(stranger.store_id, card, NOW)).rejects.toEqual(code('LOYALTY_CARD_NOT_FOUND'));
    await expect(catalog.itemNames(stranger.store_id, { ...rules, reward_product_id })).rejects.toBeDefined();
  });

  it('avisa si cambió la dirección del QR impreso', async () => {
    const { actor, store_id } = await newShop();
    await expect(options.ownQr(actor, NOW)).rejects.toEqual(code('ORG_DOMAIN_001'));
    const domain = await prisma.domain_settings.create({
      data: {
        hostname: `uno-${run}.example.com`, store_id, organization_id, app_type: 'STORE_ECOMMERCE',
        domain_type: 'ecommerce', status: 'active', is_primary: true,
      },
    });
    expect(await options.ownQr(actor, NOW)).toMatchObject({ url: `https://uno-${run}.example.com/fidelidad` });
    expect((await options.read(store_id)).own_qr.outdated).toBe(false);
    await prisma.domain_settings.update({ where: { id: domain.id }, data: { hostname: `dos-${run}.example.com` } });
    expect((await options.read(store_id)).own_qr).toMatchObject({
      outdated: true, current_url: `https://dos-${run}.example.com/fidelidad`,
    });
  });

  it('sin dominio principal usa el que Vendix creó para la tienda en línea', async () => {
    const { actor, store_id } = await newShop();
    const add = (name: string, extra: { is_primary: boolean; status: 'active' | 'disabled' }) =>
      prisma.domain_settings.create({
        data: {
          hostname: `${name}-${run}.example.com`, store_id, organization_id, app_type: 'STORE_ECOMMERCE',
          domain_type: 'ecommerce', ...extra,
        },
      });
    await add('apagado', { is_primary: false, status: 'disabled' });
    expect((await options.read(store_id)).own_qr.current_url).toBeNull();
    await add('auto', { is_primary: false, status: 'active' });
    expect(await options.ownQr(actor, NOW)).toMatchObject({ url: `https://auto-${run}.example.com/fidelidad` });
    await add('propio', { is_primary: true, status: 'active' });
    expect((await options.read(store_id)).own_qr.current_url).toBe(`https://propio-${run}.example.com/fidelidad`);
  });

  it('una presentación con costo 0 usa el costo del producto', async () => {
    const { store_id, rules } = await newShop();
    const variant = await prisma.product_variants.create({
      data: { product_id: rules.reward_product_id!, sku: `v-${run}-${++next}`, cost_price: 0 },
    });
    expect(await catalog.estimate(store_id, { ...rules, reward_variant_id: variant.id }, NOW)).toMatchObject({
      reward_cost: 9_000, cost_basis: 'cost',
    });
  });

  it('calcula el costo con las ventas de la tienda', async () => {
    const { store_id, rules } = await newShop();
    const at = later(-5);
    for (const [grand_total, shipping_cost] of [[36_000, 6_000], [30_000, 0], [5_000, 0]]) {
      await prisma.orders.create({
        data: {
          store_id, order_number: `F-${run}-${++next}`, state: 'finished', subtotal_amount: grand_total,
          grand_total, shipping_cost, created_at: at,
        },
      });
    }
    // Dos ventas de $30.000 sin envío; la de $5.000 no llega a la mínima.
    expect(await catalog.estimate(store_id, rules, NOW)).toMatchObject({
      reward_cost: 9_000, sales_per_reward: 210_000, percent: 4.3, sales_basis: 'history',
    });
  });
});
