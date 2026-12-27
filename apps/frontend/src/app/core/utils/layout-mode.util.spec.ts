import type { LayoutMode } from '../models/store-settings.interface';
import { resolvePosLayout, resolvePurchaseLayout } from './layout-mode.util';

describe('layout-mode (QUI-1224)', () => {
  const unknown = 'mosaico' as unknown as LayoutMode;

  it('el punto de venta sigue gráfico mientras la tienda no elija la tabla', () => {
    for (const pos of [undefined, null, {}, { layout_mode: null }, { layout_mode: unknown }]) {
      expect(resolvePosLayout(pos)).toBe('graphic');
    }
    expect(resolvePosLayout({ layout_mode: 'table' })).toBe('table');
  });

  it('las compras abren en tabla mientras la tienda no elija la gráfica', () => {
    for (const inventory of [
      undefined,
      null,
      {},
      { purchase_layout_mode: null },
      { purchase_layout_mode: unknown },
    ]) {
      expect(resolvePurchaseLayout(inventory)).toBe('table');
    }
    expect(resolvePurchaseLayout({ purchase_layout_mode: 'graphic' })).toBe('graphic');
  });
});
