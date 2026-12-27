/**
 * QUI-1395 · Pantalla de inicio y favoritos del menú de la tienda, guardados en
 * la cuenta de la persona (`user_settings.config.start_menu`).
 *
 * Son rutas del menú, no permisos: el panel solo usa las que esa persona ya
 * puede abrir, y las APIs conservan sus propios controles.
 */
export const START_MENU_CONFIG_KEY = 'start_menu';

export const START_MENU_MAX_FAVORITES = 20;
export const START_MENU_ROUTE_MAX_LENGTH = 120;
/** Pantalla del panel: `/admin/...`, sin parámetros, puntos ni otro dominio. */
export const START_MENU_ROUTE_PATTERN = /^\/admin(\/[a-z0-9]+(-[a-z0-9]+)*)+$/;

export interface StartMenuPreference {
  home: string | null;
  favorites: string[];
}

/** Forma guardada, anidada por panel como `panel_ui`. */
export type StoredStartMenu = { STORE_ADMIN: StartMenuPreference };

/** `null` = todo de fábrica: no se guarda nada. */
export function toStoredStartMenu(
  preference: StartMenuPreference,
): StoredStartMenu | null {
  const { home, favorites } = preference;
  if (!home && !favorites.length) return null;
  return { STORE_ADMIN: { home, favorites } };
}
