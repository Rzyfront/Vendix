import { RequestContextService } from '../../../../common/context/request-context.service';
import { UnpostedDocumentsService } from './unposted-documents.service';

/**
 * FQ6 · RQ6.8: documents of the period without an accounting entry, counted
 * on the fly by anti-join against accounting_entries (source_type, source_id).
 */
describe('UnpostedDocumentsService · FQ6', () => {
  const ctx = {
    user_id: 9,
    organization_id: 1,
    store_id: 2,
    is_owner: false,
    is_super_admin: false,
  };
  const range = {
    from: new Date('2027-02-01T00:00:00.000Z'),
    to: new Date('2027-02-28T00:00:00.000Z'),
  };

  const build = (opts: { auto_accounting: boolean; entries: Array<{ source_type: string; source_id: number }> }) => {
    const prisma: any = {
      orders: {
        findMany: jest.fn().mockResolvedValue([
          // Recognized through its invoice.
          { id: 1, order_number: 'POS-1', created_at: new Date('2027-02-02'), grand_total: 100, invoices: [{ id: 11 }], payments: [{ id: 21 }] },
          // Recognized through its payment.
          { id: 2, order_number: 'POS-2', created_at: new Date('2027-02-03'), grand_total: 200, invoices: [], payments: [{ id: 22 }] },
          // No entry at all.
          { id: 3, order_number: 'POS-3', created_at: new Date('2027-02-04'), grand_total: 300, invoices: [], payments: [{ id: 23 }] },
        ]),
      },
      purchase_orders: {
        findMany: jest.fn().mockResolvedValue([
          { order_number: 'OC-1', total_amount: 500, receptions: [{ id: 31, received_at: new Date('2027-02-05') }, { id: 32, received_at: new Date('2027-02-06') }] },
        ]),
      },
      order_events: { findMany: jest.fn().mockResolvedValue([]) },
      payments: {
        findMany: jest.fn().mockResolvedValue([
          { id: 21, amount: 100, paid_at: new Date('2027-02-02'), created_at: null, order: { order_number: 'POS-1' } },
          { id: 22, amount: 200, paid_at: new Date('2027-02-03'), created_at: null, order: { order_number: 'POS-2' } },
          { id: 23, amount: 300, paid_at: new Date('2027-02-04'), created_at: null, order: { order_number: 'POS-3' } },
        ]),
      },
      accounting_entries: {
        findMany: jest.fn(async ({ where }: any) =>
          opts.entries.filter((e) =>
            where.OR.some((w: any) => w.source_type.in.includes(e.source_type) && w.source_id.in.includes(e.source_id)),
          ),
        ),
      },
    };
    const gate: any = { isEnabled: jest.fn().mockResolvedValue(opts.auto_accounting) };
    return { prisma, gate, service: new UnpostedDocumentsService(prisma, gate) };
  };

  it('plan without automatic accounting: counts every document and uses the contract wording', async () => {
    const { service, gate } = build({ auto_accounting: false, entries: [] });

    const summary = await RequestContextService.run(ctx, () => service.summarize(range));

    expect(gate.isEnabled).toHaveBeenCalledWith('auto_accounting', 2);
    expect(summary).toEqual({
      auto_accounting_enabled: false,
      sales: 3,
      purchases: 2,
      payments: 3,
      total: 8,
      message:
        'Este reporte solo incluye asientos manuales. En este periodo hay 3 ventas, 2 compras y 3 pagos sin contabilizar',
    });
  });

  it('a sale counts only when none of its documents has an entry', async () => {
    const { service } = build({
      auto_accounting: true,
      entries: [
        { source_type: 'invoice.validated', source_id: 11 },
        { source_type: 'payment.received', source_id: 22 },
        { source_type: 'purchase_order.received', source_id: 31 },
        { source_type: 'payment.received', source_id: 21 },
      ],
    });

    const summary = await RequestContextService.run(ctx, () => service.summarize(range));

    expect(summary).toEqual(
      expect.objectContaining({
        auto_accounting_enabled: true,
        sales: 1,
        purchases: 1,
        payments: 1,
        total: 3,
        message: 'En este periodo hay 1 ventas, 1 compras y 1 pagos sin contabilizar',
      }),
    );
    const list = await RequestContextService.run(ctx, () => service.list({ ...range, type: 'sales' }));
    expect(list).toEqual([
      expect.objectContaining({ type: 'sales', document_label: 'Venta', number: 'POS-3', amount: 300 }),
    ]);
  });

  it('a credit sale or a hotel folio sale is recognized through its order', async () => {
    const { service } = build({
      auto_accounting: true,
      entries: [
        { source_type: 'credit_sale.created', source_id: 2 },
        { source_type: 'lodging.folio_sale', source_id: 3 },
        { source_type: 'invoice.validated', source_id: 11 },
      ],
    });

    const summary = await RequestContextService.run(ctx, () => service.summarize(range));

    expect(summary.sales).toBe(0);
  });

  it('everything posted: no notice', async () => {
    const { service } = build({
      auto_accounting: true,
      entries: [
        { source_type: 'order.completed', source_id: 1 },
        { source_type: 'order.completed', source_id: 2 },
        { source_type: 'order.completed', source_id: 3 },
        { source_type: 'purchase_order.received', source_id: 31 },
        { source_type: 'purchase_order.received', source_id: 32 },
        { source_type: 'payment.received', source_id: 21 },
        { source_type: 'payment.received', source_id: 22 },
        { source_type: 'payment.received', source_id: 23 },
      ],
    });

    const summary = await RequestContextService.run(ctx, () => service.summarize(range));

    expect(summary.total).toBe(0);
    expect(summary.message).toBeNull();
  });

  it('the last day of the period is included whole (exclusive next midnight)', async () => {
    const { service, prisma } = build({ auto_accounting: true, entries: [] });

    await RequestContextService.run(ctx, () => service.summarize(range));

    expect(prisma.orders.findMany.mock.calls[0][0].where.created_at).toEqual({
      gte: new Date('2027-02-01T00:00:00.000Z'),
      lt: new Date('2027-03-01T00:00:00.000Z'),
    });
  });

  /**
   * QUI-1311 — Como contador, quiero que «Sin contabilizar» muestre la venta
   * nueva de una orden que se devolvió y se volvió a usar cuando su asiento
   * falla, para no darla por contabilizada con los asientos de la anterior.
   */
  describe('orden que se volvió a usar (QUI-1311)', () => {
    const at = (day: number) => new Date(Date.UTC(2027, 1, day));
    const posted = (...entries: Array<[string, number]>) =>
      entries.map(([source_type, source_id]) => ({ source_type, source_id }));
    /** Venta 1 cobrada el día 2 y devuelta; se reabre el día 5; venta 2 desde ahí. */
    const reused = async (entries: Array<[string, number]>, payment: Record<string, any>) => {
      const { service, prisma } = build({ auto_accounting: true, entries: posted(...entries) });
      prisma.orders.findMany.mockResolvedValue([
        {
          id: 4, order_number: 'POS-4', created_at: at(2), grand_total: 80000,
          invoices: [{ id: 41, created_at: at(3) }],
          payments: [
            { id: 51, state: 'cancelled', paid_at: at(2), created_at: at(2) },
            { id: 52, state: 'succeeded', paid_at: at(6), created_at: at(6), ...payment },
          ],
        },
      ]);
      prisma.order_events.findMany.mockResolvedValue([{ id: 9001, order_id: 4, created_at: at(5) }]);
      return RequestContextService.run(ctx, () => service.list({ ...range, type: 'sales' }));
    };
    const previous: Array<[string, number]> = [
      ['order.completed', 4],
      ['payment.received', 51],
      ['invoice.validated', 41],
    ];

    it('los asientos de la venta anterior no la dan por contabilizada', async () => {
      expect(await reused(previous, {})).toEqual([
        expect.objectContaining({ number: 'POS-4', amount: 80000 }),
      ]);
    });

    it('el pago pendiente desde antes y confirmado después cuenta para la venta nueva', async () => {
      const confirmed_later = { created_at: at(2) };
      expect(await reused(previous, confirmed_later)).toHaveLength(1);
      expect(await reused([...previous, ['payment.received', 52]], confirmed_later)).toEqual([]);
    });

    it('el costo de la venta nueva se reconoce por el evento que la abrió', async () => {
      expect(await reused([...previous, ['order.reopened_sale', 9001]], {})).toEqual([]);
      expect(await reused([...previous, ['order.reopened_sale', 4]], {})).toHaveLength(1);
    });
  });
});
