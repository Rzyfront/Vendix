import type { Prisma } from '@prisma/client';
import type { RecipesService } from '../recipes/recipes.service';
import type { StockLevelManager } from '../inventory/shared/services/stock-level-manager.service';
import {
  type BatchClaimPool,
  type SellableStockValidator,
  probeConsumableStock,
  resolveBatchLines,
} from '../recipes/batch-bom-resolver';
import { type UomRef, convertAmount } from '../../../common/money-kernel/uom-conversion';
import { ErrorCodes, VendixHttpException } from '../../../common/errors';

/**
 * Add-on expansion shared by every path that consumes a sold add-on
 * (QUI-1000): the kitchen fire (POS payment, table flows, agenda "send to
 * kitchen"), the stock commit, the linked production order and the
 * scheduled-order production start. Keeping one expansion is what makes the
 * consumption identical whichever path runs first.
 *
 * QUI-1000 R4 — business rule approved by Rafael (30-nov): an add-on ALWAYS
 * consumes the stock of its own component (`component_product_id`), never the
 * ingredients of the component's recipe. That recipe only produces more stock
 * of the component (production); the sale takes the component as a product.
 * Without stock it behaves like any product: the store's oversell policy
 * decides between a negative stock and the "no stock" block.
 */

/**
 * Unit aliases typed by hand across the app (`'unidad'` in recipe yields,
 * `'unit'` in the catalog and in add-ons, `'gr'`, `'lt'`...). Keyed by the
 * lower-cased spelling; the value is the catalog `code`.
 */
const UOM_ALIASES: Readonly<Record<string, string>> = {
  unit: 'unit',
  units: 'unit',
  unidad: 'unit',
  unidades: 'unit',
  und: 'unit',
  unds: 'unit',
  un: 'unit',
  ud: 'unit',
  uds: 'unit',
  u: 'unit',
  g: 'g',
  gr: 'g',
  grs: 'g',
  gramo: 'g',
  gramos: 'g',
  mg: 'mg',
  kg: 'kg',
  kgs: 'kg',
  kilo: 'kg',
  kilos: 'kg',
  kilogramo: 'kg',
  kilogramos: 'kg',
  ml: 'ml',
  mililitro: 'ml',
  mililitros: 'ml',
  cc: 'ml',
  l: 'L',
  lt: 'L',
  lts: 'L',
  litro: 'L',
  litros: 'L',
};

/**
 * QUI-1000 R4 (P2-3) — canonical catalog code of a unit as typed anywhere
 * (`'Unidad'` → `'unit'`, `'gr'` → `'g'`). Unknown spellings come back
 * trimmed and untouched, so a real catalog code is never rewritten.
 */
export function canonicalUomCode(raw: string | null | undefined): string {
  const trimmed = (raw ?? '').trim();
  return UOM_ALIASES[trimmed.toLowerCase()] ?? trimmed;
}

/** Same unit once aliases are resolved (`'unit'` ≡ `'unidad'`, `'L'` ≡ `'lt'`). */
export function sameUomCode(a: string | null | undefined, b: string | null | undefined): boolean {
  return canonicalUomCode(a).toLowerCase() === canonicalUomCode(b).toLowerCase();
}

/**
 * Catalog unit for a code typed anywhere: alias first, then `code`
 * (case-insensitive), then the catalog `name` (`'Unidad'`, `'Litro'`).
 */
export function findCatalogUnit<U extends UomRef>(
  raw: string | null | undefined,
  units: readonly U[],
): U | undefined {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return undefined;
  const code = canonicalUomCode(trimmed);
  const lower = code.toLowerCase();
  return (
    units.find((u) => u.code === code) ??
    units.find((u) => u.code.toLowerCase() === lower) ??
    units.find((u) => (u.name ?? '').trim().toLowerCase() === trimmed.toLowerCase())
  );
}

/**
 * Quantity an add-on really serves on its line (QUI-1000): `per_unit` x the
 * line quantity, `per_line` x 1. Single rule shared by the consumption
 * (`expandProduction`), the KDS ticket (`decorateTicketAddons`) and the
 * fire / verification previews (`loadAddonsByItem`), so what the cook reads
 * is always what inventory deducts.
 */
export function addonServedQuantity(
  quantity: unknown,
  scope: string | null | undefined,
  lineQuantity: unknown,
): number {
  const base = Number(quantity);
  return base * (scope === 'per_unit' ? Number(lineQuantity) || 0 : 1);
}

/**
 * QUI-1000 R2 — the served quantity of a preparation add-on expressed in the
 * unit its recipe yields (250 g on a recipe that yields 1 kg → 0.25 kg), so
 * the KDS can scale the recipe without reading the UoM catalog (`GET
 * /store/uom` needs `inventory:read`, which the kitchen role lacks).
 *
 * - No unit on either side, or the same unit (aliases included): the quantity as is.
 * - Different units of the same dimension: converted with `factor_to_base`.
 * - Unknown unit or different dimension (g vs und): `null` — the KDS shows
 *   the full recipe with a warning, never an invented scale.
 */
export function addonServedInYieldUnit(
  served: number,
  addonUom: string | null | undefined,
  yieldUnit: string | null | undefined,
  units: readonly UomRef[],
): { quantity: number; unit: string } | null {
  const to = (yieldUnit ?? '').trim();
  if (!to || !Number.isFinite(served)) return null;
  const from = (addonUom ?? '').trim();
  // Aliases are the same unit (`'unit'` on the add-on, `'unidad'` on the
  // recipe yield): no catalog needed and never a false `unit_mismatch`.
  if (!from || sameUomCode(from, to)) return { quantity: served, unit: to };
  const fromUnit = findCatalogUnit(from, units);
  const toUnit = findCatalogUnit(to, units);
  if (!fromUnit || !toUnit) return null;
  const quantity = convertAmount(served, fromUnit, toUnit);
  return quantity == null ? null : { quantity, unit: to };
}

/** One consumption line: leaf component x quantity in its stock unit. */
export interface ConsumptionLine {
  product_id: number;
  variant_id: number | null;
  quantity: number;
}

/** Order line with what the expansion needs. */
export interface ProductionLineInput {
  id: number;
  product_id: number | null;
  product_variant_id: number | null;
  quantity: number;
  product_type: string | null;
  inventory_consumed: boolean;
  /**
   * The add-ons of this line were already consumed (`order_items.addons_consumed_at`,
   * claimed by the kitchen fire or by an earlier start). Skipped so they are
   * never deducted twice.
   */
  addons_consumed?: boolean;
  options: Array<{
    scope: 'per_unit' | 'per_line';
    component_type: 'ingredient' | 'recipe' | 'product';
    component_product_id: number;
    component_variant_id: number | null;
    quantity: number;
    /** Unit the add-on quantity is captured in (`order_item_options.uom`). */
    uom?: string | null;
    /** Snapshot name of the add-on, only to name it in a unit error. */
    option_name?: string | null;
  }>;
}

/** Explodes a recipe (id) for N units of its product. */
export type Explode = (
  recipe_id: number,
  units: number,
) => Promise<Array<{ component_product_id: number; quantity: number }>>;
/** Active recipe of the product (exact variant or the base one). */
export type FindRecipe = (product_id: number, variant_id: number | null) => Promise<number | null>;
/**
 * QUI-1000 R4 — the served quantity of an add-on expressed in the stock unit
 * of its component (0.25 kg on a component stocked in g → 250). Returns the
 * quantity untouched when the add-on has no unit, the component declares no
 * stock unit or both are the same unit (aliases included).
 *
 * QUI-1000 R5 — never guesses: a unit of another dimension (250 g on a
 * component stocked in `unit`) or a unit missing from the catalog throws a
 * business error (`OPT_UOM_INCOMPATIBLE` / `OPT_UOM_UNKNOWN`) instead of
 * taking the raw number as stock units. `label` names the add-on in it.
 */
export type AddonToStock = (
  product_id: number,
  quantity: number,
  uom: string | null | undefined,
  label?: string | null,
) => Promise<number>;

/** Result of checking an add-on unit against its component's stock unit. */
export type AddonUomCheck =
  /** Nothing to convert: no unit, no stock unit or the same unit. */
  | { ok: true; from: null; to: null }
  /** Same dimension: convert with `factor_to_base`. */
  | { ok: true; from: UomRef; to: UomRef }
  /** `side` says whose unit is missing from the catalog. */
  | { ok: false; reason: 'unknown'; side: 'addon' | 'stock' }
  | { ok: false; reason: 'incompatible'; from: UomRef; to: UomRef };

/**
 * QUI-1000 R5 — single rule, shared by the consumption and by the add-on
 * form validation, deciding whether an add-on unit can be expressed in the
 * stock unit of its component. Pure: the caller loads the catalog.
 */
export function checkAddonUom(
  addonUom: string | null | undefined,
  stock: { code: string | null | undefined; uom?: UomRef | null },
  units: readonly UomRef[],
): AddonUomCheck {
  const from = (addonUom ?? '').trim();
  const stockCode = (stock.code ?? '').trim();
  if (!from || !stockCode || sameUomCode(from, stockCode)) return { ok: true, from: null, to: null };
  const fromUnit = findCatalogUnit(from, units);
  if (!fromUnit) return { ok: false, reason: 'unknown', side: 'addon' };
  const toUnit = stock.uom ?? findCatalogUnit(stockCode, units);
  if (!toUnit) return { ok: false, reason: 'unknown', side: 'stock' };
  if (String(fromUnit.dimension) !== String(toUnit.dimension)) {
    return { ok: false, reason: 'incompatible', from: fromUnit, to: toUnit };
  }
  return { ok: true, from: fromUnit, to: toUnit };
}

/**
 * QUI-1000 R5 — the business error for an add-on unit that cannot be
 * expressed in its component's stock unit, in plain Spanish for the user.
 */
export function addonUomError(
  check: Extract<AddonUomCheck, { ok: false }>,
  p: { label?: string | null; component?: string | null; addonUom: string; stockUnit: string },
): VendixHttpException {
  const component = (p.component ?? '').trim() || 'su insumo';
  const label = (p.label ?? '').trim() || component;
  if (check.reason === 'incompatible') {
    return new VendixHttpException(
      ErrorCodes.OPT_UOM_INCOMPATIBLE,
      `La adición «${label}» usa la unidad ${p.addonUom}, incompatible con la unidad de inventario del insumo «${component}» (${p.stockUnit}). Corrige la adición.`,
      { addon: label, component, addon_uom: p.addonUom, stock_unit: p.stockUnit },
    );
  }
  return new VendixHttpException(
    ErrorCodes.OPT_UOM_UNKNOWN,
    check.side === 'addon'
      ? `La adición «${label}» usa la unidad «${p.addonUom}», que no existe en el catálogo de unidades. Corrige la adición.`
      : `El insumo «${component}» tiene la unidad de inventario «${p.stockUnit}», que no existe en el catálogo de unidades: no se puede convertir la adición «${label}» (${p.addonUom}). Corrige la unidad del insumo o de la adición.`,
    { addon: label, component, addon_uom: p.addonUom, stock_unit: p.stockUnit },
  );
}

/**
 * QUI-1000 R5 — stock is an integer of the stock unit (`stock_levels.quantity_*`
 * are `Int`). Same rule as every other sale line (money kernel: `round` after
 * `toFixed(6)` so binary noise never moves the rounding).
 */
function toStockInteger(quantity: number): number {
  return Math.round(Number(quantity.toFixed(6)));
}

/**
 * Single expansion (S4): base recipe of the line (if `prepared` with a recipe
 * and not yet consumed) + add-ons. An add-on ALWAYS consumes its own component
 * (`component_product_id`) as a product, whatever its `component_type`
 * (QUI-1000 R4): the component's recipe is never exploded here — it only
 * produces stock of the component. `per_unit` x line quantity, `per_line` x 1,
 * converted to the component's stock unit by `addonToStock`. Returns the
 * consolidated consumption, the add-on part alone (so callers can apply the
 * product oversell policy to it) and the lines whose dish ends up consumed
 * (marked so delivery does not deduct it again).
 */
export async function expandProduction(
  lines: ProductionLineInput[],
  findRecipe: FindRecipe,
  explode: Explode,
  addonToStock?: AddonToStock,
): Promise<{
  consumption: ConsumptionLine[];
  addon_consumption: ConsumptionLine[];
  consumed_line_ids: number[];
}> {
  const totals = new Map<string, ConsumptionLine>();
  const addonTotals = new Map<string, ConsumptionLine>();
  const addTo = (
    bucket: Map<string, ConsumptionLine>,
    product_id: number,
    variant_id: number | null,
    quantity: number,
  ) => {
    if (!Number.isFinite(quantity) || quantity <= 0) return;
    const key = `${product_id}:${variant_id ?? 'base'}`;
    const current = bucket.get(key);
    if (current) current.quantity += quantity;
    else bucket.set(key, { product_id, variant_id, quantity });
  };
  const consumed_line_ids: number[] = [];

  for (const line of lines) {
    const qty = Number(line.quantity) || 0;
    if (qty <= 0) continue;

    if (line.product_id && line.product_type === 'prepared' && !line.inventory_consumed) {
      const recipe_id = await findRecipe(line.product_id, line.product_variant_id);
      if (recipe_id) {
        for (const leaf of await explode(recipe_id, qty)) addTo(totals, leaf.component_product_id, null, leaf.quantity);
        consumed_line_ids.push(line.id);
      }
    }

    if (line.addons_consumed) continue;
    for (const option of line.options) {
      const served = addonServedQuantity(option.quantity, option.scope, qty);
      const units = addonToStock
        ? await addonToStock(option.component_product_id, served, option.uom, option.option_name)
        : served;
      addTo(totals, option.component_product_id, option.component_variant_id, units);
      addTo(addonTotals, option.component_product_id, option.component_variant_id, units);
    }
  }

  // Stock in whole units of the stock unit (`Int` columns), same rounding as
  // any sale line. QUI-1000 R5 — an add-on is never rounded away: a row that
  // carries add-on demand takes at least 1 stock unit (250 g on a component
  // stocked in kg → 1 kg, like a weighed line under half a kg), because the
  // callers already sealed `addons_consumed_at` and a 0 would never be
  // deducted. Rows of the dish recipe alone keep the previous rounding.
  const rounded = (bucket: Map<string, ConsumptionLine>) =>
    [...bucket.entries()]
      .map(([key, c]) => {
        const quantity = toStockInteger(c.quantity);
        const fromAddon = (addonTotals.get(key)?.quantity ?? 0) > 0;
        return { ...c, quantity: fromAddon && quantity < 1 ? 1 : quantity };
      })
      .filter((c) => c.quantity > 0);
  return { consumption: rounded(totals), addon_consumption: rounded(addonTotals), consumed_line_ids };
}

/**
 * QUI-1000 R4 — converts an add-on quantity to its component's stock unit.
 * One read of the components' stock unit per product (cached for the
 * operation) and at most one read of the global UoM catalog.
 *
 * QUI-1000 R5 — `strict` (default) throws the business error of
 * `checkAddonUom` on an incompatible or unknown unit, so the consuming
 * transaction rolls back (including its `addons_consumed_at` claim). Only
 * read-only previews pass `strict: false`: the add-on is left out (NaN is
 * skipped by `expandProduction`), never counted with a guessed unit.
 */
export function createAddonStockConverter(
  client: Prisma.TransactionClient,
  opts: { strict?: boolean } = {},
): AddonToStock {
  const strict = opts.strict !== false;
  let catalog: Promise<UomRef[]> | null = null;
  const loadCatalog = () =>
    (catalog ??= client.units_of_measure
      .findMany({
        where: { is_active: true },
        select: { code: true, name: true, dimension: true, factor_to_base: true },
      })
      .then((rows) => rows as UomRef[]));
  type StockUnit = { uom: UomRef | null; code: string | null; name: string | null };
  const stockUnitOf = new Map<number, Promise<StockUnit>>();
  const loadStockUnit = (product_id: number) => {
    let pending = stockUnitOf.get(product_id);
    if (!pending) {
      pending = client.products
        .findFirst({
          where: { id: product_id },
          select: {
            name: true,
            stock_unit: true,
            stock_uom: { select: { code: true, name: true, dimension: true, factor_to_base: true } },
          },
        })
        .then((p) => ({
          uom: (p?.stock_uom as UomRef | null | undefined) ?? null,
          code: p?.stock_uom?.code ?? p?.stock_unit ?? null,
          name: p?.name ?? null,
        }));
      stockUnitOf.set(product_id, pending);
    }
    return pending;
  };
  return async (product_id, quantity, uom, label) => {
    const from = (uom ?? '').trim();
    if (!from || !Number.isFinite(quantity)) return quantity;
    const stock = await loadStockUnit(product_id);
    if (!stock.code || sameUomCode(from, stock.code)) return quantity;
    const check = checkAddonUom(from, stock, await loadCatalog());
    if (check.ok && !check.from) return quantity;
    const converted = check.ok ? convertAmount(quantity, check.from!, check.to!) : null;
    if (converted != null) return converted;
    if (!strict) return Number.NaN;
    // A same-dimension pair that still does not convert has a broken factor.
    const failure: Extract<AddonUomCheck, { ok: false }> = check.ok
      ? { ok: false, reason: 'incompatible', from: check.from!, to: check.to! }
      : check;
    throw addonUomError(failure, { label, component: stock.name, addonUom: from, stockUnit: stock.code });
  };
}

/**
 * Resolvers for one consuming operation (one fire or one production start).
 * `pool` is shared by every line of the operation, so two lines cannot take
 * the same batch stock (QUI-990 / QUI-1000). Stock is read through the same
 * source the no-overselling guard uses.
 */
export function createBatchAwareExploders(args: {
  recipes: Pick<RecipesService, 'explodeBom'>;
  stockValidator: SellableStockValidator;
  /** Picks the location the line consumes from (caps the batch stock taken). */
  stockLevelManager: Pick<StockLevelManager, 'getDefaultLocationForProduct'>;
  client: Prisma.TransactionClient;
  pool: BatchClaimPool;
  /** Reuse one converter across operations of the same transaction (its cache). */
  addonToStock?: AddonToStock;
}): { findRecipe: FindRecipe; explode: Explode; addonToStock: AddonToStock } {
  const { recipes, client, pool } = args;
  const deps = {
    getAvailable: (product_id: number) =>
      probeConsumableStock(args.stockValidator, args.stockLevelManager, product_id, client),
    explode: (recipe_id: number, units: number) =>
      recipes.explodeBom(recipe_id, { [recipe_id]: units }, client, { stopAtBatchProduced: true }),
  };
  const findRecipe: FindRecipe = async (product_id, variant_id) => {
    const rows = await client.recipes.findMany({
      where: { product_id, is_active: true },
      select: { id: true, product_variant_id: true },
    });
    const exact = variant_id != null ? rows.find((r) => r.product_variant_id === variant_id) : undefined;
    return (exact ?? rows.find((r) => r.product_variant_id == null))?.id ?? null;
  };
  const explode: Explode = async (recipe_id, units) =>
    resolveBatchLines(await deps.explode(recipe_id, units), 1, pool, deps);
  return { findRecipe, explode, addonToStock: args.addonToStock ?? createAddonStockConverter(client) };
}
