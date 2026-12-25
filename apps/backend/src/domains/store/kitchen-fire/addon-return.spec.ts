import { restockStockLineAddons, restockedRefundUnitsBefore } from './addon-return';

/** QUI-1277 — devolver una línea de mostrador devuelve también sus adiciones. */
describe('restockStockLineAddons', () => {
  const option = (over: object = {}) => ({
    option_id: 11, option_name: 'Tocineta', scope: 'per_unit', component_type: 'ingredient',
    component_product_id: 500, component_variant_id: null, quantity: 30, uom: null, ...over,
  });

  function build(line: object | null) {
    const tx: any = {
      order_items: { findFirst: jest.fn().mockResolvedValue(line) },
      products: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    };
    const stock: any = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(7),
      updateStock: jest.fn().mockResolvedValue({}),
    };
    const run = (units: number, units_before = 0) =>
      restockStockLineAddons(tx, stock, {
        order_item_id: 1, units, units_before, reason: 'prueba', source_module: 'test',
      });
    const moves = () =>
      stock.updateStock.mock.calls.map(([m]: any) => [m.product_id, m.quantity_change, m.movement_type]);
    return { tx, stock, run, moves };
  }
  const line = (options: object[], quantity = 3) => ({
    id: 1, product_id: 100, product_variant_id: null, quantity, order_item_options: options,
  });

  it('devolver todo repone exactamente lo que la venta descontó', async () => {
    const { run, moves } = build(line([option()]));
    await run(3);
    expect(moves()).toEqual([[500, 90, 'return']]);
  });

  it('por partes suma lo mismo, y la adición por línea vuelve solo con la última unidad', async () => {
    const { run, moves } = build(
      line([option(), option({ option_id: 12, scope: 'per_line', component_product_id: 600, quantity: 1 })]),
    );
    await run(1, 0);
    expect(moves()).toEqual([[500, 30, 'return']]);
    await run(2, 1);
    expect(moves()).toEqual([[500, 30, 'return'], [500, 60, 'return'], [600, 1, 'return']]);
  });

  it('solo mira líneas de mostrador cuyas adiciones sí se descontaron', async () => {
    const { tx, run, stock } = build(null);
    await run(1);
    expect(tx.order_items.findFirst.mock.calls[0][0].where).toEqual({
      id: 1, fulfillment_destination: 'stock', addons_consumed_at: { not: null },
    });
    expect(stock.updateStock).not.toHaveBeenCalled();
  });

  it('dice cuánto costó lo que volvió y deja los avisos para después de guardar', async () => {
    const { tx, stock } = build(line([option(), option({ option_id: 12, component_product_id: 600 })]));
    stock.updateStock.mockResolvedValue({ cost_snapshot: { total_cost: 150 } });
    const afterCommit: Array<() => void> = [];
    const args = { order_item_id: 1, units: 3, reason: 'prueba', source_module: 'test', afterCommit };
    expect(await restockStockLineAddons(tx, stock, args)).toBe(300);
    expect(stock.updateStock.mock.calls[0][0].afterCommit).toBe(afterCommit);
  });

  it('una línea sin adiciones no mueve nada', async () => {
    const { run, stock } = build(line([]));
    await run(3);
    expect(stock.updateStock).not.toHaveBeenCalled();
  });
});

/** QUI-1277 — base de un reembolso parcial: solo lo que ya volvió al inventario. */
describe('restockedRefundUnitsBefore', () => {
  function build(rows: Array<{ quantity: number }>) {
    const calls: string[] = [];
    const tx: any = {
      $queryRaw: jest.fn().mockImplementation(async () => {
        calls.push('lock');
        return [];
      }),
      refund_items: {
        findMany: jest.fn().mockImplementation(async () => {
          calls.push('read');
          return rows;
        }),
      },
    };
    return { tx, calls };
  }
  const args = {
    order_id: 9, store_id: 3, order_item_id: 1, refund_id: 50,
    ledger_states: ['completed', 'pending'] as any,
  };

  it('suma solo reembolsos vigentes que repusieron stock, sin contar el reembolso en curso', async () => {
    const { tx } = build([{ quantity: 1 }, { quantity: 2 }]);
    expect(await restockedRefundUnitsBefore(tx, args)).toBe(3);
    expect(tx.refund_items.findMany.mock.calls[0][0].where).toEqual({
      order_item_id: 1,
      refund_id: { not: 50 },
      inventory_action: 'restock',
      refunds: { state: { in: ['completed', 'pending'] } },
    });
  });

  it('lee bajo el bloqueo de la orden (FOR UPDATE), igual que el reembolso del producto', async () => {
    const { tx, calls } = build([]);
    await restockedRefundUnitsBefore(tx, args);
    expect(calls).toEqual(['lock', 'read']);
    const sql = (tx.$queryRaw.mock.calls[0][0] as TemplateStringsArray).join('?');
    expect(sql).toContain('FROM orders WHERE id = ? AND store_id = ? FOR UPDATE');
    expect(tx.$queryRaw.mock.calls[0].slice(1)).toEqual([9, 3]);
  });

  it('una devolución anterior sin reposición no adelanta la adición por línea', async () => {
    // Línea de 2 unidades: la primera se devolvió sin reponer (no cuenta) y la
    // segunda repone ahora. La adición por línea se queda: no salió de nuevo.
    const { tx } = build([]);
    const before = await restockedRefundUnitsBefore(tx, args);
    const stock: any = {
      getDefaultLocationForProduct: jest.fn().mockResolvedValue(7),
      updateStock: jest.fn().mockResolvedValue({}),
    };
    const lineTx: any = {
      order_items: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1, product_id: 100, product_variant_id: null, quantity: 2,
          order_item_options: [{
            option_id: 12, option_name: 'Vela', scope: 'per_line', component_type: 'ingredient',
            component_product_id: 600, component_variant_id: null, quantity: 1, uom: null,
          }],
        }),
      },
      products: { findUnique: jest.fn().mockResolvedValue(null), findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    };
    await restockStockLineAddons(lineTx, stock, {
      order_item_id: 1, units: 1, units_before: before, reason: 'prueba', source_module: 'test',
    });
    expect(stock.updateStock).not.toHaveBeenCalled();
  });
});
