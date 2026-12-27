import type { MenuItem } from '../../shared/components/sidebar/sidebar.component';

/**
 * QUI-1395 · Pantalla de inicio y favoritos del menú de la tienda
 * (`user_settings.config.start_menu.STORE_ADMIN`). Funciones puras: reciben el
 * menú YA filtrado, así que nunca muestran ni abren lo que la persona no ve.
 */
export interface StartMenuPreference {
  /** `null` = la de siempre. */
  home: string | null;
  favorites: string[];
}

/** Igual que en el servidor (`start-menu.util.ts`). */
export const START_MENU_MAX_FAVORITES = 20;
export const START_MENU_ROUTE_PATTERN = /^\/admin(\/[a-z0-9]+(-[a-z0-9]+)*)+$/;

/**
 * Entradas cuya visibilidad se conoce solo con el panel ya abierto (PQRS
 * espera el conteo de la tienda): al arrancar nunca estarían disponibles.
 */
const NOT_A_HOME: ReadonlySet<string> = new Set(['/admin/pqrs']);

export interface MenuScreen {
  route: string;
  label: string;
  icon: string;
  /** Grupo del menú donde vive; `null` si está suelta. */
  group: string | null;
  canBeHome: boolean;
  item: MenuItem;
}

export function readStartMenu(config: unknown): StartMenuPreference {
  const stored = (config as { start_menu?: { STORE_ADMIN?: Partial<StartMenuPreference> } } | null)
    ?.start_menu?.STORE_ADMIN;
  const isRoute = (value: unknown): value is string =>
    typeof value === 'string' && START_MENU_ROUTE_PATTERN.test(value);
  return {
    home: isRoute(stored?.home) ? stored.home : null,
    favorites: Array.isArray(stored?.favorites) ? [...new Set(stored.favorites.filter(isRoute))] : [],
  };
}

/** Pantallas que se abren desde el menú filtrado, en su orden y sin repetir. */
export function menuScreens(filtered: readonly MenuItem[]): MenuScreen[] {
  const screens = new Map<string, MenuScreen>();
  const add = (item: MenuItem, group: string | null): void => {
    const { route } = item;
    if (!route || item._locked || item._planLocked || item.action || screens.has(route)) return;
    if (!START_MENU_ROUTE_PATTERN.test(route)) return;
    screens.set(route, {
      route,
      label: item.label,
      icon: item.icon,
      group,
      canBeHome: !item.permissionOnly && !NOT_A_HOME.has(route),
      item,
    });
  };
  for (const item of filtered) {
    if (item._locked) continue;
    if (item.children) item.children.forEach((child) => add(child, item.label));
    else add(item, null);
  }
  return [...screens.values()];
}

/** Favoritos que la persona puede abrir hoy, en el orden en que los marcó. */
export function favoriteScreens(
  filtered: readonly MenuItem[],
  favorites: readonly string[],
): MenuScreen[] {
  if (!favorites.length) return [];
  const byRoute = new Map(menuScreens(filtered).map((screen) => [screen.route, screen]));
  return favorites.flatMap((route) => byRoute.get(route) ?? []);
}

/** La pantalla de inicio elegida, o `null` si hoy no se puede abrir. */
export function availableHome(
  filtered: readonly MenuItem[],
  home: string | null,
): string | null {
  if (!home) return null;
  return menuScreens(filtered).some((screen) => screen.canBeHome && screen.route === home)
    ? home
    : null;
}
