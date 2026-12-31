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
    const emit = jest.fn();
    const listener = new DispatchFulfillmentListener(prisma, { emit } as any);
    const recompute = jest
      .spyOn(listener, 'recomputeOrderFulfillment')
      .mockResolvedValue(undefined);
    return { listener, prisma, recompute, emit };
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
    const { listener, prisma, recompute, emit } = build(false);
    recompute.mockRestore();
    await listener.recomputeOrderFulfillment(7777, 100);
    const dispatchedSql = prisma.$queryRawUnsafe.mock.calls[1][0] as string;
    expect(dispatchedSql).toContain("dn.reason IS NOT DISTINCT FROM 'replacement_shipment'");
    expect(dispatchedSql).toContain("r.subtype = 'customer_return'");
    expect(dispatchedSql).toContain('li.sales_order_item_id IS NOT NULL');
    // QUI-1328 — avisa al listado de órdenes tras guardar el cumplimiento.
    expect(prisma.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('order.dispatch_updated', {
      store_id: 100,
      order_id: 7777,
    });
  });

  it('lo cancelado no cuenta: con lo vivo remitido la orden queda completa', async () => {
    const { listener, prisma, recompute } = build(false);
    recompute.mockRestore();
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([
        { order_item_id: 1, product_id: 5, product_variant_id: null, ordered_qty: 2 },
      ])
      .mockResolvedValueOnce([
        { sales_order_item_id: 1, product_id: 5, product_variant_id: null, qty: 2 },
      ]);
    await listener.recomputeOrderFulfillment(7777, 100);
    expect(prisma.$queryRawUnsafe.mock.calls[0][0]).toContain(
      'oi.cancelled_at IS NULL',
    );
    expect(prisma.orders.updateMany.mock.calls[0][0].data).toEqual({
      dispatch_fulfillment: 'full',
    });
  });

  it('ni lo reembolsado ni un ítem libre cuentan como pendientes de remitir', async () => {
    const { listener, prisma, recompute } = build(false);
    recompute.mockRestore();
    // La 2 se reembolsó completa sin salir; la 3, después de salir.
    prisma.$queryRawUnsafe
      .mockResolvedValueOnce([
        { order_item_id: 1, product_id: 5, product_variant_id: null, ordered_qty: 2 },
        { order_item_id: 2, product_id: 6, product_variant_id: null, ordered_qty: 0 },
        { order_item_id: 3, product_id: 7, product_variant_id: null, ordered_qty: 0 },
      ])
      .mockResolvedValueOnce([
        { sales_order_item_id: 1, product_id: 5, product_variant_id: null, qty: 2 },
        { sales_order_item_id: 3, product_id: 7, product_variant_id: null, qty: 1 },
      ]);
    await listener.recomputeOrderFulfillment(7777, 100);
    const linesSql = prisma.$queryRawUnsafe.mock.calls[0][0] as string;
    expect(linesSql).toContain('oi.quantity - COALESCE(oi.refunded_qty, 0)');
    expect(linesSql).toContain('oi.product_id IS NOT NULL');
    expect(prisma.orders.updateMany.mock.calls[0][0].data).toEqual({
      dispatch_fulfillment: 'full',
    });
  });
});
