import type { MenuItem } from '../../shared/components/sidebar/sidebar.component';
import { ICON_REGISTRY } from '../../shared/components/icon/icons.registry';
import { PANEL_CATALOG } from '../../shared/constants/panel-catalog.constant';
import { RECOMMENDED_PANEL_ORDER } from '../../shared/constants/panel-order';
import { STORE_ADMIN_MENU_ITEMS } from '../../private/layouts/store-admin/store-admin-menu-items';
import { orderMenuItems, resolvePanelOrder, savedPanelOrder, sortByPanelOrder } from './panel-order.util';

const RECOMMENDED = RECOMMENDED_PANEL_ORDER.map((node) => node.key);

describe('resolvePanelOrder (QUI-1392)', () => {
  it('sin nada guardado usa el recomendado', () => {
    const order = resolvePanelOrder(null, undefined);
    expect(order.modules).toEqual(RECOMMENDED);
    expect(order.submodules['orders'][0]).toBe('orders_sales');
  });

  it('usa el de la persona; sin él, el de la tienda', () => {
    const store = { modules: ['products', 'orders'], submodules: {} };
    const user = { modules: ['settings', 'dashboard'], submodules: {} };
    const position = (keys: string[], key: string) => keys.indexOf(key);

    const fromStore = resolvePanelOrder(null, store).modules;
    expect(position(fromStore, 'products')).toBeLessThan(position(fromStore, 'orders'));

    const fromUser = resolvePanelOrder(user, store).modules;
    expect(position(fromUser, 'settings')).toBeLessThan(position(fromUser, 'dashboard'));
    expect(position(fromUser, 'orders')).toBeLessThan(position(fromUser, 'products'));
  });

  it('decide lista por lista: quien solo ordenó módulos sigue a la tienda por dentro', () => {
    const order = resolvePanelOrder(
      { modules: ['pos', 'dashboard'], submodules: {} },
      { modules: [], submodules: { orders: ['payments', 'orders_sales'] } },
    );
    expect(order.modules[0]).toBe('pos');
    expect(order.submodules['orders'][0]).toBe('payments');
  });

  it('un módulo nuevo cae junto a su vecino recomendado', () => {
    const saved = [...RECOMMENDED].reverse().filter((key) => key !== 'products');
    const { modules } = resolvePanelOrder(null, { modules: saved });
    const neighbor = RECOMMENDED[RECOMMENDED.indexOf('products') - 1];
    expect(modules[modules.indexOf(neighbor) + 1]).toBe('products');
    expect(modules.length).toBe(RECOMMENDED.length);
  });

  it('ignora lo que ya no existe, lo repetido y lo dañado', () => {
    const { modules } = resolvePanelOrder('x', { modules: ['viejo', 'pos', 'pos', 3], submodules: 'x' });
    expect([...modules].sort()).toEqual([...RECOMMENDED].sort());
    expect(resolvePanelOrder(null, { modules: ['viejo'] }).modules).toEqual(RECOMMENDED);
  });

  it('lee el orden guardado bajo STORE_ADMIN', () => {
    const order = { modules: ['pos'], submodules: {} };
    expect(savedPanelOrder({ panel_order: { STORE_ADMIN: order } })).toEqual(order);
    expect(savedPanelOrder({ panel_order: [] })).toBeNull();
    expect(savedPanelOrder(null)).toBeNull();
  });
});

describe('orderMenuItems (QUI-1392)', () => {
  const labels = (items: readonly MenuItem[]) => items.map((item) => item.label);

  it('ordena módulos y submódulos sin agregar ni quitar', () => {
    const order = resolvePanelOrder(
      { modules: ['settings', 'products'], submodules: { orders: ['payments', 'orders_sales'] } },
      null,
    );
    const result = orderMenuItems(STORE_ADMIN_MENU_ITEMS, order);
    expect(result.length).toBe(STORE_ADMIN_MENU_ITEMS.length);
    expect(result.find((item) => item.orderKey === 'orders')?.children?.[0].orderKey).toBe('payments');
    for (const item of STORE_ADMIN_MENU_ITEMS) {
      const sorted = result.find((other) => other.orderKey === item.orderKey);
      expect(labels(sorted?.children ?? []).sort()).toEqual(labels(item.children ?? []).sort());
    }
  });

  it('un menú sin claves de orden (organización) queda igual', () => {
    const items: MenuItem[] = [
      { label: 'B', icon: 'x', children: [{ label: 'B2', icon: 'x' }, { label: 'B1', icon: 'x' }] },
      { label: 'A', icon: 'x' },
    ];
    expect(orderMenuItems(items, resolvePanelOrder(null, null))).toEqual(items);
  });

  it('una entrada desconocida sigue a la que tenía antes', () => {
    expect(sortByPanelOrder(['a', '?', 'b'], ['b', 'a'], (key) => key)).toEqual(['b', 'a', '?']);
  });
});

/** Fails when a module is added to the sidebar and its order, icon or line is forgotten. */
describe('catálogo del panel (QUI-1392)', () => {
  it('cada entrada del menú tiene su lugar en el orden recomendado, y sin repetir', () => {
    const recommended = new Map(RECOMMENDED_PANEL_ORDER.map((node) => [node.key, node.children ?? []]));
    expect(STORE_ADMIN_MENU_ITEMS.map((item) => item.orderKey).sort()).toEqual([...RECOMMENDED].sort());
    for (const item of STORE_ADMIN_MENU_ITEMS) {
      const keys = (item.children ?? []).map((child) => child.orderKey ?? `sin orderKey: ${child.label}`);
      expect(new Set(keys).size).withContext(item.label).toBe(keys.length);
      const known = recommended.get(item.orderKey ?? '') ?? [];
      expect(keys.filter((key) => !known.includes(key))).withContext(item.label).toEqual([]);
    }
  });

  it('cada módulo y submódulo trae descripción e ícono registrado', () => {
    expect(PANEL_CATALOG.map((entry) => entry.key)).toEqual(RECOMMENDED);
    for (const module of PANEL_CATALOG) {
      expect(ICON_REGISTRY[module.icon]).withContext(`${module.label}: ${module.icon}`).toBeDefined();
      for (const entry of [module, ...module.children]) {
        expect(entry.description).withContext(entry.key).not.toBe('');
      }
    }
  });
});
