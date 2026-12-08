import { isModuleActiveForStore, storeLayerAllowsKey } from './menu-store-layer';

// QUI-1196 r3 H14: «Módulos activos» of the notice flows reads the store,
// not the person's own panel.
describe('menu store layer', () => {
  it('panel de la tienda: solo un false explícito lo apaga', () => {
    const input = { app: 'STORE_ADMIN' as const, storePanel: { orders: false }, hiddenBySettings: [] };
    expect(storeLayerAllowsKey('orders', input)).toBe(false);
    expect(storeLayerAllowsKey('products', input)).toBe(true);
    expect(storeLayerAllowsKey('products', { app: 'STORE_ADMIN', hiddenBySettings: [] })).toBe(true);
  });

  it('un ajuste de la tienda también oculta el módulo', () => {
    const input = { app: 'STORE_ADMIN' as const, storePanel: {}, hiddenBySettings: ['restaurant_ops_kds'] };
    expect(storeLayerAllowsKey('restaurant_ops_kds', input)).toBe(false);
  });

  it('en la organización manda su propio panel', () => {
    const input = { app: 'ORG_ADMIN' as const, orgPanelUi: { orders: false }, storePanel: { products: false }, hiddenBySettings: [] };
    expect(storeLayerAllowsKey('orders', input)).toBe(false);
    expect(storeLayerAllowsKey('products', input)).toBe(true);
  });

  it('activo para la tienda = panel de la tienda y su industria', () => {
    const input = { app: 'STORE_ADMIN' as const, storePanel: { orders: false }, hiddenBySettings: [] };
    expect(isModuleActiveForStore('orders', input, [])).toBe(false);
    expect(isModuleActiveForStore('products', input, [])).toBe(true);
  });
});
