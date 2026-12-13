import { TemplateFlowTriggersListener } from './template-flow-triggers.listener';
import { TemplateFlowBookingListener } from './template-flow-booking.listener';

/**
 * QUI-1132 · The triggers of the shared contract reach every channel through
 * the customer flow of each event (`CustomerFlowSenderService`, QUI-1196):
 * the order events and «Producto o servicio adquirido» with the product
 *. These cases pin which flow or product each business event asks for, that "paid" and "acquired" happen
 * once, and that nothing is asked without an enabled assignment.
 */
function setup(options: {
  enabled?: boolean;
  order?: Record<string, unknown> | null;
  booking?: Record<string, unknown> | null;
} = {}) {
  const prisma = {
    template_assignments: { count: jest.fn().mockResolvedValue(options.enabled === false ? 0 : 1) },
    orders: {
      findFirst: jest.fn().mockResolvedValue(
        options.order === undefined
          ? {
              customer_id: 4,
              contact_email: null,
              total_paid: 100,
              remaining_balance: 0,
              order_items: [{ product_id: 9 }, { product_id: 9 }, { product_id: 11 }, { product_id: null }],
            }
          : options.order,
      ),
    },
    bookings: {
      findFirst: jest.fn().mockResolvedValue(
        options.booking === undefined
          ? { product_id: 9, customer_id: 4, order_id: null }
          : options.booking,
      ),
    },
  };
  const claimed = new Set<string>();
  const redis = {
    set: jest.fn(async (key: string) => {
      if (claimed.has(key)) return null;
      claimed.add(key);
      return 'OK';
    }),
  };
  const asked: string[] = [];
  const customerFlows = {
    send: jest.fn(async (call: { flow_key: string; product_id?: number }) => {
      asked.push(call.product_id ? `product:${call.product_id}` : `flow:${call.flow_key}`);
      return { send_default_email: false, email: null, whatsapp: null };
    }),
  };
  const policy = { resolveFlow: jest.fn().mockResolvedValue({ enabled: false }) };
  const orders = new TemplateFlowTriggersListener(prisma as any, customerFlows as any, policy as any, redis as any);
  const bookings = new TemplateFlowBookingListener(prisma as any, customerFlows as any, redis as any);
  const productSends = () =>
    customerFlows.send.mock.calls.map(([call]) => call).filter((call) => call.product_id !== undefined);
  return { orders, bookings, customerFlows, productSends, prisma, asked };
}

describe('template flow triggers (WhatsApp side of the contract)', () => {
  it('a new order asks for the template of «Orden creada», and its products once it is paid', async () => {
    const { orders, customerFlows, asked } = setup();
    await orders.onOrderCreated({ store_id: 7, order_id: 40 });
    expect(asked).toEqual(['flow:order_created', 'flow:order_paid', 'product:9', 'product:11']);
    expect(customerFlows.send.mock.calls[0][0]).toMatchObject({
      storeId: 7,
      flow_key: 'order_created',
      recipient: { customer_id: 4 },
      context: { order_id: 40, customer_id: 4 },
    });
  });

  it('maps shipped, delivered, cancelled and refunded, and ignores kitchen moves and no-ops', async () => {
    const { orders, asked } = setup();
    for (const new_state of ['shipped', 'delivered', 'cancelled', 'refunded', 'processing']) {
      await orders.onOrderStatusChanged({ store_id: 7, order_id: 40, old_state: 'created', new_state });
    }
    await orders.onOrderStatusChanged({ store_id: 7, order_id: 41, old_state: 'created', new_state: 'delivered', source: 'kitchen_bridge' });
    await orders.onOrderStatusChanged({ store_id: 7, order_id: 42, old_state: 'delivered', new_state: 'delivered' });
    expect(asked).toEqual([
      'flow:order_shipped',
      'flow:order_delivered',
      'flow:order_cancelled',
      'flow:order_refunded',
    ]);
  });

  it('«Pagada» and «producto adquirido» go out once when both payment events arrive', async () => {
    const { orders, productSends, asked } = setup();
    await orders.onPaymentReceived({ store_id: 7, order_id: 40 });
    await orders.onOrderPaid({ store_id: 7, order_id: 40 });
    expect(asked).toEqual(['flow:order_paid', 'product:9', 'product:11']);
    expect(productSends()[0]).toMatchObject({
      flow_key: 'product_acquired',
      product_id: 9,
      context: { product_id: 9, order_id: 40 },
    });
  });

  it('a partial payment sends nothing', async () => {
    const { orders, asked } = setup({
      order: { customer_id: 4, contact_email: null, total_paid: 50, remaining_balance: 50, order_items: [{ product_id: 9 }] },
    });
    await orders.onPaymentReceived({ store_id: 7, order_id: 40 });
    expect(asked).toEqual([]);
  });

  it('without an enabled assignment nothing is asked (today\'s behaviour)', async () => {
    const { orders, bookings, asked } = setup({ enabled: false });
    await orders.onOrderCreated({ store_id: 7, order_id: 40 });
    await bookings.onBookingConfirmed({ store_id: 7, booking_id: 3 });
    expect(asked).toEqual([]);
  });

  it('a confirmed booking without an order sends the service template once', async () => {
    const { bookings, productSends, prisma } = setup();
    await bookings.onBookingConfirmed({ store_id: 7, booking_id: 3 });
    await bookings.onBookingConfirmed({ store_id: 7, booking_id: 3 });
    expect(prisma.bookings.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 3, store_id: 7 } }),
    );
    expect(productSends()).toHaveLength(1);
    expect(productSends()[0]).toMatchObject({
      storeId: 7,
      flow_key: 'product_acquired',
      product_id: 9,
      recipient: { customer_id: 4 },
      context: { booking_id: 3, product_id: 9, customer_id: 4 },
    });
  });

  it('a booking paid through an order is left to the order (no second message)', async () => {
    const { bookings, customerFlows } = setup({ booking: { product_id: 9, customer_id: 4, order_id: 40 } });
    await bookings.onBookingConfirmed({ store_id: 7, booking_id: 3 });
    expect(customerFlows.send).not.toHaveBeenCalled();
  });

  it('never throws into the emitter', async () => {
    const { orders, bookings, customerFlows } = setup();
    customerFlows.send.mockRejectedValue(new Error('boom'));
    await expect(orders.onOrderCreated({ store_id: 7, order_id: 40 })).resolves.toBeUndefined();
    await expect(bookings.onBookingConfirmed({ store_id: 7, booking_id: 3 })).resolves.toBeUndefined();
  });
});
