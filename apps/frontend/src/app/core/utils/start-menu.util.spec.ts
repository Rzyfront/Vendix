import { STORE_ADMIN_MENU_ITEMS } from '../../private/layouts/store-admin/store-admin-menu-items';
import type { MenuItem } from '../../shared/components/sidebar/sidebar.component';
import {
  START_MENU_ROUTE_PATTERN,
  availableHome,
  favoriteScreens,
  menuScreens,
  readStartMenu,
} from './start-menu.util';

const menu: MenuItem[] = [
  { label: 'Punto de Venta', icon: 'store', route: '/admin/pos' },
  {
    label: 'Restaurante',
    icon: 'utensils',
    children: [
      { label: 'Mesas', icon: 'square', route: '/admin/restaurant-ops/tables' },
      { label: 'Repetida', icon: 'square', route: '/admin/pos' },
      { label: 'Bloqueada', icon: 'lock', route: '/admin/inventory/pop', _locked: true },
    ],
  },
  { label: 'Impresoras', icon: 'printer', route: '/admin/printers', permissionOnly: true },
  { label: 'PQRS', icon: 'inbox', route: '/admin/pqrs' },
];

describe('QUI-1395 · inicio y favoritos sobre el menú filtrado', () => {
  it('ofrece cada pantalla una vez, con su grupo y sin las bloqueadas', () => {
    expect(menuScreens(menu).map(({ route, group, canBeHome }) => [route, group, canBeHome])).toEqual([
      ['/admin/pos', null, true],
      ['/admin/restaurant-ops/tables', 'Restaurante', true],
      ['/admin/printers', null, false],
      ['/admin/pqrs', null, false],
    ]);
  });

  it('un favorito que el menú ya no muestra no aparece; los demás siguen el orden marcado', () => {
    const favorites = ['/admin/restaurant-ops/tables', '/admin/payroll', '/admin/inventory/pop', '/admin/pos'];
    expect(favoriteScreens(menu, favorites).map((screen) => screen.label)).toEqual(['Mesas', 'Punto de Venta']);
  });

  it('la pantalla de inicio solo vale si el menú la muestra', () => {
    expect(availableHome(menu, '/admin/pos')).toBe('/admin/pos');
    expect(availableHome(menu, '/admin/payroll')).toBeNull();
    expect(availableHome(menu, '/admin/printers')).toBeNull();
    expect(availableHome(menu, null)).toBeNull();
  });

  it('«Mi perfil» no está en el menú: ni inicio ni favorito, aunque estuviera guardada (QUI-1394)', () => {
    const menuItems = [...STORE_ADMIN_MENU_ITEMS];
    const profile = '/admin/mi-perfil';
    expect(menuScreens(menuItems).filter(({ route }) => route.startsWith(profile))).toEqual([]);
    expect(availableHome(menuItems, profile)).toBeNull();
    expect(favoriteScreens(menuItems, [profile, `${profile}/apariencia`])).toEqual([]);
  });

  it('lee la cuenta tolerando datos ausentes o dañados', () => {
    const factory = { home: null, favorites: [] };
    for (const config of [undefined, null, {}, { start_menu: null }, { start_menu: { STORE_ADMIN: { home: 3, favorites: 'x' } } }]) {
      expect(readStartMenu(config)).toEqual(factory);
    }
    expect(
      readStartMenu({
        start_menu: { STORE_ADMIN: { home: 'https://otro.co', favorites: ['/admin/pos', '/admin/pos', '/admin', 4] } },
      }),
    ).toEqual({ home: null, favorites: ['/admin/pos'] });
  });

  it('el servidor acepta todas las pantallas del menú de la tienda', () => {
    const routes = STORE_ADMIN_MENU_ITEMS.flatMap((item) => (item.children ?? [item]).map((leaf) => leaf.route));
    expect(routes.filter((route) => !route || !START_MENU_ROUTE_PATTERN.test(route))).toEqual([]);
  });
});
