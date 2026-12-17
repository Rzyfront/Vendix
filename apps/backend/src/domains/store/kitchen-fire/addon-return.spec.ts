import { restockStockLineAddons } from './addon-return';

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

  it('una línea sin adiciones no mueve nada', async () => {
    const { run, stock } = build(line([]));
    await run(3);
    expect(stock.updateStock).not.toHaveBeenCalled();
  });
});
