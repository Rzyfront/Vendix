import { RequestContextService } from '@common/context/request-context.service';
import { StorePrismaService } from '../../../../../prisma/services/store-prisma.service';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../../../../testing/destructive-e2e.guard';
import type { CampaignResult } from './campaign-recipients.sql';
import { CrmCampaignHistoryService } from './crm-campaign-history.service';
import { CrmCampaignsService } from './crm-campaigns.service';

const CROWD = 5000;
const DAY = 86_400_000;
const T0 = new Date('2026-12-01T15:00:00.000Z');
const after = (days: number) => new Date(T0.getTime() + days * DAY);

/**
 * QUI-1482 — Como dueño de una tienda, quiero ver quién recibió, leyó y
 * contestó cada campaña, con cifras que siempre cuadren con la lista.
 */
describeDestructiveE2E('Resultados de un envío de campaña (QUI-1482)', () => {
  jest.setTimeout(60_000);
  const prisma = new StorePrismaService();
  const db = prisma.withoutScope();
  const none = {} as never;
  const campaigns = new CrmCampaignsService(
    prisma, { canReadContact: () => true } as never, none, none, none, none, none, none, none, none, none,
  );
  const history = new CrmCampaignHistoryService(prisma, campaigns, none, none, none);
  const run = Date.now();
  let organizationId: number;
  let store: number;
  let other: number;
  let sequence = 0;

  const asOwner = <T>(work: () => Promise<T>, storeId = store) =>
    RequestContextService.runIsolated(
      { store_id: storeId, organization_id: organizationId, user_id: 1, is_super_admin: false, is_owner: true } as never,
      work,
    );
  const newStore = async () => {
    const tag = `camp-${run}-${++sequence}`;
    return (
      await db.stores.create({
        data: { name: tag, slug: tag, organization_id: organizationId, timezone: 'America/Bogota' },
      })
    ).id;
  };
  const newChat = async (name: string, storeId = store) => {
    const tag = `camp-${run}-${++sequence}`;
    const user = await db.users.create({
      data: { first_name: name, last_name: 'Prueba', email: `${tag}@example.com`, username: tag, password: 'x', organization_id: organizationId },
    });
    await db.store_users.create({ data: { store_id: storeId, user_id: user.id } });
    const chat = await db.crm_conversations.create({
      data: { store_id: storeId, customer_id: user.id, channel: 'whatsapp', contact_address: tag },
    });
    return { customer: user.id, chat: chat.id, store: storeId };
  };
  type Chat = Awaited<ReturnType<typeof newChat>>;
  const newCampaign = async (name: string, started_at: Date, data: object = {}, storeId = store) =>
    (
      await db.crm_campaigns.create({
        data: { store_id: storeId, name, channel: 'whatsapp', template_name: 'promo', status: 'sent', started_at, ...data },
      })
    ).id;
  const sent = (to: Chat, campaign_id: number, status: string, sent_at: Date | null, data: object = {}) =>
    db.crm_messages.create({
      data: {
        store_id: to.store, conversation_id: to.chat, campaign_id, direction: 'outbound', channel: 'whatsapp',
        status: status as never, provider: 'meta_cloud', sent_at, created_at: sent_at ?? T0, ...data,
      },
    });
  const wrote = (from: Chat, at: Date, body: string | null = 'Hola', data: object = {}) =>
    db.crm_messages.create({
      data: {
        store_id: from.store, conversation_id: from.chat, direction: 'inbound', channel: 'whatsapp',
        status: 'delivered', provider: 'meta_cloud', body, sent_at: at, created_at: at, ...data,
      },
    });
  const names = async (id: number, result?: CampaignResult, search?: string) => {
    const page = await asOwner(() => campaigns.recipients(id, { result, search, limit: 100 }));
    expect(page.total).toBe(page.data.length);
    return page.data.map((row) => row.customer?.first_name);
  };

  beforeAll(async () => {
    assertDisposableDatabase();
    const tag = `camp-${run}`;
    organizationId = (
      await db.organizations.create({ data: { name: tag, slug: tag, email: `${tag}@example.com` } })
    ).id;
    store = await newStore();
    other = await newStore();
  });
  afterAll(async () => {
    await db.$disconnect();
  });

  it('cada cifra es igual a su lista, y no leyeron + leyeron sin contestar + contestaron = enviados', async () => {
    const campaign = await newCampaign('Navidad', T0);
    const [ana, beto, caro, dora, elsa, fabio] = await Promise.all(
      ['Ana', 'Beto', 'Caro', 'Dora', 'Elsa', 'Fabio'].map((name) => newChat(name)),
    );
    await sent(ana, campaign, 'read', T0);
    await sent(beto, campaign, 'read', T0);
    await sent(caro, campaign, 'delivered', T0);
    await sent(dora, campaign, 'sent', T0);
    await sent(elsa, campaign, 'failed', null, { error_code: 'PROVIDER_ERROR' });
    await sent(fabio, campaign, 'queued', null);
    await wrote(ana, after(-1), 'Antes de la campaña');
    await wrote(ana, after(1), 'Me interesa');
    await wrote(ana, after(2), 'Sigo esperando');
    // Answers without read receipts: answered, not read.
    await wrote(caro, after(3), 'Quiero uno');
    await wrote(elsa, after(1), 'No me llegó nada');

    const detail = await asOwner(() => history.get(campaign));
    expect(detail).toMatchObject({
      recipients_total: 6, recipients_sent: 4, recipients_delivered: 3, recipients_read: 2,
      recipients_failed: 1, recipients_pending: 1,
    });
    expect(detail.metrics).toMatchObject({ replied: 2, unread: 1, read_no_reply: 1, opted_out: 0 });

    const figures: Array<[CampaignResult, number]> = [
      ['sent', 4], ['delivered', 3], ['read', 2], ['failed', 1], ['pending', 1],
      ['replied', 2], ['unread', 1], ['read_no_reply', 1], ['no_reply', 2],
    ];
    for (const [result, count] of figures) expect(await names(campaign, result)).toHaveLength(count);
    expect(await names(campaign, 'replied')).toEqual(expect.arrayContaining(['Ana', 'Caro']));
    expect(await names(campaign, 'read_no_reply')).toEqual(['Beto']);
    expect(await names(campaign, 'unread')).toEqual(['Dora']);
    expect(await names(campaign, undefined, 'BETO pru')).toEqual(['Beto']);
    expect(await names(campaign, undefined, '%')).toEqual([]);
    // A company is shown by its legal name, so it is found by it.
    await db.users.update({ where: { id: dora.customer }, data: { first_name: '', last_name: '', legal_name: 'Panadería Sol' } });
    expect(await names(campaign, undefined, 'panadería')).toEqual(['Panadería Sol']);

    const { data } = await asOwner(() => campaigns.recipients(campaign, { search: 'ana' }));
    expect(data[0]).toMatchObject({ reply_text: 'Me interesa', replied_at: after(1), conversation_id: ana.chat });
  });

  it('con dos campañas la respuesta cuenta para la última, y pasados 7 días no cuenta', async () => {
    const first = await newCampaign('Primera', T0);
    const second = await newCampaign('Segunda', after(2));
    const [both, late, limit] = await Promise.all(['Doble', 'Tarde', 'Justo'].map((name) => newChat(name)));
    await sent(both, first, 'read', T0);
    await sent(both, second, 'delivered', after(2));
    await wrote(both, after(3));
    await sent(late, first, 'read', T0);
    await wrote(late, after(7.01));
    await sent(limit, first, 'read', T0);
    await wrote(limit, after(7));

    expect(await names(first, 'replied')).toEqual(['Justo']);
    expect(await names(second, 'replied')).toEqual(['Doble']);
  });

  it('una campaña que no le llegó no le quita la respuesta a la anterior', async () => {
    const first = await newCampaign('Llegó', T0);
    const failed = await newCampaign('No llegó', after(1));
    const chat = await newChat('Gina');
    await sent(chat, first, 'delivered', T0);
    await sent(chat, failed, 'failed', after(1));
    await wrote(chat, after(2));
    expect(await names(first, 'replied')).toEqual(['Gina']);
    expect(await names(failed, 'replied')).toEqual([]);
  });

  it('muestra quién se dio de baja por la campaña; lo que cambia la tienda no cuenta', async () => {
    const campaign = await newCampaign('Bajas', T0);
    const [left, byStore, old] = await Promise.all(['Baja', 'Tienda', 'Historico'].map((name) => newChat(name)));
    for (const chat of [left, byStore, old]) await sent(chat, campaign, 'delivered', T0);
    const event = (chat: Chat, source: string) =>
      db.crm_consent_events.create({
        data: { store_id: store, customer_id: chat.customer, consent: 'whatsapp', new_value: 'opted_out', source, created_at: after(1) },
      });
    await event(left, 'whatsapp_button');
    await event(byStore, 'customer_form');
    // Before the history of permissions existed.
    await db.store_users.updateMany({
      where: { store_id: store, user_id: old.customer },
      data: { whatsapp_consent: 'opted_out', consent_updated_at: after(1) },
    });
    expect(await names(campaign, 'opted_out')).toEqual(['Baja', 'Historico']);
    expect((await asOwner(() => history.get(campaign))).metrics.opted_out).toBe(2);
  });

  it('pedir la baja y las respuestas automáticas no son contestar; lo que escriba después sí', async () => {
    const campaign = await newCampaign('Sin respuesta', T0);
    const people = ['Texto', 'Marca', 'Boton', 'Fuera', 'Despues', 'Foto', 'Frase', 'Parar', 'Salir'];
    const [text, mark, button, away, later, photo, phrase, halt, leave] = await Promise.all(people.map((name) => newChat(name)));
    for (const chat of [text, mark, button, away, later, photo, phrase, halt, leave]) await sent(chat, campaign, 'read', T0);
    // Before the mark existed only the text tells it, with accents, spaces and signs.
    await wrote(text, after(1), ' No  más. \n');
    await wrote(text, after(1.1), 'Stop!');
    await wrote(mark, after(1), 'BAJA', { origin_key: 'whatsapp_keyword' });
    await wrote(button, after(1), 'Ya no quiero', { origin_key: 'whatsapp_button' });
    await wrote(away, after(1), 'Estoy fuera de la oficina', { origin_key: 'email_auto_reply' });
    await wrote(later, after(1), 'BAJA', { origin_key: 'whatsapp_keyword' });
    await wrote(later, after(2), 'Perdón, ¿tienen talla M?');
    await wrote(photo, after(1), null);
    await wrote(phrase, after(1), 'No más rápido, por favor');
    await wrote(halt, after(1), 'Parar');
    await wrote(leave, after(1), 'SALIR', { origin_key: 'whatsapp_keyword' });
    for (const chat of [mark, later]) {
      await db.crm_consent_events.create({
        data: { store_id: store, customer_id: chat.customer, consent: 'whatsapp', new_value: 'opted_out', source: 'whatsapp_keyword', created_at: after(1) },
      });
    }

    expect(await names(campaign, 'replied')).toEqual(['Despues', 'Foto', 'Frase']);
    // Writing it is enough to count as an opt-out, with or without a recorded change of permission.
    expect(await names(campaign, 'opted_out')).toEqual(['Texto', 'Marca', 'Boton', 'Despues', 'Parar', 'Salir']);
    const { data } = await asOwner(() => campaigns.recipients(campaign, { search: 'despues' }));
    expect(data[0]).toMatchObject({ reply_text: 'Perdón, ¿tienen talla M?', replied_at: after(2) });

    const { metrics } = await asOwner(() => history.get(campaign));
    expect(metrics).toMatchObject({ replied: 3, read_no_reply: 6, opted_out: 6 });
    // Who opted out is never followed up, and each figure is what gets created.
    expect(metrics.follow_up).toEqual({ unread: 0, read_no_reply: 1, no_reply: 1, replied: 2 });
    for (const group of ['unread', 'read_no_reply', 'no_reply', 'replied'] as const) {
      const customers = await asOwner(() => campaigns.customersWith({ id: campaign, channel: 'whatsapp' }, group));
      expect(customers).toHaveLength(metrics.follow_up[group]);
      expect(customers).not.toEqual(expect.arrayContaining([mark.customer]));
      expect(customers).not.toEqual(expect.arrayContaining([later.customer]));
    }
  });

  it('un envío viejo cerrado con 0 y 0 aparece con sus cifras verdaderas', async () => {
    const campaign = await newCampaign('Vieja', T0, {
      recipients_total: 1, recipients_sent: 0, recipients_failed: 0, finished_at: T0,
    });
    // The delivery was told, and the send itself never was.
    await sent(await newChat('Hugo'), campaign, 'delivered', null, { delivered_at: after(0.01) });
    const { data } = await asOwner(() => history.list({ search: 'Vieja' }));
    expect(data).toEqual([
      expect.objectContaining({ id: campaign, status: 'sent', recipients_total: 1, recipients_sent: 1, recipients_delivered: 1, recipients_failed: 0 }),
    ]);
    // Also by the name of a customer who is in the send.
    const byCustomer = await asOwner(() => history.list({ search: 'hugo prueba' }));
    expect(byCustomer.data.map((row) => row.id)).toEqual([campaign]);
  });

  it('el historial no trae prediseñadas, borradores ni lo de otra tienda, y filtra por estado y fecha', async () => {
    const scheduled = await newCampaign('Filtro programada', T0, { status: 'scheduled', started_at: null, scheduled_at: new Date('2027-01-05T03:00:00.000Z') });
    const cancelled = await newCampaign('Filtro cancelada', T0, { status: 'cancelled', started_at: null, scheduled_at: after(3) });
    await newCampaign('Filtro borrador', T0, { status: 'draft', started_at: null });
    await newCampaign('Filtro guardada', T0, { status: 'draft', is_prepared: true, started_at: null });
    await newCampaign('Filtro descartada', T0, { status: 'cancelled', started_at: null });
    const foreign = await newCampaign('Filtro ajena', T0, {}, other);

    const ids = async (query: object) =>
      (await asOwner(() => history.list({ search: 'Filtro', ...query }))).data.map((row) => row.id);
    expect(await ids({})).toEqual([scheduled, cancelled]);
    expect(await ids({ status: 'cancelled' })).toEqual([cancelled]);
    // 10 p. m. of January 4 in Bogota.
    expect(await ids({ date_from: '2027-01-04', date_to: '2027-01-04' })).toEqual([scheduled]);
    await expect(asOwner(() => history.get(foreign))).rejects.toMatchObject({ errorCode: 'CRM_CAMPAIGN_001' });
  });

  it('con miles de destinatarios el detalle y su lista responden rápido', async () => {
    const campaign = await newCampaign('Masiva', T0);
    await db.$executeRaw`
      WITH people AS (
        INSERT INTO "users" ("username", "email", "password", "first_name", "last_name", "organization_id", "updated_at")
        SELECT ${`masa-${run}-`}::text || n, ${`masa-${run}-`}::text || n || '@example.com', 'x', 'Relleno', 'Masa', ${organizationId}::int, NOW()
        FROM generate_series(1, ${CROWD}::int) n RETURNING "id"
      ), chats AS (
        INSERT INTO "crm_conversations" ("store_id", "customer_id", "channel", "contact_address")
        SELECT ${store}::int, "id", 'whatsapp', ${`masa-${run}-`}::text || "id" FROM people RETURNING "id"
      ), sends AS (
        INSERT INTO "crm_messages" ("store_id", "conversation_id", "campaign_id", "direction", "channel", "status", "provider", "sent_at", "created_at")
        SELECT ${store}::int, "id", ${campaign}::int, 'outbound', 'whatsapp', 'read', 'meta_cloud', ${T0}::timestamp, ${T0}::timestamp FROM chats
      )
      INSERT INTO "crm_messages" ("store_id", "conversation_id", "direction", "channel", "status", "provider", "sent_at", "created_at")
      SELECT ${store}::int, "id", 'inbound', 'whatsapp', 'delivered', 'meta_cloud', ${after(1)}::timestamp, ${after(1)}::timestamp
      FROM chats WHERE "id" % 2 = 0`;
    await db.$executeRawUnsafe('ANALYZE "crm_messages", "crm_conversations"');

    const started = Date.now();
    const detail = await asOwner(() => history.get(campaign));
    const page = await asOwner(() => campaigns.recipients(campaign, { result: 'replied', page: 40, limit: 25 }));
    const elapsed = Date.now() - started;
    expect(detail.metrics.sent).toBe(CROWD);
    expect(page.total).toBe(detail.metrics.replied);
    expect(page.total).toBe(CROWD / 2);
    expect(page.data).toHaveLength(25);
    expect(elapsed).toBeLessThan(3000);
  });
});
