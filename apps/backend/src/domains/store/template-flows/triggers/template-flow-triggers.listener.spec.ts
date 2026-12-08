jest.mock('../../../../email/email.service', () => ({ EmailService: class EmailService {} }));

import { TemplateFlowTriggersListener } from './template-flow-triggers.listener';
import { TemplateDispatchService } from '../template-dispatch.service';
import { TemplateAssignmentsService } from '../template-assignments.service';
import { EmailTemplateSender } from '../email-template.sender';
import { TemplateTokenResolver } from '../template-token-resolver.service';
import { CustomerFlowSenderService } from '../customer-flow-sender.service';
import { NotificationFlowPolicyService } from '../../notifications/flows/notification-flow-policy.service';

const STORE = 7;
const OTHER_STORE = 8;

function build(opts: {
  assignments: Array<{ store_id: number; scope: string; scope_ref: string; enabled: boolean }>;
  orderPaid?: boolean;
  body?: string;
  /** `store_notification_flows` rows of the store (QUI-1196). */
  flows?: Array<{ flow_key: string; enabled: boolean; email_enabled?: boolean }>;
  /** The order is picked up at the store. */
  pickup?: boolean;
}) {
  const sendEmail = jest.fn().mockResolvedValue({ success: true, messageId: 'm1' });
  const rows = opts.assignments.map((a, i) => ({
    id: i + 1,
    channel: 'email',
    template_id: 50,
    ...a,
  }));
  const matches = (r: (typeof rows)[number], where: any) =>
    r.store_id === where.store_id &&
    r.scope === where.scope &&
    r.scope_ref === where.scope_ref &&
    r.enabled === where.enabled &&
    (where.channel === undefined || r.channel === where.channel);
  const globalPrisma: any = {
    store_notification_flows: {
      findMany: jest.fn(async () =>
        (opts.flows ?? []).map((f) => ({
          in_app: null,
          sound: null,
          email_enabled: null,
          whatsapp_enabled: null,
          recipients: null,
          needs_attention: false,
          ...f,
        })),
      ),
    },
    store_settings: { findFirst: jest.fn(async () => null) },
    template_assignments: {
      findFirst: jest.fn(async ({ where }: any) => rows.find((r) => matches(r, where)) ?? null),
      findMany: jest.fn(async ({ where }: any) =>
        rows.filter(
          (r) =>
            r.store_id === where.store_id &&
            r.scope === where.scope &&
            r.scope_ref === where.scope_ref &&
            r.enabled === where.enabled,
        ),
      ),
      count: jest.fn(
        async ({ where }: any) =>
          rows.filter(
            (r) =>
              r.store_id === where.store_id &&
              r.scope === where.scope &&
              r.scope_ref === where.scope_ref &&
              r.enabled === where.enabled,
          ).length,
      ),
    },
    email_templates: {
      findFirst: jest.fn(async ({ where }: any) =>
        where.store_id === STORE && where.id === 50
          ? {
              id: 50,
              is_active: true,
              subject: 'Hola {{customer.first_name}}, {{product.name}} {{order.number}}',
              body_html:
                opts.body ?? '<p>Gracias {{customer.first_name}} por {{product.name}} ({{order.number}})</p>',
              body_text: null,
            }
          : null,
      ),
    },
    stores: {
      findFirst: jest.fn(async () => ({
        name: 'Tienda',
        logo_url: null,
        organization_id: 1,
        organizations: { email: 'tienda@x.co', phone: '', website: '' },
        addresses: [],
        store_settings: { settings: {} },
      })),
    },
    store_users: {
      findFirst: jest.fn(async () => ({
        user: { first_name: 'Marta', last_name: 'Ruiz', email: 'marta@x.co', phone: '', document_number: '' },
      })),
    },
    wallets: { findFirst: jest.fn(async () => null) },
    orders: { findFirst: jest.fn() },
    products: {
      findFirst: jest.fn(async () => ({ name: 'Curso de barista', slug: 'curso', base_price: 100, product_images: [] })),
    },
  };
  // One order shape serves the listener (product ids) and the token resolver (names).
  globalPrisma.orders.findFirst = jest.fn(async ({ select }: any) => ({
    order_number: 'ORD-9',
    grand_total: 1000,
    currency: 'COP',
    state: 'delivered',
    created_at: new Date(),
    customer_id: 3,
    contact_name: null,
    contact_email: null,
    total_paid: opts.orderPaid === false ? 0 : 1000,
    remaining_balance: opts.orderPaid === false ? 1000 : 0,
    delivery_type: opts.pickup ? 'pickup' : 'home_delivery',
    shipping_method: null,
    order_items: select?.order_items?.select?.product_id
      ? [{ product_id: 11 }, { product_id: 11 }]
      : [{ product_name: 'Curso', quantity: 1 }],
    ...(select?.bookings ? { bookings: [{ id: 77, product_id: 11 }] } : {}),
  }));
  globalPrisma.bookings = {
    findFirst: jest.fn(async ({ where }: any) =>
      where.id === 77 && where.store_id === STORE
        ? {
            booking_number: 'RES-77',
            date: new Date('2026-12-20T00:00:00.000Z'),
            start_time: '10:00',
            status: 'confirmed',
            notes: null,
            quoted_amount: null,
            service_location_type: 'in_store',
            service_address: null,
            product: { name: 'Corte', base_price: 50000, service_duration_minutes: 90, service_duration_unit: 'minute' },
            product_variants: null,
            provider: null,
            service_deposits_booking_fkey: [],
          }
        : null,
    ),
  };
  const branding: any = { getStoreEcommerceUrl: jest.fn(async () => 'https://tienda.test') };
  const assets: any = { urlFor: (k: string) => k, publishImageKeys: (h: string) => h };
  const resolver = new TemplateTokenResolver(globalPrisma, branding, assets);
  const sender = new EmailTemplateSender(globalPrisma, { sendEmail } as any, resolver, assets);
  const assignments = new TemplateAssignmentsService({} as any, globalPrisma);
  const dispatch = new TemplateDispatchService(assignments);
  dispatch.registerSender(sender);
  const redis: any = { get: jest.fn(async () => null), set: jest.fn(async () => 'OK') };
  const policy = new NotificationFlowPolicyService(globalPrisma, redis);
  const customerFlows = new CustomerFlowSenderService(policy, dispatch, globalPrisma, { emit: jest.fn() } as any);
  const listener = new TemplateFlowTriggersListener(globalPrisma, customerFlows, policy);
  return { listener, sendEmail, globalPrisma };
}

describe('TemplateFlowTriggersListener', () => {
  const ref = { store_id: STORE, order_id: 100 };

  it('sends the product template with real customer and product tokens when the order is paid', async () => {
    const { listener, sendEmail } = build({
      assignments: [{ store_id: STORE, scope: 'product', scope_ref: '11', enabled: true }],
    });
    await listener.onOrderPaid(ref);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    const [to, subject, html] = sendEmail.mock.calls[0];
    expect(to).toBe('marta@x.co');
    expect(subject).toContain('Marta');
    expect(subject).toContain('Curso de barista');
    expect(html).toContain('Marta');
    expect(html).toContain('Curso de barista');
  });

  it('sends nothing when the product assignment is disabled or missing', async () => {
    const disabled = build({
      assignments: [{ store_id: STORE, scope: 'product', scope_ref: '11', enabled: false }],
    });
    await disabled.listener.onOrderPaid(ref);
    expect(disabled.sendEmail).not.toHaveBeenCalled();
    const none = build({ assignments: [] });
    await none.listener.onOrderPaid(ref);
    expect(none.sendEmail).not.toHaveBeenCalled();
  });

  it('QUI-1196: the store switched «Producto o servicio adquirido» off: the product template is not sent', async () => {
    const { listener, sendEmail } = build({
      assignments: [{ store_id: STORE, scope: 'product', scope_ref: '11', enabled: true }],
      flows: [{ flow_key: 'product_acquired', enabled: false }],
    });
    await listener.onOrderPaid(ref);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('QUI-1196: its email switched off keeps the product email from going out', async () => {
    const { listener, sendEmail } = build({
      assignments: [{ store_id: STORE, scope: 'product', scope_ref: '11', enabled: true }],
      flows: [{ flow_key: 'product_acquired', enabled: true, email_enabled: false }],
    });
    await listener.onOrderPaid(ref);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends the delivered order template once even when the event repeats', async () => {
    const { listener, sendEmail } = build({
      assignments: [{ store_id: STORE, scope: 'order_event', scope_ref: 'delivered', enabled: true }],
    });
    const event = { ...ref, old_state: 'shipped', new_state: 'delivered' };
    await listener.onOrderStatusChanged(event);
    await listener.onOrderStatusChanged(event);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][1]).toContain('ORD-9');
  });

  it('QUI-1196: the store switched the flow «Pedido entregado» off: the template is not sent', async () => {
    const { listener, sendEmail } = build({
      assignments: [{ store_id: STORE, scope: 'order_event', scope_ref: 'delivered', enabled: true }],
      flows: [{ flow_key: 'order_delivered', enabled: false }],
    });
    await listener.onOrderStatusChanged({ ...ref, old_state: 'shipped', new_state: 'delivered' });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('QUI-1196: switching off another flow does not touch this one', async () => {
    const { listener, sendEmail } = build({
      assignments: [{ store_id: STORE, scope: 'order_event', scope_ref: 'delivered', enabled: true }],
      flows: [{ flow_key: 'order_shipped', enabled: false }],
    });
    await listener.onOrderStatusChanged({ ...ref, old_state: 'shipped', new_state: 'delivered' });
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('S8.2: a pickup order gets «Listo para recoger» instead of «Pedido enviado» only when the store turned it on', async () => {
    const shipped = [{ store_id: STORE, scope: 'order_event', scope_ref: 'shipped', enabled: true }];
    const event = { ...ref, old_state: 'processing', new_state: 'shipped' };

    const replaced = build({ assignments: shipped, pickup: true, flows: [{ flow_key: 'order_ready_for_pickup', enabled: true }] });
    await replaced.listener.onOrderStatusChanged(event);
    expect(replaced.sendEmail).not.toHaveBeenCalled();

    // Every store today: the new message is off, so «Pedido enviado» goes out as before.
    const asToday = build({ assignments: shipped, pickup: true });
    await asToday.listener.onOrderStatusChanged(event);
    expect(asToday.sendEmail).toHaveBeenCalledTimes(1);

    const delivered = build({ assignments: shipped, flows: [{ flow_key: 'order_ready_for_pickup', enabled: true }] });
    await delivered.listener.onOrderStatusChanged(event);
    expect(delivered.sendEmail).toHaveBeenCalledTimes(1);
  });

  it('never fires an assignment of another store', async () => {
    const { listener, sendEmail } = build({
      assignments: [{ store_id: OTHER_STORE, scope: 'order_event', scope_ref: 'delivered', enabled: true }],
    });
    await listener.onOrderStatusChanged({ ...ref, old_state: 'shipped', new_state: 'delivered' });
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('sends the paid template once for order.paid plus payment.received', async () => {
    const { listener, sendEmail } = build({
      assignments: [{ store_id: STORE, scope: 'order_event', scope_ref: 'paid', enabled: true }],
    });
    await Promise.all([listener.onOrderPaid(ref), listener.onPaymentReceived(ref)]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
  });

  it('an order that booked a service passes its booking: booking.* gets real data', async () => {
    const { listener, sendEmail, globalPrisma } = build({
      assignments: [{ store_id: STORE, scope: 'product', scope_ref: '11', enabled: true }],
      body: '<p>{{booking.number}} · {{booking.duration}}</p>',
    });
    await listener.onOrderPaid(ref);
    expect(globalPrisma.bookings.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 77, store_id: STORE } }),
    );
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.calls[0][2]).toContain('RES-77');
    expect(sendEmail.mock.calls[0][2]).toContain('90 minutos');
  });

  it('ignores partial payments', async () => {
    const { listener, sendEmail } = build({
      orderPaid: false,
      assignments: [{ store_id: STORE, scope: 'order_event', scope_ref: 'paid', enabled: true }],
    });
    await listener.onPaymentReceived(ref);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
