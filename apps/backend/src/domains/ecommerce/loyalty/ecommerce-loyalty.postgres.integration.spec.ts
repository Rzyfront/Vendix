import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { RequestContextService } from '@common/context/request-context.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../testing/destructive-e2e.guard';
import { CustomersService } from '../../store/customers/customers.service';
import { LoyaltyCardsService } from '../../store/loyalty/cards/loyalty-cards.service';
import { LoyaltyCounterService } from '../../store/loyalty/counter/loyalty-counter.service';
import { LoyaltyTurnService } from '../../store/loyalty/cards/loyalty-turn.service';
import { LoyaltyLedgerService } from '../../store/loyalty/ledger/loyalty-ledger.service';
import { LoyaltyRewardsService } from '../../store/loyalty/rewards/loyalty-rewards.service';
import { LoyaltySecretsService } from '../../store/loyalty/loyalty-secrets.service';
import { LoyaltySettingsService } from '../../store/loyalty/settings/loyalty-settings.service';
import { evaluateOrderHolder } from '../../store/invoicing/utils/order-acquirer-holder.util';
import { OrderHistoryService } from '../../store/orders/order-history/order-history.service';
import type { CreateLoyaltyCardDto } from '../../store/loyalty/dto/loyalty-cards.dto';
import type { EnrollLoyaltyDto } from './dto/loyalty-public.dto';
import { EcommerceLoyaltyService } from './ecommerce-loyalty.service';

const CORE = join(__dirname, '../../../../prisma/migrations/20270626090000_loyalty_core/migration.sql');
const LONG_AGO = new Date('2026-01-01T00:00:00Z');
const NOT_FOUND = { errorCode: 'LOYALTY_CARD_NOT_FOUND' };
type Consent = 'unknown' | 'opted_in' | 'opted_out';

/** Sin Redis: la base sola tiene que impedir dos tarjetas del mismo celular. */
const noRedis = { set: jest.fn().mockRejectedValue(new Error('sin Redis')) };

describeDestructiveE2E('Activar y ver la tarjeta contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(120_000);
  const prisma = new GlobalPrismaService();
  const raw = prisma.withoutScope();
  const store_prisma = new StorePrismaService();
  const settings = new LoyaltySettingsService(prisma, { log: jest.fn().mockResolvedValue(undefined) } as never);
  const ledger = new LoyaltyLedgerService(prisma, settings, { report: jest.fn() } as never, { announce: jest.fn() } as never);
  const evaluator = { wake: jest.fn().mockResolvedValue(undefined) };
  const cards = new LoyaltyCardsService(
    prisma,
    settings,
    new LoyaltySecretsService(),
    ledger,
    new CustomersService(store_prisma, { emit: jest.fn() } as never),
    new OrderHistoryService(store_prisma),
    new LoyaltyTurnService(noRedis as never),
    evaluator as never,
  );
  const loyalty = new EcommerceLoyaltyService(
    prisma,
    settings,
    cards,
    { checkEnroll: async () => undefined } as never,
    { announceTableChanged: jest.fn() } as never,
    {} as never,
    { isEnforce: () => false } as never,
    { signUrl: async () => undefined } as never,
    { available: async () => false } as never,
    new LoyaltyRewardsService(prisma, settings),
  );
  loyalty.enroll_floor_ms = 0;
  const counter = new LoyaltyCounterService(
    prisma,
    settings,
    cards,
    { available: async () => false } as never,
    { generateDataUrl: async (url: string) => `qr:${url}` } as never,
  );

  const run = Date.now();
  const previous_key = process.env.LOYALTY_ENCRYPTION_KEY;
  let db: Client;
  let organization_id: number;
  let customer_role_id: number;
  let next = 0;

  beforeAll(async () => {
    assertDisposableDatabase();
    process.env.LOYALTY_ENCRYPTION_KEY = 'clave-de-prueba-solo-para-este-spec-0001';
    db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    // Los únicos parciales y el disparador del libro no salen del esquema.
    await db.query(readFileSync(CORE, 'utf8'));
    organization_id = (
      await prisma.organizations.create({
        data: { name: 'Tarjetas', slug: `tarjetas-${run}`, email: `tarjetas-${run}@example.com` },
      })
    ).id;
    const role = { name: 'customer', organization_id: null, is_system_role: true };
    customer_role_id = ((await raw.roles.findFirst({ where: role })) ?? (await raw.roles.create({ data: role }))).id;
    await settings.updatePlatform({ enabled: true, all_stores: true }, null);
  });

  afterAll(async () => {
    if (previous_key === undefined) delete process.env.LOYALTY_ENCRYPTION_KEY;
    else process.env.LOYALTY_ENCRYPTION_KEY = previous_key;
    await db.end();
    await store_prisma.$disconnect();
    await prisma.$disconnect();
  });

  const newPhone = () => `300${String(run % 1000).padStart(3, '0')}${String(++next).padStart(4, '0')}`;

  const newStore = async () => {
    const key = `${run}-${++next}`;
    const { id } = await prisma.stores.create({
      data: { name: `Tienda ${key}`, slug: `tarjetas-${key}`, organization_id, industries: ['retail'], timezone: 'America/Bogota' },
    });
    await prisma.store_loyalty_settings.create({ data: { store_id: id, enabled: true } });
    return id;
  };

  /** Una o varias tiendas con el mismo programa: 8 sellos, mínima $15.000, uno de regalo. */
  const world = async (stores = 1) => {
    const ids: number[] = [];
    for (let n = 0; n < stores; n++) ids.push(await newStore());
    const program = await prisma.loyalty_programs.create({
      data: {
        organization_id, owner_store_id: ids[0], name: 'Prueba', status: 'active',
        stores: { create: ids.map((store_id) => ({ store_id, joined_at: LONG_AGO })) },
      },
    });
    const version = await prisma.loyalty_program_versions.create({
      data: {
        program_id: program.id, version: 1, earn_mode: 'purchase', min_purchase: 15_000, stamps_required: 8,
        welcome_stamps: 1, cooldown_minutes: 0, reward_type: 'percent', reward_value: 10, claim_days: 30,
      },
    });
    await prisma.loyalty_programs.update({ where: { id: program.id }, data: { current_version_id: version.id } });
    return { store_id: ids[0], stores: ids, program_id: program.id, version_id: version.id };
  };
  type World = Awaited<ReturnType<typeof world>>;

  const newCustomer = async (store_id: number, phone: string, consent?: Consent) => {
    const key = `${run}-${++next}`;
    return (
      await prisma.users.create({
        data: {
          organization_id, email: `t-${key}@example.com`, username: `t-${key}`, password: 'x',
          first_name: 'Guardado', last_name: 'Reservado', phone,
          user_roles: { create: { role_id: customer_role_id } },
          store_users: {
            create: {
              store_id,
              ...(consent && { whatsapp_consent: consent, sms_consent: consent, email_consent: consent }),
            },
          },
        },
      })
    ).id;
  };

  const site = (store_id: number, customer_id: number | null = null) => ({ store_id, organization_id, customer_id });
  const enroll = async (w: World, phone: string, change: Partial<EnrollLoyaltyDto> = {}, customer_id: number | null = null) =>
    (
      await loyalty.enroll(
        site(w.store_id, customer_id),
        {
          first_name: 'Ana', phone, marketing_opt_in: false, terms_version: `1.${w.version_id}`,
          source: 'store_qr', ...change,
        },
        { ip: '10.0.0.1' },
      )
    ).card_token;
  const see = (w: World, token: string, customer_id: number | null = null) =>
    loyalty.card(site(w.store_id, customer_id), token);
  const linkOf = (token: string) =>
    prisma.loyalty_cards.findUniqueOrThrow({
      where: { token_hash: new LoyaltySecretsService().hmac('token', token) },
      include: { account: true },
    });
  const consentOf = async (store_id: number, customer_id: number) => {
    const { whatsapp, sms, email } = await cards.consentOf(raw, store_id, customer_id);
    return [whatsapp, sms, email];
  };
  const confirm = async (w: World, token: string, customer_id?: number) =>
    cards.confirmAtCounter({
      card_public_id: (await linkOf(token)).public_id, store_id: w.store_id, user_id: await cashier(), customer_id,
    });
  let cashier_id: number | undefined;
  const cashier = async () => (cashier_id ??= await newCustomer(await newStore(), newPhone()));

  const payment = (amount: number) => ({ amount, state: 'succeeded' as const, paid_at: new Date() });
  const sell = (store_id: number, customer_id: number | null, { amount = 20_000, paid = true } = {}) =>
    prisma.orders.create({
      data: {
        store_id, customer_id, order_number: `T-${run}-${++next}`, state: 'finished',
        subtotal_amount: amount, grand_total: amount,
        order_items: { create: { product_name: 'Producto', quantity: 1, unit_price: amount, total_price: amount } },
        ...(paid && { payments: { create: payment(amount) } }),
      },
    });
  const orderToken = async (store_id: number, order_id: number) => {
    const token = `pedido-${run}-${++next}`;
    await raw.invoice_data_requests.create({
      data: { store_id, order_id, token, expires_at: new Date(Date.now() + 86_400_000) },
    });
    return token;
  };

  const orderNow = (id: number) =>
    prisma.orders.findUniqueOrThrow({ where: { id }, include: { users: true } });
  const pay = async (order_id: number) => {
    await prisma.payments.create({ data: { order_id, ...payment(20_000) } });
    await ledger.evaluate({ type: 'order', id: order_id });
  };
  /** Una mesa abierta, con lo que escribió quien se identificó en ella sin dar el celular. */
  const openTable = async (w: World, diner?: { first_name: string; email?: string; created_at?: Date }) => {
    const key = `${run}-${++next}`;
    const guest = diner
      ? await prisma.users.create({
          data: {
            organization_id, email: null, username: `mesa-${key}`, password: 'x', last_name: 'Invitado', ...diner,
            user_roles: { create: { role_id: customer_role_id } },
            store_users: { create: { store_id: w.store_id } },
          },
        })
      : null;
    const order = await sell(w.store_id, guest?.id ?? null, { paid: false });
    const table_token = `mesa-${key}`;
    await raw.tables.create({
      data: {
        store_id: w.store_id, name: `Mesa ${key}`, public_token: table_token,
        sessions: { create: { store_id: w.store_id, order_id: order.id } },
      },
    });
    return { order_id: order.id, guest_id: guest?.id ?? null, at: { source: 'table_qr' as const, table_token } };
  };

  const invoice = async (store_id: number, order_id: number, status: 'accepted' | 'draft' | 'voided') => {
    const entity = await raw.accounting_entities.create({
      data: { organization_id, store_id, scope: 'STORE', name: `Entidad ${++next}` },
    });
    await raw.invoices.create({
      data: {
        organization_id, store_id, accounting_entity_id: entity.id, order_id, status,
        invoice_type: 'sales_invoice', invoice_number: `FT-${run}-${++next}`, issue_date: new Date(),
      },
    });
  };
  const receivable = async (store_id: number, order_id: number) => {
    await raw.accounts_receivable.create({
      data: {
        store_id, organization_id, customer_id: await cashier(), source_type: 'credit_sale', source_id: order_id,
        original_amount: 20_000, balance: 20_000, issue_date: new Date(), due_date: new Date(),
      },
    });
  };

  describe('celular nuevo', () => {
    it('crea el cliente y un enlace `new`: avance y premios, sin compras ni premios en línea', async () => {
      const w = await world();
      const phone = newPhone();
      const token = await enroll(w, phone);
      const link = await linkOf(token);
      expect(link).toMatchObject({ link_status: 'new', created_via: 'store_qr', store_id: w.store_id });
      expect(link.account).toMatchObject({ notices_enabled: true, terms_version: `1.${w.version_id}` });

      const order = await sell(w.store_id, link.account.customer_id);
      await ledger.evaluate({ type: 'order', id: order.id });
      await expect(see(w, token)).resolves.toMatchObject({
        holder_name: 'Ana', verified: false, stamps: 2, movements: [], can_redeem: false,
        preferences: { promotions: false, notices: true },
      });
    });

    it('la base no guarda el enlace ni el celular a la vista', async () => {
      const w = await world();
      const phone = newPhone();
      const token = await enroll(w, phone);
      const saved = JSON.stringify(await linkOf(token));
      expect(saved).not.toContain(token);
      expect(saved).not.toContain(phone);
    });

    it('pasar por la caja lo confirma; entrar con su cuenta le da un enlace propio', async () => {
      const w = await world();
      const token = await enroll(w, newPhone());
      await confirm(w, token);
      await expect(see(w, token)).resolves.toMatchObject({
        verified: true, can_redeem: true, movements: [{ kind: 'welcome', stamps: 1 }],
      });

      const other = await enroll(w, newPhone());
      const { customer_id } = (await linkOf(other)).account;
      const own = await see(w, other, customer_id);
      expect(own).toMatchObject({ verified: true, can_redeem: true, card_token: expect.any(String) });
      expect(await linkOf(own.card_token!)).toMatchObject({ confirmed_how: 'account', confirmed_by: customer_id });
      await expect(see(w, own.card_token!)).resolves.toMatchObject({ verified: true });
      await expect(see(w, other)).rejects.toMatchObject(NOT_FOUND);
    });
  });

  describe('preparar un premio para un pedido en línea', () => {
    const newReward = async (w: World, account_id: number) =>
      (
        await raw.loyalty_rewards.create({
          data: {
            organization_id, account_id, program_version_id: w.version_id, cycle_no: ++next, source: 'manual',
            earned_store_id: w.store_id, reward_type: 'percent', reward_value: 10, status: 'available',
          },
        })
      ).public_id;
    const prepare = (w: World, token: string, id: string, customer_id: number | null = null) =>
      RequestContextService.runIsolated({ store_id: w.store_id, organization_id } as never, () =>
        loyalty.prepareReward(site(w.store_id, customer_id), token, id),
      );

    it('solo con la tarjeta confirmada o con la cuenta de su dueño, y solo los suyos', async () => {
      const w = await world();
      const token = await enroll(w, newPhone());
      const { account } = await linkOf(token);
      const id = await newReward(w, account.id);
      const refused = { errorCode: 'LOYALTY_REWARD_SIGN_IN' };
      const outsider = await newCustomer(w.store_id, newPhone());
      await expect(prepare(w, token, id)).rejects.toMatchObject(refused);
      await expect(prepare(w, token, id, outsider)).rejects.toMatchObject(refused);
      expect(await raw.coupons.count({ where: { store_id: w.store_id } })).toBe(0);

      const { coupon_code } = await prepare(w, token, id, account.customer_id);
      expect(coupon_code).toMatch(/^PREMIO-/);
      await confirm(w, token);
      await expect(prepare(w, token, id)).resolves.toMatchObject({ coupon_code });
      // Solo entrega el código: todavía no lo aparta.
      expect((await raw.loyalty_rewards.findUniqueOrThrow({ where: { public_id: id } })).status).toBe('available');

      const other = (await linkOf(await enroll(w, newPhone()))).account.id;
      await expect(prepare(w, token, await newReward(w, other))).rejects.toMatchObject({
        errorCode: 'LOYALTY_REWARD_NOT_FOUND',
      });
    });

    it('«Pedir la tarjeta» no lo frena: ya mostró la suya con el enlace o con su cuenta', async () => {
      const w = await world();
      await raw.store_loyalty_settings.update({
        where: { store_id: w.store_id }, data: { redeem_requires_card: true },
      });
      const token = await enroll(w, newPhone());
      const { account } = await linkOf(token);
      const id = await newReward(w, account.id);
      await expect(prepare(w, token, id)).rejects.toMatchObject({ errorCode: 'LOYALTY_REWARD_SIGN_IN' });
      const { coupon_code } = await prepare(w, token, id, account.customer_id);
      await confirm(w, token);
      await expect(prepare(w, token, id)).resolves.toMatchObject({ coupon_code });
    });
  });

  describe('la oferta en la tienda en línea', () => {
    /** Un pedido hecho en la tienda en línea, con el enlace que recibe quien compra. */
    const buyOnline = async (w: World, customer_id: number | null, data: Record<string, unknown> = {}) => {
      const { id } = await sell(w.store_id, customer_id, { paid: false });
      await prisma.orders.update({ where: { id }, data: { channel: 'ecommerce', state: 'processing', ...data } });
      return { order_id: id, order_token: await orderToken(w.store_id, id) };
    };
    const invite = (w: World, dto: { order_token?: string; order_id?: number }, customer_id: number | null = null, token?: string) =>
      loyalty.orderOffer(site(w.store_id, customer_id), dto, token);
    const OFFERED = expect.objectContaining({ stamps_required: 8, welcome_stamps: 1 });

    it('la franja sigue el interruptor de la tienda y no se ofrece a quien entró y ya la tiene', async () => {
      const w = await world();
      await expect(loyalty.offer(site(w.store_id))).resolves.toMatchObject({ on_store_qr: true });
      const { customer_id } = (await linkOf(await enroll(w, newPhone()))).account;
      await expect(loyalty.offer(site(w.store_id, customer_id))).resolves.toMatchObject({ on_store_qr: false });
      const other = await newCustomer(w.store_id, newPhone());
      await expect(loyalty.offer(site(w.store_id, other))).resolves.toMatchObject({ on_store_qr: true });
      await prisma.store_loyalty_settings.update({
        where: { store_id: w.store_id }, data: { offer_on_store_qr: false },
      });
      // `/fidelidad` y el QR propio siguen abriendo.
      await expect(loyalty.offer(site(w.store_id))).resolves.toMatchObject({ on_store_qr: false, stamps_required: 8 });
    });

    it('junto al pedido: se ofrece, la compra se junta una vez y no se vuelve a ofrecer', async () => {
      const w = await world();
      const { order_id, order_token } = await buyOnline(w, null);
      await expect(invite(w, { order_token })).resolves.toEqual(OFFERED);
      const phone = newPhone();
      const token = await enroll(w, phone, { source: 'checkout', order_token });
      await pay(order_id);
      await expect(see(w, token)).resolves.toMatchObject({ stamps: 2 });
      await expect(invite(w, { order_token })).resolves.toBeNull();
      const again = await enroll(w, phone, { source: 'checkout', order_token });
      await ledger.evaluate({ type: 'order', id: order_id });
      expect(await raw.loyalty_ledger.count({ where: { source_type: 'order', source_id: order_id } })).toBe(1);
      expect((await linkOf(again)).account.stamps_balance).toBe(2);
    });

    it('con la tarjeta en el teléfono: el pedido se junta a esa y no baja lo que se ve', async () => {
      const w = await world();
      const phone = newPhone();
      const token = await enroll(w, phone);
      const { account, link_status } = await linkOf(token);
      expect(link_status).toBe('new');
      const first = await sell(w.store_id, account.customer_id);
      await ledger.evaluate({ type: 'order', id: first.id });
      await expect(see(w, token)).resolves.toMatchObject({ stamps: 2 });

      const { order_id, order_token } = await buyOnline(w, null);
      await expect(invite(w, { order_token })).resolves.toMatchObject({ has_card: false });
      await expect(invite(w, { order_token }, null, token)).resolves.toMatchObject({ has_card: true });
      const join = () => loyalty.joinOrder(site(w.store_id), token, { order_token });
      await Promise.all([join(), join()]);
      await pay(order_id);
      await expect(see(w, token)).resolves.toMatchObject({ stamps: 3 });
      expect(await raw.loyalty_cards.count({ where: { account_id: account.id } })).toBe(1);
      await expect(invite(w, { order_token }, null, token)).resolves.toBeNull();
    });

    it('juntar no toma la compra de otra persona ni una ya pagada sin cliente', async () => {
      const w = await world();
      const token = await enroll(w, newPhone());
      const stranger = await newCustomer(w.store_id, newPhone());
      const foreign = await buyOnline(w, stranger);
      const paid = await buyOnline(w, null);
      await pay(paid.order_id);
      for (const { order_id, order_token } of [foreign, paid]) {
        // Responde igual: no dice de quién es el pedido.
        await expect(loyalty.joinOrder(site(w.store_id), token, { order_token })).resolves.toEqual({ received: true });
        expect(await raw.loyalty_card_orders.count({ where: { order_id } })).toBe(0);
      }
      expect((await orderNow(foreign.order_id)).customer_id).toBe(stranger);
      await expect(see(w, token)).resolves.toMatchObject({ stamps: 1 });
    });

    it('no invita con una compra que no da sello', async () => {
      const w = await world();
      const { order_id, order_token } = await buyOnline(w, null);
      await expect(invite(w, { order_token })).resolves.toEqual(OFFERED);
      const minimum = (min_purchase: number) =>
        prisma.loyalty_program_versions.update({ where: { id: w.version_id }, data: { min_purchase } });
      await minimum(20_001);
      await expect(invite(w, { order_token })).resolves.toBeNull();
      await pay(order_id);
      await expect(invite(w, { order_token })).resolves.toBeNull();
      await minimum(20_000);
      await expect(invite(w, { order_token })).resolves.toEqual(OFFERED);
    });

    it('en la cuenta: solo el dueño del pedido, y desde ahí se junta', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const stranger = await newCustomer(w.store_id, newPhone());
      const { order_id, order_token } = await buyOnline(w, owner);
      await expect(invite(w, { order_id })).resolves.toBeNull();
      await expect(invite(w, { order_id }, stranger)).resolves.toBeNull();
      await expect(invite(w, { order_token }, stranger)).resolves.toBeNull();
      await expect(invite(w, { order_id }, owner)).resolves.toEqual(OFFERED);

      const strange = await enroll(w, newPhone(), { source: 'checkout', order_id });
      expect(await raw.loyalty_card_orders.count({ where: { order_id } })).toBe(0);
      expect((await linkOf(strange)).account.customer_id).not.toBe(owner);

      const token = await enroll(w, phone, { source: 'checkout', order_id }, owner);
      await pay(order_id);
      await expect(see(w, token, owner)).resolves.toMatchObject({ verified: true, stamps: 2 });
      const next_order = await buyOnline(w, owner);
      await expect(invite(w, { order_id: next_order.order_id }, owner)).resolves.toBeNull();
    });

    it('no se ofrece si la tienda lo apagó, ni en un pedido que no se puede juntar', async () => {
      const w = await world();
      const cancelled = await buyOnline(w, null, { state: 'cancelled' });
      const counter = await buyOnline(w, null, { channel: 'pos' });
      const billed = await buyOnline(w, null);
      await invoice(w.store_id, billed.order_id, 'accepted');
      for (const { order_token } of [cancelled, counter, billed]) {
        await expect(invite(w, { order_token })).resolves.toBeNull();
      }
      const other = await world();
      const { order_token } = await buyOnline(w, null);
      await expect(invite(other, { order_token })).resolves.toBeNull();
      await expect(invite(w, { order_token })).resolves.toEqual(OFFERED);
      await prisma.store_loyalty_settings.update({
        where: { store_id: w.store_id }, data: { offer_after_checkout: false },
      });
      await expect(invite(w, { order_token })).resolves.toBeNull();
    });
  });

  describe('los premios al pagar en línea', () => {
    it('con la cuenta no hace falta el enlace; sin confirmar no dice nada del celular', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const own = await enroll(w, phone, {}, owner);
      const { account_id } = await linkOf(own);
      const { public_id } = await raw.loyalty_rewards.create({
        data: {
          organization_id, account_id, program_version_id: w.version_id, cycle_no: ++next, source: 'manual',
          earned_store_id: w.store_id, reward_type: 'percent', reward_value: 10, status: 'available',
        },
      });
      const list = (token?: string, customer_id: number | null = null) =>
        loyalty.onlineRewards(site(w.store_id, customer_id), token);
      const READY = { can_use: true, rewards: [expect.objectContaining({ id: public_id, reserved: false })] };
      await expect(list(undefined, owner)).resolves.toEqual(READY);
      await expect(list(own)).resolves.toEqual(READY);
      // El celular del dueño y uno que nadie tenía responden lo mismo.
      const hidden = { can_use: false, rewards: [] };
      await expect(list(await enroll(w, phone))).resolves.toEqual(hidden);
      await expect(list(await enroll(w, newPhone()))).resolves.toEqual(hidden);
      await expect(list()).resolves.toBeNull();
      await expect(list(own, await newCustomer(w.store_id, newPhone()))).resolves.toBeNull();
      const elsewhere = await world();
      await expect(loyalty.onlineRewards(site(elsewhere.store_id, owner), own)).resolves.toBeNull();

      const { coupon_code } = await RequestContextService.runIsolated(
        { store_id: w.store_id, organization_id } as never,
        () => loyalty.prepareReward(site(w.store_id, owner), undefined, public_id),
      );
      expect(coupon_code).toMatch(/^PREMIO-/);
    });
  });

  describe('el dueño abre con su sesión un enlace que creó otra persona', () => {
    it('recibe uno propio, el otro deja de abrir y nada de lo que respondió el otro se aplica', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone, 'opted_out');
      const strange = await enroll(w, phone, { first_name: 'Beto', marketing_opt_in: true });
      await loyalty.updatePreferences(site(w.store_id), strange, { promotions: true, notices: true });

      const own = await see(w, strange, owner);
      expect(own).toMatchObject({
        verified: true, holder_name: 'Guardado Reservado', terms: { version: null, accepted_at: null },
        preferences: { promotions: false, notices: false },
      });
      expect(own.card_token).not.toBe(strange);
      expect(await consentOf(w.store_id, owner)).toEqual(['opted_out', 'opted_out', 'opted_out']);
      await expect(see(w, strange)).rejects.toMatchObject(NOT_FOUND);
      expect(await linkOf(strange)).toMatchObject({ link_status: 'revoked', token_enc: '', confirmed_at: null });
    });

    it('abrirlo otra vez, o dos a la vez, da siempre el mismo enlace propio', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const strange = await enroll(w, phone);
      const views = await Promise.all([see(w, strange, owner), see(w, strange, owner)]);
      views.push(await see(w, strange, owner));
      expect(new Set(views.map((view) => view.card_token)).size).toBe(1);
      // El suyo no cambia al volver a abrirlo.
      expect(await see(w, views[0].card_token!, owner)).not.toHaveProperty('card_token');
    });

    it('la sesión de otro cliente no cambia nada, y una tarjeta eliminada no vuelve', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const outsider = await newCustomer(w.store_id, newPhone());
      const strange = await enroll(w, phone);
      const seen = await see(w, strange, outsider);
      expect(seen.verified).toBe(false);
      expect(seen).not.toHaveProperty('card_token');
      const { card_token } = await see(w, strange, owner);
      await loyalty.close(site(w.store_id), card_token!);
      await expect(see(w, strange, owner)).rejects.toMatchObject(NOT_FOUND);

      // También si estaba bloqueada antes de eliminarla: un enlace anulado no la revive.
      const blocked = await enroll(w, newPhone());
      const { account_id, account } = await linkOf(blocked);
      await prisma.loyalty_accounts.update({ where: { id: account_id }, data: { status: 'blocked' } });
      await loyalty.close(site(w.store_id), blocked);
      await expect(see(w, blocked, account.customer_id)).rejects.toMatchObject(NOT_FOUND);
    });
  });

  describe('celular que ya es de un cliente', () => {
    it('sin sesión: responde igual que uno nuevo y no muestra el nombre, el avance ni las compras del dueño', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const mine = await enroll(w, phone, {}, owner);
      for (let n = 0; n < 2; n++) {
        await ledger.evaluate({ type: 'order', id: (await sell(w.store_id, owner)).id });
      }
      await expect(see(w, mine, owner)).resolves.toMatchObject({ verified: true, stamps: 3 });

      const stranger = await see(w, await enroll(w, phone, { first_name: 'Beto' }));
      const fresh = await see(w, await enroll(w, newPhone(), { first_name: 'Beto' }));
      expect(stranger).toMatchObject({ holder_name: 'Beto', stamps: 1, rewards: [], movements: [], can_redeem: false });
      expect(JSON.stringify(stranger)).not.toMatch(/Guardado|Reservado/);
      const same = ({ scan_code, terms, ...view }: typeof stranger) => ({ ...view, scan_code: scan_code.length, terms: terms.text });
      expect(same(stranger)).toEqual(same(fresh));
    });

    it('solo suma a la vista las compras hechas desde ese teléfono', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      // La compra del dueño va después de su tarjeta: así sí suma en la cuenta.
      await enroll(w, phone, {}, owner);
      const own = await sell(w.store_id, owner);
      await ledger.evaluate({ type: 'order', id: own.id });
      // La mesa sin pagar: suma al pagarse, y la orden sigue sin cliente.
      const open = await sell(w.store_id, null, { paid: false });
      const token = await enroll(w, phone, { source: 'table_qr', order_token: await orderToken(w.store_id, open.id) });
      await pay(open.id);

      await expect(orderNow(open.id)).resolves.toMatchObject({ customer_id: null });
      expect((await linkOf(token)).account.stamps_balance).toBe(3);
      await expect(see(w, token)).resolves.toMatchObject({ verified: false, stamps: 2 });
    });

    it.each([
      ['activa', false],
      ['eliminada y vuelta a activar', true],
    ] as const)('con la tarjeta de antes (%s), una venta ajena ya pagada no cambia ni da sello', async (_, closed) => {
      const w = await world();
      const phone = newPhone();
      const first = await enroll(w, phone);
      const { account } = await linkOf(first);
      if (closed) await loyalty.close(site(w.store_id), first);
      const order = await sell(w.store_id, null);
      const order_token = await orderToken(w.store_id, order.id);
      // Sin sesión y con la suya: da igual cómo entre.
      for (const session of [null, account.customer_id]) {
        const token = await enroll(w, phone, { source: 'checkout', order_token }, session);
        const link = await linkOf(token);
        expect(link.account).toMatchObject({ id: account.id, stamps_balance: 1 });
        expect(await prisma.loyalty_card_orders.count({ where: { card_id: link.id } })).toBe(0);
      }
      await expect(prisma.orders.findUniqueOrThrow({ where: { id: order.id } })).resolves.toMatchObject({ customer_id: null });
      expect(await raw.order_events.count({ where: { order_id: order.id, event_type: 'customer_changed' } })).toBe(0);
    });

    it('con la tarjeta de antes, ponerle el cliente tras pagar tampoco da sello al activar otra vez', async () => {
      const w = await world();
      const phone = newPhone();
      const { account } = await linkOf(await enroll(w, phone));
      const order = await sell(w.store_id, null);
      await prisma.orders.update({ where: { id: order.id }, data: { customer_id: account.customer_id } });
      await raw.order_events.create({
        data: {
          order_id: order.id, store_id: w.store_id, event_type: 'customer_changed', actor_source: 'system',
          payload: { from_customer_id: null, to_customer_id: account.customer_id },
          created_at: new Date(Date.now() + 1_000),
        },
      });
      const token = await enroll(w, phone, { order_token: await orderToken(w.store_id, order.id) });
      expect((await linkOf(token)).account.stamps_balance).toBe(1);
    });

    it('su propia compra ya pagada, que ya sumó, se ve también desde ese teléfono', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      await enroll(w, phone, {}, owner);
      const order = await sell(w.store_id, owner);
      const token = await enroll(w, phone, { source: 'checkout', order_token: await orderToken(w.store_id, order.id) });
      expect((await linkOf(token)).account.stamps_balance).toBe(2);
      await expect(see(w, token)).resolves.toMatchObject({ verified: false, stamps: 2 });
    });

    it('la orden de otro cliente no cambia de dueño ni queda en la tarjeta', async () => {
      const w = await world();
      const someone = await newCustomer(w.store_id, newPhone());
      const order = await sell(w.store_id, someone);
      const token = await enroll(w, newPhone(), { order_token: await orderToken(w.store_id, order.id) });
      await expect(prisma.orders.findUniqueOrThrow({ where: { id: order.id } })).resolves.toMatchObject({ customer_id: someone });
      expect(await prisma.loyalty_card_orders.count({ where: { card_id: (await linkOf(token)).id } })).toBe(0);
    });

    it.each([
      ['factura aceptada', 'accepted'],
      ['factura en borrador', 'draft'],
      ['cartera abierta', null],
    ] as const)('una venta sin cliente con %s se queda como está y no da sello', async (_, status) => {
      const w = await world();
      const order = await sell(w.store_id, null);
      if (status) await invoice(w.store_id, order.id, status);
      else await receivable(w.store_id, order.id);
      const token = await enroll(w, newPhone(), { source: 'checkout', order_token: await orderToken(w.store_id, order.id) });

      await expect(prisma.orders.findUniqueOrThrow({ where: { id: order.id } })).resolves.toMatchObject({ customer_id: null });
      const link = await linkOf(token);
      expect(await prisma.loyalty_card_orders.count({ where: { card_id: link.id } })).toBe(0);
      // La tarjeta sí queda activa, con su sello de regalo.
      expect(link.account.stamps_balance).toBe(1);
    });

    it('una factura anulada no impide dejar la venta a nombre de quien activa', async () => {
      const w = await world();
      const order = await sell(w.store_id, null);
      await invoice(w.store_id, order.id, 'voided');
      const token = await enroll(w, newPhone(), { source: 'checkout', order_token: await orderToken(w.store_id, order.id) });
      const { account } = await linkOf(token);
      await expect(prisma.orders.findUniqueOrThrow({ where: { id: order.id } })).resolves.toMatchObject({
        customer_id: account.customer_id,
      });
      expect(account.stamps_balance).toBe(2);
    });

    it('la caja confirma uno y los demás sin confirmar dejan de abrir', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const session = await enroll(w, phone, {}, owner);
      const [mine, stranger] = [await enroll(w, phone), await enroll(w, phone, { first_name: 'Beto' })];

      await expect(confirm(w, mine)).resolves.toMatchObject({ customer_id: owner, link_status: 'confirmed' });
      await expect(see(w, mine)).resolves.toMatchObject({ verified: true });
      await expect(see(w, session)).resolves.toMatchObject({ verified: true });
      await expect(see(w, stranger)).rejects.toMatchObject(NOT_FOUND);
      expect(await linkOf(stranger)).toMatchObject({ link_status: 'revoked', token_enc: '', holder_name: null });
    });

    it('varios clientes con el mismo celular: la caja elige y los sellos no se pasan', async () => {
      const w = await world();
      const phone = newPhone();
      const [first, second] = [await newCustomer(w.store_id, phone), await newCustomer(w.store_id, phone)];
      const outsider = await newCustomer(w.store_id, newPhone());
      const token = await enroll(w, phone);

      await expect(confirm(w, token)).rejects.toMatchObject({ errorCode: 'LOYALTY_CARD_CUSTOMER_REQUIRED' });
      await expect(confirm(w, token, outsider)).rejects.toMatchObject({ errorCode: 'SYS_VALIDATION_001' });
      await confirm(w, token, second);
      expect((await linkOf(token)).account).toMatchObject({ customer_id: second, status: 'active', stamps_balance: 1 });
      await expect(
        prisma.loyalty_accounts.findFirstOrThrow({ where: { program_id: w.program_id, customer_id: first } }),
      ).resolves.toMatchObject({ status: 'closed', phone_key: null });
    });
  });

  describe('en la caja', () => {
    const give = async (w: World, phone: string, change: Partial<CreateLoyaltyCardDto> = {}) =>
      counter.enroll(w.store_id, await cashier(), {
        first_name: 'Ana', phone, marketing_opt_in: false, terms_version: `1.${w.version_id}`, ...change,
      });

    it('celular nuevo: crea el cliente y la tarjeta queda confirmada; escanearla dice de quién es', async () => {
      const w = await world();
      const host = `caja-${run}-${++next}.example.com`;
      await raw.domain_settings.create({
        data: { hostname: host, store_id: w.store_id, organization_id, domain_type: 'ecommerce', status: 'active', config: {} } as never,
      });
      const given = await give(w, newPhone());
      expect(given).toMatchObject({ link_status: 'confirmed', candidates: [], customer: { name: expect.stringContaining('Ana') } });
      const token = given.link!.url.replace(`https://${host}/fidelidad/`, '');
      expect(given.link!.qr).toBe(`qr:${given.link!.url}`);
      expect(await linkOf(token)).toMatchObject({
        created_via: 'pos', confirmed_how: 'counter', confirmed_by: await cashier(), account: { stamps_balance: 1 },
      });
      await expect(counter.scan(w.store_id, ` ${given.code.toLowerCase()} `)).resolves.toMatchObject({
        card_id: given.card_id, customer: given.customer, link_status: 'confirmed',
      });
    });

    it('al cliente que ya está en la venta le da la tarjeta y le completa el celular', async () => {
      const w = await world();
      const [phone, taken] = [newPhone(), newPhone()];
      const customer_id = await newCustomer(w.store_id, '');
      await newCustomer(w.store_id, taken);
      await expect(give(w, phone, { customer_id })).resolves.toMatchObject({
        link_status: 'confirmed', customer: { id: customer_id },
      });
      expect(await prisma.users.findUniqueOrThrow({ where: { id: customer_id } })).toMatchObject({ phone });
      // El celular de otro cliente no se le pone a este.
      const other = await newCustomer(w.store_id, '');
      await expect(give(w, taken, { customer_id: other })).resolves.toMatchObject({ customer: { id: other } });
      expect(await prisma.users.findUniqueOrThrow({ where: { id: other } })).toMatchObject({ phone: '' });
    });

    it('«Consumidor final» no recibe tarjeta: es una venta sin cliente', async () => {
      const w = await world();
      const shared = await newCustomer(w.store_id, '');
      await prisma.users.update({ where: { id: shared }, data: { document_number: '222222222222' } });
      const record = () => prisma.users.findUniqueOrThrow({ where: { id: shared } });
      const before = [await record(), await consentOf(w.store_id, shared)];

      const given = await give(w, newPhone(), { customer_id: shared, marketing_opt_in: true });
      expect(given.link_status).toBe('confirmed');
      expect(given.customer!.id).not.toBe(shared);
      expect([await record(), await consentOf(w.store_id, shared)]).toEqual(before);

      // Aunque alguien ya le haya guardado su celular a esa ficha.
      const phone = newPhone();
      await prisma.users.update({ where: { id: shared }, data: { phone } });
      await expect(give(w, phone)).rejects.toMatchObject({ errorCode: 'SYS_VALIDATION_001' });
      expect(await prisma.loyalty_accounts.count({ where: { customer_id: shared } })).toBe(0);
    });

    it('celular que ya es de un cliente: espera a que la caja confirme quién es', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const given = await give(w, phone);
      expect(given).toMatchObject({
        link_status: 'unconfirmed', holder_name: 'Ana', customer: { id: owner }, candidates: [{ id: owner }],
      });
    });

    it('la tarjeta de otra sede del programa se reconoce aquí; la de otro programa, no', async () => {
      const w = await world(2);
      const given = await give(w, newPhone());
      const { id: user_id } = given.customer;
      await expect(counter.scan(w.stores[1], given.code)).resolves.toMatchObject({ customer: { id: user_id } });
      expect(await prisma.store_users.count({ where: { store_id: w.stores[1], user_id } })).toBe(1);
      await expect(counter.scan((await world()).store_id, given.code)).rejects.toMatchObject(NOT_FOUND);
      await expect(counter.scan(w.store_id, 'VXF-7702001')).rejects.toMatchObject(NOT_FOUND);
    });

    it('apagada, la caja no la muestra y no la lee ni la da', async () => {
      const w = await world();
      const given = await give(w, newPhone());
      await expect(counter.status(w.store_id)).resolves.toMatchObject({
        open: true, requires_card: false, offer: { terms_version: `1.${w.version_id}` },
      });
      await settings.updatePlatform({ enabled: false }, null);
      try {
        const off = { errorCode: 'LOYALTY_NOT_AVAILABLE' };
        await expect(counter.status(w.store_id)).resolves.toEqual({ open: false, requires_card: false, offer: null });
        await expect(counter.scan(w.store_id, given.code)).rejects.toMatchObject(off);
        await expect(give(w, newPhone())).rejects.toMatchObject(off);
      } finally {
        await settings.updatePlatform({ enabled: true, all_stores: true }, null);
      }
    });
  });

  describe('la compra desde la que se activa con el celular de otro cliente', () => {
    it('da el sello sin ponerlo en la factura; al confirmar en caja pasa a su nombre', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      await prisma.users.update({ where: { id: owner }, data: { document_type: 'CC', document_number: '1032456789' } });
      const { order_id, at } = await openTable(w);
      const token = await enroll(w, phone, at);
      await pay(order_id);

      const order = await orderNow(order_id);
      expect(order).toMatchObject({ customer_id: null, users: null });
      expect(JSON.stringify(evaluateOrderHolder(order))).not.toMatch(/Guardado|Reservado|1032456789/);
      await expect(see(w, token)).resolves.toMatchObject({ verified: false, stamps: 2 });
      expect((await linkOf(token)).account).toMatchObject({ customer_id: owner, stamps_balance: 2 });

      await confirm(w, token);
      await expect(orderNow(order_id)).resolves.toMatchObject({ customer_id: owner });
      await ledger.evaluate({ type: 'order', id: order_id });
      expect((await linkOf(token)).account.stamps_balance).toBe(2);
    });

    it('confirmar en caja no cambia una venta que ya se facturó', async () => {
      const w = await world();
      const phone = newPhone();
      await newCustomer(w.store_id, phone);
      const { order_id, at } = await openTable(w);
      const token = await enroll(w, phone, at);
      await pay(order_id);
      await invoice(w.store_id, order_id, 'accepted');
      await confirm(w, token);
      await expect(orderNow(order_id)).resolves.toMatchObject({ customer_id: null });
      expect((await linkOf(token)).account.stamps_balance).toBe(2);
    });

    it('una segunda persona no se la lleva, tenga o no el celular registrado', async () => {
      const w = await world();
      const phone = newPhone();
      await newCustomer(w.store_id, phone);
      const { order_id, at } = await openTable(w);
      const first = await enroll(w, phone, at);
      const second = await enroll(w, newPhone(), { ...at, first_name: 'Beto' });
      await pay(order_id);
      await expect(orderNow(order_id)).resolves.toMatchObject({ customer_id: null });
      expect((await linkOf(first)).account.stamps_balance).toBe(2);
      expect((await linkOf(second)).account.stamps_balance).toBe(1);
    });

    it('si la caja le pone un cliente identificado antes de cobrar, el sello no es de la tarjeta', async () => {
      const w = await world();
      const phone = newPhone();
      await newCustomer(w.store_id, phone);
      const { order_id, at } = await openTable(w);
      const token = await enroll(w, phone, at);
      await prisma.orders.update({
        where: { id: order_id },
        data: { customer_id: await newCustomer(w.store_id, newPhone()) },
      });
      await pay(order_id);
      expect((await linkOf(token)).account.stamps_balance).toBe(1);
    });
  });

  describe('en la mesa ya se había identificado sin celular', () => {
    it('con el mismo nombre completa esa ficha: un solo cliente, y la compra suma', async () => {
      const w = await world();
      const { order_id, guest_id, at } = await openTable(w, { first_name: 'Aná' });
      const phone = newPhone();
      const token = await enroll(w, phone, { ...at, first_name: 'ana maría' });
      await pay(order_id);
      const { account, link_status } = await linkOf(token);
      expect(link_status).toBe('new');
      expect(account).toMatchObject({ customer_id: guest_id, stamps_balance: 2 });
      await expect(prisma.users.findUniqueOrThrow({ where: { id: guest_id! } })).resolves.toMatchObject({ phone });
      await expect(orderNow(order_id)).resolves.toMatchObject({ customer_id: guest_id });
    });

    it('si solo dio el correo, suma sin mezclar las dos fichas', async () => {
      const w = await world();
      const { order_id, guest_id, at } = await openTable(w, { first_name: 'Invitado', email: `mesa-${run}@example.com` });
      const token = await enroll(w, newPhone(), at);
      await pay(order_id);
      const { account } = await linkOf(token);
      expect(account.customer_id).not.toBe(guest_id);
      expect(account.stamps_balance).toBe(2);
      await expect(orderNow(order_id)).resolves.toMatchObject({ customer_id: guest_id, users: { phone: null } });
    });

    it('si su celular ya era de un cliente, suma ahí y la orden sigue con el nombre que dio', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const { order_id, guest_id, at } = await openTable(w, { first_name: 'Ana' });
      const token = await enroll(w, phone, at);
      await pay(order_id);
      expect((await linkOf(token)).account).toMatchObject({ customer_id: owner, stamps_balance: 2 });
      await expect(orderNow(order_id)).resolves.toMatchObject({ customer_id: guest_id, users: { phone: null } });
    });

    it.each([
      ['otra persona de la mesa', { first_name: 'Beto' }],
      ['un cliente de antes, sin celular', { first_name: 'Ana', created_at: LONG_AGO }],
    ])('si es %s, no se toca su ficha ni se suma su compra', async (_, diner) => {
      const w = await world();
      const { order_id, guest_id, at } = await openTable(w, diner);
      const token = await enroll(w, newPhone(), at);
      await pay(order_id);
      const { account } = await linkOf(token);
      expect(account.customer_id).not.toBe(guest_id);
      expect(account.stamps_balance).toBe(1);
      await expect(orderNow(order_id)).resolves.toMatchObject({ customer_id: guest_id, users: { phone: null } });
    });
  });

  it('dos altas a la vez del mismo celular dan un cliente y una tarjeta, aun sin Redis', async () => {
    const w = await world();
    const phone = newPhone();
    const tokens = await Promise.all([enroll(w, phone), enroll(w, `+57 ${phone}`)]);
    const links = await Promise.all(tokens.map(linkOf));
    expect(new Set(links.map((link) => link.account_id)).size).toBe(1);
    expect(await prisma.loyalty_accounts.count({ where: { program_id: w.program_id } })).toBe(1);
    expect(await prisma.loyalty_ledger.count({ where: { account_id: links[0].account_id, kind: 'welcome' } })).toBe(1);
  });

  it('el enlace no abre en otra tienda; sí en otra sede del mismo programa', async () => {
    const w = await world(2);
    const other = await world();
    const token = await enroll(w, newPhone());
    await expect(loyalty.card(site(w.stores[1]), token)).resolves.toMatchObject({
      holder_name: 'Ana', many_stores: true,
      // El permiso que cambia aquí es el de la sede donde se activó.
      signup_store_name: (await prisma.stores.findUniqueOrThrow({ where: { id: w.store_id } })).name,
    });
    await expect(see(other, token)).rejects.toMatchObject(NOT_FOUND);
    await expect(loyalty.close(site(other.store_id), token)).rejects.toMatchObject(NOT_FOUND);
    await expect(loyalty.updatePreferences(site(other.store_id), token, { promotions: true })).rejects.toMatchObject(NOT_FOUND);
    await expect(
      cards.confirmAtCounter({
        card_public_id: (await linkOf(token)).public_id, store_id: other.store_id, user_id: await cashier(),
      }),
    ).rejects.toMatchObject(NOT_FOUND);
    await expect(see(w, 'inventado')).rejects.toMatchObject(NOT_FOUND);
  });

  describe('una sede que ya no tiene la tarjeta', () => {
    const ENDED = new Date(Date.now() - 86_400_000);
    const withReward = async (w: World, token: string) => {
      const { account } = await linkOf(token);
      const expires_at = new Date(Date.now() + 10 * 86_400_000);
      await prisma.loyalty_rewards.create({
        data: {
          organization_id, account_id: account.id, program_version_id: w.version_id, source: 'cycle', cycle_no: 1,
          reward_type: 'percent', reward_value: 10, earned_store_id: w.store_id, expires_at,
        },
      });
      return expires_at;
    };
    const leave = (w: World, stores: number[], left_at: Date) =>
      prisma.loyalty_program_stores.updateMany({
        where: { program_id: w.program_id, store_id: { in: stores } }, data: { active: false, left_at },
      });
    const names = async (ids: number[]) =>
      (await prisma.stores.findMany({ where: { id: { in: ids } }, orderBy: { name: 'asc' } })).map(({ name }) => name);

    it('con la tarjeta nueva ya activa, el enlace viejo abre y muestra el premio con su fecha', async () => {
      const w = await world(2);
      const token = await enroll(w, newPhone());
      await confirm(w, token);
      const expires_at = await withReward(w, token);
      await prisma.loyalty_programs.update({ where: { id: w.program_id }, data: { status: 'ended', ends_at: ENDED } });
      await leave(w, w.stores, ENDED);
      await prisma.loyalty_programs.create({
        data: {
          organization_id, owner_store_id: w.store_id, name: 'Nueva', status: 'active',
          stores: { create: w.stores.map((store_id) => ({ store_id })) },
        },
      });
      for (const store_id of w.stores) {
        await expect(loyalty.card(site(store_id), token)).resolves.toMatchObject({
          ended: true, many_stores: true, can_redeem: true, rewards: [{ type: 'percent', expires_at }],
        });
      }
    });

    it('si se retiró antes del final, dice en cuáles tiendas se reclaman los premios', async () => {
      const w = await world(4);
      const token = await enroll(w, newPhone());
      const [owner, gone, off, open] = w.stores;
      await leave(w, [gone], ENDED);
      await prisma.store_loyalty_settings.update({ where: { store_id: off }, data: { enabled: false } });
      const left = { errorCode: 'LOYALTY_CARD_STORE_LEFT', response: { details: { stores: await names([owner, open]) } } };
      await expect(loyalty.card(site(gone), token)).rejects.toMatchObject(left);
      await expect(
        cards.confirmAtCounter({
          card_public_id: (await linkOf(token)).public_id, store_id: gone, user_id: await cashier(),
        }),
      ).rejects.toMatchObject(left);
      await expect(see(w, token)).resolves.toMatchObject({ many_stores: true });

      // También cuando el programa termina después de su salida.
      await prisma.loyalty_programs.update({ where: { id: w.program_id }, data: { ends_at: new Date() } });
      await expect(loyalty.card(site(gone), token)).rejects.toMatchObject(left);

      // Sin una sede que los entregue, o con el enlace eliminado, no hay a dónde mandarla.
      await prisma.store_loyalty_settings.updateMany({ where: { store_id: { in: [owner, open] } }, data: { enabled: false } });
      await expect(loyalty.card(site(gone), token)).rejects.toMatchObject(NOT_FOUND);
      await prisma.store_loyalty_settings.updateMany({ where: { store_id: { in: [owner, open] } }, data: { enabled: true } });
      await loyalty.close(site(w.store_id), token);
      await expect(loyalty.card(site(gone), token)).rejects.toMatchObject(NOT_FOUND);
    });
  });

  it('con el programa en pausa la tarjeta lo dice, confirmada o no, y el premio sigue', async () => {
    const w = await world();
    const token = await enroll(w, newPhone());
    const status = (value: string, ends_at: Date | null = null) =>
      prisma.loyalty_programs.update({ where: { id: w.program_id }, data: { status: value, ends_at } });
    await expect(see(w, token)).resolves.toMatchObject({ paused: false });
    await status('paused');
    await expect(see(w, token)).resolves.toMatchObject({ paused: true, verified: false });
    await confirm(w, token);
    await expect(see(w, token)).resolves.toMatchObject({ paused: true, can_redeem: true });
    // Terminado manda sobre la pausa.
    await status('paused', new Date(Date.now() - 1_000));
    await expect(see(w, token)).resolves.toMatchObject({ paused: false, ended: true });
    await status('active');
    await expect(see(w, token)).resolves.toMatchObject({ paused: false });
  });

  it('la oferta y la tarjeta dicen el último día en la hora de la tienda dueña, y cuándo ya terminó', async () => {
    const w = await world(2);
    const token = await enroll(w, newPhone());
    await expect(see(w, token)).resolves.toMatchObject({ starts_on: null, ends_on: null, ended: false });
    // En Tokio ya es el día siguiente: manda la hora de la dueña.
    await prisma.stores.update({ where: { id: w.stores[1] }, data: { timezone: 'Asia/Tokyo' } });
    const until = (ends_at: string) =>
      prisma.loyalty_programs.update({ where: { id: w.program_id }, data: { starts_at: LONG_AGO, ends_at: new Date(ends_at) } });
    await until('2099-08-01T04:59:59.999Z');
    const dates = { starts_on: '2025-12-31', ends_on: '2099-07-31', ended: false };
    for (const store_id of w.stores) {
      await expect(loyalty.offer(site(store_id))).resolves.toMatchObject(dates);
      await expect(loyalty.card(site(store_id), token)).resolves.toMatchObject(dates);
    }
    await until('2026-02-01T04:59:59.999Z');
    await expect(loyalty.offer(site(w.store_id))).resolves.toBeNull();
    await expect(see(w, token)).resolves.toMatchObject({ ends_on: '2026-01-31', ended: true });
  });

  it('cada sede dice su propio producto de premio, con su presentación', async () => {
    const w = await world(2);
    const token = await enroll(w, newPhone());
    const product = (store_id: number, name: string) =>
      prisma.products.create({ data: { store_id, name, slug: `premio-${run}-${++next}`, base_price: 20_000 } });
    const own = await product(w.stores[0], 'Hamburguesa');
    const equal = await product(w.stores[1], 'Hamburguesa Norte');
    const variant = await prisma.product_variants.create({
      data: { product_id: equal.id, sku: `doble-${run}-${++next}`, name: 'Doble' },
    });
    await prisma.loyalty_program_versions.update({
      where: { id: w.version_id },
      data: {
        reward_type: 'product', reward_value: null, reward_product_id: own.id,
        store_items: { create: { store_id: w.stores[1], role: 'reward', product_id: equal.id, variant_id: variant.id } },
      },
    });
    for (const [store_id, name] of [[w.stores[0], 'Hamburguesa'], [w.stores[1], 'Hamburguesa Norte · Doble']] as const) {
      await expect(loyalty.offer(site(store_id))).resolves.toMatchObject({ reward: { name } });
      await expect(loyalty.card(site(store_id), token)).resolves.toMatchObject({ reward: { name } });
    }
  });

  describe('permiso de promociones', () => {
    const NO = ['opted_out', 'opted_out', 'opted_out'];
    const YES = ['opted_in', 'opted_in', 'opted_in'];
    const NONE = ['unknown', 'unknown', 'unknown'];

    it('sin marcar: nuevo queda de baja, y quien ya había aceptado no cambia', async () => {
      const w = await world();
      const fresh = await linkOf(await enroll(w, newPhone()));
      expect(await consentOf(w.store_id, fresh.account.customer_id)).toEqual(NO);

      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone, 'opted_in');
      await enroll(w, phone);
      await enroll(w, phone, {}, owner);
      expect(await consentOf(w.store_id, owner)).toEqual(YES);
    });

    it('marcada en un celular nuevo: aceptado, con su prueba de origen', async () => {
      const w = await world();
      const { account } = await linkOf(await enroll(w, newPhone(), { marketing_opt_in: true }));
      expect(await consentOf(w.store_id, account.customer_id)).toEqual(YES);
      const proof = await raw.crm_consent_events.findMany({
        where: { store_id: w.store_id, customer_id: account.customer_id },
      });
      expect(proof.length).toBeGreaterThan(0);
      expect(new Set(proof.map((row) => row.source))).toEqual(new Set(['loyalty_signup']));
    });

    it('marcada por un desconocido: espera a que la caja confirme', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const token = await enroll(w, phone, { marketing_opt_in: true });
      expect(await consentOf(w.store_id, owner)).toEqual(NONE);
      await confirm(w, token);
      expect(await consentOf(w.store_id, owner)).toEqual(YES);
    });

    it('confirmada en otra sede con otro cliente, la respuesta queda en la sede donde se activó', async () => {
      const w = await world(2);
      const phone = newPhone();
      await newCustomer(w.store_id, phone);
      const token = await enroll(w, phone, { marketing_opt_in: true });
      const other = await newCustomer(w.stores[1], phone);
      await cards.confirmAtCounter({
        card_public_id: (await linkOf(token)).public_id, store_id: w.stores[1], user_id: await cashier(), customer_id: other,
      });
      expect(await consentOf(w.store_id, other)).toEqual(YES);
    });

    it('un «sí» en «Mis datos» después de activar sin marcar llega al confirmar en caja', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const token = await enroll(w, phone);
      expect(await consentOf(w.store_id, owner)).toEqual(NO);
      await loyalty.updatePreferences(site(w.store_id), token, { promotions: true });
      expect(await consentOf(w.store_id, owner)).toEqual(NO);
      await confirm(w, token);
      expect(await consentOf(w.store_id, owner)).toEqual(YES);
    });

    it('«Mis datos»: el dueño lo apaga; un enlace sin confirmar no toca lo del dueño', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone, 'opted_in');
      const mine = await enroll(w, phone, {}, owner);
      const stranger = await enroll(w, phone);
      await loyalty.updatePreferences(site(w.store_id), stranger, { promotions: false, notices: false });
      expect(await consentOf(w.store_id, owner)).toEqual(YES);
      expect((await linkOf(mine)).account.notices_enabled).toBe(true);

      await expect(
        loyalty.updatePreferences(site(w.store_id), mine, { promotions: false, notices: false }),
      ).resolves.toMatchObject({ preferences: { promotions: false, notices: false } });
      expect(await consentOf(w.store_id, owner)).toEqual(NO);
    });
  });

  describe('eliminar la tarjeta', () => {
    it('quita los datos y conserva la venta, el libro y lo que aceptó', async () => {
      const w = await world();
      const phone = newPhone();
      const token = await enroll(w, phone);
      const { account, account_id } = await linkOf(token);
      const order = await sell(w.store_id, account.customer_id);
      await ledger.evaluate({ type: 'order', id: order.id });

      await expect(loyalty.close(site(w.store_id), token)).resolves.toEqual({ closed: true });
      await expect(see(w, token)).rejects.toMatchObject(NOT_FOUND);
      const after = await linkOf(token);
      expect(after).toMatchObject({ link_status: 'revoked', token_enc: '', holder_name: null });
      expect(after.account).toMatchObject({
        status: 'closed', phone_key: null, notices_enabled: false, terms_version: `1.${w.version_id}`,
      });
      await expect(prisma.orders.findUniqueOrThrow({ where: { id: order.id } })).resolves.toMatchObject({
        customer_id: account.customer_id, state: 'finished',
      });
      expect(await prisma.loyalty_ledger.count({ where: { account_id } })).toBe(2);

      // Volver a activarla recupera su avance y no regala otro sello.
      const again = await enroll(w, phone, {}, account.customer_id);
      await expect(see(w, again)).resolves.toMatchObject({ stamps: 2 });
    });

    it('un desconocido solo elimina su propio enlace', async () => {
      const w = await world();
      const phone = newPhone();
      const owner = await newCustomer(w.store_id, phone);
      const mine = await enroll(w, phone, {}, owner);
      const stranger = await enroll(w, phone);
      await loyalty.close(site(w.store_id), stranger);
      await expect(see(w, stranger)).rejects.toMatchObject(NOT_FOUND);
      await expect(see(w, mine)).resolves.toMatchObject({ verified: true });
    });

    it('una tarjeta bloqueada sigue bloqueada después de eliminarla y activarla', async () => {
      const w = await world();
      const phone = newPhone();
      const token = await enroll(w, phone);
      const { account_id } = await linkOf(token);
      await prisma.loyalty_accounts.update({ where: { id: account_id }, data: { status: 'blocked' } });
      await loyalty.close(site(w.store_id), token);
      const again = await enroll(w, phone);
      expect((await linkOf(again)).account).toMatchObject({ id: account_id, status: 'blocked' });
    });
  });

  it('con el interruptor de Vendix apagado no se ofrece, no se activa y ningún enlace abre', async () => {
    const w = await world();
    const phone = newPhone();
    const token = await enroll(w, phone);
    await cashier();
    const users = await prisma.users.count();
    await settings.updatePlatform({ enabled: false }, null);
    try {
      const off = { errorCode: 'LOYALTY_NOT_AVAILABLE' };
      await expect(loyalty.offer(site(w.store_id))).resolves.toBeNull();
      await expect(loyalty.onlineRewards(site(w.store_id), token)).resolves.toBeNull();
      await expect(enroll(w, newPhone())).rejects.toMatchObject(off);
      await expect(see(w, token)).rejects.toMatchObject(off);
      await expect(confirm(w, token)).rejects.toMatchObject(off);
      expect(await prisma.users.count()).toBe(users);
      expect((await linkOf(token)).link_status).toBe('new');
    } finally {
      await settings.updatePlatform({ enabled: true, all_stores: true }, null);
    }
  });
});
