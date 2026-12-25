import type { MenuItem } from '../../shared/components/sidebar/sidebar.component';
import {
  PANEL_ORDER_KEY,
  RECOMMENDED_PANEL_ORDER,
  type PanelOrder,
} from '../../shared/constants/panel-order';

/**
 * QUI-1392 · Order of the STORE_ADMIN panel. Pure functions: they sort what
 * they receive and never add or remove an entry.
 */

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
 * store inside each one.
 */
export function resolvePanelOrder(user: unknown, store: unknown): PanelOrder {
  const sources = [asRecord(user), asRecord(store)];
  const resolve = (recommended: readonly string[], read: (source: Record<string, unknown>) => unknown) => {
    for (const source of sources) {
      const list = source && savedList(read(source), recommended);
      if (list) return withMissing(list, recommended);
    }
    return [...recommended];
  };

  const submodules: Record<string, string[]> = {};
  for (const { key, children } of RECOMMENDED_PANEL_ORDER) {
    if (children) submodules[key] = resolve(children, (source) => asRecord(source['submodules'])?.[key]);
  }
  return {
    modules: resolve(RECOMMENDED_PANEL_ORDER.map((node) => node.key), (source) => source['modules']),
    submodules,
  };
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
