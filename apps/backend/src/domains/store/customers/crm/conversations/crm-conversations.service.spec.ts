import { Logger } from '@nestjs/common';
import { firstValueFrom, take, toArray } from 'rxjs';
import { Subject } from 'rxjs';
import { RequestContextService } from '@common/context/request-context.service';
import { CrmConversationsService } from './crm-conversations.service';
import { CrmInboxEvent } from '../../../../../messaging/events/crm-inbox-events.service';
import { ErrorCodes, VendixHttpException } from '../../../../../common/errors';

/**
 * In-memory stand-in for `StorePrismaService`. Like the real scope extension
 * (pinned in `store-prisma.crm-inbox.spec.ts`), every read and write is
 * narrowed to the store of the request context, so these tests exercise the
 * service exactly as it runs behind the extension.
 */
const STORE_A = 10;
const STORE_B = 20;
const OWNER_A = 1;
const SELLER_A = 2;
const OTHER_SELLER_A = 3;
const CUSTOMER_A = 4;
const OWNER_B = 9;
const WAITER_A = 6;

const HOUR = 60 * 60 * 1000;

type Row = Record<string, any>;

function matches(row: Row | null | undefined, where: Row | undefined): boolean {
  if (!where) return true;
  if (!row) return false;
  return Object.entries(where).every(([key, condition]) => {
    if (key === 'AND') return (condition as Row[]).every((w) => matches(row, w));
    if (key === 'OR') return (condition as Row[]).some((w) => matches(row, w));
    const value = row[key];
    if (
      condition === null ||
      typeof condition !== 'object' ||
      condition instanceof Date
    ) {
      return (value ?? null) === condition;
    }
    if ('some' in condition) {
      return (value ?? []).some((item: Row) => matches(item, condition.some));
    }
    if ('in' in condition) return condition.in.includes(value);
    if ('notIn' in condition) return !condition.notIn.includes(value);
    if ('gte' in condition || 'lte' in condition) {
      return (
        (condition.gte === undefined || value >= condition.gte) &&
        (condition.lte === undefined || value <= condition.lte)
      );
    }
    if ('not' in condition) return (value ?? null) !== condition.not;
    if ('lt' in condition) return value < condition.lt;
    if ('gt' in condition) return value > condition.gt;
    if ('contains' in condition) {
      return String(value ?? '')
        .toLowerCase()
        .includes(String(condition.contains).toLowerCase());
    }
    return matches(value, condition);
  });
}

function scopedTable(rows: Row[], people: Map<number, Row>) {
  const store = () => RequestContextService.getContext()?.store_id;
  const visible = (where?: Row) =>
    rows.filter((row) => row.store_id === store() && matches(row, where));
  const hydrate = (row: Row) => ({
    ...row,
    customer: people.get(row.customer_id) ?? null,
    assigned_user: people.get(row.assigned_user_id) ?? null,
    sent_by: people.get(row.sent_by_user_id) ?? null,
    campaign: row.campaign ?? null,
    attachments: row.attachments ?? [],
  });
  const sortById = (list: Row[], orderBy: unknown) => {
    const desc = JSON.stringify(orderBy ?? '').includes('desc');
    return [...list].sort((a, b) => (desc ? b.id - a.id : a.id - b.id));
  };
  return {
    rows,
    findFirst: jest.fn(async ({ where, orderBy }: Row = {}) => {
      const found = sortById(visible(where), orderBy)[0];
      return found ? hydrate(found) : null;
    }),
    findMany: jest.fn(async ({ where, orderBy, skip = 0, take }: Row = {}) =>
      sortById(visible(where), orderBy)
        .slice(skip, take === undefined ? undefined : skip + take)
        .map(hydrate),
    ),
    count: jest.fn(async ({ where }: Row = {}) => visible(where).length),
    /** By `conversation_id` with the `_max` of one field, as the row marks ask. */
    groupBy: jest.fn(async ({ where, _max }: Row) => {
      const field = Object.keys(_max)[0];
      const groups = new Map<number, unknown>();
      for (const row of visible(where)) {
        const max = groups.get(row.conversation_id) as never;
        if (max === undefined || row[field] > max) groups.set(row.conversation_id, row[field]);
      }
      return [...groups].map(([conversation_id, value]) => ({
        conversation_id,
        _max: { [field]: value },
      }));
    }),
    updateMany: jest.fn(async ({ where, data }: Row) => {
      const targets = visible(where);
      targets.forEach((row) => Object.assign(row, data));
      return { count: targets.length };
    }),
    create: jest.fn(async ({ data }: Row) => {
      const row = {
        id: rows.length ? Math.max(...rows.map((r) => r.id)) + 1 : 1,
        is_automatic: false, // column default
        ...data,
        store_id: store(),
      };
      rows.push(row);
      return hydrate(row);
    }),
  };
}

/** Roles as the seed leaves them: who can open the inbox. */
const ROLE_PERMISSIONS: Record<string, string[]> = {
  owner: ['store:crm_inbox:read', 'store:crm_inbox:manage', 'store:crm_inbox:assign'],
  employee: ['store:crm_inbox:read', 'store:crm_inbox:manage'],
  cashier: ['store:crm_inbox:read', 'store:crm_inbox:manage'],
  waiter: ['store:orders:read'],
  customer: [],
};

function person(id: number, roles: string[] = ['employee']) {
  return {
    id,
    first_name: `User${id}`,
    last_name: 'Test',
    state: 'active',
    user_roles: roles.map((name) => ({
      roles: {
        name,
        role_permissions: (ROLE_PERMISSIONS[name] ?? []).map((permission) => ({
          permissions: { name: permission, status: 'active' },
        })),
      },
    })),
  };
}

function conversation(overrides: Row): Row {
  return {
    channel: 'whatsapp',
    contact_address: '+573001112233',
    status: 'open',
    customer_id: null,
    assigned_user_id: null,
    social_channel_id: 5,
    unread_count: 0,
    last_message_at: new Date(),
    last_inbound_at: new Date(Date.now() - HOUR),
    snoozed_until: null,
    closed_at: null,
    created_at: new Date(),
    ...overrides,
  };
}

const SMS_CONVERSATION = () =>
  conversation({ id: 6, store_id: STORE_A, channel: 'sms', contact_address: '+573007778899' });

function setup(agentState?: Record<string, jest.Mock>) {
  const people = new Map<number, Row>(
    [
      person(OWNER_A, ['owner']),
      person(SELLER_A),
      person(OTHER_SELLER_A, ['cashier']),
      person(CUSTOMER_A, ['customer']),
      person(WAITER_A, ['waiter']),
      person(OWNER_B, ['owner']),
    ].map((p) => [p.id, p]),
  );
  const conversations = scopedTable(
    [
      conversation({ id: 1, store_id: STORE_A, assigned_user_id: SELLER_A, unread_count: 2 }),
      conversation({ id: 2, store_id: STORE_A, contact_address: '+573004445566' }),
      conversation({ id: 3, store_id: STORE_A, assigned_user_id: OTHER_SELLER_A }),
      conversation({
        id: 4,
        store_id: STORE_A,
        status: 'closed',
        closed_at: new Date(),
        last_inbound_at: new Date(Date.now() - 48 * HOUR),
      }),
      conversation({ id: 50, store_id: STORE_B, unread_count: 7 }),
    ],
    people,
  );
  const messages = scopedTable(
    [
      { id: 100, store_id: STORE_A, conversation_id: 1, direction: 'inbound', channel: 'whatsapp', status: 'received', body: 'Hola', media: null, created_at: new Date() },
      { id: 101, store_id: STORE_A, conversation_id: 1, direction: 'inbound', channel: 'whatsapp', status: 'received', body: null, media: [{ type: 'image', s3_key: 'org/store/crm/a.jpg' }], created_at: new Date() },
      { id: 102, store_id: STORE_A, conversation_id: 1, direction: 'outbound', channel: 'internal_note', status: 'sent', body: 'nota', media: null, created_at: new Date() },
      { id: 900, store_id: STORE_B, conversation_id: 50, direction: 'inbound', channel: 'whatsapp', status: 'received', body: 'secreto de B', media: null, created_at: new Date() },
    ],
    people,
  );
  const staffRows = [
    { id: 1, store_id: STORE_A, user_id: OWNER_A },
    { id: 2, store_id: STORE_A, user_id: SELLER_A },
    { id: 3, store_id: STORE_A, user_id: OTHER_SELLER_A },
    { id: 4, store_id: STORE_A, user_id: CUSTOMER_A },
    { id: 6, store_id: STORE_A, user_id: WAITER_A },
    { id: 5, store_id: STORE_B, user_id: OWNER_B },
  ];
  const storeUsers = scopedTable(
    staffRows.map((row) => ({ ...row, user: people.get(row.user_id) })),
    people,
  );
  // QUI-1254: profile notes written from an inbox internal note.
  const notes = scopedTable([], people);
  // QUI-1337: connected channel and its template catalog.
  const channels = scopedTable(
    [STORE_A, STORE_B].map((store_id, i) => ({
      id: 5 + i,
      store_id,
      channel_type: 'whatsapp',
      provider: 'meta_cloud',
      status: 'connected',
    })),
    people,
  );
  const template = (overrides: Row): Row => ({
    store_id: STORE_A,
    social_channel_id: 5,
    language: 'es_CO',
    status: 'APPROVED',
    is_active: true,
    components: [{ type: 'BODY', text: 'Hola {{1}}, tienes un aviso.' }],
    variable_bindings: [],
    header_media: null,
    ...overrides,
  });
  const templates = scopedTable(
    [
      template({ id: 1, name: 'recordatorio' }),
      template({ id: 2, name: 'borrador', status: 'DRAFT' }),
      template({ id: 3, name: 'pendiente', status: 'PENDING' }),
      template({ id: 4, name: 'rechazada', status: 'REJECTED' }),
      template({ id: 5, name: 'apagada', is_active: false }),
      template({ id: 6, name: 'de_otra_tienda', store_id: STORE_B, social_channel_id: 6 }),
      template({
        id: 7,
        name: 'completa',
        header_media: { format: 'IMAGE', s3_key: 'org/store/promo.png' },
        components: [
          { type: 'HEADER', format: 'IMAGE' },
          { type: 'BODY', text: 'Hola {{1}}, código {{2}} para ti.' },
          { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Ver', url: 'https://t.co/{{1}}' }] },
        ],
      }),
      template({
        id: 8,
        name: 'sin_archivo',
        components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Hola' }],
      }),
    ],
    people,
  );
  const prisma: Record<string, any> = {
    social_channels: channels,
    crm_message_templates: templates,
    crm_conversations: conversations,
    crm_messages: messages,
    crm_notes: notes,
    store_users: storeUsers,
    store_settings: {
      findFirst: jest.fn(async () => ({
        settings: {},
        stores: { timezone: 'America/Bogota' },
      })),
    },
    // QUI-1482: who confirmed each campaign, and their name.
    audit_logs: { findMany: jest.fn().mockResolvedValue([]) },
    withoutScope: () => ({
      users: {
        findMany: jest.fn(async ({ where }: Row) =>
          where.id.in.flatMap((id: number) => people.get(id) ?? []),
        ),
      },
    }),
  };
  // Interactive transaction. `StorePrismaService` overrides `$transaction`
  // with its scoped client (`store-prisma.service.ts`), so the store scope
  // also runs inside it: the same tables serve as `tx`. On error every write
  // inside it is undone.
  prisma.$transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
    const before = [messages.rows.length, notes.rows.length];
    try {
      return await fn(prisma);
    } catch (error) {
      messages.rows.splice(before[0]);
      notes.rows.splice(before[1]);
      throw error;
    }
  });

  const messaging = {
    isWindowOpen: jest.fn(
      (at: Date | null) => !!at && Date.now() - new Date(at).getTime() < 24 * HOUR,
    ),
  };
  const outbound = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const live = new Subject<CrmInboxEvent>();
  const events = {
    publish: jest.fn().mockResolvedValue(undefined),
    stream: jest.fn((storeId: number) => live.asObservable()),
  };
  const s3 = {
    signUrl: jest.fn(async (key: string) => `https://signed.example/${key}`),
    getPresignedUrl: jest.fn(
      async (key: string, _ttl?: number, _options?: { downloadName?: string }) =>
        `https://signed.example/${key}`,
    ),
    headObjectMeta: jest.fn<Promise<Row | null>, [string]>(async () => ({
      contentType: 'image/jpeg',
      contentLength: 2048,
    })),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const smsSpend = { assertAvailable: jest.fn().mockResolvedValue(undefined) };
  const redisStore = new Map<string, string>();
  const redis = {
    set: jest.fn(async (key: string, value: string, ...args: unknown[]) => {
      if (args.includes('NX') && redisStore.has(key)) return null;
      redisStore.set(key, value);
      return 'OK';
    }),
    get: jest.fn(async (key: string) => redisStore.get(key) ?? null),
    del: jest.fn(async (key: string) => (redisStore.delete(key) ? 1 : 0)),
  };

  const service = new CrmConversationsService(
    prisma as never,
    messaging as never,
    outbound as never,
    events as never,
    s3 as never,
    audit as never,
    redis as never,
    smsSpend as never,
    agentState as never,
  );
  return { service, prisma, outbound, events, live, redis, redisStore, audit, smsSpend, s3 };
}

/** Owner and admin carry `assign`; seller (employee) and cashier do not. */
function as(
  user: 'ownerA' | 'sellerA' | 'ownerB',
  extra: Record<string, unknown> = {},
) {
  const contexts = {
    ownerA: {
      store_id: STORE_A,
      user_id: OWNER_A,
      permissions: ['store:crm_inbox:read', 'store:crm_inbox:manage', 'store:crm_inbox:assign'],
    },
    sellerA: {
      store_id: STORE_A,
      user_id: SELLER_A,
      permissions: ['store:crm_inbox:read', 'store:crm_inbox:manage'],
    },
    ownerB: {
      store_id: STORE_B,
      user_id: OWNER_B,
      permissions: ['store:crm_inbox:read', 'store:crm_inbox:manage', 'store:crm_inbox:assign'],
    },
  };
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    is_super_admin: false,
    is_owner: false,
    ...contexts[user],
    ...extra,
  } as never);
}

const NOT_FOUND = { errorCode: 'CRM_INBOX_001' };

describe('CrmConversationsService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  describe('aislamiento entre tiendas (A/B por endpoint)', () => {
    it('list: la tienda B solo ve sus conversaciones', async () => {
      const { service } = setup();
      as('ownerB');
      const result = await service.list({});
      expect(result.data.map((c) => c.id)).toEqual([50]);
      expect(result.total).toBe(1);
    });

    it('list: la tienda A no ve la conversación de B ni buscando su texto', async () => {
      const { service } = setup();
      as('ownerA');
      const result = await service.list({ q: '+57300' });
      expect(result.data.map((c) => c.id)).not.toContain(50);
    });

    it('stats: cuenta solo la tienda de la petición', async () => {
      const { service } = setup();
      as('ownerB');
      await expect(service.stats()).resolves.toEqual({
        open: 1,
        unassigned: 1,
        mine: 0,
        unread: 1,
      });
    });

    it.each([
      ['findOne', (s: CrmConversationsService) => s.findOne(1)],
      ['messages', (s: CrmConversationsService) => s.messages(1, {})],
      ['send', (s: CrmConversationsService) => s.send(1, { body: 'hola', client_request_id: 'req-00000001' })],
      ['addNote', (s: CrmConversationsService) => s.addNote(1, 'nota')],
      ['markRead', (s: CrmConversationsService) => s.markRead(1)],
      ['close', (s: CrmConversationsService) => s.close(1)],
      ['reopen', (s: CrmConversationsService) => s.reopen(4)],
      ['assign', (s: CrmConversationsService) => s.assign(1, OWNER_B)],
    ])('%s: la tienda B recibe 404 sobre una conversación de A', async (_name, call) => {
      const { service, prisma, outbound, events } = setup();
      const before = JSON.stringify(prisma.crm_conversations.rows);
      as('ownerB');

      await expect(call(service)).rejects.toMatchObject(NOT_FOUND);

      expect(JSON.stringify(prisma.crm_conversations.rows)).toBe(before);
      expect(prisma.crm_messages.rows).toHaveLength(4);
      expect(prisma.crm_notes.rows).toHaveLength(0);
      expect(outbound.enqueue).not.toHaveBeenCalled();
      expect(events.publish).not.toHaveBeenCalled();
    });

    it('messages: la tienda A no recibe mensajes de B aunque pida su conversación', async () => {
      const { service } = setup();
      as('ownerA');
      await expect(service.messages(50, {})).rejects.toMatchObject(NOT_FOUND);
    });

    it('stream: un evento de la tienda B nunca llega a la tienda A', async () => {
      const { service, live, events } = setup();
      as('ownerA');
      const received = firstValueFrom(service.stream().pipe(take(1), toArray()));
      live.next({ type: 'crm.message', store_id: STORE_B, conversation_id: 50, assigned_user_id: null, at: '' });
      live.next({ type: 'crm.message', store_id: STORE_A, conversation_id: 2, assigned_user_id: null, at: '' });
      await expect(received).resolves.toEqual([
        expect.objectContaining({ store_id: STORE_A, conversation_id: 2 }),
      ]);
      expect(events.stream).toHaveBeenCalledWith(STORE_A);
    });
  });

  describe('vendedor y cajero ven solo lo asignado a ellos', () => {
    it('list: solo las asignadas, aunque pida sin asignar o las de otro', async () => {
      const { service } = setup();
      as('sellerA');
      expect((await service.list({})).data.map((c) => c.id)).toEqual([1]);
      expect((await service.list({ assigned: 'unassigned' })).data).toEqual([]);
      expect((await service.list({ assigned: String(OTHER_SELLER_A) })).data).toEqual([]);
    });

    it('stats: no le cuenta las sin asignar ni las ajenas', async () => {
      const { service } = setup();
      as('sellerA');
      await expect(service.stats()).resolves.toEqual({
        open: 1,
        unassigned: 0,
        mine: 1,
        unread: 1,
      });
    });

    it.each([2, 3])('findOne(%i): 404 sobre una no asignada a él', async (id) => {
      const { service } = setup();
      as('sellerA');
      await expect(service.findOne(id)).rejects.toMatchObject(NOT_FOUND);
    });

    it('no puede responder una conversación de otro vendedor', async () => {
      const { service, outbound } = setup();
      as('sellerA');
      await expect(
        service.send(3, { body: 'hola', client_request_id: 'req-00000002' }),
      ).rejects.toMatchObject(NOT_FOUND);
      expect(outbound.enqueue).not.toHaveBeenCalled();
    });

    it('stream: solo eventos de lo suyo, incluido cuando se lo quitan', async () => {
      const { service, live } = setup();
      as('sellerA');
      const received = firstValueFrom(service.stream().pipe(take(2), toArray()));
      live.next({ type: 'crm.message', store_id: STORE_A, conversation_id: 2, assigned_user_id: null, at: '' });
      live.next({ type: 'crm.message', store_id: STORE_A, conversation_id: 1, assigned_user_id: SELLER_A, at: '' });
      live.next({ type: 'crm.conversation', store_id: STORE_A, conversation_id: 3, assigned_user_id: OTHER_SELLER_A, at: '' });
      live.next({ type: 'crm.conversation', store_id: STORE_A, conversation_id: 1, assigned_user_id: OTHER_SELLER_A, previous_assigned_user_id: SELLER_A, at: '' });
      const events = await received;
      expect(events.map((e) => [e.conversation_id, e.assigned_user_id])).toEqual([
        [1, SELLER_A],
        [1, OTHER_SELLER_A],
      ]);
    });

    it('el dueño de la tienda ve todo aunque no tenga el permiso assign', async () => {
      const { service } = setup();
      as('sellerA', { is_owner: true });
      expect((await service.list({})).total).toBe(4);
    });
  });

  describe('listar y leer', () => {
    it('QUI-1216: devuelve el anuncio que abrió la conversación, o null', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      const ad = { id: 70, source_id: '1202', headline: 'Sandalias', source_url: null };
      const at = new Date('2026-12-05T15:00:00Z');
      Object.assign(prisma.crm_conversations.rows.find((row: Row) => row.id === 2) as Row, {
        ad,
        ad_referred_at: at,
      });
      expect(await service.findOne(2)).toMatchObject({ ad, ad_referred_at: at });
      expect(await service.findOne(1)).toMatchObject({ ad: null, ad_referred_at: null });
      expect(prisma.crm_conversations.findFirst.mock.calls[0][0]!.include.ad).toEqual({
        select: { id: true, source_id: true, headline: true, source_url: true },
      });
    });

    it('filtra sin asignar, mías, abiertas y cerradas', async () => {
      const { service } = setup();
      as('ownerA');
      const ids = async (query: Record<string, string>) =>
        (await service.list(query)).data.map((c) => c.id).sort();
      // r10 H1: the triage tab leaves closed conversations out...
      expect(await ids({ assigned: 'unassigned' })).toEqual([2]);
      // ...unless the closed ones are asked for explicitly.
      expect(await ids({ assigned: 'unassigned', status: 'closed' })).toEqual([4]);
      expect(await ids({ assigned: 'me' })).toEqual([]);
      expect(await ids({ assigned: String(SELLER_A) })).toEqual([1]);
      expect(await ids({ status: 'open' })).toEqual([1, 2, 3]);
      expect(await ids({ status: 'closed' })).toEqual([4]);
    });

    it('QUI-1492: los envíos a la tarjeta de fidelidad no están en la Bandeja', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      const before = [await service.list({}), await service.stats()];
      prisma.crm_conversations.rows.push(
        conversation({ id: 90, store_id: STORE_A, channel: 'loyalty_card', contact_address: 'loyalty:7', unread_count: 1 }),
      );
      expect([await service.list({}), await service.stats()]).toEqual(before);
      expect((await service.list({ q: 'loyalty' })).data).toEqual([]);
      await expect(service.findOne(90)).rejects.toBeInstanceOf(VendixHttpException);
    });

    it('r10 H1: «Sin asignar» lista exactamente lo que cuenta su contador', async () => {
      const { service } = setup();
      as('ownerA');
      const { unassigned } = await service.stats();
      expect((await service.list({ assigned: 'unassigned' })).total).toBe(unassigned);
    });

    it('la vista previa ignora las notas internas y describe la media', async () => {
      const { service } = setup();
      as('ownerA');
      const { data } = await service.list({ assigned: String(SELLER_A) });
      expect(data[0].last_message_preview).toMatchObject({ text: '[image]', direction: 'inbound' });
    });

    describe('QUI-1545 · «Atendiendo» y «Orden creada» en la lista', () => {
      const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
      const add = (ctx: ReturnType<typeof setup>, data: Row) => {
        const rows = ctx.prisma.crm_messages.rows as Row[];
        rows.push({
          id: Math.max(...rows.map((row) => row.id)) + 1,
          store_id: STORE_A,
          conversation_id: 2,
          direction: 'outbound',
          channel: 'whatsapp',
          status: 'sent',
          body: 'x',
          is_automatic: false,
          created_at: new Date(),
          ...data,
        });
      };
      const inbound = (hours: number): Row => ({
        direction: 'inbound',
        status: 'received',
        created_at: ago(hours),
      });
      const order = (hours: number, id = 77): Row => ({
        channel: 'internal_note',
        is_automatic: true,
        business_ref_type: 'order',
        business_ref_id: id,
        created_at: ago(hours),
      });
      const row = async (ctx: ReturnType<typeof setup>, id = 2) =>
        (await ctx.service.list({})).data.find((item) => item.id === id)!;

      beforeEach(() => as('ownerA'));

      it('muestra a la última persona que respondió, sin cambiar al responsable', async () => {
        const ctx = setup();
        expect((await row(ctx, 1)).attending_user).toBeNull();
        await ctx.service.send(1, { body: 'Hola', client_request_id: 'a-1' });
        expect((await row(ctx, 1)).attending_user?.id).toBe(OWNER_A);
        as('sellerA');
        await ctx.service.send(1, { body: 'Sigo yo', client_request_id: 'a-2' });
        const last = await row(ctx, 1);
        expect(last.attending_user).toEqual(
          expect.objectContaining({ first_name: `User${SELLER_A}`, last_name: 'Test' }),
        );
        expect(last.assigned_user?.id).toBe(SELLER_A);
      });

      it.each([
        ['la IA o un flujo', { is_automatic: true, origin: 'flow' }],
        ['una campaña, aunque lleve quién la creó', { sent_by_user_id: OWNER_A, campaign_id: 3 }],
        ['un aviso de otro módulo', { sent_by_user_id: OWNER_A, origin: 'direct' }],
        ['una plantilla automática o un envío sin persona', { sent_by_user_id: null }],
        ['una nota interna', { sent_by_user_id: OWNER_A, channel: 'internal_note' }],
        ['un mensaje que no salió', { sent_by_user_id: OWNER_A, status: 'failed' }],
        ['un correo que rebotó', { sent_by_user_id: OWNER_A, channel: 'email', status: 'bounced' }],
      ])('no cuenta %s', async (_name, data) => {
        const ctx = setup();
        add(ctx, data);
        expect((await row(ctx)).attending_user).toBeNull();
        // Nor does it hide the person who had already answered.
        const answered = setup();
        add(answered, { sent_by_user_id: SELLER_A });
        add(answered, data);
        expect((await row(answered)).attending_user?.id).toBe(SELLER_A);
      });

      it('marca el chat apenas se crea la orden, una sola vez aunque haya varias', async () => {
        const ctx = setup();
        expect((await row(ctx)).order_mark_expires_at).toBeNull();
        for (const id of [77, 78]) {
          await ctx.service.addSystemNote(2, `Orden ${id}`, {
            business_ref_type: 'order',
            business_ref_id: id,
          });
        }
        expect((await row(ctx)).order_mark_expires_at).not.toBeNull();
        expect((await row(ctx, 1)).order_mark_expires_at).toBeNull();
      });

      it('sigue marcado si el cliente escribe después sin que la ventana se cierre', async () => {
        const ctx = setup();
        // The window opened 28 h ago and never closed: 28 → 6 → 1.
        [inbound(28), order(7), inbound(6), inbound(1)].forEach((data) => add(ctx, data));
        expect((await row(ctx)).order_mark_expires_at).not.toBeNull();
      });

      it('dura 8 horas desde la orden, aunque la ventana de 24 h siga abierta', async () => {
        const ctx = setup();
        [inbound(9), order(7.9), inbound(1)].forEach((data) => add(ctx, data));
        const left = (await row(ctx)).order_mark_expires_at!.getTime() - Date.now();
        expect(left / HOUR).toBeCloseTo(0.1, 2);

        const old = setup();
        [inbound(9), order(8), inbound(1)].forEach((data) => add(old, data));
        expect(await row(old)).toMatchObject({ window_open: true, order_mark_expires_at: null });
      });

      it('una orden nueva renueva las 8 horas', async () => {
        const ctx = setup();
        [inbound(9), order(7), order(2, 78), inbound(1)].forEach((data) => add(ctx, data));
        const left = (await row(ctx)).order_mark_expires_at!.getTime() - Date.now();
        expect(left / HOUR).toBeCloseTo(6, 2);
      });

      it('termina antes si la ventana se cierra antes', async () => {
        const ctx = setup();
        const chat = (ctx.prisma.crm_conversations.rows as Row[]).find((item) => item.id === 2)!;
        chat.last_inbound_at = ago(22);
        [inbound(22), order(1)].forEach((data) => add(ctx, data));
        const left = (await row(ctx)).order_mark_expires_at!.getTime() - Date.now();
        expect(left / HOUR).toBeCloseTo(2, 2);
      });

      it('una orden de la ventana anterior no cuenta', async () => {
        const ctx = setup();
        [inbound(30), order(7), inbound(1)].forEach((data) => add(ctx, data));
        expect((await row(ctx)).order_mark_expires_at).toBeNull();
        // Created with no window open at all.
        const closed = setup();
        [order(7), inbound(1)].forEach((data) => add(closed, data));
        expect((await row(closed)).order_mark_expires_at).toBeNull();
      });

      it('con la ventana cerrada, u otra referencia que no es orden, no hay marca', async () => {
        const ctx = setup();
        add(ctx, { ...order(2), conversation_id: 4 });
        add(ctx, { ...order(0), business_ref_type: 'booking' });
        expect((await row(ctx, 4)).order_mark_expires_at).toBeNull();
        expect((await row(ctx)).order_mark_expires_at).toBeNull();
      });
    });

    it('detalle con la ventana de 24 h', async () => {
      const { service } = setup();
      as('ownerA');
      const open = await service.findOne(1);
      expect(open.window_open).toBe(true);
      expect(open.window_expires_at!.getTime()).toBeGreaterThan(Date.now());
      expect((await service.findOne(4)).window_open).toBe(false);
    });

    it('mensajes paginados por cursor, del más nuevo al más viejo, con la media firmada', async () => {
      const { service } = setup();
      as('ownerA');
      const first = await service.messages(1, { limit: 2 });
      expect(first.data.map((m) => m.id)).toEqual([102, 101]);
      expect(first.meta).toEqual({ has_more: true, next_before_id: 101 });
      expect(first.data[1].media[0].url).toBe('https://signed.example/org/store/crm/a.jpg');

      const second = await service.messages(1, { limit: 2, before_id: 101 });
      expect(second.data.map((m) => m.id)).toEqual([100]);
      expect(second.meta).toEqual({ has_more: false, next_before_id: null });
    });

    it('QUI-1524: la foto lleva su miniatura firmada y el tamaño del original', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      Object.assign(prisma.crm_messages.rows.find((r: Row) => r.id === 101)!, {
        media: [{ type: 'image', s3_key: 'org/store/crm/a.jpg', thumb_key: 'org/store/crm/thumb_a.webp', size_bytes: 184320 }],
      });
      const { data } = await service.messages(1, {});
      const [media] = data.find((m) => m.id === 101)!.media;
      expect(media).toMatchObject({
        url: 'https://signed.example/org/store/crm/a.jpg',
        thumb_url: 'https://signed.example/org/store/crm/thumb_a.webp',
        size_bytes: 184320,
      });
      expect(media).not.toHaveProperty('thumb_key');
    });

    it('QUI-1524: un mensaje viejo (sin miniatura ni tamaño) conserva su enlace', async () => {
      const { service } = setup();
      as('ownerA');
      const { data } = await service.messages(1, {});
      expect(data.find((m) => m.id === 101)!.media[0]).toMatchObject({
        url: 'https://signed.example/org/store/crm/a.jpg',
        thumb_url: null,
        size_bytes: null,
      });
    });

    it('QUI-1524: un documento lleva su tamaño, sin miniatura', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      Object.assign(prisma.crm_messages.rows.find((r: Row) => r.id === 101)!, {
        media: [{ type: 'document', filename: 'lista.pdf', s3_key: 'org/store/crm/b.pdf', size_bytes: 900 }],
      });
      const { data } = await service.messages(1, {});
      expect(data.find((m) => m.id === 101)!.media[0]).toMatchObject({ thumb_url: null, size_bytes: 900 });
    });

    it('QUI-1524: cada archivo lleva un enlace que lo descarga con su nombre', async () => {
      const { service, prisma, s3 } = setup();
      s3.getPresignedUrl.mockImplementation(async (key: string, _ttl?: number, options?: { downloadName?: string }) =>
        `https://signed.example/${key}?download=${options?.downloadName}`);
      as('ownerA');
      Object.assign(prisma.crm_messages.rows.find((r: Row) => r.id === 101)!, {
        media: [
          { type: 'document', filename: 'pedido.xlsx', s3_key: 'org/store/crm/1.bin' },
          { type: 'image', s3_key: 'org/store/crm/2.jpg' },
          { type: 'document', s3_key: 'org/store/crm/3.bin' },
          { type: 'audio', error: 'download_failed' },
        ],
      });
      const { data } = await service.messages(1, {});
      const { media } = data.find((m) => m.id === 101)!;
      expect(media.map((m) => m.download_url)).toEqual([
        'https://signed.example/org/store/crm/1.bin?download=pedido.xlsx',
        'https://signed.example/org/store/crm/2.jpg?download=Foto.jpg',
        'https://signed.example/org/store/crm/3.bin?download=Documento',
        null,
      ]);
      // The one to look at stays without «attachment».
      expect(media[0].url).toBe('https://signed.example/org/store/crm/1.bin');
    });

    it('QUI-1517: un mensaje editado lleva cuándo se editó y lo que decía antes', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      const edited_at = new Date('2026-12-02T05:00:00Z');
      Object.assign(prisma.crm_messages.rows.find((r: Row) => r.id === 100)!, {
        body: 'quiero 3 gaseosas',
        body_before_edit: 'quiero 2 gaseosas',
        edited_at,
      });
      const { data } = await service.messages(1, {});
      expect(data.find((m) => m.id === 100)).toMatchObject({
        body: 'quiero 3 gaseosas',
        body_before_edit: 'quiero 2 gaseosas',
        edited_at,
      });
      expect(data.find((m) => m.id === 101)).toMatchObject({ body_before_edit: null, edited_at: null });
    });
  });

  describe('filtros de correo (QUI-1198)', () => {
    /** Conversation 2 gets a bounced invoice; conversation 3 a delivered campaign. */
    function withEmails() {
      const ctx = setup();
      const email = (row: Row): Row => ({
        store_id: STORE_A,
        direction: 'outbound',
        channel: 'email',
        media: null,
        body: null,
        to_address: null,
        ...row,
      });
      const rows: Row[] = [
        email({ id: 300, conversation_id: 2, origin: 'notification', status: 'bounced', subject: 'Tu factura FE-77', to_address: 'ana@correo.co', created_at: new Date('2026-12-02T04:30:00Z') }),
        email({ id: 301, conversation_id: 3, origin: 'campaign', status: 'delivered', subject: 'Black Friday', to_address: 'luis@correo.co', created_at: new Date('2026-12-02T05:00:00Z') }),
        email({ id: 950, store_id: STORE_B, conversation_id: 50, origin: 'notification', status: 'failed', subject: 'Tu factura de B', to_address: 'b@correo.co', created_at: new Date('2026-12-02T05:00:00Z') }),
      ];
      ctx.prisma.crm_messages.rows.push(...rows);
      for (const conv of ctx.prisma.crm_conversations.rows) {
        conv.messages = ctx.prisma.crm_messages.rows.filter(
          (m: Row) => m.conversation_id === conv.id,
        );
      }
      return ctx;
    }
    const ids = async (service: CrmConversationsService, query: Row) =>
      (await service.list(query as never)).data.map((c) => c.id).sort();

    it('origen, estado de entrega (fallidos o rebotados) y la combinación de ambos', async () => {
      const { service } = withEmails();
      as('ownerA');
      expect(await ids(service, { origin: 'notification' })).toEqual([2]);
      expect(await ids(service, { origin: 'campaign' })).toEqual([3]);
      expect(await ids(service, { message_status: 'failed_or_bounced' })).toEqual([2]);
      expect(await ids(service, { message_status: 'delivered' })).toEqual([3]);
      // Both filters apply to the same email: no email is a bounced campaign.
      expect(await ids(service, { origin: 'campaign', message_status: 'failed_or_bounced' })).toEqual([]);
    });

    it('fechas como días de la tienda (America/Bogota), no de UTC', async () => {
      const { service } = withEmails();
      as('ownerA');
      // 300 is 2026-12-01 23:30 in Bogotá; 301 is 2026-12-02 00:00.
      expect(await ids(service, { date_from: '2026-12-01', date_to: '2026-12-01' })).toEqual([2]);
      expect(await ids(service, { date_from: '2026-12-02' })).toEqual([3]);
      expect(await ids(service, { date_to: '2026-12-01' })).toEqual([2]);
      await expect(
        service.list({ date_from: '2026-12-03', date_to: '2026-12-01' } as never),
      ).rejects.toMatchObject({ errorCode: 'CRM_EMAIL_INVALID_DATE_RANGE' });
    });

    it('la búsqueda también encuentra por asunto o destinatario del correo', async () => {
      const { service } = withEmails();
      as('ownerA');
      expect(await ids(service, { q: 'factura fe-77' })).toEqual([2]);
      expect(await ids(service, { q: 'LUIS@correo' })).toEqual([3]);
      // The other store's email never matches, even by its own subject.
      expect(await ids(service, { q: 'factura de B' })).toEqual([]);
    });

    it('r1 H9: no busca dentro de los correos con canal WhatsApp ni con menos de 3 caracteres', async () => {
      const { service, prisma } = withEmails();
      as('ownerA');
      const searchesEmails = () =>
        JSON.stringify(prisma.crm_conversations.findMany.mock.calls.at(-1)?.[0]?.where).includes('"subject"');
      await service.list({ q: 'factura fe-77', channel: 'whatsapp' } as never);
      expect(searchesEmails()).toBe(false);
      await service.list({ q: 'fe' });
      expect(searchesEmails()).toBe(false);
      await service.list({ q: 'factura fe-77', channel: 'email' } as never);
      expect(searchesEmails()).toBe(true);
    });

    it('r9 H7: escapa %, _ y \\ y no busca en los correos si solo hay comodines', async () => {
      const { service, prisma } = withEmails();
      as('ownerA');
      const lastWhere = () =>
        JSON.stringify(prisma.crm_conversations.findMany.mock.calls.at(-1)?.[0]?.where);
      await service.list({ q: '___' });
      expect(lastWhere()).not.toContain('"subject"');
      expect(lastWhere()).toContain('"contains":"\\\\_\\\\_\\\\_"');
      await service.list({ q: 'fe_77%' });
      expect(lastWhere()).toContain('"subject":{"contains":"fe\\\\_77\\\\%"');
    });

    it('el vendedor sigue viendo solo lo asignado aunque filtre por correo', async () => {
      const { service } = withEmails();
      as('sellerA');
      expect(await ids(service, { origin: 'notification' })).toEqual([]);
      expect(await ids(service, { origin: 'campaign' })).toEqual([]);
    });

    it('sin filtros de correo la consulta queda como antes y no lee la zona horaria', async () => {
      const { service, prisma } = withEmails();
      as('ownerA');
      expect(await ids(service, { status: 'open' })).toEqual([1, 2, 3]);
      const [args] = prisma.crm_conversations.count.mock.calls[0] as Row[];
      const where = args.where;
      expect(JSON.stringify(where)).not.toContain('messages');
      expect(prisma.store_settings.findFirst).not.toHaveBeenCalled();
    });

    it('QUI-1482 · el mensaje de campaña dice cuál es y quién la programó, aunque otra persona creara el borrador', async () => {
      const { service, prisma } = withEmails();
      as('ownerA');
      Object.assign(prisma.crm_messages.rows.find((m: Row) => m.id === 300) as Row, {
        campaign: { id: 5, name: 'Octubre', scheduled_at: new Date(), created_by_user_id: OWNER_A },
      });
      prisma.audit_logs.findMany.mockResolvedValue([
        { resource_id: 5, user_id: OTHER_SELLER_A, metadata: { reason: 'crm_campaign_retry' } },
        { resource_id: 5, user_id: SELLER_A, metadata: { reason: 'crm_campaign_scheduled', via: 'vex' } },
      ]);
      const { data } = await service.messages(2, {});
      expect(data[0].campaign).toEqual({
        id: 5,
        name: 'Octubre',
        scheduled: true,
        sent_by: { id: SELLER_A, name: `User${SELLER_A} Test`, via: 'vex' },
      });
      expect(prisma.audit_logs.findMany.mock.calls[0][0].where).toMatchObject({ store_id: STORE_A });
    });

    it('el mensaje de correo expone asunto, origen, plantilla, automático, motivo y adjuntos sin su llave de S3', async () => {
      const { service, prisma } = withEmails();
      as('ownerA');
      Object.assign(prisma.crm_messages.rows.find((m: Row) => m.id === 300) as Row, {
        origin_name: null,
        campaign: { name: 'Campaña 5' },
        origin_key: 'invoice_delivery',
        template_key: 'invoice',
        is_automatic: true,
        content_protected: false,
        status_reason_code: 'bounce_no_email',
        error_message: 'La dirección de correo no existe.',
        attachments: [
          { id: 7, filename: 'FE-77.zip', content_type: 'application/zip', size_bytes: 1200, content_id: null, s3_key: 'stores/1/outbound-email/FE-77.zip', description: 'Factura electrónica (ZIP con el XML de la DIAN, sin el PDF)' },
          { id: 8, filename: 'FE-77.pdf', content_type: 'application/pdf', size_bytes: 900, content_id: null, s3_key: null },
        ],
      });
      const { data } = await service.messages(2, {});
      expect(data[0]).toMatchObject({
        id: 300,
        subject: 'Tu factura FE-77',
        origin: 'notification',
        origin_name: 'Campaña 5',
        template_key: 'invoice',
        notice_label: 'Factura electrónica',
        is_automatic: true,
        status: 'bounced',
        status_reason: 'La dirección de correo no existe.',
        has_attachments: true,
        attachments: [
          // r10 H3: the inbox shows what the ZIP really held when it was sent.
          {
            id: 7,
            filename: 'FE-77.zip',
            content_type: 'application/zip',
            size_bytes: 1200,
            inline: false,
            description: 'Factura electrónica (ZIP con el XML de la DIAN, sin el PDF)',
            available: true,
          },
          { id: 8, filename: 'FE-77.pdf', content_type: 'application/pdf', size_bytes: 900, inline: false, description: null, available: false },
        ],
      });
      expect(JSON.stringify(data[0])).not.toContain('s3_key');
      expect(JSON.stringify(data[0])).not.toContain('outbound-email/FE-77');
    });

    it('r7 H15: un adjunto de contenido protegido nunca se ofrece para descargar', async () => {
      const { service, prisma } = withEmails();
      as('ownerA');
      Object.assign(prisma.crm_messages.rows.find((m: Row) => m.id === 300) as Row, {
        content_protected: true,
        storage_status: 'protected',
        attachments: [
          { id: 9, filename: 'pin.pdf', content_type: 'application/pdf', size_bytes: 10, content_id: null, s3_key: 'stores/1/x.pdf' },
        ],
      });
      const { data } = await service.messages(2, {});
      expect(data[0].attachments).toEqual([
        { id: 9, filename: 'pin.pdf', content_type: 'application/pdf', size_bytes: 10, inline: false, description: null, available: false },
      ]);
    });

    it('un mensaje de WhatsApp sigue igual y sin datos de correo', async () => {
      const { service } = setup();
      as('ownerA');
      const { data } = await service.messages(1, { limit: 1 });
      expect(data[0]).toMatchObject({
        id: 102,
        channel: 'internal_note',
        origin_name: null,
        status_reason: null,
        has_attachments: false,
        attachments: [],
      });
    });
  });

  describe('enviar', () => {
    it('texto: crea el mensaje queued, lo encola por la capa messaging y avisa', async () => {
      const { service, prisma, outbound, events } = setup();
      as('ownerA');
      const message = await service.send(1, { body: ' Hola ', client_request_id: 'req-00000003' });

      expect(message).toMatchObject({ status: 'queued', body: 'Hola', direction: 'outbound', channel: 'whatsapp' });
      const row = prisma.crm_messages.rows.find((r) => r.id === message.id)!;
      expect(row).toMatchObject({ store_id: STORE_A, provider: 'meta_cloud', sent_by_user_id: OWNER_A });
      expect(outbound.enqueue).toHaveBeenCalledWith(message.id, {
        source: 'http:crm/enviar-mensaje',
      });
      expect(events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'crm.message', store_id: STORE_A, conversation_id: 1, message_id: message.id, status: 'queued', assigned_user_id: SELLER_A }),
      );
    });

    it('QUI-1218: un link de pago o una cotización quedan referenciados en el mensaje', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      const message = await service.send(
        1,
        { body: 'Paga aquí: https://t.co/pagar/x', client_request_id: 'req-00001218' },
        { business_ref_type: 'payment_request', business_ref_id: 31 },
      );
      const row = prisma.crm_messages.rows.find((r) => r.id === message.id)!;
      expect(row).toMatchObject({ business_ref_type: 'payment_request', business_ref_id: 31, status: 'queued' });
      // Sin referencia el mensaje queda como siempre.
      const plain = await service.send(1, { body: 'Hola', client_request_id: 'req-00001219' });
      const plainRow = prisma.crm_messages.rows.find((r) => r.id === plain.id)!;
      expect(plainRow.business_ref_type).toBeUndefined();
    });

    it('QUI-1218: nota de sistema «Pago recibido» sin usuario, en la tienda del contexto y sin enviarse', async () => {
      const { service, prisma, outbound, events } = setup();
      jest.spyOn(RequestContextService, 'getContext').mockReturnValue({ store_id: STORE_A } as never);
      const id = await service.addSystemNote(3, 'Pago recibido: $50.000 (pago en línea).', {
        business_ref_type: 'payment_request',
        business_ref_id: 31,
      });
      const row = prisma.crm_messages.rows.find((r) => r.id === id)!;
      expect(row).toMatchObject({
        store_id: STORE_A,
        conversation_id: 3,
        channel: 'internal_note',
        provider: 'internal',
        is_automatic: true,
        status: 'sent',
        business_ref_id: 31,
      });
      expect(row.sent_by_user_id).toBeUndefined();
      expect(outbound.enqueue).not.toHaveBeenCalled();
      expect(events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'crm.message', conversation_id: 3, message_id: id, assigned_user_id: OTHER_SELLER_A }),
      );
      // Una conversación de otra tienda no recibe nada.
      expect(await service.addSystemNote(50, 'x')).toBeNull();
    });

    it('fuera de la ventana de 24 h solo admite plantilla: CRM_WINDOW_CLOSED', async () => {
      const { service, outbound, prisma } = setup();
      as('ownerA');
      await expect(
        service.send(4, { body: 'hola', client_request_id: 'req-00000004' }),
      ).rejects.toMatchObject({ errorCode: 'CRM_WINDOW_CLOSED' });
      expect(outbound.enqueue).not.toHaveBeenCalled();
      expect(prisma.crm_messages.rows).toHaveLength(4);
    });

    it('plantilla fuera de la ventana: se envía y reabre la conversación cerrada', async () => {
      const { service, prisma, outbound } = setup();
      as('ownerA');
      const message = await service.send(4, {
        template: { name: 'recordatorio', language: 'es_CO', variables: ['Ana'] },
        client_request_id: 'req-00000005',
      });
      const row = prisma.crm_messages.rows.find((r) => r.id === message.id)!;
      expect(row).toMatchObject({ template_name: 'recordatorio', template_language: 'es_CO', template_variables: ['Ana'], body: null });
      expect(outbound.enqueue).toHaveBeenCalledWith(message.id, {
        source: 'http:crm/enviar-mensaje',
      });
      expect(prisma.crm_conversations.rows.find((c) => c.id === 4)).toMatchObject({ status: 'open', closed_at: null });
    });

    describe('QUI-1524 · fotos, documentos y notas de voz', () => {
      const keyOf = (storeId: number, conversationId: number, name = 'foto.jpg') =>
        `organizations/org-1/stores/tienda-${storeId}/crm/whatsapp-media/outbound/${conversationId}/${name}`;
      const photo = { type: 'image' as const, key: keyOf(STORE_A, 1), filename: 'foto.jpg' };

      it('foto con pie: guarda la clave (no el enlace), la encola una vez y la devuelve firmada', async () => {
        const { service, prisma, outbound } = setup();
        as('ownerA');
        const dto = { body: ' Mira ', attachments: [photo], client_request_id: 'req-00001524' };
        const message = await service.send(1, dto);
        const row = prisma.crm_messages.rows.find((r) => r.id === message.id)!;
        expect(row).toMatchObject({ body: 'Mira', status: 'queued' });
        expect(row.media).toEqual([
          { type: 'image', mime: 'image/jpeg', filename: 'foto.jpg', s3_key: photo.key, size_bytes: 2048 },
        ]);
        expect(message.media[0]).toMatchObject({
          type: 'image',
          url: `https://signed.example/${photo.key}`,
        });

        await expect(service.send(1, dto)).resolves.toMatchObject({ id: message.id, duplicate: true });
        expect(outbound.enqueue).toHaveBeenCalledTimes(1);
      });

      it('documento sin texto: sale con su nombre', async () => {
        const { service, prisma, s3 } = setup();
        s3.headObjectMeta.mockResolvedValue({ contentType: 'application/pdf', contentLength: 9 });
        as('ownerA');
        const message = await service.send(1, {
          attachments: [{ type: 'document', key: keyOf(STORE_A, 1, 'c.pdf'), filename: 'Cotización 5.pdf' }],
          client_request_id: 'req-00001525',
        });
        const row = prisma.crm_messages.rows.find((r) => r.id === message.id)!;
        expect(row.body).toBeNull();
        expect(row.media[0]).toMatchObject({ type: 'document', filename: 'Cotización 5.pdf' });
      });

      it('video: sale como video, y no con un archivo que no lo es', async () => {
        const { service, prisma, s3 } = setup();
        as('ownerA');
        const video = { type: 'video' as const, key: keyOf(STORE_A, 1, 'v.mp4'), filename: 'v.mp4' };
        await expect(
          service.send(1, { attachments: [video], client_request_id: 'req-00001530' }),
        ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_012' });
        s3.headObjectMeta.mockResolvedValue({ contentType: 'video/mp4', contentLength: 9 });
        const message = await service.send(1, {
          body: 'Así funciona',
          attachments: [video],
          client_request_id: 'req-00001531',
        });
        const row = prisma.crm_messages.rows.find((r) => r.id === message.id)!;
        expect(row).toMatchObject({ body: 'Así funciona', media: [{ type: 'video', mime: 'video/mp4' }] });
      });

      it('nota de voz: sale como tal y sin texto; con texto se explica y no sale', async () => {
        const { service, prisma, outbound, s3 } = setup();
        s3.headObjectMeta.mockResolvedValue({ contentType: 'audio/ogg; codecs=opus', contentLength: 9 });
        as('ownerA');
        const audio = { type: 'audio' as const, key: keyOf(STORE_A, 1, 'n.ogg'), filename: 'nota-de-voz.ogg' };
        await expect(
          service.send(1, { body: 'Hola', attachments: [audio], client_request_id: 'req-00001532' }),
        ).rejects.toMatchObject({
          errorCode: 'CRM_INBOX_012',
          message: expect.stringContaining('Un audio no lleva texto'),
        });
        expect(outbound.enqueue).not.toHaveBeenCalled();

        const message = await service.send(1, { attachments: [audio], client_request_id: 'req-00001533' });
        const row = prisma.crm_messages.rows.find((r) => r.id === message.id)!;
        expect(row).toMatchObject({ body: null, status: 'queued' });
        expect(row.media).toEqual([
          {
            type: 'audio',
            mime: 'audio/ogg; codecs=opus',
            filename: 'nota-de-voz.ogg',
            s3_key: audio.key,
            size_bytes: 9,
            voice: true,
          },
        ]);
        expect(outbound.enqueue).toHaveBeenCalledTimes(1);
      });

      it('sticker: sale como sticker y sin texto; con texto se explica y no sale', async () => {
        const { service, prisma, outbound, s3 } = setup();
        s3.headObjectMeta.mockResolvedValue({ contentType: 'image/webp', contentLength: 9 });
        as('ownerA');
        const sticker = { type: 'sticker' as const, key: keyOf(STORE_A, 1, 's.webp'), filename: 's.webp' };
        await expect(
          service.send(1, { body: 'Hola', attachments: [sticker], client_request_id: 'req-00001535' }),
        ).rejects.toMatchObject({
          errorCode: 'CRM_INBOX_012',
          message: expect.stringContaining('sticker no lleva texto'),
        });
        expect(outbound.enqueue).not.toHaveBeenCalled();

        const message = await service.send(1, { attachments: [sticker], client_request_id: 'req-00001536' });
        const row = prisma.crm_messages.rows.find((r) => r.id === message.id)!;
        expect(row).toMatchObject({ body: null, media: [{ type: 'sticker', mime: 'image/webp' }] });
        expect(outbound.enqueue).toHaveBeenCalledTimes(1);
      });

      it('un audio que no es Ogg/Opus sale como audio normal', async () => {
        const { service, prisma, s3 } = setup();
        s3.headObjectMeta.mockResolvedValue({ contentType: 'audio/mpeg', contentLength: 9 });
        as('ownerA');
        const message = await service.send(1, {
          attachments: [{ type: 'audio', key: keyOf(STORE_A, 1, 'a.mp3'), filename: 'a.mp3' }],
          client_request_id: 'req-00001534',
        });
        const row = prisma.crm_messages.rows.find((r) => r.id === message.id)!;
        expect(row.media[0]).not.toHaveProperty('voice');
      });

      it('fuera de la ventana de 24 h no sale: CRM_WINDOW_CLOSED', async () => {
        const { service, outbound, s3 } = setup();
        as('ownerA');
        await expect(
          service.send(4, {
            attachments: [{ ...photo, key: keyOf(STORE_A, 4) }],
            client_request_id: 'req-00001526',
          }),
        ).rejects.toMatchObject({ errorCode: 'CRM_WINDOW_CLOSED' });
        expect(s3.headObjectMeta).not.toHaveBeenCalled();
        expect(outbound.enqueue).not.toHaveBeenCalled();
      });

      it.each([
        ['de otra tienda', { key: keyOf(STORE_B, 1) }, 'CRM_INBOX_014'],
        ['de otra conversación', { key: keyOf(STORE_A, 2) }, 'CRM_INBOX_014'],
        ['de otra carpeta de la tienda', { key: `organizations/org-1/stores/tienda-${STORE_A}/receipts/a.jpg` }, 'CRM_INBOX_014'],
        ['que no es del tipo que dice', { type: 'document' as const }, 'CRM_INBOX_012'],
      ])('rechaza un archivo %s', async (_name, overrides, errorCode) => {
        const { service, prisma, outbound } = setup();
        as('ownerA');
        await expect(
          service.send(1, { attachments: [{ ...photo, ...overrides }], client_request_id: 'req-00001527' }),
        ).rejects.toMatchObject({ errorCode });
        expect(prisma.crm_messages.rows).toHaveLength(4);
        expect(outbound.enqueue).not.toHaveBeenCalled();
      });

      it('rechaza un archivo que no terminó de subir, un pie muy largo y un adjunto con plantilla', async () => {
        const { service, s3 } = setup();
        as('ownerA');
        const base = { attachments: [photo], client_request_id: 'req-00001528' };
        await expect(service.send(1, { ...base, body: 'a'.repeat(1025) })).rejects.toMatchObject({
          errorCode: 'CRM_INBOX_015',
        });
        await expect(
          service.send(1, { ...base, template: { name: 'recordatorio', language: 'es_CO', variables: ['Ana'] } }),
        ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_012' });
        s3.headObjectMeta.mockResolvedValue(null);
        await expect(service.send(1, base)).rejects.toMatchObject({ errorCode: 'CRM_INBOX_014' });
      });
    });

    describe('QUI-1337 · la plantilla se valida antes de llamar a WhatsApp', () => {
      const sendTemplate = async (template: Row, conversationId = 4) => {
        const ctx = setup();
        ctx.prisma.crm_conversations.rows.push(SMS_CONVERSATION());
        as('ownerA');
        const result = await ctx.service
          .send(conversationId, { template: template as never, client_request_id: 'req-tpl-0001' })
          .then((message) => ({ message, error: null }), (error) => ({ message: null, error }));
        return { ...ctx, ...result };
      };

      it.each([
        ['aprobada solo en otro idioma', { name: 'recordatorio', language: 'es', variables: ['Ana'] }],
        ['en borrador', { name: 'borrador', language: 'es_CO', variables: ['Ana'] }],
        ['en revisión', { name: 'pendiente', language: 'es_CO', variables: ['Ana'] }],
        ['rechazada', { name: 'rechazada', language: 'es_CO', variables: ['Ana'] }],
        ['apagada', { name: 'apagada', language: 'es_CO', variables: ['Ana'] }],
        ['de otra tienda', { name: 'de_otra_tienda', language: 'es_CO', variables: ['Ana'] }],
        ['sin su archivo', { name: 'sin_archivo', language: 'es_CO' }],
      ])('%s: CRM_INBOX_010, sin mensaje ni cola', async (_name, template) => {
        const { error, prisma, outbound, redisStore } = await sendTemplate(template);
        expect(error).toMatchObject({ errorCode: 'CRM_INBOX_010' });
        expect(prisma.crm_messages.rows).toHaveLength(4);
        expect(outbound.enqueue).not.toHaveBeenCalled();
        // The same request id can be used again after fixing the template.
        expect(redisStore.size).toBe(0);
      });

      it('el error dice la plantilla y el idioma en español', async () => {
        const { error } = await sendTemplate({ name: 'recordatorio', language: 'es', variables: ['Ana'] });
        expect(error.message).toContain('«recordatorio» no está aprobada y activa en Español.');
      });

      it.each([
        [undefined, 'Variable 1'],
        [['   '], 'Variable 1'],
        [['Ana', 'de más'], 'no corresponden'],
      ])('variables %j: CRM_INBOX_011 y no se encola', async (variables, text) => {
        const { error, outbound } = await sendTemplate({ name: 'recordatorio', language: 'es_CO', variables });
        expect(error).toMatchObject({ errorCode: 'CRM_INBOX_011' });
        expect(error.message).toContain(text);
        expect(outbound.enqueue).not.toHaveBeenCalled();
      });

      it('imagen y botón: van con el mensaje, y sin el dato del botón no sale', async () => {
        const base = { name: 'completa', language: 'es_CO', variables: ['Ana\nMaría', 'X1'] };
        const incomplete = await sendTemplate(base);
        expect(incomplete.error).toMatchObject({ errorCode: 'CRM_INBOX_011' });
        expect(incomplete.error.message).toContain('Final del enlace «Ver»');

        const { message, prisma } = await sendTemplate({
          ...base,
          parameters: [{ key: 'button.0', value: 'promo' }],
        });
        expect(prisma.crm_messages.rows.find((r: Row) => r.id === message!.id)!.template_variables).toEqual({
          variables: ['Ana María', 'X1'],
          header_media: { type: 'image', url: 'https://signed.example/org/store/promo.png' },
          buttons: [{ index: 0, sub_type: 'url', value: 'promo' }],
        });
      });

      it('por SMS no se envían plantillas', async () => {
        const { error, outbound } = await sendTemplate(
          { name: 'recordatorio', language: 'es_CO', variables: ['Ana'] },
          6,
        );
        expect(error).toMatchObject({ errorCode: 'CRM_INBOX_010' });
        expect(outbound.enqueue).not.toHaveBeenCalled();
      });
    });

    it('SMS con el tope del mes agotado: CRM_SMS_SPEND_LIMIT y no se encola', async () => {
      const { service, outbound, prisma, smsSpend } = setup();
      prisma.crm_conversations.rows.push(SMS_CONVERSATION());
      as('ownerA');
      const before = prisma.crm_messages.rows.length;
      smsSpend.assertAvailable.mockRejectedValueOnce(
        new VendixHttpException(ErrorCodes.CRM_SMS_SPEND_LIMIT),
      );
      await expect(
        service.send(6, { body: 'hola', client_request_id: 'req-00000020' }),
      ).rejects.toMatchObject({ errorCode: 'CRM_SMS_SPEND_LIMIT' });
      expect(smsSpend.assertAvailable).toHaveBeenCalledWith(STORE_A);
      expect(outbound.enqueue).not.toHaveBeenCalled();
      expect(prisma.crm_messages.rows).toHaveLength(before);
    });

    it('SMS con tope disponible: queda queued con provider sns_sms', async () => {
      const { service, prisma, outbound, smsSpend } = setup();
      prisma.crm_conversations.rows.push(SMS_CONVERSATION());
      as('ownerA');
      const message = await service.send(6, { body: 'hola', client_request_id: 'req-00000021' });
      const row = prisma.crm_messages.rows.find((r) => r.id === message.id)!;
      expect(row).toMatchObject({ channel: 'sms', provider: 'sns_sms', status: 'queued' });
      expect(outbound.enqueue).toHaveBeenCalledWith(message.id, {
        source: 'http:crm/enviar-mensaje',
      });
      expect(smsSpend.assertAvailable).toHaveBeenCalledWith(STORE_A);
    });

    it('WhatsApp no consulta el tope de SMS', async () => {
      const { service, smsSpend } = setup();
      as('ownerA');
      await service.send(1, { body: 'hola', client_request_id: 'req-00000022' });
      expect(smsSpend.assertAvailable).not.toHaveBeenCalled();
    });

    it('sin texto ni plantilla: CRM_INBOX_005', async () => {
      const { service } = setup();
      as('ownerA');
      await expect(
        service.send(1, { body: '   ', client_request_id: 'req-00000006' }),
      ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_005' });
    });

    it('el mismo client_request_id no envía dos veces', async () => {
      const { service, prisma, outbound } = setup();
      as('ownerA');
      const dto = { body: 'hola', client_request_id: 'req-00000007' };
      const first = await service.send(1, dto);
      const second = await service.send(1, dto);

      expect(second).toMatchObject({ id: first.id, duplicate: true });
      expect(outbound.enqueue).toHaveBeenCalledTimes(1);
      expect(prisma.crm_messages.rows.filter((r) => r.status === 'queued')).toHaveLength(1);
    });

    it('si la cola no acepta el mensaje, queda failed y se puede reintentar', async () => {
      const { service, prisma, outbound, redisStore } = setup();
      as('ownerA');
      outbound.enqueue.mockRejectedValueOnce(new Error('redis down'));
      const dto = { body: 'hola', client_request_id: 'req-00000008' };

      await expect(service.send(1, dto)).rejects.toMatchObject({ errorCode: 'CRM_INBOX_004' });
      const failed = prisma.crm_messages.rows.at(-1)!;
      expect(failed).toMatchObject({ status: 'failed', error_code: 'ENQUEUE_FAILED' });
      expect(redisStore.size).toBe(0);

      await service.send(1, dto);
      expect(outbound.enqueue).toHaveBeenCalledTimes(2);
    });
  });

  describe('envío a medias', () => {
    it('si falla actualizar la conversación, el mensaje creado queda failed y no se encola', async () => {
      const { service, prisma, outbound, redisStore } = setup();
      as('ownerA');
      prisma.crm_conversations.updateMany.mockRejectedValueOnce(new Error('db down'));

      await expect(
        service.send(1, { body: 'hola', client_request_id: 'req-00000009' }),
      ).rejects.toMatchObject({ errorCode: 'CRM_INBOX_004' });

      expect(prisma.crm_messages.rows.at(-1)).toMatchObject({ status: 'failed', error_code: 'ENQUEUE_FAILED' });
      expect(prisma.crm_messages.rows.filter((r) => r.status === 'queued')).toHaveLength(0);
      expect(outbound.enqueue).not.toHaveBeenCalled();
      expect(redisStore.size).toBe(0);
    });
  });

  describe('notas, leída, cerrar, reabrir y asignar', () => {
    it('la nota interna se guarda y nunca se encola', async () => {
      const { service, prisma, outbound } = setup();
      as('sellerA');
      const note = await service.addNote(1, 'Llamar mañana');
      expect(note).toMatchObject({ channel: 'internal_note', status: 'sent', body: 'Llamar mañana' });
      expect(prisma.crm_messages.rows.at(-1)).toMatchObject({ provider: 'internal', sent_by_user_id: SELLER_A });
      expect(outbound.enqueue).not.toHaveBeenCalled();
    });

    describe('QUI-1254 · la nota del chat queda en el perfil del cliente', () => {
      it('con cliente: una nota del perfil enlazada a la conversación y al mensaje, en la tienda de la petición', async () => {
        const { service, prisma, events } = setup();
        prisma.crm_conversations.rows[0].customer_id = CUSTOMER_A;
        as('sellerA');

        const note = await service.addNote(1, '  Pidió envío a Medellín  ');

        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.crm_messages.rows).toHaveLength(5);
        expect(prisma.crm_notes.rows).toEqual([
          expect.objectContaining({
            store_id: STORE_A,
            customer_id: CUSTOMER_A,
            body: 'Pidió envío a Medellín',
            kind: 'note',
            created_by_user_id: SELLER_A,
            source_conversation_id: 1,
            source_message_id: note.id,
          }),
        ]);
        expect(prisma.crm_notes.rows[0].is_pinned).toBeUndefined();
        expect(note).toMatchObject({ channel: 'internal_note', body: 'Pidió envío a Medellín' });
        expect(events.publish).toHaveBeenCalledTimes(1);
      });

      // r1 H3: the scope already imposes the store inside the transaction;
      // this pins that the service also states it, so the write never
      // depends on which client runs it.
      it('r1 H3 · dentro de la transacción la tienda viaja explícita en las dos escrituras', async () => {
        const { service, prisma } = setup();
        prisma.crm_conversations.rows[0].customer_id = CUSTOMER_A;
        as('sellerA');

        await service.addNote(1, 'Llamar mañana');

        const storeOf = { data: expect.objectContaining({ store_id: STORE_A }) };
        expect(prisma.crm_messages.create).toHaveBeenCalledWith(expect.objectContaining(storeOf));
        expect(prisma.crm_notes.create).toHaveBeenCalledWith(expect.objectContaining(storeOf));
        expect(prisma.crm_messages.rows.at(-1).store_id).toBe(STORE_A);
        expect(prisma.crm_notes.rows[0].store_id).toBe(STORE_A);
      });

      it('sin cliente vinculado: la nota queda solo en el chat, no se crea nada en un perfil', async () => {
        const { service, prisma } = setup();
        as('sellerA');

        await service.addNote(1, 'Sin cliente todavía');

        expect(prisma.crm_messages.rows).toHaveLength(5);
        expect(prisma.crm_notes.rows).toHaveLength(0);
      });

      it('cada nota del chat es una sola nota del perfil', async () => {
        const { service, prisma } = setup();
        prisma.crm_conversations.rows[0].customer_id = CUSTOMER_A;
        as('sellerA');

        const first = await service.addNote(1, 'Primera');
        const second = await service.addNote(1, 'Segunda');

        expect(prisma.crm_notes.rows.map((row: Record<string, unknown>) => row.source_message_id)).toEqual([
          first.id,
          second.id,
        ]);
      });

      it('si la nota del perfil falla, tampoco queda la nota del chat ni se avisa a la Bandeja', async () => {
        const { service, prisma, events } = setup();
        prisma.crm_conversations.rows[0].customer_id = CUSTOMER_A;
        prisma.crm_notes.create.mockRejectedValueOnce(new Error('unique violation'));
        as('sellerA');

        await expect(service.addNote(1, 'Llamar mañana')).rejects.toThrow('unique violation');

        expect(prisma.crm_messages.rows).toHaveLength(4);
        expect(prisma.crm_notes.rows).toHaveLength(0);
        expect(events.publish).not.toHaveBeenCalled();
      });

      it('r1 H5 · una nota de solo espacios no se guarda en el chat ni en el perfil', async () => {
        const { service, prisma, events } = setup();
        prisma.crm_conversations.rows[0].customer_id = CUSTOMER_A;
        as('sellerA');

        await expect(service.addNote(1, '  \n\t ')).rejects.toMatchObject({
          errorCode: 'CRM_INBOX_005',
        });

        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.crm_messages.rows).toHaveLength(4);
        expect(prisma.crm_notes.rows).toHaveLength(0);
        expect(events.publish).not.toHaveBeenCalled();
      });

      describe('r1 H2 · reintento de la misma nota (client_request_id)', () => {
        it('el mismo client_request_id guarda una sola nota en el chat y en el perfil', async () => {
          const { service, prisma, events } = setup();
          prisma.crm_conversations.rows[0].customer_id = CUSTOMER_A;
          as('sellerA');

          const first = await service.addNote(1, 'Llamar mañana', 'req-note-0001');
          const retry = await service.addNote(1, 'Llamar mañana', 'req-note-0001');

          expect(retry).toMatchObject({ id: first.id, channel: 'internal_note', duplicate: true });
          expect(prisma.$transaction).toHaveBeenCalledTimes(1);
          expect(prisma.crm_messages.rows).toHaveLength(5);
          expect(prisma.crm_notes.rows).toHaveLength(1);
          expect(events.publish).toHaveBeenCalledTimes(1);
        });

        it('si la transacción falla, el reintento con el mismo id sí guarda la nota', async () => {
          const { service, prisma, redisStore } = setup();
          prisma.crm_conversations.rows[0].customer_id = CUSTOMER_A;
          prisma.crm_notes.create.mockRejectedValueOnce(new Error('db down'));
          as('sellerA');

          await expect(service.addNote(1, 'Llamar mañana', 'req-note-0002')).rejects.toThrow('db down');
          expect(redisStore.size).toBe(0);

          const note = await service.addNote(1, 'Llamar mañana', 'req-note-0002');
          expect(note).not.toHaveProperty('duplicate');
          expect(prisma.crm_notes.rows).toHaveLength(1);
          expect(prisma.crm_notes.rows[0].source_message_id).toBe(note.id);
        });

        it('si Redis no responde, la nota se guarda igual: solo pierde la protección del reintento', async () => {
          const { service, prisma, redis, events } = setup();
          jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
          prisma.crm_conversations.rows[0].customer_id = CUSTOMER_A;
          redis.set.mockRejectedValue(new Error('redis down'));
          as('sellerA');

          const note = await service.addNote(1, 'Llamar mañana', 'req-note-0004');

          expect(note).toMatchObject({ channel: 'internal_note', body: 'Llamar mañana' });
          expect(note).not.toHaveProperty('duplicate');
          expect(prisma.crm_messages.rows).toHaveLength(5);
          expect(prisma.crm_notes.rows).toHaveLength(1);
          expect(redis.set).toHaveBeenCalledTimes(1);
          expect(events.publish).toHaveBeenCalledTimes(1);
        });

        it('si Redis falla después de guardar, la nota queda y el reintento no la duplica', async () => {
          const { service, prisma, redis } = setup();
          jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
          prisma.crm_conversations.rows[0].customer_id = CUSTOMER_A;
          const realSet = redis.set.getMockImplementation()!;
          redis.set
            .mockImplementationOnce(realSet)
            .mockRejectedValueOnce(new Error('redis down'));
          as('sellerA');

          await service.addNote(1, 'Llamar mañana', 'req-note-0005');
          await expect(service.addNote(1, 'Llamar mañana', 'req-note-0005')).rejects.toMatchObject({
            errorCode: 'CRM_INBOX_003',
          });

          expect(prisma.crm_messages.rows).toHaveLength(5);
          expect(prisma.crm_notes.rows).toHaveLength(1);
        });

        it('la llave es de la conversación y de las notas: no choca con un mensaje ni con otra conversación', async () => {
          const { service, prisma } = setup();
          as('ownerA');

          await service.send(2, { body: 'Hola', client_request_id: 'req-note-0003' });
          const inTwo = await service.addNote(2, 'Nota repetida', 'req-note-0003');
          const inOne = await service.addNote(1, 'Nota repetida', 'req-note-0003');

          expect(inTwo).not.toHaveProperty('duplicate');
          expect(inOne).not.toHaveProperty('duplicate');
          expect(
            prisma.crm_messages.rows.filter((row: Row) => row.body === 'Nota repetida'),
          ).toHaveLength(2);
        });
      });

      it('la tienda B no deja notas en el perfil de un cliente de A', async () => {
        const { service, prisma } = setup();
        prisma.crm_conversations.rows[0].customer_id = CUSTOMER_A;
        as('ownerB');

        await expect(service.addNote(1, 'nota')).rejects.toMatchObject(NOT_FOUND);

        expect(prisma.crm_notes.rows).toHaveLength(0);
        expect(prisma.crm_messages.rows).toHaveLength(4);
      });
    });

    it('marcar como leída pone los no leídos en 0', async () => {
      const { service, prisma } = setup();
      as('sellerA');
      await expect(service.markRead(1)).resolves.toEqual({ id: 1, unread_count: 0 });
      expect(prisma.crm_conversations.rows[0].unread_count).toBe(0);
    });

    describe('QUI-1537 · no leídas y marcar todo como leído', () => {
      const withUnread = () => {
        const context = setup();
        context.prisma.crm_conversations.rows.push(
          conversation({ id: 7, store_id: STORE_A, assigned_user_id: OTHER_SELLER_A, unread_count: 4 }),
          conversation({ id: 8, store_id: STORE_A, channel: 'email', contact_address: 'ana@example.com', unread_count: 1 }),
          conversation({ id: 9, store_id: STORE_A, status: 'closed', unread_count: 1 }),
        );
        const unread = () =>
          Object.fromEntries(
            context.prisma.crm_conversations.rows
              .filter((row: Row) => row.unread_count > 0)
              .map((row: Row) => [row.id, row.unread_count]),
          );
        return { ...context, unread };
      };

      it('«No leídas» lista lo mismo que cuenta su contador', async () => {
        const { service } = withUnread();
        as('ownerA');
        const { data, total } = await service.list({ unread: 'true' });
        expect(data.map((row) => row.id).sort()).toEqual([1, 7, 8]);
        expect(total).toBe((await service.stats()).unread);
      });

      it('al marcar una como leída sale de «No leídas»', async () => {
        const { service } = withUnread();
        as('ownerA');
        await service.markRead(7);
        const { data } = await service.list({ unread: 'true' });
        expect(data.map((row) => row.id)).not.toContain(7);
      });

      it('limpia WhatsApp y deja igual los correos y la otra tienda', async () => {
        const { service, unread, events, outbound } = withUnread();
        as('ownerA');
        await expect(service.markAllRead({})).resolves.toEqual({ updated: 3 });
        expect(unread()).toEqual({ 8: 1, 50: 7 });
        expect(events.publish).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'crm.conversation', store_id: STORE_A, assigned_user_id: SELLER_A }),
        );
        expect(outbound.enqueue).not.toHaveBeenCalled();
      });

      it('respeta los filtros de la lista', async () => {
        const { service, unread } = withUnread();
        as('ownerA');
        await expect(service.markAllRead({ assigned: String(SELLER_A) })).resolves.toEqual({ updated: 1 });
        expect(unread()).toEqual({ 7: 4, 8: 1, 9: 1, 50: 7 });
        await expect(service.markAllRead({ channel: 'email' })).resolves.toEqual({ updated: 0 });
        expect(unread()).toEqual({ 7: 4, 8: 1, 9: 1, 50: 7 });
      });

      it('el vendedor solo marca las asignadas a él', async () => {
        const { service, unread } = withUnread();
        as('sellerA');
        await expect(service.markAllRead({})).resolves.toEqual({ updated: 1 });
        expect(unread()).toEqual({ 7: 4, 8: 1, 9: 1, 50: 7 });
      });
    });

    it('cerrar y reabrir', async () => {
      const { service, events } = setup();
      as('ownerA');
      const closed = await service.close(2);
      expect(closed).toMatchObject({ status: 'closed' });
      expect(closed.closed_at).toBeInstanceOf(Date);
      const reopened = await service.reopen(2);
      expect(reopened).toMatchObject({ status: 'open', closed_at: null });
      expect(events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'crm.conversation', conversation_id: 2, status: 'closed' }),
      );
    });

    it('asignar a personal de la tienda: guarda, audita y avisa al anterior', async () => {
      const { service, prisma, audit, events } = setup();
      as('ownerA');
      const result = await service.assign(1, OTHER_SELLER_A);
      expect(result.assigned_user).toMatchObject({ id: OTHER_SELLER_A });
      expect(prisma.crm_conversations.rows[0].assigned_user_id).toBe(OTHER_SELLER_A);
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ resource: 'crm_conversations', resourceId: 1, oldValues: { assigned_user_id: SELLER_A }, newValues: { assigned_user_id: OTHER_SELLER_A } }),
      );
      expect(events.publish).toHaveBeenCalledWith(
        expect.objectContaining({ assigned_user_id: OTHER_SELLER_A, previous_assigned_user_id: SELLER_A }),
      );
    });

    it('desasignar con null', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      await service.assign(1, null);
      expect(prisma.crm_conversations.rows[0].assigned_user_id).toBeNull();
    });

    it.each([
      ['un cliente', CUSTOMER_A],
      ['personal sin acceso a la bandeja (mesero)', WAITER_A],
      ['personal de otra tienda', OWNER_B],
      ['un usuario inexistente', 999],
    ])('no asigna a %s: CRM_INBOX_002', async (_label, userId) => {
      const { service, prisma } = setup();
      as('ownerA');
      await expect(service.assign(2, userId)).rejects.toMatchObject({ errorCode: 'CRM_INBOX_002' });
      expect(prisma.crm_conversations.rows[1].assigned_user_id).toBeNull();
    });
  });

  describe('QUI-1215 · IA de los flujos en el chat', () => {
    const agentMock = () => {
      const view = (status: string) => ({ conversation_id: 1, status, replies_count: 0 });
      return {
        get: jest.fn(async () => view('active')),
        getMany: jest.fn(async (_store: number, ids: number[]) => new Map(ids.map((id) => [id, { ...view('active'), conversation_id: id }]))),
        pause: jest.fn(async () => view('paused')),
        resume: jest.fn(async () => view('active')),
        humanReplied: jest.fn().mockResolvedValue(undefined),
        resetOnClose: jest.fn().mockResolvedValue(undefined),
        pendingActionsCount: jest.fn(async (_store: number, ids: number[]) =>
          new Map(ids.filter((id) => id === 2).map((id) => [id, 3])),
        ),
      };
    };

    it('lista y detalle dicen cuántas acciones de la IA esperan aprobación en cada chat (review r1 H6)', async () => {
      const agent = agentMock();
      const { service } = setup(agent);
      as('ownerA');
      const list = await service.list({});
      const byId = new Map(list.data.map((c: any) => [c.id, c.pending_actions]));
      expect(byId.get(2)).toBe(3);
      expect(byId.get(1)).toBe(0);
      expect(agent.pendingActionsCount).toHaveBeenCalledTimes(1);
      expect(agent.pendingActionsCount).toHaveBeenCalledWith(STORE_A, expect.arrayContaining([1, 2]));
      expect((await service.findOne(2)).pending_actions).toBe(3);
      expect((await service.findOne(1)).pending_actions).toBe(0);
    });

    it('pausar o retomar la IA solo en chats de WhatsApp (review r1 H10)', async () => {
      const agent = agentMock();
      const { service, prisma } = setup(agent);
      prisma.crm_conversations.rows.push(SMS_CONVERSATION());
      as('ownerA');
      await expect(service.pauseAgent(6)).rejects.toMatchObject({ errorCode: 'CRM_AGENT_WHATSAPP_ONLY' });
      await expect(service.resumeAgent(6)).rejects.toMatchObject({ errorCode: 'CRM_AGENT_WHATSAPP_ONLY' });
      expect(agent.pause).not.toHaveBeenCalled();
      expect(agent.resume).not.toHaveBeenCalled();
    });

    it('sin el servicio de estado conectado responde con su propio error, no el de la cola (review r1 H9)', async () => {
      const { service } = setup();
      as('ownerA');
      await expect(service.pauseAgent(2)).rejects.toMatchObject({ errorCode: 'CRM_AGENT_UNAVAILABLE' });
      await expect(service.agentStateOf(2)).rejects.toMatchObject({ errorCode: 'CRM_AGENT_UNAVAILABLE' });
    });

    it('lista y detalle traen el estado de la IA de cada chat', async () => {
      const agent = agentMock();
      const { service } = setup(agent);
      as('ownerA');
      const list = await service.list({});
      expect(list.data.every((c: any) => c.agent_state?.status === 'active')).toBe(true);
      expect(agent.getMany).toHaveBeenCalledWith(STORE_A, expect.any(Array));
      expect((await service.findOne(1)).agent_state).toMatchObject({ status: 'active' });
    });

    it('los chats de correo o SMS no traen estado de la IA (review r2 H2)', async () => {
      const agent = agentMock();
      const { service, prisma } = setup(agent);
      prisma.crm_conversations.rows.push(SMS_CONVERSATION());
      as('ownerA');
      const list = await service.list({});
      const sms = list.data.find((c: any) => c.id === 6);
      expect(sms).toBeDefined();
      expect(sms.agent_state).toBeNull();
      expect(list.data.filter((c: any) => c.id !== 6).every((c: any) => c.agent_state?.status === 'active')).toBe(true);
      expect(agent.getMany.mock.calls[0][1]).not.toContain(6);
      expect((await service.findOne(6)).agent_state).toBeNull();
    });

    it('pausar y retomar: con la tienda y la persona del contexto, solo sobre chats visibles', async () => {
      const agent = agentMock();
      const { service } = setup(agent);
      as('ownerA');
      await service.pauseAgent(2);
      expect(agent.pause).toHaveBeenCalledWith(STORE_A, 2, { reason: 'manual', userId: OWNER_A });
      await service.resumeAgent(2);
      expect(agent.resume).toHaveBeenCalledWith(STORE_A, 2, OWNER_A);
      as('sellerA');
      await expect(service.pauseAgent(3)).rejects.toMatchObject(NOT_FOUND);
      as('ownerB');
      await expect(service.resumeAgent(1)).rejects.toMatchObject(NOT_FOUND);
      expect(agent.resume).toHaveBeenCalledTimes(1);
    });

    it('un asesor que escribe por WhatsApp queda registrado para el silencio de la IA', async () => {
      const agent = agentMock();
      const { service } = setup(agent);
      as('ownerA');
      await service.send(2, { body: 'Hola, te ayudo', client_request_id: 'req-agent-0001' });
      expect(agent.humanReplied).toHaveBeenCalledWith(STORE_A, 2);
    });

    it('cerrar el chat reinicia el contador de la IA (P3 A)', async () => {
      const agent = agentMock();
      const { service } = setup(agent);
      as('ownerA');
      await service.close(2);
      expect(agent.resetOnClose).toHaveBeenCalledWith(STORE_A, 2);
    });

    it('los mensajes de la IA llevan is_ai; los demás no', async () => {
      const { service, prisma } = setup();
      as('ownerA');
      prisma.crm_messages.rows.push({
        id: 103, store_id: STORE_A, conversation_id: 1, direction: 'outbound', channel: 'whatsapp', status: 'sent',
        body: 'Sí hay stock', media: null, origin: 'flow', origin_key: 'wa_agent', is_automatic: true, created_at: new Date(),
      });
      const { data } = await service.messages(1, {});
      expect(data.find((m: any) => m.id === 103)?.is_ai).toBe(true);
      expect(data.find((m: any) => m.id === 100)?.is_ai).toBe(false);
    });

    it('envío automático: dentro de la ventana se encola marcado como IA; fuera, nunca sale texto libre', async () => {
      const { service, prisma, outbound } = setup();
      as('ownerA');
      const id = await service.sendAutomatic(2, ' Te paso con una persona ', { origin_name: 'Atención' });
      const row = prisma.crm_messages.rows.find((m) => m.id === id);
      expect(row).toMatchObject({
        body: 'Te paso con una persona', origin: 'flow', origin_key: 'wa_agent', is_automatic: true,
        status: 'queued', store_id: STORE_A,
      });
      expect(row?.sent_by_user_id).toBeUndefined();
      expect(outbound.enqueue).toHaveBeenCalledWith(id, { source: 'system:flow-whatsapp-agent' });
      const before = prisma.crm_messages.rows.length;
      await expect(service.sendAutomatic(4, 'hola', { origin_name: null })).resolves.toBeNull();
      await expect(service.sendAutomatic(6, 'hola', { origin_name: null })).resolves.toBeNull();
      expect(prisma.crm_messages.rows.length).toBe(before);
    });

    it('QUI-1547: la IA responde con una plantilla también con la ventana cerrada, y solo con una aprobada', async () => {
      const { service, prisma, outbound } = setup();
      as('ownerA');
      const send = (name: string) =>
        service.sendAutomaticTemplate(4, { name, language: 'es_CO', parameters: [{ key: 'body.0', value: 'Ana' }] }, { origin_name: 'Atención' });
      const id = await send('recordatorio');
      expect(prisma.crm_messages.rows.find((m) => m.id === id)).toMatchObject({
        template_name: 'recordatorio', template_language: 'es_CO', origin: 'flow', is_automatic: true, status: 'queued',
      });
      expect(outbound.enqueue).toHaveBeenCalledWith(id, { source: 'system:flow-whatsapp-agent' });
      const before = prisma.crm_messages.rows.length;
      await expect(send('no_existe')).rejects.toBeDefined();
      expect(prisma.crm_messages.rows.length).toBe(before);
    });

    it('asignar desde un flujo: valida al asesor, audita y avisa', async () => {
      const { service, prisma, audit, events } = setup();
      as('ownerA');
      await expect(service.assignAsSystem(2, CUSTOMER_A, OWNER_A)).rejects.toMatchObject({ errorCode: 'CRM_INBOX_002' });
      await expect(service.assignAsSystem(2, SELLER_A, OWNER_A)).resolves.toBe(true);
      expect(prisma.crm_conversations.rows.find((c) => c.id === 2)?.assigned_user_id).toBe(SELLER_A);
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: OWNER_A,
          resourceId: 2,
          storeId: STORE_A,
          metadata: { reason: 'workflow_whatsapp_handoff' },
        }),
      );
      expect(events.publish).toHaveBeenCalledWith(expect.objectContaining({ conversation_id: 2, assigned_user_id: SELLER_A }));
      await expect(service.assignAsSystem(50, SELLER_A, OWNER_A)).resolves.toBe(false);
      // Same assignee again: no write, no audit, no event (shared with the inbox assign).
      audit.log.mockClear();
      events.publish.mockClear();
      await expect(service.assignAsSystem(2, SELLER_A, null)).resolves.toBe(true);
      expect(audit.log).not.toHaveBeenCalled();
      expect(events.publish).not.toHaveBeenCalled();
    });
  });
});
