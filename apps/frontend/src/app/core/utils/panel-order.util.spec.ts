import type { MenuItem } from '../../shared/components/sidebar/sidebar.component';
import { ICON_REGISTRY } from '../../shared/components/icon/icons.registry';
import { PANEL_CATALOG } from '../../shared/constants/panel-catalog.constant';
import {
  ORG_PANEL_NODES,
  PANEL_ENTRY_SWITCHES,
  RECOMMENDED_PANEL_ORDER,
} from '../../shared/constants/panel-order';
import { ORG_ADMIN_MENU_ITEMS } from '../../private/layouts/organization-admin/organization-admin-menu-items';
import { STORE_ADMIN_MENU_ITEMS } from '../../private/layouts/store-admin/store-admin-menu-items';
import {
  LANDING_MODULES,
  LANDING_SUBMODULES,
  changePanelOrder,
  hideMenuItems,
  movePanelKey,
  orderMenuItems,
  panelHiddenToSave,
  resolvePanelOrder,
  savedPanelHidden,
  savedPanelOrder,
  sortByPanelOrder,
} from './panel-order.util';

const RECOMMENDED = RECOMMENDED_PANEL_ORDER.map((node) => node.key);

describe('resolvePanelOrder (QUI-1392)', () => {
  it('sin nada guardado usa el recomendado', () => {
    const order = resolvePanelOrder(null, undefined);
    expect(order.modules).toEqual(RECOMMENDED);
    expect(order.submodules['orders'][0]).toBe('orders_sales');
  });

  it('la primera pantalla tiene su propio orden, con los mismos módulos, y cede ante el guardado (T99)', () => {
    expect([...LANDING_MODULES].sort()).toEqual([...RECOMMENDED].sort());
    expect(resolvePanelOrder(null, null, LANDING_MODULES).modules).toEqual([...LANDING_MODULES]);
    const saved = [...RECOMMENDED].reverse();
    expect(resolvePanelOrder(null, { modules: saved }, LANDING_MODULES).modules).toEqual(saved);
  });

  it('a un orden guardado antes de T99 le falta un módulo: entra junto a su vecino y nada más se mueve', () => {
    // Before T99 the recommended order was today's `LANDING_MODULES`: it is what a store has saved.
    for (const missing of RECOMMENDED) {
      const saved = LANDING_MODULES.filter((key) => key !== missing);
      const { modules } = resolvePanelOrder(null, { modules: saved });
      expect(modules.filter((key) => key !== missing)).withContext(missing).toEqual(saved);
      const before = RECOMMENDED[RECOMMENDED.indexOf(missing) - 1];
      expect(modules[modules.indexOf(missing) - 1]).withContext(missing).toBe(before);
      expect(modules[0]).withContext(missing).toBe('dashboard');
      expect(modules.at(-1)).withContext(missing).toBe('settings');
    }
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

  it('Rutas de aprendizaje va de primera en Ayuda; quien ya ordenó conserva lo suyo (QUI-1542)', () => {
    expect(resolvePanelOrder(null, null).submodules['help']).toEqual([
      'help_learning_routes',
      'help_support',
      'help_pqrs',
      'help_center',
      'help_videos',
    ]);
    const mine = ['help_videos', 'help_support', 'help_pqrs', 'help_center', 'help_learning_routes'];
    const saved = { modules: [], submodules: { help: mine } };
    expect(resolvePanelOrder(saved, null).submodules['help']).toEqual(mine);
    expect(resolvePanelOrder(null, saved).submodules['help']).toEqual(mine);

    // Ordenó Ayuda antes de que existieran las rutas: siguen después de Centro de Ayuda.
    const older = { submodules: { help: ['help_videos', 'help_center', 'help_support', 'help_pqrs'] } };
    expect(resolvePanelOrder(older, null).submodules['help']).toEqual([
      'help_videos',
      'help_center',
      'help_learning_routes',
      'help_support',
      'help_pqrs',
    ]);

    // La primera pantalla no cambia: quien solo tiene Ayuda sigue entrando a Soporte.
    const landing = (user: unknown) =>
      resolvePanelOrder(user, null, LANDING_MODULES, LANDING_SUBMODULES).submodules['help'];
    expect(landing(null)[0]).toBe('help_support');
    expect(landing(saved)).toEqual(mine);
    expect([...landing(null)].sort()).toEqual([...mine].sort());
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

describe('lo que cada persona oculta de su menú (QUI-1392)', () => {
  const items: MenuItem[] = [
    { orderKey: 'pos', label: 'Punto de Venta', icon: '' },
    {
      orderKey: 'orders',
      label: 'Órdenes',
      icon: '',
      children: [
        { orderKey: 'orders_sales', label: 'Ventas', icon: '' },
        { orderKey: 'payments', label: 'Pagos', icon: '' },
      ],
    },
    { orderKey: 'settings', label: 'Configuración', icon: '' },
  ];
  const shown = (modules: string[], submodules: Record<string, string[]> = {}, isOwner = false) =>
    hideMenuItems(items, { modules, submodules }, isOwner).map((item) => [
      item.orderKey,
      ...(item.children ?? []).map((child) => child.orderKey),
    ]);

  it('quita módulos y submódulos, y el grupo que queda sin nada', () => {
    expect(shown(['pos'], { orders: ['payments'] })).toEqual([['orders', 'orders_sales'], ['settings']]);
    expect(shown([], { orders: ['payments', 'orders_sales'] })).toEqual([['pos'], ['settings']]);
  });

  it('nunca deja el menú vacío ni al dueño sin Configuración', () => {
    expect(shown(['pos', 'orders', 'settings']).length).toBe(3);
    expect(shown(['pos', 'orders', 'settings'], {}, true)).toEqual([['settings']]);
  });

  it('lee lo guardado aunque venga incompleto o dañado', () => {
    expect(savedPanelHidden(null, 'STORE_ADMIN')).toEqual({ modules: [], submodules: {} });
    expect(
      savedPanelHidden({ panel_hidden: { STORE_ADMIN: { modules: ['pos', 3], submodules: { orders: 'x' } } } }, 'STORE_ADMIN'),
    ).toEqual({ modules: ['pos'], submodules: { orders: [] } });
    // Una llave que ya no existe haría que el servidor rechazara todo el guardado.
    expect(
      savedPanelHidden(
        { panel_hidden: { STORE_ADMIN: { modules: ['retirado', 'pos'], submodules: { orders: ['retirado', 'payments'], retirado: ['x'] } } } },
        'STORE_ADMIN',
      ),
    ).toEqual({ modules: ['pos'], submodules: { orders: ['payments'] } });
  });

  describe('QUI-1532: «Producción» salió de Restaurante', () => {
    const read = (hidden: unknown, industries?: string[]) =>
      savedPanelHidden({ panel_hidden: { STORE_ADMIN: hidden } }, 'STORE_ADMIN', industries);
    const orders = { manufacturing: ['manufacturing_orders'] };

    it('quien ocultó esa opción o todo el grupo no la ve reaparecer', () => {
      expect(read({ modules: [], submodules: { restaurant_ops: ['restaurant_ops_production'] } }).submodules).toEqual({
        ...orders,
        restaurant_ops: [],
      });
      expect(read({ modules: ['restaurant_ops'] }, ['restaurant'])).toEqual({ modules: ['restaurant_ops'], submodules: orders });
    });

    it('una tienda de manufactura conserva las órdenes que ya tenía a la vista', () => {
      expect(read({ modules: ['restaurant_ops'] }, ['restaurant', 'manufacturing']).submodules).toEqual({});
    });

    it('lo que se guarda desde ahora manda: Restaurante oculto con «Producción» a la vista', () => {
      const saved = panelHiddenToSave({ modules: ['restaurant_ops'], submodules: { orders: [] } });
      expect(saved).toEqual({ modules: ['restaurant_ops'], submodules: { manufacturing: [] } });
      expect(read(saved, ['restaurant']).submodules).toEqual({ manufacturing: [] });
      expect(panelHiddenToSave({ modules: ['restaurant_ops'], submodules: orders }).submodules).toEqual(orders);
      expect(panelHiddenToSave({ modules: ['pos'], submodules: { orders: [] } })).toEqual({ modules: ['pos'], submodules: {} });
    });
  });

  it('las claves que comparte el servidor son las del menú real', () => {
    const difference = (entry: { key: string; panelKeys: readonly string[] }) =>
      JSON.stringify(PANEL_ENTRY_SWITCHES.STORE_ADMIN[entry.key] ?? [entry.key]) !== JSON.stringify(entry.panelKeys);
    const entries = PANEL_CATALOG.flatMap((module) => [module, ...module.children]);
    expect(entries.filter(difference).map((entry) => entry.key)).toEqual([]);
  });

  it('cada entrada del menú de la organización tiene su clave conocida', () => {
    const tree = ORG_ADMIN_MENU_ITEMS.map((item) => ({
      key: item.hideKey,
      ...(item.children && { children: item.children.map((child) => child.hideKey) }),
    }));
    expect(tree as unknown).toEqual(ORG_PANEL_NODES);
  });
});

describe('mover una entrada', () => {
  it('queda junto a su nuevo vecino y lo que no se ve no se mueve', () => {
    const full = ['a', 'oculto', 'b', 'c'];
    expect(movePanelKey(full, ['a', 'b', 'c'], 'c', 0)).toEqual(['c', 'a', 'oculto', 'b']);
    expect(movePanelKey(full, ['a', 'b', 'c'], 'a', 1)).toEqual(['oculto', 'b', 'a', 'c']);
    expect(movePanelKey(full, ['a', 'b', 'c'], 'a', 9)).toEqual(['oculto', 'b', 'c', 'a']);
  });

  it('solo guarda las listas que la persona ordenó', () => {
    const order = changePanelOrder(null, { module: 'orders', keys: ['payments', 'orders_sales'] });
    expect(order).toEqual({ modules: [], submodules: { orders: ['payments', 'orders_sales'] } });
    const next = changePanelOrder(order, { module: null, keys: RECOMMENDED });
    expect(next.modules).toEqual(RECOMMENDED);
    expect(Object.keys(next.submodules)).toEqual(['orders']);
  });
});
