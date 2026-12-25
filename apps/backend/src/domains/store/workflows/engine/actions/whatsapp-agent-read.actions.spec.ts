import { WorkflowWhatsappAgentReadActions } from './whatsapp-agent-read.actions';
import { WorkflowActionContext, WorkflowActionInputError } from './workflow-action.types';

const STORE = 3;

function setup() {
  const prisma = {
    store_settings: {
      findFirst: jest.fn(async () => ({ settings: {}, stores: { timezone: 'America/Bogota' } })),
    },
    orders: {
      findMany: jest.fn(async () => [
        {
          order_number: 'ORD-1',
          created_at: new Date('2026-12-14T03:00:00Z'),
          state: 'processing',
          grand_total: '150000.00',
          remaining_balance: '50000.00',
          currency: 'COP',
        },
        {
          order_number: 'ORD-0',
          created_at: new Date('2026-12-01T15:00:00Z'),
          state: 'cancelled',
          grand_total: '10000',
          remaining_balance: '10000',
          currency: 'COP',
        },
      ]),
    },
    bookings: {
      findMany: jest
        .fn()
        .mockResolvedValueOnce([
          {
            booking_number: 'B-2',
            date: new Date('2026-12-20T00:00:00Z'),
            start_time: '10:00',
            status: 'confirmed',
            product: { name: 'Corte' },
          },
        ])
        .mockResolvedValueOnce([
          {
            booking_number: 'B-1',
            date: new Date('2026-12-01T00:00:00Z'),
            start_time: '09:00',
            status: 'completed',
            product: null,
          },
        ]),
    },
    accounts_receivable: {
      findMany: jest.fn(async () => [
        {
          id: 9,
          document_number: 'FV-9',
          due_date: new Date('2026-12-30T00:00:00Z'),
          balance: '75000.50',
          currency: 'COP',
        },
      ]),
      aggregate: jest.fn(async () => ({ _sum: { balance: '75000.50' } })),
    },
  };
  const catalog = {
    getProducts: jest.fn(async () => ({
      data: [
        {
          id: 1,
          name: 'Camisa',
          product_type: 'physical',
          final_price: '59900',
          is_available: false,
          variants: [{ id: 5, name: 'M', final_price: '59900', is_available: true }],
        },
      ],
    })),
  };
  const actions = new WorkflowWhatsappAgentReadActions(prisma as any, catalog as any);
  const asPublisher = jest.fn(async (fn: () => Promise<unknown>) => fn());
  const ctx = (map: Record<string, unknown>): WorkflowActionContext =>
    ({
      instance: { store_id: STORE },
      map,
      actingUserId: 1,
      permissions: [],
      asPublisher,
    }) as unknown as WorkflowActionContext;
  return { actions, prisma, catalog, ctx, asPublisher };
}

describe('WorkflowWhatsappAgentReadActions', () => {
  it('searches the published catalog with the query and a bounded limit', async () => {
    const { actions, catalog, ctx, asPublisher } = setup();
    const res = await actions.handlers['vendix.catalog.search_products']!(
      ctx({ query: 'camisa', limit: '99' }),
    );
    expect(asPublisher).toHaveBeenCalled();
    expect(catalog.getProducts).toHaveBeenCalledWith(
      expect.objectContaining({ search: 'camisa', limit: 10, page: 1 }),
    );
    expect(res).toEqual({
      record_id: null,
      data: {
        products: [
          {
            id: 1,
            name: 'Camisa',
            type: 'product',
            price: 59900,
            available: false,
            variants: [{ id: 5, name: 'M', price: 59900, available: true }],
          },
        ],
      },
    });
  });

  it('uses the default limit of 6 when none is given', async () => {
    const { actions, catalog, ctx } = setup();
    await actions.handlers['vendix.catalog.search_products']!(ctx({ query: 'camisa' }));
    expect(catalog.getProducts).toHaveBeenCalledWith(expect.objectContaining({ limit: 6 }));
  });

  it('lists orders of that customer in that store with the pending amount', async () => {
    const { actions, prisma, ctx } = setup();
    const res = await actions.handlers['vendix.customer.orders_status']!(
      ctx({ customer_id: '42', order_number: 'ORD-1' }),
    );
    const where = (prisma.orders.findMany.mock.calls as any[][])[0][0].where;
    expect(where).toMatchObject({ store_id: STORE, customer_id: 42, order_number: 'ORD-1' });
    expect(res.data).toEqual({
      orders: [
        {
          order_number: 'ORD-1',
          date: '2026-12-13',
          state: 'processing',
          total: 150000,
          pending_amount: 50000,
          currency: 'COP',
        },
        {
          order_number: 'ORD-0',
          date: '2026-12-01',
          state: 'cancelled',
          total: 10000,
          pending_amount: 0,
          currency: 'COP',
        },
      ],
    });
  });

  it('lists upcoming and past bookings of that customer in that store', async () => {
    const { actions, prisma, ctx } = setup();
    const res = await actions.handlers['vendix.customer.bookings_status']!(ctx({ customer_id: 42 }));
    const calls = prisma.bookings.findMany.mock.calls as any[][];
    expect(calls[0][0].where).toMatchObject({ store_id: STORE, customer_id: 42 });
    expect(calls[0][0].take).toBe(5);
    expect(calls[1][0].where).toMatchObject({ store_id: STORE, customer_id: 42 });
    expect(calls[1][0].take).toBe(3);
    expect(res.data).toEqual({
      upcoming: [
        { booking_number: 'B-2', date: '2026-12-20', start_time: '10:00', service: 'Corte', status: 'confirmed' },
      ],
      past: [
        { booking_number: 'B-1', date: '2026-12-01', start_time: '09:00', service: null, status: 'completed' },
      ],
    });
  });

  it('returns the total pending and the open receivables of that customer in that store', async () => {
    const { actions, prisma, ctx } = setup();
    const res = await actions.handlers['vendix.customer.balance']!(ctx({ customer_id: 42 }));
    const args = (prisma.accounts_receivable.findMany.mock.calls as any[][])[0][0];
    expect(args.where).toMatchObject({ store_id: STORE, customer_id: 42 });
    expect(args.take).toBe(10);
    expect(res.data).toEqual({
      total_pending: 75000.5,
      receivables: [{ reference: 'FV-9', due_date: '2026-12-30', pending_amount: 75000.5, currency: 'COP' }],
    });
  });

  it.each([
    'vendix.customer.orders_status',
    'vendix.customer.bookings_status',
    'vendix.customer.balance',
  ] as const)('%s rejects an invalid customer_id without querying', async (name) => {
    const { actions, prisma, ctx } = setup();
    for (const bad of ['abc', '-3', '0', '']) {
      await expect(actions.handlers[name]!(ctx({ customer_id: bad }))).rejects.toBeInstanceOf(
        WorkflowActionInputError,
      );
    }
    expect(prisma.orders.findMany).not.toHaveBeenCalled();
    expect(prisma.bookings.findMany).not.toHaveBeenCalled();
    expect(prisma.accounts_receivable.findMany).not.toHaveBeenCalled();
  });
});
