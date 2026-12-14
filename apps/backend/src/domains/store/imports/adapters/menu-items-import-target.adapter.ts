import { isSaleNature } from '../../products/services/product-usage-nature.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type {
  BulkImportApplyOptions,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../bulk-import/bulk-import.types';
import {
  MenuItemsBulkImportHandler,
  type MenuItemCollateralIds,
  type MenuItemsApplyRowResult,
} from '../../bulk-import/handlers/menu-items-bulk-import.handler';
import type { ImportTenantScope } from '../common/import-tenant-sql';
import type {
  ImportValidateScope,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import type {
  FieldSpec,
  ImportRowIssue,
  ImportRowValidation,
  ImportRunItem as ImportRunItemV2,
  ImportStagingRow,
  LaterActivity,
  MovementKind,
  RelationSpec,
} from '../contracts/imports-contract';
import type {
  ImportRunItemF0 as ImportRunItem,
  RevertOutcomeF0 as RevertOutcome,
} from '../contracts/imports-f0-legacy.types';
import {
  BulkImportTargetAdapter,
  type BulkImportTargetAdapterConfig,
  type ImportTargetDependent,
} from './bulk-import-target.adapter';
import {
  contextStoreId,
  EXISTING_MATCH_ISSUE_CODES,
  fieldsFromProfile,
  isEmptyValue,
  keyValue,
  rowError,
  settleValidation,
  toNumberOrNull,
} from './import-adapter.helpers';

/**
 * Movements of the menu-items target (§3.1). The writer only adds dishes to
 * sections (`MenuSectionsService.addItem`); it never updates one.
 */
export const MENU_ITEMS_IMPORT_MOVEMENTS: readonly MovementKind[] = ['create'];

/**
 * A row places one dish in a menu section. Keys are the writer's canonical
 * keys (`BULK_ENTITY_PROFILES.menu_items`). Menu and section are required:
 * the gateway has no `default_menu_name`; a bulk action fills the column.
 */
export const MENU_ITEMS_IMPORT_FIELDS: readonly FieldSpec[] = fieldsFromProfile(
  'menu_items',
  [
    {
      key: 'menu_name',
      label: 'Menú',
      type: 'reference',
      required: true,
      max_length: 100,
      examples: ['Carta principal'],
    },
    {
      key: 'section_name',
      label: 'Sección',
      type: 'reference',
      required: true,
      max_length: 100,
      examples: ['Entradas'],
    },
    {
      key: 'product_name',
      label: 'Plato',
      type: 'reference',
      max_length: 255,
      examples: ['Hamburguesa clásica'],
    },
    {
      key: 'sku',
      label: 'SKU del plato',
      type: 'string',
      max_length: 100,
      examples: ['HAMB-01'],
    },
    {
      key: 'base_price',
      label: 'Precio',
      type: 'money',
      examples: ['28000'],
      description: 'Necesario solo para crear un plato que no existe.',
    },
    { key: 'cost_price', label: 'Costo', type: 'money' },
    { key: 'description', label: 'Descripción', type: 'text' },
    { key: 'sort_order', label: 'Orden', type: 'integer' },
  ],
);

/**
 * - Menú y sección: created by the writer when missing (with permission), so
 *   a missing one goes to the «se crearán…» card.
 * - Plato → producto: created only after the explicit card
 *   (`create_missing_dishes`).
 * - Plato → receta: the dish's recipe in the same file (optional; a dish may
 *   have none). Recipes load first (`dependsOn`).
 */
export const MENU_ITEMS_IMPORT_RELATIONS: readonly RelationSpec[] = [
  {
    field: 'menu_name',
    target: 'menus',
    target_field: 'name',
    cardinality: 'many_to_one',
    on_missing: 'ask_create',
    required: true,
  },
  {
    field: 'section_name',
    target: 'menu_sections',
    target_field: 'name',
    cardinality: 'many_to_one',
    on_missing: 'ask_create',
    required: true,
  },
  {
    field: 'sku',
    target: 'products',
    target_field: 'sku',
    cardinality: 'many_to_one',
    on_missing: 'ask_create',
  },
  {
    field: 'product_name',
    target: 'products',
    target_field: 'name',
    cardinality: 'many_to_one',
    on_missing: 'ask_create',
  },
  {
    field: 'sku',
    target: 'recipes',
    target_field: 'recipe_product_sku',
    cardinality: 'many_to_one',
    on_missing: 'leave_empty',
  },
  {
    field: 'product_name',
    target: 'recipes',
    target_field: 'recipe_product_name',
    cardinality: 'many_to_one',
    on_missing: 'leave_empty',
  },
];

export const MENU_ITEMS_IMPORT_TARGET_CONFIG: BulkImportTargetAdapterConfig = {
  key: 'menu_items',
  movements: MENU_ITEMS_IMPORT_MOVEMENTS,
  fields: MENU_ITEMS_IMPORT_FIELDS,
  relations: MENU_ITEMS_IMPORT_RELATIONS,
  // Dishes are products and may carry a recipe: products → recetas → platos.
  dependsOn: ['products', 'recipes'],
  // The same dish twice in one section is the writer's DUPLICATE_IN_FILE.
  matchKeys: [
    ['menu_name', 'section_name', 'sku'],
    ['menu_name', 'section_name', 'product_name'],
  ],
  // No `matchColumns`: section items hold ids only (validateRows resolves).
  model: 'menu_section_items',
  // The writer never updates a section item; nothing is restored.
  columns: ['sort_order'],
  // Undo removes the dish from the section (revertCreated), like the native
  // «quitar del menú», plus what the row created (see `revertCreated`).
  archive: null,
  // Nothing references a section item; the created dish product has its own
  // list (`DISH_PRODUCT_DEPENDENTS`).
  dependents: [],
};

/**
 * Rows that make a dish product the row created «already used» (§5.3.1
 * «Posterior»: pedidos, comandas, reservas, producciones), plus the documents
 * and stock records a product can carry. Menu placements are not here: they
 * only keep the product (another live item of the run, or a foreign menu).
 */
export const DISH_PRODUCT_DEPENDENTS: readonly ImportTargetDependent[] = [
  { model: 'order_items', foreignKey: 'product_id', label: 'pedidos' },
  { model: 'sales_order_items', foreignKey: 'product_id', label: 'ventas' },
  {
    model: 'kitchen_ticket_items',
    foreignKey: 'product_id',
    label: 'comandas',
  },
  { model: 'bookings', foreignKey: 'product_id', label: 'reservas' },
  {
    model: 'production_orders',
    foreignKey: 'product_id',
    label: 'producciones',
  },
  { model: 'recipes', foreignKey: 'product_id', label: 'recetas' },
  {
    model: 'recipe_items',
    foreignKey: 'component_product_id',
    label: 'componente de otra receta',
  },
  {
    model: 'order_item_options',
    foreignKey: 'component_product_id',
    label: 'opciones de pedido',
  },
  { model: 'cart_items', foreignKey: 'product_id', label: 'carritos' },
  { model: 'invoice_items', foreignKey: 'product_id', label: 'facturas' },
  { model: 'quotation_items', foreignKey: 'product_id', label: 'cotizaciones' },
  {
    model: 'purchase_order_items',
    foreignKey: 'product_id',
    label: 'órdenes de compra',
  },
  {
    model: 'inventory_movements',
    foreignKey: 'product_id',
    label: 'movimientos de inventario',
  },
  {
    model: 'stock_reservations',
    foreignKey: 'product_id',
    label: 'reservas de stock',
  },
  {
    model: 'inventory_transactions',
    foreignKey: 'product_id',
    label: 'transacciones de inventario',
  },
  {
    model: 'inventory_adjustments',
    foreignKey: 'product_id',
    label: 'ajustes de inventario',
  },
  { model: 'layaway_items', foreignKey: 'product_id', label: 'apartados' },
  {
    model: 'dispatch_note_items',
    foreignKey: 'product_id',
    label: 'remisiones',
  },
  {
    model: 'return_order_items',
    foreignKey: 'product_id',
    label: 'devoluciones',
  },
  {
    model: 'promotion_products',
    foreignKey: 'product_id',
    label: 'promociones',
  },
];

/** Flags `MenuSectionsService.addItem` promotes to `true`. */
const VISIBILITY_FLAGS = ['is_sellable', 'available_for_ecommerce'] as const;

/** Visibility of an existing dish right before the load. */
export interface DishVisibility {
  product_id: number;
  is_sellable: boolean;
  available_for_ecommerce: boolean;
}

/**
 * `before` of a created menu item (§9.2): what the undo needs to put the store
 * back as it was. The runner persists it as `import_run_items.before`.
 */
export interface MenuItemImportBefore {
  /** Existing dish only; `null` when the row created the dish. */
  dish_visibility: DishVisibility | null;
  /** Records the writer created for this row; `null` when none. */
  collateral: MenuItemCollateralIds | null;
}

/** Row result of the target: the writer's, plus `before` on created rows. */
export interface MenuItemsImportApplyRowResult extends MenuItemsApplyRowResult {
  before?: MenuItemImportBefore;
}

/** `menu_section_items` methods the tenant-filtered undo client keeps. */
const SECTION_ITEM_TENANT_METHODS: ReadonlySet<string> = new Set([
  'findMany',
  'updateMany',
  'count',
  'deleteMany',
]);

/** Section item placing `product_id` in `menu|section` (lower-case names). */
interface PlacementIndex {
  placements: Map<string, number>;
  productsBySku: Map<string, DishProduct>;
  productsByName: Map<string, DishProduct>;
}

interface DishProduct {
  id: number;
  name: string;
  sku: string | null;
  usage_nature: string | null;
  is_ingredient: boolean | null;
  is_sellable: boolean | null;
  available_for_ecommerce?: boolean | null;
  lodging_unit_type: { id: number } | null;
}

interface MenusClient {
  menus: {
    findMany(args: Record<string, unknown>): Promise<
      {
        name: string;
        sections: {
          name: string;
          items: { id: number; product_id: number }[];
        }[];
      }[]
    >;
  };
  products: {
    findMany(args: Record<string, unknown>): Promise<DishProduct[]>;
  };
}

interface DependentDelegate {
  findMany(args: Record<string, unknown>): Promise<{ id: number }[]>;
}

interface CountDeleteDelegate {
  findMany(args: Record<string, unknown>): Promise<{ id: number }[]>;
  count(args: Record<string, unknown>): Promise<number>;
  deleteMany(args: Record<string, unknown>): Promise<{ count: number }>;
}

/** Transaction client of the undo (no store scope: filters are explicit). */
interface RevertClient {
  menus: CountDeleteDelegate;
  menu_sections: CountDeleteDelegate;
  menu_availability_windows: Pick<CountDeleteDelegate, 'count'>;
  menu_section_items: {
    findMany(
      args: Record<string, unknown>,
    ): Promise<{ id: number; product_id: number }[]>;
    count(args: Record<string, unknown>): Promise<number>;
    deleteMany(args: Record<string, unknown>): Promise<{ count: number }>;
  };
  products: {
    findMany(args: Record<string, unknown>): Promise<
      {
        id: number;
        is_sellable?: boolean | null;
        available_for_ecommerce?: boolean | null;
      }[]
    >;
    updateMany(args: Record<string, unknown>): Promise<{ count: number }>;
  };
}

const placementKey = (
  menu: string,
  section: string,
  productId: number,
): string => `${menu}\u0000${section}\u0000${productId}`;

/**
 * Menu-items target of the universal importer (T0.4 · S4, S7): wraps
 * `MenuItemsBulkImportHandler` (writer `MenusService` /
 * `MenuSectionsService.addItem`) without touching it.
 *
 * - Relations: plato → producto (and its recipe), menú, sección.
 * - A dish already in the section is skipped (`already_in_section`), as the
 *   writer would reject it; lodging units and pure ingredients fail, with the
 *   writer's own rules.
 * - Undo of a created row (D2) removes the dish from the section and
 *   withdraws what the writer created for that row (dish product, section,
 *   menu; ids in the item's `before`), and puts back the visibility flags
 *   `addItem` promoted on an existing dish. See `revertCreated`.
 * - A collateral belongs to one item only (the first created row that used
 *   it). The full undo runs in reverse row order (§9.1), so that item is the
 *   last one reverted and finds the section or menu empty. Undoing that row
 *   alone first keeps a section or menu other rows still use, and a later undo
 *   of those rows does not withdraw it: the ordering belongs to the runner.
 * - Visibility flags: each run knows only its own `before`; when two runs
 *   place the same existing dish, the second sees the flags the first set.
 */
export class MenuItemsImportTargetAdapter extends BulkImportTargetAdapter {
  constructor(handler: MenuItemsBulkImportHandler, prisma: StorePrismaService) {
    super(handler, prisma, MENU_ITEMS_IMPORT_TARGET_CONFIG);
  }

  // ─── Revalidation (§4.2) ──────────────────────────────────────────────────

  protected override validateRowData(row: ImportStagingRow): ImportRowIssue[] {
    const issues: ImportRowIssue[] = [];
    if (isEmptyValue(row.data.product_name) && isEmptyValue(row.data.sku)) {
      issues.push(
        rowError(
          'product_name',
          'dish_required',
          'Falta el nombre o el SKU del plato.',
        ),
      );
    }
    const price = toNumberOrNull(row.data.base_price);
    if (price !== null && price < 0) {
      issues.push(
        rowError(
          'base_price',
          'invalid_price',
          'El precio del plato debe ser mayor o igual a 0.',
        ),
      );
    }
    const sort = toNumberOrNull(row.data.sort_order);
    if (sort !== null && sort < 0) {
      issues.push(
        rowError(
          'sort_order',
          'invalid_sort_order',
          'El orden debe ser 0 o mayor.',
        ),
      );
    }
    return issues;
  }

  /**
   * Base revalidation, then the dish against the store: whether it is already
   * in that section (skip) and whether it can be on a menu at all.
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

    const index = await this.loadPlacements(
      pending.map((v) => dataById.get(v.row_id)!),
    );
    return validations.map((validation) => {
      const data = dataById.get(validation.row_id);
      if (!data || validation.action === 'skip') return validation;
      return this.applyStoreChecks(validation, data, index);
    });
  }

  private applyStoreChecks(
    validation: ImportRowValidation,
    data: Record<string, unknown>,
    index: PlacementIndex,
  ): ImportRowValidation {
    const issues = validation.issues.filter(
      (i) => !EXISTING_MATCH_ISSUE_CODES.has(i.code),
    );
    const sku = keyValue(data.sku);
    const name = keyValue(data.product_name);
    const product =
      (sku ? index.productsBySku.get(sku) : undefined) ??
      (name ? index.productsByName.get(name) : undefined);
    if (!product) {
      return settleValidation({ ...validation, issues, existing_id: null });
    }

    if (product.lodging_unit_type) {
      issues.push(
        rowError(
          'product_name',
          'menu_item_lodging_forbidden',
          `«${product.name}» es una unidad de hospedaje y no puede ir en un menú.`,
        ),
      );
    }
    // Same rule as `MenuSectionsService.addItem`: only products of sale go on
    // a menu (an internal-use product would pass here and fail on load).
    if (
      !isSaleNature(product.usage_nature) ||
      (product.is_ingredient && !product.is_sellable)
    ) {
      issues.push(
        rowError(
          'product_name',
          'menu_item_not_sale_nature',
          product.usage_nature === 'internal_use'
            ? `«${product.name}» es un producto de uso interno y no se vende en el menú.`
            : `«${product.name}» es un insumo puro y no se vende en el menú.`,
        ),
      );
    }

    const menu = keyValue(data.menu_name);
    const section = keyValue(data.section_name);
    const placed =
      menu && section
        ? index.placements.get(placementKey(menu, section, product.id))
        : undefined;
    if (placed !== undefined && !issues.some((i) => i.severity === 'error')) {
      return {
        ...validation,
        status: 'warning',
        action: 'skip',
        existing_id: placed,
        issues: [
          ...issues,
          {
            field: 'product_name',
            code: 'already_in_section',
            message: `«${product.name}» ya está en «${String(data.menu_name).trim()} / ${String(data.section_name).trim()}»; se omite.`,
            severity: 'warning',
          },
        ],
      };
    }
    return settleValidation({
      ...validation,
      issues,
      existing_id: placed ?? null,
    });
  }

  /** Dishes named by the rows and where they already sit, store-scoped. */
  private async loadPlacements(
    lines: Record<string, unknown>[],
  ): Promise<PlacementIndex> {
    const index: PlacementIndex = {
      placements: new Map(),
      productsBySku: new Map(),
      productsByName: new Map(),
    };
    const skus = new Set<string>();
    const names = new Set<string>();
    const menus = new Set<string>();
    for (const data of lines) {
      const sku = keyValue(data.sku);
      const name = keyValue(data.product_name);
      const menu = keyValue(data.menu_name);
      if (sku) skus.add(sku);
      if (name) names.add(name);
      if (menu) menus.add(menu);
    }
    if (skus.size === 0 && names.size === 0) return index;

    const client = this.client();
    const [products, storeMenus] = await Promise.all([
      client.products.findMany({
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
          name: true,
          sku: true,
          usage_nature: true,
          is_ingredient: true,
          is_sellable: true,
          lodging_unit_type: { select: { id: true } },
        },
      }),
      menus.size === 0
        ? Promise.resolve([])
        : client.menus.findMany({
            where: {
              OR: [...menus].map((menu) => ({
                name: { equals: menu, mode: 'insensitive' },
              })),
            },
            select: {
              name: true,
              sections: {
                select: {
                  name: true,
                  items: { select: { id: true, product_id: true } },
                },
              },
            },
          }),
    ]);

    for (const product of products) {
      const sku = keyValue(product.sku);
      const name = keyValue(product.name);
      if (sku && !index.productsBySku.has(sku))
        index.productsBySku.set(sku, product);
      if (name && !index.productsByName.has(name))
        index.productsByName.set(name, product);
    }
    for (const menu of storeMenus) {
      for (const section of menu.sections) {
        for (const item of section.items) {
          index.placements.set(
            placementKey(
              keyValue(menu.name) ?? '',
              keyValue(section.name) ?? '',
              item.product_id,
            ),
            item.id,
          );
        }
      }
    }
    return index;
  }

  // ─── Load capture (D2) ────────────────────────────────────────────────────

  /**
   * Legacy writer, unchanged, plus what the undo needs on each created row
   * (`before`, persisted by the runner as the item's `before`):
   * - `dish_visibility`: `is_sellable` / `available_for_ecommerce` of an
   *   existing dish read right before the page, since `addItem` promotes both
   *   to `true` (`menu-sections.service.ts`, «never demotes»).
   * - `collateral`: menu, section and dish product the writer created for the
   *   row (`MenuItemsApplyRowResult.collateral`).
   */
  override async applyPage(
    session: BulkImportSessionRecord,
    rows: BulkPreparedRow[],
    options: BulkImportApplyOptions,
  ): Promise<MenuItemsImportApplyRowResult[]> {
    const productIdByRow = new Map<number, number>();
    for (const row of rows) {
      const productId = Number(
        (row.data as Record<string, unknown>).product_id,
      );
      if (Number.isSafeInteger(productId) && productId > 0) {
        productIdByRow.set(row.row_number, productId);
      }
    }
    const visibility = await this.readVisibility([
      ...new Set(productIdByRow.values()),
    ]);
    const results = (await super.applyPage(
      session,
      rows,
      options,
    )) as MenuItemsApplyRowResult[];
    return results.map((result) => {
      if (result.status !== 'created') return result;
      const productId = productIdByRow.get(result.row);
      const before: MenuItemImportBefore = {
        dish_visibility:
          productId !== undefined ? (visibility.get(productId) ?? null) : null,
        collateral: result.collateral ?? null,
      };
      return { ...result, before };
    });
  }

  /** Visibility flags of the store's products among `ids`. */
  private async readVisibility(
    ids: number[],
  ): Promise<Map<number, DishVisibility>> {
    const result = new Map<number, DishVisibility>();
    if (ids.length === 0) return result;
    const products = await this.client().products.findMany({
      where: { id: { in: ids } },
      select: { id: true, is_sellable: true, available_for_ecommerce: true },
    });
    for (const product of products) {
      result.set(Number(product.id), {
        product_id: Number(product.id),
        is_sellable: product.is_sellable === true,
        available_for_ecommerce: product.available_for_ecommerce === true,
      });
    }
    return result;
  }

  // ─── Undo (§9.2, §9.3) ────────────────────────────────────────────────────

  /**
   * Base probe (the section item itself), plus the dish product the row
   * created: an order, a kitchen ticket, a booking, a production… on it marks
   * the item `used_downstream` (§9.3, «created» → dependents). Menus and
   * sections never block: a foreign dish in them only keeps them. Never
   * writes, never throws.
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
      const tx = ctx.tx as unknown as RevertClient;
      for (const item of items) {
        if (
          flagged.has(item.id) ||
          item.revert_status === 'reverted' ||
          item.entity !== this.key ||
          item.action !== 'created' ||
          item.store_id !== storeId
        ) {
          continue;
        }
        const productId = parseBefore(item.before).collateral?.product_id;
        if (productId === undefined) continue;
        const use = await this.findDishUse(tx, productId, storeId);
        if (use) {
          found.push({ item_id: item.id, reason: 'used_downstream', ref: use });
        }
      }
    } catch (error) {
      this.logger.warn(
        `laterActivity(menu_items collaterals, ${items.length} items) could not probe: ${(error as Error)?.message ?? String(error)}`,
      );
    }
    return found;
  }

  /**
   * Withdraws everything the row created, in reverse order of creation:
   * 1. The dish product the row created is checked first: when it is already
   *    used (orders, kitchen tickets, bookings, productions…) nothing is
   *    touched and the item is `used_downstream`.
   * 2. The section item is removed (like «quitar del menú»).
   * 3. The visibility flags of an existing dish go back to what they were
   *    before the load, when it is left on no menu and they are still the
   *    ones `addItem` set (a later manual change is kept).
   * 4. The dish product the row created is archived, when it is on no menu.
   * 5. The section and the menu the row created are deleted when they are
   *    empty and have no availability windows (no history of their own,
   *    §9.1 regla 3); otherwise they stay and the outcome says so.
   * Every write carries the store explicitly: `tx` has no store scope.
   */
  protected override async revertCreated(
    item: ImportRunItem,
    tx: Record<string, unknown>,
  ): Promise<RevertOutcome> {
    const client = tx as unknown as RevertClient;
    const storeId = item.store_id;
    const { dish_visibility: visibility, collateral } = parseBefore(
      item.before,
    );

    const [found] = await client.menu_section_items.findMany({
      where: { id: item.entity_id, menu_section: { store_id: storeId } },
      select: { id: true, product_id: true },
    });
    if (!found) {
      return {
        status: 'skipped',
        reason: 'not_found',
        message: 'El plato ya no está en esa sección.',
      };
    }

    const createdProductId =
      collateral?.product_id === found.product_id
        ? collateral.product_id
        : undefined;
    if (
      collateral?.product_id !== undefined &&
      createdProductId === undefined
    ) {
      // Not expected: the writer stamps the dish of the row's own item.
      this.logger.warn(
        `undo of menu_items: item ${item.id} carries created product ${collateral.product_id} but its section item holds ${found.product_id}; the product is left untouched`,
      );
    }
    if (createdProductId !== undefined) {
      const use = await this.findDishUse(client, createdProductId, storeId);
      if (use) {
        return {
          status: 'blocked',
          reason: 'used_downstream',
          message: `El plato creado ya se usó en ${dishDependentLabel(use.ref_table)}; no se deshace.`,
        };
      }
    }

    const { count } = await client.menu_section_items.deleteMany({
      where: { id: found.id, menu_section: { store_id: storeId } },
    });
    if (count === 0) {
      return {
        status: 'skipped',
        reason: 'not_found',
        message: 'El plato ya no está en esa sección.',
      };
    }

    const notes: string[] = [];
    const placements = await client.menu_section_items.count({
      where: {
        product_id: found.product_id,
        menu_section: { store_id: storeId },
      },
    });

    if (createdProductId !== undefined) {
      if (placements === 0) {
        await client.products.updateMany({
          where: {
            id: createdProductId,
            store_id: storeId,
            state: { not: 'archived' },
          },
          data: { state: 'archived', updated_at: new Date() },
        });
      } else {
        notes.push('El plato creado sigue en otro menú; no se archiva.');
      }
    } else if (
      visibility &&
      visibility.product_id === found.product_id &&
      placements === 0
    ) {
      const restored = await this.restoreVisibility(
        client,
        visibility,
        storeId,
      );
      if (!restored) {
        notes.push(
          'La visibilidad del plato cambió después de la importación; se deja como está.',
        );
      }
    }

    if (collateral?.section_id !== undefined) {
      const kept = await this.removeEmptySection(
        client,
        collateral.section_id,
        storeId,
      );
      if (kept)
        notes.push('La sección creada tiene otros platos; se conserva.');
    }
    if (collateral?.menu_id !== undefined) {
      const kept = await this.removeEmptyMenu(
        client,
        collateral.menu_id,
        storeId,
      );
      if (kept)
        notes.push('El menú creado tiene otras secciones; se conserva.');
    }

    return notes.length > 0
      ? { status: 'reverted', message: notes.join(' ') }
      : { status: 'reverted' };
  }

  /**
   * Puts back the flags that were `false` before the load and are still the
   * `true` that `addItem` wrote. `false` when a flag changed since (someone
   * hid or re-published the dish): nothing is overwritten.
   */
  private async restoreVisibility(
    client: RevertClient,
    visibility: DishVisibility,
    storeId: number,
  ): Promise<boolean> {
    const [current] = await client.products.findMany({
      where: { id: visibility.product_id, store_id: storeId },
      select: { id: true, is_sellable: true, available_for_ecommerce: true },
    });
    if (!current) return true;
    const data: Record<string, unknown> = {};
    let changedAfter = false;
    for (const flag of VISIBILITY_FLAGS) {
      if (visibility[flag]) continue; // `addItem` never demotes: nothing to undo
      if (current[flag] === true) data[flag] = false;
      else changedAfter = true;
    }
    if (Object.keys(data).length > 0) {
      await client.products.updateMany({
        where: { id: visibility.product_id, store_id: storeId },
        data: { ...data, updated_at: new Date() },
      });
    }
    return !changedAfter;
  }

  /** Deletes the section when it holds nothing; `true` when it is kept. */
  private async removeEmptySection(
    client: RevertClient,
    sectionId: number,
    storeId: number,
  ): Promise<boolean> {
    const [section] = await client.menu_sections.findMany({
      where: { id: sectionId, store_id: storeId },
      select: { id: true },
    });
    if (!section) return false;
    const [items, windows] = await Promise.all([
      client.menu_section_items.count({
        where: {
          menu_section_id: sectionId,
          menu_section: { store_id: storeId },
        },
      }),
      client.menu_availability_windows.count({
        where: { menu_section_id: sectionId, store_id: storeId },
      }),
    ]);
    if (items > 0 || windows > 0) return true;
    await client.menu_sections.deleteMany({
      where: { id: sectionId, store_id: storeId },
    });
    return false;
  }

  /** Deletes the menu when it holds nothing; `true` when it is kept. */
  private async removeEmptyMenu(
    client: RevertClient,
    menuId: number,
    storeId: number,
  ): Promise<boolean> {
    const [menu] = await client.menus.findMany({
      where: { id: menuId, store_id: storeId },
      select: { id: true },
    });
    if (!menu) return false;
    const [sections, windows] = await Promise.all([
      client.menu_sections.count({
        where: { menu_id: menuId, store_id: storeId },
      }),
      client.menu_availability_windows.count({
        where: { menu_id: menuId, store_id: storeId },
      }),
    ]);
    if (sections > 0 || windows > 0) return true;
    await client.menus.deleteMany({ where: { id: menuId, store_id: storeId } });
    return false;
  }

  /**
   * First downstream use of a dish product of the store (§5.3.1 «Posterior»:
   * pedidos, comandas, reservas, producciones…), or `null`. A product of
   * another store is never probed.
   */
  private async findDishUse(
    client: RevertClient,
    productId: number,
    storeId: number,
  ): Promise<{ ref_table: string; ref_id: number } | null> {
    const [product] = await client.products.findMany({
      where: { id: productId, store_id: storeId },
      select: { id: true },
    });
    if (!product) return null;
    for (const dependent of DISH_PRODUCT_DEPENDENTS) {
      const delegate = (client as unknown as Record<string, DependentDelegate>)[
        dependent.model
      ];
      const [row] = await delegate.findMany({
        where: { [dependent.foreignKey]: productId },
        select: { id: true },
        take: 1,
      });
      if (row) return { ref_table: dependent.model, ref_id: Number(row.id) };
    }
    return null;
  }

  /**
   * Undo client with the store on every access to `menu_section_items`, which
   * has no `store_id` of its own: scoped through its section, as
   * `StorePrismaService` does (`menu_section: { store_id }`).
   */
  protected override tenantClient(
    tx: Record<string, unknown>,
    scope: ImportTenantScope,
  ): Record<string, unknown> {
    const storeId = scope.store_id;
    if (storeId === undefined) {
      throw new Error('menu_items undo needs a store scope');
    }
    return new Proxy(tx, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target);
        if (prop !== 'menu_section_items') {
          return typeof value === 'function' ? value.bind(target) : value;
        }
        const delegate = value as Record<
          string,
          (args: { where?: Record<string, unknown> }) => unknown
        >;
        return new Proxy(delegate, {
          get(inner, method) {
            const fn = Reflect.get(inner, method, inner);
            if (typeof method !== 'string' || typeof fn !== 'function') {
              return fn;
            }
            if (!SECTION_ITEM_TENANT_METHODS.has(method)) {
              return () => {
                throw new Error(
                  `menu_section_items.${method} is not allowed in the tenant-filtered undo client`,
                );
              };
            }
            return (args: { where?: Record<string, unknown> } = {}) =>
              fn.call(inner, {
                ...args,
                where: {
                  ...(args.where ?? {}),
                  menu_section: { store_id: storeId },
                },
              });
          },
        });
      },
    });
  }

  private client(): MenusClient {
    return this.prisma as unknown as MenusClient;
  }
}

/** `before` of a created menu item (§9.2), as `applyPage` builds it. */
function parseBefore(value: unknown): MenuItemImportBefore {
  const empty: MenuItemImportBefore = {
    dish_visibility: null,
    collateral: null,
  };
  if (!value || typeof value !== 'object') return empty;
  const raw = value as Record<string, unknown>;
  const ids = (input: unknown): MenuItemCollateralIds | null => {
    if (!input || typeof input !== 'object') return null;
    const source = input as Record<string, unknown>;
    const out: MenuItemCollateralIds = {};
    for (const key of ['menu_id', 'section_id', 'product_id'] as const) {
      const id = Number(source[key]);
      if (Number.isSafeInteger(id) && id > 0) out[key] = id;
    }
    return Object.keys(out).length > 0 ? out : null;
  };
  const visibility = (input: unknown): DishVisibility | null => {
    if (!input || typeof input !== 'object') return null;
    const source = input as Record<string, unknown>;
    const id = Number(source.product_id);
    if (!Number.isSafeInteger(id) || id <= 0) return null;
    return {
      product_id: id,
      is_sellable: source.is_sellable === true,
      available_for_ecommerce: source.available_for_ecommerce === true,
    };
  };
  return {
    dish_visibility: visibility(raw.dish_visibility),
    collateral: ids(raw.collateral),
  };
}

const dishDependentLabel = (model: string): string =>
  DISH_PRODUCT_DEPENDENTS.find((d) => d.model === model)?.label ??
  'otro registro';
