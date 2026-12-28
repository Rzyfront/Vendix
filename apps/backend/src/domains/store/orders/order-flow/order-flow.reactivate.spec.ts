import { OrderFlowService } from './order-flow.service';
import { RequestContextService } from '@common/context/request-context.service';
import { SellableStockAllocator } from '../../inventory/shared/services/sellable-stock-allocator.service';

/**
 * Reactivar una orden cancelada re-reserva su stock y la devuelve a su
 * estado previo. La reserva y la escritura del estado deben ser UNA sola
 * transacción: antes, `updateOrderState` abría otra transacción en otra
 * conexión del pool mientras la de afuera seguía abierta (no atómica y, bajo
 * carga, la de afuera vencía esperando). El evento `order.status_changed`
 * sale solo después del commit.
 */
describe('OrderFlowService.reactivateOrder — una sola transacción', () => {
  const ORDER_ID = 300;

  const build = (opts: { available?: number; levels?: Array<{ location_id: number; quantity_available: number }>; allowOversell?: boolean; serialized?: boolean; items?: any[]; productionOrders?: any[] } = {}) => {
    const events: string[] = [];
    let committed = false;
    const cancelledOrder = {
      id: ORDER_ID,
      store_id: 4,
      state: 'cancelled',
      internal_notes: JSON.stringify({ _flow_metadata: { previous_state: 'processing' } }),
      order_items: opts.items ?? [
        {
          id: 1,
          product_id: 50,
          product_variant_id: null,
          quantity: 2,
          products: { id: 50, name: 'Pollo', track_inventory: true, product_type: 'physical', requires_serial_numbers: opts.serialized ?? false },
        },
      ],
    };
    const tx: any = {
      orders: {
        findFirst: jest.fn().mockResolvedValue(cancelledOrder),
        findUnique: jest.fn().mockResolvedValue({
          ...cancelledOrder,
          order_number: 'ORD-300',
          stores: { organization_id: 1 },
          payments: [],
        }),
        update: jest.fn(async () => {
          events.push('state_write');
          return { id: ORDER_ID, store_id: 4, state: 'processing', grand_total: 0 };
        }),
      },
      stock_levels: {
        findMany: jest.fn().mockResolvedValue(
          opts.levels ?? [{ location_id: 7, quantity_available: opts.available ?? 10 }],
        ),
      },
      store_settings: { findFirst: jest.fn().mockResolvedValue(null) },
      production_orders: { findMany: jest.fn().mockResolvedValue(opts.productionOrders ?? []) },
      $queryRaw: jest.fn(async () => {
        events.push('lock');
        return [{ id: ORDER_ID, state: 'cancelled' }];
      }),
      workflow_definitions: { findFirst: jest.fn().mockResolvedValue(null) },
      // QUI-1063 — sin folio de hotelería la orden se reactiva como siempre.
      lodging_folios: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const prisma: any = {
      $transaction: jest.fn(async (cb: any) => {
        const result = await cb(tx);
        committed = true;
        events.push('commit');
        return result;
      }),
      orders: { findUnique: jest.fn() },
    };
    const emitter = {
      emit: jest.fn((name: string) => {
        events.push(`${name}${committed ? '' : ' (before commit)'}`);
      }),
    };
    const stock = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(7),
      reserveStock: jest.fn(async () => {
        events.push('reserve');
      }),
    };
    const service = new OrderFlowService(
      prisma, emitter as any, {} as any, {} as any, {} as any,
      stock as any, {} as any, {} as any, {} as any,
    );
    (service as any).sellableStockAllocator = new SellableStockAllocator(prisma);
    (service as any).stockValidator = {
      resolveInventoryPolicy: jest.fn().mockResolvedValue({
        allowOversell: opts.allowOversell ?? false,
        allowIngredientOveruse: true,
      }),
    };
    jest.spyOn(RequestContextService, 'getUserId').mockReturnValue(9 as never);
    return { service, prisma, tx, emitter, stock, events };
  };

  afterEach(() => jest.restoreAllMocks());

  it('re-reserva y escribe el estado en la MISMA tx, con presupuesto explícito', async () => {
    const { service, prisma, tx, stock } = build();

    const result = await service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any);

    expect(result).toMatchObject({ id: ORDER_ID, state: 'processing' });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledWith(
      expect.any(Function), { timeout: 20_000, maxWait: 5_000 },
    );
    expect(stock.reserveStock).toHaveBeenCalledWith(
      50, undefined, 7, 2, 'order', ORDER_ID, 9, false, tx, undefined, false, undefined, false,
    );
    expect(tx.orders.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: ORDER_ID },
        data: expect.objectContaining({ state: 'processing' }),
      }),
    );
    // Las lecturas del estado previo tampoco salen de la tx.
    expect(prisma.orders.findUnique).not.toHaveBeenCalled();
  });

  it.each([true, false])('QUI-1406: si al cancelar se liberó el cupón (%s), reactivar lo vuelve a gastar', async (released) => {
    const { service, tx } = build();
    const order = await tx.orders.findFirst();
    tx.orders.findFirst.mockResolvedValue({
      ...order,
      customer_id: 9,
      internal_notes: JSON.stringify({
        _flow_metadata: { previous_state: 'pending_payment', ...(released ? { coupon_use_released: true } : {}) },
      }),
    });
    tx.coupon_uses = { findMany: jest.fn().mockResolvedValue([{ coupon_id: 5 }]), updateMany: jest.fn() };
    tx.coupons = { updateMany: jest.fn() };

    await service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any);

    expect(tx.coupons.updateMany).toHaveBeenCalledTimes(released ? 1 : 0);
    if (!released) return;
    expect(tx.coupon_uses.updateMany).toHaveBeenCalledWith({ where: { order_id: ORDER_ID }, data: { customer_id: 9 } });
    const { data } = tx.orders.update.mock.calls[0][0];
    expect(JSON.parse(data.internal_notes)._flow_metadata.coupon_use_released).toBe(false);
  });

  it('QUI-1406: mientras se le pide a Addi cancelar la compra, no se reactiva ni aparta stock', async () => {
    const { service, tx, stock } = build();
    const order = await tx.orders.findFirst();
    tx.orders.findFirst.mockResolvedValue({
      ...order, payments: [{ gateway_response: { late_return: { status: 'asking' } } }],
    });

    await expect(service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any)).rejects.toMatchObject({
      errorCode: 'PAY_ADDI_RETURNING_001',
    });
    expect(stock.reserveStock).not.toHaveBeenCalled();
    expect(tx.orders.update).not.toHaveBeenCalled();
  });

  it.each(['returned', 'rejected', 'unconfirmed'])('QUI-1406: cuando Addi ya respondió (%s), sí se reactiva', async (status) => {
    const { service, tx } = build();
    const order = await tx.orders.findFirst();
    tx.orders.findFirst.mockResolvedValue({
      ...order, payments: [{ gateway_response: { late_return: { status } } }],
    });

    await expect(service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any)).resolves.toMatchObject({
      state: 'processing',
    });
  });

  it('QUI-1311) una línea ya cancelada no vuelve a apartar stock', async () => {
    const { service, tx, stock } = build();
    const order = await tx.orders.findFirst();
    tx.orders.findFirst.mockResolvedValue({
      ...order,
      order_items: order.order_items.map((item: any) => ({ ...item, cancelled_at: new Date() })),
    });

    await service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any);

    expect(stock.reserveStock).not.toHaveBeenCalled();
    expect(tx.orders.update).toHaveBeenCalled();
  });

  it('order.status_changed se emite después del commit, nunca dentro de la tx', async () => {
    const { service, events } = build();

    await service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any);

    expect(events).toEqual(['lock', 'lock', 'reserve', 'state_write', 'commit', 'order.status_changed']);
  });

  it('QUI-1361: reactivar una venta a crédito la devuelve a contabilidad, después del commit', async () => {
    const { service, tx, emitter, events } = build();
    jest.spyOn(RequestContextService, 'getOrganizationId').mockReturnValue(1 as never);
    tx.orders.update.mockResolvedValue({
      id: ORDER_ID, store_id: 4, state: 'processing', grand_total: 0, order_number: 'ORD-300', payment_form: '2',
    });

    await service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any);

    expect(events.at(-1)).toBe('credit_sale.reactivated');
    expect(emitter.emit).toHaveBeenCalledWith('credit_sale.reactivated', {
      order_id: ORDER_ID, order_number: 'ORD-300', organization_id: 1, store_id: 4, user_id: 9,
    });
  });

  it('sin stock suficiente rechaza con ORD_VALIDATE_001 y no escribe el estado (sin cambios)', async () => {
    const { service, tx, emitter, stock } = build({ available: 1 });

    await expect(
      service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any),
    ).rejects.toMatchObject({ errorCode: 'ORD_VALIDATE_001' });

    expect(stock.reserveStock).not.toHaveBeenCalled();
    expect(tx.orders.update).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  // QUI-1365 — reactivar respeta «Permitir sobreventa», igual que vender.
  it('sin existencias y con sobreventa activa reactiva y reserva en negativo', async () => {
    const { service, tx, stock } = build({ available: -3, allowOversell: true });

    // El faltante aceptado no es silencioso: vuelve en la respuesta.
    await expect(
      service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any),
    ).resolves.toMatchObject({
      state: 'processing',
      stock_warnings: [
        { product_id: 50, product_name: 'Pollo', kind: 'product', requested: 2, available: 0 },
      ],
    });

    expect(stock.reserveStock).toHaveBeenCalledWith(
      50, undefined, 7, 2, 'order', ORDER_ID, 9, false, tx, undefined, false, undefined, true,
    );
  });

  it('con existencias no devuelve avisos', async () => {
    const { service } = build({ allowOversell: true });
    const result = await service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any);
    expect(result).not.toHaveProperty('stock_warnings');
  });

  // QUI-1365 — reserva lo mismo que la entrega va a descontar.
  it('reserva las unidades reales del bulto y salta líneas canceladas, entregadas y de producción sin terminar', async () => {
    const line = (product_id: number, extra: object = {}) => ({
      id: product_id, product_id, product_variant_id: null, quantity: 1,
      products: { id: product_id, name: `P${product_id}`, track_inventory: true, product_type: 'physical' },
      ...extra,
    });
    const { service, stock } = build({
      available: 100,
      items: [
        line(1, { stock_units_consumed: 50 }),
        line(2, { cancelled_at: new Date() }),
        line(3, { inventory_committed: true }),
        line(4, { fulfillment_destination: 'production' }),
        line(5, { fulfillment_destination: 'production' }),
      ],
      productionOrders: [
        { product_id: 5, product_variant_id: null, status: 'completed' },
      ],
    });

    await service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any);

    const reserved = (stock.reserveStock.mock.calls as any[][]).map((c) => [c[0], c[3]]);
    expect(reserved).toEqual([[1, 50], [5, 1]]);
  });

  it('reparte entre bodegas igual que la venta antes de dar algo por faltante', async () => {
    const { service, stock } = build({
      allowOversell: false,
      levels: [
        { location_id: 7, quantity_available: 1 },
        { location_id: 8, quantity_available: 1 },
      ],
    });

    await service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any);

    expect((stock.reserveStock.mock.calls as any[][]).map((c) => [c[2], c[3]])).toEqual([[7, 1], [8, 1]]);
  });

  // El dueño repone lo que dice el mensaje: tiene que ser el total del pedido.
  it.each([
    { quantities: [5, 5], required: 10 },
    // La primera línea sí cabía: el total la incluye y el disponible es el real.
    { quantities: [2, 5], required: 7 },
    { quantities: [5, 2], required: 7 },
  ])('el rechazo nombra una vez el producto con el total de sus líneas ($quantities)', async ({ quantities, required }) => {
    const { service, tx, stock } = build({
      items: quantities.map((quantity, index) => ({
        id: index + 1, product_id: 50, product_variant_id: null, quantity,
        products: { id: 50, name: 'Pollo', track_inventory: true, product_type: 'physical' },
      })),
    });
    let left = 3;
    tx.stock_levels.findMany.mockImplementation(async () => [{ location_id: 7, quantity_available: left }]);
    stock.reserveStock.mockImplementation(async (...args: any[]) => { left -= args[3]; });

    const error: any = await service
      .reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any)
      .catch((e: unknown) => e);

    expect(error.message).toBe(
      `No se puede reactivar el pedido: faltan unidades de Pollo (necesita ${required}, hay 3).`,
    );
    expect(tx.orders.update).not.toHaveBeenCalled();
  });

  it('un producto con serial sigue exigiendo unidades aunque haya sobreventa', async () => {
    const { service, stock } = build({ available: 0, allowOversell: true, serialized: true });

    await expect(
      service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any),
    ).rejects.toMatchObject({
      errorCode: 'ORD_VALIDATE_001',
      message: 'No se puede reactivar el pedido: faltan unidades de Pollo (necesita 2, hay 0).',
    });
    expect(stock.reserveStock).not.toHaveBeenCalled();
  });

  // QUI-1063 — la orden de una reserva de hotel no se reactiva desde Órdenes:
  // su ciclo lo manda la reserva. Antes quedaba reactivable y las desincronizaba.
  it('rechaza con ORD_RESERVATION_LOCKED_001 la orden de una reserva y no escribe', async () => {
    const { service, tx, emitter, stock } = build();
    tx.lodging_folios.findFirst.mockResolvedValue({ reservation_id: 77 });

    await expect(
      service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any),
    ).rejects.toMatchObject({ errorCode: 'ORD_RESERVATION_LOCKED_001' });

    // El mensaje es el devMessage en español (no un detail en inglés que lo
    // pise) y la reserva viaja como dato estructurado.
    const error: any = await service
      .reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any)
      .catch((e: unknown) => e);
    expect(error.getResponse()).toEqual({
      error_code: 'ORD_RESERVATION_LOCKED_001',
      message:
        'Esta orden pertenece a una reserva de hotel: se gestiona desde la reserva, no se reactiva aquí',
      details: { reservation_id: 77 },
    });

    expect(tx.lodging_folios.findFirst).toHaveBeenCalledWith({
      where: { order_id: ORDER_ID, store_id: 4 },
      select: { reservation_id: true },
    });
    expect(stock.reserveStock).not.toHaveBeenCalled();
    expect(tx.orders.update).not.toHaveBeenCalled();
    expect(emitter.emit).not.toHaveBeenCalled();
  });

  // QUI-1015 — una cancelación que retuvo parte del anticipo dejó una orden
  // `GR-<id>` cobrada y facturada. Reactivar el pedido sin reversarla cobraría
  // al cliente la reserva y el pedido a la vez.
  it('rechaza con SCHED_RETENTION_REACTIVATE_BLOCKED si la cancelación retuvo anticipo y la GR sigue viva', async () => {
    const { service, tx, stock } = build();
    const retainedNotes = JSON.stringify({
      _flow_metadata: { previous_state: 'processing', retention: { amount: 30000, fee_order_id: 500, fee_order_number: 'GR-300' } },
    });
    tx.orders.findFirst.mockImplementation(async (args: any) =>
      args?.where?.id === 500
        ? { id: 500, state: 'finished' }
        : { ...(await build().tx.orders.findFirst()), internal_notes: retainedNotes },
    );

    const error: any = await service
      .reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any)
      .catch((e: unknown) => e);
    expect(error.getResponse()).toMatchObject({
      error_code: 'SCHED_RETENTION_REACTIVATE_BLOCKED',
      details: { fee_order_id: 500, fee_order_number: 'GR-300' },
    });
    expect(stock.reserveStock).not.toHaveBeenCalled();
    expect(tx.orders.update).not.toHaveBeenCalled();
  });

  it('reactiva como siempre si la orden GR de la retención ya fue anulada', async () => {
    const { service, tx, stock } = build();
    const retainedNotes = JSON.stringify({
      _flow_metadata: { previous_state: 'processing', retention: { amount: 30000, fee_order_id: 500, fee_order_number: 'GR-300' } },
    });
    tx.orders.findFirst.mockImplementation(async (args: any) =>
      args?.where?.id === 500
        ? { id: 500, state: 'cancelled' }
        : { ...(await build().tx.orders.findFirst()), internal_notes: retainedNotes },
    );

    await expect(service.reactivateOrder(ORDER_ID, { reason: 'cliente volvió' } as any)).resolves.toMatchObject({ state: 'processing' });
    expect(stock.reserveStock).toHaveBeenCalled();
  });
});
