import { OrderFlowService } from './order-flow.service';

describe('OrderFlowService — cancelOrderItemInTx / recalc (QUI-650)', () => {
  const ORDER_ID = 100;
  const ITEM_ID = 200;

  const build = () => {
    const kds = {
      cancelTicketItemInTx: jest.fn().mockResolvedValue('cancelled'),
      emitTicketCancelledEvent: jest.fn(),
      emitTicketUpdatedEvent: jest.fn(),
    };
    const stock = {
      releaseReservationQuantity: jest.fn().mockResolvedValue(0),
      getDefaultLocationForProduct: jest.fn(),
      updateStock: jest.fn(),
    };
    const service = new OrderFlowService(
      {} as any, {} as any, {} as any, {} as any, {} as any,
      stock as any, {} as any, {} as any, {} as any,
      kds as any,
      undefined, undefined, undefined, undefined, undefined,
      { record: jest.fn() } as any,
    );
    const item = {
      id: ITEM_ID, product_id: 1, product_variant_id: null, quantity: 1,
      stock_units_consumed: null, product_name: 'X', inventory_consumed_at_fire: false,
      products: { product_type: 'physical' }, cancelled_at: null, delivered_at: null,
      kitchen_ticket_items: [],
    };
    const tx: any = {
      order_items: {
        findFirst: jest.fn().mockResolvedValue(item),
        update: jest.fn().mockResolvedValue({}),
      },
      kitchen_ticket_items: { findFirst: jest.fn().mockResolvedValue(null) },
    };
    const order = { id: ORDER_ID, store_id: 4, state: 'processing', payments: [], stores: { organization_id: 1 } };
    const recalc = jest
      .spyOn(service as any, 'recalcOrderTotalsAfterItemCancelInTx')
      .mockResolvedValue(undefined);
    return { service, tx, order, recalc, stock, item };
  };

  it('skipTotalsRecalc=true no recalcula; sin el flag sí', async () => {
    const a = build();
    await a.service.cancelOrderItemInTx(a.tx, {
      order: a.order, orderItemId: ITEM_ID, reason: 'cliente cambió', skipTotalsRecalc: true,
    });
    expect(a.recalc).not.toHaveBeenCalled();
    expect(a.tx.order_items.update).toHaveBeenCalled();

    const b = build();
    const effects = await b.service.cancelOrderItemInTx(b.tx, {
      order: b.order, orderItemId: ITEM_ID, reason: 'cliente cambió',
    });
    expect(b.recalc).toHaveBeenCalledTimes(1);
    expect(effects.alreadyCancelled).toBe(false);
    expect(effects.resolvedType).toBe('before_fire');
  });

  it('QUI-1328: quitar una línea avisa en vivo aunque no tuviera ticket de cocina; si ya estaba cancelada, no', async () => {
    const { service, tx, order } = build();
    const emit = jest.fn();
    (service as any).eventEmitter = { emit };
    const effects = await service.cancelOrderItemInTx(tx, {
      order, orderItemId: ITEM_ID, reason: 'cliente cambió',
    });
    // Dentro de la transacción no se avisa nada.
    expect(emit).not.toHaveBeenCalled();
    expect(effects.cancelledTicketId ?? null).toBeNull();

    await service.runOrderItemCancelEffectsAfterCommit(ORDER_ID, ITEM_ID, 4, effects);
    expect(emit).toHaveBeenCalledWith('order.items_changed', { store_id: 4, order_id: ORDER_ID });

    emit.mockClear();
    await service.runOrderItemCancelEffectsAfterCommit(ORDER_ID, ITEM_ID, 4, {
      ...effects, alreadyCancelled: true,
    });
    expect(emit).not.toHaveBeenCalled();
  });

  it('QUI-1507: en un restaurante, quitar algo que no pasó por cocina revisa su hoja; en otra tienda, no', async () => {
    const paperRequests = async (industries: string[]) => {
      const { service, tx, order } = build();
      const emit = jest.fn();
      (service as any).eventEmitter = { emit };
      const effects = await service.cancelOrderItemInTx(tx, {
        order: { ...order, stores: { ...(order as any).stores, industries } },
        orderItemId: ITEM_ID,
        reason: 'cliente cambió',
      });
      await service.runOrderItemCancelEffectsAfterCommit(ORDER_ID, ITEM_ID, 4, effects);
      return emit.mock.calls.filter(([name]) => name === 'kitchen.print_requested').map(([, request]) => request);
    };
    expect(await paperRequests(['restaurant'])).toEqual([
      { store_id: 4, order_id: ORDER_ID, cancelled_on_paper: true },
    ]);
    expect(await paperRequests(['retail'])).toEqual([]);
  });

  it('línea entregada -> VendixHttpException ITEM_ALREADY_DELIVERED', async () => {
    const a = build();
    a.tx.order_items.findFirst.mockResolvedValue({
      ...(await a.tx.order_items.findFirst()), delivered_at: new Date(),
    });
    await expect(
      a.service.cancelOrderItemInTx(a.tx, { order: a.order, orderItemId: ITEM_ID, reason: 'motivo ok' }),
    ).rejects.toMatchObject({ errorCode: 'ITEM_ALREADY_DELIVERED' });
  });

  it('recalcOrderTotalsFromActiveLinesInTx: discountOverride se persiste y la propina % se re-deriva', async () => {
    const { service } = build();
    const update = jest.fn().mockResolvedValue({});
    const tx: any = {
      order_items: {
        findMany: jest.fn().mockResolvedValue([
          { total_price: 100, order_item_taxes: [{ tax_amount: 19 }] },
        ]),
      },
      orders: { update },
    };
    jest.spyOn(service as any, 'syncPendingCodAmountInTx').mockResolvedValue(undefined);
    jest.spyOn(service as any, 'rederivePercentageTip').mockReturnValue(10);
    await service.recalcOrderTotalsFromActiveLinesInTx(
      tx,
      { discount_amount: 5, shipping_cost: 0, tip_amount: 3, payments: [] },
      ORDER_ID,
      { discountOverride: 20 },
    );
    const data = update.mock.calls[0][0].data;
    expect(Number(data.discount_amount)).toBe(20);
    expect(Number(data.tip_amount)).toBe(10);
    expect(Number(data.grand_total)).toBe(100 + 19 + 10 - 20);

    update.mockClear();
    await service.recalcOrderTotalsFromActiveLinesInTx(
      tx, { discount_amount: 5, shipping_cost: 0, payments: [] }, ORDER_ID,
    );
    const d2 = update.mock.calls[0][0].data;
    expect(d2.discount_amount).toBeUndefined();
    expect(Number(d2.grand_total)).toBe(100 + 19 + 10 - 5);
  });

  it('recalcOrderTotalsFromActiveLinesInTx con keepTip conserva la propina porcentual cobrada (QUI-1293)', async () => {
    const { service } = build();
    const update = jest.fn().mockResolvedValue({});
    const tx: any = {
      // Queda la línea B ($56.500) tras cancelar la A por reembolso.
      order_items: {
        findMany: jest.fn().mockResolvedValue([
          { total_price: 56500, quantity: 1, order_item_taxes: [], tax_amount_item: 0 },
        ]),
      },
      orders: { update },
    };
    jest.spyOn(service as any, 'syncPendingCodAmountInTx').mockResolvedValue(undefined);
    const order = {
      discount_amount: 0, shipping_cost: 0, payments: [],
      tip_type: 'percentage', tip_value: 10, tip_amount: 11300,
    };
    await service.recalcOrderTotalsFromActiveLinesInTx(tx, order, ORDER_ID, { keepTip: true });
    const kept = update.mock.calls[0][0].data;
    expect(kept.tip_amount).toBeUndefined();
    expect(Number(kept.grand_total)).toBe(56500 + 11300);

    // Sin keepTip (cancelación normal de línea) se sigue re-derivando.
    update.mockClear();
    await service.recalcOrderTotalsFromActiveLinesInTx(tx, order, ORDER_ID);
    const rederived = update.mock.calls[0][0].data;
    expect(Number(rederived.tip_amount)).toBe(5650);
    expect(Number(rederived.grand_total)).toBe(56500 + 5650);
  });

  it('recalcOrderTotalsFromActiveLinesInTx: una línea custom sin order_item_taxes aporta tax_amount_item × unidades', async () => {
    const { service } = build();
    const update = jest.fn().mockResolvedValue({});
    const tx: any = {
      order_items: {
        findMany: jest.fn().mockResolvedValue([
          { total_price: 100, quantity: 1, order_item_taxes: [{ tax_amount: 19 }], tax_amount_item: 19 },
          { total_price: 20, quantity: 2, tax_amount_item: 1.5, weight: null, price_unit_quantity: null, order_item_taxes: [] },
        ]),
      },
      orders: { update },
    };
    jest.spyOn(service as any, 'syncPendingCodAmountInTx').mockResolvedValue(undefined);
    await service.recalcOrderTotalsFromActiveLinesInTx(
      tx, { discount_amount: 0, shipping_cost: 0, tip_amount: 0, payments: [] }, ORDER_ID,
    );
    const data = update.mock.calls[0][0].data;
    // 19 (con filas: idéntico a antes) + 1.5 × 2 (custom)
    expect(Number(data.tax_amount)).toBe(22);
    expect(Number(data.grand_total)).toBe(120 + 22);
    // y el select pide los campos de la fórmula canónica
    const select = tx.order_items.findMany.mock.calls[0][0].select;
    expect(select).toMatchObject({ tax_amount_item: true, quantity: true, weight: true, price_unit_quantity: true });
  });

  describe('QUI-1397: cancelar un producto cuando hay dinero devuelto como descuento', () => {
    // Dos productos de $50.000; de los $50.000 pagados se devolvieron $20.000 como
    // descuento, repartidos entre los dos: cada uno vale $40.000 (33.613,45 + 6.386,55).
    const LINE = {
      total_price: 42016.81, discount_amount: 8403.36, quantity: 1,
      order_item_taxes: [{ tax_amount: 6386.55 }],
    };
    const cancelOne = async (order_discount_amount: number | null) => {
      const { service, tx, order, recalc } = build();
      recalc.mockRestore();
      jest.spyOn(service as any, 'syncPendingCodAmountInTx').mockResolvedValue(undefined);
      const update = jest.fn().mockResolvedValue({});
      // La cancelada se lee por id; la que queda, por no estar cancelada.
      tx.order_items.findMany = jest.fn().mockResolvedValue([LINE]);
      tx.orders = { update, findFirst: jest.fn().mockResolvedValue({ discount_amount: 16806.72 }) };
      tx.refunds = {
        findMany: jest.fn().mockResolvedValue([{
          id: 1, payment_id: 9, state: 'completed', amount: 20000, order_discount_amount,
          subtotal_refund: 0, tax_refund: 0, shipping_refund: 0, refund_items: [],
        }]),
      };
      await service.cancelOrderItemInTx(tx, {
        order: {
          ...order, discount_amount: 16806.72, shipping_cost: 0, tip_amount: 0,
          payments: [{ id: 9, state: 'succeeded', amount: 50000, withheld_amount: 0 }],
        },
        orderItemId: ITEM_ID, reason: 'cliente cambió',
      });
      return update.mock.calls[0][0].data;
    };

    it('se lleva su parte: el otro sigue valiendo $40.000 y se deben $10.000', async () => {
      const data = await cancelOne(20000);
      expect(Number(data.discount_amount)).toBe(8403.36);
      expect(Number(data.grand_total)).toBeCloseTo(40000, 2);
      expect(Number(data.remaining_balance)).toBeCloseTo(10000, 2);
    });

    it('sin descuento por devolución, el descuento de la orden no cambia', async () => {
      const data = await cancelOne(null);
      expect(data.discount_amount).toBeUndefined();
      expect(Number(data.grand_total)).toBeCloseTo(48403.36 - 16806.72, 2);
    });
  });

  describe('QUI-1458: cancelar una bebida cuya entrega se deshizo', () => {
    /** `delivered_at` volvió a null, pero la unidad ya salió del inventario. */
    const reopened = (
      events: Array<{ event_type: string; payload: unknown }>,
      closing: Array<{ id: number; event_type: string; payload: unknown }> = [],
    ) => {
      const h = build();
      h.stock.getDefaultLocationForProduct.mockResolvedValue(9);
      h.tx.order_items.findFirst.mockResolvedValue({ ...h.item, quantity: 2, inventory_committed: true });
      h.tx.order_events = { findMany: jest.fn().mockResolvedValue(events) };
      h.tx.inventory_transactions = {
        findMany: jest.fn().mockResolvedValue([
          { id: 1, notes: 'Entrega de item de orden', quantity_change: -2, total_cost: 1200 },
        ]),
      };
      h.tx.orders = {
        findFirst: jest.fn().mockResolvedValue({
          order_events: [...events.map((event, index) => ({ id: index + 1, ...event })), ...closing],
        }),
      };
      h.stock.updateStock.mockResolvedValue({ cost_snapshot: { unit_cost: 900, total_cost: 1800 } });
      return h;
    };
    const cancel = (h: ReturnType<typeof build>, extra: object = {}) =>
      h.service.cancelOrderItemInTx(h.tx, {
        order: h.order, orderItemId: ITEM_ID, reason: 'cliente cambió', ...extra,
      });
    const DELIVERED = [{ event_type: 'item_delivered', payload: { stock_cost: 1200 } }];

    it('devuelve las unidades una vez y no suelta la reserva de otra línea', async () => {
      const h = reopened(DELIVERED);
      await cancel(h);
      expect(h.stock.updateStock).toHaveBeenCalledTimes(1);
      expect(h.stock.updateStock).toHaveBeenCalledWith(
        expect.objectContaining({
          product_id: 1, location_id: 9, quantity_change: 2, movement_type: 'return',
          // QUI-1419 — al costo con el que salió, no al de hoy.
          restores_cost: true, movement_unit_cost: 600,
        }),
        h.tx,
      );
      expect(h.stock.releaseReservationQuantity).not.toHaveBeenCalled();
    });

    it('avisa a Contabilidad solo si la venta ya asentó ese costo', async () => {
      const told = async (h: ReturnType<typeof build>) => {
        const announce = jest.spyOn(h.service as any, 'announceRestockedCost').mockReturnValue(undefined);
        const effects = await cancel(h);
        effects.preparedStockAfterCommit.forEach((run) => run());
        return announce.mock.calls.map(([, lineId, exits]: any[]) => [lineId, exits]);
      };
      // Venta sin cerrar: nada que regresar. Una entrega sin costo guardado nunca se asentó.
      const closed = [{ id: 9, event_type: 'state_changed', payload: null }];
      expect(await told(reopened(DELIVERED))).toEqual([]);
      expect(await told(reopened([{ event_type: 'item_delivered', payload: null }], closed))).toEqual([]);
      expect(await told(reopened(DELIVERED, closed))).toEqual([
        [ITEM_ID, [{ order_item_id: ITEM_ID, cost: 1200 }]],
      ]);
    });

    it('no devuelve lo que salió en una remisión ni lo que el reembolso ya repuso', async () => {
      const shipped = reopened([]);
      await cancel(shipped);
      expect(shipped.stock.updateStock).not.toHaveBeenCalled();

      const refunded = reopened(DELIVERED);
      await cancel(refunded, { stockHandled: true });
      expect(refunded.stock.updateStock).not.toHaveBeenCalled();
    });

    it('si se entregó mientras se cancelaba, no la cancela', async () => {
      const h = build();
      const classification = await h.service.classifyOrderItemCancellation(h.tx, h.order as any, ITEM_ID);
      h.tx.order_items.findFirst.mockResolvedValue({
        cancelled_at: null, delivered_at: new Date(), inventory_committed: true, addons_consumed_at: null,
      });
      await expect(cancel(h, { classification })).rejects.toMatchObject({
        errorCode: 'ITEM_ALREADY_DELIVERED',
      });
      expect(h.tx.order_items.update).not.toHaveBeenCalled();
    });
  });
});
