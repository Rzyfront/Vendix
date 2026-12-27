import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { RecipesBulkImportHandler } from '../../bulk-import/handlers/recipes-bulk-import.handler';
import type {
  ApplyCtx,
  ImportValidateScope,
  RevertCtx,
  RowGroup,
} from '../contracts/import-target-handler.types';
import {
  IMPORT_TARGET_MOVEMENTS,
  type FieldSpec,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunItem as ImportRunItemV2,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
} from '../contracts/imports-contract';
import {
  BulkImportTargetAdapter,
  type BulkImportUndoItem,
  type BulkImportUndoOutcome,
  computeImportAfterHash,
  type BulkImportTargetAdapterConfig,
} from './bulk-import-target.adapter';
import {
  contextStoreId,
  declareReferences,
  EXISTING_MATCH_ISSUE_CODES,
  fieldsFromProfile,
  isEmptyValue,
  keyValue,
  rowError,
  settleValidation,
  toNumberOrNull,
} from './import-adapter.helpers';
import { importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { RevertItemReference } from '../revert/posterior-activity.probe';

/**
 * Movements of the recipes target (§3.1, `IMPORT_TARGET_MOVEMENTS`). `update`
 * replaces the ingredients.
 */
export const RECIPES_IMPORT_MOVEMENTS: readonly MovementKind[] =
  IMPORT_TARGET_MOVEMENTS.recipes;

/** Same unit pattern the writer enforces (`RecipesBulkImportHandler`). */
const YIELD_UNIT_RE = /^[\p{L}0-9_\-/().\s]+$/u;

/**
 * One staging row is one ingredient line; the writer groups the lines of a
 * recipe by its final product (and variant). Keys are the writer's canonical
 * keys (`BULK_ENTITY_PROFILES.recipes`).
 */
export const RECIPES_IMPORT_FIELDS: readonly FieldSpec[] = fieldsFromProfile(
  'recipes',
  [
    {
      key: 'recipe_product_sku',
      label: 'SKU del producto final',
      type: 'string',
      max_length: 100,
      examples: ['HAMB-01'],
    },
    {
      key: 'recipe_product_name',
      label: 'Producto final',
      type: 'reference',
      max_length: 255,
      examples: ['Hamburguesa clásica'],
    },
    {
      key: 'variant_sku',
      label: 'SKU de la variante',
      type: 'string',
      max_length: 100,
      description: 'Solo si el producto final tiene variantes.',
    },
    {
      key: 'yield_quantity',
      label: 'Rendimiento',
      type: 'number',
      examples: ['1'],
    },
    {
      key: 'yield_unit',
      label: 'Unidad de rendimiento',
      type: 'string',
      max_length: 20,
      examples: ['porcion'],
    },
    { key: 'waste_percent', label: 'Merma de la receta (%)', type: 'percent' },
    { key: 'preparation_notes', label: 'Preparación', type: 'text' },
    {
      key: 'component_sku',
      label: 'SKU del insumo',
      type: 'string',
      max_length: 100,
      examples: ['CARNE-150'],
    },
    {
      key: 'component_name',
      label: 'Insumo',
      type: 'reference',
      max_length: 255,
      examples: ['Carne de res 150 g'],
    },
    {
      key: 'quantity',
      label: 'Cantidad',
      type: 'number',
      required: true,
      examples: ['1', '0.15'],
    },
    {
      key: 'component_waste_percent',
      label: 'Merma del insumo (%)',
      type: 'percent',
    },
    {
      key: 'waste_mode',
      label: 'Modo de merma',
      type: 'string',
      examples: ['percent', 'absolute'],
    },
    { key: 'waste_absolute', label: 'Merma absoluta', type: 'number' },
    { key: 'is_optional', label: 'Opcional', type: 'boolean' },
    { key: 'notes', label: 'Notas del insumo', type: 'text' },
  ],
);

/**
 * Receta → producto final e insumos. Both are products: they load first
 * (`dependsOn: ['products']`) and must exist; the recipes writer never
 * creates products, so a missing one fails the row.
 */
export const RECIPES_IMPORT_RELATIONS: readonly RelationSpec[] = [
  {
    field: 'recipe_product_sku',
    target: 'products',
    target_field: 'sku',
    cardinality: 'many_to_one',
    on_missing: 'error',
  },
  {
    field: 'recipe_product_name',
    target: 'products',
    target_field: 'name',
    cardinality: 'many_to_one',
    on_missing: 'error',
  },
  {
    field: 'component_sku',
    target: 'products',
    target_field: 'sku',
    cardinality: 'many_to_one',
    on_missing: 'error',
  },
  {
    field: 'component_name',
    target: 'products',
    target_field: 'name',
    cardinality: 'many_to_one',
    on_missing: 'error',
  },
];

/** Virtual field of `before`: the ingredient lines replaced by an update. */
export const RECIPE_ITEMS_FIELD = 'items';

export const RECIPES_IMPORT_TARGET_CONFIG: BulkImportTargetAdapterConfig = {
  key: 'recipes',
  movements: RECIPES_IMPORT_MOVEMENTS,
  fields: RECIPES_IMPORT_FIELDS,
  relations: RECIPES_IMPORT_RELATIONS,
  // The menu of the same file may create the final product: products → platos → recetas.
  dependsOn: ['products', 'menu_items'],
  // An ingredient line: final product (+ variant) + ingredient. The same
  // ingredient twice in one recipe is the writer's DUPLICATE_RECIPE_COMPONENT.
  matchKeys: [
    ['recipe_product_sku', 'variant_sku', 'component_sku'],
    ['recipe_product_name', 'variant_sku', 'component_name'],
  ],
  optionalMatchFields: ['variant_sku'],
  // No `matchColumns`: the recipe is found through its product (validateRows).
  model: 'recipes',
  // Update replaces ingredients only; recipe columns are not tracked.
  columns: ['status', 'is_active'],
  archive: () => ({ status: 'archived', is_active: false }),
  // §9.2: a recipe already produced is not archived.
  dependents: [
    {
      model: 'production_orders',
      foreignKey: 'recipe_id',
      label: 'órdenes de producción',
    },
  ],
};

/** Canonical ingredient line stored in `before.items` and hashed after. */
export interface RecipeItemSnapshot {
  component_product_id: number;
  quantity: string;
  waste_percent: string;
  waste_mode: string;
  waste_absolute: string;
  is_optional: boolean;
  notes: string | null;
}

interface RecipeItemRecord {
  component_product_id: number;
  quantity: unknown;
  waste_percent: unknown;
  waste_mode: unknown;
  waste_absolute: unknown;
  is_optional: boolean;
  notes: string | null;
}

/** Store-scoped delegates the recipes adapter reads and writes. */
interface RecipesClient {
  recipes: {
    findMany(args: Record<string, unknown>): Promise<
      {
        id: number;
        product_id: number;
        product_variant_id: number | null;
        items?: RecipeItemRecord[];
      }[]
    >;
    updateMany(args: Record<string, unknown>): Promise<{ count: number }>;
  };
  recipe_items: {
    deleteMany(args: Record<string, unknown>): Promise<{ count: number }>;
    createMany(args: Record<string, unknown>): Promise<{ count: number }>;
  };
  products: {
    findMany(args: Record<string, unknown>): Promise<
      {
        id: number;
        sku: string | null;
        name: string;
        product_variants: {
          id: number;
          sku: string | null;
          name: string | null;
        }[];
      }[]
    >;
  };
}

const decimalText = (value: unknown): string =>
  value === null || value === undefined ? '0' : String(value);

/** Canonical, order-independent form of a recipe's ingredient lines. */
export function snapshotRecipeItems(
  items: readonly RecipeItemRecord[],
): RecipeItemSnapshot[] {
  return items
    .map((item) => ({
      component_product_id: Number(item.component_product_id),
      quantity: decimalText(item.quantity),
      waste_percent: decimalText(item.waste_percent),
      waste_mode: String(item.waste_mode ?? 'percent'),
      waste_absolute: decimalText(item.waste_absolute),
      is_optional: Boolean(item.is_optional),
      notes: item.notes ?? null,
    }))
    .sort((a, b) => a.component_product_id - b.component_product_id);
}

const ITEMS_SELECT = {
  select: {
    component_product_id: true,
    quantity: true,
    waste_percent: true,
    waste_mode: true,
    waste_absolute: true,
    is_optional: true,
    notes: true,
  },
};

/**
 * Recipes target of the universal importer (T0.4 · S4, S7): wraps
 * `RecipesBulkImportHandler` (writer `RecipesService.create/replaceItems`)
 * without touching it.
 *
 * - Relations: receta → producto final e insumos (products, `dependsOn`).
 * - Existing recipe: through its final product (SKU or name) and variant.
 * - `before` of an update is the ingredient list (`items`), the only thing the
 *   writer replaces; undo restores it while nobody changed the recipe after.
 * - Created → archived (`status: 'archived'`, inactive) unless produced.
 */
export class RecipesImportTargetAdapter extends BulkImportTargetAdapter {
  constructor(handler: RecipesBulkImportHandler, prisma: StorePrismaService) {
    super(handler, prisma, RECIPES_IMPORT_TARGET_CONFIG);
  }

  // ─── Revalidation (§4.2) ──────────────────────────────────────────────────

  protected override validateRowData(row: ImportStagingRow): ImportRowIssue[] {
    const issues: ImportRowIssue[] = [];
    const data = row.data;

    if (
      isEmptyValue(data.recipe_product_sku) &&
      isEmptyValue(data.recipe_product_name)
    ) {
      issues.push(
        rowError(
          'recipe_product_name',
          'recipe_product_required',
          'Indica el producto final de la receta (SKU o nombre).',
        ),
      );
    }
    if (isEmptyValue(data.component_sku) && isEmptyValue(data.component_name)) {
      issues.push(
        rowError(
          'component_name',
          'component_required',
          'Indica el insumo (SKU o nombre).',
        ),
      );
    }
    const quantity = toNumberOrNull(data.quantity);
    if (quantity !== null && quantity < 0.0001) {
      issues.push(
        rowError(
          'quantity',
          'invalid_ingredient_quantity',
          'La cantidad del insumo debe ser mayor o igual a 0,0001.',
        ),
      );
    }
    const yieldQuantity = toNumberOrNull(data.yield_quantity);
    if (yieldQuantity !== null && yieldQuantity <= 0) {
      issues.push(
        rowError(
          'yield_quantity',
          'invalid_yield_quantity',
          'El rendimiento de la receta debe ser mayor que 0.',
        ),
      );
    }
    if (
      !isEmptyValue(data.yield_unit) &&
      !YIELD_UNIT_RE.test(String(data.yield_unit).trim())
    ) {
      issues.push(
        rowError(
          'yield_unit',
          'invalid_yield_unit',
          `Unidad de rendimiento inválida «${String(data.yield_unit)}».`,
        ),
      );
    }
    const waste = toNumberOrNull(data.waste_percent);
    if (waste !== null && (waste < 0 || waste > 100)) {
      issues.push(
        rowError(
          'waste_percent',
          'invalid_waste_percent',
          'La merma de la receta debe estar entre 0 y 100.',
        ),
      );
    }
    const sameSku =
      keyValue(data.recipe_product_sku) !== null &&
      keyValue(data.recipe_product_sku) === keyValue(data.component_sku);
    const sameName =
      keyValue(data.recipe_product_name) !== null &&
      keyValue(data.recipe_product_name) === keyValue(data.component_name);
    if (sameSku || sameName) {
      issues.push(
        rowError(
          'component_name',
          'recipe_self_reference',
          'La receta no puede usar su propio producto como insumo.',
        ),
      );
    }
    return issues;
  }

  /**
   * Base revalidation, then the existing recipe of each line through its final
   * product: the base has no store column to match recipes by.
   */
  override async validateRows(
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    const validations = await super.validateRows(rows, scope);
    const dataById = new Map<number, Record<string, unknown>>(
      rows.map((r) => [r.id, r.data]),
    );
    const pending = validations.filter(
      (v) => v.action !== 'skip' && dataById.has(v.row_id),
    );
    if (pending.length === 0) return validations;

    const existing = await this.findExistingRecipes(
      pending.map((v) => dataById.get(v.row_id)!),
    );
    return validations.map((validation) => {
      const data = dataById.get(validation.row_id);
      if (!data || validation.action === 'skip') return validation;
      const existingId = existing.get(this.recipeKey(data)) ?? null;
      const issues = validation.issues.filter(
        (i) => !EXISTING_MATCH_ISSUE_CODES.has(i.code),
      );
      if (scope.movement === 'update' && existingId === null) {
        issues.push(
          rowError(
            'recipe_product_name',
            'not_found_for_update',
            'No existe una receta de este producto para actualizar.',
          ),
        );
      }
      if (scope.movement === 'create' && existingId !== null) {
        issues.push({
          field: 'recipe_product_name',
          code: 'exists_in_store',
          message: 'Este producto ya tiene receta en la tienda.',
          severity: 'warning',
        });
      }
      return settleValidation({
        ...validation,
        issues,
        existing_id: existingId,
        // `settleValidation` turns it into 'error' when an error remains.
        action:
          existingId !== null && scope.movement !== 'create'
            ? 'update'
            : 'create',
      });
    });
  }

  /**
   * One group per recipe, so neither a page nor «Dividir» (§12.1) leaves part
   * of its ingredients out. As the writer: the final product by SKU, else by
   * name, and its variant. A line with only the name goes with the SKU another
   * line of the sheet gives that name. Lines with an error stay in their
   * recipe, but never head it: they do not drag the others.
   */
  async previewTree(rows: ImportStagingRow[]): Promise<readonly RowGroup[]> {
    const skuOf = new Map<string, string>();
    for (const { data } of rows) {
      const sku = keyValue(data.recipe_product_sku);
      const name = keyValue(data.recipe_product_name);
      if (sku && name && !skuOf.has(name)) skuOf.set(name, sku);
    }
    const recipes = new Map<string, ImportStagingRow[]>();
    for (const row of rows) {
      const name = keyValue(row.data.recipe_product_name);
      const sku = keyValue(row.data.recipe_product_sku) ?? (name ? skuOf.get(name) : undefined);
      const key = sku || name ? JSON.stringify([sku ? 'sku' : 'name', sku ?? name, keyValue(row.data.variant_sku)]) : `row:${row.id}`;
      const lines = recipes.get(key);
      if (lines) lines.push(row);
      else recipes.set(key, [row]);
    }
    return [...recipes.values()].map((lines) => {
      const head = lines.find((row) => row.status !== 'error') ?? lines[0];
      return { head_row_id: head.id, group_key: head.row_ref, row_ids: lines.map((row) => row.id) };
    });
  }

  /**
   * Final product of each line as the writer finds it (SKU, else name), read
   * in the page: `key` is the one it groups the lines by.
   */
  async finalProducts(
    lines: readonly Record<string, unknown>[],
    ctx: ApplyCtx,
  ): Promise<({ key: string; product_id: number; variant_id: number | null | undefined } | null)[]> {
    const typed = (field: string) => [...new Set(lines.flatMap((data) => keyValue(data[field]) ?? []))];
    const products = await ctx.tx.products.findMany({
      where: {
        store_id: ctx.snapshot.store_id,
        state: { not: 'archived' },
        OR: [
          ...typed('recipe_product_sku').map((sku) => ({ sku: { equals: sku, mode: 'insensitive' as const } })),
          ...typed('recipe_product_name').map((name) => ({ name: { equals: name, mode: 'insensitive' as const } })),
        ],
      },
      select: { id: true, sku: true, name: true, product_variants: { select: { id: true, sku: true, name: true } } },
    });
    return lines.map((data) => {
      const [sku, name, variant] = [keyValue(data.recipe_product_sku), keyValue(data.recipe_product_name), keyValue(data.variant_sku)];
      const product =
        (sku ? products.find((p) => keyValue(p.sku) === sku) : undefined) ??
        (name ? products.find((p) => keyValue(p.name) === name) : undefined);
      if (!product) return null;
      const found = product.product_variants.find((v) => keyValue(v.sku) === variant || keyValue(v.name) === variant);
      return { key: `${product.id}|${variant ?? ''}`, product_id: product.id, variant_id: variant ? found?.id : null };
    });
  }

  /** `sku|name|variant` of the line's recipe, as typed. */
  private recipeKey(data: Record<string, unknown>): string {
    return [
      keyValue(data.recipe_product_sku) ?? '',
      keyValue(data.recipe_product_name) ?? '',
      keyValue(data.variant_sku) ?? '',
    ].join('\u0000');
  }

  /**
   * Recipe id per `recipeKey`, matching the writer: the final product by SKU
   * first, then by name (non-archived); a variant by SKU or name.
   */
  private async findExistingRecipes(
    lines: Record<string, unknown>[],
  ): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    const skus = new Set<string>();
    const names = new Set<string>();
    for (const data of lines) {
      const sku = keyValue(data.recipe_product_sku);
      const name = keyValue(data.recipe_product_name);
      if (sku) skus.add(sku);
      if (name) names.add(name);
    }
    if (skus.size === 0 && names.size === 0) return result;

    const client = this.client();
    const products = await client.products.findMany({
      where: {
        state: { not: 'archived' },
        OR: [
          ...[...skus].map((sku) => ({
            sku: { equals: sku, mode: 'insensitive' },
          })),
          ...[...names].map((name) => ({
            name: { equals: name, mode: 'insensitive' },
          })),
        ],
      },
      select: {
        id: true,
        sku: true,
        name: true,
        product_variants: { select: { id: true, sku: true, name: true } },
      },
    });
    if (products.length === 0) return result;

    const recipes = await client.recipes.findMany({
      where: { product_id: { in: products.map((p) => p.id) } },
      select: { id: true, product_id: true, product_variant_id: true },
    });

    for (const data of lines) {
      const sku = keyValue(data.recipe_product_sku);
      const name = keyValue(data.recipe_product_name);
      const product =
        (sku ? products.find((p) => keyValue(p.sku) === sku) : undefined) ??
        (name ? products.find((p) => keyValue(p.name) === name) : undefined);
      if (!product) continue;
      const variantKey = keyValue(data.variant_sku);
      const variantId = variantKey
        ? (product.product_variants.find(
            (v) =>
              keyValue(v.sku) === variantKey || keyValue(v.name) === variantKey,
          )?.id ?? null)
        : null;
      if (variantKey && variantId === null) continue;
      const recipe = recipes.find(
        (r) =>
          r.product_id === product.id &&
          (r.product_variant_id ?? null) === variantId,
      );
      if (recipe) result.set(this.recipeKey(data), recipe.id);
    }
    return result;
  }

  // ─── Undo capture (§9.1) ──────────────────────────────────────────────────

  /**
   * `before` of an updated recipe: its ingredient lines. The writer's update
   * only replaces them (`replaceItems`), so they are captured whatever staging
   * fields changed. With `ctx.tx` it reads inside the runner's transaction
   * with the run's store explicit, like the base.
   */
  override async snapshotBefore(
    ids: number[],
    _fields: string[],
    ctx?: ApplyCtx,
  ): Promise<Record<number, Record<string, unknown>>> {
    return this.itemsRecord(ids, ctx);
  }

  /** Same lines after the write: `after` matches `after_hash`. */
  override async captureAfter(
    ids: number[],
    _fields: string[],
    ctx?: ApplyCtx,
  ): Promise<Record<number, Record<string, unknown>>> {
    return this.itemsRecord(ids, ctx);
  }

  override async computeAfterHashes(
    ids: number[],
    _fields: string[],
    ctx?: ApplyCtx,
  ): Promise<Record<number, string>> {
    const result: Record<number, string> = {};
    for (const [id, items] of await this.readItems(
      ids,
      this.applyClient(ctx),
    )) {
      result[id] = itemsHash(items);
    }
    return result;
  }

  // ─── Undo probe (§9.3) ────────────────────────────────────────────────────

  /**
   * Base probe, plus the ingredient lines of updated recipes: `items` is no
   * column, so the base cannot compare it. Lines that differ from the imported
   * ones are `changed_after_import`, unless they already are the `before` (a
   * sibling line of the same recipe restored them). Never writes, never throws.
   */
  override async laterActivity(
    items: ImportRunItemV2[],
    ctx: RevertCtx,
  ): Promise<LaterActivity[]> {
    const found = await super.laterActivity(items, ctx);
    try {
      const storeId = contextStoreId();
      if (storeId === null) return found;
      const flagged = new Set(found.map((f) => f.item_id));
      const pending = items.filter(
        (item) =>
          !flagged.has(item.id) &&
          item.revert_status !== 'reverted' &&
          item.entity === this.key &&
          item.action === 'updated' &&
          item.store_id === storeId &&
          item.entity_id !== null &&
          Array.isArray(item.before?.[RECIPE_ITEMS_FIELD]),
      );
      if (pending.length === 0) return found;
      const client = this.tenantClient(
        ctx.tx as unknown as Record<string, unknown>,
        { store_id: storeId },
      ) as unknown as RecipesClient;
      const current = await this.readItems(
        [...new Set(pending.map((item) => item.entity_id as number))],
        client,
      );
      for (const item of pending) {
        const lines = current.get(item.entity_id as number);
        if (!lines) {
          found.push({ item_id: item.id, reason: 'not_found' });
          continue;
        }
        const hash = itemsHash(lines);
        if (hash === item.after_hash) continue;
        if (hash === itemsHash(item.before?.[RECIPE_ITEMS_FIELD])) continue;
        found.push({ item_id: item.id, reason: 'changed_after_import' });
      }
    } catch (error) {
      this.logger.warn(
        `laterActivity(recipes lines, ${items.length} items) could not probe: ${(error as Error)?.message ?? String(error)}`,
      );
    }
    return found;
  }

  /** §9.5: a recipe uses its dish (and yield variant) and every ingredient. */
  revertReferences(
    items: ImportRunItemV2[],
    ctx: Pick<RevertCtx, 'tx'>,
  ): Promise<RevertItemReference[]> {
    return declareReferences(
      items,
      this.key,
      ['products'],
      ctx,
      (ids, store) => importScopedSql`
        SELECT r."id", 'products' AS entity, r."product_id" AS entity_id
        FROM "recipes" r WHERE r."id" = ANY(${ids}::int[]) AND ${tenantSql(store, 'r')}
        UNION
        SELECT r."id", 'product_variants', r."product_variant_id"
        FROM "recipes" r
        WHERE r."id" = ANY(${ids}::int[]) AND ${tenantSql(store, 'r')} AND r."product_variant_id" IS NOT NULL
        UNION
        SELECT r."id", 'products', c."component_product_id"
        FROM "recipes" r JOIN "recipe_items" c ON c."recipe_id" = r."id"
        WHERE r."id" = ANY(${ids}::int[]) AND ${tenantSql(store, 'r')}`,
    );
  }

  // ─── Undo (§9.2) ──────────────────────────────────────────────────────────

  /** Restore the ingredient lines, only while nobody changed them after. */
  protected override async revertUpdated(
    item: BulkImportUndoItem,
    tx: Record<string, unknown>,
  ): Promise<BulkImportUndoOutcome> {
    const before = item.before?.[RECIPE_ITEMS_FIELD];
    if (!Array.isArray(before)) {
      return {
        status: 'blocked',
        reason: 'window_expired',
        message:
          'Los insumos anteriores ya no están disponibles: venció la ventana para deshacer.',
      };
    }
    const client = tx as unknown as RecipesClient;
    const current = (await this.readItems([item.entity_id], client)).get(
      item.entity_id,
    );
    if (!current) {
      return {
        status: 'skipped',
        reason: 'not_found',
        message: 'La receta ya no existe.',
      };
    }
    if (!item.after_hash) {
      return {
        status: 'blocked',
        reason: 'changed_after_import',
        message:
          'No hay huella de los insumos importados; no se puede comprobar que nadie los cambió.',
      };
    }
    const currentHash = itemsHash(current);
    // One item per staging line: the first line of a recipe restores the
    // lines and its siblings find them already as `before`.
    if (currentHash !== item.after_hash && currentHash === itemsHash(before)) {
      return { status: 'reverted' };
    }
    if (currentHash !== item.after_hash) {
      return {
        status: 'skipped',
        reason: 'changed_after_import',
        message:
          'Los insumos cambiaron después de la importación; no se restauran.',
      };
    }

    const lines = before as RecipeItemSnapshot[];
    // `revert` already proved, store-scoped, that the recipe is the store's;
    // its lines carry no store_id and are written by recipe_id.
    await client.recipe_items.deleteMany({
      where: { recipe_id: item.entity_id },
    });
    if (lines.length > 0) {
      await client.recipe_items.createMany({
        data: lines.map((line) => ({
          recipe_id: item.entity_id,
          component_product_id: line.component_product_id,
          quantity: line.quantity,
          waste_percent: line.waste_percent,
          waste_mode: line.waste_mode,
          waste_absolute: line.waste_absolute,
          is_optional: line.is_optional,
          notes: line.notes,
        })),
      });
    }
    await client.recipes.updateMany({
      where: { id: item.entity_id },
      data: { updated_at: new Date() },
    });
    return { status: 'reverted' };
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /** Canonical ingredient lines of the store's recipes among `ids`. */
  private async readItems(
    ids: number[],
    client: RecipesClient = this.client(),
  ): Promise<Map<number, RecipeItemSnapshot[]>> {
    const result = new Map<number, RecipeItemSnapshot[]>();
    if (ids.length === 0) return result;
    const recipes = await client.recipes.findMany({
      where: { id: { in: ids } },
      select: { id: true, items: ITEMS_SELECT },
    });
    for (const recipe of recipes) {
      result.set(Number(recipe.id), snapshotRecipeItems(recipe.items ?? []));
    }
    return result;
  }

  /** `{ items }` of each recipe among `ids` (snapshot and capture). */
  private async itemsRecord(
    ids: number[],
    ctx?: ApplyCtx,
  ): Promise<Record<number, Record<string, unknown>>> {
    const result: Record<number, Record<string, unknown>> = {};
    for (const [id, items] of await this.readItems(
      ids,
      this.applyClient(ctx),
    )) {
      result[id] = { [RECIPE_ITEMS_FIELD]: items };
    }
    return result;
  }

  /** The runner's `tx` with the run's store explicit, or the scoped client. */
  protected override applyClient(
    ctx?: ApplyCtx,
  ): RecipesClient & Record<string, unknown> {
    if (!ctx?.tx) return this.client();
    return this.tenantClient(ctx.tx as unknown as Record<string, unknown>, {
      store_id: ctx.snapshot.store_id,
    }) as unknown as RecipesClient & Record<string, unknown>;
  }

  private client(): RecipesClient & Record<string, unknown> {
    return this.prisma as unknown as RecipesClient & Record<string, unknown>;
  }
}

/** `after_hash` of a recipe's ingredient lines. */
function itemsHash(items: unknown): string {
  return computeImportAfterHash({ [RECIPE_ITEMS_FIELD]: items }, [
    RECIPE_ITEMS_FIELD,
  ]);
}
