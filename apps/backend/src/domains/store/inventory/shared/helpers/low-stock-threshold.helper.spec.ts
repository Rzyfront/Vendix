import { resolveStockLevelRowLowStockThreshold } from './low-stock-threshold.helper';

/**
 * QUI-861 — umbral de stock bajo de una fila `stock_levels` + su producto.
 *
 * Es la única cascada que usan la notificación de stock bajo y el listado de
 * alertas de la tienda: reorder_point de la fila → reorder_point del producto
 * → stock mínimo del producto → umbral de la tienda → 10.
 */
describe('resolveStockLevelRowLowStockThreshold', () => {
  const storeSettings = { inventory: { low_stock_threshold: 10 } } as any;

  it('usa el stock mínimo del producto cuando no hay punto de reorden', () => {
    expect(
      resolveStockLevelRowLowStockThreshold(
        storeSettings,
        { reorder_point: null },
        { reorder_point: 0, min_stock_level: 5 },
      ),
    ).toBe(5);
  });

  it('el punto de reorden de la fila gana sobre el producto', () => {
    expect(
      resolveStockLevelRowLowStockThreshold(
        storeSettings,
        { reorder_point: 3 },
        { reorder_point: 7, min_stock_level: 5 },
      ),
    ).toBe(3);
  });

  it('el punto de reorden del producto gana sobre su stock mínimo', () => {
    expect(
      resolveStockLevelRowLowStockThreshold(
        storeSettings,
        { reorder_point: null },
        { reorder_point: 7, min_stock_level: 5 },
      ),
    ).toBe(7);
  });

  it('sin umbral propio usa el de la tienda', () => {
    expect(
      resolveStockLevelRowLowStockThreshold(
        storeSettings,
        { reorder_point: null },
        { reorder_point: 0, min_stock_level: 0 },
      ),
    ).toBe(10);
  });

  it('sin producto ni configuración cae al valor por defecto 10', () => {
    expect(
      resolveStockLevelRowLowStockThreshold(undefined, { reorder_point: null }, null),
    ).toBe(10);
  });
});
