import {
  ProductStockSource,
  resolveProductStockDisplay,
} from './product-stock-display.util';

// QUI-1459 · Como dueño, quiero ver en el listado cuánto me queda de cada
// producto, en su unidad, para saberlo sin abrirlo.
describe('resolveProductStockDisplay', () => {
  const show = (extra: ProductStockSource) =>
    resolveProductStockDisplay({
      product_type: 'physical',
      track_inventory: true,
      total_stock_available: 24,
      low_stock_threshold: 10,
      stock_uom: { code: 'unit' },
      ...extra,
    });

  it('muestra la cantidad en la unidad en que se guarda', () => {
    expect(show({}).label).toBe('24 und');
    expect(show({ total_stock_available: 750, stock_uom: { code: 'ml' } }).label).toBe('750 ml');
    expect(show({ pricing_type: 'weight', stock_uom: { code: 'kg' } }).label).toBe('24 kg');
  });

  it('usa decimales solo cuando hacen falta', () => {
    const kg = { stock_uom: { code: 'kg' } };
    expect(show({ ...kg, total_stock_available: 3.5 }).label).toBe('3,5 kg');
    expect(show({ ...kg, total_stock_available: 3 }).label).toBe('3 kg');
  });

  it('sin unidad del catálogo usa la anterior; por unidad dice «und» y por peso no inventa', () => {
    expect(show({ stock_uom: null, stock_unit: 'g' }).label).toBe('24 g');
    expect(show({ stock_uom: null }).label).toBe('24 und');
    expect(show({ stock_uom: null, pricing_type: 'weight' }).label).toBe('24');
  });

  it('lo que no lleva existencias propias lo dice, sin un cero', () => {
    const none = { track_inventory: false, total_stock_available: 0 };
    expect(show({ ...none, product_type: 'service' }).label).toBe('—');
    expect(show({ ...none, product_type: 'prepared', has_active_recipe: true }).label).toBe('Según receta');
    expect(show({ ...none, is_combo: true }).label).toBe('Según productos');
    expect(show(none).label).toBe('Sin control');
  });

  it('lo que se produce por lotes sí muestra su cantidad', () => {
    expect(
      show({ product_type: 'prepared', has_active_recipe: true, is_batch_produced: true }).label,
    ).toBe('24 und');
  });

  it('ámbar en el mínimo o por debajo, rojo en cero o negativo', () => {
    expect(show({ total_stock_available: 11 }).style['color']).toBe('var(--color-text-primary)');
    expect(show({ total_stock_available: 10 }).style['color']).toBe('var(--color-warning-700)');
    expect(show({ total_stock_available: 0 }).style['color']).toBe('var(--color-error-700)');
    const negative = show({ total_stock_available: -2 });
    expect(negative.label).toBe('-2 und');
    expect(negative.style['color']).toBe('var(--color-error-700)');
  });
});
