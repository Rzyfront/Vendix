import * as fs from 'fs';
import * as path from 'path';
import * as bcrypt from 'bcrypt';
import { Pool } from 'pg';
import { VendixWhatsappLinkController } from '../domains/public/vendix-whatsapp/vendix-whatsapp-link.controller';
import { MyNotificationsService } from '../domains/store/notifications/my-notifications.service';
import { findNotificationFlowByEmission } from '../domains/store/notifications/flows/notification-flow-catalog';
import { NotificationsEventsListener } from '../domains/store/notifications/notifications-events.listener';
import { NotificationRecipientsService } from '../domains/store/notifications/notification-recipients.service';
import { NoticeDeliveriesJob } from '../domains/store/notifications/external/notice-deliveries.job';
import { NoticeDeliveriesService } from '../domains/store/notifications/external/notice-deliveries.service';
import { NoticeLinksService } from '../domains/store/notifications/external/notice-links.service';
import { NoticeRecipientsService } from '../domains/store/notifications/external/notice-recipients.service';
import { NoticeSenderService } from '../domains/store/notifications/external/notice-sender.service';
import {
  NOTICE_BLOCKED,
  NoticeTargetsService,
} from '../domains/store/notifications/external/notice-targets.service';
import {
  VENDIX_NOTICE_BLOCKED,
  VendixWhatsappNoticeChannel,
} from '../domains/store/notifications/external/vendix-whatsapp-notice.channel';
import { NoticeSilenceService } from '../domains/store/notifications/silence/notice-silence.service';
import { HELD_BY_SILENCE } from '../domains/store/notifications/silence/notice-silence.util';
import { VendixWhatsappContentService } from '../domains/store/notifications/vendix-whatsapp/vendix-whatsapp-content.service';
import {
  HELD_BY_QUIET_HOURS,
  VendixWhatsappDeliveriesJob,
  WAITING_FOR_CLOSE,
} from '../domains/store/notifications/vendix-whatsapp/vendix-whatsapp-deliveries.job';
import { VendixWhatsappEligibilityService } from '../domains/store/notifications/vendix-whatsapp/vendix-whatsapp-eligibility.service';
import { VendixWhatsappOutboxService } from '../domains/store/notifications/vendix-whatsapp/vendix-whatsapp-outbox.service';
import { VendixWhatsappPreferencesService } from '../domains/store/notifications/vendix-whatsapp/vendix-whatsapp-preferences.service';
import { RequestContextService } from '@common/context/request-context.service';
import { SendResult } from '../messaging/interfaces/messaging.interface';
import { GlobalPrismaService } from '../prisma/services/global-prisma.service';
import { assertDisposableDatabase, describeDestructiveE2E } from '../testing/destructive-e2e.guard';
import { VendixWhatsappAccessService } from './assistant/vendix-whatsapp-access.service';
import { VendixWhatsappConfigService } from './config/vendix-whatsapp-config.service';
import { VendixWhatsappInboundService } from './inbound/vendix-whatsapp-inbound.service';
import { InboundIntent } from './inbound/vendix-whatsapp-inbound.types';
import { hashLinkCode } from './links/link-code.util';
import { VendixWhatsappLinksService } from './links/vendix-whatsapp-links.service';
import { VendixWhatsappSenderService } from './sender/vendix-whatsapp-sender.service';
import { VendixWhatsappStoresService } from './stores/vendix-whatsapp-stores.service';
import { VENDIX_WHATSAPP_TEMPLATES } from './templates/vendix-whatsapp-templates';
import { VendixWhatsappTemplatesService } from './templates/vendix-whatsapp-templates.service';
import { VendixWhatsappUsageService } from './usage/vendix-whatsapp-usage.service';
import { CONSENT_VERSION, VENDIX_WHATSAPP_SETTINGS_KEY } from './vendix-whatsapp.constants';

/**
 * QUI-1380, entrega 1 (odd/tasks/whatsapp-vendix.md, S1 a S15) contra Postgres
 * real: lo que un doble en memoria no prueba (índices parciales, un solo uso,
 * tope con envíos simultáneos, claim de la bandeja). Meta es un doble: no sale
 * ningún mensaje.
 *
 * Corre SOLO con `VENDIX_DESTRUCTIVE_E2E=1` contra una base desechable.
 */
const MIGRATION_SQL = fs.readFileSync(
  path.resolve(__dirname, '../../prisma/migrations/20270505090100_vendix_whatsapp_channel/migration.sql'),
  'utf8',
);

function pgConnectionString(url: string): string {
  const parsed = new URL(url);
  parsed.searchParams.delete('schema');
  return parsed.toString();
}

describeDestructiveE2E('WhatsApp propio de Vendix contra Postgres real', () => {
  jest.setTimeout(60_000);

  const prisma = new GlobalPrismaService();
  const db = prisma.withoutScope();
  const run = Date.now();
  const PASSWORD = 'clave-de-prueba';
  const PERMISSIONS = [
    'store:orders:read',
    'store:inventory:stock_levels:read',
    'store:cash_registers:read',
    'store:cash_registers:reports',
  ];

  // ── Dobles: Meta, correo, Redis y los flujos de la tienda ──
  const meta = { send: jest.fn<Promise<SendResult>, [any, any]>() };
  const upload = jest.fn();
  const email = { sendEmail: jest.fn().mockResolvedValue({ success: true }) };
  const admins = { createForStoreAdmins: jest.fn() };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const counters = new Map<string, number>();
  const redis = {
    set: async (key: string) => void (counters.has(key) || counters.set(key, 0)),
    incr: async (key: string) => (counters.set(key, (counters.get(key) ?? 0) + 1), counters.get(key)!),
    del: async (key: string) => void counters.delete(key),
  };
  let flow = { enabled: true, in_app: true, email_enabled: false, recipients: null as unknown };
  const env = { get: (key: string) => (key === 'FRONTEND_URL' ? 'https://vendix.test' : undefined) };
  const encryption = {
    isEnabled: true,
    encrypt: (value: string) => Buffer.from(value).toString('hex'),
    decrypt: (value: string) => Buffer.from(value, 'hex').toString(),
  };

  const config = new VendixWhatsappConfigService(prisma, encryption as never, audit as never);
  const usage = new VendixWhatsappUsageService(prisma, config);
  const templates = new VendixWhatsappTemplatesService(prisma, config, {} as never, env as never);
  const stores = new VendixWhatsappStoresService(prisma, config, usage, audit as never);
  const sender = new VendixWhatsappSenderService(
    prisma,
    config,
    usage,
    { isDryRun: () => false } as never,
    env as never,
    { uploadMessageMedia: upload } as never,
  );
  Object.assign(sender, { provider: meta });
  const recipients = new NotificationRecipientsService(prisma);
  const access = new VendixWhatsappAccessService(prisma, config);
  const links = new VendixWhatsappLinksService(
    prisma,
    config,
    stores,
    sender,
    recipients,
    email as never,
    redis as never,
    access,
  );
  const inbound = new VendixWhatsappInboundService(
    prisma,
    links,
    sender,
    templates,
    usage,
    access,
    { enqueue: async () => undefined } as never,
  );
  const silence = new NoticeSilenceService(prisma);
  const mine = new MyNotificationsService(
    prisma,
    {} as never,
    {} as never,
    {} as never,
    recipients,
    { resolveFlow: async () => flow } as never,
    redis as never,
  );
  const eligibility = new VendixWhatsappEligibilityService(prisma, recipients, mine, links);
  const preferences = new VendixWhatsappPreferencesService(prisma, recipients, mine, eligibility);
  const outbox = new VendixWhatsappOutboxService(prisma, stores, eligibility);
  const content = new VendixWhatsappContentService(prisma);
  const job = new VendixWhatsappDeliveriesJob(
    prisma,
    stores,
    eligibility,
    content,
    templates,
    sender,
    usage,
    admins as never,
    silence,
  );

  // ── «Enviar cada cierre» (QUI-1379) con su cola real; el contenido es un doble ──
  const CLOSE = 'cash_close_report';
  const provider = {
    flow_key: CLOSE,
    what: 'el resumen de cada cierre de caja',
    whatsapp_template: {},
    vendix_whatsapp: {
      template: 'cash_close',
      permission: 'store:cash_registers:reports',
      path: '/admin/cash-registers',
    },
    normalizeFilters: async () => ({}),
    filterOptions: async () => ({}),
    loadSource: async () => ({ matches: () => true }),
    resendPayload: async () => ({ blind_close: false }),
    adminsOnly: (payload: any) => payload.blind_close === true,
    content: async () => ({
      subject: 'Cierre de caja',
      attachments: [{ filename: 'cierre-caja-1.pdf', content: Buffer.from('%PDF'), contentType: 'application/pdf' }],
      whatsapp_variables: ['Caja 1', 'Ana', '$100', '$98', 'Faltante $2'],
    }),
  };
  const channel = new VendixWhatsappNoticeChannel(
    prisma,
    stores,
    links,
    templates,
    sender,
    { get: () => job } as never,
    silence,
  );
  const targets = new NoticeTargetsService(prisma, recipients, channel);
  const store_channel = { send: jest.fn(), status: async () => ({ state: 'not_connected', templates: [] }) };
  const notice_links = new NoticeLinksService(env as never);
  const notice_sender = new NoticeSenderService(
    prisma,
    email as never,
    { getStoreBranding: async () => null } as never,
    notice_links,
    store_channel as never,
    channel,
  );
  const closes = new NoticeDeliveriesService(
    prisma,
    { get: () => provider } as never,
    targets,
    notice_sender,
    { resolveFlow: async () => ({ enabled: true }) } as never,
    { runInStoreContext: (_store: number, action: () => unknown) => action() } as never,
  );
  const closes_job = new NoticeDeliveriesJob(prisma, closes);
  const list = new NoticeRecipientsService(
    prisma,
    closes,
    targets,
    notice_sender,
    store_channel as never,
    redis as never,
    audit as never,
    channel,
  );

  let pool: Pool;
  let org: number;
  let role: number;
  let store: number;
  let other_store: number;
  let laura: number;
  let sequence = 0;
  let message_id = 0;

  const newPhone = () => `+57300${String(run).slice(-4)}${String(++sequence).padStart(3, '0')}`;

  async function createUser(store_ids: number[], role_id: number | null = role) {
    const id = ++sequence;
    const user = await db.users.create({
      data: {
        username: `wa-${id}-${run}`,
        email: `wa-${id}-${run}@example.com`,
        password: await bcrypt.hash(PASSWORD, 4),
        first_name: 'Laura',
        last_name: `Prueba ${id}`,
        organization_id: org,
        state: 'active',
      },
      select: { id: true },
    });
    for (const store_id of store_ids) {
      await db.store_users.create({ data: { store_id, user_id: user.id } });
      if (role_id) await db.user_roles.create({ data: { user_id: user.id, role_id, store_id } });
    }
    return user.id;
  }

  async function createStore(label: string) {
    const created = await db.stores.create({
      data: {
        name: `Tienda ${label}`,
        slug: `wa-${label}-${run}`,
        organization_id: org,
        industries: ['retail'],
        timezone: 'America/Bogota',
      },
      select: { id: true },
    });
    await stores.setEnabled(created.id, true, 0).catch(() => undefined);
    return created.id;
  }

  const says = (phone: string, intent: InboundIntent, meta_user_id: string | null = null) =>
    inbound.process(
      { type: 'message', message_id: `wamid.in.${run}.${++message_id}`, from: { phone, meta_user_id }, intent },
      false,
    );

  /** Recorrido completo: contraseña, código desde el celular y «Sí, es mío». */
  async function connect(user_id: number, phone: string, store_id = store, meta_user_id: string | null = null) {
    const { code } = await links.start(store_id, user_id, { password: PASSWORD, consent_version: CONSENT_VERSION });
    await says(phone, { kind: 'code', code_hash: hashLinkCode(code) }, meta_user_id);
    const { pending } = await links.view(user_id);
    await links.confirm(user_id, pending!.id);
    return code;
  }

  const wants = (user_id: number, notice = 'new_order', store_id = store, always = false) =>
    db.platform_whatsapp_preferences.upsert({
      where: { store_id_user_id_notice: { store_id, user_id, notice } },
      create: { store_id, user_id, notice, enabled: true, always },
      update: { enabled: true, always },
    });

  async function createOrder(store_id = store) {
    const order = await db.orders.create({
      data: { store_id, order_number: `WA${++sequence}`, grand_total: 85000, subtotal_amount: 85000, channel: 'ecommerce' } as never,
      select: { id: true, order_number: true },
    });
    return order;
  }

  const announce = (order_id: number, store_id = store) =>
    outbox.enqueue({ store_id, type: 'new_order', flow_key: 'new_order_ecommerce', data: { order_id } });

  /** Un ciclo del envío, aunque el reloj de la base vaya unos milisegundos atrás. */
  const dispatch = async () => {
    await db.notification_deliveries.updateMany({
      where: {
        channel: 'vendix_whatsapp',
        status: 'pending',
        next_attempt_at: { lte: new Date(Date.now() + 1000) },
      },
      data: { next_attempt_at: new Date(Date.now() - 60_000) },
    });
    return job.dispatchBatch();
  };

  /** Otro ciclo, como si ya hubiera pasado la espera. */
  const retryNow = async () => {
    await db.notification_deliveries.updateMany({
      where: { channel: 'vendix_whatsapp', status: 'pending' },
      data: { next_attempt_at: new Date(Date.now() - 60_000) },
    });
    return job.dispatchBatch();
  };

  const dispatchCloses = async () => {
    await db.notice_recipient_deliveries.updateMany({
      where: { status: 'pending', next_attempt_at: { lte: new Date(Date.now() + 1000) } },
      data: { next_attempt_at: new Date(Date.now() - 60_000) },
    });
    return closes_job.dispatchBatch();
  };
  const closeRows = (user_id: number) =>
    db.notice_recipient_deliveries.findMany({
      where: { recipient: { user_id } },
      orderBy: { id: 'asc' },
    });
  const addToCloses = (user_id: number) =>
    list.create({ flow_key: CLOSE, user_id, channel: 'whatsapp' } as never);

  const deliveries = (user_id: number) =>
    db.notification_deliveries.findMany({
      where: { user_id, channel: 'vendix_whatsapp' },
      orderBy: { id: 'asc' },
    });
  /** Solo avisos: las respuestas del chat no llevan plantilla. */
  const notices = () => meta.send.mock.calls.filter(([message]) => message.template);
  const code = (error: Promise<unknown>) => error.then(() => 'ok', (e) => e.errorCode ?? e.message);

  beforeAll(async () => {
    assertDisposableDatabase();
    pool = new Pool({ connectionString: pgConnectionString(process.env.DATABASE_URL!) });
    // Dos veces: la migración es idempotente e instala los únicos parciales.
    for (let i = 0; i < 2; i++) await pool.query(`BEGIN; ${MIGRATION_SQL} COMMIT;`);

    org = (
      await db.organizations.create({
        data: { name: `WA ${run}`, slug: `wa-${run}`, email: `wa-${run}@example.com`, state: 'active' } as never,
        select: { id: true },
      })
    ).id;
    role = (
      await db.roles.create({
        data: { name: `wa_cajero_${run}`, organization_id: org } as never,
        select: { id: true },
      })
    ).id;
    for (const name of PERMISSIONS) {
      const permission = await db.permissions.upsert({
        where: { name },
        create: { name, path: `/${name}`, method: 'GET', status: 'active' } as never,
        update: { status: 'active' },
        select: { id: true },
      });
      await db.role_permissions.create({ data: { role_id: role, permission_id: permission.id } });
    }
    await config.update(
      {
        app_secret: 'secreto-meta',
        verify_token: 'token',
        access_token: 'acceso-meta',
        waba_id: '22222',
        phone_number_id: `1${run}`,
        display_phone_number: '+573000000000',
      },
      null,
    );
    await config.update({ enabled: true }, null);
    for (const template of Object.values(VENDIX_WHATSAPP_TEMPLATES)) {
      const data = { status: 'APPROVED', category: 'UTILITY' };
      await db.platform_whatsapp_templates.upsert({
        where: { name_language: { name: template.name, language: 'es' } },
        create: { name: template.name, language: 'es', ...data },
        update: data,
      });
    }
  });

  beforeEach(async () => {
    jest.clearAllMocks();
    upload.mockResolvedValue('media-1');
    jest
      .spyOn(RequestContextService, 'getContext')
      .mockImplementation(() => ({ store_id: store, user_id: laura, permissions: ['store:settings:update'] }) as never);
    await db.notice_recipient_deliveries.updateMany({ where: { status: 'pending' }, data: { status: 'skipped' } });
    counters.clear();
    // Cada caso parte con la bandeja vacía.
    await db.notification_deliveries.updateMany({
      where: { channel: 'vendix_whatsapp', status: 'pending' },
      data: { status: 'skipped' },
    });
    flow = { enabled: true, in_app: true, email_enabled: false, recipients: null };
    let sent = 0;
    meta.send.mockImplementation(async () => ({
      status: 'sent',
      provider: 'meta_cloud',
      provider_message_id: `wamid.out.${run}.${++message_id}.${++sent}`,
      retryable: false,
    }));
    store = await createStore(`centro-${++sequence}`);
    other_store = await createStore(`norte-${++sequence}`);
    laura = await createUser([store, other_store]);
  });

  afterAll(async () => {
    await db.platform_settings.deleteMany({ where: { key: VENDIX_WHATSAPP_SETTINGS_KEY } });
    await pool?.end();
    await db.$disconnect();
  });

  describe('configuración (S1)', () => {
    it('guarda los secretos cifrados y nunca los devuelve', async () => {
      const row = await db.platform_settings.findUnique({ where: { key: VENDIX_WHATSAPP_SETTINGS_KEY } });
      expect(JSON.stringify(row!.value)).not.toMatch(/secreto-meta|acceso-meta/);
      expect(JSON.stringify(await config.masked())).not.toMatch(/secreto-meta|acceso-meta/);
    });

    it('rechaza el número que ya usa una tienda', async () => {
      const phone_number_id = `9${run}`;
      await db.social_channels.create({ data: { store_id: store, status: 'connected', phone_number_id } });
      expect(await code(config.update({ phone_number_id }, null))).toBe('VENDIX_WHATSAPP_NUMBER_IN_USE');
    });
  });

  describe('conectar el celular (S3 a S7)', () => {
    it('no conecta hasta confirmar en Vendix; guarda la prueba y avisa por correo', async () => {
      const phone = newPhone();
      const started = await links.start(store, laura, { password: PASSWORD, consent_version: CONSENT_VERSION });
      const saved = await db.platform_whatsapp_link_codes.findMany({ where: { user_id: laura } });
      expect(JSON.stringify(saved)).not.toContain(started.code);

      await says(phone, { kind: 'code', code_hash: hashLinkCode(started.code) });
      expect((await links.view(laura)).link).toBeNull();
      // El chat no revela de quién es la cuenta.
      expect(meta.send.mock.calls[0][0].body).toContain('L***');

      const { pending } = await links.view(laura);
      expect(pending!.phone_ending).toBe(phone.slice(-4));
      const view = await links.confirm(laura, pending!.id);
      expect(view.link).toMatchObject({ phone_ending: phone.slice(-4), opted_out: false });
      expect(email.sendEmail).toHaveBeenCalledTimes(1);
      expect(await db.platform_whatsapp_consents.findMany({ where: { user_id: laura } })).toMatchObject([
        { action: 'granted', medium: 'vendix', phone, text_version: CONSENT_VERSION },
      ]);
      expect(await code(links.confirm(laura, pending!.id))).toBe('VENDIX_WHATSAPP_CODE_INVALID');
    });

    it('un código usado o vencido no conecta, y otra persona no puede confirmarlo', async () => {
      const used = await connect(laura, newPhone());
      const thief = newPhone();
      await says(thief, { kind: 'code', code_hash: hashLinkCode(used) });
      expect(meta.send.mock.calls.at(-1)![0].body).toContain('no sirve');

      const ana = await createUser([store]);
      const { code: expired } = await links.start(store, ana, { password: PASSWORD, consent_version: CONSENT_VERSION });
      await db.platform_whatsapp_link_codes.updateMany({
        where: { user_id: ana },
        data: { expires_at: new Date(Date.now() - 1000) },
      });
      await says(thief, { kind: 'code', code_hash: hashLinkCode(expired) });
      expect((await links.view(ana)).pending).toBeNull();

      const { code: fresh } = await links.start(store, ana, { password: PASSWORD, consent_version: CONSENT_VERSION });
      await says(thief, { kind: 'code', code_hash: hashLinkCode(fresh) });
      const { pending } = await links.view(ana);
      expect(await code(links.confirm(laura, pending!.id))).toBe('VENDIX_WHATSAPP_CODE_INVALID');
    });

    it('dos toques a la vez en «Sí, es mío» dejan una sola conexión', async () => {
      const { code: value } = await links.start(store, laura, { password: PASSWORD, consent_version: CONSENT_VERSION });
      await says(newPhone(), { kind: 'code', code_hash: hashLinkCode(value) });
      const { pending } = await links.view(laura);
      const results = await Promise.all([1, 2, 3].map(() => code(links.confirm(laura, pending!.id))));
      expect(results.filter((r) => r === 'ok')).toHaveLength(1);
      expect(await db.platform_whatsapp_links.count({ where: { user_id: laura, status: 'active' } })).toBe(1);
    });

    it('un celular es de una persona y una persona tiene un celular', async () => {
      const phone = newPhone();
      await connect(laura, phone);
      const ana = await createUser([store]);
      email.sendEmail.mockClear();
      await connect(ana, phone);
      expect((await links.view(laura)).link).toBeNull();
      // A Laura le avisan que perdió la conexión; a Ana, que conectó.
      expect(email.sendEmail).toHaveBeenCalledTimes(2);

      // La de Laura queda con su prueba de revocación.
      expect(await db.platform_whatsapp_consents.count({ where: { user_id: laura, action: 'revoked', phone } })).toBe(1);

      const second = newPhone();
      await connect(ana, second);
      expect((await links.view(ana)).link!.phone_ending).toBe(second.slice(-4));
      await expect(
        db.platform_whatsapp_links.create({ data: { user_id: laura, phone: second } }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });

    it('pide la contraseña, el permiso y ser del personal; frena los intentos', async () => {
      const start = (user: number, password = PASSWORD, consent_version = CONSENT_VERSION) =>
        code(links.start(store, user, { password, consent_version }));
      expect(await start(laura, PASSWORD, 'vieja')).toBe('VENDIX_WHATSAPP_CONSENT_REQUIRED');
      const customer_role = await db.roles.findFirst({ where: { name: 'customer' } });
      const role_id =
        customer_role?.id ?? (await db.roles.create({ data: { name: 'customer' } as never })).id;
      expect(await start(await createUser([store], role_id))).toBe('VENDIX_WHATSAPP_NOT_STAFF');
      for (let i = 0; i < 5; i++) expect(await start(laura, 'mala')).toBe('VENDIX_WHATSAPP_PASSWORD_INVALID');
      expect(await start(laura)).toBe('VENDIX_WHATSAPP_TOO_MANY_ATTEMPTS');
    });

    it('el código generado se recuerda hasta que llega, se cancela o vence', async () => {
      const start = () => links.start(store, laura, { password: PASSWORD, consent_version: CONSENT_VERSION });
      expect((await links.view(laura)).waiting).toBeNull();
      const { code: written } = await start();
      const { waiting } = await links.view(laura);
      expect(waiting!.expires_in).toBeGreaterThan(590);
      expect(waiting!.expires_in).toBeLessThanOrEqual(600);
      await says(newPhone(), { kind: 'code', code_hash: hashLinkCode(written) });
      expect(await links.view(laura)).toMatchObject({ waiting: null, pending: { id: expect.any(Number) } });
      await start();
      await links.cancelPending(laura);
      expect((await links.view(laura)).waiting).toBeNull();
      await start();
      await db.platform_whatsapp_link_codes.updateMany({
        where: { user_id: laura, status: 'issued' },
        data: { expires_at: new Date(Date.now() - 1000) },
      });
      expect((await links.view(laura)).waiting).toBeNull();
    });

    it('con «Vex por WhatsApp» y los avisos apagados conecta quien puede preguntar, y no sale ningún aviso', async () => {
      const start = (user: number, store_id = store) =>
        code(links.start(store_id, user, { password: PASSWORD, consent_version: CONSENT_VERSION }));
      const admin_role = await db.roles.create({
        data: { name: 'admin', organization_id: org } as never,
        select: { id: true },
      });
      const boss = await createUser([store], admin_role.id);
      await stores.setEnabled(store, false, 0);
      await config.update({ assistant_enabled: true }, null);
      try {
        expect(await start(boss)).toBe('VENDIX_WHATSAPP_UNAVAILABLE');
        expect(await stores.setAssistant(store, true, 0)).toMatchObject({ enabled: false, assistant_enabled: true });
        // Un cajero no puede preguntar: sin avisos, conectar no le serviría.
        expect(await start(laura)).toBe('VENDIX_WHATSAPP_UNAVAILABLE');
        // Ni el administrador desde una tienda que no es suya.
        expect(await start(boss, other_store)).not.toBe('ok');

        await wants(boss);
        await connect(boss, newPhone());
        const welcome = meta.send.mock.calls.at(-1)![0].body;
        expect(welcome).toContain('Escribe MENÚ');
        expect(welcome).not.toContain('Elige tus avisos');
        expect(await announce((await createOrder()).id)).toBe(0);
        expect(notices()).toHaveLength(0);
        // Apagar o encender uno no mueve el otro.
        expect(await stores.setEnabled(store, true, 0)).toMatchObject({ enabled: true, assistant_enabled: true });
        expect(await stores.setAssistant(store, false, 0)).toMatchObject({ enabled: true, assistant_enabled: false });
      } finally {
        await config.update({ assistant_enabled: false }, null);
      }
    });

    it('un administrador solo ve y desconecta al personal de su tienda', async () => {
      const outsider = await createUser([other_store]);
      await connect(outsider, newPhone(), other_store);
      expect(await links.listStaff(store)).toEqual([]);
      expect(await code(links.unlinkByAdmin(store, outsider, laura))).toBe('VENDIX_WHATSAPP_NOT_STAFF');
      await links.unlinkByAdmin(other_store, outsider, laura);
      expect((await links.view(outsider)).link).toBeNull();
    });

    it('un número que cambió de dueño deja de estar conectado', async () => {
      const phone = newPhone();
      await connect(laura, phone, store, 'CO.laura1');
      await says(phone, { kind: 'other' }, 'CO.otra2');
      expect((await links.view(laura)).link).toBeNull();
    });
  });

  describe('mensajes al número de Vendix (S2, S14)', () => {
    it('nunca crean clientes, conversaciones ni eventos del CRM', async () => {
      const counts = () =>
        Promise.all([
          db.crm_conversations.count(),
          db.crm_messages.count(),
          db.social_webhook_events.count(),
          db.users.count(),
        ]);
      const before = await counts();
      const phone = newPhone();
      await says(phone, { kind: 'other' });
      await says(phone, { kind: 'stop' });
      await says(phone, { kind: 'code', code_hash: hashLinkCode('AAAAA-BBBBB') });
      expect(await counts()).toEqual(before);
    });

    it('BAJA corta los avisos con prueba y ALTA los devuelve, también con el canal apagado', async () => {
      const phone = newPhone();
      await connect(laura, phone);
      await wants(laura);
      await config.update({ enabled: false }, null);
      try {
        await says(phone, { kind: 'stop' });
      } finally {
        await config.update({ enabled: true }, null);
      }
      expect((await links.view(laura)).link!.opted_out).toBe(true);
      expect(await announce((await createOrder()).id)).toBe(0);
      await says(phone, { kind: 'start' });
      expect(await announce((await createOrder()).id)).toBe(1);
      const proofs = await db.platform_whatsapp_consents.findMany({
        where: { user_id: laura },
        orderBy: { id: 'asc' },
      });
      expect(proofs.map((p) => `${p.action}/${p.medium}`)).toEqual([
        'granted/vendix',
        'revoked/whatsapp',
        'restored/whatsapp',
      ]);
    });

    it('DESVINCULAR y «No soy yo» desconectan', async () => {
      for (const kind of ['unlink', 'not_me'] as const) {
        const phone = newPhone();
        await connect(laura, phone);
        await says(phone, { kind });
        expect((await links.view(laura)).link).toBeNull();
      }
    });

    it('CANCELAR también desconecta si la otra persona ya confirmó, pero no una conexión vieja', async () => {
      const phone = newPhone();
      await connect(laura, phone);
      await says(phone, { kind: 'cancel' });
      expect((await links.view(laura)).link).toBeNull();
      expect(meta.send.mock.calls.at(-1)![0].body).toContain('ya no está conectado');

      await connect(laura, phone);
      await db.platform_whatsapp_links.updateMany({
        where: { user_id: laura, status: 'active' },
        data: { created_at: new Date(Date.now() - 25 * 3_600_000) },
      });
      await says(phone, { kind: 'cancel' });
      expect((await links.view(laura)).link).not.toBeNull();
      expect(meta.send.mock.calls.at(-1)![0].body).toContain('DESVINCULAR');
    });

    it('a un desconocido le contesta una vez al día y deja de contestar códigos inventados', async () => {
      const phone = newPhone();
      await says(phone, { kind: 'other' });
      await says(phone, { kind: 'other' });
      expect(meta.send).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 8; i++) await says(phone, { kind: 'code', code_hash: hashLinkCode(`malo${i}`) });
      expect(meta.send).toHaveBeenCalledTimes(1 + 5);
    });
  });

  describe('avisos (S8 a S15)', () => {
    it('una venta de mostrador no se avisa ni gasta el tope; un pedido de la tienda en línea sí', async () => {
      await connect(laura, newPhone());
      await wants(laura);
      // Del evento de la orden al aviso, con el flujo que elige el catálogo.
      const queued: Promise<number>[] = [];
      const bell = {
        createAndBroadcast: async (store_id: number, type: string, _t: string, _b: string, data: any) => {
          const flow_key = findNotificationFlowByEmission(type, data.flow_variant)!.key;
          queued.push(outbox.enqueue({ store_id, type, data, flow_key }));
        },
      };
      const listener = new NotificationsEventsListener(
        bell as never, prisma, {} as never, {} as never, {} as never, {} as never, {} as never,
      );
      const order = await createOrder();
      const event = {
        store_id: store, order_id: order.id, order_number: order.order_number, grand_total: 85000, currency: 'COP',
      };
      await listener.handleOrderCreated({ ...event, channel: 'pos' } as never);
      expect(await queued[0]).toBe(0);
      await listener.handleOrderCreated({ ...event, channel: 'ecommerce' } as never);
      expect(await queued[1]).toBe(1);
      // Vexi guarda su pedido en el canal de mostrador, pero sí se avisa.
      const by_vexi = await createOrder();
      await listener.handleOrderCreated({
        ...event, order_id: by_vexi.id, channel: 'pos', created_by_agent: true,
      } as never);
      expect(await queued[2]).toBe(1);
      await db.notification_deliveries.deleteMany({ where: { user_id: laura, payload: { path: ['data', 'order_id'], equals: by_vexi.id } } });
      await dispatch();
      expect(notices()).toHaveLength(1);
      expect((await usage.view(store)).messages).toBe(1);
    });

    it('si el proceso se cayó a mitad del envío, no se repite ni se da por enviado', async () => {
      await connect(laura, newPhone());
      await wants(laura);
      await announce((await createOrder()).id);
      const [row] = await deliveries(laura);
      await db.platform_whatsapp_messages.create({
        data: { reference: `notice:${row.id}`, direction: 'outbound', status: 'sending', kind: 'notice:new_order', store_id: store },
      });
      await dispatch();
      expect(notices()).toHaveLength(0);
      expect((await deliveries(laura))[0]).toMatchObject({ status: 'failed', error: 'Meta no confirmó la entrega' });
    });

    it('llega una vez, con la tienda y sin datos del cliente, desde el número de Vendix', async () => {
      const phone = newPhone();
      await connect(laura, phone);
      await wants(laura);
      const order = await createOrder();
      expect(await announce(order.id)).toBe(1);
      expect(await announce(order.id)).toBe(0);
      await dispatch();
      await dispatch();

      expect(notices()).toHaveLength(1);
      const [message, channel] = notices()[0];
      expect(message.to).toBe(phone);
      expect(message.template.variables[0]).toMatch(/^Tienda centro/);
      expect(message.template.variables[1]).toBe(`pedido ${order.order_number} por $85.000`);
      expect(channel.phone_number_id).toBe(`1${run}`);
      expect((await deliveries(laura))[0].status).toBe('sent');
      expect((await usage.view(store)).messages).toBe(1);
    });

    it('se revisa otra vez al enviar: persona, permiso, aviso, tienda y conexión', async () => {
      const cases: Array<[string, (user: number) => Promise<unknown>]> = [
        ['persona inactiva', (id) => db.users.update({ where: { id }, data: { state: 'inactive' } })],
        ['sin rol en la tienda', (id) => db.user_roles.deleteMany({ where: { user_id: id, store_id: store } })],
        ['aviso apagado por la persona', (id) =>
          db.platform_whatsapp_preferences.updateMany({ where: { user_id: id }, data: { enabled: false } })],
        ['desconectada', (id) => links.unlinkSelf(id)],
        ['aviso apagado por la tienda', async () => void (flow = { ...flow, enabled: false })],
        ['tienda apagada', () => stores.setEnabled(store, false, 0)],
      ];
      for (const [label, change] of cases) {
        const user = await createUser([store]);
        await connect(user, newPhone());
        await wants(user);
        expect([label, await announce((await createOrder()).id)]).toEqual([label, 1]);
        await change(user);
        await dispatch();
        expect([label, (await deliveries(user))[0].status]).toEqual([label, 'skipped']);
        await db.platform_whatsapp_preferences.deleteMany({ where: { user_id: user } });
        flow = { ...flow, enabled: true };
      }
      expect(notices()).toHaveLength(0);
    });

    it('sin permiso no se ofrece ni se envía; en otra tienda no llega nada', async () => {
      const bare = await db.roles.create({ data: { name: `wa_sin_${++sequence}_${run}`, organization_id: org } as never });
      const user = await createUser([store], bare.id);
      await connect(user, newPhone());
      expect(await preferences.list(store, user)).toEqual([]);
      expect(await code(preferences.update(store, user, 'new_order', { enabled: true }))).toBe(
        'VENDIX_WHATSAPP_NOTICE_INVALID',
      );
      await wants(user);
      await connect(laura, newPhone());
      await wants(laura, 'new_order', store);
      expect(await announce((await createOrder(other_store)).id, other_store)).toBe(0);
      const order = await createOrder();
      expect(await announce(order.id)).toBe(1);
      expect(await deliveries(user)).toEqual([]);
    });

    it('el monto de una caja solo lo ve quien puede, y nunca en un cierre ciego', async () => {
      const register = await db.cash_registers.create({
        data: { store_id: store, name: 'Caja 1', code: `C${++sequence}` } as never,
      });
      const session = await db.cash_register_sessions.create({
        data: { store_id: store, cash_register_id: register.id, opened_by: laura, opening_amount: 0 } as never,
      });
      const data = { session_id: session.id, difference: -2000 };
      const build = (perms: string[], value: Record<string, unknown> = data, in_store = store) =>
        content.build(in_store, 'cash_discrepancy', value, new Set(perms)).then((c) => c?.detail);
      expect((await content.build(store, 'cash_discrepancy', data, new Set()))!.path).toBe(
        `/admin/cash-registers?cash_session=${session.id}`,
      );
      expect(await build(['store:cash_registers:reports'])).toBe('faltan $2.000 en Caja 1');
      expect(await build(['store:cash_registers:read'])).toBe('Caja 1 no cuadró');
      expect(await build(['store:cash_registers:reports'], { session_id: session.id })).toBe('Caja 1 no cuadró');
      expect(await build(['store:cash_registers:reports'], data, other_store)).toBeUndefined();
    });

    it('lo que cae en el horario sin mensajes llega junto; «Enviar siempre» no espera', async () => {
      await connect(laura, newPhone());
      await wants(laura);
      await wants(laura, 'low_stock', store, true);
      // Un horario que termina en una hora, en la hora de la tienda.
      const clock = (ms: number) =>
        new Date(Date.now() - 5 * 3_600_000 + ms).toISOString().slice(11, 16);
      await links.setQuietHours(laura, { enabled: true, start: clock(-3_600_000), end: clock(3_600_000) });
      const product = await db.products.create({
        data: { store_id: store, name: 'Camisa', slug: `camisa-${++sequence}`, base_price: 1 } as never,
      });
      await announce((await createOrder()).id);
      await announce((await createOrder()).id);
      await outbox.enqueue({
        store_id: store,
        type: 'low_stock',
        flow_key: 'low_stock',
        data: { product_id: product.id, quantity: 3 },
      });
      await dispatch();
      expect(notices().map(([m]) => m.template.variables[1])).toEqual(['quedan 3 unidades de Camisa']);
      const held = (await deliveries(laura)).filter((d) => d.error === HELD_BY_QUIET_HOURS);
      expect(held).toHaveLength(2);
      expect(held.every((d) => d.status === 'pending' && d.attempts === 0)).toBe(true);

      await links.setQuietHours(laura, { enabled: false, start: '21:00', end: '07:00' });
      await db.notification_deliveries.updateMany({
        where: { id: { in: held.map((d) => d.id) } },
        data: { next_attempt_at: new Date(Date.now() - 24 * 3_600_000) },
      });
      await dispatch();
      expect(notices()).toHaveLength(2);
      expect(notices()[1][0].template).toMatchObject({
        name: VENDIX_WHATSAPP_TEMPLATES.digest.name,
        variables: [expect.any(String), '2 pedidos nuevos'],
      });
      expect((await deliveries(laura)).every((d) => d.status === 'sent')).toBe(true);
    });

    // ── QUI-1395 · un solo horario para todos los canales ──
    const now = () => new Date();
    const always_quiet = { enabled: true, days: [0, 1, 2, 3, 4, 5, 6], start: '00:01', end: '00:00', applies_to: 'all' as const };
    const devices = async () => (await silence.silentPeople(store, [laura], 'new_order', 'device', now())).size;
    const wa_hours = () =>
      db.platform_whatsapp_links.findFirst({
        where: { user_id: laura, status: 'active' },
        select: { quiet_enabled: true, quiet_start: true, quiet_end: true },
      });

    it('el horario que ya tenía en WhatsApp se ve en el ajuste nuevo y solo silencia ese canal', async () => {
      await connect(laura, newPhone());
      await links.setQuietHours(laura, { enabled: true, start: '00:01', end: '00:00' });
      expect(await silence.view(laura, store)).toMatchObject({
        quiet: { ...always_quiet, applies_to: 'whatsapp' },
        paused_until: null,
        timezone: 'America/Bogota',
        whatsapp_connected: true,
      });
      expect(await devices()).toBe(0);
      // Pausar y reanudar no le quita ese horario.
      await silence.pause(laura, store, 'hour');
      expect(await devices()).toBe(1);
      await silence.pause(laura, store, null);
      expect(await devices()).toBe(0);
      expect((await silence.view(laura, store)).quiet).toMatchObject({ enabled: true, applies_to: 'whatsapp' });
    });

    it('guarda sin tocar el resto de su configuración ni a otra persona, y fábrica lo borra todo', async () => {
      await connect(laura, newPhone());
      const other = await createUser([store]);
      const panel = { panel_ui: { STORE_ADMIN: { pos: true } } };
      await db.user_settings.create({ data: { user_id: laura, config: panel } });
      const config = async () =>
        (await db.user_settings.findUnique({ where: { user_id: laura } }))?.config;

      await silence.saveQuiet(laura, always_quiet);
      expect(await config()).toEqual({ ...panel, notice_silence: { quiet: always_quiet, paused_until: null } });
      expect(await wa_hours()).toEqual({ quiet_enabled: true, quiet_start: '00:01', quiet_end: '00:00' });
      const people = await silence.silentPeople(store, [laura, other], 'new_order', 'device');
      expect([...people.keys()]).toEqual([laura]);
      // Un panel abierto desde antes sigue guardando por WhatsApp.
      await silence.followWhatsappHours(laura, { enabled: true, start: '23:00', end: '05:00' });
      expect((await silence.view(laura, store)).quiet).toEqual({ ...always_quiet, start: '23:00', end: '05:00' });

      await silence.reset(laura);
      expect(await config()).toEqual(panel);
      expect((await wa_hours())?.quiet_enabled).toBe(false);
      expect((await silence.view(laura, store)).quiet.enabled).toBe(false);
      expect(await code(silence.saveQuiet(laura, { ...always_quiet, end: '00:01' }))).toBe(
        'VENDIX_WHATSAPP_QUIET_INVALID',
      );
    });

    it('en pausa WhatsApp espera y, al reanudar, sale en el siguiente envío', async () => {
      await connect(laura, newPhone());
      await wants(laura);
      await silence.pause(laura, store, 'tomorrow');
      await announce((await createOrder()).id);
      await dispatch();
      expect(notices()).toHaveLength(0);
      const [held] = await deliveries(laura);
      expect(held).toMatchObject({ status: 'pending', attempts: 0, error: HELD_BY_SILENCE });
      expect(held.next_attempt_at.getTime()).toBeGreaterThan(Date.now());

      await silence.pause(laura, store, null);
      await dispatch();
      expect(notices()).toHaveLength(1);
    });

    it('el correo propio de Flujos espera una sola vez y queda listo al reanudar', async () => {
      await silence.pause(laura, store, 'tomorrow');
      const hold = () =>
        silence.holdEmail(
          { store_id: store, user_id: laura, type: 'workflow_task', dedupe_key: 'workflow_outbox:1' },
          { subject: 'Aprobar', html: '<p>Hola</p>', text: 'Hola' },
        );
      expect(await hold()).toBe(true);
      expect(await hold()).toBe(true);
      const mails = () => db.notification_deliveries.findMany({ where: { user_id: laura, channel: 'email' } });
      const waiting = await mails();
      expect(waiting).toHaveLength(1);
      expect(waiting[0]).toMatchObject({ status: 'pending', attempts: 0, error: HELD_BY_SILENCE });
      expect(waiting[0].next_attempt_at.getTime()).toBeGreaterThan(Date.now());

      await silence.pause(laura, store, null);
      expect((await mails())[0].next_attempt_at.getTime()).toBeLessThanOrEqual(Date.now());
      expect(await hold()).toBe(false);
    });

    it('el correo de Flujos que esperó llega a quien Flujos ya le escribe, con o sin vínculo con la tienda', async () => {
      const roleNamed = async (name: string) =>
        (await db.roles.create({ data: { name, organization_id: org } as never, select: { id: true } })).id;
      const everywhere = async (role_id: number) => {
        const user_id = await createUser([]);
        await db.user_roles.create({ data: { user_id, role_id, store_id: null } });
        return user_id;
      };
      const owner_role = await roleNamed('owner');
      const owner = await everywhere(owner_role);
      const mail = (user_id: number, store_id = store) => recipients.workflowEmail(store_id, user_id);

      expect((await recipients.classify(store, [owner])).size).toBe(0);
      expect(await mail(owner)).toContain('@example.com');
      await db.users.update({ where: { id: owner }, data: { state: 'pending_verification' } });
      expect(await mail(owner)).toContain('@example.com');
      await db.users.update({ where: { id: owner }, data: { state: 'inactive' } });
      expect(await mail(owner)).toBeNull();

      expect(await mail(laura)).toContain('@example.com');
      // Sin vínculo: ni un rol común, ni ser dueño en otra tienda, ni de otra organización.
      expect(await mail(await everywhere(role))).toBeNull();
      const elsewhere = await createUser([other_store], owner_role);
      expect(await mail(elsewhere)).toBeNull();
      const foreign_org = await db.organizations.create({
        data: { name: `WB ${run}`, slug: `wb-${run}`, email: `wb-${run}@example.com`, state: 'active' } as never,
        select: { id: true },
      });
      const foreigner = await everywhere(owner_role);
      await db.users.update({ where: { id: foreigner }, data: { organization_id: foreign_org.id } });
      expect(await mail(foreigner)).toBeNull();
    });

    it('sin confirmación de Meta no se repite; un rechazo temporal sí, y no gasta cupo', async () => {
      await connect(laura, newPhone());
      await wants(laura);
      const failure = (error_code: string, retryable: boolean) =>
        ({ status: 'failed', provider: 'meta_cloud', error_code, error_message: 'x', retryable }) as SendResult;

      meta.send.mockResolvedValueOnce(failure('TIMEOUT', false));
      await announce((await createOrder()).id);
      await dispatch();
      expect((await deliveries(laura))[0].status).toBe('failed');
      expect((await usage.view(store)).messages).toBe(1);

      meta.send.mockResolvedValueOnce(failure('RATE_LIMITED', true));
      await announce((await createOrder()).id);
      await dispatch();
      const [, second] = await deliveries(laura);
      expect(second).toMatchObject({ status: 'pending', attempts: 1 });
      expect((await usage.view(store)).messages).toBe(1);
      await db.notification_deliveries.update({ where: { id: second.id }, data: { next_attempt_at: new Date(0) } });
      await dispatch();
      expect((await deliveries(laura))[1].status).toBe('sent');
      expect((await usage.view(store)).messages).toBe(2);
    });

    it('una plantilla que Meta pasó a publicidad deja de enviarse', async () => {
      await connect(laura, newPhone());
      await wants(laura);
      const template = { name: VENDIX_WHATSAPP_TEMPLATES.new_order.name, language: 'es' };
      await templates.applyMetaUpdate({ ...template, category: 'MARKETING' });
      try {
        await announce((await createOrder()).id);
        await dispatch();
        expect(notices()).toHaveLength(0);
      } finally {
        await templates.applyMetaUpdate({ ...template, category: 'UTILITY' });
      }
    });

    it('un aviso viejo no llega tarde al encender de nuevo', async () => {
      await connect(laura, newPhone());
      await wants(laura);
      await announce((await createOrder()).id);
      await db.notification_deliveries.updateMany({
        where: { user_id: laura },
        data: { created_at: new Date(Date.now() - 25 * 3_600_000) },
      });
      await dispatch();
      expect((await deliveries(laura))[0].status).toBe('skipped');
    });
  });

  describe('cierre de caja con PDF, por la cola de QUI-1379 (S10, S11)', () => {
    it('llega una vez al celular conectado, con el resumen y el PDF en el mismo mensaje', async () => {
      const phone = newPhone();
      await connect(laura, phone);
      expect((await list.list(CLOSE)).vendix_whatsapp).toEqual({ available: true });
      const added = await addToCloses(laura);
      expect(added).toMatchObject({ channel: 'whatsapp', status: 'active', blocked: null });
      expect(added.address).toBe(`***${phone.slice(-4)}`);

      expect(await closes.enqueue(CLOSE, store, 1, { blind_close: false })).toBe(1);
      expect(await closes.enqueue(CLOSE, store, 1, { blind_close: false })).toBe(0);
      await dispatchCloses();
      await dispatchCloses();

      expect(notices()).toHaveLength(1);
      const [message, from] = notices()[0];
      expect(message.to).toBe(phone);
      expect(from.phone_number_id).toBe(`1${run}`);
      expect(message.template.header_media).toMatchObject({
        type: 'document',
        media_id: 'media-1',
        filename: 'cierre-caja-1.pdf',
      });
      expect(message.template.variables).toEqual([
        expect.stringMatching(/^Tienda centro/),
        'Caja 1',
        'Ana',
        '$100',
        '$98',
        'Faltante $2',
      ]);
      expect(store_channel.send).not.toHaveBeenCalled();
      expect((await usage.view(store)).messages).toBe(1);
      // En la tienda el celular se ve enmascarado, también para quien administra.
      expect((await closes.list(store, CLOSE, 1))[0].address).toBe(`***${phone.slice(-4)}`);
    });

    it('lo que Meta no entregó se ve como fallido en el cierre y se puede reenviar', async () => {
      await connect(laura, newPhone());
      await addToCloses(laura);
      await closes.enqueue(CLOSE, store, 2, {});
      await dispatchCloses();
      const [row] = await closeRows(laura);
      expect(row).toMatchObject({ status: 'sent', provider_message_id: expect.any(String) });
      const done = await inbound.process(
        { type: 'status', message_id: row.provider_message_id!, status: 'failed', category: null, error: 'x', retryable: false, opted_out: false },
        false,
      );
      expect(done).toBe(true);
      expect((await closeRows(laura))[0].status).toBe('failed');
      expect((await usage.view(store)).messages).toBe(0);
      expect(await closes.resend(CLOSE, store, 2, laura)).toBe(1);
      await dispatchCloses();
      expect(notices()).toHaveLength(2);
    });

    it('un fallo pasajero que Meta informa después se reintenta solo y no gasta doble cupo', async () => {
      await connect(laura, newPhone());
      await addToCloses(laura);
      await closes.enqueue(CLOSE, store, 12, {});
      await dispatchCloses();
      const [row] = await closeRows(laura);
      await inbound.process(
        { type: 'status', message_id: row.provider_message_id!, status: 'failed', category: null, error: 'x', retryable: true, opted_out: false },
        false,
      );
      expect((await closeRows(laura))[0].status).toBe('pending');
      await db.notice_recipient_deliveries.update({ where: { id: row.id }, data: { next_attempt_at: new Date(0) } });
      await dispatchCloses();
      expect(notices()).toHaveLength(2);
      const [again] = await closeRows(laura);
      expect(again.status).toBe('sent');
      expect(again.provider_message_id).not.toBe(row.provider_message_id);
      expect((await usage.view(store)).messages).toBe(1);
    });

    it('un cierre interrumpido queda sin confirmar y se puede reenviar', async () => {
      await connect(laura, newPhone());
      await addToCloses(laura);
      await closes.enqueue(CLOSE, store, 13, {});
      const [row] = await closeRows(laura);
      await db.platform_whatsapp_messages.create({
        data: {
          reference: `notice:${CLOSE}:detail:${row.id}`, direction: 'outbound', status: 'sending', kind: `notice:${CLOSE}`, store_id: store,
        },
      });
      await dispatchCloses();
      expect(notices()).toHaveLength(0);
      expect((await closeRows(laura))[0]).toMatchObject({ status: 'failed', error: 'WhatsApp no confirmó la entrega.' });
      expect(await closes.resend(CLOSE, store, 13, laura)).toBe(1);
      await dispatchCloses();
      expect(notices()).toHaveLength(1);
    });

    it('no le llega a quien no puede ver los valores ni en un cierre a ciegas a quien no administra', async () => {
      const bare = await db.roles.create({ data: { name: `wa_vend_${++sequence}_${run}`, organization_id: org } as never });
      const seller = await createUser([store], bare.id);
      await connect(seller, newPhone());
      expect((await addToCloses(seller)).blocked).toBe(VENDIX_NOTICE_BLOCKED.no_permission);
      await connect(laura, newPhone());
      await addToCloses(laura);

      await closes.enqueue(CLOSE, store, 3, { blind_close: true });
      expect((await closeRows(laura))[0]).toMatchObject({ status: 'skipped', error: NOTICE_BLOCKED.admins_only });
      await closes.enqueue(CLOSE, store, 4, { blind_close: false });
      expect((await closeRows(seller)).map((row) => row.status)).toEqual(['skipped', 'skipped']);
      await dispatchCloses();
      expect(notices()).toHaveLength(1);
    });

    it('se revisa al enviar: sin conexión, de baja o con el canal apagado no sale', async () => {
      const changes = [
        (user: number) => links.unlinkSelf(user),
        (user: number) => links.setReceiving(user, false),
        () => stores.setEnabled(store, false, 0),
      ];
      for (const [index, change] of changes.entries()) {
        const user = await createUser([store]);
        await connect(user, newPhone());
        await addToCloses(user);
        await closes.enqueue(CLOSE, store, 10 + index, {});
        await change(user);
        await dispatchCloses();
        expect([index, (await closeRows(user)).at(-1)!.status]).toEqual([index, 'skipped']);
      }
      expect(notices()).toHaveLength(0);
    });

    it('sin celular conectado no se agrega, y nadie de otra tienda', async () => {
      expect(await code(addToCloses(laura))).toBe('VENDIX_WHATSAPP_NOT_LINKED');
      const outsider = await createUser([other_store]);
      await connect(outsider, newPhone(), other_store);
      expect(await code(addToCloses(outsider))).toBe('NOTICE_RECIPIENT_USER_INVALID');
      await stores.setEnabled(store, false, 0);
      expect(await code(addToCloses(laura))).toBe('VENDIX_WHATSAPP_UNAVAILABLE');
    });

    it('espera el fin del horario sin mensajes sin gastar intentos', async () => {
      await connect(laura, newPhone());
      await addToCloses(laura);
      const clock = (ms: number) => new Date(Date.now() - 5 * 3_600_000 + ms).toISOString().slice(11, 16);
      await links.setQuietHours(laura, { enabled: true, start: clock(-3_600_000), end: clock(3_600_000) });
      await closes.enqueue(CLOSE, store, 5, {});
      await dispatchCloses();
      const [row] = await closeRows(laura);
      expect(row).toMatchObject({ status: 'pending', attempts: 0, error: null });
      expect(row.next_attempt_at.getTime()).toBeGreaterThan(Date.now() + 50 * 60_000);
      expect(notices()).toHaveLength(0);
    });

    it('quien recibe el cierre puede pedirlo también en su horario sin mensajes; nace apagado', async () => {
      await connect(laura, newPhone());
      const mine_close = async () =>
        (await preferences.list(store, laura)).find(({ key }) => key === 'cash_close');
      expect(await mine_close()).toBeUndefined();
      expect(await code(preferences.update(store, laura, 'cash_close', { always: true }))).toBe(
        'VENDIX_WHATSAPP_NOTICE_INVALID',
      );
      await addToCloses(laura);
      expect(await mine_close()).toMatchObject({ enabled: true, always: false, chosen_by_store: true });
      // La persona no lo enciende ni lo apaga: lo elige la tienda.
      expect(await code(preferences.update(store, laura, 'cash_close', { enabled: false }))).toBe(
        'VENDIX_WHATSAPP_NOTICE_INVALID',
      );
      await preferences.update(store, laura, 'cash_close', { always: true });
      const clock = (ms: number) => new Date(Date.now() - 5 * 3_600_000 + ms).toISOString().slice(11, 16);
      await links.setQuietHours(laura, { enabled: true, start: clock(-3_600_000), end: clock(3_600_000) });
      await closes.enqueue(CLOSE, store, 12, {});
      await dispatchCloses();
      expect((await closeRows(laura)).at(-1)!.status).toBe('sent');
      expect(notices()).toHaveLength(1);
    });

    it('si el PDF no sube, reintenta y no gasta cupo ni duplica', async () => {
      await connect(laura, newPhone());
      await addToCloses(laura);
      upload.mockRejectedValueOnce(new Error('Meta no respondió.'));
      await closes.enqueue(CLOSE, store, 6, {});
      await dispatchCloses();
      expect((await closeRows(laura))[0]).toMatchObject({ status: 'pending', attempts: 1 });
      expect((await usage.view(store)).messages).toBe(0);
      await db.notice_recipient_deliveries.updateMany({
        where: { status: 'pending' },
        data: { next_attempt_at: new Date(0) },
      });
      await dispatchCloses();
      expect(notices()).toHaveLength(1);
      expect((await closeRows(laura))[0].status).toBe('sent');
    });

    it('quien recibe el cierre no recibe además el aviso de diferencia de esa caja', async () => {
      await connect(laura, newPhone());
      await wants(laura, 'cash_discrepancy');
      await addToCloses(laura);
      const register = await db.cash_registers.create({
        data: { store_id: store, name: 'Caja 2', code: `C${++sequence}` } as never,
      });
      const session = await db.cash_register_sessions.create({
        data: { store_id: store, cash_register_id: register.id, opened_by: laura, opening_amount: 0 } as never,
      });
      await closes.enqueue(CLOSE, store, session.id, {});
      await outbox.enqueue({
        store_id: store,
        type: 'cash_session_discrepancy',
        flow_key: 'cash_session_discrepancy',
        data: { session_id: session.id, difference: -2000 },
      });
      expect(await deliveries(laura)).toHaveLength(1);
      // Mientras el cierre no salga, la diferencia espera sin gastar intentos.
      await dispatch();
      expect((await deliveries(laura))[0]).toMatchObject({ status: 'pending', attempts: 0, error: WAITING_FOR_CLOSE });
      await dispatchCloses();
      await retryNow();
      expect((await deliveries(laura))[0].status).toBe('skipped');
      expect(notices()).toHaveLength(1);
    });

    it('si el cierre no puede salir, la diferencia de caja sí llega', async () => {
      await connect(laura, newPhone());
      await wants(laura, 'cash_discrepancy');
      await addToCloses(laura);
      const register = await db.cash_registers.create({
        data: { store_id: store, name: 'Caja 4', code: `C${++sequence}` } as never,
      });
      const session = await db.cash_register_sessions.create({
        data: { store_id: store, cash_register_id: register.id, opened_by: laura, opening_amount: 0 } as never,
      });
      const pause = (status: string) =>
        db.platform_whatsapp_templates.updateMany({
          where: { name: VENDIX_WHATSAPP_TEMPLATES.cash_close.name },
          data: { status },
        });
      await closes.enqueue(CLOSE, store, session.id, {});
      await outbox.enqueue({
        store_id: store,
        type: 'cash_session_discrepancy',
        flow_key: 'cash_session_discrepancy',
        data: { session_id: session.id, difference: -2000 },
      });
      await pause('PAUSED');
      try {
        await dispatch();
        await dispatchCloses();
      } finally {
        await pause('APPROVED');
      }
      expect((await closeRows(laura)).at(-1)!.status).toBe('failed');
      await retryNow();
      expect((await deliveries(laura))[0].status).toBe('sent');
      expect(notices()).toHaveLength(1);
      expect(notices()[0][0].template.name).toBe(VENDIX_WHATSAPP_TEMPLATES.cash_discrepancy.name);
    });

    it('la diferencia marcada «Enviar siempre» sale ya aunque el cierre espere el fin del horario', async () => {
      await connect(laura, newPhone());
      await wants(laura, 'cash_discrepancy', store, true);
      await addToCloses(laura);
      const clock = (ms: number) => new Date(Date.now() - 5 * 3_600_000 + ms).toISOString().slice(11, 16);
      await links.setQuietHours(laura, { enabled: true, start: clock(-3_600_000), end: clock(3_600_000) });
      const register = await db.cash_registers.create({
        data: { store_id: store, name: 'Caja 3', code: `C${++sequence}` } as never,
      });
      const session = await db.cash_register_sessions.create({
        data: { store_id: store, cash_register_id: register.id, opened_by: laura, opening_amount: 0 } as never,
      });
      await closes.enqueue(CLOSE, store, session.id, {});
      await outbox.enqueue({
        store_id: store,
        type: 'cash_session_discrepancy',
        flow_key: 'cash_session_discrepancy',
        data: { session_id: session.id, difference: -2000 },
      });
      await dispatch();
      await dispatchCloses();
      expect((await deliveries(laura)).at(-1)!.status).toBe('sent');
      expect((await closeRows(laura)).at(-1)!.status).toBe('pending');
      expect(notices()).toHaveLength(1);
    });

    it('con el cierre y la diferencia en «Enviar siempre» llega un solo mensaje', async () => {
      await connect(laura, newPhone());
      await wants(laura, 'cash_discrepancy', store, true);
      await addToCloses(laura);
      await preferences.update(store, laura, 'cash_close', { always: true });
      const clock = (ms: number) => new Date(Date.now() - 5 * 3_600_000 + ms).toISOString().slice(11, 16);
      await links.setQuietHours(laura, { enabled: true, start: clock(-3_600_000), end: clock(3_600_000) });
      const register = await db.cash_registers.create({
        data: { store_id: store, name: 'Caja 5', code: `C${++sequence}` } as never,
      });
      const session = await db.cash_register_sessions.create({
        data: { store_id: store, cash_register_id: register.id, opened_by: laura, opening_amount: 0 } as never,
      });
      await closes.enqueue(CLOSE, store, session.id, {});
      await outbox.enqueue({
        store_id: store,
        type: 'cash_session_discrepancy',
        flow_key: 'cash_session_discrepancy',
        data: { session_id: session.id, difference: -2000 },
      });
      await dispatch();
      await dispatchCloses();
      await retryNow();
      expect((await closeRows(laura)).at(-1)!.status).toBe('sent');
      expect((await deliveries(laura)).at(-1)!.status).toBe('skipped');
      expect(notices()).toHaveLength(1);
      expect(notices()[0][0].template.name).toBe(VENDIX_WHATSAPP_TEMPLATES.cash_close.name);
    });

    it('«Dejar de recibir» abre la página que lo quita; para volver acepta desde su correo', async () => {
      await connect(laura, newPhone());
      const { id } = await addToCloses(laura);
      await closes.enqueue(CLOSE, store, 7, {});
      await dispatchCloses();
      const token = notices()[0][0].template.buttons[0].value;
      const controller = new VendixWhatsappLinkController(prisma, env as never, notice_links);
      const { url } = await controller.settings(token);
      const link = notice_links.verify(new URL(url).searchParams.get('t'), ['stop']);
      expect(link).toEqual({ kind: 'stop', store_id: store, id });
      expect(await list.stop(link!)).toBe(true);
      expect(await closes.enqueue(CLOSE, store, 8, {})).toBe(0);

      email.sendEmail.mockClear();
      expect(await addToCloses(laura)).toMatchObject({ status: 'pending' });
      expect(email.sendEmail.mock.calls[0][0]).toMatch(/@example\.com$/);
      expect(notices()).toHaveLength(1);
    });

    it('al llegar al tope el cierre no sale y se avisa una vez', async () => {
      await stores.updateByVendix(store, { monthly_limit: 0 }, null);
      await connect(laura, newPhone());
      await addToCloses(laura);
      await closes.enqueue(CLOSE, store, 9, {});
      await closes.enqueue(CLOSE, store, 11, {});
      await dispatchCloses();
      expect(notices()).toHaveLength(0);
      expect((await closeRows(laura)).map((row) => row.status)).toEqual(['failed', 'failed']);
      expect(admins.createForStoreAdmins).toHaveBeenCalledTimes(1);
    });
  });

  describe('tope mensual por tienda', () => {
    it('súper administrador encuentra por nombre una tienda que aún no lo usa, para fijarle un tope', async () => {
      const { name } = await db.stores.findUniqueOrThrow({ where: { id: other_store }, select: { name: true } });
      await db.platform_whatsapp_store_settings.deleteMany({ where: { store_id: other_store } });
      // La base puede traer tiendas de otras corridas: se recorren todas las páginas.
      const find = async (search?: string) => {
        for (let page = 1; ; page++) {
          const { data, total } = await stores.listForVendix(page, 100, search);
          const row = data.find((item) => item.store_id === other_store);
          if (row || page * 100 >= total) return row;
        }
      };
      expect(await find()).toBeUndefined();
      expect(await find(` ${name.toUpperCase()} `)).toMatchObject({
        organization_name: `WA ${run}`,
        enabled: false,
        monthly_limit: null,
      });
      await stores.updateByVendix(other_store, { monthly_limit: 7 }, null);
      expect(await find()).toMatchObject({ enabled: false, monthly_limit: 7, effective_limit: 7 });
      await db.platform_whatsapp_store_settings.deleteMany({ where: { store_id: other_store } });
    });

    it('envíos simultáneos nunca lo pasan', async () => {
      await stores.updateByVendix(store, { monthly_limit: 5 }, null);
      const period = usage.period();
      const results = await Promise.all(
        Array.from({ length: 20 }, () => usage.reserve(store, period, 0.002)),
      );
      expect(results.filter(Boolean)).toHaveLength(5);
      expect(await usage.view(store)).toMatchObject({ messages: 5, monthly_limit: 5, limit_reached: true });
      expect((await usage.view(other_store)).messages).toBe(0);
    });

    it('al llegar se avisa una sola vez y no sale nada más', async () => {
      await stores.updateByVendix(store, { monthly_limit: 1 }, null);
      await connect(laura, newPhone());
      await wants(laura);
      for (let i = 0; i < 3; i++) await announce((await createOrder()).id);
      await dispatch();
      expect(notices()).toHaveLength(1);
      expect((await deliveries(laura)).map((d) => d.status).sort()).toEqual(['sent', 'skipped', 'skipped']);
      expect(admins.createForStoreAdmins).toHaveBeenCalledTimes(1);
      expect(admins.createForStoreAdmins.mock.calls[0].slice(0, 2)).toEqual([store, 'vendix_whatsapp_limit_reached']);
      // El cierre por este canal no tiene otra salida: el aviso lo dice.
      expect(admins.createForStoreAdmins.mock.calls[0][3]).toContain('cierres de caja');
    });

    it('la recompensa de Vendix sale con el tope lleno y no lo gasta (QUI-1531)', async () => {
      await stores.updateByVendix(store, { monthly_limit: 0 }, null);
      await connect(laura, newPhone());
      const link = await links.receivingLink(laura);
      meta.send.mockClear();
      const outcome = await sender.sendNotice({
        reference: `reward:${run}`,
        kind: 'reward',
        store_id: store,
        user_id: laura,
        link_id: link!.id,
        to: link!.phone,
        template: 'reward',
        variables: ['Centro', '15 días más del plan Pro', 'Recomendó Vendix'],
        path: '/admin/subscription',
        outside_store_limit: true,
      });
      expect(outcome.status).toBe('sent');
      expect(notices()).toHaveLength(1);
      expect((await usage.view(store)).messages).toBe(0);
    });

    it('lo que Meta no entregó se devuelve una vez; un estado viejo no retrocede', async () => {
      await connect(laura, newPhone());
      await wants(laura);
      await announce((await createOrder()).id);
      await dispatch();
      const sent = await db.platform_whatsapp_messages.findFirstOrThrow({
        where: { store_id: store, kind: 'notice:new_order' },
      });
      const status = (value: 'delivered' | 'failed' | 'sent') =>
        inbound.process(
          { type: 'status', message_id: sent.provider_message_id!, status: value, category: null, error: null, retryable: false, opted_out: false },
          false,
        );
      await status('failed');
      await status('failed');
      expect((await usage.view(store)).messages).toBe(0);
      await status('sent');
      expect((await db.platform_whatsapp_messages.findUniqueOrThrow({ where: { id: sent.id } })).status).toBe('failed');
    });
  });

  it('«Ver detalle» lleva a la tienda del aviso y vence', async () => {
    const hostname = `wa-${run}.example.com`;
    await db.domain_settings.create({
      data: { hostname, store_id: store, app_type: 'STORE_ADMIN', status: 'active', is_primary: true, config: {} } as never,
    });
    await connect(laura, newPhone());
    await wants(laura);
    const order = await createOrder();
    await announce(order.id);
    await dispatch();
    const token = notices()[0][0].template.buttons[0].value;
    const controller = new VendixWhatsappLinkController(prisma, env as never, notice_links);
    // Tocar un botón cuenta como uso: quien solo lee sus avisos sigue conectado.
    await db.platform_whatsapp_links.updateMany({ where: { user_id: laura }, data: { last_used_at: new Date(0) } });
    expect(await controller.detail(token)).toMatchObject({ url: `https://${hostname}/admin/orders/${order.id}` });
    const used = await links.activeLink(laura);
    expect(used!.last_used_at.getTime()).toBeGreaterThan(Date.now() - 60_000);
    expect(await controller.settings(token)).toMatchObject({ url: `https://${hostname}/admin/my-notifications` });
    await db.platform_whatsapp_messages.updateMany({
      where: { link_token: token },
      data: { link_expires_at: new Date(0) },
    });
    expect(await controller.detail(token)).toMatchObject({ url: 'https://vendix.test' });
  });
});
