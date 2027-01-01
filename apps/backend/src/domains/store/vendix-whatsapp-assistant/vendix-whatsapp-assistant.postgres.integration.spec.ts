import { createOrdersTools } from '../../../ai-engine/tools/domains/orders.tools';
import { AIToolRegistry } from '../../../ai-engine/tools/ai-tool-registry';
import { RequestContextService } from '../../../common/context/request-context.service';
import { SalesAnalyticsService } from '../analytics/services/sales-analytics.service';
import { InventoryAnalyticsService } from '../analytics/services/inventory-analytics.service';
import { CostingMethodResolverService } from '../inventory/shared/services/costing-method-resolver.service';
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
import { SellableStockAllocator } from '../inventory/shared/services/sellable-stock-allocator.service';
import { StockValidatorService } from '../inventory/shared/services/stock-validator.service';
import { OrdersService } from '../orders/orders.service';
import { CashPaymentProcessor } from '../payments/processors/cash/cash.processor';
import { PaymentGatewayService } from '../payments/services/payment-gateway.service';
import { PaymentValidatorService } from '../payments/services/payment-validator.service';
import { PaymentRequestsService } from '../payment-requests/payment-requests.service';
import { LateWithholdingService } from '../withholding-tax/late-withholding.service';
import { ApprovalReply, VendixWhatsappApprovalsService } from './approvals.service';
import { changeAmount } from './approval-changes';
import { changeDetails } from './approval-details';
import { CHOICE } from './assistant-commands';
import { FixedQueriesService } from './fixed-queries.service';
import { VendixWhatsappAssistantService } from './vendix-whatsapp-assistant.service';

/**
 * QUI-1380, entregas 2 y 3 (S16 a S24) contra Postgres real: lo que un doble
 * no prueba, que las cifras sean de la tienda elegida, que un permiso quitado
 * corte en el mensaje siguiente y que un cambio se aplique una sola vez. Ni
 * Meta ni la IA se llaman.
 *
 * Corre SOLO con `VENDIX_DESTRUCTIVE_E2E=1` contra una base desechable.
 */
describeDestructiveE2E('Preguntas por WhatsApp contra Postgres real', () => {
  jest.setTimeout(60_000);

  const prisma = new GlobalPrismaService();
  const scoped = new StorePrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  let sequence = 0;
  const PERMISSIONS = [
    'store:analytics:read',
    'store:cash_registers:read',
    'store:payment_requests:read',
    'store:orders:read',
    'store:payment_requests:manage',
    'store:products:update',
    'store:expenses:create',
    'store:orders:create',
    'store:orders:update',
    'store:quotations:convert',
    'store:payments:validate',
  ];

  const encryption = { isEnabled: true, encrypt: (value: string) => value, decrypt: (value: string) => value };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const cache = { get: async () => undefined, set: async () => undefined };
  const reply = jest.fn();
  const askFromChannel = jest.fn();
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
    new InventoryAnalyticsService(scoped, {} as never, new CostingMethodResolverService(prisma)),
    new SessionsService(scoped, {} as never, {} as never, {} as never, {} as never),
    { getStoreCurrency: async () => 'COP' } as never,
  );
  // El registro de herramientas es el de Vendix; la llave de un solo uso, un doble.
  const tokens = new Set<string>();
  const confirmations = {
    issue: async () => {
      const token = `token-${++sequence}`;
      tokens.add(token);
      return token;
    },
    redeem: async (token: string) => (tokens.delete(token) ? 'ok' : 'missing'),
  };
  const tools = new AIToolRegistry(confirmations as never);
  const paid = jest.fn();
  tools.register({
    name: 'update_product',
    domain: 'products',
    description: 'x',
    requiredPermissions: ['store:products:update'],
    requiresConfirmation: true,
    parameters: { type: 'object', properties: { product_id: { type: 'number' }, name: { type: 'string' } } },
    preview: async ({ product_id, name }: any) => {
      const product = await scoped.products.findFirst({ where: { id: product_id } });
      return product
        ? { status: 'ok', target: product.name, changes: [{ field: 'name', label: 'Nombre', from: product.name, to: name }] }
        : { status: 'error', target: 'Producto', changes: [], message: 'El producto no existe.' };
    },
    handler: async ({ product_id, name }: any) => {
      await scoped.products.updateMany({ where: { id: product_id }, data: { name, description: `${name}+` } });
      paid('producto');
      return JSON.stringify({ success: true, summary: 'Cambié el nombre.' });
    },
  } as never);
  tools.register({
    name: 'create_expense',
    domain: 'expenses',
    description: 'x',
    requiredPermissions: ['store:expenses:create'],
    requiresConfirmation: true,
    parameters: { type: 'object', properties: { amount: { type: 'number' } } },
    preview: async ({ amount }: any) => ({
      status: 'ok',
      target: 'Gasto de aseo',
      changes: [{ field: 'amount', label: 'Monto', from: null, to: amount }],
    }),
    handler: async ({ amount }: any) => {
      paid(amount, RequestContextService.getStoreId(), RequestContextService.getUserId());
      return JSON.stringify({ success: true, summary: 'Registré el gasto.' });
    },
  } as never);
  tools.register({
    name: 'collect_receivable',
    domain: 'receivables-payables',
    description: 'x',
    requiredPermissions: ['store:expenses:create'],
    requiresConfirmation: true,
    parameters: {
      type: 'object',
      properties: { receivable_id: { type: 'number' }, amount: { type: 'number' }, payment_method: { type: 'string' } },
    },
    preview: async ({ amount }: any) => ({
      status: 'ok',
      target: 'Abonar a Juan',
      changes: [{ field: 'amount', label: 'Abono', from: null, to: amount }],
    }),
    handler: async ({ amount, payment_method }: any) => {
      paid(amount, payment_method);
      return JSON.stringify({ success: true, summary: 'Registré el abono.' });
    },
  } as never);
  tools.register({
    name: 'pay_order',
    domain: 'orders',
    description: 'x',
    requiredPermissions: ['store:expenses:create'],
    requiresConfirmation: true,
    parameters: {
      type: 'object',
      properties: { order_id: { type: 'number' }, store_payment_method_id: { type: 'number' } },
    },
    preview: async () => ({
      status: 'ok',
      target: 'Cobrar una orden',
      changes: [{ field: 'saldo', label: 'Saldo', from: 30_000, to: 0 }],
    }),
    handler: async () => {
      paid('orden');
      return JSON.stringify({ success: true, summary: 'Cobré la orden.' });
    },
  } as never);
  tools.register({
    name: 'cancel_order',
    domain: 'orders',
    description: 'x',
    requiredPermissions: ['store:expenses:create'],
    requiresConfirmation: true,
    parameters: { type: 'object', properties: { order_id: { type: 'number' }, reason: { type: 'string' } } },
    // Como la real: su aviso sale de `total_paid`.
    preview: async ({ order_id }: any) => {
      const order = await scoped.orders.findFirst({ where: { id: order_id } });
      return {
        status: 'ok',
        target: `Cancelar orden ${order.order_number}`,
        changes: [],
        message: `La orden ya tiene ${Number(order.total_paid)} pagados.`,
      };
    },
    handler: async () => {
      paid('cancelada');
      return JSON.stringify({ success: true, summary: 'Cancelé la orden.' });
    },
  } as never);
  tools.register({
    name: 'approve_receive_purchase_order',
    domain: 'purchasing',
    description: 'x',
    requiredPermissions: ['store:expenses:create'],
    requiresConfirmation: true,
    parameters: {
      type: 'object',
      properties: { purchase_order_id: { type: 'number' }, action: { type: 'string' }, items: { type: 'array' } },
    },
    preview: async () => ({
      status: 'ok',
      target: 'Compra',
      changes: [{ field: 'reception', label: 'Recepción', from: null, to: 'Café: 2u' }],
    }),
    // Como la real cuando la mercancía se rechaza: la aprobación ya quedó.
    handler: async ({ purchase_order_id }: any) => {
      await db.purchase_orders.update({ where: { id: purchase_order_id }, data: { status: 'approved' } });
      return JSON.stringify({ error: 'Falta la variante.', next_step: 'x', code: 'PO_VARIANT_001' });
    },
  } as never);
  // Crear y editar una orden: herramientas y servicio reales, sin avisos ni horario de la tienda.
  const stockValidator = new StockValidatorService(scoped, {} as never, new SellableStockAllocator(scoped));
  const orders: OrdersService = Object.assign(Object.create(OrdersService.prototype), {
    prisma: scoped,
    logger: { log: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
    eventEmitter: { emit: jest.fn() },
    settingsService: { getStoreCurrency: async () => 'COP', getSettings: async () => ({}) },
    scheduleValidationService: { validateOrThrow: async () => undefined },
    orderFlowService: { assertNoCreditAbono: async () => undefined },
    stockLevelManager: { releaseReservationsByReference: async () => undefined },
    stockValidator,
  });
  tools.registerMany(
    createOrdersTools({ ordersService: orders, stockValidatorService: stockValidator } as never).filter(({ name }) =>
      ['create_order', 'manage_order_items'].includes(name),
    ),
  );
  // Busca y suma las retenciones de verdad; solo la tarifa de la DIAN es un doble.
  const withholding = new LateWithholdingService(
    scoped,
    {
      resolvePracticed: async () => ({
        lines: [{ concept_id: 3, amount: 25_000 }],
        uvt_value_used: 1,
        counterparty_type: null,
      }),
    } as never,
    {} as never,
    {} as never,
  );
  tools.register({
    name: 'convert_quotation_to_order',
    domain: 'quotations',
    description: 'x',
    requiredPermissions: ['store:quotations:convert'],
    requiresConfirmation: true,
    parameters: { type: 'object', properties: { quotation_id: { type: 'number' } } },
    preview: async () => ({ status: 'warning', target: 'Convertir cotización COT-1 en orden', changes: [] }),
    handler: async ({ quotation_id }: any) => {
      const order = await sell(RequestContextService.getStoreId()!, 107_100);
      await db.quotations.update({ where: { id: quotation_id }, data: { converted_order_id: order.id } });
      return JSON.stringify({ resumen: 'Cotización COT-1 convertida en orden.' });
    },
  } as never);
  tools.register({
    name: 'pay_payable',
    domain: 'receivables-payables',
    description: 'x',
    requiredPermissions: ['store:expenses:create'],
    requiresConfirmation: true,
    parameters: {
      type: 'object',
      properties: { payable_id: { type: 'number' }, amount: { type: 'number' }, payment_method: { type: 'string' } },
    },
    preview: async ({ amount }: any) => ({
      status: 'warning',
      target: 'Pagar a Proveedor',
      changes: [{ field: 'balance', label: 'Saldo', from: amount, to: 0 }],
    }),
    handler: async () => JSON.stringify({ resumen: 'Pago registrado.', resultado: { withholding_amount: 25_000 } }),
  } as never);
  const assertVexAccess = jest.fn();
  const canUseModule = jest.fn();
  const moneyEvents = { emit: jest.fn() };
  // La consulta de pagos tiene su propia prueba contra Postgres: aquí solo importa quién puede aplicarla.
  const checked = { get: jest.fn(), apply: jest.fn() };
  const approvals = new VendixWhatsappApprovalsService(
    prisma,
    scoped,
    access,
    tools,
    confirmations as never,
    { assertVexAccess } as never,
    { recordApplied: jest.fn(), recordAppliedNarration: jest.fn() } as never,
    new PaymentRequestsService(
      scoped,
      moneyEvents as never,
      {} as never,
      {} as never,
      {} as never,
      { success: (data: unknown) => data } as never,
      { get: () => ({ assertSessionForSales: async () => undefined }) } as never,
    ),
    queries,
    { canUseModule, consumeAIQuota: jest.fn() } as never,
    { isEnforce: () => true } as never,
    orders,
    withholding,
    checked as never,
  );
  const assistant = new VendixWhatsappAssistantService(
    prisma,
    access,
    sender as never,
    {} as never,
    queries,
    { askFromChannel } as never,
    tools,
    {} as never,
    {} as never,
    approvals,
  );
  const inbound = new VendixWhatsappInboundService(
    prisma,
    {
      findBySender: async ({ phone }: { phone: string }) =>
        prisma.platform_whatsapp_links.findFirst({ where: { phone, status: 'active' } }),
      cancelByPhone: async () => false,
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
    // Los avisos siguen apagados: «Vex por WhatsApp» basta solo.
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
    askFromChannel.mockResolvedValue({ reply: 'Respuesta de Vex', out_of_scope: false, proposal: null });
    canUseModule.mockResolvedValue({ allowed: true, mode: 'allow' });
    await config.update({ enabled: true, assistant_enabled: true, approvals_enabled: true }, null);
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
    expect(askFromChannel).not.toHaveBeenCalled();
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

  it('las consultas nacen apagadas y no se encienden si Vendix no las ofrece', async () => {
    const { id } = await db.stores.create({
      data: { name: 'Tienda Nueva', slug: `wa3-nueva-${run}`, organization_id: org, industries: ['retail'] },
      select: { id: true },
    });
    expect(await stores.state(id)).toMatchObject({ enabled: false, assistant_enabled: false });
    await config.update({ assistant_enabled: false }, null);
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
    expect(askFromChannel).not.toHaveBeenCalled();
  });

  it('el texto de la pregunta no queda en el registro de mensajes', async () => {
    await say('tienda norte');
    await say('¿Cuánto vendí ayer con la palabra zanahoria?');
    expect(askFromChannel).toHaveBeenCalledTimes(1);
    const rows = await db.platform_whatsapp_messages.findMany({ where: { kind: 'in:ask' } });
    expect(JSON.stringify(rows)).not.toContain('zanahoria');
  });

  describe('aprobar cambios (S21 a S24)', () => {
    const LATE = 11 * 60_000;
    let product: number;

    const pesos = (value: number) => `$${value.toLocaleString('es-CO')}`;
    const vexProposes = (tool: string, args: Record<string, unknown>, others = 0) =>
      askFromChannel.mockResolvedValue({
        reply: '',
        out_of_scope: false,
        conversation_id: null,
        proposal: { tool, arguments: args, others },
      });
    const last = () => db.platform_whatsapp_approvals.findFirstOrThrow({ where: { user_id: laura }, orderBy: { id: 'desc' } });
    const name = async () => (await db.products.findUniqueOrThrow({ where: { id: product } })).name;
    const button = (sent: any, title: string): string =>
      sent.interactive.buttons.find((option: { title: string }) => option.title === title).id;
    const rename = async (to = 'Café 500 g') => {
      vexProposes('update_product', { product_id: product, name: to });
      return say('cambia el nombre del café');
    };
    const spend = async (amount = 150_000) => {
      vexProposes('create_expense', { amount });
      return tap(button(await say('registra un gasto de aseo'), 'Aprobar'));
    };

    beforeEach(async () => {
      assertVexAccess.mockResolvedValue(undefined);
      await stores.setApprovals(norte, true, 0);
      await stores.setApprovals(sur, true, 0);
      product = (
        await db.products.create({
          data: { store_id: norte, name: 'Café', slug: `cafe-${++sequence}`, base_price: 1, state: 'active' } as never,
          select: { id: true },
        })
      ).id;
      await say('tienda norte');
    });

    it('muestra el resumen, aplica al tocar «Aprobar» y deja quién aprobó qué (S21, S24)', async () => {
      const asked = await rename();
      expect(asked.body).toBe('*Tienda Norte*\nCafé\n• Nombre: Café → Café 500 g\n¿Lo aprobamos? Tienes 10 minutos.');
      expect(await name()).toBe('Café');
      expect((await tap(button(asked, 'Aprobar'))).body).toBe('✅ Cambié el nombre.');
      expect(await name()).toBe('Café 500 g');
      expect(await last()).toMatchObject({
        user_id: laura,
        store_id: norte,
        action: 'update_product',
        summary: asked.body,
        status: 'applied',
        result: '✅ Cambié el nombre.',
        approved_at: expect.any(Date),
        finished_at: expect.any(Date),
      });
      // Un segundo toque, más tarde, no lo repite.
      expect((await tap(button(asked, 'Aprobar'))).body).toBe('Ese cambio ya se aplicó.');
      expect(paid).toHaveBeenCalledTimes(1);
    });

    it('dos toques a la vez aplican una sola vez (S24)', async () => {
      await rename();
      const { id, link_id } = await last();
      const who = { link_id: link_id as number, user_id: laura };
      const replies = await Promise.all(Array.from({ length: 6 }, () => approvals.approve(who, id)));
      expect(paid).toHaveBeenCalledTimes(1);
      expect(replies.filter(({ body }: ApprovalReply) => body.startsWith('✅'))).toHaveLength(1);
    });

    it('dos veces el valor a la vez paga una sola vez', async () => {
      await spend();
      const row = await last();
      const who = { link_id: row.link_id as number, user_id: laura };
      await Promise.all(Array.from({ length: 6 }, () => approvals.typeAmount(who, row, '150000')));
      expect(paid).toHaveBeenCalledTimes(1);
    });

    it('el dinero exige escribir el valor (S22)', async () => {
      const second = await spend();
      expect(second.body).toBe('Mueve dinero o una factura, así que falta un paso. Escribe el valor para aprobar: *$150.000*');
      expect((await say('sí')).body).toContain('Escribe el valor');
      expect(paid).not.toHaveBeenCalled();
      expect((await say('15.000')).body).toBe('Ese no es el valor. Para aprobar, escribe *$150.000*');
      expect((await say('$150.000')).body).toBe('✅ Registré el gasto.');
      expect(paid.mock.calls).toEqual([[150_000, norte, laura]]);
    });

    it('tres valores mal escritos lo descartan', async () => {
      await spend();
      await say('1');
      await say('2');
      expect((await say('3')).body).toBe('El valor no coincide. Descarté el cambio y no se aplicó nada.');
      expect((await last()).status).toBe('cancelled');
      expect(paid).not.toHaveBeenCalled();
    });

    it('vencido no se aplica, ni con el botón ni con el valor (S23)', async () => {
      const asked = await rename();
      const late = () => db.platform_whatsapp_approvals.updateMany({
        where: { user_id: laura },
        data: { expires_at: new Date(Date.now() - LATE) },
      });
      await late();
      expect((await tap(button(asked, 'Aprobar'))).body).toBe('Ese cambio venció y no se aplicó. Pídelo otra vez.');
      await spend();
      await late();
      expect((await say('150000')).body).toBe('Ese cambio venció y no se aplicó. Pídelo otra vez.');
      expect(paid).not.toHaveBeenCalled();
      // Se dice una vez, y nunca si la persona ya preguntó otra cosa.
      askFromChannel.mockResolvedValue({ reply: 'Respuesta de Vex', out_of_scope: false, proposal: null });
      expect((await say('150000')).kind).toBe('ask:vex');
      await spend();
      await late();
      askFromChannel.mockResolvedValue({ reply: '¿De cuánto?', out_of_scope: false, proposal: null });
      await say('registra otro gasto');
      expect((await say('150000')).kind).toBe('ask:vex');
    });

    it('si propone varios cambios, avisa que solo va uno', async () => {
      vexProposes('update_product', { product_id: product, name: 'Café 500 g' }, 1);
      const asked = await say('cambia el café y el té');
      expect(asked.body).toMatch(/Tienes 10 minutos\.\n⚠ Pediste varios cambios y aquí va uno solo\. Pide los demás aparte\.$/);
      expect((await tap(button(asked, 'Aprobar'))).body).toBe('✅ Cambié el nombre.');
    });

    describe('la orden que se aprueba es la que queda guardada', () => {
      const category = async (is_inclusive: boolean) =>
        db.tax_categories.create({
          data: {
            store_id: norte,
            organization_id: org,
            name: `IVA ${++sequence}`,
            tax_type: 'iva',
            is_inclusive,
            tax_rates: { create: { store_id: norte, name: 'IVA 19%', rate: 0.19, is_inclusive } },
          } as never,
        });
      const taxed = async (base_price: number, is_inclusive: boolean, over: object = {}) => {
        const { id: tax_category_id } = await category(is_inclusive);
        return db.products.create({
          data: {
            store_id: norte,
            name: 'Lámpara',
            slug: `lampara-${++sequence}`,
            base_price,
            state: 'active',
            track_inventory: false,
            product_tax_assignments: { create: { tax_category_id, is_inclusive } },
            ...over,
          } as never,
        });
      };
      const saved = () =>
        db.orders.findFirstOrThrow({ where: { store_id: norte }, orderBy: { id: 'desc' } });

      it.each<[string, number, boolean, object, number, string, number]>([
        ['más IVA', 10_000, false, {}, 2, 'a $10.000: $23.800, con $3.800 de impuestos', 23_800],
        ['con el IVA incluido', 11_900, true, {}, 2, 'a $11.900: $23.800, con $3.800 de impuestos', 23_800],
        ['vendido por metro', 5_000, false, { price_unit_quantity: 1000 }, 2000, 'a $5.000 por cada 1.000: $11.900, con $1.900 de impuestos', 11_900],
      ])('producto %s', async (_case, price, inclusive, over, quantity, line, total) => {
        const { id } = await taxed(price, inclusive, over);
        vexProposes('create_order', { items: [{ product_id: id, product_name: 'x', quantity, unit_price: price }] });
        const asked = await say('anota ese pedido');
        expect(asked.body).toContain(`Lámpara ${line}`);
        expect(asked.body).toContain(`• Total de la orden: ${pesos(total)}`);
        const done = await tap(button(asked, 'Aprobar'));
        const order = await saved();
        expect(Number(order.grand_total)).toBe(total);
        expect(done.body).toBe(`✅ Creé la orden ${order.order_number}. Total: ${pesos(total)}.`);
      });

      it('cambiar los renglones muestra el total nuevo, con impuestos y envío', async () => {
        const { id } = await taxed(11_900, true);
        const order = await sell(norte, 19_900, { state: 'created', shipping_cost: 8_000 });
        vexProposes('manage_order_items', {
          order_id: order.id,
          items: [{ product_id: id, product_name: 'x', quantity: 3, unit_price: 11_900 }],
        });
        const asked = await say('ponle tres lámparas a esa orden');
        expect(asked.body).toContain('a $11.900: $35.700, con $5.700 de impuestos');
        expect(asked.body).toContain('• Total nuevo: $43.700, con $8.000 de envío');
        const done = await tap(button(asked, 'Aprobar'));
        expect(done.body).toBe(`✅ Cambié la orden ${order.order_number}. Total: $43.700.`);
        expect(Number((await saved()).grand_total)).toBe(43_700);
      });

      const addSoda = (order_id: number, product_id: number) => {
        vexProposes('manage_order_items', {
          order_id,
          items: [
            { product_id, product_name: 'x', quantity: 1, unit_price: 10_000 },
            { product_name: 'Gaseosa', quantity: 1, unit_price: 5_000 },
          ],
        });
        return say('agrégale una gaseosa');
      };
      const line = { product_name: 'Lámpara', quantity: 1, unit_price: 10_000, total_price: 10_000 };

      it('con descuento, propina, peso o tarifa no se ofrece, y la orden queda como estaba', async () => {
        const { id } = await taxed(10_000, false);
        for (const [what, over, item] of [
          ['descuento', { discount_amount: 1_000 }, {}],
          ['propina', { tip_amount: 1_000 }, {}],
          ['productos por peso', {}, { weight: 2.5, weight_unit: 'kg' }],
          ['productos con tarifa', {}, { applied_price_tier_name_snapshot: 'Caja', stock_units_consumed: 12 }],
        ] as [string, object, object][]) {
          const order = await sell(norte, 10_900, {
            state: 'created',
            ...over,
            order_items: { create: { product_id: id, ...line, ...item } },
          });
          const refused = await addSoda(order.id, id);
          expect(refused.body).toContain(`Esa orden tiene ${what}`);
          expect(refused.kind).toBe('approval:done');
          expect(await db.order_items.count({ where: { order_id: order.id } })).toBe(1);
        }
        expect(await db.platform_whatsapp_approvals.count({ where: { user_id: laura } })).toBe(0);
      });

      it('si le ponen un descuento después del resumen, no se aplica y dice por qué', async () => {
        const { id } = await taxed(10_000, false);
        const order = await sell(norte, 10_000, { state: 'created', order_items: { create: { product_id: id, ...line } } });
        const asked = await addSoda(order.id, id);
        expect(asked.body).toContain('• Total nuevo: $15.000');
        await db.orders.update({ where: { id: order.id }, data: { discount_amount: 1_000 } });
        expect((await tap(button(asked, 'Aprobar'))).body).toContain('No se aplicó nada. Esa orden tiene descuento');
        expect(Number((await saved()).discount_amount)).toBe(1_000);
      });

      it.each([
        [107_100, ''],
        [110_000, ' ⚠ La cotización decía $110.000.'],
      ])('convertir una cotización de %d dice qué orden quedó y su total', async (grand_total, differs) => {
        const quotation = await db.quotations.create({
          data: { store_id: norte, quotation_number: `C${++sequence}`, status: 'accepted', grand_total } as never,
        });
        vexProposes('convert_quotation_to_order', { quotation_id: quotation.id });
        const asked = await say('pasa esa cotización a pedido');
        expect(asked.body).toContain(`• Total de la cotización: ${pesos(grand_total)}`);
        const done = await tap(button(asked, 'Aprobar'));
        const { order_number } = await saved();
        expect(done.body).toBe(`✅ Convertí la cotización en la orden ${order_number}. Total: $107.100.${differs}`);
      });

      it('un renglón libre con IVA no se ofrece, y sin IVA queda como se mostró', async () => {
        const items = [{ product_name: 'Instalación', quantity: 1, unit_price: 100_000, tax_rate: 0.19 }];
        vexProposes('create_order', { items });
        const refused = await say('anota una instalación por 100.000 más IVA');
        expect(refused.body).toContain('«Instalación» no es un producto del catálogo');
        expect(refused.kind).toBe('approval:done');
        expect(await db.platform_whatsapp_approvals.count({ where: { user_id: laura } })).toBe(0);
        vexProposes('create_order', { items: [{ ...items[0], tax_rate: undefined }] });
        const asked = await say('anótala sin IVA');
        expect(asked.body).toContain('a $100.000: $100.000, sin impuestos');
        await tap(button(asked, 'Aprobar'));
        expect(Number((await saved()).grand_total)).toBe(100_000);
      });
    });

    it('si los datos cambiaron desde el resumen, no se aplica (S23)', async () => {
      const asked = await rename();
      await db.products.update({ where: { id: product }, data: { name: 'Café molido' } });
      expect((await tap(button(asked, 'Aprobar'))).body).toContain('Los datos cambiaron después del resumen');
      expect(await name()).toBe('Café molido');
      expect((await last()).status).toBe('changed');
    });

    it.each<[string, () => Promise<unknown>, string]>([
      [
        'pierde el permiso',
        () => db.role_permissions.deleteMany({ where: { role_id: admin, permissions: { name: 'store:products:update' } } }),
        'Ya no tienes permiso para ese cambio. No se aplicó nada.',
      ],
      [
        'pierde la tienda',
        () => db.user_roles.deleteMany({ where: { user_id: laura, store_id: norte } }),
        'Ya no tienes acceso a esa tienda. No se aplicó nada.',
      ],
      ['la tienda apaga los cambios', () => stores.setApprovals(norte, false, 0), 'están apagados en *Tienda Norte*'],
      ['Vendix apaga los cambios', () => config.update({ approvals_enabled: false }, null), 'están apagados en *Tienda Norte*'],
      [
        'se bloquea la suscripción',
        async () => canUseModule.mockResolvedValue({ allowed: false, mode: 'block' }),
        'La suscripción de *Tienda Norte* no permite hacer cambios ahora. No se aplicó nada.',
      ],
      [
        'se borra el producto',
        () => db.products.delete({ where: { id: product } }),
        'No se aplicó nada: El producto no existe.',
      ],
    ])('si %s antes de aprobar, no se aplica nada (S23)', async (_case, lose, expected) => {
      const asked = await rename();
      await lose();
      expect((await tap(button(asked, 'Aprobar'))).body).toContain(expected);
      expect(paid).not.toHaveBeenCalled();
    });

    it('un celular desconectado ya no aprueba lo pendiente (S23)', async () => {
      const asked = await rename();
      const { id, link_id } = await last();
      await db.platform_whatsapp_links.updateMany({ where: { user_id: laura }, data: { status: 'closed' } });
      await tap(button(asked, 'Aprobar'));
      expect(jobs).toEqual([]);
      // Ni aunque el toque ya estuviera en camino.
      const reply = await approvals.approve({ link_id: link_id as number, user_id: laura }, id);
      expect(reply.body).toBe('Este celular ya no está conectado a Vendix. No se aplicó nada.');
      expect(paid).not.toHaveBeenCalled();
    });

    it('otra persona de la misma tienda no aprueba lo que no pidió', async () => {
      const asked = await rename();
      const other = await createPerson([norte]);
      const reply = await send({ type: 'choice', id: button(asked, 'Aprobar') }, other.phone);
      expect(reply.body).toBe('Ese cambio ya no está disponible.');
      expect(paid).not.toHaveBeenCalled();
      expect((await last()).status).toBe('pending');
    });

    it('un producto de otra tienda no se puede proponer', async () => {
      await say('tienda sur');
      const refused = await rename();
      expect(refused.body).toBe('No se puede hacer ese cambio: El producto no existe.');
      expect(await db.platform_whatsapp_approvals.count({ where: { user_id: laura } })).toBe(0);
    });

    it('cambiar de tienda no cambia dónde se aplica', async () => {
      const second = await spend();
      expect(second.store_id).toBe(norte);
      await say('tienda sur');
      await say('150000');
      expect(paid.mock.calls).toEqual([[150_000, norte, laura]]);
    });

    it('pedir otro cambio deja sin efecto el anterior', async () => {
      const first = await rename('Uno');
      const second = await rename('Dos');
      expect((await tap(button(first, 'Aprobar'))).body).toBe('Ese cambio ya no está disponible y no se aplicó.');
      await tap(button(second, 'Aprobar'));
      expect(await name()).toBe('Dos');
    });

    it('el botón «Cancelar» y la palabra CANCELAR descartan el cambio y no desconectan el celular', async () => {
      const asked = await rename();
      expect((await tap(button(asked, 'Cancelar'))).body).toBe('Listo, no se aplicó nada.');
      await rename();
      await inbound.process(
        {
          type: 'message',
          message_id: `wamid.w3.${run}.${++sequence}`,
          from: { phone, meta_user_id: null },
          intent: { kind: 'cancel' },
        },
        false,
      );
      expect(reply.mock.calls.at(-1)?.[0].body).toBe('Listo, no se aplicó nada.');
      expect((await last()).status).toBe('cancelled');
      expect(await db.platform_whatsapp_links.count({ where: { user_id: laura, status: 'active' } })).toBe(1);
      expect(paid).not.toHaveBeenCalled();
    });

    const cancel = () =>
      inbound.process(
        {
          type: 'message',
          message_id: `wamid.w3.${run}.${++sequence}`,
          from: { phone, meta_user_id: null },
          intent: { kind: 'cancel' },
        },
        false,
      );

    // El cliente por tienda no tiene tipos: solo la base muestra una columna mal escrita.
    it('cada consulta del resumen existe en la base y lo que no es de la tienda no se aprueba', async () => {
      const mine = await sell(norte, 100_000);
      const theirs = await sell(sur, 100_000);
      const items = [{ product_id: 0, product_variant_id: 0, product_name: 'x', quantity: 1, unit_price: 1 }];
      const received = { purchase_order_id: 0, action: 'receive', items: [{ id: 0, quantity_received: 1 }] };
      const reception = [{ field: 'reception', label: 'Recepción', from: null, to: 'x' }];
      const context = await access.context(laura, norte);
      await RequestContextService.runIsolated(context!, async () => {
        const details = (action: string, args: Record<string, unknown>) =>
          changeDetails(action, args, { status: 'ok', target: 'x', changes: reception }, scoped, String, orders, withholding);
        expect((await details('cancel_order', { order_id: mine.id }))?.lines).toEqual([
          `Total de la orden ${mine.order_number}: 100000`,
          'Ya pagado: 0',
        ]);
        for (const [action, args] of [
          ['cancel_order', { order_id: theirs.id }],
          ['create_order', { items }],
          ['create_order', { customer_id: laura + 1_000_000, items }],
          ['create_product', { category_ids: [0] }],
          ['update_product', { brand_id: 0 }],
          ['ship_order', { shipping_method_id: 0 }],
          ['ship_order', { shipping_rate_id: 0 }],
          ['pay_order', { store_payment_method_id: 0 }],
          ['activate_promotion', { promotion_id: 0 }],
          ['convert_quotation_to_order', { quotation_id: 0 }],
          ['refund_order', { order_id: mine.id, items: [{ order_item_id: 0, quantity: 1, location_id: 0 }] }],
          ['approve_receive_purchase_order', received],
        ] as [string, Record<string, unknown>][]) {
          expect({ action, details: await details(action, args) }).toEqual({ action, details: null });
        }
        expect(
          await changeAmount(
            'approve_receive_purchase_order',
            received,
            { status: 'ok', target: 'x', changes: reception },
            scoped,
          ),
        ).toMatchObject({ value: null });
      });
    });

    it('CANCELAR con el cambio ya vencido no desconecta el celular', async () => {
      await rename();
      await db.platform_whatsapp_approvals.updateMany({
        where: { user_id: laura },
        data: { expires_at: new Date(Date.now() - 60_000) },
      });
      await cancel();
      expect(reply.mock.calls.at(-1)?.[0].body).toBe(
        'Ese cambio ya había vencido y no se aplicó nada. Este celular sigue conectado.',
      );
      expect(await db.platform_whatsapp_links.count({ where: { user_id: laura, status: 'active' } })).toBe(1);
      expect(await name()).toBe('Café');
    });

    it('con el límite de preguntas gastado todavía se aprueba y se escribe el valor', async () => {
      vexProposes('create_expense', { amount: 150_000 });
      const asked = await say('registra un gasto de aseo');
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
      await tap(button(asked, 'Aprobar'));
      expect((await say('150.000')).body).toBe('✅ Registré el gasto.');
      expect(paid).toHaveBeenCalledTimes(1);
      // Sin cambio pendiente, el mismo texto vuelve a ser una pregunta.
      expect((await say('150.000')).kind).toBe('ask_limit');
    });

    it('un abono muestra el medio y «efectivo» llega como entra a la caja', async () => {
      vexProposes('collect_receivable', { receivable_id: 1, amount: 50_000, payment_method: 'Efectivo' });
      const asked = await say('Juan me abonó 50 mil en efectivo');
      expect(asked.body).toContain('• Medio de pago: efectivo\nValor: *$50.000*');
      await tap(button(asked, 'Aprobar'));
      await say('50.000');
      expect(paid).toHaveBeenCalledWith(50_000, 'cash');
    });

    it('cancelar una orden cobrada exige escribir lo pagado, aunque su saldo guardado diga 0', async () => {
      const order = await sell(norte, 100_000, { state: 'created', currency: 'COP' });
      await db.order_items.create({
        data: { order_id: order.id, product_id: product, product_name: 'Café', quantity: 1, unit_price: 100_000, total_price: 100_000 } as never,
      });
      const system = await db.system_payment_methods.create({
        data: { name: `wa3-${++sequence}-${run}`, display_name: 'Efectivo', type: 'cash', provider: 'x' } as never,
      });
      const method = await db.store_payment_methods.create({
        data: { store_id: norte, system_payment_method_id: system.id, display_name: 'Efectivo', state: 'enabled' },
      });
      // El cobro real de Vex y del POS sobre una orden existente.
      const gateway = new PaymentGatewayService(scoped, new PaymentValidatorService(scoped), {} as never);
      gateway.registerProcessor('cash', new CashPaymentProcessor({ enabled: true } as never));
      const context = await access.context(laura, norte);
      await RequestContextService.runIsolated(context!, () =>
        gateway.processPayment({
          orderId: order.id,
          storeId: norte,
          amount: 100_000,
          currency: 'COP',
          storePaymentMethodId: method.id,
        } as never),
      );
      expect(await db.orders.findUniqueOrThrow({ where: { id: order.id } })).toMatchObject({ state: 'processing' });

      vexProposes('cancel_order', { order_id: order.id, reason: 'Se arrepintió' });
      const asked = await say('cancela esa orden');
      expect(asked.body).toContain('• Ya pagado: $100.000');
      expect(asked.body).toContain('Pagado en la orden: *$100.000*');
      expect(asked.body).not.toContain('La orden ya tiene');
      expect((await tap(button(asked, 'Aprobar'))).body).toContain('Escribe el valor para aprobar: *$100.000*');
      expect(paid).not.toHaveBeenCalled();
      expect((await say('100.000')).body).toBe('✅ Cancelé la orden.');
      expect(paid).toHaveBeenCalledTimes(1);
    });

    it('si la compra se aprueba y no se recibe, lo dice', async () => {
      const supplier = await db.suppliers.create({
        data: { organization_id: org, store_id: norte, name: 'Proveedor', code: `P${++sequence}` } as never,
      });
      const location = await db.inventory_locations.create({
        data: { organization_id: org, store_id: norte, name: 'Bodega', code: `B${++sequence}`, type: 'warehouse' } as never,
      });
      const { id } = await db.purchase_orders.create({
        data: {
          organization_id: org,
          supplier_id: supplier.id,
          location_id: location.id,
          order_number: `OC${++sequence}`,
          total_amount: 20_000,
          purchase_order_items: { create: { product_id: product, quantity_ordered: 2, unit_cost: 10_000 } },
        } as never,
      });
      const line = await db.purchase_order_items.findFirstOrThrow({ where: { purchase_order_id: id } });
      vexProposes('approve_receive_purchase_order', {
        purchase_order_id: id,
        action: 'approve_and_receive',
        items: [{ id: line.id, quantity_received: 2 }],
      });
      await tap(button(await say('aprueba y recibe esa compra'), 'Aprobar'));
      expect((await say('20.000')).body).toBe(
        'La compra quedó aprobada, pero la mercancía no se recibió. Falta la variante.',
      );
      expect((await last()).status).toBe('unknown');
    });

    it('pagar una compra con retención pendiente dice cuánto sale de verdad', async () => {
      const supplier = await db.suppliers.create({
        data: { organization_id: org, store_id: norte, name: 'Proveedor', code: `P${++sequence}` } as never,
      });
      const location = await db.inventory_locations.create({
        data: { organization_id: org, store_id: norte, name: 'Bodega', code: `B${++sequence}`, type: 'warehouse' } as never,
      });
      const purchase = await db.purchase_orders.create({
        data: {
          organization_id: org,
          supplier_id: supplier.id,
          location_id: location.id,
          order_number: `OC${++sequence}`,
          total_amount: 1_000_000,
        } as never,
      });
      const today = new Date();
      const payable = await db.accounts_payable.create({
        data: {
          organization_id: org,
          store_id: norte,
          supplier_id: supplier.id,
          source_type: 'purchase_order',
          source_id: purchase.id,
          original_amount: 1_000_000,
          balance: 1_000_000,
          issue_date: today,
          due_date: today,
        },
      });
      const late = await db.late_withholdings.create({
        data: {
          organization_id: org,
          store_id: norte,
          purchase_order_id: purchase.id,
          supplier_id: supplier.id,
          year: today.getFullYear(),
          base_amount: 1_000_000,
          reason: 'uvt_missing',
        },
      });
      vexProposes('pay_payable', { payable_id: payable.id, amount: 1_000_000, payment_method: 'cash' });
      const asked = await say('ya le pagué al proveedor');
      const note = 'Retención: $25.000. Sale de caja o banco: $975.000';
      expect(asked.body).toContain(`• ${note}`);
      await tap(button(asked, 'Aprobar'));
      expect((await say('1.000.000')).body).toBe(`✅ Pago registrado. ${note}.`);
      // El resumen solo pregunta: quien la descuenta es el pago.
      expect((await db.late_withholdings.findUniqueOrThrow({ where: { id: late.id } })).status).toBe('pending');
    });

    it('un abono sin medio no se puede aprobar', async () => {
      vexProposes('collect_receivable', { receivable_id: 1, amount: 50_000 });
      expect((await say('Juan me abonó 50 mil')).body).toContain('Falta el medio de pago');
      expect(await db.platform_whatsapp_approvals.count({ where: { user_id: laura } })).toBe(0);
    });

    it('si cambian el nombre del medio de pago después del resumen, no se aplica', async () => {
      const system = await db.system_payment_methods.create({
        data: { name: `wa3-${++sequence}-${run}`, display_name: 'Efectivo', type: 'cash', provider: 'x' } as never,
      });
      const method = await db.store_payment_methods.create({
        data: { store_id: norte, system_payment_method_id: system.id, display_name: 'Efectivo' },
      });
      vexProposes('pay_order', { order_id: 1, store_payment_method_id: method.id });
      const asked = await say('cobra esa orden');
      expect(asked.body).toContain('• Medio de pago: Efectivo, presencial');
      await db.store_payment_methods.update({ where: { id: method.id }, data: { display_name: 'Contado' } });
      await tap(button(asked, 'Aprobar'));
      expect((await say('30.000')).body).toContain('Los datos cambiaron después del resumen');
      expect(paid).not.toHaveBeenCalled();
    });

    it('confirma una transferencia con su valor, una sola vez', async () => {
      const { id } = await db.payment_requests.create({
        data: {
          store_id: norte,
          public_token_hash: `${run}-${++sequence}`,
          purpose: 'other',
          amount: 45_000,
          description: 'Pedido de Ana, 3001234567',
          status: 'awaiting_confirmation',
        },
      });
      const { interactive } = await say('pagos por confirmar');
      expect(interactive.rows[0]).toMatchObject({ id: CHOICE.transfer(id), title: '$45.000' });
      const asked = await tap(interactive.rows[0].id);
      expect(asked.body).toContain('• Concepto: Pedido de Ana, …');
      expect(asked.body).toContain('Valor: *$45.000*');
      await tap(button(asked, 'Aprobar'));
      expect((await say('45000')).body).toBe('✅ Pago de $45.000 confirmado.');
      expect(await db.payment_requests.findUniqueOrThrow({ where: { id } })).toMatchObject({
        status: 'paid',
        confirmed_by_user_id: laura,
      });
      expect(moneyEvents.emit).toHaveBeenCalledTimes(1);
      expect((await tap(CHOICE.transfer(id))).body).toBe('Ese pago ya no está por confirmar.');
    });

    describe('aplicar un pago que ya entró (QUI-1462)', () => {
      const ref = 'order_payment:5';
      const confirmed = (over: object = {}) => ({
        outcome: 'answered',
        check_id: 9,
        status: 'confirmed',
        bank_notice: { notice_id: 3, amount: 45_000, payer_name: 'Rosa Prueba', bank: 'Nequi' },
        sale_options: [{ payment_ref: ref, order_label: 'Mesa 12', amount: 45_000, registered_at: new Date().toISOString() }],
        applied_to: null,
        ...over,
      });
      beforeEach(() => {
        checked.get.mockReset().mockResolvedValue(confirmed());
        checked.apply.mockReset().mockResolvedValue({ applied_to: { payment_ref: ref, order_label: 'Mesa 12' } });
      });

      it('muestra la venta y pide escribir el valor; se aplica una vez', async () => {
        const asked = await tap(CHOICE.applyPayment(9, ref));
        expect(asked.body).toContain('Aplicar el pago a la Mesa 12');
        expect(asked.body).toContain('Valor: *$45.000*');
        await tap(button(asked, 'Aprobar'));
        expect(checked.apply).not.toHaveBeenCalled();
        const applied = (await say('45000')).body;
        expect(applied).toContain('✅ Pago de $45.000 aplicado a la Mesa 12.');
        expect(applied).toContain('imprímelo desde la orden');
        // Sin pantalla: el ticket lo saca el equipo que cobró la transferencia.
        expect(checked.apply.mock.calls).toEqual([[9, ref, { unattended: true }]]);
        expect((await tap(button(asked, 'Aprobar'))).body).toBe('Ese cambio ya se aplicó.');
      });

      it('si quedó cobrada pero falló un paso posterior, avisa que revise la venta', async () => {
        checked.apply.mockResolvedValue({ applied_to: { payment_ref: ref, order_label: 'Mesa 12' }, warning: true });
        await tap(button(await tap(CHOICE.applyPayment(9, ref)), 'Aprobar'));
        const { body } = await say('45000');
        expect(body).toContain('aplicado a la Mesa 12');
        expect(body).toContain('Revisa la mesa o la orden');
      });

      it('si entre el resumen y el valor lo usaron en otra venta, no se aplica', async () => {
        await tap(button(await tap(CHOICE.applyPayment(9, ref)), 'Aprobar'));
        checked.get.mockResolvedValue(confirmed({ status: 'already_used', sale_options: [] }));
        expect((await say('45000')).body).toContain('no se aplicó nada');
        expect(checked.apply).not.toHaveBeenCalled();
      });

      it('sin el permiso de validar no se propone, y si se lo quitan antes de aprobar no se aplica', async () => {
        await tap(button(await tap(CHOICE.applyPayment(9, ref)), 'Aprobar'));
        await db.role_permissions.deleteMany({ where: { role_id: admin, permissions: { name: 'store:payments:validate' } } });
        expect((await say('45000')).body).toContain('Ya no tienes permiso para validar pagos');
        expect((await tap(CHOICE.applyPayment(9, ref))).body).toContain('No tienes permiso para validar pagos');
        expect(checked.apply).not.toHaveBeenCalled();
      });
    });

    it('no ofrece la transferencia de otra tienda ni sin permiso', async () => {
      const { id } = await db.payment_requests.create({
        data: {
          store_id: sur,
          public_token_hash: `${run}-${++sequence}`,
          purpose: 'other',
          amount: 1_000,
          description: 'Pedido',
          status: 'awaiting_confirmation',
        },
      });
      expect((await tap(CHOICE.transfer(id))).body).toBe('Ese pago ya no está por confirmar.');
      await db.role_permissions.deleteMany({
        where: { role_id: admin, permissions: { name: 'store:payment_requests:manage' } },
      });
      await say('tienda sur');
      expect((await say('pagos por confirmar')).interactive.type).toBe('buttons');
      expect((await tap(CHOICE.transfer(id))).body).toBe('No tienes permiso para confirmar pagos en *Tienda Sur*.');
    });

    it('nace apagado, y apagado no hay nada que aprobar', async () => {
      await config.update({ approvals_enabled: false }, null);
      await say('cambia el nombre del café');
      expect(askFromChannel.mock.calls.at(-1)?.[0].tools).not.toContain('update_product');
      const { id } = await db.stores.create({
        data: { name: 'Tienda Nueva', slug: `wa4-nueva-${++sequence}-${run}`, organization_id: org, industries: ['retail'] },
        select: { id: true },
      });
      expect(await stores.state(id)).toMatchObject({ approvals_available: false, approvals_enabled: false });
      await expect(stores.setApprovals(id, true, 0)).rejects.toMatchObject({ errorCode: 'VENDIX_WHATSAPP_UNAVAILABLE' });
    });
  });
});
