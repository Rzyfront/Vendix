import { EmailTemplateSender } from './email-template.sender';
import { TemplateTokenResolver } from './template-token-resolver.service';
import { EmailAssetUrlService } from './email-asset-url.service';

const STORE_ID = 2;
const LOGO_KEY = 'organizations/demo-1/stores/tienda-2/logos/logo.png';
const IMAGE_KEY = 'organizations/demo-1/stores/tienda-2/marketing/email-templates/1-banner.png';

function makePrisma(overrides: Record<string, unknown> = {}) {
  return {
    email_templates: {
      findFirst: jest.fn().mockResolvedValue({
        id: 9,
        store_id: STORE_ID,
        kind: 'library',
        is_active: true,
        subject: 'Gracias {{customer.first_name}} por tu orden {{order.number}}',
        body_html:
          `<img src="${IMAGE_KEY}"><img src="{{store.logo_url}}">` +
          '<p>Hola {{customer.first_name}}, compraste {{order.items_summary}} por {{order.total}}.</p>' +
          '<p>{{product.name}} · saldo {{customer.balance}} · {{promotion.code}}</p>' +
          '<a href="{{store.url}}">Ir a {{store.name}}</a>',
        body_text: null,
      }),
    },
    stores: {
      findFirst: jest.fn().mockImplementation(({ select }) =>
        Promise.resolve(
          select.addresses
            ? {
                name: 'Tienda Demo',
                logo_url: LOGO_KEY,
                organizations: { email: 'hola@demo.co', phone: '605 000', website: null },
                addresses: [{ address_line1: 'Calle 10 # 5-20', city: 'Riohacha' }],
                store_settings: { settings: { general: { currency: 'COP' } } },
              }
            : { name: 'Tienda Demo', organization_id: 1, organizations: { email: 'hola@demo.co' } },
        ),
      ),
    },
    store_users: {
      findFirst: jest.fn().mockResolvedValue({
        user: {
          first_name: 'Ana',
          last_name: 'Pérez',
          email: 'ana@correo.co',
          phone: '300',
          document_number: '123',
        },
      }),
    },
    wallets: { findFirst: jest.fn().mockResolvedValue({ balance: 25000 }) },
    orders: {
      findFirst: jest.fn().mockResolvedValue({
        order_number: 'ORD-77',
        grand_total: 185900,
        currency: 'COP',
        state: 'processing',
        created_at: new Date('2026-12-06T15:00:00Z'),
        customer_id: 5,
        contact_name: null,
        contact_email: null,
        order_items: [
          { product_name: 'Camiseta <b>básica</b>', quantity: 2 },
          { product_name: 'Gorra', quantity: 1 },
        ],
      }),
    },
    bookings: { findFirst: jest.fn().mockResolvedValue(null) },
    products: {
      findFirst: jest.fn().mockResolvedValue({
        name: 'Camiseta básica',
        slug: 'camiseta-basica',
        base_price: 59900,
        product_images: [],
      }),
    },
    ...overrides,
  };
}

function makeSender(prisma = makePrisma()) {
  const config = { get: (name: string) => ({ CRM_PUBLIC_API_URL: 'https://vendix.com/api' } as Record<string, string>)[name] };
  const assets = new EmailAssetUrlService(config as never);
  const branding = { getStoreEcommerceUrl: jest.fn().mockResolvedValue('https://demo.vendix.com') };
  const resolver = new TemplateTokenResolver(prisma as never, branding as never, assets);
  const email = { sendEmail: jest.fn().mockResolvedValue({ success: true, messageId: 'm-1' }) };
  const sender = new EmailTemplateSender(prisma as never, email as never, resolver, assets);
  return { sender, email, prisma };
}

describe('EmailTemplateSender + TemplateTokenResolver (QUI-1131)', () => {
  it('sends the template with the real data of the recipient', async () => {
    const { sender, email } = makeSender();
    const result = await sender.send({
      storeId: STORE_ID,
      channel: 'email',
      templateId: 9,
      recipient: {},
      context: { order_id: 77, product_id: 15 },
    });

    expect(result).toEqual({ sent: true, channel: 'email', provider_message_id: 'm-1' });
    const [to, subject, html, , from] = email.sendEmail.mock.calls[0];
    expect(to).toBe('ana@correo.co'); // customer of the order
    expect(subject).toBe('Gracias Ana por tu orden ORD-77');
    expect(html).toContain('Hola Ana, compraste 2 × Camiseta &lt;b&gt;básica&lt;/b&gt;, 1 × Gorra');
    expect(html).toMatch(/185\.900/);
    expect(html).toContain('Camiseta básica');
    expect(html).toMatch(/saldo \$\s?25\.000/);
    expect(html).toContain('disponible en la tienda'); // promotion.code fallback
    expect(html).toContain('href="https://demo.vendix.com"');
    expect(html).not.toContain('{{');
    // Images: template upload and store logo become permanent public URLs.
    expect(html).toContain(`https://vendix.com/api/public/email-assets?k=${encodeURIComponent(IMAGE_KEY)}`);
    expect(html).toContain(`https://vendix.com/api/public/email-assets?k=${encodeURIComponent(LOGO_KEY)}`);
    expect(from).toEqual({ name: 'Tienda Demo', email: 'hola@demo.co' });
  });

  it('filters every lookup by the store of the send', async () => {
    const { sender, prisma } = makeSender();
    await sender.send({
      storeId: STORE_ID, channel: 'email', templateId: 9, recipient: {}, context: { order_id: 77, product_id: 15 },
    });
    expect(prisma.email_templates.findFirst).toHaveBeenCalledWith({
      where: { id: 9, store_id: STORE_ID, kind: 'library' },
    });
    expect(prisma.orders.findFirst.mock.calls[0][0].where).toEqual({ id: 77, store_id: STORE_ID });
    expect(prisma.products.findFirst.mock.calls[0][0].where).toEqual({ id: 15, store_id: STORE_ID });
    expect(prisma.store_users.findFirst.mock.calls[0][0].where).toEqual({ store_id: STORE_ID, user_id: 5 });
  });

  it('does not send an inactive or foreign template', async () => {
    const prisma = makePrisma();
    prisma.email_templates.findFirst.mockResolvedValueOnce({ id: 9, is_active: false });
    const { sender, email } = makeSender(prisma);
    await expect(
      sender.send({ storeId: STORE_ID, channel: 'email', templateId: 9, recipient: { email: 'x@y.co' } }),
    ).resolves.toEqual({ sent: false, channel: 'email', reason: 'template_inactive' });

    prisma.email_templates.findFirst.mockResolvedValueOnce(null);
    await expect(
      sender.send({ storeId: STORE_ID, channel: 'email', templateId: 9, recipient: { email: 'x@y.co' } }),
    ).resolves.toEqual({ sent: false, channel: 'email', reason: 'template_not_found' });
    expect(email.sendEmail).not.toHaveBeenCalled();
  });

  it('skips a template that does not use a required token (the caller sends its usual email)', async () => {
    const { sender, email } = makeSender();
    const base = { storeId: STORE_ID, channel: 'email' as const, templateId: 9, recipient: { email: 'x@y.co' } };
    await expect(sender.send({ ...base, required_tokens: ['stay.precheckin_url'] })).resolves.toEqual({
      sent: false,
      channel: 'email',
      reason: 'missing_required_token',
    });
    expect(email.sendEmail).not.toHaveBeenCalled();
    await expect(sender.send({ ...base, required_tokens: ['store.url'] })).resolves.toMatchObject({ sent: true });
  });

  it('reports no_recipient_email when nobody has an address', async () => {
    const prisma = makePrisma();
    prisma.store_users.findFirst.mockResolvedValue(null);
    const { sender, email } = makeSender(prisma);
    await expect(
      sender.send({ storeId: STORE_ID, channel: 'email', templateId: 9, recipient: { customer_id: 5 } }),
    ).resolves.toEqual({ sent: false, channel: 'email', reason: 'no_recipient_email' });
    expect(email.sendEmail).not.toHaveBeenCalled();
  });

  it('a hostile customer value never becomes a script URL', async () => {
    const prisma = makePrisma();
    prisma.email_templates.findFirst.mockResolvedValue({
      id: 9, is_active: true, subject: 'x', body_text: null,
      body_html: '<a href="{{customer.first_name}}">x</a>',
    });
    prisma.store_users.findFirst.mockResolvedValue({
      user: { first_name: 'javascript:alert(1)', last_name: '', email: 'a@b.co' },
    });
    const { sender, email } = makeSender(prisma);
    await sender.send({ storeId: STORE_ID, channel: 'email', templateId: 9, recipient: { customer_id: 5 } });
    expect(email.sendEmail.mock.calls[0][2]).toContain('href="#"');
  });
});
