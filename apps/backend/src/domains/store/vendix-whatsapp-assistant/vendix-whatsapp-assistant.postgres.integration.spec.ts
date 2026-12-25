import { SalesAnalyticsService } from '../analytics/services/sales-analytics.service';
import { InventoryAnalyticsService } from '../analytics/services/inventory-analytics.service';
import { SessionsService } from '../cash-registers/sessions/sessions.service';
import { GlobalPrismaService } from '../../../prisma/services/global-prisma.service';
import { StorePrismaService } from '../../../prisma/services/store-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../../../testing/destructive-e2e.guard';
import { VendixWhatsappAccessService } from '../../../vendix-whatsapp/assistant/vendix-whatsapp-access.service';
import { VendixWhatsappAssistantJob } from '../../../vendix-whatsapp/assistant/vendix-whatsapp-assistant.queue';
import { VendixWhatsappConfigService } from '../../../vendix-whatsapp/config/vendix-whatsapp-config.service';
import { VendixWhatsappInboundService } from '../../../vendix-whatsapp/inbound/vendix-whatsapp-inbound.service';
import { AssistantInput } from '../../../vendix-whatsapp/inbound/vendix-whatsapp-inbound.types';
import { VendixWhatsappStoresService } from '../../../vendix-whatsapp/stores/vendix-whatsapp-stores.service';
import {
  ASSISTANT_QUESTIONS_PER_HOUR,
  VENDIX_WHATSAPP_SETTINGS_KEY,
} from '../../../vendix-whatsapp/vendix-whatsapp.constants';
import { CHOICE } from './assistant-commands';
import { FixedQueriesService } from './fixed-queries.service';
import { VendixWhatsappAssistantService } from './vendix-whatsapp-assistant.service';

/**
 * QUI-1380, entrega 2 (S16 a S19) contra Postgres real: lo que un doble no
 * prueba, que las cifras sean de la tienda elegida y que un permiso quitado
 * corte en el mensaje siguiente. Ni Meta ni la IA se llaman.
 *
 * Corre SOLO con `VENDIX_DESTRUCTIVE_E2E=1` contra una base desechable.
 */
describeDestructiveE2E('Preguntas por WhatsApp contra Postgres real', () => {
  jest.setTimeout(60_000);

  const prisma = new GlobalPrismaService();
  const scoped = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const PERMISSIONS = [
    'store:analytics:read',
    'store:cash_registers:read',
    'store:payment_requests:read',
    'store:orders:read',
  ];

  const encryption = { isEnabled: true, encrypt: (value: string) => value, decrypt: (value: string) => value };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const cache = { get: async () => undefined, set: async () => undefined };
  const reply = jest.fn();
  const askReadOnly = jest.fn();
  const sender = { reply };
  const jobs: VendixWhatsappAssistantJob[] = [];

  const config = new VendixWhatsappConfigService(prisma, encryption as never, audit as never);
  const access = new VendixWhatsappAccessService(prisma, config);
  const usage = { view: async () => ({}), period: () => '2026-12-01' };
  const stores = new VendixWhatsappStoresService(prisma, config, usage as never, audit as never);
  const queries = new FixedQueriesService(
    scoped,
    prisma,
    new SalesAnalyticsService(scoped, cache as never),
    new InventoryAnalyticsService(scoped, {} as never),
    new SessionsService(scoped, {} as never, {} as never, {} as never, {} as never),
    { getStoreCurrency: async () => 'COP' } as never,
  );
  const assistant = new VendixWhatsappAssistantService(
    prisma,
    access,
    sender as never,
    {} as never,
    queries,
    { askReadOnly } as never,
    { get: () => ({ readOnly: true }) } as never,
    {} as never,
    {} as never,
  );
  const inbound = new VendixWhatsappInboundService(
    prisma,
    {
      findBySender: async ({ phone }: { phone: string }) =>
        prisma.platform_whatsapp_links.findFirst({ where: { phone, status: 'active' } }),
    } as never,
    sender as never,
    {} as never,
    usage as never,
    access,
    { enqueue: async (job: VendixWhatsappAssistantJob) => void jobs.push(job) } as never,
  );

  let org: number;
  let admin: number;
  let norte: number;
  let sur: number;
  let laura: number;
  let phone: string;
  let sequence = 0;

  async function createStore(name: string) {
    const { id } = await db.stores.create({
      data: {
        name,
        slug: `wa3-${++sequence}-${run}`,
        organization_id: org,
        industries: ['retail'],
        timezone: 'America/Bogota',
      },
      select: { id: true },
    });
    await stores.setEnabled(id, true, 0);
    await stores.setAssistant(id, true, 0);
    return id;
  }

  async function createPerson(store_ids: number[], role_id = admin) {
    const id = ++sequence;
    const user = await db.users.create({
      data: {
        username: `wa3-${id}-${run}`,
        email: `wa3-${id}-${run}@example.com`,
        password: 'x',
        first_name: 'Laura',
        last_name: 'Prueba',
        organization_id: org,
        state: 'active',
      },
      select: { id: true },
    });
    for (const store_id of store_ids) {
      await db.store_users.create({ data: { store_id, user_id: user.id } });
      await db.user_roles.create({ data: { store_id, user_id: user.id, role_id } });
    }
    const number = `+57301${String(run).slice(-4)}${String(id).padStart(3, '0')}`;
    await db.platform_whatsapp_links.create({ data: { user_id: user.id, phone: number } });
    return { user_id: user.id, phone: number };
  }

  const sell = (store_id: number, grand_total: number, over: object = {}) =>
    db.orders.create({
      data: {
        store_id,
        order_number: `W3${++sequence}`,
        grand_total,
        subtotal_amount: grand_total,
        state: 'finished',
        channel: 'pos',
        ...over,
      } as never,
    });

  /** El mensaje entra por el canal y, si pasa, lo responde el asistente. */
  async function send(input: AssistantInput, from = phone) {
    jobs.length = 0;
    reply.mockClear();
    await inbound.process(
      {
        type: 'message',
        message_id: `wamid.w3.${run}.${++sequence}`,
        from: { phone: from, meta_user_id: null },
        intent: { kind: 'other' },
        input,
      },
      false,
    );
    for (const job of [...jobs]) await assistant.handle(job);
    return reply.mock.calls.at(-1)?.[0];
  }
  const say = (text: string, from?: string) => send({ type: 'text', text }, from);
  const tap = (id: string) => send({ type: 'choice', id });

  beforeAll(async () => {
    assertDisposableDatabase();
    org = (
      await db.organizations.create({
        data: { name: `WA3 ${run}`, slug: `wa3-${run}`, email: `wa3-${run}@example.com`, state: 'active' } as never,
        select: { id: true },
      })
    ).id;
    await db.currencies.upsert({
      where: { code: 'COP' },
      create: { code: 'COP', name: 'Peso colombiano', symbol: '$', decimal_places: 0 },
      update: { symbol: '$', decimal_places: 0 },
    });
    await config.update(
      {
        app_secret: 'secreto',
        verify_token: 'token',
        access_token: 'acceso',
        waba_id: '22222',
        phone_number_id: `3${run}`,
        display_phone_number: '+573000000000',
      },
      null,
    );
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    askReadOnly.mockResolvedValue({ reply: 'Respuesta de Vex', out_of_scope: false });
    await config.update({ enabled: true, assistant_enabled: true }, null);
    // Un rol «admin» propio por caso: quitarle permisos no toca a los demás.
    org = (
      await db.organizations.create({
        data: {
          name: `WA3 ${run} ${++sequence}`,
          slug: `wa3-${run}-${sequence}`,
          email: `wa3-${run}-${sequence}@example.com`,
          state: 'active',
        } as never,
        select: { id: true },
      })
    ).id;
    admin = (await db.roles.create({ data: { name: 'admin', organization_id: org } as never, select: { id: true } })).id;
    for (const name of PERMISSIONS) {
      const permission = await db.permissions.upsert({
        where: { name },
        create: { name, path: `/${name}`, method: 'GET', status: 'active' } as never,
        update: { status: 'active' },
        select: { id: true },
      });
      await db.role_permissions.create({ data: { role_id: admin, permission_id: permission.id } });
    }
    norte = await createStore('Tienda Norte');
    sur = await createStore('Tienda Sur');
    ({ user_id: laura, phone } = await createPerson([norte, sur]));
  });

  afterAll(async () => {
    await db.platform_settings.deleteMany({ where: { key: VENDIX_WHATSAPP_SETTINGS_KEY } });
    await db.$disconnect();
    await scoped.$disconnect();
  });

  it('cada tienda responde con lo suyo y el cambio de tienda queda guardado (S17, S18)', async () => {
    await sell(norte, 150_000);
    // Con IVA: el ingreso y el impuesto van por separado.
    await sell(norte, 59_500, { subtotal_amount: 50_000, tax_amount: 9_500 });
    await sell(norte, 999_000, { state: 'cancelled' });
    await sell(sur, 7_000);

    expect((await say('¿Cuánto vendí hoy?')).body).toBe('¿Qué tienda quieres consultar?');
    expect((await tap(CHOICE.store(norte))).body).toBe('Ahora consultas *Tienda Norte*.');
    const sales = await say('¿Cuánto vendí hoy?');
    expect(sales.body).toMatch(/^\*Tienda Norte\*\nVentas de hoy, \d{2}\/\d{2}\/\d{4} a las \d{2}:\d{2}/);
    expect(sales.body).toContain('Ventas sin impuestos: $200.000\nImpuestos cobrados: $9.500\nNúmero de ventas: 2');

    await say('tienda sur');
    expect((await say('¿Cuánto vendí hoy?')).body).toContain('Ventas sin impuestos: $7.000');
    expect(askReadOnly).not.toHaveBeenCalled();
  });

  it('productos, cajas, pagos y pedidos de esa tienda y de ninguna otra (S18)', async () => {
    await db.platform_whatsapp_links.updateMany({ where: { user_id: laura }, data: { active_store_id: norte } });
    for (const store_id of [norte, sur]) {
      const label = store_id === norte ? 'Norte' : 'Sur';
      for (let i = 0; i < 11; i++) {
        await db.products.create({
          data: { store_id, name: `Café ${label} ${i}`, slug: `cafe-${label}-${i}`, base_price: 1, min_stock_level: 3, track_inventory: true, state: 'active' } as never,
        });
      }
      const register = await db.cash_registers.create({ data: { store_id, name: `Caja ${label}`, code: `C${label}` } });
      await db.cash_register_sessions.create({
        data: { store_id, cash_register_id: register.id, opened_by: laura, opening_amount: 0 },
      });
      await db.payment_requests.create({
        data: {
          store_id,
          public_token_hash: `${run}-${++sequence}`,
          purpose: 'other',
          amount: store_id === norte ? 45_000 : 1_000,
          description: 'Pedido de Ana Gómez',
          status: 'awaiting_confirmation',
        },
      });
      await sell(store_id, store_id === norte ? 80_000 : 2_000, { channel: 'ecommerce', state: 'pending_payment' });
      await sell(store_id, 3_333, { channel: 'pos' });
    }

    const stock = (await say('¿Qué se está acabando?')).body;
    expect(stock.match(/• Café Norte/g)).toHaveLength(10);
    expect(stock).toContain('Son 11 en total.');
    const cash = (await say('cajas abiertas')).body;
    expect(cash).toContain('• Caja Norte, desde');
    const payments = (await say('pagos por confirmar')).body;
    expect(payments).toContain('• $45.000, del');
    // El nombre del cliente se queda en Vendix.
    expect(payments).not.toContain('Ana');
    const orders = (await say('pedidos nuevos')).body;
    expect(orders).toContain('$80.000');
    expect(orders).not.toContain('$3.333');
    for (const body of [stock, cash, payments, orders]) expect(body).not.toMatch(/Sur|\$1\.000|\$2\.000/);
  });

  it('un permiso quitado corta en el mensaje siguiente (S16)', async () => {
    await say('tienda norte');
    expect((await say('¿Cuánto vendí hoy?')).body).toContain('Ventas sin impuestos:');
    await db.role_permissions.deleteMany({
      where: { role_id: admin, permissions: { name: 'store:analytics:read' } },
    });
    const denied = await say('¿Cuánto vendí hoy?');
    expect(denied.body).toBe('No tienes permiso para ver «Ventas de hoy» en *Tienda Norte*.');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['pierde el rol en la tienda', () => db.user_roles.deleteMany({ where: { user_id: laura, store_id: norte } })],
    ['deja de estar en la tienda', () => db.store_users.deleteMany({ where: { user_id: laura, store_id: norte } })],
    ['la tienda se cierra', () => db.stores.update({ where: { id: norte }, data: { is_active: false } })],
    ['la tienda apaga las consultas', () => stores.setAssistant(norte, false, 0)],
    ['Vendix apaga la tienda', () => stores.updateByVendix(norte, { blocked: true }, null)],
  ])('si %s debe elegir otra y no ve esa', async (_case, lose) => {
    await say('tienda norte');
    await lose();
    const asked = await say('¿Cuánto vendí hoy?');
    expect(asked.body).toBe('Ya no puedes consultar la tienda que tenías. Elige otra.');
    expect(asked.interactive.rows.map((row: { id: string }) => row.id)).toEqual([CHOICE.store(sur)]);
    // Ni con el botón viejo.
    expect((await tap(CHOICE.store(norte))).body).toBe('Ya no puedes consultar esa tienda. Elige otra.');
  });

  it.each<[string, () => Promise<unknown>]>([
    ['usuario dado de baja', () => db.users.update({ where: { id: laura }, data: { state: 'inactive' } })],
    ['cuenta bloqueada', () => db.users.update({ where: { id: laura }, data: { locked_until: new Date(Date.now() + 3_600_000) } })],
    ['interruptor general apagado', () => config.update({ assistant_enabled: false }, null)],
    ['canal apagado', () => config.update({ enabled: false }, null)],
  ])('sin acceso (%s) no hay ninguna respuesta del negocio', async (_case, lose) => {
    await say('tienda norte');
    await lose();
    await say('¿Cuánto vendí hoy?');
    expect(jobs).toEqual([]);
    // Recibe la guía de siempre, no un dato.
    expect(reply.mock.calls.at(-1)?.[0].kind).toBe('help');
  });

  it('solo preguntan dueños y administradores', async () => {
    const cashier = await db.roles.create({ data: { name: `cajero_${sequence}`, organization_id: org } as never });
    for (const name of PERMISSIONS) {
      const { id } = await db.permissions.findUniqueOrThrow({ where: { name } });
      await db.role_permissions.create({ data: { role_id: cashier.id, permission_id: id } });
    }
    const other = await createPerson([norte], cashier.id);
    await say('¿Cuánto vendí hoy?', other.phone);
    expect(jobs).toEqual([]);
    expect(reply.mock.calls.at(-1)?.[0].kind).toBe('help');
  });

  it('las consultas nacen apagadas y no se encienden sin el canal', async () => {
    const { id } = await db.stores.create({
      data: { name: 'Tienda Nueva', slug: `wa3-nueva-${run}`, organization_id: org, industries: ['retail'] },
      select: { id: true },
    });
    expect(await stores.state(id)).toMatchObject({ enabled: false, assistant_enabled: false });
    await expect(stores.setAssistant(id, true, 0)).rejects.toMatchObject({ errorCode: 'VENDIX_WHATSAPP_UNAVAILABLE' });
  });

  it('muchas preguntas en una hora: avisa una vez y deja de gastar', async () => {
    await say('tienda norte');
    const { sender_key } = await db.platform_whatsapp_messages.findFirstOrThrow({
      where: { kind: 'in:ask' },
      orderBy: { id: 'desc' },
    });
    await db.platform_whatsapp_messages.createMany({
      data: Array.from({ length: ASSISTANT_QUESTIONS_PER_HOUR }, () => ({
        direction: 'inbound' as const,
        provider_message_id: `wamid.w3.fill.${run}.${++sequence}`,
        sender_key,
        kind: 'in:ask',
        status: 'received' as const,
      })),
    });
    expect((await say('¿Cuánto vendí ayer?')).kind).toBe('ask_limit');
    expect(await say('¿Cuánto vendí ayer?')).toBeUndefined();
    expect(askReadOnly).not.toHaveBeenCalled();
  });

  it('el texto de la pregunta no queda en el registro de mensajes', async () => {
    await say('tienda norte');
    await say('¿Cuánto vendí ayer con la palabra zanahoria?');
    expect(askReadOnly).toHaveBeenCalledTimes(1);
    const rows = await db.platform_whatsapp_messages.findMany({ where: { kind: 'in:ask' } });
    expect(JSON.stringify(rows)).not.toContain('zanahoria');
  });
});
