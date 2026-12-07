jest.mock('../../../../email/email.service', () => ({ EmailService: class EmailService {} }));

import { TemplateFlowTriggersListener } from './template-flow-triggers.listener';
import { TemplateDispatchService } from '../template-dispatch.service';
import { TemplateAssignmentsService } from '../template-assignments.service';
import { EmailTemplateSender } from '../email-template.sender';
import { TemplateTokenResolver } from '../template-token-resolver.service';

const STORE = 7;
const OTHER_STORE = 8;

function build(opts: {
  assignments: Array<{ store_id: number; scope: string; scope_ref: string; enabled: boolean }>;
  orderPaid?: boolean;
}) {
  const sendEmail = jest.fn().mockResolvedValue({ success: true, messageId: 'm1' });
  const rows = opts.assignments.map((a, i) => ({
    id: i + 1,
    channel: 'email',
    template_id: 50,
    ...a,
  }));
  const globalPrisma: any = {
    template_assignments: {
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
              body_html: '<p>Gracias {{customer.first_name}} por {{product.name}} ({{order.number}})</p>',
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
    order_items: select?.order_items?.select?.product_id
      ? [{ product_id: 11 }, { product_id: 11 }]
      : [{ product_name: 'Curso', quantity: 1 }],
  }));
  const branding: any = { getStoreEcommerceUrl: jest.fn(async () => 'https://tienda.test') };
  const assets: any = { urlFor: (k: string) => k, publishImageKeys: (h: string) => h };
  const resolver = new TemplateTokenResolver(globalPrisma, branding, assets);
  const sender = new EmailTemplateSender(globalPrisma, { sendEmail } as any, resolver, assets);
  const assignments = new TemplateAssignmentsService({} as any, globalPrisma);
  const dispatch = new TemplateDispatchService(assignments);
  dispatch.registerSender(sender);
  const listener = new TemplateFlowTriggersListener(globalPrisma, dispatch);
  return { listener, sendEmail };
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

  it('ignores partial payments', async () => {
    const { listener, sendEmail } = build({
      orderPaid: false,
      assignments: [{ store_id: STORE, scope: 'order_event', scope_ref: 'paid', enabled: true }],
    });
    await listener.onPaymentReceived(ref);
    expect(sendEmail).not.toHaveBeenCalled();
  });
});
