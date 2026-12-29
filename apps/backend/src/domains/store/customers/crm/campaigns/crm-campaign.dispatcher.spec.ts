import { freezeDate } from '../../../../../testing/freeze-date';
import { Logger } from '@nestjs/common';
import { RequestContextService } from '@common/context/request-context.service';
import { CAMPAIGN_STUCK_MS, CrmCampaignDispatcher } from './crm-campaign.dispatcher';
import { CrmCampaignsService } from './crm-campaigns.service';
import { CrmUnsubscribeService } from './crm-unsubscribe.service';

// Saturday, 10 a. m. in Colombia: inside the legal hours of advertising.
const NOW = new Date('2026-10-31T15:00:00Z');

function campaign(overrides: Record<string, unknown> = {}) {
  return {
    id: 30,
    store_id: 1,
    channel: 'sms',
    segment_id: 4,
    template_name: null,
    template_language: null,
    template_variables: null,
    body: 'Hola {first_name}',
    subject: null,
    status: 'sending',
    recipients_total: 0,
    estimated_cost: 0.015,
    created_by_user_id: 9,
    ...overrides,
  };
}

const eligible = [
  { customer_id: 1, address: '+573001234501', first_name: 'Ana', last_name: 'Gil' },
  { customer_id: 2, address: '+573001234502', first_name: 'Luis', last_name: 'Paz' },
  { customer_id: 5, address: '+573001234505', first_name: 'Eva', last_name: 'Sol' },
];

function setup(options: {
  row?: ReturnType<typeof campaign> | null;
  estimate?: Record<string, unknown>;
  recipients?: typeof eligible;
  env?: Record<string, string>;
  lock?: string | null;
  template?: Record<string, unknown> | null;
  assignment?: { enabled: boolean } | null;
  active?: { template_id: number } | null;
  emailAssignment?: { template_id: number } | null;
  emailTemplate?: { id: number; name?: string | null } | null;
} = {}) {
  const row = options.row === undefined ? campaign() : options.row;
  let nextMessage = 100;
  let nextConversation = 50;
  const created: number[] = [];
  const prisma = {
    $transaction: jest.fn(),
    audit_logs: { findMany: jest.fn().mockResolvedValue([]) },
    withoutScope: () => ({
      users: { findMany: jest.fn().mockResolvedValue([{ id: 9, first_name: 'Eva', last_name: 'Ríos' }]) },
    }),
    // Short inbound messages of the recipients' chats (pending «BAJA»).
    $queryRaw: jest.fn().mockResolvedValue([]),
    store_users: {
      findFirst: jest.fn().mockResolvedValue({ id: 900, whatsapp_consent: 'unknown', consent_updated_at: null }),
      update: jest.fn().mockResolvedValue({}),
    },
    crm_consent_events: {
      findFirst: jest.fn().mockResolvedValue(null),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    // Email (QUI-1131) and WhatsApp (QUI-1132) campaign assignments, by channel.
    template_assignments: {
      findFirst: jest.fn().mockImplementation((args: { where?: { channel?: string } }) =>
        Promise.resolve(
          args?.where?.channel === 'email' ? (options.emailAssignment ?? null) : (options.assignment ?? null),
        ),
      ),
    },
    email_templates: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          options.emailTemplate === undefined ? { id: 8, name: 'Promo Octubre' } : options.emailTemplate,
        ),
    },
    crm_campaigns: {
      findUnique: jest.fn().mockResolvedValue(row),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_conversations: {
      upsert: jest.fn().mockImplementation(() => Promise.resolve({ id: nextConversation++, customer_id: 1 })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_messages: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(() => {
        const id = nextMessage++;
        created.push(id);
        return Promise.resolve({ id });
      }),
      findMany: jest.fn().mockImplementation(() => Promise.resolve(created.map((id) => ({ id })))),
      count: jest.fn().mockImplementation(() => Promise.resolve(created.length)),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      groupBy: jest.fn().mockResolvedValue([]),
    },
    crm_message_templates: {
      findFirst: jest.fn().mockResolvedValue(options.template ?? null),
      // H29: the by-name lookup lists candidates and picks like the campaign validation.
      findMany: jest.fn().mockResolvedValue(options.template ? [options.template] : []),
    },
    crm_segments: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
  };
  prisma.$transaction.mockImplementation((work: (tx: unknown) => Promise<unknown>) => work(prisma));
  const assignments = {
    resolve: jest.fn().mockResolvedValue(options.active ?? null),
  };
  const realCampaigns = new CrmCampaignsService(
    {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never,
    {} as never, {} as never,
  );
  const evaluate = jest.fn().mockResolvedValue({
    store_name: 'Tienda Sol',
    audience: {
      eligible: options.recipients ?? eligible,
      excluded_no_consent: 1,
      excluded_no_address: 0,
      excluded_duplicate: 0,
    },
    estimate: { estimated_cost: 0.015, exceeds_max_recipients: false, ...(options.estimate ?? {}) },
  });
  const campaigns = {
    evaluate,
    contentFromCampaign: (value: never) => realCampaigns.contentFromCampaign(value),
  } as unknown as CrmCampaignsService;
  const outbound = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const env: Record<string, string> = { CRM_OUTBOUND_RATE_PER_STORE: '2', ...(options.env ?? {}) };
  const config = { get: jest.fn((key: string) => env[key]) };
  const unsubscribe = new CrmUnsubscribeService({} as never, config as never, {} as never);
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const redis = {
    set: jest.fn().mockResolvedValue(options.lock === undefined ? 'OK' : options.lock),
    del: jest.fn().mockResolvedValue(1),
  };
  const tokens = {
    resolve: jest.fn().mockResolvedValue({
      store: { name: 'Tienda Sol', phone: '605 111 2233' },
      extra: { current_year: '2026' },
    }),
    customerTokens: jest.fn().mockResolvedValue(new Map()),
  };
  const s3 = { getPresignedUrl: jest.fn().mockResolvedValue('https://s3/promo.png') };
  const notifications = { sendToUser: jest.fn().mockResolvedValue(null) };
  const dispatcher = new CrmCampaignDispatcher(
    prisma as never,
    campaigns,
    outbound as never,
    unsubscribe,
    config as never,
    audit as never,
    redis as never,
    tokens as never,
    s3 as never,
    assignments as never,
    notifications as never,
  );
  return { dispatcher, prisma, outbound, evaluate, audit, redis, s3, assignments, tokens, notifications };
}

describe('CrmCampaignDispatcher', () => {
  beforeEach(() => {
    freezeDate(NOW.toISOString());
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('re-evaluates the segment in the campaign store and queues one message per recipient, paced per store', async () => {
    const { dispatcher, prisma, outbound, evaluate, audit } = setup();
    const contexts: unknown[] = [];
    evaluate.mockImplementation(async () => {
      contexts.push(RequestContextService.getContext());
      return {
        store_name: 'Tienda Sol',
        audience: { eligible, excluded_no_consent: 1, excluded_no_address: 0, excluded_duplicate: 0 },
        estimate: { estimated_cost: 0.015, recipients: 3, exceeds_max_recipients: false },
      };
    });

    const enqueued = await dispatcher.dispatch(30, NOW);

    expect(enqueued).toBe(3);
    expect(contexts[0]).toMatchObject({ store_id: 1, user_id: 9 });
    expect(prisma.crm_conversations.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { store_id_channel_contact_address: { store_id: 1, channel: 'sms', contact_address: '+573001234501' } },
        create: expect.objectContaining({ store_id: 1, customer_id: 1, status: 'closed' }),
        update: {},
      }),
    );
    expect(prisma.crm_messages.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        store_id: 1,
        campaign_id: 30,
        direction: 'outbound',
        channel: 'sms',
        status: 'queued',
        body: 'Hola Ana',
        provider: 'sns_sms',
        sent_by_user_id: 9,
      }),
      select: { id: true },
    });
    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 30, status: 'sending' },
      data: { recipients_total: 3 },
    });
    // Two per second: 0 s, 0 s, 1 s.
    expect(outbound.enqueue.mock.calls).toEqual([
      [100, { delayMs: 0, source: 'system:crm-campanas' }],
      [101, { delayMs: 0, source: 'system:crm-campanas' }],
      [102, { delayMs: 1000, source: 'system:crm-campanas' }],
    ]);
    // What it cost when it left, and for how many: the cost of the send is read from here.
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({
        resourceId: 30,
        metadata: expect.objectContaining({
          reason: 'crm_campaign_dispatched', estimated_cost: 0.015, estimated_recipients: 3,
        }),
      }),
    );
  });

  it('fills header text, header file and buttons of the template with each recipient\'s data', async () => {
    const components = [
      { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['h'] } },
      { type: 'BODY', text: 'Hola {{1}}, llama al {{2}}' },
      {
        type: 'BUTTONS',
        buttons: [
          { type: 'URL', text: 'Ver', url: 'https://tienda.co/{{1}}', example: ['https://tienda.co/ana'] },
          { type: 'COPY_CODE', example: 'DIC20' },
        ],
      },
    ];
    const wa = setup({
      row: campaign({
        channel: 'whatsapp',
        body: null,
        template_name: 'promo',
        template_language: 'es',
        template_variables: ['{customer.full_name}', '{store.phone}'],
      }),
      recipients: [eligible[0]],
      template: {
        components,
        variable_bindings: { header: '', body: [], buttons: ['customer.first_name', 'order.number'] },
        header_media: { format: 'IMAGE', s3_key: 'stores/x/whatsapp-templates/p.png', filename: 'p.png' },
      },
    });
    await wa.dispatcher.dispatch(30, NOW);
    expect(wa.s3.getPresignedUrl).toHaveBeenCalledWith('stores/x/whatsapp-templates/p.png', 604800);
    expect(wa.prisma.crm_messages.create.mock.calls[0][0].data.template_variables).toEqual({
      variables: ['Ana Gil', '605 111 2233'],
      header_media: { type: 'image', url: 'https://s3/promo.png', filename: 'p.png' },
      buttons: [
        { index: 0, sub_type: 'url', value: 'Ana' },
        // A campaign has no order: the catalog fallback, never the raw token.
        { index: 1, sub_type: 'copy_code', value: 'tu pedido' },
      ],
    });
  });

  it('QUI-1132 · fills the promotion.* variables of a WhatsApp campaign with its coupon', async () => {
    const wa = setup({
      row: campaign({
        channel: 'whatsapp',
        body: null,
        template_name: 'promo',
        template_language: 'es',
        template_variables: ['{customer.first_name}', '{promotion.code}', '{promotion.discount}'],
        coupon_id: 77,
      }),
      recipients: [eligible[0]],
    });
    wa.tokens.resolve.mockResolvedValue({
      store: { name: 'Tienda Sol' },
      promotion: { code: 'NAVIDAD20', discount: '' },
      extra: { current_year: '2026' },
    });
    await wa.dispatcher.dispatch(30, NOW);
    expect(wa.tokens.resolve).toHaveBeenCalledWith(1, { coupon_id: 77 });
    // An empty coupon value goes out as the catalog fallback, never empty.
    expect(wa.prisma.crm_messages.create.mock.calls[0][0].data.template_variables).toEqual([
      'Ana',
      'NAVIDAD20',
      'un descuento especial',
    ]);
  });

  describe('QUI-1199 · E-W2 · variables de cliente por destinatario en WhatsApp', () => {
    const waCampaign = (overrides: Record<string, unknown> = {}) =>
      campaign({
        channel: 'whatsapp',
        body: null,
        template_name: 'promo',
        template_language: 'es',
        segment_ids: [4],
        template_variables: [
          '{customer.first_name}',
          '{customer.document_number}',
          '{customer.balance}',
          '{customer.email}',
          '{customer.segment}',
        ],
        ...overrides,
      });

    it('llena documento, saldo, correo y segmento con los datos de cada cliente, no con el respaldo', async () => {
      const wa = setup({ row: waCampaign(), recipients: [eligible[0], eligible[1]] });
      wa.tokens.customerTokens.mockResolvedValue(
        new Map([
          [1, { 'customer.document_number': '1020', 'customer.balance': '$ 25.000', 'customer.email': 'ana@x.co' }],
          [2, { 'customer.document_number': '', 'customer.balance': '', 'customer.email': '' }],
        ]),
      );
      wa.prisma.crm_segments.findFirst.mockResolvedValue({ name: 'Frecuentes' });
      await wa.dispatcher.dispatch(30, NOW);
      expect(wa.tokens.customerTokens).toHaveBeenCalledWith(1, [1, 2]);
      expect(wa.prisma.crm_segments.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 4, store_id: 1 } }),
      );
      const sent = wa.prisma.crm_messages.create.mock.calls.map(([args]) => args.data.template_variables);
      expect(sent[0]).toEqual(['Ana', '1020', '$ 25.000', 'ana@x.co', 'Frecuentes']);
      // Without the data, the catalog fallback as before (never empty).
      expect(sent[1]).toEqual(['Luis', 'tu documento', 'tu saldo', 'tu correo', 'Frecuentes']);
    });

    it('H8 · con varios segmentos no manda el nombre del primero a todos: queda el respaldo', async () => {
      const wa = setup({ row: waCampaign({ segment_ids: [4, 5] }), recipients: [eligible[0]] });
      wa.tokens.customerTokens.mockResolvedValue(new Map([[1, { 'customer.email': 'ana@x.co' }]]));
      wa.prisma.crm_segments.findFirst.mockResolvedValue({ name: 'Frecuentes' });
      await wa.dispatcher.dispatch(30, NOW);
      expect(wa.prisma.crm_segments.findFirst).not.toHaveBeenCalled();
      expect(wa.prisma.crm_messages.create.mock.calls[0][0].data.template_variables[4]).toBe('nuestros clientes');
    });

    it('si los datos del cliente no se pueden leer, envía con los respaldos de antes', async () => {
      const wa = setup({ row: waCampaign(), recipients: [eligible[0]] });
      wa.tokens.customerTokens.mockRejectedValue(new Error('db down'));
      expect(await wa.dispatcher.dispatch(30, NOW)).toBe(1);
      expect(wa.prisma.crm_messages.create.mock.calls[0][0].data.template_variables).toEqual([
        'Ana',
        'tu documento',
        'tu saldo',
        'tu correo',
        'nuestros clientes',
      ]);
    });

    it('SMS no cambia: no lee datos extra del cliente', async () => {
      const sms = setup({ row: campaign({ body: 'Hola {first_name} {customer.balance}' }), recipients: [eligible[0]] });
      await sms.dispatcher.dispatch(30, NOW);
      expect(sms.tokens.customerTokens).not.toHaveBeenCalled();
      expect(sms.prisma.crm_messages.create.mock.calls[0][0].data.body).toBe('Hola Ana tu saldo');
    });
  });

  it('does not start a campaign whose header file cannot be signed', async () => {
    const wa = setup({
      row: campaign({ channel: 'whatsapp', body: null, template_name: 'promo', template_language: 'es', template_variables: ['x'] }),
      template: {
        components: [{ type: 'HEADER', format: 'VIDEO' }, { type: 'BODY', text: 'Hola {{1}}' }],
        variable_bindings: {},
        header_media: { format: 'VIDEO', s3_key: 'v.mp4' },
      },
    });
    wa.s3.getPresignedUrl.mockRejectedValue(new Error('s3 down'));
    await wa.dispatcher.dispatch(30, NOW);
    expect(wa.prisma.crm_messages.create).not.toHaveBeenCalled();
    expect(wa.audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ reason: 'crm_campaign_template_media_unavailable' }) }),
    );
  });

  describe('QUI-1132 · P2-1 · la plantilla de la campaña es su asignación campaign:<id>', () => {
    const waCampaign = () =>
      campaign({ channel: 'whatsapp', body: null, template_name: 'promo', template_language: 'es', template_variables: ['{first_name}'] });
    const template = {
      components: [{ type: 'BODY', text: 'Hola {{1}}' }],
      variable_bindings: {},
      header_media: null,
    };

    it('con el interruptor encendido envía la plantilla asignada, leída con resolve', async () => {
      const wa = setup({
        row: waCampaign(),
        recipients: [eligible[0]],
        template,
        assignment: { enabled: true },
        active: { template_id: 31 },
      });
      const enqueued = await wa.dispatcher.dispatch(30, NOW);
      expect(enqueued).toBe(1);
      expect(wa.prisma.template_assignments.findFirst).toHaveBeenCalledWith({
        where: { store_id: 1, scope: 'campaign', scope_ref: '30', channel: 'whatsapp' },
        select: { enabled: true },
      });
      expect(wa.assignments.resolve).toHaveBeenCalledWith(1, 'campaign', 30, 'whatsapp');
      expect(wa.prisma.crm_message_templates.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 31, store_id: 1, status: 'APPROVED' } }),
      );
      expect(wa.prisma.crm_messages.create.mock.calls[0][0].data).toEqual(
        expect.objectContaining({ template_name: 'promo', template_variables: ['Ana'] }),
      );
    });

    it('con el interruptor apagado no envía nada', async () => {
      const wa = setup({ row: waCampaign(), template, assignment: { enabled: false } });
      expect(await wa.dispatcher.dispatch(30, NOW)).toBe(0);
      expect(wa.prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(wa.outbound.enqueue).not.toHaveBeenCalled();
      expect(wa.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ reason: 'crm_campaign_whatsapp_switch_off' }) }),
      );
    });

    it('si la plantilla asignada ya no está aprobada o no se puede enviar, la campaña falla sin enviar', async () => {
      const wa = setup({ row: waCampaign(), template, assignment: { enabled: true }, active: null });
      expect(await wa.dispatcher.dispatch(30, NOW)).toBe(0);
      expect(wa.prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(wa.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ reason: 'crm_campaign_template_unavailable' }) }),
      );
    });

    it('una campaña de antes del contrato (sin asignación) sigue enviando por nombre e idioma', async () => {
      const wa = setup({ row: waCampaign(), recipients: [eligible[0]], template });
      expect(await wa.dispatcher.dispatch(30, NOW)).toBe(1);
      expect(wa.assignments.resolve).not.toHaveBeenCalled();
      expect(wa.prisma.crm_message_templates.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { store_id: 1, name: 'promo', language: 'es', status: 'APPROVED' },
          orderBy: { id: 'asc' },
        }),
      );
    });

    it('H29 · sin asignación y con varias candidatas: usa la de marketing activa, no la primera por nombre', async () => {
      const wa = setup({ row: waCampaign(), recipients: [eligible[0]], template });
      wa.prisma.crm_message_templates.findMany.mockResolvedValue([
        { ...template, id: 1, status: 'APPROVED', category: 'MARKETING', is_active: false },
        { ...template, id: 2, status: 'APPROVED', category: 'MARKETING', is_active: true },
      ]);
      expect(await wa.dispatcher.dispatch(30, NOW)).toBe(1);
    });

    it('H29 · sin candidata de marketing la aprobada de siempre sigue enviando', async () => {
      const wa = setup({ row: waCampaign(), recipients: [eligible[0]], template });
      wa.prisma.crm_message_templates.findMany.mockResolvedValue([
        { ...template, id: 1, status: 'APPROVED', category: 'UTILITY', is_active: true },
      ]);
      expect(await wa.dispatcher.dispatch(30, NOW)).toBe(1);
    });

    // QUI-1199 (D8) · regla de oro: an active template (every existing one)
    // keeps sending by name; one switched off in Plantillas fails the campaign
    // without sending, never by name behind the owner's back.
    it('QUI-1199 · sin asignación: activa envía como antes; desactivada falla sin enviar', async () => {
      const active = setup({ row: waCampaign(), recipients: [eligible[0]], template: { ...template, is_active: true } });
      expect(await active.dispatcher.dispatch(30, NOW)).toBe(1);

      const inactive = setup({ row: waCampaign(), recipients: [eligible[0]], template: { ...template, is_active: false } });
      expect(await inactive.dispatcher.dispatch(30, NOW)).toBe(0);
      expect(inactive.prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(inactive.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ reason: 'crm_campaign_template_unavailable' }) }),
      );
    });
  });

  describe('QUI-1132 · P2-3 · carrusel y oferta por tiempo limitado', () => {
    const waCampaign = () =>
      campaign({ channel: 'whatsapp', body: null, template_name: 'catalogo', template_language: 'es', template_variables: ['{first_name}'] });
    const cardParts = (n: number) => ({
      components: [
        { type: 'HEADER', format: 'IMAGE', example: { header_handle: [`h${n}`] } },
        { type: 'BODY', text: `Hola {{1}}, tarjeta ${n}`, example: { body_text: [['Ana']] } },
        { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Lo quiero' }] },
      ],
    });
    const carouselTemplate = (keys: string[]) => ({
      components: [
        { type: 'BODY', text: 'Hola {{1}}, mira esto' },
        { type: 'CAROUSEL', cards: [cardParts(1), cardParts(2)] },
      ],
      variable_bindings: { body: [], cards: [{ body: ['customer.first_name'] }, { body: [] }] },
      header_media: { format: 'IMAGE', cards: keys.map((key) => ({ s3_key: key, filename: null })) },
    });

    it('envía el carrusel con el archivo de cada tarjeta firmado una vez y los datos de cada destinatario', async () => {
      const wa = setup({
        row: waCampaign(),
        recipients: [eligible[0]],
        template: carouselTemplate(['stores/x/whatsapp-templates/c1.jpg', 'stores/x/whatsapp-templates/c2.jpg']),
      });
      expect(await wa.dispatcher.dispatch(30, NOW)).toBe(1);
      expect(wa.s3.getPresignedUrl.mock.calls.map(([key]) => key)).toEqual([
        'stores/x/whatsapp-templates/c1.jpg',
        'stores/x/whatsapp-templates/c2.jpg',
      ]);
      expect(wa.prisma.crm_messages.create.mock.calls[0][0].data.template_variables).toEqual({
        variables: ['Ana'],
        carousel: [
          {
            card_index: 0,
            header_media: { type: 'image', url: 'https://s3/promo.png' },
            body: ['Ana'],
            buttons: [{ index: 0, sub_type: 'quick_reply', value: 'Lo quiero' }],
          },
          {
            card_index: 1,
            header_media: { type: 'image', url: 'https://s3/promo.png' },
            body: ['Ana'],
            buttons: [{ index: 0, sub_type: 'quick_reply', value: 'Lo quiero' }],
          },
        ],
      });
    });

    it('un carrusel asignado con una tarjeta sin archivo no inicia la campaña', async () => {
      const wa = setup({
        row: waCampaign(),
        template: carouselTemplate(['stores/x/whatsapp-templates/c1.jpg', '']),
        assignment: { enabled: true },
        active: { template_id: 31 },
      });
      expect(await wa.dispatcher.dispatch(30, NOW)).toBe(0);
      expect(wa.prisma.crm_messages.create).not.toHaveBeenCalled();
      expect(wa.audit.log).toHaveBeenCalledWith(
        expect.objectContaining({ metadata: expect.objectContaining({ reason: 'crm_campaign_template_unavailable' }) }),
      );
    });

    it('la oferta con cuenta regresiva vence las horas configuradas después del envío', async () => {
      const wa = setup({
        row: waCampaign(),
        recipients: [eligible[0]],
        template: {
          components: [
            { type: 'LIMITED_TIME_OFFER', limited_time_offer: { text: 'Solo hoy', has_expiration: true } },
            { type: 'BODY', text: 'Hola {{1}}, aprovecha' },
            {
              type: 'BUTTONS',
              buttons: [
                { type: 'COPY_CODE', example: 'DIC20' },
                { type: 'URL', text: 'Comprar', url: 'https://tienda.co' },
              ],
            },
          ],
          variable_bindings: { body: [], buttons: ['', ''], offer_expiration_hours: 12 },
          header_media: null,
        },
      });
      const before = Date.now();
      expect(await wa.dispatcher.dispatch(30, NOW)).toBe(1);
      const vars = wa.prisma.crm_messages.create.mock.calls[0][0].data.template_variables;
      expect(vars.variables).toEqual(['Ana']);
      expect(vars.buttons).toEqual([{ index: 0, sub_type: 'copy_code', value: 'DIC20' }]);
      expect(vars.limited_time_offer.expiration_time_ms).toBeGreaterThanOrEqual(before + 12 * 3_600_000);
      expect(vars.limited_time_offer.expiration_time_ms).toBeLessThanOrEqual(Date.now() + 12 * 3_600_000);
    });
  });

  it('renders WhatsApp template variables and email subject and unsubscribe footer per recipient', async () => {
    const wa = setup({
      row: campaign({ channel: 'whatsapp', body: null, template_name: 'promo', template_language: 'es', template_variables: ['{first_name}', '20%'] }),
      recipients: [eligible[0]],
    });
    await wa.dispatcher.dispatch(30, NOW);
    expect(wa.prisma.crm_messages.create.mock.calls[0][0].data).toMatchObject({
      template_name: 'promo',
      template_variables: ['Ana', '20%'],
      provider: 'meta_cloud',
      body: null,
    });

    const mail = setup({
      row: campaign({ channel: 'email', subject: '{first_name}, esto es para ti', body: 'Promo de {store_name}' }),
      recipients: [{ ...eligible[0], address: 'ana@shop.co' }],
      env: { CRM_PUBLIC_API_URL: 'https://vendix.com/api' },
    });
    await mail.dispatcher.dispatch(30, NOW);
    const data = mail.prisma.crm_messages.create.mock.calls[0][0].data;
    expect(data.subject).toBe('Ana, esto es para ti');
    expect(data).not.toHaveProperty('email_template_id');
    expect(data.body).toMatch(
      /^Promo de Tienda Sol\n\n—\nSi no quieres recibir más correos de esta tienda, date de baja aquí: https:\/\/vendix\.com\/api\/public\/crm\/unsubscribe\?t=[\w%.-]+$/,
    );
  });

  it('with an email template: one message per eligible recipient, still with the plain-text unsubscribe footer (never sent without it)', async () => {
    // The segment has 3 customers, one opted out: the audience only has 2.
    const mail = setup({
      row: campaign({ channel: 'email', subject: 'Hola', body: 'Plantilla Octubre' }),
      recipients: [
        { ...eligible[0], address: 'ana@shop.co' },
        { ...eligible[1], address: 'luis@shop.co' },
      ],
      emailAssignment: { template_id: 8 },
      env: { CRM_PUBLIC_API_URL: 'https://vendix.com/api' },
    });
    await mail.dispatcher.dispatch(30, NOW);
    expect(mail.prisma.template_assignments.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ scope: 'campaign', scope_ref: '30', channel: 'email', enabled: true }),
      }),
    );
    expect(mail.prisma.crm_messages.create).toHaveBeenCalledTimes(2);
    for (const [call] of mail.prisma.crm_messages.create.mock.calls) {
      expect(call.data.body).toMatch(
        /^Plantilla Octubre\n\n—\nSi no quieres recibir más correos de esta tienda, date de baja aquí: https:\/\/vendix\.com\/api\/public\/crm\/unsubscribe\?t=/,
      );
      expect(call.data.subject).toBe('Hola');
      // r4 H10: the inbox row names the library template of the campaign.
      expect(call.data).toMatchObject({ email_template_id: 8, template_key: 'Promo Octubre' });
    }
    expect(mail.outbound.enqueue).toHaveBeenCalledTimes(2);
  });

  it('fails the campaign when its email template is gone or inactive', async () => {
    const mail = setup({
      row: campaign({ channel: 'email', subject: 'Hola', body: 'Plantilla Octubre' }),
      recipients: [{ ...eligible[0], address: 'ana@shop.co' }],
      emailAssignment: { template_id: 8 },
      emailTemplate: null,
    });
    await mail.dispatcher.dispatch(30, NOW);
    expect(mail.prisma.crm_messages.create).not.toHaveBeenCalled();
    expect(mail.prisma.crm_campaigns.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) }),
    );
  });

  it('skips recipients that already have their message (crash re-run) and re-enqueues only queued ones', async () => {
    const { dispatcher, prisma, outbound } = setup({ recipients: eligible.slice(0, 2) });
    prisma.crm_messages.findFirst
      .mockResolvedValueOnce({ id: 7, status: 'sent' })
      .mockResolvedValueOnce({ id: 8, status: 'queued' });
    prisma.crm_messages.findMany.mockResolvedValue([{ id: 8 }]);
    prisma.crm_messages.count.mockResolvedValue(2);
    await dispatcher.dispatch(30, NOW);
    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 30, status: 'sending' },
      data: { recipients_total: 2 },
    });
    expect(prisma.crm_messages.create).not.toHaveBeenCalled();
    expect(outbound.enqueue.mock.calls).toEqual([[8, { delayMs: 0, source: 'system:crm-campanas' }]]);
  });

  it('fails the campaign when the cost grew beyond the confirmed margin, without sending anything', async () => {
    const { dispatcher, prisma, outbound, audit } = setup({ estimate: { estimated_cost: 0.02 } });
    await dispatcher.dispatch(30, NOW);
    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 30, status: 'sending' },
      data: expect.objectContaining({ status: 'failed' }),
    });
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ reason: 'crm_campaign_cost_drift', confirmed_cost: 0.015, estimated_cost: 0.02 }) }),
    );
    expect(prisma.crm_messages.create).not.toHaveBeenCalled();
    expect(outbound.enqueue).not.toHaveBeenCalled();
  });

  it('closes a campaign whose audience opted out entirely since it was confirmed', async () => {
    const { dispatcher, prisma, outbound, audit } = setup({ recipients: [] });
    await dispatcher.dispatch(30, NOW);
    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 30, status: 'sending' },
      data: { status: 'failed', finished_at: expect.any(Date) },
    });
    // QUI-1482: nothing went out, so it is not «Enviada», and it says why.
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: expect.objectContaining({ reason: 'crm_campaign_no_recipients' }) }),
    );
    expect(outbound.enqueue).not.toHaveBeenCalled();
  });

  it('drops what it created when the campaign was cancelled while materializing', async () => {
    const { dispatcher, prisma, outbound } = setup();
    prisma.crm_campaigns.findUnique
      .mockResolvedValueOnce(campaign())
      .mockResolvedValueOnce({ status: 'cancelled' });
    await dispatcher.dispatch(30, NOW);
    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { campaign_id: 30, status: 'queued' },
      data: expect.objectContaining({ status: 'failed', error_code: 'CAMPAIGN_CANCELLED' }),
    });
    expect(outbound.enqueue).not.toHaveBeenCalled();
  });

  it('marks the campaign materialized only after enqueuing, and drops queued messages if it was cancelled meanwhile', async () => {
    const { dispatcher, prisma, outbound } = setup();
    prisma.crm_campaigns.updateMany.mockResolvedValueOnce({ count: 0 });
    await dispatcher.dispatch(30, NOW);
    const enqueuedAt = outbound.enqueue.mock.invocationCallOrder[0];
    const markedAt = prisma.crm_campaigns.updateMany.mock.invocationCallOrder[0];
    expect(enqueuedAt).toBeLessThan(markedAt);
    expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
      where: { campaign_id: 30, status: 'queued' },
      data: expect.objectContaining({ status: 'failed', error_code: 'CAMPAIGN_CANCELLED' }),
    });
  });

  it('re-enqueues messages left queued by a crashed run even if their recipient opted out since', async () => {
    const { dispatcher, prisma, outbound } = setup({ recipients: [] });
    prisma.crm_messages.findMany.mockResolvedValue([{ id: 7 }]);
    prisma.crm_messages.count.mockResolvedValue(1);
    // An empty audience only closes the campaign when nothing was created before.
    await dispatcher.dispatch(30, NOW);
    expect(outbound.enqueue.mock.calls).toEqual([[7, { delayMs: 0, source: 'system:crm-campanas' }]]);
    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 30, status: 'sending' },
      data: { recipients_total: 1 },
    });

    const partial = setup({ recipients: [eligible[0]] });
    partial.prisma.crm_messages.findFirst.mockResolvedValue({ id: 9, status: 'sent' });
    partial.prisma.crm_messages.findMany.mockResolvedValue([{ id: 7 }]);
    partial.prisma.crm_messages.count.mockResolvedValue(2);
    await partial.dispatcher.dispatch(30, NOW);
    expect(partial.outbound.enqueue.mock.calls).toEqual([[7, { delayMs: 0, source: 'system:crm-campanas' }]]);
  });

  it('fails an email campaign instead of sending without a production unsubscribe secret', async () => {
    const { dispatcher, prisma, outbound } = setup({
      row: campaign({ channel: 'email', subject: 'Hola', body: 'Promo' }),
      env: { NODE_ENV: 'production' },
    });
    await dispatcher.dispatch(30, NOW);
    expect(prisma.crm_messages.create).not.toHaveBeenCalled();
    expect(outbound.enqueue).not.toHaveBeenCalled();
    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 30, status: 'sending' },
      data: expect.objectContaining({ status: 'failed' }),
    });
  });

  it('links a pre-existing unlinked conversation to the recipient', async () => {
    const { dispatcher, prisma } = setup({ recipients: [eligible[0]] });
    prisma.crm_conversations.upsert.mockResolvedValue({ id: 50, customer_id: null });
    await dispatcher.dispatch(30, NOW);
    expect(prisma.crm_conversations.updateMany).toHaveBeenCalledWith({
      where: { id: 50, store_id: 1, customer_id: null },
      data: { customer_id: 1 },
    });
    expect(prisma.store_users.update).not.toHaveBeenCalled();
  });

  it('linking a chat that asked for «BAJA» opts the recipient out before the message is sent (release review P1-1)', async () => {
    const { dispatcher, prisma, outbound } = setup({ recipients: [eligible[0]] });
    prisma.crm_conversations.upsert.mockResolvedValue({ id: 50, customer_id: null });
    const asked = new Date('2026-10-01T10:00:00Z');
    prisma.crm_messages.findMany.mockResolvedValueOnce([
      { body: 'BAJA', origin_key: null, sent_at: asked, created_at: asked } as never,
    ]);
    await dispatcher.dispatch(30, NOW);
    expect(prisma.store_users.update).toHaveBeenCalledWith({
      where: { id: 900 },
      data: expect.objectContaining({ whatsapp_consent: 'opted_out', consent_updated_at: asked }),
    });
    // The worker reads the consent again when it sends (`MessagingService`).
    expect(prisma.store_users.update.mock.invocationCallOrder[0]).toBeLessThan(
      outbound.enqueue.mock.invocationCallOrder[0],
    );
  });

  describe('a «BAJA» in a chat that was already linked (second review P1-1)', () => {
    const asked = new Date('2026-10-01T10:00:00Z');
    const bajaOf = (customer_id: number) => ({
      conversation_id: 70,
      customer_id,
      contact_address: '+573001234502',
      body: 'BAJA',
      origin_key: null,
    });
    const whatsappCampaign = (recipients = eligible) => {
      const t = setup({ row: campaign({ channel: 'whatsapp' }), recipients });
      t.prisma.$queryRaw.mockResolvedValue([bajaOf(2)]);
      t.prisma.crm_messages.findMany.mockResolvedValueOnce([
        { body: 'BAJA', origin_key: null, sent_at: asked, created_at: asked } as never,
      ]);
      return t;
    };

    it('leaves that customer out, records the opt-out and sends to the rest', async () => {
      const { dispatcher, prisma, audit } = whatsappCampaign();
      await expect(dispatcher.dispatch(30, NOW)).resolves.toBe(2);
      expect(
        prisma.crm_conversations.upsert.mock.calls.map(([args]) => args.create.customer_id),
      ).toEqual([1, 5]);
      expect(prisma.store_users.update).toHaveBeenCalledWith({
        where: { id: 900 },
        data: expect.objectContaining({ whatsapp_consent: 'opted_out', consent_updated_at: asked }),
      });
      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          metadata: expect.objectContaining({ recipients: 2, excluded_no_consent: 2 }),
        }),
      );
    });

    it('closes the campaign when nobody else is left', async () => {
      const { dispatcher, prisma, outbound } = whatsappCampaign([eligible[1]]);
      await expect(dispatcher.dispatch(30, NOW)).resolves.toBe(0);
      expect(outbound.enqueue).not.toHaveBeenCalled();
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
        where: { id: 30, status: 'sending' },
        data: { status: 'failed', finished_at: expect.any(Date) },
      });
    });

    it('an SMS or email campaign does not look at the WhatsApp chats', async () => {
      const { dispatcher, prisma } = setup();
      await dispatcher.dispatch(30, NOW);
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });
  });

  it('does nothing when another worker holds the lock or the campaign is not sending', async () => {
    const locked = setup({ lock: null });
    await expect(locked.dispatcher.dispatch(30, NOW)).resolves.toBe(0);
    expect(locked.evaluate).not.toHaveBeenCalled();

    const done = setup({ row: campaign({ status: 'cancelled' }) });
    await expect(done.dispatcher.dispatch(30, NOW)).resolves.toBe(0);
    expect(done.evaluate).not.toHaveBeenCalled();
    expect(done.redis.del).toHaveBeenCalled();
  });

  it('fails a campaign whose segment was deleted', async () => {
    const { dispatcher, prisma, evaluate } = setup({ row: campaign({ segment_id: null }) });
    await dispatcher.dispatch(30, NOW);
    expect(evaluate).not.toHaveBeenCalled();
    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 30, status: 'sending' },
      data: expect.objectContaining({ status: 'failed' }),
    });
  });

  it('starts due scheduled campaigns and closes campaigns with nothing queued', async () => {
    const { dispatcher, prisma } = setup({ row: null });
    prisma.crm_campaigns.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 31 }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 32 }]);
    prisma.crm_messages.groupBy.mockResolvedValue([
      { status: 'read', _count: { _all: 2 } },
      { status: 'failed', _count: { _all: 1 } },
    ]);

    await dispatcher.run(NOW);

    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 31, status: 'scheduled' },
      data: { status: 'sending', started_at: NOW },
    });
    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 32, status: 'sending' },
      data: { recipients_sent: 2, recipients_failed: 1, status: 'sent', finished_at: NOW },
    });
  });

  it('QUI-1198 r5 H1 · counts bounced messages as failed: a fully bounced campaign closes as failed, never as sent with 0 and 0', async () => {
    const { dispatcher, prisma } = setup({ row: null });
    prisma.crm_campaigns.findMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 33 }, { id: 34 }]);
    prisma.crm_messages.groupBy
      .mockResolvedValueOnce([{ status: 'bounced', _count: { _all: 3 } }])
      .mockResolvedValueOnce([
        { status: 'delivered', _count: { _all: 2 } },
        { status: 'bounced', _count: { _all: 1 } },
        { status: 'failed', _count: { _all: 1 } },
      ]);

    await dispatcher.run(NOW);

    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 33, status: 'sending' },
      data: { recipients_sent: 0, recipients_failed: 3, status: 'failed', finished_at: NOW },
    });
    expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
      where: { id: 34, status: 'sending' },
      data: { recipients_sent: 2, recipients_failed: 2, status: 'sent', finished_at: NOW },
    });
  });

  describe('QUI-1482 · cierre de la campaña', () => {
    const active = (prisma: ReturnType<typeof setup>['prisma'], started_at: Date) =>
      prisma.crm_campaigns.findMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 33, started_at }]);

    it('no cierra mientras un mensaje está en manos del proveedor (antes: «enviada» con 0 y 0)', async () => {
      const { dispatcher, prisma } = setup({ row: null });
      active(prisma, NOW);
      prisma.crm_messages.groupBy.mockResolvedValue([{ status: 'sending', _count: { _all: 1 } }]);
      await dispatcher.run(NOW);
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
        where: { id: 33, status: 'sending' },
        data: { recipients_sent: 0, recipients_failed: 0 },
      });
      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
    });

    it('un mensaje cuyo trabajo se perdió termina fallido con su motivo, sin reenviarse', async () => {
      const { dispatcher, prisma, outbound } = setup({ row: null });
      // Friday, 3 p. m.: the hours have been open for eight hours.
      const friday = new Date('2026-10-30T20:00:00Z');
      active(prisma, new Date(friday.getTime() - CAMPAIGN_STUCK_MS - 1));
      prisma.crm_messages.groupBy.mockResolvedValue([{ status: 'failed', _count: { _all: 1 } }]);
      await dispatcher.run(friday);
      for (const [status, error_code] of [['queued', 'ENQUEUE_FAILED'], ['sending', 'UNKNOWN']]) {
        expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
          where: { campaign_id: 33, status },
          data: expect.objectContaining({ status: 'failed', error_code, error_message: expect.any(String) }),
        });
      }
      expect(prisma.crm_campaigns.updateMany).toHaveBeenLastCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'failed', recipients_failed: 1 }) }),
      );
      expect(outbound.enqueue).not.toHaveBeenCalled();
    });

    it('al terminar avisa a quien confirmó el envío, con enlace a su resultado', async () => {
      const { dispatcher, prisma, notifications } = setup({ row: { ...campaign(), name: 'Navidad' } as never });
      active(prisma, NOW);
      prisma.audit_logs.findMany.mockResolvedValue([
        { resource_id: 30, user_id: 9, metadata: { reason: 'crm_campaign_scheduled' } },
      ]);
      prisma.crm_campaigns.findUnique.mockResolvedValue({ ...campaign(), id: 33, name: 'Navidad' } as never);
      prisma.crm_messages.groupBy.mockResolvedValue([
        { status: 'delivered', _count: { _all: 2 } },
        { status: 'failed', _count: { _all: 1 } },
      ]);
      await dispatcher.run(NOW);
      expect(notifications.sendToUser).toHaveBeenCalledTimes(1);
      expect(notifications.sendToUser).toHaveBeenCalledWith(
        1,
        9,
        'crm_campaign_finished',
        'Terminó el envío de «Navidad»',
        'Salió para 2 clientes y falló para 1.',
        { url: '/admin/customers/segments?envio=33', campaign_id: 33 },
      );
    });

    it('no avisa dos veces si otro proceso ya cerró la campaña', async () => {
      const { dispatcher, prisma, notifications } = setup();
      active(prisma, NOW);
      prisma.crm_campaigns.updateMany.mockResolvedValue({ count: 0 });
      prisma.crm_messages.groupBy.mockResolvedValue([{ status: 'sent', _count: { _all: 2 } }]);
      await dispatcher.run(NOW);
      expect(notifications.sendToUser).not.toHaveBeenCalled();
    });
  });

  describe('QUI-1482 · reintentar fallidos', () => {
    const event = { campaign_id: 30, message_ids: [100, 101], attempt: 'r1' };
    const retried = [100, 101].map((id) => ({
      id,
      template_variables: null,
      conversation: { customer_id: id, contact_address: '+573001234501' },
    }));

    it('vuelve a poner en cola los mismos mensajes, con un trabajo nuevo y sin crear otros', async () => {
      const { dispatcher, prisma, outbound } = setup();
      prisma.crm_messages.findMany.mockResolvedValueOnce(retried as never);
      await dispatcher.onRetry(event);
      expect(outbound.enqueue.mock.calls).toEqual(
        [100, 101].map((id) => [id, { delayMs: 0, source: 'system:crm-campanas', attempt: 'r1' }]),
      );
      expect(prisma.crm_messages.create).not.toHaveBeenCalled();
    });

    it('si la plantilla ya no sirve, cada cliente lleva el motivo en palabras', async () => {
      const { dispatcher, prisma, outbound } = setup({
        row: campaign({ channel: 'whatsapp', template_name: 'promo', template_language: 'es', body: null }),
      });
      jest
        .spyOn(dispatcher as unknown as { templateParts: () => Promise<string> }, 'templateParts')
        .mockResolvedValue('template_unavailable');
      prisma.crm_messages.findMany.mockResolvedValueOnce(retried as never);
      await dispatcher.onRetry(event);
      expect(outbound.enqueue).not.toHaveBeenCalled();
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [100, 101] }, campaign_id: 30, status: 'queued' },
        data: expect.objectContaining({
          error_code: 'template_unavailable',
          error_message: expect.stringContaining('ya no estaba aprobada'),
        }),
      });
    });

    it('si la cola falla, los que siguen esperando terminan fallidos con su motivo', async () => {
      const { dispatcher, prisma, outbound } = setup();
      prisma.crm_messages.findMany.mockResolvedValueOnce(retried as never);
      outbound.enqueue.mockRejectedValueOnce(new Error('redis'));
      await dispatcher.onRetry(event);
      expect(prisma.crm_messages.updateMany).toHaveBeenCalledWith({
        where: { id: { in: [100, 101] }, campaign_id: 30, status: 'queued' },
        data: expect.objectContaining({ status: 'failed', error_code: 'ENQUEUE_FAILED' }),
      });
    });
  });

  describe('QUI-1495 · horario legal de la publicidad', () => {
    const SUNDAY = new Date('2026-10-25T15:00:00Z');
    const MONDAY_OPENING = new Date('2026-10-26T12:00:00Z');
    const scheduledFor = (prisma: ReturnType<typeof setup>['prisma'], scheduled_at: Date) =>
      prisma.crm_campaigns.findMany.mockResolvedValueOnce([
        { id: 30, store_id: 1, scheduled_at, created_by_user_id: 9 },
      ]);
    const withSender = (ctx: ReturnType<typeof setup>) => {
      ctx.prisma.crm_campaigns.findUnique.mockResolvedValue({ ...campaign(), name: 'Navidad' } as never);
      ctx.prisma.audit_logs.findMany.mockResolvedValue([
        { resource_id: 30, user_id: 9, metadata: { reason: 'crm_campaign_scheduled' } },
      ]);
      return ctx;
    };

    it('una campaña ya programada para un domingo pasa al lunes a las 7 y se avisa', async () => {
      const { dispatcher, prisma, notifications, audit } = withSender(setup());
      scheduledFor(prisma, SUNDAY);
      await dispatcher.run(new Date('2026-10-23T15:00:00Z'));
      expect(prisma.crm_campaigns.updateMany).toHaveBeenCalledWith({
        where: { id: 30, status: 'scheduled', scheduled_at: SUNDAY },
        data: { scheduled_at: MONDAY_OPENING },
      });
      expect(audit.log).toHaveBeenCalledWith(
        expect.objectContaining({
          resourceId: 30,
          metadata: expect.objectContaining({ reason: 'crm_campaign_moved_to_legal_hours' }),
        }),
      );
      expect(notifications.sendToUser).toHaveBeenCalledTimes(1);
      expect(notifications.sendToUser).toHaveBeenCalledWith(
        1,
        9,
        'crm_campaign_finished',
        'La campaña «Navidad» cambió de hora',
        expect.stringMatching(/lunes.*26 de octubre/),
        expect.objectContaining({ campaign_id: 30 }),
      );
    });

    it('la que venció con el horario cerrado sale en la siguiente apertura, no ahora', async () => {
      const { dispatcher, prisma } = withSender(setup());
      const missed = new Date('2026-10-24T19:59:00Z');
      scheduledFor(prisma, missed);
      await dispatcher.run(new Date('2026-10-24T20:05:00Z'));
      expect(prisma.crm_campaigns.updateMany.mock.calls).toEqual([
        [{ where: { id: 30, status: 'scheduled', scheduled_at: missed }, data: { scheduled_at: MONDAY_OPENING } }],
      ]);
    });

    it('no mueve la que está dentro del horario ni avisa si otro proceso ya la movió', async () => {
      const inside = setup();
      scheduledFor(inside.prisma, MONDAY_OPENING);
      await inside.dispatcher.run(SUNDAY);
      expect(inside.prisma.crm_campaigns.updateMany).not.toHaveBeenCalled();

      const late = withSender(setup());
      late.prisma.crm_campaigns.updateMany.mockResolvedValue({ count: 0 });
      scheduledFor(late.prisma, SUNDAY);
      await late.dispatcher.run(new Date('2026-10-23T15:00:00Z'));
      expect(late.notifications.sendToUser).not.toHaveBeenCalled();
    });

    it('lo que se pone en cola con el horario cerrado sale desde la apertura, a su ritmo', async () => {
      const { dispatcher, outbound } = setup();
      await dispatcher.dispatch(30, SUNDAY);
      const wait = MONDAY_OPENING.getTime() - SUNDAY.getTime();
      expect(outbound.enqueue.mock.calls.map(([, options]) => options.delayMs)).toEqual([wait, wait, wait + 1000]);
    });

    it('lo que espera el horario legal no se da por perdido', async () => {
      const { dispatcher, prisma } = setup({ row: null });
      for (const now of [SUNDAY, new Date('2026-10-26T13:00:00Z')]) {
        prisma.crm_campaigns.findMany
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([])
          .mockResolvedValueOnce([{ id: 33, started_at: new Date('2026-10-24T19:00:00Z') }]);
        prisma.crm_messages.groupBy.mockResolvedValue([{ status: 'queued', _count: { _all: 4 } }]);
        await dispatcher.run(now);
      }
      expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
    });
  });
});
