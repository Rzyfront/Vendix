import { WhatsappTemplateSender } from './whatsapp-template.sender';
import { toWaTemplateComponents } from '../customers/crm/templates/whatsapp-templates';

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
} = {}) {
  const created: any[] = [];
  const prisma = {
    crm_message_templates: {
      findFirst: jest.fn().mockResolvedValue(options.row === undefined ? template() : options.row),
    },
    orders: { findFirst: jest.fn().mockResolvedValue({ customer_id: 7 }) },
    store_users: {
      findFirst: jest
        .fn()
        .mockResolvedValue(options.consent === null ? null : { whatsapp_consent: options.consent ?? 'unknown' }),
    },
    crm_conversations: { upsert: jest.fn().mockResolvedValue({ id: 30 }) },
    crm_messages: {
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
      template_variables: { variables: ['María', 'ORD-77'] },
    });
    expect(outbound.enqueue).toHaveBeenCalledWith(99, { source: 'system:crm-mensajes' });
  });

  it('never sends to a customer who opted out of WhatsApp in the store', async () => {
    const { sender, created } = setup({ consent: 'opted_out' });
    expect(await sender.send(request())).toMatchObject({ sent: false, reason: 'opted_out' });
    expect(created).toHaveLength(0);
  });

  it('sends a MARKETING template only with an explicit opt-in', async () => {
    const unknown = setup({ row: template({ category: 'MARKETING' }), consent: 'unknown' });
    expect(await unknown.sender.send(request())).toMatchObject({ sent: false, reason: 'no_marketing_consent' });

    const optedIn = setup({ row: template({ category: 'MARKETING' }), consent: 'opted_in' });
    expect(await optedIn.sender.send(request())).toMatchObject({ sent: true });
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

  it('does nothing without a phone', async () => {
    const { sender, created } = setup({ phone: '' });
    expect(await sender.send(request())).toMatchObject({ sent: false, reason: 'no_address' });
    expect(created).toHaveLength(0);
  });

  it('sends once when two events announce the same fact', async () => {
    const { sender, created, redis } = setup({ redisSet: null });
    expect(await sender.send(request())).toMatchObject({ sent: false, reason: 'duplicate' });
    expect(created).toHaveLength(0);
    expect(redis.set.mock.calls[0][0]).toBe('tpl:wa:5:12:order_event:paid:40:::+573001234567');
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
});
