import { DispatchNotesService } from './dispatch-notes.service';

/** Release #1900, P1-1 — the remisión says what is still to be charged by datáfono. */
describe('DispatchNotesService — por cobrar con datáfono', () => {
  const note = (overrides: Record<string, unknown> = {}) => ({
    id: 5,
    order_id: 40,
    direction: 'outbound',
    status: 'confirmed',
    customer_name: 'Ana',
    grand_total: 120000,
    sales_order_id: null,
    order: { remaining_balance: 0, payment_form: '1', payments: [] },
    ...overrides,
  });
  const order = (state: string) => ({
    id: 40,
    state: 'shipped',
    grand_total: 120000,
    remaining_balance: 0,
    payments: [
      {
        state,
        amount: 120000,
        store_payment_method: { system_payment_method: { type: 'voucher' } },
      },
    ],
  });

  const build = (row: any, order_row: any) => {
    const prisma: any = {
      dispatch_notes: {
        findFirst: jest.fn().mockResolvedValue(row),
        findMany: jest.fn().mockResolvedValue([row]),
        count: jest.fn().mockResolvedValue(1),
      },
      orders: { findMany: jest.fn().mockResolvedValue([order_row]) },
    };
    const service = new (DispatchNotesService as any)(prisma) as DispatchNotesService;
    return { prisma, service };
  };

  it.each([
    ['pending', 120000],
    ['succeeded', 0],
  ])('pago %s → card_due_amount %d en detalle y en lista', async (state, due) => {
    const { service } = build(note(), order(state));
    const detail: any = await service.findOne(5);
    const list: any = await service.findAll({} as any);
    expect(detail.card_due_amount).toBe(due);
    expect(list.data[0].card_due_amount).toBe(due);
    expect(detail.pending_collection_amount).toBe(0);
  });

  it('contra entrega con saldo: no consulta pagos y conserva su cobro', async () => {
    const { service, prisma } = build(
      note({
        status: 'delivered',
        order: { remaining_balance: 120000, payment_form: '1', payments: [] },
      }),
      order('pending'),
    );
    const detail: any = await service.findOne(5);
    expect(prisma.orders.findMany).not.toHaveBeenCalled();
    expect(detail).toMatchObject({ card_due_amount: 0, pending_collection_amount: 120000 });
  });
});
