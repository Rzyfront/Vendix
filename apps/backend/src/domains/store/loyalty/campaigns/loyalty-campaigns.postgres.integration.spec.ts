// El EmailService real carga los SDK de los proveedores; aquí no sale ningún correo.
jest.mock('../../../../email/email.service', () => ({ EmailService: class {} }));

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { Client } from 'pg';
import { RequestContextService } from '@common/context/request-context.service';
import { MessagingService } from '../../../../messaging/messaging.service';
import { MessagingPricesService } from '../../../../messaging/pricing/messaging-prices.service';
import { CrmOutboundProcessor } from '../../../../messaging/queue/crm-outbound.processor';
import { LoyaltyCardChannelRegistry } from '../../../../messaging/queue/loyalty-card-channel.registry';
import { GlobalPrismaService } from '../../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../../testing/destructive-e2e.guard';
import { CrmCampaignHistoryService } from '../../customers/crm/campaigns/crm-campaign-history.service';
import { CrmCampaignDispatcher } from '../../customers/crm/campaigns/crm-campaign.dispatcher';
import { CrmCampaignsService } from '../../customers/crm/campaigns/crm-campaigns.service';
import { CrmSegmentQueryService } from '../../customers/crm/segments/crm-segment-query.service';
import { LoyaltyLedgerService } from '../ledger/loyalty-ledger.service';
import { LoyaltyNoticePlanner } from '../notices/loyalty-notice-planner.service';
import { LoyaltyCatalogService } from '../programs/loyalty-catalog.service';
import { LoyaltySettingsService } from '../settings/loyalty-settings.service';
import { LoyaltyCampaignChannel } from './loyalty-campaign-channel.service';

const migration = (name: string) =>
  readFileSync(join(__dirname, `../../../../../prisma/migrations/${name}/migration.sql`), 'utf8');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const from = (ms: number) => new Date(Date.now() + ms);
const rule = (field: string, cmp: string, value: unknown) => ({ op: 'and', rules: [{ field, cmp, value }] });
const EVERYONE = rule('loyalty.has_card', 'exists', true);

/**
 * QUI-1492 §11.4 — Como dueño de una tienda, quiero darles un beneficio a quienes tienen mi
 * tarjeta, para que vuelvan. Campañas, la fila de envíos y el libro de sellos de verdad;
 * solo son falsos los proveedores de mensajes.
 */
describeDestructiveE2E('Campañas por la tarjeta contra Postgres real (QUI-1492)', () => {
  jest.setTimeout(120_000);
  const none = {} as never;
  const run = Date.now();
  const prisma = new GlobalPrismaService();
  const store_prisma = new StorePrismaService();
  const raw = prisma.withoutScope();
  const audit_log = jest.fn().mockResolvedValue(undefined);
  const audit = { log: audit_log } as never;
  const config = { get: (key: string) => (key === 'SNS_SMS_PRICE_TABLE' ? '{"57":0.0075}' : undefined) } as never;
  const settings = new LoyaltySettingsService(prisma, audit);
  const ledger = new LoyaltyLedgerService(prisma, settings, { report: jest.fn() } as never, { announce: jest.fn() } as never);
  const registry = new LoyaltyCardChannelRegistry();
  const channel = new LoyaltyCampaignChannel(
    prisma, settings, ledger, new LoyaltyNoticePlanner(prisma, settings), new LoyaltyCatalogService(prisma, none), registry,
  );
  const provider = { send: jest.fn(), name: 'falso' };
  const messaging = new MessagingService(
    prisma, config, none, provider as never, provider as never, provider as never, provider as never, none,
    { emit: jest.fn() } as never, registry,
  );
  const taken = new Set<string>();
  const redis = {
    set: async (key: string) => (taken.has(key) ? null : (taken.add(key), 'OK')),
    del: async (key: string) => (taken.delete(key) ? 1 : 0),
  } as never;
  const events = { emit: jest.fn() };
  const campaigns = new CrmCampaignsService(
    store_prisma, new CrmSegmentQueryService(store_prisma, none), messaging,
    { snapshot: () => ({ remaining: null }) } as never, config, audit, events as never,
    new MessagingPricesService(prisma, config), { upsert: async () => ({}) } as never, none, redis, registry,
  );
  const history = new CrmCampaignHistoryService(store_prisma, campaigns, config, audit, events as never);
  let queue: number[] = [];
  const dispatcher = new CrmCampaignDispatcher(
    prisma, campaigns, { enqueue: async (id: number) => void queue.push(id) } as never, none, config, audit, redis, none,
    none, none, { sendToUser: jest.fn() } as never,
  );
  const processor = new CrmOutboundProcessor(prisma, messaging, { publish: async () => undefined } as never);
  let organization_id: number;
  let owner_id: number;
  let customer_role_id: number;
  let next = 0;

  beforeAll(async () => {
    assertDisposableDatabase();
    for (const level of ['log', 'warn', 'error'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    const db = new Client({ connectionString: process.env.DATABASE_URL!.split('?')[0] });
    await db.connect();
    await db.query(migration('20270626090000_loyalty_core'));
    // Dos veces: se puede repetir.
    for (const name of ['20270706100000_crm_channel_loyalty_card', '20270706120000_crm_campaign_confirmed_prizes']) {
      await db.query(migration(name));
      await db.query(migration(name));
    }
    await db.end();
    const tag = `campanas-${run}`;
    organization_id = (
      await prisma.organizations.create({ data: { name: tag, slug: tag, email: `${tag}@example.com` } })
    ).id;
    owner_id = await person('Dueña');
    const role = { name: 'customer', organization_id: null, is_system_role: true };
    customer_role_id = ((await raw.roles.findFirst({ where: role })) ?? (await raw.roles.create({ data: role }))).id;
    channel.onModuleInit();
  });
  beforeEach(async () => {
    queue = [];
    provider.send.mockReset();
    await settings.updatePlatform({ enabled: true, all_stores: true }, null);
  });
  afterAll(async () => {
    await settings.updatePlatform({ enabled: false, all_stores: false }, null);
    jest.restoreAllMocks();
    await store_prisma.$disconnect();
    await prisma.$disconnect();
  });

  const person = async (first_name: string) => {
    const key = `${run}-${++next}`;
    const { id } = await prisma.users.create({
      data: {
        organization_id, email: `k-${key}@example.com`, username: `k-${key}`, password: 'x', first_name, last_name: 'Prueba',
        phone: `301${String(next).padStart(7, '0')}`,
      },
    });
    return id;
  };

  /** Tienda con su tarjeta de 8 sellos y premio de $5.000. */
  const world = async (rules: Partial<Prisma.loyalty_program_versionsUncheckedCreateInput> = {}) => {
    const key = `campanas-${run}-${++next}`;
    const { id: store_id } = await prisma.stores.create({
      data: { name: key, slug: key, organization_id, industries: ['retail'], timezone: 'America/Bogota' },
    });
    await prisma.store_loyalty_settings.create({ data: { store_id, enabled: true } });
    const program = await prisma.loyalty_programs.create({
      data: {
        organization_id, owner_store_id: store_id, name: 'Club', status: 'active',
        stores: { create: { store_id, joined_at: from(-200 * DAY) } },
      },
    });
    const version = await prisma.loyalty_program_versions.create({
      data: {
        program_id: program.id, version: 1, earn_mode: 'purchase', min_purchase: 10_000, stamps_required: 8,
        welcome_stamps: 0, cooldown_minutes: 0, reward_type: 'fixed', reward_value: 5_000, claim_days: 30, ...rules,
      },
    });
    await prisma.loyalty_programs.update({ where: { id: program.id }, data: { current_version_id: version.id } });
    return { store_id, program_id: program.id, version_id: version.id };
  };
  type World = Awaited<ReturnType<typeof world>>;

  const customer = async (w: World, first_name: string, consent: Record<string, 'opted_out' | 'opted_in'> = {}) => {
    const customer_id = await person(first_name);
    await raw.store_users.create({ data: { store_id: w.store_id, user_id: customer_id, ...consent } });
    // Como en el registro y en la mesa: sin el rol no es cliente de ningún segmento.
    await raw.user_roles.create({ data: { user_id: customer_id, role_id: customer_role_id } });
    return customer_id;
  };

  /** Una persona con la tarjeta y sus sellos. */
  const holder = async (w: World, first_name: string, stamps = 0, consent: Record<string, 'opted_out'> = {}) => {
    const customer_id = await customer(w, first_name, consent);
    const { id: account_id } = await prisma.loyalty_accounts.create({
      data: {
        organization_id, program_id: w.program_id, customer_id, cycle_version_id: w.version_id,
        enrolled_store_id: w.store_id, stamps_balance: stamps, created_at: from(-100 * DAY),
      },
    });
    if (stamps) {
      await prisma.loyalty_ledger.create({
        data: {
          account_id, organization_id, store_id: w.store_id, cycle_no: 1, kind: 'manual', stamps,
          source_type: 'manual', idempotency_key: `campanas-${run}-${++next}`,
        },
      });
    }
    return { customer_id, account_id };
  };
  type Holder = Awaited<ReturnType<typeof holder>>;

  const buy = async (w: World, { customer_id }: Holder, paid_at = new Date()) => {
    const order = await prisma.orders.create({
      data: {
        store_id: w.store_id, customer_id, order_number: `K-${run}-${++next}`, state: 'finished',
        subtotal_amount: 30_000, grand_total: 30_000,
        order_items: { create: { product_name: 'Producto', quantity: 1, unit_price: 30_000, total_price: 30_000 } },
        payments: { create: { amount: 30_000, state: 'succeeded', paid_at } },
      },
    });
    return (await ledger.evaluate({ type: 'order', id: order.id }))!.stamps;
  };

  const segment = async (w: World, filter: object = EVERYONE) =>
    (await raw.crm_segments.create({ data: { store_id: w.store_id, name: `S${++next}`, filter: filter as never } })).id;
  const inStore = <T>(w: World, work: () => Promise<T>) =>
    RequestContextService.runIsolated(
      { store_id: w.store_id, organization_id, user_id: owner_id, is_super_admin: false, is_owner: true } as never, work,
    );
  const DOUBLE = () => ({ kind: 'double_stamp' as const, ends_at: from(2 * DAY).toISOString() });
  const content = (segment_id: number, loyalty_benefit: object, body = 'Te regalamos algo') => ({
    segment_ids: [segment_id], channel: 'loyalty_card' as const, body, loyalty_benefit: loyalty_benefit as never,
  });
  /** Lo que la persona confirma: a cuántos y cuánto cuestan los premios. */
  const prizes = (recipients: number, prize_cost: number | null) => ({ recipients, prize_cost });
  /** Los pasos del asistente: guarda, confirma el costo y la fila crea los mensajes. */
  const launch = async (w: World, segment_id: number, benefit: object) => {
    const { id, estimate } = await inStore(w, () => campaigns.create({ name: `C${++next}`, ...content(segment_id, benefit) }));
    await inStore(w, () =>
      campaigns.send(id, estimate!.estimated_cost, null, prizes(estimate!.recipients, estimate!.prize_cost!.amount)),
    );
    await dispatcher.dispatch(id, new Date());
    return { id, estimate: estimate! };
  };
  const deliverQueue = async () => {
    for (const message_id of queue.splice(0)) {
      await processor.process({ data: { message_id }, attemptsMade: 0, opts: { attempts: 5 } } as never);
    }
  };
  const cardOf = async ({ account_id }: Holder) => {
    const { stamps_balance, cycle_no, rewards } = await prisma.loyalty_accounts.findUniqueOrThrow({
      where: { id: account_id }, include: { rewards: { orderBy: { id: 'asc' } } },
    });
    return { stamps: stamps_balance, cycle_no, rewards: rewards.map((r) => [r.source, r.status]) };
  };
  const messagesOf = (campaign_id: number) =>
    raw.crm_messages.findMany({ where: { campaign_id }, orderBy: { id: 'asc' }, include: { conversation: true } });
  const received = (campaign_id: number) =>
    prisma.loyalty_benefit_accounts.count({ where: { benefit: { campaign_id } } });

  it('con Vendix apagado no existe: ni el canal ni sus segmentos, y lo que estaba por salir no se entrega', async () => {
    const w = await world();
    const ana = await holder(w, 'Ana', 3);
    const everyone = await segment(w);
    const plain = await segment(w, rule('orders_count', 'gte', 0));
    const sms = { segment_ids: [plain], channel: 'sms' as const, body: 'Hola' };
    const before = await inStore(w, () => campaigns.estimate(sms));
    const { id } = await launch(w, everyone, DOUBLE());

    await settings.updatePlatform({ enabled: false }, null);
    await expect(inStore(w, () => campaigns.estimate(content(plain, DOUBLE())))).rejects.toMatchObject({
      errorCode: 'LOYALTY_NOT_AVAILABLE',
    });
    await expect(inStore(w, () => campaigns.estimate({ ...sms, segment_ids: [everyone] }))).rejects.toMatchObject({
      errorCode: 'CRM_SEGMENT_001',
    });
    await expect(inStore(w, () => campaigns.cardNoticeWindow())).rejects.toMatchObject({ errorCode: 'LOYALTY_NOT_AVAILABLE' });
    // Los otros canales, iguales.
    expect(await inStore(w, () => campaigns.estimate(sms))).toEqual(before);
    expect(before).not.toHaveProperty('prize_cost');
    expect(before).not.toHaveProperty('excluded_limit');

    await deliverQueue();
    expect(await messagesOf(id)).toMatchObject([{ status: 'failed', error_code: 'LOYALTY_OFF' }]);
    expect(await received(id)).toBe(0);

    // Encendido otra vez, «Reintentar fallidos» sí lo entrega.
    await settings.updatePlatform({ enabled: true }, null);
    await dispatcher.refresh(id, new Date());
    expect(await inStore(w, () => history.get(id))).toMatchObject({ retryable: 1 });
    await inStore(w, () => history.retry(id, 0));
    const [, event] = events.emit.mock.calls.at(-1)!;
    await dispatcher.onRetry(event);
    await deliverQueue();
    expect(await messagesOf(id)).toMatchObject([{ status: 'sent', error_code: null }]);
    expect(await received(id)).toBe(1);
    expect(await buy(w, ana)).toBe(2);
  });

  it('el doble sello suma 2 solo a quien lo recibió y mientras dura; «Volvió» cuenta la compra', async () => {
    const w = await world();
    const [ana, beto, caro] = [await holder(w, 'Ana', 3), await holder(w, 'Beto', 0), await holder(w, 'Caro', 4)];
    await customer(w, 'Sin tarjeta');
    const { id, estimate } = await launch(w, await segment(w, rule('loyalty.missing', 'lte', 5)), DOUBLE());
    // Dos personas, un octavo de premio de $5.000 cada una; el envío no cuesta.
    expect(estimate).toMatchObject({
      recipients: 2, estimated_cost: 0, prize_cost: { amount: 1_250, currency: 'COP', basis: 'value' },
    });
    await deliverQueue();
    expect(provider.send).not.toHaveBeenCalled();
    const sent = await messagesOf(id);
    expect(sent.map(({ status, provider: by, conversation }) => [status, by, conversation.contact_address])).toEqual([
      ['sent', 'loyalty_card', `loyalty:${ana.account_id}`],
      ['sent', 'loyalty_card', `loyalty:${caro.account_id}`],
    ]);

    expect(await buy(w, ana)).toBe(2);
    expect(await buy(w, ana, from(3 * DAY))).toBe(1);
    expect(await buy(w, beto)).toBe(1);
    expect(await cardOf(ana)).toEqual({ stamps: 6, cycle_no: 1, rewards: [] });

    const detail = await inStore(w, () => history.get(id));
    expect(detail.metrics).toMatchObject({ sent: 2, replied: 1, opted_out: 0 });
    const { data } = await inStore(w, () => campaigns.recipients(id, { result: 'replied' }));
    expect(data).toMatchObject([
      { customer: { first_name: 'Ana' }, conversation_id: null, address: 'Tarjeta de fidelidad', replied_at: expect.any(Date) },
    ]);

    // Un trabajo repetido no la entrega ni avisa dos veces.
    await raw.crm_messages.updateMany({ where: { campaign_id: id }, data: { status: 'sending' } });
    queue = sent.map((message) => message.id);
    await deliverQueue();
    expect((await messagesOf(id)).map(({ status }) => status)).toEqual(['sent', 'sent']);
    expect(await received(id)).toBe(2);
    expect(await prisma.loyalty_notices.count({ where: { campaign_id: id } })).toBe(2);
  });

  it('el premio adelantado se entrega ya y la tarjeta vuelve a 0; quien debe sellos no lo recibe', async () => {
    const w = await world();
    const [ana, beto, debe] = [await holder(w, 'Ana', 5), await holder(w, 'Beto', 0), await holder(w, 'Debe', -1)];
    const { id, estimate } = await launch(w, await segment(w), { kind: 'early_reward' });
    expect(estimate).toMatchObject({ recipients: 2, excluded_no_address: 1, prize_cost: { amount: 10_000 } });
    await deliverQueue();
    for (const lucky of [ana, beto]) {
      expect(await cardOf(lucky)).toEqual({ stamps: 0, cycle_no: 2, rewards: [['campaign', 'available']] });
    }
    expect(await cardOf(debe)).toEqual({ stamps: -1, cycle_no: 1, rewards: [] });
    const { _sum } = await prisma.loyalty_ledger.aggregate({ where: { account_id: ana.account_id }, _sum: { stamps: true } });
    expect(_sum.stamps).toBe(0);
    // Pedirlo otra vez no da otro premio, y lo comprado después llena la tarjeta nueva.
    expect(await channel.deliver({ campaign_id: id, store_id: w.store_id, account_id: ana.account_id })).toMatchObject({ status: 'sent' });
    expect(await buy(w, ana)).toBe(1);
    expect(await cardOf(ana)).toEqual({ stamps: 1, cycle_no: 2, rewards: [['campaign', 'available']] });
  });

  it('quien ya completó la única tarjeta del programa no recibe otro premio', async () => {
    const w = await world({ on_complete: 'stop', stamps_required: 3 });
    const ana = await holder(w, 'Ana', 2);
    expect(await buy(w, ana)).toBe(1);
    const everyone = await segment(w);
    // Está en el segmento y tiene la tarjeta: lo único que la deja por fuera es haberla completado.
    expect(await inStore(w, () => campaigns.estimate(content(everyone, DOUBLE())))).toMatchObject({ recipients: 1 });
    expect(await inStore(w, () => campaigns.estimate(content(everyone, { kind: 'early_reward' })))).toMatchObject({
      segment_total: 1, recipients: 0, excluded_no_address: 1,
    });
    await expect(launch(w, everyone, { kind: 'early_reward' })).rejects.toMatchObject({ errorCode: 'CRM_CAMPAIGN_005' });
  });

  it('en un programa que termina al completar, el premio adelantado es el único: ni otra campaña ni llenar la tarjeta dan más', async () => {
    const w = await world({ on_complete: 'stop', stamps_required: 2 });
    const ana = await holder(w, 'Ana', 1);
    const everyone = await segment(w);
    await launch(w, everyone, { kind: 'early_reward' });
    await deliverQueue();
    const once = { stamps: 0, cycle_no: 2, rewards: [['campaign', 'available']] };
    expect(await cardOf(ana)).toEqual(once);

    expect(await inStore(w, () => campaigns.estimate(content(everyone, { kind: 'early_reward' })))).toMatchObject({
      segment_total: 1, recipients: 0,
    });
    for (let i = 0; i < 3; i += 1) expect(await buy(w, ana)).toBe(0);
    expect(await cardOf(ana)).toEqual(once);
  });

  it('si desde que se confirmó crecen las personas o el costo de los premios, no sale y dice por qué', async () => {
    const w = await world();
    const ana = await holder(w, 'Ana', 1);
    const everyone = await segment(w);
    const scheduled = async () => {
      const { id } = await inStore(w, () =>
        campaigns.create({
          name: `C${++next}`, ...content(everyone, { kind: 'early_reward' }), scheduled_at: from(DAY).toISOString(),
        }),
      );
      return id;
    };
    /** Llega su hora: la fila la toma como cualquier programada. */
    const due = async (id: number) => {
      await raw.crm_campaigns.update({ where: { id }, data: { status: 'sending', started_at: new Date() } });
      await dispatcher.dispatch(id, new Date());
    };
    const changed = { errorCode: 'CRM_CAMPAIGN_003' };

    const id = await scheduled();
    // Sin decir qué premios se confirman, o con menos de los que son, no se programa.
    await expect(inStore(w, () => campaigns.send(id, 0))).rejects.toMatchObject(changed);
    await expect(inStore(w, () => campaigns.send(id, 0, null, prizes(1, 4_000)))).rejects.toMatchObject(changed);
    await inStore(w, () => campaigns.send(id, 0, null, prizes(1, 5_000)));
    const saved = await raw.crm_campaigns.findUniqueOrThrow({ where: { id } });
    expect([saved.status, saved.confirmed_recipients, Number(saved.confirmed_prize_cost)]).toEqual(['scheduled', 1, 5_000]);

    const beto = await holder(w, 'Beto', 1);
    await expect(
      inStore(w, () =>
        campaigns.reschedule(id, {
          scheduled_at: from(2 * DAY).toISOString(), confirm_estimated_cost: 0, confirm_prizes: prizes(1, 5_000),
        }),
      ),
    ).rejects.toMatchObject(changed);
    await due(id);
    expect(queue).toEqual([]);
    expect(await messagesOf(id)).toEqual([]);
    expect(await raw.crm_campaigns.findUniqueOrThrow({ where: { id } })).toMatchObject({ status: 'failed' });
    expect(audit_log).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: id, metadata: expect.objectContaining({ reason: 'crm_campaign_prize_drift' }) }),
    );
    for (const card of [ana, beto]) expect((await cardOf(card)).rewards).toEqual([]);

    // Enviar otra vez el mismo mensaje también pide confirmar a las dos personas.
    const again = { segment_ids: [everyone], confirm_estimated_cost: 0 };
    await expect(
      inStore(w, () => campaigns.launch(id, { ...again, confirm_prizes: prizes(1, 5_000) })),
    ).rejects.toMatchObject(changed);

    // Las mismas personas, pero el premio cuesta el doble.
    const dearer = await scheduled();
    await inStore(w, () => campaigns.send(dearer, 0, null, prizes(2, 10_000)));
    await prisma.loyalty_program_versions.update({ where: { id: w.version_id }, data: { reward_value: 10_000 } });
    await due(dearer);
    expect(queue).toEqual([]);

    // Confirmado lo de ahora, sale.
    const sent = await inStore(w, () => campaigns.launch(id, { ...again, confirm_prizes: prizes(2, 20_000) }));
    await dispatcher.dispatch(sent.id, new Date());
    await deliverQueue();
    expect(await received(sent.id)).toBe(2);
  });

  it('cambiar los envíos programados a premio adelantado pide confirmar sus premios', async () => {
    const w = await world();
    await holder(w, 'Ana', 1);
    const everyone = await segment(w);
    const base = await inStore(w, () => campaigns.createPrepared({ name: 'Base', prepared: true, ...content(everyone, DOUBLE()) }));
    const { id } = await inStore(w, () =>
      campaigns.launch(base.id, {
        segment_ids: [everyone], scheduled_at: from(DAY).toISOString(), confirm_estimated_cost: 0,
        confirm_prizes: prizes(1, 625),
      }),
    );
    const early = content(everyone, { kind: 'early_reward' });
    expect(await inStore(w, () => campaigns.estimateScheduled(base.id, early))).toMatchObject({
      recipients: 1, prize_cost: { amount: 5_000 }, sends: [{ id, prize_cost: { amount: 5_000 } }],
    });
    const change = (confirm_scheduled_prizes?: object) =>
      inStore(w, () =>
        campaigns.update(base.id, {
          name: 'Base', ...early, update_scheduled: true, confirm_scheduled_cost: 0,
          confirm_scheduled_prizes: confirm_scheduled_prizes as never,
        }),
      );
    await expect(change()).rejects.toMatchObject({ errorCode: 'CRM_CAMPAIGN_003' });
    await change(prizes(1, 5_000));
    const saved = await raw.crm_campaigns.findUniqueOrThrow({ where: { id } });
    expect([saved.confirmed_recipients, Number(saved.confirmed_prize_cost)]).toEqual([1, 5_000]);
  });

  it('un borrador enviado más tarde empieza el doble sello al salir, no cuando se guardó', async () => {
    const w = await world();
    const ana = await holder(w, 'Ana', 1);
    const everyone = await segment(w);
    const { id } = await inStore(w, () => campaigns.create({ name: 'Borrador', ...content(everyone, DOUBLE()) }));
    const saved_at = from(-3 * HOUR);
    await prisma.loyalty_benefits.update({ where: { campaign_id: id }, data: { starts_at: saved_at } });
    const before = from(-HOUR);
    expect(await buy(w, ana, before)).toBe(1);

    const asked = Date.now();
    await inStore(w, () => campaigns.send(id, 0, null, prizes(1, 625)));
    await dispatcher.dispatch(id, new Date());
    await deliverQueue();
    const { starts_at } = await prisma.loyalty_benefits.findUniqueOrThrow({ where: { campaign_id: id } });
    expect(starts_at.getTime()).toBeGreaterThanOrEqual(asked);

    // Volver a medir la compra de antes no la convierte en doble.
    const order = await prisma.orders.findFirstOrThrow({ where: { customer_id: ana.customer_id } });
    await ledger.evaluate({ type: 'order', id: order.id });
    expect((await cardOf(ana)).stamps).toBe(2);
    expect(await buy(w, ana)).toBe(2);
    expect((await cardOf(ana)).stamps).toBe(4);
  });

  it('el resumen usa la fecha que se está escogiendo', async () => {
    const w = await world();
    await holder(w, 'Ana', 1);
    const everyone = await segment(w);
    const ends_at = from(2 * DAY);
    const benefit = { kind: 'double_stamp' as const, ends_at: ends_at.toISOString() };
    const after = { scheduled_at: from(4.5 * DAY).toISOString() };
    const moved = new Date(ends_at.getTime() + 3 * DAY);

    const base = await inStore(w, () => campaigns.createPrepared({ name: 'Base', prepared: true, ...content(everyone, benefit) }));
    const audience = { segment_ids: [everyone] };
    expect((await inStore(w, () => campaigns.estimateLaunch(base.id, audience))).benefit_ends_at).toEqual(ends_at);
    expect((await inStore(w, () => campaigns.estimateLaunch(base.id, { ...audience, ...after }))).benefit_ends_at).toEqual(moved);

    const { id } = await inStore(w, () =>
      campaigns.create({ name: 'Programada', ...content(everyone, benefit), scheduled_at: from(DAY).toISOString() }),
    );
    expect((await inStore(w, () => campaigns.estimateSaved(id))).benefit_ends_at).toEqual(ends_at);
    expect((await inStore(w, () => campaigns.estimateSaved(id, after.scheduled_at))).benefit_ends_at).toEqual(moved);

    // Programada para dentro de 8 días y por 1 día: dura 1 día, no 9.
    const far = content(everyone, { kind: 'double_stamp', ends_at: from(9 * DAY).toISOString() });
    await expect(inStore(w, () => campaigns.estimate(far))).rejects.toMatchObject({ errorCode: 'CRM_CAMPAIGN_004' });
    expect(
      await inStore(w, () => campaigns.estimate({ ...far, scheduled_at: from(8 * DAY).toISOString() })),
    ).toMatchObject({ recipients: 1 });
  });

  it('cambiar la fecha o duplicar: el doble sello empieza cuando sale, y conserva su fin mientras no haya pasado', async () => {
    const w = await world();
    const ana = await holder(w, 'Ana', 1);
    const everyone = await segment(w);
    const ends_at = from(4 * DAY);
    const benefit = { kind: 'double_stamp' as const, ends_at: ends_at.toISOString() };
    const { id } = await inStore(w, () =>
      campaigns.create({ name: 'Viernes', ...content(everyone, benefit), scheduled_at: from(3 * DAY).toISOString() }),
    );
    await inStore(w, () => campaigns.send(id, 0, null, prizes(1, 625)));
    const windowOf = (campaign_id: number) =>
      prisma.loyalty_benefits.findUniqueOrThrow({ where: { campaign_id }, select: { starts_at: true, ends_at: true } });
    const move = async (to: Date) => {
      await inStore(w, () => campaigns.reschedule(id, { scheduled_at: to.toISOString(), confirm_estimated_cost: 0, confirm_prizes: prizes(1, 625) }));
      return windowOf(id);
    };

    const later = from(3.5 * DAY);
    expect(await move(later)).toEqual({ starts_at: later, ends_at });
    const after = from(4.5 * DAY);
    const next_end = new Date(ends_at.getTime() + DAY);
    expect(await move(after)).toEqual({ starts_at: after, ends_at: next_end });
    const sooner = from(DAY);
    expect(await move(sooner)).toEqual({ starts_at: sooner, ends_at: next_end });

    // Si el beneficio no se puede guardar, la fecha tampoco cambia.
    const save = jest.spyOn(channel, 'save').mockRejectedValueOnce(new Error('sin base'));
    await expect(move(from(2 * DAY))).rejects.toThrow('sin base');
    save.mockRestore();
    expect(await raw.crm_campaigns.findUniqueOrThrow({ where: { id } })).toMatchObject({ scheduled_at: sooner });
    expect(await windowOf(id)).toEqual({ starts_at: sooner, ends_at: next_end });

    // Quien compra entre la fecha nueva y la vieja ya suma doble.
    await channel.deliver({ campaign_id: id, store_id: w.store_id, account_id: ana.account_id });
    expect(await buy(w, ana, new Date(sooner.getTime() + HOUR))).toBe(2);

    const copy = await inStore(w, () => campaigns.duplicate(id));
    const sent = await inStore(w, () => campaigns.launch(copy.id, { segment_ids: [everyone], confirm_estimated_cost: 0, confirm_prizes: prizes(1, 625) }));
    const { starts_at, ends_at: copy_end } = await windowOf(sent.id);
    expect(starts_at.getTime()).toBeLessThanOrEqual(Date.now());
    expect(copy_end).toEqual(next_end);
  });

  it('cada tarjeta cuesta el premio que se le prometió, antes de enviar y en los resultados', async () => {
    const w = await world();
    const ana = await holder(w, 'Ana', 1);
    const { id: _id, version: _version, created_at: _created, ...rules } = await prisma.loyalty_program_versions.findUniqueOrThrow({
      where: { id: w.version_id },
    });
    const now_promised = await prisma.loyalty_program_versions.create({ data: { ...rules, version: 2, reward_value: 9_000 } });
    await prisma.loyalty_programs.update({ where: { id: w.program_id }, data: { current_version_id: now_promised.id } });
    await holder({ ...w, version_id: now_promised.id }, 'Beto', 1);

    const { id, estimate } = await launch(w, await segment(w), { kind: 'early_reward' });
    expect(estimate.prize_cost).toEqual({ amount: 14_000, currency: 'COP', basis: 'value' });
    await deliverQueue();
    await dispatcher.refresh(id, new Date());
    expect(await inStore(w, () => history.get(id))).toMatchObject({ status: 'sent', prize_cost: { amount: 14_000 } });
    const [reward] = await prisma.loyalty_rewards.findMany({ where: { account_id: ana.account_id } });
    expect(Number(reward.reward_value)).toBe(5_000);

    await settings.updatePlatform({ enabled: false }, null);
    expect(await inStore(w, () => history.get(id))).not.toHaveProperty('prize_cost');
  });

  it('el cupón se entrega con sus límites; vencido, agotado o apagado no se puede escoger', async () => {
    const w = await world();
    await holder(w, 'Ana', 1);
    const everyone = await segment(w);
    const coupon = (over: object = {}) =>
      raw.coupons.create({
        data: {
          store_id: w.store_id, code: `K${++next}`, name: 'Vuelve', discount_type: 'FIXED_AMOUNT', discount_value: 3_000,
          valid_from: from(-DAY), valid_until: from(5 * DAY), ...over,
        },
      });
    const good = await coupon();
    const { id, estimate } = await launch(w, everyone, { kind: 'coupon', coupon_id: good.id });
    expect(estimate.prize_cost).toEqual({ amount: 3_000, currency: 'COP', basis: 'value' });
    await deliverQueue();
    expect(await received(id)).toBe(1);
    expect(await prisma.loyalty_benefits.findUniqueOrThrow({ where: { campaign_id: id } })).toMatchObject({
      kind: 'coupon', coupon_id: good.id, ends_at: good.valid_until, multiplier: 1,
    });

    // Con menos usos que personas lo dice, y no cuenta premios que no se pueden dar.
    await holder(w, 'Beto', 1);
    const short = await coupon({ max_uses: 5, current_uses: 4 });
    expect(
      (await inStore(w, () => campaigns.estimate(content(everyone, { kind: 'coupon', coupon_id: short.id })))).prize_cost,
    ).toEqual({ amount: 3_000, currency: 'COP', basis: 'value', uses_left: 1 });

    const foreign = await world();
    for (const bad of [
      await coupon({ valid_until: from(-HOUR) }), await coupon({ max_uses: 1, current_uses: 1 }),
      await coupon({ is_active: false }), await coupon({ store_id: foreign.store_id }),
    ]) {
      await expect(
        inStore(w, () => campaigns.estimate(content(everyone, { kind: 'coupon', coupon_id: bad.id }))),
      ).rejects.toMatchObject({ errorCode: 'CRM_CAMPAIGN_004' });
    }
  });

  it('cancelar detiene lo que falta y no quita lo entregado', async () => {
    const w = await world();
    const [ana, beto] = [await holder(w, 'Ana', 1), await holder(w, 'Beto', 1)];
    const { id } = await launch(w, await segment(w), DOUBLE());
    const [first, second] = queue.splice(0);
    queue = [first];
    await deliverQueue();
    await inStore(w, () => campaigns.cancel(id));
    queue = [second];
    await deliverQueue();
    expect(await messagesOf(id)).toMatchObject([{ status: 'sent' }, { status: 'failed', error_code: 'CAMPAIGN_CANCELLED' }]);
    expect(await buy(w, ana)).toBe(2);
    expect(await buy(w, beto)).toBe(1);
  });

  it('el mensaje no lleva enlaces ni pasa de 160, y el doble sello dura hasta 7 días', async () => {
    const w = await world();
    await holder(w, 'Ana', 1);
    const everyone = await segment(w);
    const bad = [
      content(everyone, DOUBLE(), 'Entra a www.ejemplo.com'), content(everyone, DOUBLE(), 'x'.repeat(161)),
      content(everyone, DOUBLE(), 'Hola {first_name}'), content(everyone, DOUBLE(), ''),
      content(everyone, { kind: 'double_stamp', ends_at: from(8 * DAY).toISOString() }),
      content(everyone, { kind: 'double_stamp' }),
    ];
    for (const dto of bad) {
      await expect(inStore(w, () => campaigns.estimate(dto))).rejects.toMatchObject({ errorCode: 'CRM_CAMPAIGN_004' });
    }
    await prisma.loyalty_programs.update({ where: { id: w.program_id }, data: { status: 'paused' } });
    await expect(inStore(w, () => campaigns.estimate(content(everyone, DOUBLE())))).rejects.toMatchObject({
      errorCode: 'CRM_CAMPAIGN_004',
    });
  });

  it('los segmentos de la tarjeta encuentran a quien deben', async () => {
    const w = await world();
    const query = new CrmSegmentQueryService(store_prisma, none);
    const [ana, beto, blocked] = [await holder(w, 'Ana', 6), await holder(w, 'Beto', 0), await holder(w, 'Bloqueada', 6)];
    await prisma.loyalty_accounts.update({ where: { id: blocked.account_id }, data: { status: 'blocked' } });
    const plain = await customer(w, 'Sin tarjeta');
    await buy(w, ana, from(-2 * DAY));
    await prisma.loyalty_rewards.create({
      data: {
        organization_id, account_id: beto.account_id, program_version_id: w.version_id, cycle_no: 1, source: 'cycle',
        earned_store_id: w.store_id, reward_type: 'fixed', reward_value: 5_000, expires_at: from(DAY),
      },
    });
    const found = async (field: string, cmp: string, value: unknown) =>
      inStore(w, async () => (await query.memberIds(await query.resolve(rule(field, cmp, value)))).sort((a, b) => a - b));

    expect(await found('loyalty.has_card', 'exists', true)).toEqual([ana.customer_id, beto.customer_id]);
    expect(await found('loyalty.has_card', 'exists', false)).toEqual([blocked.customer_id, plain]);
    expect(await found('loyalty.missing', 'eq', 1)).toEqual([ana.customer_id]);
    expect(await found('loyalty.missing', 'gte', 2)).toEqual([beto.customer_id]);
    expect(await found('loyalty.reward', 'exists', true)).toEqual([beto.customer_id]);
    expect(await found('loyalty.last_visit_days', 'within_days', 7)).toEqual([ana.customer_id]);
    // Beto nunca ha comprado: cuenta desde que abrió la tarjeta.
    expect(await found('loyalty.last_visit_days', 'older_than_days', 30)).toEqual([beto.customer_id]);

    await prisma.loyalty_rewards.updateMany({ where: { account_id: beto.account_id }, data: { expires_at: from(-HOUR) } });
    expect(await found('loyalty.reward', 'exists', true)).toEqual([]);
  });

  it('por SMS a los segmentos de la tarjeta: ni quien se dio de baja ni quien ya recibió lo de la semana', async () => {
    const w = await world();
    await prisma.store_loyalty_settings.update({ where: { store_id: w.store_id }, data: { notices_per_week: 1 } });
    await holder(w, 'Ana');
    await holder(w, 'Baja', 0, { sms_consent: 'opted_out' });
    const tired = await holder(w, 'Cansada');
    const other = await raw.crm_campaigns.create({
      data: { store_id: w.store_id, name: 'Anterior', channel: 'sms', status: 'sent', loyalty_program_id: w.program_id },
    });
    const chat = await raw.crm_conversations.create({
      data: { store_id: w.store_id, customer_id: tired.customer_id, channel: 'sms', contact_address: `sms-${run}-${++next}` },
    });
    await raw.crm_messages.create({
      data: {
        store_id: w.store_id, conversation_id: chat.id, campaign_id: other.id, direction: 'outbound', channel: 'sms',
        status: 'sent', provider: 'sns_sms', sent_at: new Date(),
      },
    });
    const dto = { channel: 'sms' as const, body: 'Tu premio te espera' };
    const everyone = await segment(w);
    const limited = await inStore(w, () => campaigns.estimate({ ...dto, segment_ids: [everyone] }));
    expect(limited).toMatchObject({ recipients: 1, excluded_no_consent: 1, excluded_limit: 1 });
    expect(limited).not.toHaveProperty('notices_off');
    // Con 0 avisos por semana nadie los recibe, y el motivo es ese.
    await prisma.store_loyalty_settings.update({ where: { store_id: w.store_id }, data: { notices_per_week: 0 } });
    expect(await inStore(w, () => campaigns.estimate({ ...dto, segment_ids: [everyone] }))).toMatchObject({
      recipients: 0, excluded_limit: 2, notices_off: true,
    });
    // Un envío que no pregunta por la tarjeta no mira ese límite: como siempre.
    const plain = await segment(w, rule('orders_count', 'gte', 0));
    const usual = await inStore(w, () => campaigns.estimate({ ...dto, segment_ids: [plain] }));
    expect(usual).toMatchObject({ recipients: 2, excluded_no_consent: 1 });
    expect(usual).not.toHaveProperty('excluded_limit');
  });
});
