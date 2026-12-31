import type { MenuItem } from '../../shared/components/sidebar/sidebar.component';
import {
  HIDEABLE_PANEL_NODES,
  OWNER_KEPT_ENTRIES,
  PANEL_HIDDEN_KEY,
  PANEL_ORDER_KEY,
  RECOMMENDED_PANEL_ORDER,
  type HideablePanel,
  type PanelOrder,
} from '../../shared/constants/panel-order';

/**
 * QUI-1392 · Order of the STORE_ADMIN panel. Pure functions: they sort what
 * they receive and never add or remove an entry.
 */

const MENU_MODULES: readonly string[] = RECOMMENDED_PANEL_ORDER.map((node) => node.key);

/**
 * T99 · Which module opens first when neither the person nor the store sorted
 * the menu. It is not the order of the menu: a waiter still starts in Mesas
 * although Restaurante is further down. Every module of the menu is here.
 */
export const LANDING_MODULES: readonly string[] = [
  'dashboard',
  'pos',
  'orders',
  'restaurant_ops',
  'manufacturing',
  'memberships',
  'hospitality',
  'products',
  'customers',
  'inventory',
  'dispatch',
  'ecommerce',
  'marketing',
  'finance',
  'reports',
  'analytics',
  'documents',
  'flows',
  'help',
  'settings',
];

/**
 * QUI-1542 · Same rule inside a module, only where it differs from the menu:
 * whoever has nothing but Ayuda still starts in Soporte. It is also the order an
 * older saved list was made with, so what that list lacks keeps its place.
 */
export const LANDING_SUBMODULES: Readonly<Record<string, readonly string[]>> = {
  help: ['help_support', 'help_pqrs', 'help_center', 'help_learning_routes', 'help_videos'],
};

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

/** Saved list without unknown or repeated keys; `null` when nothing is left. */
function savedList(value: unknown, recommended: readonly string[]): string[] | null {
  if (!Array.isArray(value)) return null;
  const known = new Set(recommended);
  const list = [...new Set(value)].filter((key): key is string => known.has(key));
  return list.length ? list : null;
}

/** Each key the list does not name goes right after its recommended neighbor. */
function withMissing(list: readonly string[], recommended: readonly string[]): string[] {
  const result = [...list];
  recommended.forEach((key, index) => {
    if (result.includes(key)) return;
    // Every previous key is already placed, so the closest one is the neighbor.
    const neighbor = index ? result.indexOf(recommended[index - 1]) : -1;
    result.splice(neighbor + 1, 0, key);
  });
  return result;
}

/** `panel_order.STORE_ADMIN` of a store settings or user config JSON. */
export function savedPanelOrder(container: unknown): Partial<PanelOrder> | null {
  return asRecord(asRecord(asRecord(container)?.[PANEL_ORDER_KEY])?.['STORE_ADMIN']);
}

/**
 * Complete order: the person's, then the store's, then the recommended one.
 * Decided list by list, so whoever only sorted the modules keeps following the
 * store inside each one. `modules` and `inside` are the order nobody saved: the
 * menu's, or `LANDING_MODULES` and `LANDING_SUBMODULES` for the first screen.
 */
export function resolvePanelOrder(
  user: unknown,
  store: unknown,
  modules = MENU_MODULES,
  inside: Readonly<Record<string, readonly string[]>> = {},
): PanelOrder {
  const sources = [asRecord(user), asRecord(store)];
  const resolve = (
    recommended: readonly string[],
    read: (source: Record<string, unknown>) => unknown,
    neighbors = recommended,
  ) => {
    for (const source of sources) {
      const list = source && savedList(read(source), recommended);
      if (list) return withMissing(list, neighbors);
    }
    return [...recommended];
  };

  const submodules: Record<string, string[]> = {};
  for (const { key, children } of RECOMMENDED_PANEL_ORDER) {
    if (children)
      submodules[key] = resolve(
        inside[key] ?? children,
        (source) => asRecord(source['submodules'])?.[key],
        LANDING_SUBMODULES[key],
      );
  }
  return {
    modules: resolve(modules, (source) => source['modules']),
    submodules,
  };
}

/** New order of one list: the modules (`module: null`) or the submodules of one. */
export interface PanelListOrder {
  module: string | null;
  keys: string[];
}

/** Order to save after sorting one list; the lists nobody sorted keep following the next source. */
export function changePanelOrder(saved: unknown, change?: PanelListOrder): PanelOrder {
  const lists = asRecord(saved);
  const complete = resolvePanelOrder(saved, null);
  const known = Object.keys(asRecord(lists?.['submodules']) ?? {}).filter(
    (key) => complete.submodules[key] && savedList(asRecord(lists?.['submodules'])?.[key], complete.submodules[key]),
  );
  const order: PanelOrder = {
    modules: savedList(lists?.['modules'], complete.modules) ? complete.modules : [],
    submodules: Object.fromEntries(known.map((key) => [key, complete.submodules[key]])),
  };
  if (!change) return order;
  return change.module === null
    ? { ...order, modules: change.keys }
    : { ...order, submodules: { ...order.submodules, [change.module]: change.keys } };
}

/** Stable sort; an entry the order does not know stays after its neighbor. */
export function sortByPanelOrder<T>(
  items: readonly T[],
  order: readonly string[],
  keyOf: (item: T) => string | undefined,
): T[] {
  let last = -1;
  return items
    .map((item) => {
      const rank = order.indexOf(keyOf(item) ?? '');
      if (rank !== -1) last = rank;
      return { item, rank: last };
    })
    .sort((a, b) => a.rank - b.rank)
    .map(({ item }) => item);
}

/** Sorts a menu tree by `orderKey`. A tree without them (organization) stays as is. */
export function orderMenuItems(items: readonly MenuItem[], order: PanelOrder): MenuItem[] {
  const keyOf = (item: MenuItem) => item.orderKey;
  return sortByPanelOrder(items, order.modules, keyOf).map((item) => {
    const children = item.orderKey ? order.submodules[item.orderKey] : undefined;
    return children && item.children?.length
      ? { ...item, children: sortByPanelOrder(item.children, children, keyOf) }
      : item;
  });
}

/**
 * Full list after moving `key` to the position `index` of the list on screen,
 * which can lack entries this person or store does not see: those stay put.
 */
export function movePanelKey(
  full: readonly string[],
  shown: readonly string[],
  key: string,
  index: number,
): string[] {
  const others = shown.filter((other) => other !== key);
  const position = Math.max(0, Math.min(index, others.length));
  const result = full.filter((other) => other !== key);
  const at = position ? result.indexOf(others[position - 1]) + 1 : others.length ? result.indexOf(others[0]) : 0;
  result.splice(at, 0, key);
  return result;
}

/** Identity of an entry for «Mi panel», in any of the two panels. */
export const panelEntryKey = (item: MenuItem): string | undefined => item.orderKey ?? item.hideKey;

/** Panel a menu tree belongs to. */
export const panelOfMenu = (items: readonly MenuItem[]): HideablePanel =>
  items.some((item) => item.hideKey) ? 'ORG_ADMIN' : 'STORE_ADMIN';

/**
 * QUI-1532: whoever had hidden the «Producción» of Restaurante, or that whole
 * group, keeps its orders hidden where they live now. A store of manufactura
 * already had them there, so nothing changes. What is saved since then says it
 * itself (`panelHiddenToSave`): with a `manufacturing` list the group rule is over.
 */
function withProductionInItsModule(
  modules: unknown,
  children: Record<string, unknown>,
  industries: readonly string[],
): Record<string, unknown> {
  if (industries.includes('manufacturing')) return children;
  const restaurant = children['restaurant_ops'];
  const own = children['manufacturing'];
  const hidProduction = Array.isArray(restaurant) && restaurant.includes('restaurant_ops_production');
  const hidGroup = Array.isArray(modules) && modules.includes('restaurant_ops') && !Array.isArray(own);
  if (!hidProduction && !hidGroup) return children;
  return { ...children, manufacturing: [...(Array.isArray(own) ? own : []), 'manufacturing_orders'] };
}

/** What «Mi panel» sends: no empty lists, except the one that keeps «Producción» in sight with Restaurante hidden. */
export function panelHiddenToSave({ modules, submodules }: PanelOrder): PanelOrder {
  const lists = Object.fromEntries(Object.entries(submodules).filter(([, keys]) => keys.length));
  return {
    modules,
    submodules: modules.includes('restaurant_ops') ? { manufacturing: [], ...lists } : lists,
  };
}

/** What the person hid from their own menu (`user_settings.config`), always complete and without keys that no longer exist. */
export function savedPanelHidden(config: unknown, panel: HideablePanel, industries: readonly string[] = []): PanelOrder {
  const saved = asRecord(asRecord(asRecord(config)?.[PANEL_HIDDEN_KEY])?.[panel]);
  const nodes = HIDEABLE_PANEL_NODES[panel];
  const known = (value: unknown, keys: readonly string[]) => (Array.isArray(value) ? keys.filter((key) => value.includes(key)) : []);
  const children = withProductionInItsModule(saved?.['modules'], asRecord(saved?.['submodules']) ?? {}, industries);
  return {
    modules: known(saved?.['modules'], nodes.map((node) => node.key)),
    submodules: Object.fromEntries(
      nodes.filter((node) => node.key in children).map((node) => [node.key, known(children[node.key], node.children ?? [])]),
    ),
  };
}

/** Entries that stay whatever the person hid: the owner never loses Configuración. */
const keptEntries = (panel: HideablePanel, isOwner: boolean): readonly string[] =>
  isOwner ? OWNER_KEPT_ENTRIES[panel] : [];

/** What is left without what the person hid. A group left with nothing inside goes too. */
function withoutHiddenItems(items: readonly MenuItem[], hidden: PanelOrder, isOwner: boolean): MenuItem[] {
  const kept = keptEntries(panelOfMenu(items), isOwner);
  const isHidden = (keys: readonly string[] | undefined, item: MenuItem) => {
    const key = panelEntryKey(item);
    return !!key && !!keys?.includes(key) && !kept.includes(key);
  };

  return items.flatMap((item) => {
    if (isHidden(hidden.modules, item)) return [];
    const hiddenChildren = hidden.submodules[panelEntryKey(item) ?? ''];
    if (!item.children?.length || !hiddenChildren?.length) return [item];
    const children = item.children.filter((child) => !isHidden(hiddenChildren, child));
    return children.length ? [{ ...item, children }] : [];
  });
}

/**
 * QUI-1392 · Last step of the menu: takes out what the person hid. It only
 * subtracts from what already passed every other filter, and a menu that would
 * end up empty is shown whole.
 */
export function hideMenuItems(items: readonly MenuItem[], hidden: PanelOrder, isOwner: boolean): MenuItem[] {
  const visible = withoutHiddenItems(items, hidden, isOwner);
  return visible.length ? visible : [...items];
}

/**
 * What the person hid as their menu applies it: when it would be left empty and
 * is shown whole, only what is out of this menu still counts as hidden.
 */
export function appliedPanelHidden(items: readonly MenuItem[], hidden: PanelOrder, isOwner: boolean): PanelOrder {
  if (!items.length || withoutHiddenItems(items, hidden, isOwner).length) return hidden;
  const inMenu = new Map(items.map((item) => [panelEntryKey(item), (item.children ?? []).map(panelEntryKey)]));
  return {
    modules: hidden.modules.filter((key) => !inMenu.has(key)),
    submodules: Object.fromEntries(
      Object.entries(hidden.submodules).map(([key, keys]) => [key, keys.filter((child) => !inMenu.get(key)?.includes(child))]),
    ),
  };
}
