import { CustomerNoticeEmailService, type CustomerNoticeRequest } from './customer-notice-email.service';

/**
 * QUI-1196 · The default email of the new customer notices (S8.2) and the way
 * an emitter reaches the customer: the sender decides (flow off = nothing,
 * store template = no default email); the default email is store-branded and
 * only goes out when the sender says so.
 */
const STORE = 7;

function build(opts: { sendDefault?: boolean; user?: Record<string, unknown> | null; emailResult?: unknown } = {}) {
  const prisma = {
    stores: { findUnique: jest.fn().mockResolvedValue({ name: 'Tienda <Demo>' }) },
    users: {
      findUnique: jest.fn().mockResolvedValue(
        opts.user === undefined
          ? { email: 'ana@test.co', phone: '3001112233', first_name: 'Ana', last_name: 'Pérez' }
          : opts.user,
      ),
    },
  };
  const email = { sendEmail: jest.fn().mockResolvedValue(opts.emailResult ?? { success: true }) };
  const branding = {
    getStoreBranding: jest.fn().mockResolvedValue({
      logo_url: 'https://cdn.test/logo.png',
      primary_color: '#112233',
      secondary_color: 'not-a-color',
    }),
  };
  const flows = { send: jest.fn().mockResolvedValue({ send_default_email: opts.sendDefault ?? true, email: null, whatsapp: null }) };
  const service = new CustomerNoticeEmailService(prisma as any, email as any, branding as any, flows as any);
  return { service, prisma, email, branding, flows };
}

const request = (overrides: Partial<CustomerNoticeRequest> = {}): CustomerNoticeRequest => ({
  storeId: STORE,
  flow_key: 'credit_completed_customer',
  recipient: { customer_id: 5 },
  context: { order_id: 31, customer_id: 5 },
  notice: {
    title: 'Terminaste de pagar tu crédito',
    lines: ['Tu crédito ORD-31 quedó pagado.', 'Gracias <por> tu confianza.'],
    button: { label: 'Ver mi pedido', url: 'https://tienda.test/pedido/abc' },
  },
  ...overrides,
});

describe('CustomerNoticeEmailService.notify', () => {
  it('pregunta primero al sender con el flujo, el destinatario completo y el contexto', async () => {
    const { service, flows } = build({ sendDefault: false });
    await service.notify(request());
    expect(flows.send).toHaveBeenCalledWith({
      storeId: STORE,
      flow_key: 'credit_completed_customer',
      recipient: { customer_id: 5, email: 'ana@test.co', phone: '3001112233', name: 'Ana Pérez' },
      context: { order_id: 31, customer_id: 5 },
      outbound_log: { origin: 'notification', origin_key: 'credit_completed_customer', customer_id: 5 },
    });
  });

  it('QUI-1198: el correo por defecto queda en la bandeja de la tienda como notificación del flujo', async () => {
    const { service, email } = build({ sendDefault: true });
    await service.notify(request());
    expect(email.sendEmail.mock.calls[0][5]).toEqual({
      outbound_log: {
        store_id: STORE,
        origin: 'notification',
        origin_key: 'credit_completed_customer',
        customer_id: 5,
      },
    });
  });

  it('manda el correo por defecto solo cuando el sender lo indica', async () => {
    const yes = build({ sendDefault: true });
    await yes.service.notify(request());
    expect(yes.email.sendEmail).toHaveBeenCalledTimes(1);
    expect(yes.email.sendEmail.mock.calls[0][0]).toBe('ana@test.co');

    const no = build({ sendDefault: false });
    await no.service.notify(request());
    expect(no.email.sendEmail).not.toHaveBeenCalled();
  });

  it('sin correo ni teléfono no pregunta al sender ni envía', async () => {
    const { service, flows, email } = build({ user: { email: null, phone: ' ', first_name: 'A', last_name: null } });
    await service.notify(request());
    expect(flows.send).not.toHaveBeenCalled();
    expect(email.sendEmail).not.toHaveBeenCalled();
  });

  it('con solo teléfono el sender decide (WhatsApp) y no sale correo por defecto', async () => {
    const { service, flows, email } = build({ user: { email: null, phone: '3001112233', first_name: 'A', last_name: null } });
    await service.notify(request());
    expect(flows.send).toHaveBeenCalledTimes(1);
    expect(email.sendEmail).not.toHaveBeenCalled();
  });

  it('usa los datos que trae el emisor sin leer al usuario', async () => {
    const { service, prisma, flows } = build({ sendDefault: false });
    await service.notify(request({ recipient: { email: 'luis@test.co', phone: '300', name: 'Luis Mora' } }));
    expect(prisma.users.findUnique).not.toHaveBeenCalled();
    expect(flows.send.mock.calls[0][0].recipient).toEqual({ email: 'luis@test.co', phone: '300', name: 'Luis Mora' });
  });

  it('nunca lanza: ni si el sender falla ni si el proveedor devuelve error', async () => {
    const failing = build();
    failing.flows.send.mockRejectedValue(new Error('boom'));
    await expect(failing.service.notify(request())).resolves.toBeUndefined();

    const rejected = build({ emailResult: { success: false, error: 'smtp' } });
    await expect(rejected.service.notify(request())).resolves.toBeUndefined();
  });
});

describe('CustomerNoticeEmailService.render', () => {
  it('lleva el nombre de la tienda, el saludo con el nombre, el título, las líneas y el botón', async () => {
    const { service } = build();
    const { subject, html, text } = await service.render(STORE, 'Ana Pérez', request().notice);
    expect(subject).toBe('Terminaste de pagar tu crédito · Tienda <Demo>');
    expect(html).toContain('Hola Ana,');
    expect(html).toContain('Terminaste de pagar tu crédito');
    expect(html).toContain('Tu crédito ORD-31 quedó pagado.');
    expect(html).toContain('href="https://tienda.test/pedido/abc"');
    expect(html).toContain('Ver mi pedido');
    expect(html).toContain('src="https://cdn.test/logo.png"');
    expect(text).toContain('Ver mi pedido: https://tienda.test/pedido/abc');
  });

  it('escapa lo que viene del negocio y ignora colores no válidos', async () => {
    const { service } = build();
    const { html } = await service.render(STORE, null, request().notice);
    expect(html).toContain('Gracias &lt;por&gt; tu confianza.');
    expect(html).toContain('alt="Tienda &lt;Demo&gt;"');
    expect(html).not.toContain('Gracias <por>');
    expect(html).toContain('#112233');
    expect(html).not.toContain('not-a-color');
    expect(html).toContain('Hola,');
  });

  it('sin botón o con un enlace que no es http no pinta botón', async () => {
    const { service } = build();
    const plain = await service.render(STORE, 'Ana', { title: 'T', lines: ['L'] });
    expect(plain.html).not.toContain('<a ');
    const unsafe = await service.render(STORE, 'Ana', { title: 'T', lines: ['L'], button: { label: 'X', url: 'javascript:alert(1)' } });
    expect(unsafe.html).not.toContain('<a ');
  });
});
