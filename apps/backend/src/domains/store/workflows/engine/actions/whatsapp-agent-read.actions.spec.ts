import * as catalog from './chat-catalog';
import { evidenceOf } from '../workflow-agent-closing.logic';
import { gateStop } from '../workflow-agent-gate.logic';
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
          payment_form: '1',
          payments: [{ id: 1, state: 'succeeded', amount: '100000.00', withheld_amount: null }],
          refunds: [],
          currency: 'COP',
        },
        {
          order_number: 'ORD-0',
          created_at: new Date('2026-12-01T15:00:00Z'),
          state: 'cancelled',
          grand_total: '10000',
          remaining_balance: '10000',
          payment_form: '1',
          payments: [],
          refunds: [],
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
  const actions = new WorkflowWhatsappAgentReadActions(prisma as any);
  const asPublisher = jest.fn(async (fn: () => Promise<unknown>) => fn());
  const ctx = (map: Record<string, unknown>): WorkflowActionContext =>
    ({
      instance: { store_id: STORE },
      map,
      actingUserId: 1,
      permissions: [],
      asPublisher,
    }) as unknown as WorkflowActionContext;
  return { actions, prisma, ctx, asPublisher };
}

describe('WorkflowWhatsappAgentReadActions', () => {
  it('QUI-1547: searches every active product as the publisher, 15 by default and up to 30', async () => {
    const { actions, prisma, ctx, asPublisher } = setup();
    const search = jest.spyOn(catalog, 'searchChatCatalog').mockResolvedValue({ products: [{ id: 1 }], total: 1, more: 0 });
    const run = actions.handlers['vendix.catalog.search_products']!;
    const res = await run(ctx({ query: 'camisa', limit: '99' }));
    expect(asPublisher).toHaveBeenCalled();
    expect(search).toHaveBeenLastCalledWith(prisma, STORE, 'camisa', 30);
    expect(res).toEqual({ record_id: null, data: { products: [{ id: 1 }], total: 1, more: 0 } });
    await run(ctx({ query: 'camisa' }));
    expect(search).toHaveBeenLastCalledWith(prisma, STORE, 'camisa', 15);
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

  // Review r12 (M2): an order is born with `remaining_balance` 0 while nobody paid it.
  describe.each(['processing', 'pending_payment'])('DINERO · the balance is the one of the order screen · %s', (state) => {
    const order = (over: Record<string, unknown>) => ({
      order_number: 'ORD-9',
      created_at: new Date('2026-12-14T15:00:00Z'),
      state,
      grand_total: '42000.00',
      tip_amount: '0',
      remaining_balance: '0.00',
      payment_form: '1',
      payments: [],
      refunds: [],
      currency: 'COP',
      ...over,
    });
    const paid = { payments: [{ id: 1, state: 'succeeded', amount: '42000.00', withheld_amount: null }] };
    const answers = async (over: Record<string, unknown>) => {
      const { actions, prisma, ctx } = setup();
      prisma.orders.findMany.mockResolvedValue([order(over)] as never);
      const { data } = await actions.handlers['vendix.customer.orders_status']!(ctx({ customer_id: 42 }));
      const { known } = evidenceOf('vendix.customer.orders_status', data);
      const leaves = (text: string) =>
        gateStop(text, { known, created: new Set(), wrote: [], heard: JSON.stringify(data), asked: '¿cuánto debo?', saidBefore: '', today: '2026-12-15' }) === null;
      return { pending: (data as { orders: Array<{ pending_amount: number }> }).orders[0].pending_amount, leaves, select: (prisma.orders.findMany.mock.calls as any[][])[0][0].select };
    };
    const IT_IS_PAID = ['Tu pedido ORD-9 ya está pagado, no debes nada.', 'Tu pedido ya está pagado.', 'Tu pedido ORD-9 no tiene saldo pendiente.'];
    const IT_IS_OWED = ['Debes $42.000 de tu pedido ORD-9.', 'Debes $42.000.', 'Tu pedido ORD-9 está pendiente de pago: $42.000.'];

    it('without payments it owes the total: the AI cannot say it is paid', async () => {
      const { pending, leaves, select } = await answers({});
      expect(pending).toBe(42000);
      expect(select).toMatchObject({ payment_form: true, tip_amount: true, payments: expect.anything(), refunds: expect.anything() });
      expect(IT_IS_PAID.filter(leaves)).toEqual([]);
      expect(IT_IS_OWED.filter((text) => !leaves(text))).toEqual([]);
    });

    it('paid in full, the other way around', async () => {
      const { pending, leaves } = await answers(paid);
      expect(pending).toBe(0);
      expect(IT_IS_OWED.filter(leaves)).toEqual([]);
      expect(IT_IS_PAID.filter((text) => !leaves(text))).toEqual([]);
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
