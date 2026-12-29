import { NOTIFICATION_FLOW_TEST_ORIGIN_KEY, WhatsappTemplateSender } from './whatsapp-template.sender';
import { toWaTemplateComponents } from '../customers/crm/templates/whatsapp-templates';
import { changesFromPermissions } from '../customers/consent/customer-consent';

const components = toWaTemplateComponents({
  name: 'pedido_pagado',
  language: 'es',
  category: 'UTILITY',
  header: null,
  body: { text: 'Hola {{1}}, recibimos el pago de {{2}}.', examples: ['Ana', 'ORD-1'] },
  footer: null,
  buttons: [],
});

const template = (over: Record<string, unknown> = {}) => ({
  name: 'pedido_pagado',
  language: 'es',
  category: 'UTILITY',
  status: 'APPROVED',
  components,
  variable_bindings: { header: '', body: ['customer.first_name', 'order.number'], buttons: [] },
  header_media: null,
  ...over,
});

function setup(options: {
  row?: Record<string, unknown> | null;
  consent?: string | null;
  phone?: string;
  redisSet?: string | null;
  /** An earlier chat of that number with a «BAJA»; `customer_id` null = not linked. */
  baja?: { customer_id: number | null };
} = {}) {
  const created: any[] = [];
  const asked = new Date('2026-10-01T10:00:00Z');
  const baja = { body: 'BAJA', origin_key: null, sent_at: asked, created_at: asked };
  const prisma = {
    $queryRaw: jest.fn().mockResolvedValue(
      options.baja
        ? [{ ...baja, ...options.baja, conversation_id: 30, contact_address: '+573001234567' }]
        : [],
    ),
    crm_consent_events: {
      findFirst: jest.fn().mockResolvedValue(null),
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    crm_message_templates: {
      findFirst: jest.fn().mockResolvedValue(options.row === undefined ? template() : options.row),
    },
    orders: { findFirst: jest.fn().mockResolvedValue({ customer_id: 7 }) },
    store_users: {
      findFirst: jest
        .fn()
        .mockResolvedValue(
          options.consent === null ? null : { id: 900, whatsapp_consent: options.consent ?? 'unknown' },
        ),
      update: jest.fn().mockResolvedValue({}),
    },
    crm_conversations: { upsert: jest.fn().mockResolvedValue({ id: 30 }) },
    crm_messages: {
      findMany: jest.fn().mockResolvedValue(options.baja ? [baja] : []),
      create: jest.fn().mockImplementation(({ data }) => {
        created.push(data);
        return Promise.resolve({ id: 99 });
      }),
    },
  };
  const tokens = {
    resolve: jest.fn().mockResolvedValue({
      customer: { first_name: 'María', phone: options.phone ?? '300 123 4567' },
      order: { number: 'ORD-77' },
      store: { name: 'Tienda Demo' },
    }),
  };
  const outbound = { enqueue: jest.fn().mockResolvedValue(undefined) };
  const s3 = { getPresignedUrl: jest.fn().mockResolvedValue('https://s3/signed.png') };
  const config = { get: jest.fn().mockReturnValue(undefined) };
  const redis = {
    set: jest.fn().mockResolvedValue(options.redisSet === undefined ? 'OK' : options.redisSet),
    del: jest.fn().mockResolvedValue(1),
  };
  const sender = new WhatsappTemplateSender(
    prisma as any,
    tokens as any,
    outbound as any,
    s3 as any,
    config as any,
    redis as any,
  );
  return { sender, prisma, tokens, outbound, created, redis, s3 };
}

const request = (over: Record<string, unknown> = {}) => ({
  storeId: 5,
  channel: 'whatsapp' as const,
  templateId: 12,
  recipient: {},
  context: { order_id: 40 },
  source: 'order_event:paid',
  ...over,
});

describe('WhatsappTemplateSender', () => {
  it('QUI-1495: marks a notice of the service, so it never waits as advertising', async () => {
    const notice = setup();
    await notice.sender.send(request({ service_notice: 'order_shipped' }));
    expect(notice.created[0].origin_key).toBe('service_notice:order_shipped');

    const flow = setup();
    await flow.sender.send(request());
    expect(flow.created[0]).not.toHaveProperty('origin_key');
  });

  it('queues the template with the recipient data in place of the tokens', async () => {
    const { sender, created, outbound, tokens, prisma } = setup();
    const result = await sender.send(request());

    expect(result).toEqual({ sent: true, channel: 'whatsapp', provider_message_id: '99' });
    expect(tokens.resolve).toHaveBeenCalledWith(5, { order_id: 40, customer_id: 7 });
    expect(prisma.crm_conversations.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          store_id_channel_contact_address: {
            store_id: 5,
            channel: 'whatsapp',
            contact_address: '+573001234567',
          },
        },
      }),
    );
    expect(created[0]).toMatchObject({
      store_id: 5,
      status: 'queued',
      template_name: 'pedido_pagado',
      template_language: 'es',
      template_variables: { variables: ['María', 'ORD-77'], customer_id: 7 },
    });
    expect(outbound.enqueue).toHaveBeenCalledWith(99, { source: 'system:crm-mensajes' });
  });

  it('never sends a MARKETING template to a customer who opted out of WhatsApp in the store', async () => {
    const { sender, created } = setup({ row: template({ category: 'MARKETING' }), consent: 'opted_out' });
    expect(await sender.send(request())).toMatchObject({ sent: false, reason: 'opted_out' });
    expect(created).toHaveLength(0);
  });

  it('QUI-1217 CA1: a customer who opted out still receives the service notice of their order', async () => {
    const { sender, created } = setup({ row: template({ category: 'UTILITY' }), consent: 'opted_out' });
    expect(await sender.send(request())).toMatchObject({ sent: true, channel: 'whatsapp' });
    expect(created).toHaveLength(1);
  });

  it('QUI-1217: turning off «Permiso para comunicarnos contigo» at checkout keeps the order notice', async () => {
    // The value the checkout stores for contact_consent=false.
    const stored = changesFromPermissions({ contact_consent: false }).whatsapp;
    expect(stored).toBe('opted_out');
    const utility = setup({ row: template({ category: 'UTILITY' }), consent: stored });
    expect(await utility.sender.send(request({ source: 'order_event:paid' }))).toMatchObject({ sent: true });
    const marketing = setup({ row: template({ category: 'MARKETING' }), consent: stored });
    expect(await marketing.sender.send(request())).toMatchObject({ sent: false, reason: 'opted_out' });
  });

  it('sends a MARKETING template with opt-in or no data (decision 7C), never without a customer', async () => {
    const unknown = setup({ row: template({ category: 'MARKETING' }), consent: 'unknown' });
    expect(await unknown.sender.send(request())).toMatchObject({ sent: true });

    const noCustomer = setup({ row: template({ category: 'MARKETING' }), consent: null });
    expect(await noCustomer.sender.send(request())).toMatchObject({ sent: false, reason: 'no_marketing_consent' });

    const optedIn = setup({ row: template({ category: 'MARKETING' }), consent: 'opted_in' });
    expect(await optedIn.sender.send(request())).toMatchObject({ sent: true });
  });

  it.each([
    ['still unlinked', null],
    ['already linked', 7],
  ])('MARKETING respects the «BAJA» of an earlier chat %s (second review P2-1)', async (_name, customer_id) => {
    const { sender, prisma, created, redis } = setup({
      row: template({ category: 'MARKETING' }),
      baja: { customer_id },
    });
    expect(await sender.send(request())).toMatchObject({ sent: false, reason: 'opted_out' });
    expect(created).toHaveLength(0);
    expect(redis.set).not.toHaveBeenCalled();
    expect(prisma.store_users.update).toHaveBeenCalledWith({
      where: { id: 900 },
      data: expect.objectContaining({ whatsapp_consent: 'opted_out' }),
    });
  });

  it('a service template or a test never looks for that «BAJA»', async () => {
    const service = setup({ baja: { customer_id: null } });
    expect(await service.sender.send(request())).toMatchObject({ sent: true });
    const test = setup({
      row: template({ category: 'MARKETING' }),
      consent: 'opted_in',
      baja: { customer_id: null },
    });
    expect(await test.sender.send(request({ test: true }))).toMatchObject({ sent: true });
    for (const { prisma } of [service, test]) {
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
      expect(prisma.store_users.update).not.toHaveBeenCalled();
    }
  });

  it('a flow test of a MARKETING template still needs the explicit opt-in', async () => {
    const test = setup({ row: template({ category: 'MARKETING' }), consent: 'unknown' });
    expect(await test.sender.send(request({ test: true }))).toMatchObject({
      sent: false,
      reason: 'no_marketing_consent',
    });
    const utility = setup({ row: template({ category: 'UTILITY' }), consent: 'unknown' });
    expect(await utility.sender.send(request({ test: true }))).toMatchObject({ sent: true });
  });

  it('a flow test is an automatic message labelled as a test, never tied to a customer', async () => {
    const { sender, created, prisma } = setup();
    expect(await sender.send(request({ test: true, recipient: { phone: '3009998877' } }))).toMatchObject({
      sent: true,
    });
    expect(prisma.crm_conversations.upsert.mock.calls[0][0].create).toMatchObject({ customer_id: null });
    expect(created[0]).toMatchObject({
      is_automatic: true,
      origin: 'notification',
      origin_key: NOTIFICATION_FLOW_TEST_ORIGIN_KEY,
      origin_name: 'Prueba de un aviso de la tienda',
    });

    // A real send keeps its customer and carries no test label.
    const real = setup();
    await real.sender.send(request());
    expect(real.prisma.crm_conversations.upsert.mock.calls[0][0].create).toMatchObject({ customer_id: 7 });
    expect(real.created[0]).not.toHaveProperty('origin_key');
    expect(real.created[0]).not.toHaveProperty('is_automatic');
  });

  it('does not send a link button bound to data the customer lacks', async () => {
    const withLink = toWaTemplateComponents({
      name: 'reserva',
      language: 'es',
      category: 'UTILITY',
      header: null,
      body: { text: 'Hola {{1}}.', examples: ['Ana'] },
      footer: null,
      buttons: [{ type: 'URL', text: 'Ver', url: 'https://tienda.co/{{1}}', example: 'https://tienda.co/demo' }],
    });
    const bindings = { header: '', body: ['customer.first_name'], buttons: ['order.number'] };
    const strict = { strict_links: true, source: 'notification_flow:account_welcome' };
    const missing = setup({ row: template({ components: withLink, variable_bindings: bindings }) });
    missing.tokens.resolve.mockResolvedValue({ customer: { first_name: 'María', phone: '300 123 4567' } });
    expect(await missing.sender.send(request(strict))).toMatchObject({ sent: false, reason: 'missing_link_value' });
    expect(missing.created).toHaveLength(0);
    expect(missing.redis.del).toHaveBeenCalled();

    const present = setup({ row: template({ components: withLink, variable_bindings: bindings }) });
    expect(await present.sender.send(request(strict))).toMatchObject({ sent: true });
    expect(present.created[0].template_variables.buttons).toEqual([{ index: 0, sub_type: 'url', value: 'ORD-77' }]);
  });

  it('§7.1: an assignment that existed before the flows still sends a link button without its data, as before', async () => {
    const withLink = toWaTemplateComponents({
      name: 'pedido',
      language: 'es',
      category: 'UTILITY',
      header: null,
      body: { text: 'Hola {{1}}.', examples: ['Ana'] },
      footer: null,
      buttons: [{ type: 'URL', text: 'Ver', url: 'https://tienda.co/{{1}}', example: 'https://tienda.co/demo' }],
    });
    const bindings = { header: '', body: ['customer.first_name'], buttons: ['order.number'] };
    const legacy = setup({ row: template({ components: withLink, variable_bindings: bindings }) });
    legacy.tokens.resolve.mockResolvedValue({ customer: { first_name: 'María', phone: '300 123 4567' } });
    expect(await legacy.sender.send(request())).toMatchObject({ sent: true });
    expect(legacy.created).toHaveLength(1);
  });

  it('skips a template that is not approved, or one Vendix cannot fill', async () => {
    const pending = setup({ row: template({ status: 'PENDING' }) });
    expect(await pending.sender.send(request())).toMatchObject({ reason: 'template_not_sendable' });

    const media = setup({
      row: template({ components: [{ type: 'HEADER', format: 'IMAGE' }, ...components] }),
    });
    expect(await media.sender.send(request())).toMatchObject({ reason: 'template_not_sendable' });

    const missing = setup({ row: null });
    expect(await missing.sender.send(request())).toMatchObject({ reason: 'template_not_found' });
  });

  // QUI-1199 (D8) · regla de oro: templates are active by default and send
  // as before; one switched off in Configuración → Plantillas does not.
  it('QUI-1199 · sends an active template as before and never a switched-off one', async () => {
    const active = setup({ row: template({ is_active: true }) });
    expect(await active.sender.send(request())).toMatchObject({ sent: true });

    const inactive = setup({ row: template({ is_active: false }) });
    expect(await inactive.sender.send(request())).toMatchObject({ sent: false, reason: 'template_inactive' });
    expect(inactive.outbound.enqueue).not.toHaveBeenCalled();
  });

  it('does nothing without a phone', async () => {
    const { sender, created } = setup({ phone: '' });
    expect(await sender.send(request())).toMatchObject({ sent: false, reason: 'no_address' });
    expect(created).toHaveLength(0);
  });

  it('sends once when two events announce the same fact', async () => {
    const { sender, created, redis } = setup({ redisSet: null });
    expect(await sender.send(request())).toMatchObject({ sent: false, reason: 'duplicate' });
    expect(created).toHaveLength(0);
    expect(redis.set.mock.calls[0][0]).toBe('tpl:wa:5:12:order_event:paid:40::::+573001234567');
  });

  it('QUI-1132 · contract required_tokens: only sends a template that uses them', async () => {
    const without = setup();
    expect(await without.sender.send(request({ required_tokens: ['stay.precheckin_url'] }))).toEqual({
      sent: false,
      channel: 'whatsapp',
      reason: 'missing_required_token',
    });
    expect(without.created).toHaveLength(0);
    expect(without.redis.set).not.toHaveBeenCalled();

    const using = setup();
    expect(await using.sender.send(request({ required_tokens: ['order.number'] }))).toMatchObject({ sent: true });
  });

  it('QUI-1132 · fills the new shared tokens (booking, stay) and keeps each record in the dedupe key', async () => {
    const { sender, created, tokens, redis } = setup({
      row: template({
        variable_bindings: { header: '', body: ['booking.provider', 'stay.room'], buttons: [] },
      }),
    });
    tokens.resolve.mockResolvedValue({
      customer: { first_name: 'María', phone: '300 123 4567' },
      booking: { provider: 'Ana López' },
      stay: { room: '' },
    });
    const context = { customer_id: 7, booking_id: 9, lodging_reservation_id: 3 };
    expect(await sender.send(request({ context, source: 'workflow:70:n_ab12' }))).toMatchObject({ sent: true });
    expect(tokens.resolve).toHaveBeenCalledWith(5, { ...context, customer_id: 7 });
    // An empty value goes out as the catalog fallback (Meta rejects empty parameters).
    expect(created[0].template_variables).toMatchObject({ variables: ['Ana López', 'por asignar'] });
    expect(redis.set.mock.calls[0][0]).toBe('tpl:wa:5:12:workflow:70:n_ab12::9:3::+573001234567');
  });

  it('sends the media header file kept by Vendix', async () => {
    const { sender, created, s3 } = setup({
      row: template({
        components: [{ type: 'HEADER', format: 'DOCUMENT', example: { header_handle: ['h'] } }, ...components],
        header_media: { format: 'DOCUMENT', s3_key: 'organizations/1/stores/5/whatsapp-templates/f.pdf', filename: 'Factura.pdf' },
      }),
    });
    expect(await sender.send(request())).toMatchObject({ sent: true });
    expect(s3.getPresignedUrl).toHaveBeenCalledWith('organizations/1/stores/5/whatsapp-templates/f.pdf', 604800);
    expect(created[0].template_variables).toMatchObject({
      header_media: { type: 'document', url: 'https://s3/signed.png', filename: 'Factura.pdf' },
    });
  });

  describe('QUI-1132 · P2-3 · carrusel y oferta por tiempo limitado', () => {
    const folder = 'organizations/1/stores/5/whatsapp-templates';
    const card = (n: number) => ({
      header: { format: 'IMAGE' as const, media_handle: `h${n}` },
      body: { text: `Hola {{1}}, mira la tarjeta ${n}`, examples: ['Ana'] },
      buttons: [{ type: 'QUICK_REPLY' as const, text: 'Lo quiero' }],
    });
    const carouselComponents = toWaTemplateComponents({
      name: 'catalogo',
      language: 'es',
      category: 'MARKETING',
      header: null,
      body: { text: 'Novedades de {{1}} para ti', examples: ['Tienda'] },
      footer: null,
      buttons: [],
      format: 'CAROUSEL',
      carousel: { cards: [card(1), card(2)] },
    });
    const carouselRow = (keys: string[]) =>
      template({
        category: 'MARKETING',
        components: carouselComponents,
        variable_bindings: {
          header: '',
          body: ['store.name'],
          buttons: [],
          cards: [{ body: ['customer.first_name'], buttons: [] }, { body: [''], buttons: [] }],
        },
        header_media: { format: 'IMAGE', cards: keys.map((key) => ({ s3_key: key, filename: null })) },
      });

    it('encola el carrusel con el archivo firmado y los datos de cada tarjeta', async () => {
      const { sender, created, s3 } = setup({
        row: carouselRow([`${folder}/c1.jpg`, `${folder}/c2.jpg`]),
        consent: 'opted_in',
      });
      expect(await sender.send(request())).toMatchObject({ sent: true });
      expect(s3.getPresignedUrl.mock.calls.map(([key]) => key)).toEqual([`${folder}/c1.jpg`, `${folder}/c2.jpg`]);
      expect(created[0].template_variables).toEqual({
        variables: ['Tienda Demo'],
        customer_id: 7,
        carousel: [
          {
            card_index: 0,
            header_media: { type: 'image', url: 'https://s3/signed.png' },
            body: ['María'],
            buttons: [{ index: 0, sub_type: 'quick_reply', value: 'Lo quiero' }],
          },
          {
            card_index: 1,
            header_media: { type: 'image', url: 'https://s3/signed.png' },
            body: ['Ana'],
            buttons: [{ index: 0, sub_type: 'quick_reply', value: 'Lo quiero' }],
          },
        ],
      });
    });

    it('no envía un carrusel con una tarjeta sin archivo ni uno cuyo archivo no se puede firmar', async () => {
      const missing = setup({ row: carouselRow([`${folder}/c1.jpg`, '']), consent: 'opted_in' });
      expect(await missing.sender.send(request())).toMatchObject({ sent: false, reason: 'template_not_sendable' });

      const unsigned = setup({ row: carouselRow([`${folder}/c1.jpg`, `${folder}/c2.jpg`]), consent: 'opted_in' });
      unsigned.s3.getPresignedUrl.mockResolvedValueOnce('https://s3/1').mockRejectedValueOnce(new Error('s3'));
      expect(await unsigned.sender.send(request())).toMatchObject({ sent: false, reason: 'media_unavailable' });
      expect(unsigned.created).toHaveLength(0);
      // The dedupe mark is released so a later event can retry.
      expect(unsigned.redis.del).toHaveBeenCalled();
    });

    it('la oferta con cuenta regresiva vence las horas configuradas después del envío', async () => {
      const offerComponents = toWaTemplateComponents({
        name: 'oferta',
        language: 'es',
        category: 'MARKETING',
        header: null,
        body: { text: 'Hola {{1}}, tu descuento te espera.', examples: ['Ana'] },
        footer: null,
        buttons: [
          { type: 'COPY_CODE', example: 'NAVIDAD20' },
          { type: 'URL', text: 'Comprar', url: 'https://tienda.co' },
        ],
        format: 'LIMITED_TIME_OFFER',
        limited_time_offer: { text: 'Solo hoy', has_expiration: true },
      });
      const { sender, created } = setup({
        row: template({
          category: 'MARKETING',
          components: offerComponents,
          variable_bindings: { body: ['customer.first_name'], buttons: ['', ''], offer_expiration_hours: 6 },
        }),
        consent: 'opted_in',
      });
      const before = Date.now();
      expect(await sender.send(request())).toMatchObject({ sent: true });
      const vars = created[0].template_variables;
      expect(vars.variables).toEqual(['María']);
      expect(vars.buttons).toEqual([{ index: 0, sub_type: 'copy_code', value: 'NAVIDAD20' }]);
      expect(vars.limited_time_offer.expiration_time_ms).toBeGreaterThanOrEqual(before + 6 * 3_600_000);
      expect(vars.limited_time_offer.expiration_time_ms).toBeLessThanOrEqual(Date.now() + 6 * 3_600_000);
    });
  });
});
