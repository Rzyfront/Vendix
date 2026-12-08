import { Logger } from '@nestjs/common';
import { gzipSync } from 'zlib';
import { Workbook } from 'exceljs';
import { RequestContextService } from '@common/context/request-context.service';
import {
  CrmEmailsService,
  MAX_EXPORT_ROWS,
  SIGNED_URL_TTL_SECONDS,
  hasRemoteImages,
  isSafeHref,
  storeKey,
  emailAssetsSource,
  removeOpenTrackingPixel,
  rewriteInlineImages,
  stripActiveContent,
} from './crm-emails.service';

// The shared node_modules lacks nodemailer (plan D31): only the token is needed.
jest.mock('../../../../../email/email.service', () => ({
  EmailService: class EmailService {},
}));

const STORE_A = 10;
const STORE_B = 20;
const OWNER_A = 1;
const SELLER_A = 2;
const OWNER_B = 9;
const CUSTOMER_A = 4;

type Row = Record<string, any>;

function conversation(id: number, store_id: number, extra: Row = {}): Row {
  return {
    id,
    store_id,
    channel: 'email',
    contact_address: `cliente${id}@correo.co`,
    customer_id: null,
    assigned_user_id: null,
    ...extra,
  };
}

function email(id: number, conversation_id: number, store_id: number, extra: Row = {}): Row {
  return {
    id,
    store_id,
    conversation_id,
    direction: 'outbound',
    channel: 'email',
    status: 'sent',
    subject: `Asunto ${id}`,
    origin: 'notification',
    origin_key: 'invoice_delivery',
    origin_name: null,
    template_key: 'invoice',
    email_template_id: null,
    is_automatic: true,
    html_s3_key: `stores/${store_id}/outbound-email/2026/12/${id}/body.html.gz`,
    storage_status: 'stored',
    content_protected: false,
    status_reason_code: null,
    error_message: null,
    business_ref_type: 'invoice',
    business_ref_id: 77,
    campaign_id: null,
    resent_from_message_id: null,
    created_at: new Date('2026-12-01T10:00:00Z'),
    sent_at: new Date('2026-12-01T10:00:00Z'),
    delivered_at: null,
    read_at: null,
    failed_at: null,
    bounced_at: null,
    sent_by_user_id: null,
    ...extra,
  };
}

function attachment(id: number, message_id: number, store_id: number, extra: Row = {}): Row {
  return {
    id,
    message_id,
    store_id,
    filename: `Factura-${id}.zip`,
    content_type: 'application/zip',
    size_bytes: 1200,
    content_id: null,
    s3_key: `stores/${store_id}/outbound-email/2026/12/${message_id}/att-${id}.zip`,
    ...extra,
  };
}

/**
 * In-memory stand-in for `StorePrismaService`: like the real scope extension,
 * every read is narrowed to the store of the request context, and the nested
 * `conversation` filter is applied against the conversation rows.
 */
function setup() {
  const conversations: Row[] = [
    conversation(100, STORE_A, { customer_id: CUSTOMER_A }),
    conversation(101, STORE_A, { assigned_user_id: SELLER_A }),
    conversation(102, STORE_A, { contact_address: 'no-es-correo' }),
    conversation(200, STORE_B),
    conversation(103, STORE_A, { channel: 'whatsapp', contact_address: '+573000000000' }),
  ];
  const messages: Row[] = [
    email(1, 100, STORE_A),
    email(2, 101, STORE_A, { origin: 'campaign', origin_key: 'crm_campaign', campaign_id: 5, origin_name: 'Black Friday', is_automatic: false }),
    email(3, 100, STORE_A, { content_protected: true, storage_status: 'protected', html_s3_key: null, body: 'Contenido protegido' }),
    email(4, 100, STORE_A, { storage_status: 'failed', html_s3_key: null }),
    email(5, 100, STORE_A),
    email(6, 100, STORE_A, { origin: 'resend', resent_from_message_id: 1 }),
    email(7, 102, STORE_A),
    email(8, 100, STORE_A, { origin: 'campaign', origin_key: 'crm_campaign', campaign_id: 5, is_automatic: false }),
    email(9, 100, STORE_A, { template_key: null, status: 'bounced', status_reason_code: 'bounce_mailbox_full', error_message: 'El buzón del cliente está lleno.' }),
    email(20, 200, STORE_B),
    { ...email(30, 103, STORE_A), channel: 'whatsapp' },
    email(31, 100, STORE_A, { direction: 'inbound', status: 'received' }),
    // List and filters (P7): 40 is 2026-12-01 23:30 in Bogotá, 41 is 2026-12-02 00:00.
    email(40, 100, STORE_A, { status: 'failed', status_reason_code: 'provider_error', error_message: 'SMTP 554', created_at: new Date('2026-12-02T04:30:00Z'), sent_at: null }),
    email(41, 100, STORE_A, { status: 'sending', created_at: new Date('2026-12-02T05:00:00Z'), sent_at: null }),
    email(42, 100, STORE_A, { status: 'delivered', created_at: new Date('2026-11-30T15:00:00Z'), sent_at: new Date('2026-11-30T15:00:00Z') }),
    email(43, 101, STORE_A, { status: 'read', origin: 'campaign', origin_key: 'crm_campaign', campaign_id: 5, is_automatic: false, created_at: new Date('2026-11-30T16:00:00Z'), sent_at: new Date('2026-11-30T16:00:00Z') }),
  ];
  const attachments: Row[] = [
    attachment(11, 1, STORE_A),
    attachment(12, 1, STORE_A, { filename: 'logo.png', content_type: 'image/png', content_id: '<logo@tienda>', s3_key: 'stores/10/outbound-email/2026/12/1/att-2-logo.png' }),
    attachment(13, 5, STORE_A, { s3_key: null }),
    attachment(21, 20, STORE_B),
    attachment(32, 31, STORE_A, { filename: 'foto-recibo.jpg', content_type: 'image/jpeg', s3_key: 'stores/10/inbound-email/2026/12/31/att-1-foto-recibo.jpg' }),
  ];
  const events: Row[] = [
    { id: 1, store_id: STORE_A, message_id: 1, event_type: 'sent', reason_code: null, reason_text: null, occurred_at: new Date('2026-12-01T10:00:00Z') },
    { id: 2, store_id: STORE_A, message_id: 1, event_type: 'delivered', reason_code: null, reason_text: null, occurred_at: new Date('2026-12-01T10:00:05Z') },
    { id: 3, store_id: STORE_B, message_id: 20, event_type: 'sent', reason_code: null, reason_text: null, occurred_at: new Date('2026-12-01T10:00:00Z') },
  ];
  const storeUsers: Row[] = [
    { store_id: STORE_A, user_id: CUSTOMER_A, email_consent: 'opted_out' },
  ];
  const people = new Map<number, Row>([
    [CUSTOMER_A, { id: CUSTOMER_A, first_name: 'Ana', last_name: 'Cliente' }],
  ]);

  const currentStore = () => RequestContextService.getContext()?.store_id;
  const conversationOf = (row: Row) =>
    conversations.find((c) => c.id === row.conversation_id) as Row;
  const matchesConversation = (row: Row, where: Row | undefined) => {
    if (!where) return true;
    const conv = conversationOf(row);
    return Object.entries(where).every(([key, value]) => conv[key] === value);
  };
  const hydrate = (row: Row) => {
    const conv = conversationOf(row);
    const parent = messages.find((m) => m.id === row.resent_from_message_id);
    return {
      ...row,
      sent_by: null,
      campaign: row.campaign_id ? { id: row.campaign_id, name: 'Campaña 5' } : null,
      resent_from: parent ? { id: parent.id, created_at: parent.created_at } : null,
      conversation: {
        id: conv.id,
        contact_address: conv.contact_address,
        customer_id: conv.customer_id,
        customer: people.get(conv.customer_id) ?? null,
      },
      attachments: attachments
        .filter((a) => a.message_id === row.id)
        .map(({ message_id: _m, store_id: _s, ...rest }) => rest),
    };
  };

  /** Evaluates the `where` shapes of the list: AND/OR, equality, in, ranges, contains and the conversation relation. */
  const matches = (row: Row, where: Row | undefined): boolean =>
    !where ||
    Object.entries(where).every(([key, condition]) => {
      if (key === 'AND') return (condition as Row[]).every((w) => matches(row, w));
      if (key === 'OR') return (condition as Row[]).some((w) => matches(row, w));
      if (key === 'conversation') return matches(conversationOf(row), condition);
      const value = row[key];
      if (condition === null || typeof condition !== 'object' || condition instanceof Date) {
        return (value ?? null) === condition;
      }
      if ('in' in condition) return condition.in.includes(value);
      if ('contains' in condition) {
        return String(value ?? '').toLowerCase().includes(String(condition.contains).toLowerCase());
      }
      // SQL: a NULL column never falls inside a range.
      if (value == null) return false;
      return (
        (condition.gt === undefined || (value != null && value > condition.gt)) &&
        (condition.gte === undefined || value >= condition.gte) &&
        (condition.lte === undefined || value <= condition.lte)
      );
    });
  const listed = (where: Row) =>
    messages
      .filter((m) => m.store_id === currentStore() && matches(m, where))
      .sort((a, b) => b.created_at - a.created_at || b.id - a.id);

  const prisma = {
    store_settings: {
      findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })),
    },
    crm_messages: {
      count: jest.fn(async ({ where }: Row) => listed(where).length),
      findMany: jest.fn(async ({ where, skip = 0, take }: Row) =>
        listed(where)
          .slice(skip, take === undefined ? undefined : skip + take)
          .map((row) => {
            const { attachments: rowAttachments, ...rest } = hydrate(row);
            return { ...rest, _count: { attachments: rowAttachments.length } };
          }),
      ),
      groupBy: jest.fn(async ({ where }: Row) => {
        const counts = new Map<string, number>();
        for (const row of listed(where)) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
        return [...counts].map(([status, all]) => ({ status, _count: { _all: all } }));
      }),
      findFirst: jest.fn(async ({ where }: Row) => {
        // Delivery history of a conversation (r4 H1): no id, latest bounce first.
        if (where.id === undefined) {
          const found = messages
            .filter((m) => m.store_id === currentStore() && matches(m, where))
            .sort((a, b) => (b.bounced_at ?? 0) - (a.bounced_at ?? 0) || b.id - a.id)[0];
          return found ? { id: found.id, bounced_at: found.bounced_at } : null;
        }
        const found = messages.find(
          (m) =>
            m.store_id === currentStore() &&
            m.id === where.id &&
            m.store_id === where.store_id &&
            m.channel === where.channel &&
            (where.direction?.in ?? [where.direction]).includes(m.direction) &&
            matchesConversation(m, where.conversation),
        );
        return found ? hydrate(found) : null;
      }),
    },
    crm_message_events: {
      findMany: jest.fn(async ({ where }: Row) =>
        events
          .filter(
            (e) =>
              e.store_id === currentStore() &&
              e.message_id === where.message_id &&
              e.store_id === where.store_id,
          )
          .map(({ store_id: _s, message_id: _m, ...rest }) => rest),
      ),
      findFirst: jest.fn(async ({ where }: Row) => {
        const found = events.find((e) => {
          const message = messages.find((m) => m.id === e.message_id);
          return (
            e.store_id === currentStore() &&
            e.store_id === where.store_id &&
            e.event_type === where.event_type &&
            !!message &&
            matches(message, where.message)
          );
        });
        return found ? { id: found.id } : null;
      }),
    },
    store_users: {
      findFirst: jest.fn(async ({ where }: Row) =>
        storeUsers.find(
          (s) =>
            s.store_id === currentStore() &&
            s.store_id === where.store_id &&
            s.user_id === where.user_id,
        ) ?? null,
      ),
    },
    stores: {
      findFirst: jest.fn(async () => ({
        name: 'Tienda A',
        organizations: { email: 'hola@tienda-a.co' },
      })),
    },
  };

  const pixel =
    '<img src="https://api.vendix.test/api/public/crm/open?t=abc.def&amp;x=1" width="1" height="1" alt="" style="display:block">';
  const html = `<html><body><img src="cid:logo@tienda"><script>alert(1)</script><p>Factura</p>${pixel}</body></html>`;
  const htmlWithoutPixel = html.replace(pixel, '');
  const s3 = {
    downloadFile: jest.fn(async (key: string) =>
      key.endsWith('.gz') ? gzipSync(Buffer.from(html, 'utf8')) : Buffer.from(`contenido de ${key}`),
    ),
    getPresignedUrl: jest.fn(
      async (key: string, expires: number) => `https://s3.test/${key}?X-Amz-Expires=${expires}&sig=1`,
    ),
  };
  const sent = async (..._args: unknown[]) => ({ success: true, messageId: '<id@ses>' });
  const emailService = {
    sendEmail: jest.fn(sent),
    sendEmailWithAttachments: jest.fn(sent),
  };
  const limiter = { acquire: jest.fn(async () => 'ok'), release: jest.fn(async () => undefined) };
  const audit = { log: jest.fn(async () => undefined) };

  const service = new CrmEmailsService(
    prisma as never,
    s3 as never,
    emailService as never,
    limiter as never,
    audit as never,
  );
  return { service, prisma, s3, emailService, limiter, audit, html, htmlWithoutPixel, messages, events, attachments };
}

async function readSheet(buffer: Buffer): Promise<unknown[][]> {
  const workbook = new Workbook();
  await workbook.xlsx.load(buffer as never);
  const rows: unknown[][] = [];
  workbook.worksheets[0].eachRow((row) => rows.push((row.values as unknown[]).slice(1)));
  return rows;
}

function as(user: 'ownerA' | 'sellerA' | 'ownerB') {
  const contexts = {
    ownerA: { store_id: STORE_A, user_id: OWNER_A, is_owner: true, permissions: [] },
    sellerA: {
      store_id: STORE_A,
      user_id: SELLER_A,
      permissions: ['store:crm_inbox:read', 'store:crm_inbox:manage'],
    },
    ownerB: { store_id: STORE_B, user_id: OWNER_B, is_owner: true, permissions: [] },
  };
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    is_super_admin: false,
    is_owner: false,
    ...contexts[user],
  } as never);
}

const error = (code: string) => expect.objectContaining({ errorCode: code });
const NOT_FOUND = error('CRM_EMAIL_NOT_FOUND');

describe('CrmEmailsService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('lista plana, filtros, conteos y exportación (P7)', () => {
    const ids = async (service: CrmEmailsService, query: Row = {}) =>
      (await service.list(query)).data.map((item) => item.id);

    it('lista solo correos salientes de la tienda, del más nuevo al más viejo, sin HTML ni llaves de S3', async () => {
      const { service } = setup();
      as('ownerA');
      const result = await service.list({});
      expect(result.data.map((item) => item.id)).toEqual([41, 40, 9, 8, 7, 6, 5, 4, 3, 2, 1, 43, 42]);
      expect(result).toMatchObject({ total: 13, page: 1, limit: 25 });
      expect(result.data.find((item) => item.id === 1)).toMatchObject({
        to_address: 'cliente100@correo.co',
        customer: { id: CUSTOMER_A, first_name: 'Ana', last_name: 'Cliente' },
        subject: 'Asunto 1',
        origin: 'notification',
        template_key: 'invoice',
        is_automatic: true,
        attachments_count: 2,
      });
      expect(result.data.find((item) => item.id === 9)).toMatchObject({
        status: 'bounced',
        status_reason: 'El buzón del cliente está lleno.',
        // r1 H4: a fixed notice without a store template says which one it is.
        template_key: null,
        notice_label: 'Factura electrónica',
      });
      expect(result.data.find((item) => item.id === 2)?.notice_label).toBeNull();
      // Campaign without its own name: the campaign's.
      expect(result.data.find((item) => item.id === 8)?.origin_name).toBe('Campaña 5');
      const json = JSON.stringify(result);
      expect(json).not.toContain('s3_key');
      expect(json).not.toContain('outbound-email/');
    });

    it('la tienda B solo ve lo suyo y el vendedor solo lo asignado', async () => {
      const { service } = setup();
      as('ownerB');
      expect(await ids(service)).toEqual([20]);
      as('sellerA');
      expect(await ids(service)).toEqual([2, 43]);
    });

    it('filtra por origen, estado (con en cola y fallidos o rebotados), texto y cliente, combinados', async () => {
      const { service } = setup();
      as('ownerA');
      expect(await ids(service, { origin: 'campaign' })).toEqual([8, 2, 43]);
      expect(await ids(service, { status: 'failed_or_bounced' })).toEqual([40, 9]);
      expect(await ids(service, { status: 'queued' })).toEqual([41]);
      expect(await ids(service, { status: 'read' })).toEqual([43]);
      expect(await ids(service, { q: 'ASUNTO 9' })).toEqual([9]);
      expect(await ids(service, { q: 'cliente101@' })).toEqual([2, 43]);
      expect(await ids(service, { customer_id: CUSTOMER_A })).toEqual([41, 40, 9, 8, 6, 5, 4, 3, 1, 42]);
      expect(await ids(service, { origin: 'campaign', status: 'read', customer_id: CUSTOMER_A })).toEqual([]);
      expect(await ids(service, { origin: 'campaign', status: 'read' })).toEqual([43]);
    });

    it('r7 H17: menos de 3 letras no filtra; la dirección de la conversación solo cuenta sin to_address', async () => {
      const { service, messages } = setup();
      as('ownerA');
      const all = await ids(service);
      expect(await ids(service, { q: 'As' })).toEqual(all);
      // A recorded email searches its own `to_address` (trigram index), not
      // the conversation's address.
      Object.assign(messages.find((m) => m.id === 2)!, { to_address: 'otra@correo.co' });
      expect(await ids(service, { q: 'cliente101@' })).toEqual([43]);
      expect(await ids(service, { q: 'otra@correo' })).toEqual([2]);
    });

    it('r9 H7: los comodines %, _ y \\ se buscan literales y no cuentan para el mínimo de 3', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      const all = await ids(service);
      expect(await ids(service, { q: '___' })).toEqual(all);
      expect(await ids(service, { q: '%%%' })).toEqual(all);
      expect(await ids(service, { q: 'a_%' })).toEqual(all);
      await service.list({ q: 'fe_77%' } as never);
      const where = JSON.stringify(prisma.crm_messages.findMany.mock.calls.at(-1)?.[0]?.where);
      expect(where).toContain('"contains":"fe\\\\_77\\\\%"');
    });

    it('las fechas son días de la tienda (America/Bogota), no de UTC', async () => {
      const { service } = setup();
      as('ownerA');
      expect(await ids(service, { date_from: '2026-12-02' })).toEqual([41]);
      expect(await ids(service, { date_to: '2026-12-01' })).not.toContain(41);
      expect(await ids(service, { date_to: '2026-12-01' })).toContain(40);
      expect(await ids(service, { date_from: '2026-11-30', date_to: '2026-11-30' })).toEqual([43, 42]);
    });

    it('r5 H11 · el rango de fechas usa la fecha que se muestra: envío, o creación si aún no salió', async () => {
      const { service, messages } = setup();
      as('ownerA');
      // Queued on the 1st (Bogotá) but sent on the 3rd: it is listed on the 3rd.
      messages.push(email(44, 100, STORE_A, { created_at: new Date('2026-12-01T20:00:00Z'), sent_at: new Date('2026-12-03T15:00:00Z') }));
      expect(await ids(service, { date_from: '2026-12-03', date_to: '2026-12-03' })).toEqual([44]);
      expect(await ids(service, { date_from: '2026-12-01', date_to: '2026-12-01' })).not.toContain(44);
      // Not sent yet: its creation day counts.
      expect(await ids(service, { date_from: '2026-12-02', date_to: '2026-12-02' })).toEqual([41]);
    });

    it('r5 H3 · cada tarjeta lista las mismas filas que cuenta: enviados incluye entregados y abiertos', async () => {
      const { service } = setup();
      as('ownerA');
      const stats = await service.stats({});
      expect(await ids(service, { status: 'sent' })).toHaveLength(stats.sent);
      expect(await ids(service, { status: 'delivered' })).toHaveLength(stats.delivered);
      expect(await ids(service, { status: 'read' })).toHaveLength(stats.opened);
      expect(await ids(service, { status: 'failed_or_bounced' })).toHaveLength(stats.failed_or_bounced);
      expect(await ids(service, { status: 'queued' })).toHaveLength(stats.queued);
      expect(await ids(service, { status: 'delivered' })).toEqual([43, 42]);
    });

    it('rango invertido o día inexistente: CRM_EMAIL_INVALID_DATE_RANGE sin consultar', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      await expect(service.list({ date_from: '2026-12-03', date_to: '2026-12-01' })).rejects.toEqual(
        error('CRM_EMAIL_INVALID_DATE_RANGE'),
      );
      await expect(service.list({ date_from: '2026-02-30' })).rejects.toEqual(error('CRM_EMAIL_INVALID_DATE_RANGE'));
      expect(prisma.crm_messages.findMany).not.toHaveBeenCalled();
    });

    it('pagina con skip/take y un solo findMany + count (sin consultas por fila)', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      const result = await service.list({ page: 2, limit: 2 });
      expect(result.data.map((item) => item.id)).toEqual([9, 8]);
      expect(result).toMatchObject({ total: 13, page: 2, limit: 2 });
      expect(prisma.crm_messages.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.crm_messages.findMany.mock.calls[0][0]).toMatchObject({ skip: 2, take: 2 });
      expect(prisma.crm_messages.count).toHaveBeenCalledTimes(1);
      expect(prisma.crm_messages.findFirst).not.toHaveBeenCalled();
      expect(prisma.crm_message_events.findMany).not.toHaveBeenCalled();
      // Without dates the store timezone is not read.
      expect(prisma.store_settings.findFirst).not.toHaveBeenCalled();
    });

    it('conteos por estado con los mismos filtros, ignorando el filtro de estado', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      const all = { total: 13, queued: 1, sent: 10, delivered: 2, opened: 1, failed_or_bounced: 2 };
      expect(await service.stats({})).toEqual(all);
      expect(await service.stats({ status: 'failed' })).toEqual(all);
      expect(await service.stats({ origin: 'campaign' })).toEqual({
        total: 3, queued: 0, sent: 3, delivered: 1, opened: 1, failed_or_bounced: 0,
      });
      expect(prisma.crm_messages.groupBy).toHaveBeenCalledTimes(3);
      as('ownerB');
      expect((await service.stats({})).total).toBe(1);
    });

    it('exporta a Excel con los filtros, etiquetas en español y sin contenido', async () => {
      const { service } = setup();
      as('ownerA');
      const { buffer, filename } = await service.exportReport({ status: 'failed_or_bounced' });
      expect(filename).toMatch(/^correos-enviados_\d{4}-\d{2}-\d{2}\.xlsx$/);
      const rows = await readSheet(buffer);
      expect(rows[0]).toEqual([
        'Fecha', 'Destinatario', 'Cliente', 'Asunto', 'Origen', 'Nombre del origen', 'Plantilla',
        'Automático', 'Estado', 'Motivo', 'Adjuntos', 'Enviado por',
      ]);
      expect(rows).toHaveLength(3);
      expect(rows[1].slice(1, 11)).toEqual([
        'cliente100@correo.co', 'Ana Cliente', 'Asunto 40', 'Notificación', '', 'invoice', 'Sí',
        'Fallido', 'No se pudo enviar: el proveedor de correo no respondió.', 0,
      ]);
      expect(rows[2].slice(8, 10)).toEqual(['Rebotado', 'El buzón del cliente está lleno.']);
      expect(rows[2][6]).toBe('Aviso: Factura electrónica');
      expect(JSON.stringify(rows)).not.toContain('outbound-email/');
    });

    it('r7 H10: la exportación queda en la auditoría con los filtros y el número de filas, sin el texto buscado', async () => {
      const { service, audit } = setup();
      as('ownerA');
      await service.exportReport({ status: 'failed_or_bounced', q: 'cliente100@correo.co' });
      expect(audit.log).toHaveBeenCalledWith({
        userId: OWNER_A,
        storeId: STORE_A,
        action: 'VIEW',
        resource: 'crm_messages',
        metadata: {
          reason: 'crm_email.export',
          filters: { status: 'failed_or_bounced', has_search: true },
          rows: 2,
        },
      });
      expect(JSON.stringify(audit.log.mock.calls)).not.toContain('cliente100@');
    });

    it('r7 H18: el Excel muestra y ordena por la hora de envío, como la pantalla y el filtro de fechas', async () => {
      const { service, messages } = setup();
      as('ownerA');
      // Created on 12-01 but left the queue on 12-03: by `created_at` it would
      // go after 40 (12-02) and show the 12-01 date.
      Object.assign(messages.find((m) => m.id === 9)!, { sent_at: new Date('2026-12-03T15:00:00Z') });
      const rows = await readSheet((await service.exportReport({ status: 'failed_or_bounced' })).buffer);
      expect(rows.slice(1).map((row) => row[3])).toEqual(['Asunto 9', 'Asunto 40']);
      expect((rows[1][0] as Date).toISOString().slice(0, 10)).toBe('2026-12-03');
      // Without `sent_at` (never left) the file falls back to `created_at`: 12-01 23:30 in Bogotá.
      expect((rows[2][0] as Date).toISOString().slice(0, 16)).toBe('2026-12-01T23:30');
    });

    it(`con más de ${MAX_EXPORT_ROWS} filas: CRM_EMAIL_EXPORT_TOO_LARGE y no lee filas`, async () => {
      const { service, prisma } = setup();
      as('ownerA');
      prisma.crm_messages.count.mockResolvedValueOnce(MAX_EXPORT_ROWS + 1);
      await expect(service.exportReport({})).rejects.toEqual(error('CRM_EMAIL_EXPORT_TOO_LARGE'));
      expect(prisma.crm_messages.findMany).not.toHaveBeenCalled();
    });

    it('la tienda B exporta solo lo suyo', async () => {
      const { service } = setup();
      as('ownerB');
      const rows = await readSheet((await service.exportReport({})).buffer);
      expect(rows).toHaveLength(2);
      expect(rows[1][1]).toBe('cliente200@correo.co');
    });

    it('ficha del cliente: sus correos; un cliente de otra tienda responde CRM_CUSTOMER_001', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      const result = await service.listForCustomer(CUSTOMER_A, { limit: 3 });
      expect(result.data.map((item) => item.id)).toEqual([41, 40, 9]);
      expect(result.total).toBe(10);
      as('ownerB');
      await expect(service.listForCustomer(CUSTOMER_A, {})).rejects.toEqual(error('CRM_CUSTOMER_001'));
      expect(prisma.crm_messages.findMany).toHaveBeenCalledTimes(1);
    });
  });

  describe('aislamiento entre tiendas y visibilidad', () => {
    it.each([
      ['findOne', (s: CrmEmailsService) => s.findOne(1)],
      ['preview', (s: CrmEmailsService) => s.preview(1)],
      ['attachmentUrl', (s: CrmEmailsService) => s.attachmentUrl(1, 11)],
      ['resend', (s: CrmEmailsService) => s.resend(1)],
    ])('%s: la tienda B no ve el correo de A (404) y no toca S3 ni envía', async (_name, call) => {
      const { service, s3, emailService, limiter } = setup();
      as('ownerB');
      await expect(call(service)).rejects.toEqual(NOT_FOUND);
      expect(s3.downloadFile).not.toHaveBeenCalled();
      expect(s3.getPresignedUrl).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(emailService.sendEmailWithAttachments).not.toHaveBeenCalled();
      expect(limiter.acquire).not.toHaveBeenCalled();
    });

    it('sin store:crm_inbox:assign solo ve correos de conversaciones asignadas', async () => {
      const { service } = setup();
      as('sellerA');
      await expect(service.findOne(1)).rejects.toEqual(NOT_FOUND);
      await expect(service.findOne(2)).resolves.toMatchObject({ id: 2 });
    });

    it('un mensaje que no es correo saliente responde 404', async () => {
      const { service } = setup();
      as('ownerA');
      await expect(service.findOne(30)).rejects.toEqual(NOT_FOUND);
      await expect(service.findOne(31)).rejects.toEqual(NOT_FOUND);
    });

    it('sin tienda en el contexto responde 404', async () => {
      const { service } = setup();
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue(undefined as never);
      await expect(service.findOne(1)).rejects.toEqual(NOT_FOUND);
    });
  });

  describe('detalle', () => {
    it('devuelve origen, estado, historial y adjuntos sin exponer claves de S3', async () => {
      const { service } = setup();
      as('ownerA');
      const detail = await service.findOne(1);
      expect(detail).toMatchObject({
        id: 1,
        subject: 'Asunto 1',
        to_address: 'cliente100@correo.co',
        origin: 'notification',
        is_automatic: true,
        business_ref: { type: 'invoice', id: 77 },
        preview_available: true,
        can_resend: true,
        resend_blocked_reason: null,
        conversation: { id: 100, customer: { first_name: 'Ana' } },
      });
      expect(detail.events.map((e) => e.event_type)).toEqual(['sent', 'delivered']);
      expect(detail.attachments).toEqual([
        // r9 H13: the DIAN ZIP of the invoice says it carries the PDF and the XML.
        {
          id: 11,
          filename: 'Factura-11.zip',
          content_type: 'application/zip',
          size_bytes: 1200,
          inline: false,
          description: 'Factura electrónica (ZIP con el PDF y el XML de la DIAN)',
          available: true,
        },
        { id: 12, filename: 'logo.png', content_type: 'image/png', size_bytes: 1200, inline: true, description: null, available: true },
      ]);
      expect(JSON.stringify(detail)).not.toContain('outbound-email/');
    });

    it('rebotado: motivo en lenguaje simple', async () => {
      const { service } = setup();
      as('ownerA');
      const detail = await service.findOne(9);
      expect(detail.status).toBe('bounced');
      expect(detail.status_reason).toBe('El buzón del cliente está lleno.');
    });

    it('protegido: sin vista previa ni reenvío', async () => {
      const { service } = setup();
      as('ownerA');
      const detail = await service.findOne(3);
      expect(detail).toMatchObject({
        content_protected: true,
        preview_available: false,
        can_resend: false,
        resend_blocked_reason: 'protected',
      });
    });

    it('campaña: nombre de la campaña como origen', async () => {
      const { service } = setup();
      as('ownerA');
      await expect(service.findOne(2)).resolves.toMatchObject({
        origin: 'campaign',
        origin_name: 'Black Friday',
        is_automatic: false,
      });
    });

    it('adjunto sin guardar o dirección inválida: no se puede reenviar', async () => {
      const { service } = setup();
      as('ownerA');
      await expect(service.findOne(5)).resolves.toMatchObject({
        can_resend: false,
        resend_blocked_reason: 'attachment_unavailable',
      });
      await expect(service.findOne(7)).resolves.toMatchObject({
        can_resend: false,
        resend_blocked_reason: 'invalid_address',
      });
    });
  });

  describe('vista previa', () => {
    it('descomprime el HTML, reescribe cid: a URL firmada de 300 s y quita scripts', async () => {
      const { service, s3 } = setup();
      as('ownerA');
      const { html } = await service.preview(1);
      expect(s3.downloadFile).toHaveBeenCalledWith('stores/10/outbound-email/2026/12/1/body.html.gz');
      expect(s3.getPresignedUrl).toHaveBeenCalledWith(
        'stores/10/outbound-email/2026/12/1/att-2-logo.png',
        SIGNED_URL_TTL_SECONDS,
      );
      expect(SIGNED_URL_TTL_SECONDS).toBe(300);
      expect(html).toContain(
        'src="https://s3.test/stores/10/outbound-email/2026/12/1/att-2-logo.png?X-Amz-Expires=300&amp;sig=1"',
      );
      expect(html).not.toContain('cid:');
      expect(html).not.toContain('<script');
      expect(html).toContain('<p>Factura</p>');
    });

    it('informa el origen de las imágenes firmadas y que no hay imágenes remotas (r2 H11)', async () => {
      const { service } = setup();
      as('ownerA');
      await expect(service.preview(1)).resolves.toMatchObject({
        inline_image_origins: ['https://s3.test'],
        remote_images: false,
      });
    });

    it('hasRemoteImages detecta src, srcset, background y url() fuera de los orígenes permitidos (r2 H11)', () => {
      const allowed = ['https://s3.test'];
      expect(hasRemoteImages('<img src="https://s3.test/a.png?x=1">', allowed)).toBe(false);
      expect(hasRemoteImages('<img src="data:image/png;base64,AAA"><a href="https://x.co">x</a>', allowed)).toBe(false);
      expect(hasRemoteImages('<img src="https://tracker.co/p.gif">', allowed)).toBe(true);
      expect(hasRemoteImages("<img srcset='//cdn.co/a.png 2x'>", allowed)).toBe(true);
      expect(hasRemoteImages('<td background="http://img.co/bg.jpg">', allowed)).toBe(true);
      expect(hasRemoteImages('<div style="background-image:url( \'https://img.co/b.png\' )">', allowed)).toBe(true);
    });

    it('r6 H2 · permite la ruta pública de imágenes de Vendix como ruta exacta, no todo su origen', async () => {
      const config = (values: Record<string, string>) => ({ get: (key: string) => values[key] });
      expect(emailAssetsSource(config({ CRM_PUBLIC_API_URL: 'https://vendix.com/api/' }))).toBe(
        'https://vendix.com/api/public/email-assets',
      );
      expect(emailAssetsSource(config({ FRONTEND_URL: 'https://vendix.com' }))).toBe(
        'https://vendix.com/api/public/email-assets',
      );
      // Never widens the policy to plain http nor without a configured base.
      expect(emailAssetsSource(config({ FRONTEND_URL: 'http://localhost:4200' }))).toBeNull();
      expect(emailAssetsSource(config({}))).toBeNull();
      expect(emailAssetsSource(undefined)).toBeNull();

      const allowed = ['https://s3.test', 'https://vendix.com/api/public/email-assets'];
      expect(
        hasRemoteImages('<img src="https://vendix.com/api/public/email-assets?k=organizations%2F1%2Flogo.png&s=x">', allowed),
      ).toBe(false);
      expect(hasRemoteImages('<img src="https://vendix.com/api/other?x=1">', allowed)).toBe(true);
      expect(hasRemoteImages('<img src="https://vendix.com/api/public/email-assets/x.png">', allowed)).toBe(true);

      const { prisma, s3, emailService, limiter, audit } = setup();
      const withConfig = new CrmEmailsService(
        prisma as never,
        s3 as never,
        emailService as never,
        limiter as never,
        audit as never,
        config({ CRM_PUBLIC_API_URL: 'https://vendix.com/api' }) as never,
      );
      as('ownerA');
      await expect(withConfig.preview(1)).resolves.toMatchObject({
        inline_image_origins: ['https://s3.test', 'https://vendix.com/api/public/email-assets'],
        remote_images: false,
      });
    });

    it('quita el píxel de apertura: verlo en la Bandeja no lo marca como abierto', async () => {
      const { service } = setup();
      as('ownerA');
      const { html } = await service.preview(8);
      expect(html).not.toContain('/public/crm/open');
      expect(html).toContain('<p>Factura</p>');
    });

    it('protegido responde 409 sin leer S3', async () => {
      const { service, s3 } = setup();
      as('ownerA');
      await expect(service.preview(3)).rejects.toEqual(error('CRM_EMAIL_CONTENT_PROTECTED'));
      expect(s3.downloadFile).not.toHaveBeenCalled();
    });

    it('contenido no guardado responde 409', async () => {
      const { service } = setup();
      as('ownerA');
      await expect(service.preview(4)).rejects.toEqual(error('CRM_EMAIL_CONTENT_UNAVAILABLE'));
    });

    it('S3 caído responde 409 con mensaje claro', async () => {
      const { service, s3 } = setup();
      as('ownerA');
      s3.downloadFile.mockRejectedValueOnce(new Error('S3 down'));
      await expect(service.preview(1)).rejects.toEqual(error('CRM_EMAIL_CONTENT_UNAVAILABLE'));
    });
  });

  describe('URL de adjunto', () => {
    it('firma 300 s con nombre de descarga y no devuelve la clave', async () => {
      const { service, s3 } = setup();
      as('ownerA');
      const result = await service.attachmentUrl(1, 11);
      expect(s3.getPresignedUrl).toHaveBeenCalledWith(
        'stores/10/outbound-email/2026/12/1/att-11.zip',
        300,
        { downloadName: 'Factura-11.zip' },
      );
      expect(result).toEqual({
        url: expect.stringContaining('X-Amz-Expires=300'),
        filename: 'Factura-11.zip',
        content_type: 'application/zip',
        expires_in: 300,
      });
      expect(Object.keys(result)).not.toContain('s3_key');
    });

    it('adjunto de otro correo u otra tienda responde 404', async () => {
      const { service, s3 } = setup();
      as('ownerA');
      await expect(service.attachmentUrl(1, 13)).rejects.toEqual(NOT_FOUND);
      await expect(service.attachmentUrl(1, 21)).rejects.toEqual(NOT_FOUND);
      expect(s3.getPresignedUrl).not.toHaveBeenCalled();
    });

    it('r9 N1: una llave de S3 fuera del prefijo de la tienda nunca se firma (409)', async () => {
      const { service, s3, attachments } = setup();
      as('ownerA');
      Object.assign(attachments.find((a) => a.id === 11)!, { s3_key: 'stores/20/outbound-email/2026/12/9/att-1.zip' });
      await expect(service.attachmentUrl(1, 11)).rejects.toEqual(error('CRM_EMAIL_ATTACHMENT_UNAVAILABLE'));
      expect(s3.getPresignedUrl).not.toHaveBeenCalled();
      expect(storeKey(10, 'stores/10/inbound-email/x.jpg')).toBe('stores/10/inbound-email/x.jpg');
      expect(() => storeKey(10, 'stores/100/x')).toThrow();
      expect(() => storeKey(10, 'stores/10/../20/x')).toThrow();
    });

    it('adjunto sin guardar responde 409', async () => {
      const { service } = setup();
      as('ownerA');
      await expect(service.attachmentUrl(5, 13)).rejects.toEqual(
        error('CRM_EMAIL_ATTACHMENT_UNAVAILABLE'),
      );
    });

    it('adjunto de una respuesta del cliente: se firma igual; la tienda B no lo ve', async () => {
      const { service, s3 } = setup();
      as('ownerA');
      await expect(service.attachmentUrl(31, 32)).resolves.toMatchObject({
        filename: 'foto-recibo.jpg',
        expires_in: 300,
      });
      expect(s3.getPresignedUrl).toHaveBeenCalledWith(
        'stores/10/inbound-email/2026/12/31/att-1-foto-recibo.jpg',
        300,
        { downloadName: 'foto-recibo.jpg' },
      );
      as('ownerB');
      await expect(service.attachmentUrl(31, 32)).rejects.toEqual(NOT_FOUND);
    });

    it('una respuesta del cliente no tiene vista previa ni reenvío (404)', async () => {
      const { service, emailService } = setup();
      as('ownerA');
      await expect(service.preview(31)).rejects.toEqual(NOT_FOUND);
      await expect(service.resend(31)).rejects.toEqual(NOT_FOUND);
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });
  });

  describe('reenviar', () => {
    it('envía el mismo asunto, HTML (sin píxel de apertura) y adjuntos al mismo destinatario, enlazado al original', async () => {
      const { service, emailService, limiter, htmlWithoutPixel: html } = setup();
      as('ownerA');
      const result = await service.resend(1);

      expect(limiter.acquire).toHaveBeenCalledWith(STORE_A, OWNER_A, 1);
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(emailService.sendEmailWithAttachments).toHaveBeenCalledWith(
        'cliente100@correo.co',
        'Asunto 1',
        html,
        [
          {
            filename: 'Factura-11.zip',
            contentType: 'application/zip',
            content: Buffer.from('contenido de stores/10/outbound-email/2026/12/1/att-11.zip'),
          },
          {
            filename: 'logo.png',
            contentType: 'image/png',
            content: Buffer.from('contenido de stores/10/outbound-email/2026/12/1/att-2-logo.png'),
            cid: '<logo@tienda>',
          },
        ],
        undefined,
        { name: 'Tienda A', email: 'hola@tienda-a.co' },
        {
          outbound_log: {
            store_id: STORE_A,
            origin: 'resend',
            origin_key: 'invoice_delivery',
            template_key: 'invoice',
            customer_id: CUSTOMER_A,
            business_ref: { type: 'invoice', id: 77 },
            sent_by_user_id: OWNER_A,
            resent_from_message_id: 1,
          },
        },
      );
      expect(result).toEqual({
        resent: true,
        to_address: 'cliente100@correo.co',
        resent_from_message_id: 1,
        conversation_id: 100,
      });
    });

    it('reenviar un reenvío queda enlazado al correo original', async () => {
      const { service, emailService, limiter } = setup();
      as('ownerA');
      await service.resend(6);
      expect(limiter.acquire).toHaveBeenCalledWith(STORE_A, OWNER_A, 1);
      const options = emailService.sendEmail.mock.calls[0][5] as Row;
      expect(options.outbound_log).toMatchObject({ origin: 'resend', resent_from_message_id: 1 });
    });

    it.each([
      [3, 'CRM_EMAIL_CONTENT_PROTECTED'],
      [4, 'CRM_EMAIL_RESEND_UNAVAILABLE'],
      [5, 'CRM_EMAIL_RESEND_UNAVAILABLE'],
      [7, 'CRM_EMAIL_RESEND_UNAVAILABLE'],
    ])('correo %s no reenviable responde %s sin consumir cupo ni enviar', async (id, code) => {
      const { service, emailService, limiter } = setup();
      as('ownerA');
      await expect(service.resend(id)).rejects.toEqual(error(code));
      expect(limiter.acquire).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(emailService.sendEmailWithAttachments).not.toHaveBeenCalled();
    });

    it('campaña a un cliente que se dio de baja: rechazo', async () => {
      const { service, emailService } = setup();
      as('ownerA');
      await expect(service.resend(8)).rejects.toEqual(error('CRM_EMAIL_RESEND_OPTED_OUT'));
      expect(emailService.sendEmail).not.toHaveBeenCalled();
    });

    it.each([
      ['un correo de flujo', { origin: 'flow', origin_key: 'workflow_email', origin_name: 'Promo de cumpleaños' }],
      ['el reenvío de un correo de flujo', { origin: 'resend', origin_key: 'workflow_email', resent_from_message_id: 1 }],
    ])('r3 H12: %s a un cliente que se dio de baja: rechazo (un flujo puede ser de marketing)', async (_label, extra) => {
      const { service, emailService, messages } = setup();
      messages.push(email(44, 100, STORE_A, extra));
      as('ownerA');
      await expect(service.resend(44)).rejects.toEqual(error('CRM_EMAIL_RESEND_OPTED_OUT'));
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(emailService.sendEmailWithAttachments).not.toHaveBeenCalled();
    });

    describe('r4 H1: historial de entrega de la dirección', () => {
      const bouncedAt = new Date('2026-12-03T10:00:00Z');

      it.each(['bounce_no_email', 'bounce_suppressed', 'bounce_permanent'])(
        'rebote permanente (%s) en la conversación: rechazo sin gastar cupo ni enviar, y el detalle lo explica',
        async (code) => {
          const { service, emailService, limiter, messages } = setup();
          messages.push(email(45, 100, STORE_A, { status: 'bounced', status_reason_code: code, bounced_at: bouncedAt }));
          as('ownerA');
          await expect(service.resend(1)).rejects.toEqual(error('CRM_EMAIL_RESEND_BOUNCED'));
          expect(limiter.acquire).not.toHaveBeenCalled();
          expect(emailService.sendEmail).not.toHaveBeenCalled();
          expect(emailService.sendEmailWithAttachments).not.toHaveBeenCalled();
          await expect(service.findOne(1)).resolves.toMatchObject({
            can_resend: false,
            resend_blocked_reason: 'bounced_permanent',
          });
        },
      );

      it('queja (marcado como no deseado) en la conversación: rechazo sin enviar', async () => {
        const { service, emailService, limiter, events } = setup();
        events.push({ id: 9, store_id: STORE_A, message_id: 5, event_type: 'complained', reason_code: 'complaint', reason_text: null, occurred_at: bouncedAt });
        as('ownerA');
        await expect(service.resend(1)).rejects.toEqual(error('CRM_EMAIL_RESEND_COMPLAINED'));
        expect(limiter.acquire).not.toHaveBeenCalled();
        expect(emailService.sendEmailWithAttachments).not.toHaveBeenCalled();
        await expect(service.findOne(1)).resolves.toMatchObject({
          can_resend: false,
          resend_blocked_reason: 'complained',
        });
      });

      it('rebote temporal (buzón lleno) no bloquea el reenvío', async () => {
        const { service, emailService } = setup();
        as('ownerA');
        // Fixture 9 of conversation 100 bounced with bounce_mailbox_full.
        await expect(service.resend(1)).resolves.toMatchObject({ resent: true });
        expect(emailService.sendEmailWithAttachments).toHaveBeenCalledTimes(1);
      });

      it('rebote permanente seguido de una entrega a la misma dirección: se reenvía', async () => {
        const { service, emailService, messages } = setup();
        messages.push(
          email(45, 100, STORE_A, { status: 'bounced', status_reason_code: 'bounce_no_email', bounced_at: bouncedAt }),
          email(46, 100, STORE_A, { status: 'delivered', delivered_at: new Date('2026-12-04T10:00:00Z') }),
        );
        as('ownerA');
        await expect(service.resend(1)).resolves.toMatchObject({ resent: true });
        expect(emailService.sendEmailWithAttachments).toHaveBeenCalledTimes(1);
      });

      it('el rebote o la queja de otra conversación (otra dirección) no bloquea', async () => {
        const { service, emailService, messages, events } = setup();
        messages.push(email(45, 101, STORE_A, { status: 'bounced', status_reason_code: 'bounce_no_email', bounced_at: bouncedAt }));
        events.push({ id: 9, store_id: STORE_A, message_id: 2, event_type: 'complained', reason_code: 'complaint', reason_text: null, occurred_at: bouncedAt });
        as('ownerA');
        await expect(service.resend(1)).resolves.toMatchObject({ resent: true });
        expect(emailService.sendEmailWithAttachments).toHaveBeenCalledTimes(1);
      });
    });

    it('transaccional al mismo cliente dado de baja de marketing: se reenvía', async () => {
      const { service, emailService } = setup();
      as('ownerA');
      await expect(service.resend(1)).resolves.toMatchObject({ resent: true });
      expect(emailService.sendEmailWithAttachments).toHaveBeenCalledTimes(1);
    });

    it.each(['cooldown', 'original_limit', 'user_limit'])(
      'límite %s: 429 sin enviar',
      async (limit) => {
        const { service, emailService, limiter } = setup();
        as('ownerA');
        limiter.acquire.mockResolvedValueOnce(limit);
        await expect(service.resend(1)).rejects.toEqual(error('CRM_EMAIL_RESEND_RATE_LIMITED'));
        expect(emailService.sendEmailWithAttachments).not.toHaveBeenCalled();
      },
    );

    it('el proveedor rechaza: 502 (el registro lo deja como fallido) y devuelve el cupo del asesor', async () => {
      const { service, emailService, limiter } = setup();
      as('ownerA');
      emailService.sendEmailWithAttachments.mockResolvedValueOnce({ success: false, error: 'boom' } as never);
      await expect(service.resend(1)).rejects.toEqual(error('CRM_EMAIL_RESEND_FAILED'));
      expect(limiter.release).toHaveBeenCalledWith(STORE_A, OWNER_A, 1);
    });

    it('r7 H10: el reenvío queda en la auditoría con el asesor y la dirección enmascarada; un fallo no', async () => {
      const { service, emailService, audit } = setup();
      as('ownerA');
      await service.resend(1);
      expect(audit.log).toHaveBeenCalledTimes(1);
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: OWNER_A,
          storeId: STORE_A,
          resource: 'crm_messages',
          resourceId: 1,
          newValues: { resent_from_message_id: 1, to: expect.not.stringContaining('cliente100@') },
          metadata: expect.objectContaining({ reason: 'crm_email.resend' }),
        }),
      );
      emailService.sendEmailWithAttachments.mockResolvedValueOnce({ success: false, error: 'boom' } as never);
      await expect(service.resend(1)).rejects.toEqual(error('CRM_EMAIL_RESEND_FAILED'));
      expect(audit.log).toHaveBeenCalledTimes(1);
    });

    it('adjunto que ya no está en S3: 409 sin enviar y devuelve el cupo de reenvío', async () => {
      const { service, s3, emailService, limiter } = setup();
      as('ownerA');
      s3.downloadFile.mockImplementation(async (key: string) => {
        if (key.endsWith('.gz')) return gzipSync(Buffer.from('<p>x</p>'));
        throw new Error('NoSuchKey');
      });
      await expect(service.resend(1)).rejects.toEqual(error('CRM_EMAIL_RESEND_UNAVAILABLE'));
      expect(emailService.sendEmailWithAttachments).not.toHaveBeenCalled();
      expect(limiter.release).toHaveBeenCalledWith(STORE_A, OWNER_A, 1);
    });

    it('r5 H8 · sin cupo no lee S3: un doble clic o un abuso no descargan el contenido', async () => {
      const { service, s3, emailService, limiter } = setup();
      as('ownerA');
      limiter.acquire.mockResolvedValueOnce('store_limit' as never);
      await expect(service.resend(1)).rejects.toEqual(error('CRM_EMAIL_RESEND_RATE_LIMITED'));
      expect(s3.downloadFile).not.toHaveBeenCalled();
      expect(emailService.sendEmailWithAttachments).not.toHaveBeenCalled();
      expect(limiter.release).not.toHaveBeenCalled();
    });

    it('r5 H7 · un correo que sigue en cola o en envío no se reenvía: 409 sin cupo ni S3', async () => {
      const { service, s3, emailService, limiter, messages } = setup();
      as('ownerA');
      messages.push(email(45, 100, STORE_A, { status: 'queued', sent_at: null }));
      await expect(service.findOne(41)).resolves.toMatchObject({ can_resend: false, resend_blocked_reason: 'in_progress' });
      await expect(service.findOne(45)).resolves.toMatchObject({ can_resend: false, resend_blocked_reason: 'in_progress' });
      await expect(service.resend(41)).rejects.toEqual(error('CRM_EMAIL_RESEND_IN_PROGRESS'));
      await expect(service.resend(45)).rejects.toEqual(error('CRM_EMAIL_RESEND_IN_PROGRESS'));
      expect(limiter.acquire).not.toHaveBeenCalled();
      expect(s3.downloadFile).not.toHaveBeenCalled();
      expect(emailService.sendEmail).not.toHaveBeenCalled();
      expect(emailService.sendEmailWithAttachments).not.toHaveBeenCalled();
    });

    it('el vendedor no puede reenviar un correo de una conversación que no ve', async () => {
      const { service, emailService } = setup();
      as('sellerA');
      await expect(service.resend(1)).rejects.toEqual(NOT_FOUND);
      expect(emailService.sendEmailWithAttachments).not.toHaveBeenCalled();
    });
  });
});

describe('rewriteInlineImages / stripActiveContent / removeOpenTrackingPixel', () => {
  it('quita solo la imagen del píxel de apertura', () => {
    expect(
      removeOpenTrackingPixel(
        '<p>Hola</p><IMG width="1" src=\'https://x.co/api/public/crm/open?t=a%2Eb\'><img src="https://x.co/logo.png">',
      ),
    ).toBe('<p>Hola</p><img src="https://x.co/logo.png">');
  });

  it('reescribe solo los cid conocidos, sin distinguir mayúsculas ni <>', () => {
    const urls = new Map([['logo@tienda', 'https://s3.test/a?x=1&y=2']]);
    expect(
      rewriteInlineImages('<img src="cid:LOGO@tienda"><img src=\'cid:otro\'>', urls),
    ).toBe('<img src="https://s3.test/a?x=1&amp;y=2"><img src=\'cid:otro\'>');
    expect(rewriteInlineImages('background:url(cid:logo@tienda)', urls)).toBe(
      'background:url(https://s3.test/a?x=1&y=2)',
    );
  });

  it('quita scripts, iframes y meta refresh y deja el resto', () => {
    const html =
      '<meta http-equiv="refresh" content="0;url=https://x"><SCRIPT src="x.js"></SCRIPT><iframe src="https://x"></iframe><table><tr><td style="color:red">Hola</td></tr></table>';
    expect(stripActiveContent(html)).toBe(
      '<table><tr><td style="color:red">Hola</td></tr></table>',
    );
  });

  it('quita bloques activos con su contenido y deja intactas las etiquetas parecidas (r8 H1)', () => {
    expect(
      stripActiveContent(
        '<object data="x"><param name="a"></object><embed src="x"><frame src="x">' +
          '<script-card>ok</script-card><Script>a()</script >' +
          '<iframe src="x" /><p>dentro</p></iframe><p>fin</p>',
      ),
    ).toBe('<script-card>ok</script-card><p>fin</p>');
    // Unclosed: only the opening tag goes; the rest is shown as text.
    expect(stripActiveContent('<p>a</p><script src="x.js">b')).toBe('<p>a</p>b');
    // Not a closing tag: `</scripts>` does not end the script.
    expect(stripActiveContent('<script>a</scripts>b</script>c')).toBe('c');
  });

  it('r9 N7: quita los href que no son web, correo o teléfono, también ocultos con entidades o espacios', () => {
    expect(
      stripActiveContent(
        '<a href="javascript:alert(1)">a</a><a HREF=\'data:text/html,x\'>b</a>' +
          '<a href="jav&#x09;ascript:x">c</a><a href=" java\tscript:x">d</a>' +
          '<svg><a xlink:href="javascript:x">e</a></svg>',
      ),
    ).toBe(
      '<a target="_blank" rel="noopener noreferrer">a</a><a target="_blank" rel="noopener noreferrer">b</a>' +
        '<a target="_blank" rel="noopener noreferrer">c</a><a target="_blank" rel="noopener noreferrer">d</a>' +
        '<svg><a target="_blank" rel="noopener noreferrer">e</a></svg>',
    );
    expect(
      stripActiveContent(
        '<a href="https://tienda.co/p?x=a:b">w</a><a href=mailto:ana@correo.co>m</a><a href="tel:+57300">t</a><a href="#arriba">f</a>',
      ),
    ).toBe(
      '<a target="_blank" rel="noopener noreferrer" href="https://tienda.co/p?x=a:b">w</a>' +
        '<a target="_blank" rel="noopener noreferrer" href=mailto:ana@correo.co>m</a>' +
        '<a target="_blank" rel="noopener noreferrer" href="tel:+57300">t</a>' +
        '<a target="_blank" rel="noopener noreferrer" href="#arriba">f</a>',
    );
    expect(isSafeHref('HTTPS://x.co')).toBe(true);
    expect(isSafeHref('pedido/77?a=b:c')).toBe(true);
    expect(isSafeHref('vbscript:x')).toBe(false);
  });

  it('abre todo enlace en otra pestaña aunque el correo diga target="_self" (r8 H8)', () => {
    expect(
      stripActiveContent(
        '<A HREF="https://x.co" target="_self">a</A><area href="/b" target=_parent><abbr>c</abbr>',
      ),
    ).toBe(
      '<a target="_blank" rel="noopener noreferrer" HREF="https://x.co" target="_self">a</A>' +
        '<area target="_blank" rel="noopener noreferrer" href="/b" target=_parent><abbr>c</abbr>',
    );
  });

  it('procesa 1 MB de etiquetas sin cerrar en menos de 200 ms (r8 H1)', () => {
    // Closed tags of unclosed blocks, then tags that never close, plus a
    // long run of spaces after `src=` (`hasRemoteImages`).
    const hostile = [
      '<script>'.repeat(30_000),
      '<iframe>'.repeat(20_000),
      '<img alt=x>'.repeat(20_000),
      '<object>'.repeat(10_000),
      '<a href=x>'.repeat(20_000),
      '<script '.repeat(20_000),
      '<img '.repeat(20_000),
    ].join('');
    const spaces = `src=${' '.repeat(500_000)}x`;
    expect(hostile.length).toBeGreaterThan(1_000_000);
    const started = Date.now();
    stripActiveContent(removeOpenTrackingPixel(hostile));
    stripActiveContent(removeOpenTrackingPixel(`${hostile}>`));
    expect(hasRemoteImages(spaces, [])).toBe(false);
    expect(Date.now() - started).toBeLessThan(200);
  });
});
