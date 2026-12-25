import { Prisma } from '@prisma/client';
import { CustomerHistoryService } from './customer-history.service';

const CUSTOMER = 4;
const SELLER = 2;
const at = (iso: string) => new Date(iso);

function setup(
  segmentEvents: any[] = [],
  extraTasks: any[] = [],
  extra: { notes?: any[]; invoices?: any[]; messages?: any[] } = {},
) {
  const table = (rows: any[] = []) => ({
    findMany: jest.fn(async ({ take }: any) => rows.slice(0, take)),
  });
  // The completed-tasks source asks for `status: 'done'`; the mock honours it.
  const tasks = (rows: any[] = []) => ({
    findMany: jest.fn(async ({ where, take }: any) =>
      rows
        .filter((row) => !where?.status || row.status === where.status)
        .slice(0, take),
    ),
  });
  // QUI-1219: plain notes (`kind: 'note'`) and logged activities share the table.
  const notes = (rows: any[] = []) => ({
    findMany: jest.fn(async ({ where, take }: any) =>
      rows
        .filter((row) => {
          const kind = row.kind ?? 'note';
          if (typeof where?.kind === 'string') return kind === where.kind;
          if (where?.kind?.not) return kind !== where.kind.not;
          return true;
        })
        .slice(0, take),
    ),
  });
  // QUI-1219: `email`/`whatsapp` filter messages by channel.
  const messages = (rows: any[] = []) => ({
    findMany: jest.fn(async ({ where, take }: any) =>
      rows
        .filter((row) => {
          const matches = (c: any) =>
            (!c?.in || c.in.includes(row.channel)) &&
            (!c?.notIn || !c.notIn.includes(row.channel));
          if (where?.OR) return where.OR.some((w: any) => matches(w.channel));
          return matches(where?.channel);
        })
        .slice(0, take),
    ),
  });
  const prisma = {
    orders: table([
      {
        id: 11,
        order_number: 'ORD-11',
        grand_total: new Prisma.Decimal('120000'),
        currency: 'COP',
        state: 'finished',
        channel: 'pos',
        created_at: at('2026-10-20T10:00:00Z'),
      },
    ]),
    payments: table([
      {
        id: 21,
        amount: new Prisma.Decimal('120000'),
        currency: 'COP',
        state: 'succeeded',
        created_at: at('2026-10-20T10:05:00Z'),
        orders: { id: 11, order_number: 'ORD-11' },
      },
    ]),
    quotations: table([
      {
        id: 31,
        quotation_number: 'COT-31',
        grand_total: new Prisma.Decimal('500000'),
        status: 'sent',
        valid_until: null,
        created_at: at('2026-10-25T09:00:00Z'),
      },
    ]),
    bookings: table([
      {
        id: 41,
        booking_number: 'RES-41',
        date: at('2026-10-30T00:00:00Z'),
        start_time: '15:00',
        status: 'confirmed',
        created_at: at('2026-10-18T08:00:00Z'),
        product: { name: 'Corte' },
      },
    ]),
    crm_messages: messages([
      ...(extra.messages ?? []),
      {
        id: 51,
        conversation_id: 7,
        direction: 'inbound',
        channel: 'whatsapp',
        status: 'received',
        body: 'Hola, ¿tienen talla M?',
        subject: null,
        origin: null,
        template_name: null,
        created_at: at('2026-10-29T12:00:00Z'),
        sent_by: null,
      },
    ]),
    crm_tasks: tasks([
      {
        id: 61,
        title: 'Llamar para cerrar',
        status: 'pending',
        due_at: at('2026-11-02T15:00:00Z'),
        outcome_note: null,
        completed_at: null,
        created_at: at('2026-10-28T12:00:00Z'),
        assigned_user: null,
        created_by: { id: 1, first_name: 'Ana', last_name: null },
        previous_task: null,
      },
      ...extraTasks,
    ]),
    crm_notes: notes([
      {
        id: 71,
        body: 'Prefiere que le escriban en la tarde',
        is_pinned: true,
        created_at: at('2026-10-30T18:00:00Z'),
        created_by: { id: 1, first_name: 'Ana', last_name: null },
      },
      ...(extra.notes ?? []),
    ]),
    crm_segment_member_events: table(segmentEvents),
    invoices: table(extra.invoices ?? []),
  };
  const service = new CustomerHistoryService(
    prisma as any,
    {} as any,
    {} as any,
  );
  return { service, prisma };
}

const owner = { user_id: 1, can_see_all: true };
const seller = { user_id: SELLER, can_see_all: false };

describe('CustomerHistoryService.getCrmTimeline', () => {
  it('merges every source newest first with a common item shape', async () => {
    const { service } = setup();
    const result = await service.getCrmTimeline(CUSTOMER, {
      limit: 20,
      viewer: owner,
    });

    expect(result.data.map((item) => item.type)).toEqual([
      'note',
      'message',
      'task',
      'quotation',
      'payment',
      'order',
      'booking',
    ]);
    expect(result.data[5]).toEqual({
      type: 'order',
      at: at('2026-10-20T10:00:00Z'),
      title: 'Pedido ORD-11',
      summary: 'Canal: pos',
      status: 'finished',
      amount: '120000',
      currency: 'COP',
      ref: { kind: 'order', id: 11 },
      actor: null,
    });
    // The inbox opens a conversation: a message points to it.
    expect(result.data[1].ref).toEqual({ kind: 'message', id: 7 });
    expect(result.meta).toEqual({ has_more: false, next_before: null });
  });

  it('a recorded email reads by its subject and carries its origin (QUI-1198)', async () => {
    const { service, prisma } = setup();
    prisma.crm_messages.findMany.mockResolvedValueOnce([
      {
        id: 52,
        conversation_id: 8,
        direction: 'outbound',
        channel: 'email',
        status: 'delivered',
        body: 'Hola Ana, tu pedido ORD-11 fue confirmado...',
        subject: 'Confirmamos tu pedido ORD-11',
        origin: 'notification',
        template_name: null,
        created_at: at('2026-10-29T12:00:00Z'),
        sent_by: null,
      },
    ]);
    const result = await service.getCrmTimeline(CUSTOMER, {
      types: ['message'],
      limit: 20,
      viewer: owner,
    });

    expect(prisma.crm_messages.findMany.mock.calls[0][0].select).toMatchObject({
      subject: true,
      origin: true,
    });
    expect(result.data[0]).toMatchObject({
      title: 'Mensaje enviado por email',
      summary: 'Confirmamos tu pedido ORD-11',
      origin: 'notification',
      ref: { kind: 'message', id: 8 },
    });
  });

  it('the first page puts no created_at filter on any source', async () => {
    const { service, prisma } = setup();
    // Every source, invoices included (r5 H3: they need invoicing:read).
    await service.getCrmTimeline(CUSTOMER, {
      limit: 20,
      viewer: owner,
      can_read_invoices: true,
    });
    for (const table of Object.values(prisma)) {
      const where = (table.findMany as jest.Mock).mock.calls[0][0].where;
      expect(where).not.toHaveProperty('created_at');
    }
  });

  it('reads only the requested sources', async () => {
    const { service, prisma } = setup();
    const result = await service.getCrmTimeline(CUSTOMER, {
      types: ['segment', 'order'],
      limit: 20,
      viewer: owner,
    });

    expect(result.data.map((item) => item.type)).toEqual(['order']);
    expect(prisma.payments.findMany).not.toHaveBeenCalled();
    expect(prisma.crm_messages.findMany).not.toHaveBeenCalled();
  });

  it('pages with next_before and filters strictly older rows', async () => {
    const { service, prisma } = setup();
    const first = await service.getCrmTimeline(CUSTOMER, {
      limit: 2,
      viewer: owner,
    });

    expect(first.data.map((item) => item.type)).toEqual(['note', 'message']);
    expect(first.meta).toEqual({
      has_more: true,
      next_before: '2026-10-29T12:00:00.000Z',
    });

    await service.getCrmTimeline(CUSTOMER, {
      limit: 2,
      before: new Date(first.meta.next_before as string),
      viewer: owner,
    });
    expect(prisma.orders.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          customer_id: CUSTOMER,
          created_at: { lt: at('2026-10-29T12:00:00Z') },
        },
        take: 2,
      }),
    );
  });

  it('a seller only reads messages and tasks assigned to them, theirs or where they are support', async () => {
    const { service, prisma } = setup();
    await service.getCrmTimeline(CUSTOMER, { limit: 20, viewer: seller });

    expect(prisma.crm_messages.findMany.mock.calls[0][0].where).toEqual({
      conversation: { customer_id: CUSTOMER, assigned_user_id: SELLER },
      profile_note: { is: null },
    });
    expect(prisma.crm_tasks.findMany.mock.calls[0][0].where).toEqual({
      customer_id: CUSTOMER,
      OR: [
        { assigned_user_id: SELLER },
        { created_by_user_id: SELLER },
        { supporters: { some: { user_id: SELLER } } },
      ],
    });
  });

  it('keeps the booking-only history contract unchanged', async () => {
    const { service, prisma } = setup();
    (prisma.bookings as any).count = jest.fn(async () => 1);
    (prisma.bookings.findMany as jest.Mock).mockResolvedValueOnce([
      {
        id: 41,
        booking_number: 'RES-41',
        date: at('2026-10-30T00:00:00Z'),
        start_time: '15:00',
        end_time: '16:00',
        status: 'confirmed',
        product: { id: 1, name: 'Corte' },
        provider: null,
        data_collection_submissions: [],
        metadata_snapshot: null,
        consultation_notes: [],
      },
    ]);

    const result = await service.getTimeline(CUSTOMER, 1, 20);

    expect(result.meta).toEqual({ total: 1, page: 1, limit: 20, total_pages: 1 });
    expect(result.data[0]).toMatchObject({ id: 41, booking_number: 'RES-41' });
  });

  it('shows every segment change with its origin, who and when (QUI-1135)', async () => {
    const ana = { id: 1, first_name: 'Ana', last_name: null };
    const { service } = setup([
      { id: 91, segment_name: 'VIP', action: 'added', source: 'task', source_label: 'Llamar para cerrar', created_at: at('2026-11-04T10:00:00Z'), created_by: ana },
      { id: 92, segment_name: 'Prospectos', action: 'removed', source: 'stage_rule', source_label: 'Negociación', created_at: at('2026-11-03T10:00:00Z'), created_by: ana },
      { id: 93, segment_name: 'Mayoristas', action: 'added', source: 'pipeline', source_label: 'Dotación oficina', created_at: at('2026-11-02T10:00:00Z'), created_by: ana },
      { id: 94, segment_name: 'Mayoristas', action: 'removed', source: 'manual', source_label: null, created_at: at('2026-11-01T10:00:00Z'), created_by: null },
    ]);
    const result = await service.getCrmTimeline(CUSTOMER, {
      types: ['segment'],
      limit: 20,
      viewer: seller,
    });
    expect(result.data.map(({ title, summary }) => [title, summary])).toEqual([
      ['Agregado al segmento VIP', 'Al completar la tarea · Llamar para cerrar'],
      ['Quitado del segmento Prospectos', 'Automático al entrar a la etapa Negociación'],
      ['Agregado al segmento Mayoristas', 'Desde el pipeline · Dotación oficina'],
      ['Quitado del segmento Mayoristas', 'A mano desde la ficha'],
    ]);
    expect(result.data[0]).toEqual({
      type: 'segment',
      at: at('2026-11-04T10:00:00Z'),
      title: 'Agregado al segmento VIP',
      summary: 'Al completar la tarea · Llamar para cerrar',
      status: 'task',
      amount: null,
      currency: null,
      ref: { kind: 'segment', id: 91 },
      actor: ana,
    });
  });

  describe('QUI-1221 · completed tasks with their outcome and follow-ups', () => {
    const ana = { id: 1, first_name: 'Ana', last_name: null };
    const completed = {
      id: 62,
      title: 'Primera llamada',
      status: 'done',
      due_at: null,
      outcome_note: 'Le interesa el plan anual, pidió cotización',
      completed_at: at('2026-10-31T09:00:00Z'),
      created_at: at('2026-10-27T08:00:00Z'),
      assigned_user: ana,
      created_by: ana,
      previous_task: null,
    };
    const followUp = {
      id: 63,
      title: 'Enviar cotización',
      status: 'pending',
      due_at: at('2026-11-03T14:00:00Z'),
      outcome_note: null,
      completed_at: null,
      // Created in the same step that completed the previous one, just after.
      created_at: at('2026-10-31T09:00:01Z'),
      assigned_user: ana,
      created_by: ana,
      previous_task: { id: 62, title: 'Primera llamada' },
    };

    it('the completion is its own event, at completed_at, with the outcome note', async () => {
      const { service } = setup([], [completed]);
      const result = await service.getCrmTimeline(CUSTOMER, {
        types: ['task'],
        limit: 20,
        viewer: owner,
      });
      expect(result.data[0]).toEqual({
        type: 'task',
        at: at('2026-10-31T09:00:00Z'),
        title: 'Tarea completada: Primera llamada',
        summary: 'Resultado: Le interesa el plan anual, pidió cotización',
        status: 'done',
        amount: null,
        currency: null,
        ref: { kind: 'task', id: 62 },
        actor: ana,
        event: 'completed',
        outcome_note: 'Le interesa el plan anual, pidió cotización',
        previous_task: null,
      });
      // Its creation still shows when it was created.
      expect(result.data.map((item) => [item.ref.id, item.event])).toEqual([
        [62, 'completed'],
        [61, 'created'],
        [62, 'created'],
      ]);
    });

    it('the completion is told by who completed it, not by its assignee', async () => {
      const beto = { id: 2, first_name: 'Beto', last_name: null };
      const { service } = setup([], [{ ...completed, completed_by: beto }]);
      const result = await service.getCrmTimeline(CUSTOMER, {
        types: ['task'],
        limit: 20,
        viewer: owner,
      });
      const done = result.data.find((item) => item.event === 'completed');
      expect(done?.actor).toEqual(beto);
    });

    it('the outcome note only travels on the completion, not on the creation', async () => {
      const { service } = setup([], [completed]);
      const result = await service.getCrmTimeline(CUSTOMER, {
        types: ['task'],
        limit: 20,
        viewer: owner,
      });
      const created = result.data.find(
        (item) => item.ref.id === 62 && item.event === 'created',
      );
      expect(created).toBeDefined();
      expect(created).not.toHaveProperty('outcome_note');
    });

    it('the follow-up says where it came from', async () => {
      const { service } = setup([], [completed, followUp]);
      const result = await service.getCrmTimeline(CUSTOMER, {
        types: ['task'],
        limit: 20,
        viewer: owner,
      });
      const item = result.data.find((row) => row.ref.id === 63);
      expect(item).toMatchObject({
        event: 'created',
        title: 'Enviar cotización',
        // The due date goes apart (never a raw ISO in the text): the client
        // formats it in the store time zone.
        summary: 'Viene de «Primera llamada»',
        previous_task: { id: 62, title: 'Primera llamada' },
        due_at: new Date('2026-11-03T14:00:00.000Z'),
      });
    });

    it('sits in chronological order next to notes and messages', async () => {
      const { service } = setup([], [completed, followUp]);
      const result = await service.getCrmTimeline(CUSTOMER, {
        types: ['note', 'message', 'task'],
        limit: 20,
        viewer: owner,
      });
      expect(result.data.map((item) => `${item.type}:${item.ref.id}`)).toEqual([
        'task:63',
        'task:62',
        'note:71',
        'message:7',
        'task:61',
        'task:62',
      ]);
      const times = result.data.map((item) => item.at.getTime());
      expect([...times].sort((a, b) => b - a)).toEqual(times);
    });

    it('pages completions by completed_at and keeps the seller filter', async () => {
      const { service, prisma } = setup([], [completed]);
      await service.getCrmTimeline(CUSTOMER, { limit: 20, viewer: seller });
      expect(prisma.crm_tasks.findMany.mock.calls[1][0]).toMatchObject({
        where: {
          customer_id: CUSTOMER,
          status: 'done',
          completed_at: { not: null },
          OR: [
            { assigned_user_id: SELLER },
            { created_by_user_id: SELLER },
            { supporters: { some: { user_id: SELLER } } },
          ],
        },
        orderBy: { completed_at: 'desc' },
      });
      const before = at('2026-10-31T00:00:00Z');
      await service.getCrmTimeline(CUSTOMER, { limit: 20, before, viewer: owner });
      expect(prisma.crm_tasks.findMany.mock.calls[3][0].where).toEqual({
        customer_id: CUSTOMER,
        status: 'done',
        completed_at: { lt: before },
      });
    });
  });

  describe('QUI-1219 · correos, WhatsApp, llamadas y facturas', () => {
    const email = {
      id: 52,
      conversation_id: 8,
      direction: 'outbound',
      channel: 'email',
      status: 'delivered',
      body: null,
      subject: 'Tu cotización',
      origin: 'direct',
      template_name: null,
      created_at: at('2026-10-31T09:00:00Z'),
      sent_by: { id: 1, first_name: 'Ana', last_name: null },
    };
    const call = {
      id: 72,
      body: 'Llamó para confirmar la entrega',
      is_pinned: false,
      kind: 'call',
      created_at: at('2026-11-01T10:00:00Z'),
      created_by: { id: 1, first_name: 'Ana', last_name: null },
    };
    const invoice = {
      id: 81,
      invoice_number: 'FE-81',
      invoice_type: 'sales_invoice',
      status: 'accepted',
      total_amount: new Prisma.Decimal('120000'),
      currency: 'COP',
      issue_date: at('2026-10-20T11:00:00Z'),
    };

    it('«Correos» reads only email messages and «WhatsApp» only WhatsApp ones, each with its channel', async () => {
      const { service, prisma } = setup([], [], { messages: [email] });

      const emails = await service.getCrmTimeline(CUSTOMER, {
        types: ['email'],
        limit: 20,
        viewer: owner,
      });
      expect(prisma.crm_messages.findMany.mock.calls[0][0].where.channel).toEqual({
        in: ['email'],
      });
      expect(emails.data.map((item) => [item.type, item.channel, item.summary])).toEqual([
        ['message', 'email', 'Tu cotización'],
      ]);

      const chats = await service.getCrmTimeline(CUSTOMER, {
        types: ['whatsapp'],
        limit: 20,
        viewer: owner,
      });
      expect(chats.data.map((item) => [item.type, item.channel])).toEqual([
        ['message', 'whatsapp'],
      ]);
      expect(prisma.orders.findMany).not.toHaveBeenCalled();
    });

    it('«Notas» also reads the inbox internal notes and «Otros mensajes» every uncovered channel (H2)', async () => {
      const internal = { ...email, id: 53, channel: 'internal_note', subject: null, body: 'Nota' };
      const sms = { ...email, id: 54, channel: 'sms', subject: null, body: 'Hola' };
      const rows = [email, internal, sms];

      const notes = setup([], [], { messages: rows });
      const noteResult = await notes.service.getCrmTimeline(CUSTOMER, {
        types: ['note'],
        limit: 20,
        viewer: owner,
      });
      expect(notes.prisma.crm_messages.findMany.mock.calls[0][0].where.channel).toEqual({
        in: ['internal_note'],
      });
      expect(noteResult.data.filter((i) => i.type === 'message').map((i) => i.channel)).toEqual([
        'internal_note',
      ]);

      const other = setup([], [], { messages: rows });
      const otherResult = await other.service.getCrmTimeline(CUSTOMER, {
        types: ['other_message'],
        limit: 20,
        viewer: owner,
      });
      expect(other.prisma.crm_messages.findMany.mock.calls[0][0].where.channel).toEqual({
        notIn: ['email', 'whatsapp', 'internal_note'],
      });
      expect(otherResult.data.map((i) => i.channel)).toEqual(['sms']);
      expect(other.prisma.orders.findMany).not.toHaveBeenCalled();

      const both = setup([], [], { messages: rows });
      const bothResult = await both.service.getCrmTimeline(CUSTOMER, {
        types: ['email', 'other_message'],
        limit: 20,
        viewer: owner,
      });
      expect(bothResult.data.map((i) => i.channel).sort()).toEqual(['email', 'sms']);
    });

    it('«Mensajes» (or no filter) keeps reading every channel', async () => {
      const { service, prisma } = setup([], [], { messages: [email] });
      await service.getCrmTimeline(CUSTOMER, { limit: 20, viewer: owner });
      expect(prisma.crm_messages.findMany.mock.calls[0][0].where).not.toHaveProperty('channel');
    });

    it('a logged call is an activity item, never a note, and plain notes stay notes', async () => {
      const { service, prisma } = setup([], [], { notes: [call] });
      const result = await service.getCrmTimeline(CUSTOMER, { limit: 20, viewer: owner });

      const activity = result.data.find((item) => item.type === 'activity');
      expect(activity).toEqual({
        type: 'activity',
        at: at('2026-11-01T10:00:00Z'),
        title: 'Llamada',
        summary: 'Llamó para confirmar la entrega',
        status: null,
        amount: null,
        currency: null,
        ref: { kind: 'activity', id: 72 },
        actor: { id: 1, first_name: 'Ana', last_name: null },
        activity_kind: 'call',
      });
      expect(result.data.filter((item) => item.type === 'note').map((item) => item.ref.id)).toEqual([71]);
      const wheres = prisma.crm_notes.findMany.mock.calls.map((call: any[]) => call[0].where.kind);
      expect(wheres).toEqual(['note', { not: 'note' }]);
    });

    it('«Llamadas y actividades» reads only the activities', async () => {
      const { service } = setup([], [], { notes: [call] });
      const result = await service.getCrmTimeline(CUSTOMER, {
        types: ['activity'],
        limit: 20,
        viewer: owner,
      });
      expect(result.data.map((item) => item.type)).toEqual(['activity']);
    });

    it('an invoice sits at its issue date with its number, status and total, and pages by issue_date', async () => {
      const { service, prisma } = setup([], [], { invoices: [invoice] });
      const result = await service.getCrmTimeline(CUSTOMER, {
        types: ['invoice'],
        limit: 20,
        viewer: owner,
        can_read_invoices: true,
      });
      expect(result.data).toEqual([
        {
          type: 'invoice',
          at: at('2026-10-20T11:00:00Z'),
          title: 'Factura FE-81',
          summary: null,
          status: 'accepted',
          amount: '120000',
          currency: 'COP',
          ref: { kind: 'invoice', id: 81 },
          actor: null,
        },
      ]);

      await service.getCrmTimeline(CUSTOMER, {
        types: ['invoice'],
        limit: 20,
        before: at('2026-10-21T00:00:00Z'),
        viewer: owner,
        can_read_invoices: true,
      });
      expect(prisma.invoices.findMany).toHaveBeenLastCalledWith(
        expect.objectContaining({
          where: { customer_id: CUSTOMER, issue_date: { lt: at('2026-10-21T00:00:00Z') } },
          orderBy: { issue_date: 'desc' },
        }),
      );
    });

    it('a credit note and a draft read as such', async () => {
      const { service } = setup([], [], {
        invoices: [
          { ...invoice, id: 82, invoice_type: 'credit_note', invoice_number: 'NC-1' },
          { ...invoice, id: 83, invoice_number: null, status: 'draft' },
        ],
      });
      const result = await service.getCrmTimeline(CUSTOMER, {
        types: ['invoice'],
        limit: 20,
        viewer: owner,
        can_read_invoices: true,
      });
      expect(result.data.map((item) => item.title)).toEqual([
        'Nota crédito NC-1',
        'Factura (borrador)',
      ]);
    });

    it('r5 H3: without invoicing:read no invoice is read, even when asked for', async () => {
      const { service, prisma } = setup([], [], { invoices: [invoice] });
      const result = await service.getCrmTimeline(CUSTOMER, {
        types: ['invoice'],
        limit: 20,
        viewer: owner,
      });
      expect(result.data).toEqual([]);
      expect(prisma.invoices.findMany).not.toHaveBeenCalled();
    });
  });
});

describe('QUI-1254 · notas internas de la Bandeja en el perfil', () => {
  const inboxNote = {
    id: 81,
    body: 'Pidió envío a Medellín',
    is_pinned: false,
    source_conversation_id: 7,
    created_at: at('2026-11-02T22:31:00Z'),
    created_by: { id: SELLER, first_name: 'Andrés', last_name: null },
  };
  const oldInternalNote = {
    id: 55,
    conversation_id: 7,
    direction: 'outbound',
    channel: 'internal_note',
    status: 'sent',
    body: 'Nota vieja de la Bandeja',
    subject: null,
    origin: null,
    template_name: null,
    created_at: at('2026-10-31T09:00:00Z'),
    sent_by: { id: SELLER, first_name: 'Andrés', last_name: null },
  };

  it('a note written in the inbox is a profile note that points to its conversation', async () => {
    const { service } = setup([], [], { notes: [inboxNote] });
    const result = await service.getCrmTimeline(CUSTOMER, {
      types: ['note'],
      limit: 20,
      viewer: owner,
    });

    expect(result.data.find((item) => item.ref.id === 81)).toEqual({
      type: 'note',
      at: at('2026-11-02T22:31:00Z'),
      title: 'Nota',
      summary: 'Pidió envío a Medellín',
      status: null,
      amount: null,
      currency: null,
      ref: { kind: 'note', id: 81 },
      actor: { id: SELLER, first_name: 'Andrés', last_name: null },
      source_conversation_id: 7,
    });
  });

  it('the message that became a profile note is not read again: it shows once', async () => {
    const { service, prisma } = setup();
    await service.getCrmTimeline(CUSTOMER, { limit: 20, viewer: owner });
    await service.getCrmTimeline(CUSTOMER, { types: ['note'], limit: 20, viewer: owner });

    for (const [args] of prisma.crm_messages.findMany.mock.calls) {
      expect(args.where.profile_note).toEqual({ is: null });
    }
    expect(prisma.crm_notes.findMany.mock.calls[0][0].select).toMatchObject({
      source_conversation_id: true,
    });
  });

  it('an old inbox note (no profile note) still shows as a message, without the «sent» status', async () => {
    const { service } = setup([], [], { messages: [oldInternalNote] });
    const result = await service.getCrmTimeline(CUSTOMER, {
      types: ['note'],
      limit: 20,
      viewer: owner,
    });

    expect(result.data.find((item) => item.type === 'message')).toMatchObject({
      title: 'Nota interna en la bandeja',
      summary: 'Nota vieja de la Bandeja',
      status: null,
      channel: 'internal_note',
      ref: { kind: 'message', id: 7 },
    });
    const whatsapp = await setup().service.getCrmTimeline(CUSTOMER, {
      types: ['whatsapp'],
      limit: 20,
      viewer: owner,
    });
    expect(whatsapp.data[0].status).toBe('received');
  });

  it('a seller only reads the inbox notes of conversations assigned to them; the owner reads all', async () => {
    const asSeller = setup();
    await asSeller.service.getCrmTimeline(CUSTOMER, { types: ['note'], limit: 20, viewer: seller });
    expect(asSeller.prisma.crm_notes.findMany.mock.calls[0][0].where).toEqual({
      customer_id: CUSTOMER,
      kind: 'note',
      OR: [
        { source_conversation_id: null },
        { source_conversation: { assigned_user_id: SELLER } },
      ],
    });

    const asOwner = setup();
    await asOwner.service.getCrmTimeline(CUSTOMER, { types: ['note'], limit: 20, viewer: owner });
    expect(asOwner.prisma.crm_notes.findMany.mock.calls[0][0].where).toEqual({
      customer_id: CUSTOMER,
      kind: 'note',
    });
  });
});
