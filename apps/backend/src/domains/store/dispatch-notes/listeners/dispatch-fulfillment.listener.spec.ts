import { DispatchFulfillmentListener } from './dispatch-fulfillment.listener';

/**
 * QUI-1127 fase 2 — a $0 replacement annexed to the original order (default
 * destination) shows in the order detail but never moves its fulfillment.
 */
describe('DispatchFulfillmentListener — reposición anexada a la orden original', () => {
  const event = { dispatch_note_id: 950, order_id: 7777, store_id: 100 } as any;

  const build = (annexed: boolean) => {
    const prisma: any = {
      dispatch_notes: { count: jest.fn().mockResolvedValue(annexed ? 1 : 0) },
      $queryRawUnsafe: jest.fn().mockResolvedValue([]),
      orders: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const listener = new DispatchFulfillmentListener(prisma);
    const recompute = jest
      .spyOn(listener, 'recomputeOrderFulfillment')
      .mockResolvedValue(undefined);
    return { listener, prisma, recompute };
  };

  it('la reposición anexada no recalcula el cumplimiento de la orden', async () => {
    const { listener, recompute } = build(true);
    await listener.handleFulfillmentChange(event);
    expect(recompute).not.toHaveBeenCalled();
  });

  it('cualquier otra remisión de la orden lo recalcula como antes', async () => {
    const { listener, recompute } = build(false);
    await listener.handleFulfillmentChange(event);
    expect(recompute).toHaveBeenCalledWith(7777, 100);
  });

  it('el recálculo excluye las reposiciones anexadas de lo despachado', async () => {
    const { listener, prisma, recompute } = build(false);
    recompute.mockRestore();
    await listener.recomputeOrderFulfillment(7777, 100);
    const dispatchedSql = prisma.$queryRawUnsafe.mock.calls[1][0] as string;
    expect(dispatchedSql).toContain("dn.reason IS NOT DISTINCT FROM 'replacement_shipment'");
    expect(dispatchedSql).toContain("r.subtype = 'customer_return'");
    expect(dispatchedSql).toContain('li.sales_order_item_id IS NOT NULL');
  });
});
