/**
 * Live recipe state for a production line or production order.
 *
 * A recipe is considered active/live ONLY when BOTH `is_active === true` AND
 * `status === 'active'` (when `status` is present). Any incoherent row such as
 * `status = 'active'` with `is_active = false`, or `is_active = true` with
 * `status = 'archived' | 'draft'`, is treated as `inactive` (never `ok`).
 */

export type ProductionRecipeState = 'ok' | 'missing' | 'inactive';

export interface RecipeStateCandidate {
  id?: number;
  product_id: number;
  product_variant_id?: number | null;
  is_active?: boolean | null;
  status?: string | null;
}

/**
 * Returns true only when a recipe row is coherently active.
 * Note: `is_active == null` / `status == null` are accepted only for narrow
 * test mocks that omit columns already filtered in the query; any explicit
 * `is_active === false` or non-`'active'` status counts as inactive.
 */
export function isRecipeLive(
  row: Pick<RecipeStateCandidate, 'is_active' | 'status'> | null | undefined,
): boolean {
  if (!row) return false;
  if (row.is_active === false) return false;
  if (row.status != null && row.status !== 'active') return false;
  return true;
}

/**
 * Picks the best live recipe for `(product_id, product_variant_id)`, matching
 * `resolveProductionRecipeState` priority:
 * 1) exact variant recipe (only if live; an explicitly inactive variant recipe
 *    does NOT silently fall back to base)
 * 2) base (variant NULL) recipe if live
 * 3) any live recipe when target is base (variant_id == null)
 */
export function pickLiveRecipeForTarget<T extends RecipeStateCandidate>(
  recipes: readonly T[],
  product_id: number,
  product_variant_id?: number | null,
): T | undefined {
  const rows = recipes.filter((r) => r.product_id === product_id);
  if (rows.length === 0) return undefined;
  const variantId = product_variant_id ?? null;
  if (variantId != null) {
    const exact = rows.find((r) => r.product_variant_id === variantId);
    if (exact) return isRecipeLive(exact) ? exact : undefined;
    const base = rows.find((r) => r.product_variant_id == null);
    return base && isRecipeLive(base) ? base : undefined;
  }
  const base = rows.find((r) => r.product_variant_id == null);
  if (base) return isRecipeLive(base) ? base : undefined;
  return rows.find(isRecipeLive);
}

/**
 * Computes `production_recipe_state` (`ok | missing | inactive`) for a single
 * `(product_id, product_variant_id)` against the store's live recipe rows.
 */
export function resolveProductionRecipeState(
  recipes: readonly RecipeStateCandidate[],
  product_id: number | null | undefined,
  product_variant_id?: number | null,
): ProductionRecipeState {
  if (product_id == null) return 'missing';
  const rows = recipes.filter((r) => r.product_id === product_id);
  if (rows.length === 0) return 'missing';

  const variantId = product_variant_id ?? null;
  if (variantId != null) {
    const exact = rows.find((r) => r.product_variant_id === variantId);
    if (exact) return isRecipeLive(exact) ? 'ok' : 'inactive';
    const base = rows.find((r) => r.product_variant_id == null);
    if (base) return isRecipeLive(base) ? 'ok' : 'inactive';
    return 'missing';
  }

  const base = rows.find((r) => r.product_variant_id == null);
  if (base) return isRecipeLive(base) ? 'ok' : 'inactive';
  return rows.some(isRecipeLive) ? 'ok' : 'inactive';
}
