import { RequestContextService } from '@common/context/request-context.service';
import { VendixHttpException } from '../../../../../common/errors';
import { EmailTemplateSender } from '../../../template-flows/email-template.sender';
import { CrmCampaignEmailService, injectBeforeBodyEnd } from './crm-campaign-email.service';
import { CrmUnsubscribeService } from './crm-unsubscribe.service';
import { CrmOpenTrackingController } from './crm-open-tracking.controller';
import { CampaignEmailRendererRegistry } from '../../../../../messaging/queue/campaign-email-renderer.registry';

const STORE = 1;
const CUSTOMERS: Record<number, Record<string, string>> = {
  1: { first_name: 'Ana', email: 'ana@shop.co' },
  2: { first_name: 'Luis', email: 'luis@shop.co' },
};

function setup(options: { assignment?: { template_id: number } | null; template?: unknown } = {}) {
  const template =
    options.template === undefined
      ? {
          id: 8,
          store_id: STORE,
          kind: 'library',
          is_active: true,
          subject: 'Hola {{customer.first_name}}',
          body_html: '<html><body><p>Hola {{customer.first_name}}</p></body></html>',
          body_text: null,
        }
      : options.template;
  const prisma = {
    template_assignments: {
      findFirst: jest.fn().mockResolvedValue(options.assignment === undefined ? { template_id: 8 } : options.assignment),
    },
    email_templates: { findFirst: jest.fn().mockResolvedValue(template) },
    stores: { findFirst: jest.fn().mockResolvedValue({ name: 'Tienda Sol', organization_id: 1, organizations: { email: null } }) },
    users: { findUnique: jest.fn().mockResolvedValue({ email: 'owner@shop.co' }) },
    crm_campaigns: {
      findFirst: jest.fn().mockResolvedValue({ coupon_id: 77, segment_id: 4, segment_ids: [4] }),
    },
    crm_segments: { findFirst: jest.fn().mockResolvedValue({ name: 'Clientes frecuentes' }) },
  };
  const tokens = {
    resolve: jest.fn(
      async (
        _store: number,
        refs: { customer_id?: number | null; coupon_id?: number | null; extra?: Record<string, any> },
      ) => ({
        customer: {
          ...(refs.customer_id ? CUSTOMERS[refs.customer_id] : {}),
          ...(refs.extra?.customer ?? {}),
        },
        promotion: refs.coupon_id === 77 ? { code: 'NAVIDAD20' } : {},
      }),
    ),
  };
  const assets = { publishImageKeys: (html: string) => html };
  const email = { sendEmail: jest.fn().mockResolvedValue({ success: true, messageId: 'm1' }) };
  const sender = new EmailTemplateSender(prisma as never, email as never, tokens as never, assets as never);
  const config = { get: jest.fn((key: string) => ({ CRM_PUBLIC_API_URL: 'https://vendix.com/api' })[key]) };
  const unsubscribe = new CrmUnsubscribeService({} as never, config as never, {} as never);
  const registry = new CampaignEmailRendererRegistry();
  const service = new CrmCampaignEmailService(
    prisma as never,
    sender,
    tokens as never,
    unsubscribe,
    registry,
    email as never,
  );
  return { service, prisma, tokens, email, unsubscribe, registry };
}

const input = (customer_id: number, overrides: Record<string, unknown> = {}) => ({
  message_id: 500 + customer_id,
  campaign_id: 30,
  store_id: STORE,
  customer_id,
  to: CUSTOMERS[customer_id].email,
  subject: null,
  ...overrides,
});

describe('CrmCampaignEmailService', () => {
  it('registers itself as the campaign email renderer', () => {
    const { service, registry } = setup();
    service.onModuleInit();
    expect(registry.get()).toBe(service);
  });

  it('returns null (plain-text path) when the campaign has no email template', async () => {
    const { service } = setup({ assignment: null });
    await expect(service.render(input(1))).resolves.toBeNull();
  });

  it('renders each recipient with its own tokens, an unsubscribe link of its own and its own open pixel', async () => {
    const { service, unsubscribe } = setup();
    const ana = await service.render(input(1));
    const luis = await service.render(input(2));

    expect(ana).toMatchObject({ ok: true, subject: 'Hola Ana' });
    expect(luis).toMatchObject({ ok: true, subject: 'Hola Luis' });
    if (!ana?.ok || !luis?.ok) throw new Error('expected rendered emails');
    expect(ana.html).toContain('Hola Ana');
    expect(ana.html).not.toContain('Luis');
    expect(luis.html).toContain('Hola Luis');

    for (const [rendered, id] of [[ana, 1], [luis, 2]] as const) {
      expect(rendered.html).toContain('Darte de baja');
      expect(rendered.html).toContain('/public/crm/unsubscribe?t=');
      expect(rendered.html).toContain('/public/crm/open?t=');
      expect(rendered.html).toContain('width="1" height="1"');
      // Footer and pixel go inside the body, not after the document.
      expect(rendered.html.indexOf('Darte de baja')).toBeLessThan(rendered.html.indexOf('</body>'));
      const pixelToken = decodeURIComponent(/open\?t=([^"]+)"/.exec(rendered.html)![1].replace(/&amp;/g, '&'));
      expect(unsubscribe.verifyOpenToken(pixelToken)).toEqual({ message_id: 500 + id, store_id: STORE });
      expect(rendered.text).toContain('date de baja aquí');
    }
  });

  it('fills the coupon and segment tokens with the campaign coupon and segment', async () => {
    const { service, prisma, tokens } = setup({
      template: {
        id: 8,
        store_id: STORE,
        kind: 'library',
        is_active: true,
        subject: 'Cupón {{promotion.code}}',
        body_html: '<html><body><p>{{promotion.code}} para {{customer.segment}}</p></body></html>',
        body_text: null,
      },
    });
    const result = await service.render(input(1));
    expect(result).toMatchObject({ ok: true, subject: 'Cupón NAVIDAD20' });
    if (!result?.ok) throw new Error('expected a rendered email');
    expect(result.html).toContain('NAVIDAD20 para Clientes frecuentes');
    expect(prisma.crm_campaigns.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 30, store_id: STORE } }),
    );
    expect(tokens.resolve).toHaveBeenCalledWith(
      STORE,
      expect.objectContaining({ customer_id: 1, coupon_id: 77 }),
    );
  });

  it('never mails a campaign template without an unsubscribe link (no customer → failed)', async () => {
    const { service, email } = setup();
    const result = await service.render(input(1, { customer_id: null }));
    expect(result).toEqual({ ok: false, reason: 'no_unsubscribe_target' });
    expect(email.sendEmail).not.toHaveBeenCalled();
  });

  it('uses the campaign subject (edited) and resolves its tokens', async () => {
    const { service } = setup();
    const plain = await service.render(input(1, { subject: 'Oferta para ti' }));
    const tokenized = await service.render(input(2, { subject: '{{customer.first_name}}, mira esto' }));
    expect(plain).toMatchObject({ ok: true, subject: 'Oferta para ti' });
    expect(tokenized).toMatchObject({ ok: true, subject: 'Luis, mira esto' });
  });

  it.each([
    ['deleted', null],
    ['inactive', { id: 8, store_id: STORE, kind: 'library', is_active: false, subject: 's', body_html: '<p>x</p>', body_text: null }],
  ])('reports an unavailable template when it is %s (never an empty email)', async (_label, template) => {
    const { service } = setup({ template });
    const result = await service.render(input(1));
    expect(result).toMatchObject({ ok: false });
  });

  it('appends the footer at the end when the HTML has no body tag', () => {
    expect(injectBeforeBodyEnd('<p>x</p>', '<i></i>')).toBe('<p>x</p><i></i>');
    expect(injectBeforeBodyEnd('<body>x</BODY>', '<i></i>')).toBe('<body>x<i></i></BODY>');
  });

  describe('sendTest', () => {
    const asUser = <T>(fn: () => Promise<T>, user_id: number | undefined = 9) =>
      RequestContextService.runIsolated({ store_id: STORE, user_id, is_super_admin: false, is_owner: false }, fn);

    it('sends the template with sample data to the current user with the [Prueba] prefix', async () => {
      const { service, email } = setup();
      const result = await asUser(() => service.sendTest(8));
      expect(result).toEqual({ sent_to: 'owner@shop.co' });
      const [to, subject, html] = email.sendEmail.mock.calls[0];
      expect(to).toBe('owner@shop.co');
      expect(subject).toMatch(/^\[Prueba\] Hola /);
      expect(html).not.toContain('{{');
    });

    it('answers EMAIL_TEMPLATE_NO_TEST_RECIPIENT when the user has no email', async () => {
      const { service, prisma } = setup();
      prisma.users.findUnique.mockResolvedValue({ email: '' });
      await expect(asUser(() => service.sendTest(8))).rejects.toMatchObject({ errorCode: 'EMAIL_TEMPLATE_NO_TEST_RECIPIENT' });
    });

    it('answers EMAIL_TEMPLATE_TEST_SEND_FAILED when the provider fails', async () => {
      const { service, email } = setup();
      email.sendEmail.mockResolvedValue({ success: false, error: 'boom' });
      await expect(asUser(() => service.sendTest(8))).rejects.toMatchObject({ errorCode: 'EMAIL_TEMPLATE_TEST_SEND_FAILED' });
    });

    it('rejects a template that is missing or inactive', async () => {
      const { service } = setup({ template: null });
      const error = await asUser(() => service.sendTest(8)).catch((e) => e);
      expect(error).toBeInstanceOf(VendixHttpException);
      expect(error.errorCode).toBe('CRM_CAMPAIGN_EMAIL_TEMPLATE_INVALID');
    });
  });
});

describe('CrmOpenTrackingController', () => {
  function track() {
    const prisma = { crm_messages: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } };
    const config = { get: jest.fn() };
    const tokens = new CrmUnsubscribeService({} as never, config as never, {} as never);
    const controller = new CrmOpenTrackingController(prisma as never, tokens);
    return { controller, prisma, tokens };
  }

  it('stamps read_at once and moves a sent/delivered message to read, always answering a GIF', async () => {
    const { controller, prisma, tokens } = track();
    const gif = await controller.open(tokens.openToken(501, STORE));
    expect(gif.subarray(0, 6).toString('ascii')).toBe('GIF89a');
    const [first, second] = prisma.crm_messages.updateMany.mock.calls.map(([arg]) => arg);
    expect(first.where).toMatchObject({ id: 501, store_id: STORE, read_at: null, channel: 'email' });
    expect(first.data.read_at).toBeInstanceOf(Date);
    expect(second).toMatchObject({ where: { id: 501, status: { in: ['sent', 'delivered'] } }, data: { status: 'read' } });
  });

  it('does not touch the status when the message was already opened (read_at already set)', async () => {
    const { controller, prisma, tokens } = track();
    prisma.crm_messages.updateMany.mockResolvedValue({ count: 0 });
    await controller.open(tokens.openToken(501, STORE));
    expect(prisma.crm_messages.updateMany).toHaveBeenCalledTimes(1);
  });

  it.each([undefined, '', 'garbage', 'a.b', 'YWJj.AAAA'])('ignores an invalid token (%s) without writing', async (token) => {
    const { controller, prisma } = track();
    const gif = await controller.open(token);
    expect(gif.subarray(0, 3).toString('ascii')).toBe('GIF');
    expect(prisma.crm_messages.updateMany).not.toHaveBeenCalled();
  });

  it('rejects an unsubscribe token as an open token and vice versa', () => {
    const { tokens } = track();
    expect(tokens.verifyOpenToken(tokens.token({ store_id: 1, customer_id: 2, channel: 'email' }))).toBeNull();
    // `?t=a&t=b` arrives as an array: still no write and no exception.
    expect(tokens.verifyOpenToken(['a', 'b'] as never)).toBeNull();
    expect(tokens.verify(tokens.openToken(5, 1))).toBeNull();
  });
});
