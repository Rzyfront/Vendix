// The real provider (SES/nodemailer) and the services that only build their
// own dependencies never take part: doubles are injected.
jest.mock('../../../email/email.service', () => ({ EmailService: class {} }));
jest.mock('../template-flows/template-assignments.service', () => ({
  TemplateAssignmentsService: class {},
}));
jest.mock('../template-flows/template-token-resolver.service', () => ({
  TemplateTokenResolver: class {},
}));
jest.mock('../template-flows/email-asset-url.service', () => ({ EmailAssetUrlService: class {} }));
jest.mock('../settings/email-template-library/email-template-library.service', () => ({
  ownKeyPattern: () => null,
}));

import { EmailTemplateSender } from '../template-flows/email-template.sender';
import {
  NOTIFICATION_FLOW_TEMPLATE_SCOPE,
  NotificationEmailDelivery,
  NotificationEmailService,
} from './notification-email.service';

const STORE_ID = 10;
const OTHER_STORE_ID = 20;
const TEMPLATE_ID = 7;
/** 10:00 in Bogota. */
const QUEUED_AT = new Date('2026-12-28T15:00:00Z');

const STORE_TEMPLATE = {
  id: TEMPLATE_ID,
  store_id: STORE_ID,
  kind: 'library',
  is_active: true,
  subject: '{{notification.title}} en {{store.name}}',
  body_html:
    '<p>{{notification.body}}</p><p>{{notification.date}}</p><a href="{{notification.url}}">Ver detalle</a>',
  body_text: '{{notification.title}}: {{notification.body}}',
};

function delivery(overrides: Partial<NotificationEmailDelivery> = {}): NotificationEmailDelivery {
  return {
    store_id: STORE_ID,
    to: 'ana@tienda.co',
    first_name: 'Ana',
    title: 'Nueva orden',
    body: 'Orden #ORD-1 por $ 10.000',
    url: '/admin/orders/sales',
    flow_key: 'new_order',
    created_at: QUEUED_AT,
    ...overrides,
  };
}

function build(opts: {
  /** `template_assignments.resolve` answer; default: the store template. */
  assignment?: { template_id: number } | null;
  template?: Partial<typeof STORE_TEMPLATE> | null;
  sendResult?: { success: boolean; error?: string };
} = {}) {
  const template = opts.template === null ? null : { ...STORE_TEMPLATE, ...opts.template };
  const prisma = {
    stores: {
      findUnique: jest.fn().mockResolvedValue({ name: 'Tienda Demo', timezone: 'America/Bogota' }),
      findFirst: jest.fn().mockResolvedValue({
        name: 'Tienda Demo',
        organization_id: 3,
        organizations: { email: 'hola@tiendademo.com' },
      }),
    },
    domain_settings: { findFirst: jest.fn().mockResolvedValue({ hostname: 'demo.vendix.com' }) },
    // Only a library template of the SAME store is ever returned.
    email_templates: {
      findFirst: jest.fn().mockImplementation(({ where }) =>
        Promise.resolve(
          template && where.id === template.id && where.store_id === template.store_id
            ? template
            : null,
        ),
      ),
    },
  } as any;
  const sendEmail = jest.fn().mockResolvedValue(opts.sendResult ?? { success: true });
  const email = { sendEmail } as any;
  const branding = {
    getStoreBranding: jest.fn().mockResolvedValue({ primary_color: '#111111' }),
  } as any;
  const resolve = jest
    .fn()
    .mockResolvedValue(
      opts.assignment === undefined ? { template_id: TEMPLATE_ID } : opts.assignment,
    );
  // Same contract as TemplateTokenResolver: store data plus `extra` merged last.
  const tokens = {
    resolve: jest.fn().mockImplementation((_store: number, refs: { extra?: object }) =>
      Promise.resolve({ store: { name: 'Tienda Demo' }, ...(refs.extra ?? {}) }),
    ),
  } as any;
  const assets = { publishImageKeys: (html: string) => html } as any;
  const sender = new EmailTemplateSender(prisma, email, tokens, assets);
  const service = new NotificationEmailService(prisma, email, branding, { resolve } as any, sender);
  return { service, sendEmail, resolve, prisma };
}

describe('NotificationEmailService.send', () => {
  it('flujo con plantilla de la tienda: la renderiza con las variables del aviso (S1.3)', async () => {
    const { service, sendEmail, resolve } = build();
    const result = await service.send(delivery());

    expect(resolve).toHaveBeenCalledWith(
      STORE_ID,
      NOTIFICATION_FLOW_TEMPLATE_SCOPE,
      'new_order',
      'email',
    );
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, html, text, from] = sendEmail.mock.calls[0];
    expect(to).toBe('ana@tienda.co');
    expect(subject).toBe('Nueva orden en Tienda Demo');
    expect(html).toContain('<p>Orden #ORD-1 por $ 10.000</p>');
    expect(html).toContain('<p>28 de diciembre de 2026</p>');
    expect(html).toContain('href="https://demo.vendix.com/admin/orders/sales"');
    expect(text).toBe('Nueva orden: Orden #ORD-1 por $ 10.000');
    expect(from).toEqual({ name: 'Tienda Demo', email: 'hola@tiendademo.com' });
    expect(result).toEqual({ success: true });
  });

  it('escapa en el HTML los datos del aviso', async () => {
    const { service, sendEmail } = build();
    await service.send(delivery({ body: '<script>alert(1)</script>' }));
    const html: string = sendEmail.mock.calls[0][2];
    expect(html).not.toContain('<script>');
  });

  it('sin plantilla asignada (o apagada): correo por defecto del aviso', async () => {
    const { service, sendEmail } = build({ assignment: null });
    await service.send(delivery());
    const [to, subject, html] = sendEmail.mock.calls[0];
    expect(to).toBe('ana@tienda.co');
    expect(subject).toContain('Nueva orden');
    expect(html).toContain('Hola Ana,');
    expect(html).toContain('https://demo.vendix.com/admin/orders/sales');
  });

  it('aviso sin flujo (fila antigua): correo por defecto sin buscar plantilla', async () => {
    const { service, sendEmail, resolve } = build();
    await service.send(delivery({ flow_key: null }));
    expect(resolve).not.toHaveBeenCalled();
    expect(sendEmail.mock.calls[0][2]).toContain('Hola Ana,');
  });

  it('plantilla de otra tienda o inactiva: no se usa y sale el correo por defecto', async () => {
    for (const template of [{ store_id: OTHER_STORE_ID }, { is_active: false }]) {
      const { service, sendEmail } = build({ template });
      const result = await service.send(delivery());
      expect(sendEmail).toHaveBeenCalledTimes(1);
      expect(sendEmail.mock.calls[0][1]).not.toBe('Nueva orden en Tienda Demo');
      expect(sendEmail.mock.calls[0][2]).toContain('Hola Ana,');
      expect(result).toEqual({ success: true });
    }
  });

  it('prueba con una plantilla elegida y sin guardar: la usa sin buscar la asignación (S6.6)', async () => {
    const { service, sendEmail, resolve } = build({ assignment: null });
    await service.send(delivery({ template_id: TEMPLATE_ID }));
    expect(resolve).not.toHaveBeenCalled();
    expect(sendEmail.mock.calls[0][1]).toBe('Nueva orden en Tienda Demo');
  });

  it('prueba del correo por defecto (`template_id: null`) aunque el flujo tenga plantilla', async () => {
    const { service, sendEmail, resolve } = build();
    await service.send(delivery({ template_id: null }));
    expect(resolve).not.toHaveBeenCalled();
    expect(sendEmail.mock.calls[0][2]).toContain('Hola Ana,');
  });

  it('una plantilla elegida de otra tienda nunca se usa', async () => {
    const { service, sendEmail } = build({ template: { store_id: OTHER_STORE_ID } });
    await service.send(delivery({ template_id: TEMPLATE_ID }));
    expect(sendEmail.mock.calls[0][2]).toContain('Hola Ana,');
  });

  it('error del proveedor con la plantilla: lo devuelve para reintentar, sin un segundo correo', async () => {
    const { service, sendEmail } = build({ sendResult: { success: false, error: 'SES throttled' } });
    const result = await service.send(delivery());
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ success: false, error: 'SES throttled' });
  });
});
