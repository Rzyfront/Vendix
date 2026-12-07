import { storeIsRestaurant } from '@common/helpers/industry-capabilities.helper';

/**
 * QUI-432 — availability of a combo computed from the products it includes.
 *
 * Outside restaurants a combo does not track its own stock: selling it deducts
 * each component of its active BASE recipe (`OrderStockCommitService
 * .commitComboComponents`). The storefront, the cart, the checkout and the POS
 * therefore read the combo's availability from those components:
 *
 *   available = min over tracked components of
 *               floor(component quantity_available / quantity per combo)
 *
 * The explosion mirrors `RecipesService.explodeBom` (same yield and waste
 * arithmetic, nested recipes recurse, batch-produced preparations are leaves —
 * exactly what the commit's batch-aware exploder consumes first).
 *
 * Restaurants keep their kitchen flow: the helper returns nothing for them, so
 * every caller keeps today's behavior. Combos without an active recipe or with
 * an empty one are absent too (the commit also keeps today's behavior there).
 *
 * `db` is any Prisma client (store, ecommerce or a transaction); every query
 * also filters by `store_id` explicitly.
 */

/** One product a combo consumes, per ONE unit of the combo. */
export interface ComboLeaf {
  product_id: number;
  name: string;
  quantity: number;
  track_inventory: boolean;
  product_type: string | null;
}

export interface ComboAvailability {
  /**
   * Whole combos that can be sold with the components in stock; `null` when
   * no component tracks inventory (always available).
   */
  available: number | null;
  /** Components per ONE combo, aggregated by product. */
  leaves: ComboLeaf[];
  /** Name of the component that limits the availability (when tracked). */
  limiting_component: string | null;
}

interface RecipeRow {
  yield_quantity: unknown;
  waste_percent: unknown;
  items: Array<{
    component_product_id: number;
    quantity: unknown;
    waste_percent: unknown;
    waste_mode: string | null;
    waste_absolute: unknown;
    component_product: {
      id: number;
      name: string | null;
      track_inventory: boolean | null;
      product_type?: string | null;
      is_batch_produced: boolean | null;
    } | null;
  }>;
}

const MAX_DEPTH = 8;

/**
 * Loads, per combo product id, the products ONE combo consumes. Only combos of
 * a store that is not a restaurant, with an active base recipe that explodes
 * to at least one component, appear in the result.
 */
export async function loadComboLeaves(
  db: any,
  storeId: number,
  productIds: number[],
): Promise<Map<number, ComboLeaf[]>> {
  const result = new Map<number, ComboLeaf[]>();
  const ids = [...new Set(productIds.filter((id) => Number.isInteger(id)))];
  if (!ids.length || !storeId) return result;

  const store = await db.stores.findFirst({
    where: { id: storeId },
    select: { industries: true },
  });
  if (!store || storeIsRestaurant(store.industries)) return result;

  const combos: Array<{ id: number }> = await db.products.findMany({
    where: { id: { in: ids }, store_id: storeId, is_combo: true },
    select: { id: true },
  });
  if (!combos.length) return result;

  const recipeByProduct = new Map<number, RecipeRow | null>();
  const ensureLoaded = async (productIdsToLoad: number[]) => {
    const missing = productIdsToLoad.filter((id) => !recipeByProduct.has(id));
    if (!missing.length) return;
    const rows: Array<RecipeRow & { product_id: number }> =
      await db.recipes.findMany({
        where: {
          store_id: storeId,
          product_id: { in: missing },
          product_variant_id: null,
          is_active: true,
        },
        orderBy: { id: 'asc' },
        select: {
          product_id: true,
          yield_quantity: true,
          waste_percent: true,
          items: {
            select: {
              component_product_id: true,
              quantity: true,
              waste_percent: true,
              waste_mode: true,
              waste_absolute: true,
              component_product: {
                select: {
                  id: true,
                  name: true,
                  track_inventory: true,
                  product_type: true,
                  is_batch_produced: true,
                },
              },
            },
          },
        },
      });
    for (const id of missing) recipeByProduct.set(id, null);
    for (const row of rows) {
      if (recipeByProduct.get(row.product_id) == null) {
        recipeByProduct.set(row.product_id, row);
      }
    }
  };

  const explode = async (
    productId: number,
    multiplier: number,
    path: Set<number>,
    depth: number,
    leaves: Map<number, ComboLeaf>,
  ): Promise<void> => {
    if (depth >= MAX_DEPTH) return;
    const recipe = recipeByProduct.get(productId);
    if (!recipe) return;
    const recipeWaste = Number(recipe.waste_percent ?? 0);
    const yieldQty = Number(recipe.yield_quantity);
    const effectiveYield =
      yieldQty > 0 ? yieldQty * (1 - recipeWaste / 100) : 0;
    if (!(effectiveYield > 0)) return;

    await ensureLoaded(recipe.items.map((i) => i.component_product_id));
    for (const item of recipe.items) {
      const baseQty = Number(item.quantity);
      const perYield =
        item.waste_mode === 'absolute'
          ? baseQty + (Number(item.waste_absolute ?? 0) || 0)
          : baseQty * (1 + Number(item.waste_percent ?? 0) / 100);
      const scaled = (perYield * multiplier) / effectiveYield;
      if (!Number.isFinite(scaled) || scaled <= 0) continue;

      const componentId = item.component_product_id;
      const child = recipeByProduct.get(componentId);
      const isLeaf =
        !child ||
        item.component_product?.is_batch_produced === true ||
        path.has(componentId);
      if (!isLeaf) {
        const nextPath = new Set(path).add(componentId);
        await explode(componentId, scaled, nextPath, depth + 1, leaves);
        continue;
      }
      const existing = leaves.get(componentId);
      if (existing) {
        existing.quantity += scaled;
      } else {
        leaves.set(componentId, {
          product_id: componentId,
          name: item.component_product?.name ?? `#${componentId}`,
          quantity: scaled,
          track_inventory: item.component_product?.track_inventory === true,
          product_type: item.component_product?.product_type ?? null,
        });
      }
    }
  };

  await ensureLoaded(combos.map((c) => c.id));
  for (const combo of combos) {
    const leaves = new Map<number, ComboLeaf>();
    await explode(combo.id, 1, new Set([combo.id]), 0, leaves);
    const list = [...leaves.values()]
      .map((leaf) => ({ ...leaf, quantity: Number(leaf.quantity.toFixed(6)) }))
      .filter((leaf) => leaf.quantity > 0);
    if (list.length) result.set(combo.id, list);
  }
  return result;
}

/**
 * Availability of each combo in `productIds` (see the module doc). Stock is
 * the sum of `quantity_available` (on hand minus reservations) of the base
 * product, optionally narrowed by `stockLevelsWhere` (the POS display scope,
 * `displayableStockLevelsWhere`).
 */
export async function resolveComboAvailability(
  db: any,
  storeId: number,
  productIds: number[],
  opts: { stockLevelsWhere?: Record<string, unknown> | null } = {},
): Promise<Map<number, ComboAvailability>> {
  const result = new Map<number, ComboAvailability>();
  const leavesByCombo = await loadComboLeaves(db, storeId, productIds);
  if (!leavesByCombo.size) return result;

  const trackedIds = new Set<number>();
  for (const leaves of leavesByCombo.values()) {
    for (const leaf of leaves) if (leaf.track_inventory) trackedIds.add(leaf.product_id);
  }
  const stockByProduct = new Map<number, number>();
  if (trackedIds.size) {
    const rows: Array<{ product_id: number; quantity_available: number | null }> =
      await db.stock_levels.findMany({
        where: {
          ...(opts.stockLevelsWhere ?? {}),
          product_id: { in: [...trackedIds] },
          product_variant_id: null,
        },
        select: { product_id: true, quantity_available: true },
      });
    for (const row of rows) {
      stockByProduct.set(
        row.product_id,
        (stockByProduct.get(row.product_id) ?? 0) + Number(row.quantity_available ?? 0),
      );
    }
  }

  for (const [comboId, leaves] of leavesByCombo) {
    let available: number | null = null;
    let limiting: string | null = null;
    for (const leaf of leaves) {
      if (!leaf.track_inventory) continue;
      const stock = Math.max(0, stockByProduct.get(leaf.product_id) ?? 0);
      // Tolerance for decimal recipe quantities (0.333333 × 3 = 0.999999).
      const units = Math.floor(stock / leaf.quantity + 1e-9);
      if (available === null || units < available) {
        available = units;
        limiting = leaf.name;
      }
    }
    result.set(comboId, { available, leaves, limiting_component: limiting });
  }
  return result;
}
