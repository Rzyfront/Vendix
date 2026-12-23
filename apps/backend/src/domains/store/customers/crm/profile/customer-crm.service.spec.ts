import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { CustomerCrmService, businessDay } from './customer-crm.service';

const STORE = 10;
const OWNER = 1;
const SELLER = 2;
const STAFF = 3;
const CUSTOMER = 4;
const DAY = 86_400_000;

function as(user: 'owner' | 'seller', overrides: Record<string, unknown> = {}) {
  jest.spyOn(RequestContextService, 'getContext').mockReturnValue({
    store_id: STORE,
    user_id: user === 'owner' ? OWNER : SELLER,
    is_super_admin: false,
    is_owner: false,
    permissions:
      user === 'owner'
        ? [
            'store:customers:read',
            'store:customers:update',
            'store:crm_inbox:assign',
            'store:accounts_receivable:read',
          ]
        : ['store:customers:read', 'store:customers:update'],
    ...overrides,
  });
}

function membershipRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 99,
    crm_source: 'pos',
    crm_last_contact_at: null,
    whatsapp_consent: 'unknown',
    sms_consent: 'unknown',
    email_consent: 'opted_in',
    ai_ads_consent: 'unknown',
    consent_source: null,
    consent_updated_at: null,
    crm_owner: null,
    crm_stage: null,
    ...overrides,
  };
}

function setup(
  options: {
    member?: boolean;
    staff?: boolean;
    balance?: string | null;
    booking?: unknown;
    timezone?: string | null;
  } = {},
) {
  const now = Date.now();
  const prisma = {
    store_users: {
      // 1st call: membership of the customer; others: staff lookup.
      findFirst: jest.fn(async ({ where }: any) => {
        if (where.user_id === CUSTOMER) {
          return options.member === false ? null : membershipRow();
        }
        return options.staff === false ? null : { id: 5 };
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
      update: jest.fn(async () => ({})),
      findMany: jest.fn(async () => [
        { user_id: CUSTOMER, crm_owner: { id: SELLER, first_name: 'Sara', last_name: 'V' } },
        { user_id: 20, crm_owner: null },
      ]),
    },
    crm_consent_events: {
      createMany: jest.fn(async () => ({ count: 1 })),
      findMany: jest.fn(async () => []),
    },
    users: {
      findUnique: jest.fn(async () => ({
        id: CUSTOMER,
        first_name: 'Laura',
        last_name: 'Pérez',
      })),
    },
    crm_customer_tags: {
      findMany: jest.fn(async () => [
        { tag: { id: 1, name: 'VIP', color: '#f00' } },
      ]),
      deleteMany: jest.fn(async () => ({ count: 0 })),
      createMany: jest.fn(async () => ({ count: 1 })),
    },
    crm_tags: { count: jest.fn(async () => 1) },
    crm_tasks: { count: jest.fn(async () => 2) },
    crm_opportunities: {
      aggregate: jest.fn(async () => ({
        _count: { _all: 1 },
        _sum: { amount: new Prisma.Decimal('300000') },
      })),
    },
    crm_pipeline_stages: { findFirst: jest.fn(async () => ({ id: 7 })) },
    // QUI-1219: header indicators.
    accounts_receivable: {
      aggregate: jest.fn(async () => ({
        _sum: {
          balance:
            options.balance === null
              ? null
              : new Prisma.Decimal(options.balance ?? '0'),
        },
      })),
    },
    bookings: { findFirst: jest.fn(async () => options.booking ?? null) },
    crm_conversations: { count: jest.fn(async () => 0) },
    // H12: the store timezone (column first, then settings JSON).
    store_settings: {
      findFirst: jest.fn(async () => ({
        settings: {},
        stores: { timezone: options.timezone ?? null },
      })),
    },
    crm_notes: {
      create: jest.fn(async ({ data }: any) => ({ id: 1, ...data })),
      findFirst: jest.fn(async () => null),
      updateMany: jest.fn(),
      count: jest.fn(async () => 0),
      findMany: jest.fn(async () => []),
    },
  };
  // Five buyers: the customer bought yesterday, often and the most.
  const population = [
    { customer_id: CUSTOMER, orders: 12, spent: '900000', days: 1 },
    { customer_id: 20, orders: 1, spent: '10000', days: 300 },
    { customer_id: 21, orders: 2, spent: '20000', days: 200 },
    { customer_id: 22, orders: 3, spent: '30000', days: 100 },
    { customer_id: 23, orders: 4, spent: '40000', days: 50 },
  ].map((row) => ({
    customer_id: row.customer_id,
    _count: { _all: row.orders },
    _sum: { grand_total: new Prisma.Decimal(row.spent) },
    _max: { created_at: new Date(now - row.days * DAY) },
  }));
  const customers = {
    getSegmentPopulationForAgent: jest.fn(async () => population),
  };
  const history = { getCrmTimeline: jest.fn(async () => ({ data: [], meta: {} })) };
  const audit = { log: jest.fn(async () => undefined) };
  const service = new CustomerCrmService(
    prisma as any,
    audit as any,
    customers as any,
    history as any,
  );
  return { service, prisma, audit, customers, history };
}

async function rejectsWith(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(VendixHttpException);
  expect((error as VendixHttpException).errorCode).toBe(code);
}

afterEach(() => jest.restoreAllMocks());

describe('CustomerCrmService', () => {
  it('returns the CRM profile with tags, counters and RFM', async () => {
    as('owner');
    const { service } = setup();
    const profile = await service.getProfile(CUSTOMER);

    expect(profile).toMatchObject({
      customer: { id: CUSTOMER, first_name: 'Laura' },
      owner: null,
      source: 'pos',
      stage: null,
      consents: { whatsapp: 'unknown', sms: 'unknown', email: 'opted_in' },
      tags: [{ id: 1, name: 'VIP', color: '#f00' }],
      open_tasks: 2,
      open_opportunities: { count: 1, amount: '300000' },
    });
    expect(profile.rfm).toMatchObject({
      period_days: 365,
      recency_days: 1,
      frequency: 12,
      monetary: '900000.00',
      segment: 'Campeones',
    });
    expect(profile.rfm.scores).toEqual({ r: 5, f: 5, m: 5 });
  });

  it('QUI-1220: a seller counts the open opportunities they own or help with', async () => {
    as('seller');
    const { service, prisma } = setup();
    await service.getProfile(CUSTOMER);
    expect(prisma.crm_opportunities.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          customer_id: CUSTOMER,
          status: 'open',
          OR: [
            { owner_user_id: SELLER },
            { assignees: { some: { user_id: SELLER } } },
          ],
        },
      }),
    );
  });

  it('QUI-1216: shows the Meta ad the customer arrived through, or null', async () => {
    as('owner');
    const { service, prisma } = setup();
    expect((await service.getProfile(CUSTOMER)).ad_origin).toBeNull();

    const at = new Date('2026-12-05T15:00:00Z');
    prisma.store_users.findFirst.mockImplementationOnce(async () =>
      membershipRow({
        crm_source: 'meta_ad',
        crm_ad_at: at,
        crm_ad: {
          id: 70,
          source_id: '1202',
          headline: 'Sandalias',
          source_url: 'https://fb.me/x',
          campaign: { name: 'Verano' },
        },
      }),
    );
    const profile = await service.getProfile(CUSTOMER);
    expect(profile).toMatchObject({
      source: 'meta_ad',
      ad_origin: {
        ad_id: 70,
        source_id: '1202',
        headline: 'Sandalias',
        source_url: 'https://fb.me/x',
        campaign_name: 'Verano',
        at,
      },
    });
  });

  it('a seller counts the tasks assigned to them, theirs or where they are support', async () => {
    as('seller');
    const { service, prisma } = setup();
    await service.getProfile(CUSTOMER);
    const [open] = (prisma.crm_tasks.count as jest.Mock).mock.calls[0];
    expect(open.where).toEqual({
      customer_id: CUSTOMER,
      status: 'pending',
      OR: [
        { assigned_user_id: SELLER },
        { created_by_user_id: SELLER },
        { supporters: { some: { user_id: SELLER } } },
      ],
    });
  });

  it('a customer of another store answers 404', async () => {
    as('owner');
    const { service } = setup({ member: false });
    await rejectsWith(service.getProfile(CUSTOMER), 'CRM_CUSTOMER_001');
  });

  it('without assign a seller cannot change the owner', async () => {
    as('seller');
    const { service, prisma } = setup();
    await rejectsWith(
      service.updateProfile(CUSTOMER, { owner_user_id: SELLER }),
      'CRM_PROFILE_001',
    );
    expect(prisma.store_users.updateMany).not.toHaveBeenCalled();
  });

  it('ownersOf: one store-scoped read with the current owners and who can assign', async () => {
    as('owner');
    const { service, prisma } = setup();
    const result = await service.ownersOf([CUSTOMER, 20]);

    expect(prisma.store_users.findMany).toHaveBeenCalledTimes(1);
    expect(prisma.store_users.findMany).toHaveBeenCalledWith({
      where: { user_id: { in: [CUSTOMER, 20] } },
      select: { user_id: true, crm_owner: { select: { id: true, first_name: true, last_name: true } } },
    });
    expect(result.can_assign).toBe(true);
    expect(result.owners.get(CUSTOMER)).toEqual({ id: SELLER, first_name: 'Sara', last_name: 'V' });
    expect(result.owners.get(20)).toBeNull();
    expect(result.owners.has(99)).toBe(false);
  });

  it('ownersOf: a seller without assign gets can_assign false', async () => {
    as('seller');
    const { service } = setup();
    expect((await service.ownersOf([CUSTOMER])).can_assign).toBe(false);
  });

  it('ownersOf: no ids, no query', async () => {
    as('owner');
    const { service, prisma } = setup();
    const result = await service.ownersOf([]);
    expect(prisma.store_users.findMany).not.toHaveBeenCalled();
    expect(result.owners.size).toBe(0);
  });

  it('the owner must be active staff of the store', async () => {
    as('owner');
    const { service, prisma } = setup({ staff: false });
    await rejectsWith(
      service.updateProfile(CUSTOMER, { owner_user_id: STAFF }),
      'CRM_STAFF_001',
    );
    expect(prisma.store_users.updateMany).not.toHaveBeenCalled();
  });

  it('updates owner, source, stage and consents and audits the change', async () => {
    as('owner');
    const { service, prisma, audit } = setup();
    await service.updateProfile(CUSTOMER, {
      owner_user_id: STAFF,
      source: 'whatsapp',
      stage_id: 7,
      consents: { whatsapp: 'opted_in' },
    });

    const call = (prisma.store_users.updateMany as jest.Mock).mock.calls[0][0];
    expect(call.where).toEqual({ id: 99 });
    expect(call.data).toEqual({
      crm_owner_user_id: STAFF,
      crm_source: 'whatsapp',
      crm_stage_id: 7,
    });
    // QUI-1217: consents go through the recorder, with history and origin.
    expect(prisma.store_users.update).toHaveBeenCalledWith({
      where: { id: 99 },
      data: {
        whatsapp_consent: 'opted_in',
        consent_source: 'crm_profile',
        consent_updated_at: expect.any(Date),
      },
    });
    expect(prisma.crm_consent_events.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          customer_id: CUSTOMER,
          consent: 'whatsapp',
          previous_value: 'unknown',
          new_value: 'opted_in',
          source: 'crm_profile',
        }),
      ],
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        resource: 'customer_crm_profile',
        resourceId: CUSTOMER,
        oldValues: expect.objectContaining({ crm_owner_user_id: null }),
        newValues: expect.objectContaining({ whatsapp_consent: 'opted_in' }),
      }),
    );
  });

  it('returns the consent history of the customer, newest first (QUI-1217)', async () => {
    as('owner');
    const { service, prisma } = setup();
    const rows = [{ id: 2, consent: 'whatsapp', new_value: 'opted_out', source: 'whatsapp_keyword', actor: null }];
    (prisma.crm_consent_events.findMany as jest.Mock).mockResolvedValueOnce(rows);
    await expect(service.consentHistory(CUSTOMER)).resolves.toEqual(rows);
    expect(prisma.crm_consent_events.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { customer_id: CUSTOMER },
        orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      }),
    );
  });

  it('a seller can change source and stage (no owner)', async () => {
    as('seller');
    const { service, prisma } = setup();
    await service.updateProfile(CUSTOMER, { source: 'referral', stage_id: null });
    expect((prisma.store_users.updateMany as jest.Mock).mock.calls[0][0].data).toEqual({
      crm_source: 'referral',
      crm_stage_id: null,
    });
  });

  it('rejects a stage that does not exist in the store', async () => {
    as('owner');
    const { service, prisma } = setup();
    (prisma.crm_pipeline_stages.findFirst as jest.Mock).mockResolvedValueOnce(null);
    await rejectsWith(
      service.updateProfile(CUSTOMER, { stage_id: 123 }),
      'CRM_PIPELINE_001',
    );
  });

  it('setTags rejects a tag of another store and writes nothing', async () => {
    as('owner');
    const { service, prisma } = setup();
    (prisma.crm_tags.count as jest.Mock).mockResolvedValueOnce(1);
    await rejectsWith(service.setTags(CUSTOMER, [1, 2]), 'CRM_TAG_001');
    expect(prisma.crm_customer_tags.deleteMany).not.toHaveBeenCalled();
  });

  it('setTags replaces the set: removes the rest, adds the missing', async () => {
    as('owner');
    const { service, prisma } = setup();
    const tags = await service.setTags(CUSTOMER, [1, 1]);

    expect(prisma.crm_customer_tags.deleteMany).toHaveBeenCalledWith({
      where: { customer_id: CUSTOMER, tag_id: { notIn: [1] } },
    });
    expect(prisma.crm_customer_tags.createMany).toHaveBeenCalledWith({
      data: [
        { store_id: STORE, customer_id: CUSTOMER, tag_id: 1, created_by_user_id: OWNER },
      ],
      skipDuplicates: true,
    });
    expect(tags).toEqual([{ id: 1, name: 'VIP', color: '#f00' }]);
  });

  it('notes: creates with the author and trims the body', async () => {
    as('seller');
    const { service, prisma } = setup();
    await service.createNote(CUSTOMER, { body: '  Llamar el lunes  ' });
    expect(prisma.crm_notes.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          store_id: STORE,
          customer_id: CUSTOMER,
          body: 'Llamar el lunes',
          is_pinned: false,
          kind: 'note',
          created_by_user_id: SELLER,
        },
      }),
    );
  });

  it('notes: a seller cannot edit someone else’s note', async () => {
    as('seller');
    const { service, prisma } = setup();
    await rejectsWith(
      service.updateNote(CUSTOMER, 5, { is_pinned: true }),
      'CRM_NOTE_001',
    );
    expect(prisma.crm_notes.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 5,
          customer_id: CUSTOMER,
          created_by_user_id: SELLER,
          OR: [
            { source_conversation_id: null },
            { source_conversation: { assigned_user_id: SELLER } },
          ],
        },
      }),
    );
  });

  describe('QUI-1254 · notas escritas en la Bandeja', () => {
    it('a seller lists the profile notes and only the inbox notes of their conversations', async () => {
      as('seller');
      const { service, prisma } = setup();
      await service.listNotes(CUSTOMER, {});
      const where = {
        customer_id: CUSTOMER,
        OR: [
          { source_conversation_id: null },
          { source_conversation: { assigned_user_id: SELLER } },
        ],
      };
      expect(prisma.crm_notes.count).toHaveBeenCalledWith({ where });
      expect(prisma.crm_notes.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where }),
      );
    });

    it('the owner lists every note of the customer', async () => {
      as('owner');
      const { service, prisma } = setup();
      await service.listNotes(CUSTOMER, {});
      expect(prisma.crm_notes.count).toHaveBeenCalledWith({
        where: { customer_id: CUSTOMER },
      });
    });

    it('the text of a note written in the inbox is not edited from the profile', async () => {
      as('owner');
      const { service, prisma } = setup();
      prisma.crm_notes.findFirst.mockResolvedValueOnce({ id: 5, source_message_id: 300 } as never);
      await rejectsWith(
        service.updateNote(CUSTOMER, 5, { body: 'Otro texto' }),
        'CRM_NOTE_002',
      );
      expect(prisma.crm_notes.updateMany).not.toHaveBeenCalled();
    });

    it('a note written in the inbox can still be pinned', async () => {
      as('owner');
      const { service, prisma } = setup();
      prisma.crm_notes.findFirst
        .mockResolvedValueOnce({ id: 5, source_message_id: 300 } as never)
        .mockResolvedValueOnce({ id: 5, is_pinned: true } as never);
      await service.updateNote(CUSTOMER, 5, { is_pinned: true });
      expect(prisma.crm_notes.updateMany).toHaveBeenCalledWith({
        where: { id: 5, customer_id: CUSTOMER },
        data: { is_pinned: true },
      });
    });

    describe('r1 H1 · fijar por id respeta la visibilidad de la conversación', () => {
      /** Evaluates a `crm_notes` where like the database would, relations included. */
      function matches(row: Record<string, any>, where: Record<string, any>): boolean {
        return Object.entries(where).every(([key, value]) => {
          if (key === 'OR') {
            return (value as Record<string, any>[]).some((branch) => matches(row, branch));
          }
          if (value !== null && typeof value === 'object') {
            return row[key] != null && matches(row[key], value);
          }
          return row[key] === value;
        });
      }

      /** An inbox note the seller wrote in conversation 1, now assigned to `assignee`. */
      function inboxNoteOf(assignee: number | null) {
        const row = {
          id: 5,
          customer_id: CUSTOMER,
          created_by_user_id: SELLER,
          body: 'Pidió envío a Medellín',
          is_pinned: false,
          source_message_id: 300,
          source_conversation_id: 1,
          source_conversation: { assigned_user_id: assignee },
        };
        const context = setup();
        context.prisma.crm_notes.findFirst.mockImplementation((async ({ where }: any) =>
          matches(row, where) ? row : null) as never);
        return context;
      }

      it('a seller whose conversation was reassigned cannot pin the note nor read it back', async () => {
        as('seller');
        const { service, prisma } = inboxNoteOf(STAFF);
        await rejectsWith(
          service.updateNote(CUSTOMER, 5, { is_pinned: true }),
          'CRM_NOTE_001',
        );
        expect(prisma.crm_notes.updateMany).not.toHaveBeenCalled();
        expect(prisma.crm_notes.findFirst).toHaveBeenCalledTimes(1);
      });

      it('nor when the conversation was left unassigned', async () => {
        as('seller');
        const { service, prisma } = inboxNoteOf(null);
        await rejectsWith(
          service.updateNote(CUSTOMER, 5, { is_pinned: true }),
          'CRM_NOTE_001',
        );
        expect(prisma.crm_notes.updateMany).not.toHaveBeenCalled();
      });

      it('the seller still pins it while the conversation is theirs', async () => {
        as('seller');
        const { service, prisma } = inboxNoteOf(SELLER);
        const saved = await service.updateNote(CUSTOMER, 5, { is_pinned: true });
        expect(prisma.crm_notes.updateMany).toHaveBeenCalledWith({
          where: { id: 5, customer_id: CUSTOMER },
          data: { is_pinned: true },
        });
        expect(saved).toMatchObject({ id: 5, source_conversation_id: 1 });
      });

      it('the owner pins it whoever has the conversation', async () => {
        as('owner');
        const { service, prisma } = inboxNoteOf(STAFF);
        await service.updateNote(CUSTOMER, 5, { is_pinned: true });
        expect(prisma.crm_notes.updateMany).toHaveBeenCalledTimes(1);
      });
    });

    it('a note written in the profile keeps its text editable', async () => {
      as('owner');
      const { service, prisma } = setup();
      prisma.crm_notes.findFirst
        .mockResolvedValueOnce({ id: 6, source_message_id: null } as never)
        .mockResolvedValueOnce({ id: 6 } as never);
      await service.updateNote(CUSTOMER, 6, { body: '  Nuevo texto ' });
      expect(prisma.crm_notes.updateMany).toHaveBeenCalledWith({
        where: { id: 6, customer_id: CUSTOMER },
        data: { body: 'Nuevo texto' },
      });
    });
  });

  it('timeline passes the viewer so a seller sees only their own', async () => {
    as('seller');
    const { service, history } = setup();
    await service.timeline(CUSTOMER, {
      types: ['message'],
      before: '2026-10-29T12:00:00.000Z',
    });
    expect(history.getCrmTimeline).toHaveBeenCalledWith(CUSTOMER, {
      types: ['message'],
      before: new Date('2026-10-29T12:00:00.000Z'),
      limit: 20,
      viewer: {
        store_id: STORE,
        user_id: SELLER,
        can_see_all: false,
        can_see_all_tasks: false,
      },
      can_read_invoices: false,
    });
  });

  it('r5 H3: invoices reach the timeline only with invoicing:read', async () => {
    as('seller', {
      permissions: ['store:customers:read', 'invoicing:read'],
    });
    const { service, history } = setup();
    await service.timeline(CUSTOMER, { types: ['invoice'] });
    expect(history.getCrmTimeline).toHaveBeenCalledWith(
      CUSTOMER,
      expect.objectContaining({ can_read_invoices: true }),
    );
  });

  describe('QUI-1219 · indicadores del encabezado y actividades', () => {
    it('suma el saldo pendiente de la cartera abierta y trae la próxima reserva', async () => {
      as('owner');
      const { service, prisma } = setup({
        balance: '150000.50',
        booking: {
          id: 41,
          booking_number: 'RES-41',
          date: new Date('2027-01-10T00:00:00Z'),
          start_time: '15:00',
          status: 'confirmed',
          product: { name: 'Corte' },
        },
      });
      const profile = await service.getProfile(CUSTOMER);

      expect(profile.pending_balance).toBe('150000.5');
      expect(profile.next_booking).toEqual({
        id: 41,
        booking_number: 'RES-41',
        date: '2027-01-10',
        start_time: '15:00',
        status: 'confirmed',
        product_name: 'Corte',
      });
      expect(prisma.accounts_receivable.aggregate).toHaveBeenCalledWith({
        where: { customer_id: CUSTOMER, status: { in: ['open', 'partial', 'overdue'] } },
        _sum: { balance: true },
      });
      const bookingQuery = (prisma.bookings.findFirst as jest.Mock).mock.calls[0][0];
      expect(bookingQuery.where).toMatchObject({
        customer_id: CUSTOMER,
        status: { in: ['pending', 'confirmed'] },
      });
      expect(bookingQuery.orderBy).toEqual([{ date: 'asc' }, { start_time: 'asc' }]);
    });

    it('sin cartera ni reservas: saldo 0 y sin próxima reserva', async () => {
      as('owner');
      const { service } = setup({ balance: null });
      const profile = await service.getProfile(CUSTOMER);
      expect(profile.pending_balance).toBe('0');
      expect(profile.next_booking).toBeNull();
    });

    it('H8: sin store:accounts_receivable:read el saldo es null y no se consulta la cartera', async () => {
      as('seller');
      const { service, prisma } = setup({ balance: '150000' });
      const profile = await service.getProfile(CUSTOMER);
      expect(profile.pending_balance).toBeNull();
      expect(prisma.accounts_receivable.aggregate).not.toHaveBeenCalled();
    });

    it('H8: el super admin y el dueño leen el saldo aunque no listen el permiso', async () => {
      for (const flag of ['is_super_admin', 'is_owner']) {
        as('seller', { [flag]: true });
        const { service } = setup({ balance: '150000' });
        const profile = await service.getProfile(CUSTOMER);
        expect(profile.pending_balance).toBe('150000');
        jest.restoreAllMocks();
      }
    });

    it('H12: la próxima reserva usa la zona horaria de la tienda y cae a Bogotá', async () => {
      // 2027-01-10T03:00Z is Jan 9 in Bogota (UTC-5) but Jan 10 in Madrid.
      jest.useFakeTimers().setSystemTime(new Date('2027-01-10T03:00:00Z'));
      try {
        as('owner');
        const madrid = setup({ timezone: 'Europe/Madrid' });
        await madrid.service.getProfile(CUSTOMER);
        expect(
          (madrid.prisma.bookings.findFirst as jest.Mock).mock.calls[0][0].where.date.gte.toISOString(),
        ).toBe('2027-01-10T00:00:00.000Z');

        const fallback = setup({ timezone: null });
        await fallback.service.getProfile(CUSTOMER);
        expect(
          (fallback.prisma.bookings.findFirst as jest.Mock).mock.calls[0][0].where.date.gte.toISOString(),
        ).toBe('2027-01-09T00:00:00.000Z');
      } finally {
        jest.useRealTimers();
      }
    });

    it('la próxima reserva cuenta desde el día de la tienda (Bogotá), no el UTC', () => {
      // 20:00 en Bogotá del 9 de enero = 01:00 UTC del 10.
      expect(businessDay(new Date('2027-01-10T01:00:00Z')).toISOString()).toBe(
        '2027-01-09T00:00:00.000Z',
      );
    });

    it('registrar una llamada guarda la nota con su tipo', async () => {
      as('seller');
      const { service, prisma } = setup();
      await service.createNote(CUSTOMER, { body: 'Confirmó la entrega', kind: 'call' });
      expect(prisma.crm_notes.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ body: 'Confirmó la entrega', kind: 'call' }),
        }),
      );
    });
  });
});
