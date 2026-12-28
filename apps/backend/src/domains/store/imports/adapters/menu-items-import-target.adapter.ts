import { Prisma } from '@prisma/client';
import { RequestContextService } from '@common/context/request-context.service';
import { hasBulkImportPermission } from '../../bulk-import/services/bulk-import-permissions';
import { isSaleNature } from '../../products/services/product-usage-nature.util';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type {
  BulkImportApplyOptions,
  BulkImportSessionRecord,
  BulkPreparedRow,
} from '../../bulk-import/bulk-import.types';
import {
  MenuItemsBulkImportHandler,
  type MenuItemsApplyOptions,
  type MenuItemsApplyRowResult,
} from '../../bulk-import/handlers/menu-items-bulk-import.handler';
import {
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportTenantScope,
} from '../common/import-tenant-sql';
import type {
  ApplyCtx,
  ApplyRowEffect,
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
import { keepEvidence } from '../match/import-interrupted';
import type { ExistingRawClient } from '../match/import-existing.reader';
import {
  BulkImportTargetAdapter,
  type BulkImportUndoItem,
  type BulkImportUndoOutcome,
  type BulkImportTargetAdapterConfig,
  type ImportTargetDependent,
} from './bulk-import-target.adapter';
import {
  collateralEffect,
  contextStoreId,
  declareReferences,
  type CollateralRef,
  EXISTING_MATCH_ISSUE_CODES,
  fieldsFromProfile,
  isEmptyValue,
  keyValue,
  loadCollateralRefs,
  rowError,
  settleValidation,
  toNumberOrNull,
} from './import-adapter.helpers';
import type {
  PosteriorProbeCtx,
  RevertItemReference,
} from '../revert/posterior-activity.probe';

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
 * - Menú y sección: created by the writer when missing (with permission).
 * - Plato → producto: a missing one is created with the price of its row
 *   (`create_missing_dishes`, always on). There is no card that asks first:
 *   «Revisar» says it row by row (`missingDishIssue`).
 * - `ask_create` is the name the contract gives to «it is created when
 *   missing»: in this target the notice of the row is all the person sees.
 * - Plato → receta: the dish's recipe in the same file (optional; a dish may
 *   have none). Recipes load after the dishes (their `dependsOn`).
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
  dependsOn: ['products'],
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

/**
 * Dependents that are recipes: the only ones the same workbook brings along
 * with the dish. An archived recipe (`is_active: false`, how a recipe is
 * undone or deleted) no longer uses the dish. `skip` = recipes left out.
 */
const RECIPE_DEPENDENTS: Readonly<
  Record<string, (skip: readonly number[]) => Record<string, unknown>>
> = {
  recipes: (skip) => ({ is_active: true, id: { notIn: [...skip] } }),
  recipe_items: (skip) => ({
    recipe: { is_active: true, id: { notIn: [...skip] } },
  }),
};

/** What creating a menu, or the product of a dish, asks for: the same as their screens. */
const MENU_CREATE_PERMISSION = 'store:menus:create';
const PRODUCT_CREATE_PERMISSION = 'store:products:create';

/** Flags `MenuSectionsService.addItem` promotes to `true`. */
export const VISIBILITY_FLAGS = ['is_sellable', 'available_for_ecommerce'] as const;
type VisibilityFlag = (typeof VISIBILITY_FLAGS)[number];

/** Where the mark of a page keeps how its dishes were (`import_tables.page_mark`, `evidence`). */
export const DISH_VISIBILITY = 'dish_visibility';

/**
 * `ref_table` of the `relation_link` effects of a created menu item (§4.6,
 * table `import_run_effects`, ids only). The runner persists them with the
 * item; the undo reads them back by run, so a collateral is withdrawn by
 * whichever item of the run empties it (see `revertCreated`).
 * - `menus` / `menu_sections` / `products`: menu, section and dish product
 *   the writer created for the row (`MenuItemsApplyRowResult.collateral`).
 * - `products.is_sellable` / `products.available_for_ecommerce`: the flag of
 *   an existing dish was `false` and `addItem` promoted it to `true`
 *   (`menu-sections.service.ts`, «never demotes»). `applyPage` reads it right
 *   before its block of rows; what an earlier block of the page had already
 *   shown is completed by `MenuItemsImportTarget.save`
 *   (`bulk-import-target.handler.ts`) from the photo of the whole page.
 */
export const MENU_ITEM_EFFECT_TABLES = {
  menu: 'menus',
  section: 'menu_sections',
  product: 'products',
  is_sellable: 'products.is_sellable',
  available_for_ecommerce: 'products.available_for_ecommerce',
} as const;

const MENU_ITEM_EFFECT_TABLE_LIST: readonly string[] = Object.values(
  MENU_ITEM_EFFECT_TABLES,
);

/**
 * Dependents that carry their own `store_id` (§4.5: the tenant goes in every
 * predicate the model allows). The others hang from the product, which is
 * checked to be the store's first.
 */
const STORE_SCOPED_DEPENDENTS: ReadonlySet<string> = new Set([
  'bookings',
  'production_orders',
  'recipes',
  'order_item_options',
]);

/** Visibility of an existing dish right before the load. */
export interface DishVisibility {
  product_id: number;
  is_sellable: boolean;
  available_for_ecommerce: boolean;
}

/** Row result of the target: the writer's, plus the effects of created rows. */
export interface MenuItemsImportApplyRowResult extends MenuItemsApplyRowResult {
  effects?: ApplyRowEffect[];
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
  /** Menus of the rows the store has. */
  menus: Set<string>;
  placements: Map<string, number>;
  productsBySku: Map<string, DishProduct>;
  productsByName: Map<string, DishProduct>;
}

/** Section item as the undo reads it (store-scoped through its section). */
interface FoundSectionItem {
  id: number;
  product_id: number;
  menu_section_id: number;
  menu_section: { menu_id: number } | null;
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
    findMany(args: Record<string, unknown>): Promise<FoundSectionItem[]>;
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

/**
 * A dish the store does not have. It is only a warning: the products table of
 * the same import may bring it, and otherwise the load creates it.
 */
function missingDishIssue(data: Record<string, unknown>, canCreate: boolean): ImportRowIssue {
  const dish = String(isEmptyValue(data.product_name) ? data.sku : data.product_name).trim();
  if (!canCreate) {
    return {
      field: 'product_name',
      code: 'dish_create_not_allowed',
      message: `«${dish}» no está en tus productos y tu rol no puede crear productos. Si no viene en este mismo archivo, la fila no se cargará.`,
      severity: 'warning',
    };
  }
  const missing = isEmptyValue(data.product_name) ? 'nombre' : isEmptyValue(data.base_price) ? 'precio' : null;
  return {
    field: missing === 'precio' ? 'base_price' : 'product_name',
    code: missing ? 'dish_not_found' : 'dish_will_be_created',
    message: missing
      ? `«${dish}» no está en tus productos y a la fila le falta el ${missing} para crearlo. Si no viene en este mismo archivo, la fila no se cargará.`
      : `«${dish}» no está en tus productos. Si no viene en este mismo archivo, se creará con el precio de esta fila.`,
    severity: 'warning',
  };
}

/** A menu the store does not have, for someone who cannot create it: nothing else of the import brings it. */
const menuNotAllowedIssue = (menu: string): ImportRowIssue => ({
  field: 'menu_name',
  code: 'menu_create_not_allowed',
  message: `El menú «${menu}» no existe y tu rol no puede crear menús: la fila no se cargará. Usa un menú que ya exista o pide ese permiso.`,
  severity: 'warning',
});

/**
 * Whether who reviews has `permission`. Without a list, or with the empty one
 * of a review the system goes on with by itself, nobody can say no: the load
 * checks it.
 */
const mayHave = (permission: string): boolean =>
  !RequestContextService.getContext()?.permissions?.length || hasBulkImportPermission(permission);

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
 *   withdraws what the run created (dish product, section, menu; `relation_link`
 *   effects of the run, `MENU_ITEM_EFFECT_TABLES`), and puts back the
 *   visibility flags `addItem` promoted on an existing dish. See
 *   `revertCreated`.
 * - A collateral is recorded on the first created row that used it, but it
 *   belongs to the run: whichever item of the run leaves it empty withdraws
 *   it, in any undo order (full or by items, §9.1/§9.5).
 * - Visibility flags: each run knows only what it promoted; when two runs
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
    const menuName = keyValue(data.menu_name);
    if (menuName && !index.menus.has(menuName) && !mayHave(MENU_CREATE_PERMISSION)) {
      issues.push(menuNotAllowedIssue(String(data.menu_name).trim()));
    }
    if (!product) {
      if (sku || name) issues.push(missingDishIssue(data, mayHave(PRODUCT_CREATE_PERMISSION)));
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
      menus: new Set(),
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
    if (skus.size === 0 && names.size === 0 && menus.size === 0) return index;

    const client = this.client();
    const [products, storeMenus] = await Promise.all([
      skus.size === 0 && names.size === 0 ? Promise.resolve([]) : client.products.findMany({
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
      index.menus.add(keyValue(menu.name) ?? '');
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
   * Legacy writer, unchanged, plus what the undo needs on each created row,
   * as `relation_link` effects the runner persists in `import_run_effects`
   * (contract `ApplyRowResult.effects`, §3.5, §4.6):
   * - the menu, section and dish product the writer created for the row
   *   (`MenuItemsApplyRowResult.collateral`);
   * - each visibility flag of an existing dish that was `false` right before
   *   this call, since `addItem` promotes both to `true`. The runner calls once
   *   per block of a page: `MenuItemsImportTarget.save` adds what an earlier
   *   block had already shown;
   * - on the first created row of the page, what a failed row created and no
   *   created row reused (`report_unclaimed_collateral`): failed rows are not
   *   items, so that row's undo sweeps them (`sweepOrphans`). Without any
   *   created row they stay on the failed ones, for another call of the page.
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
    const results = (await super.applyPage(session, rows, {
      ...options,
      report_unclaimed_collateral: true,
    } as MenuItemsApplyOptions)) as MenuItemsApplyRowResult[];
    const orphans: ApplyRowEffect[] = [];
    for (const result of results) {
      if (result.status === 'created' || !result.collateral) continue;
      const { menu_id, section_id, product_id } = result.collateral;
      if (product_id !== undefined) {
        orphans.push(
          collateralEffect(MENU_ITEM_EFFECT_TABLES.product, product_id),
        );
      }
      if (section_id !== undefined) {
        orphans.push(
          collateralEffect(MENU_ITEM_EFFECT_TABLES.section, section_id),
        );
      }
      if (menu_id !== undefined) {
        orphans.push(collateralEffect(MENU_ITEM_EFFECT_TABLES.menu, menu_id));
      }
    }
    const owner = results.find((result) => result.status === 'created');
    const loose = results.find((result) => result.collateral);
    return results.map((result) => {
      if (result.status !== 'created') {
        if (!result.collateral) return result;
        const { collateral: _orphan, ...rest } = result;
        return !owner && result === loose ? { ...rest, effects: orphans } : rest;
      }
      const effects: ApplyRowEffect[] = [];
      const collateral = result.collateral;
      if (collateral?.menu_id !== undefined) {
        effects.push(
          collateralEffect(MENU_ITEM_EFFECT_TABLES.menu, collateral.menu_id),
        );
      }
      if (collateral?.section_id !== undefined) {
        effects.push(
          collateralEffect(
            MENU_ITEM_EFFECT_TABLES.section,
            collateral.section_id,
          ),
        );
      }
      if (collateral?.product_id !== undefined) {
        effects.push(
          collateralEffect(
            MENU_ITEM_EFFECT_TABLES.product,
            collateral.product_id,
          ),
        );
      }
      const productId = productIdByRow.get(result.row);
      const before =
        productId !== undefined ? visibility.get(productId) : undefined;
      if (before) {
        for (const flag of VISIBILITY_FLAGS) {
          if (!before[flag]) {
            effects.push(
              collateralEffect(
                MENU_ITEM_EFFECT_TABLES[flag],
                before.product_id,
              ),
            );
          }
        }
      }
      if (result === owner) {
        for (const orphan of orphans) {
          const known = effects.some(
            (e) =>
              e.ref_table === orphan.ref_table && e.ref_id === orphan.ref_id,
          );
          if (!known) effects.push(orphan);
        }
      }
      return effects.length > 0 ? { ...result, effects } : result;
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

  /**
   * Visibility of the dishes `ids` before the page of `tableId`, kept in its
   * mark on another connection (`keepEvidence`): what an earlier attempt said
   * wins, because it may have shown them already. `now`: as this one finds them.
   */
  async keepVisibility(tableId: string, ids: number[], ctx: ApplyCtx) {
    const now = Object.fromEntries([...(await this.readVisibility(ids))].map(([id, dish]) => [id, { ...dish }]));
    const before = await keepEvidence(this.prisma.withoutScope() as unknown as ExistingRawClient, tableId, DISH_VISIBILITY, now, 'first', ctx);
    return { before, now };
  }

  /** Turns off the `flags` of a dish that the writer turned on before failing to place it. */
  async hideAgain(productId: number, flags: readonly VisibilityFlag[], ctx: ApplyCtx): Promise<void> {
    await ctx.tx.products.updateMany({
      where: { id: productId, store_id: ctx.snapshot.store_id, OR: flags.map((flag) => ({ [flag]: true })) },
      data: { ...Object.fromEntries(flags.map((flag) => [flag, false])), updated_at: new Date() },
    });
  }

  /**
   * Of the dishes `ids`, the ones a page whose first attempt started at
   * `since` may have shown, with their name: visible, and changed since then.
   */
  async maybeShown(ids: number[], since: Date, ctx: ApplyCtx): Promise<Map<number, string>> {
    if (ids.length === 0) return new Map();
    const found = await ctx.tx.products.findMany({
      where: {
        id: { in: [...new Set(ids)] },
        store_id: ctx.snapshot.store_id,
        updated_at: { gte: since },
        OR: VISIBILITY_FLAGS.map((flag) => ({ [flag]: true })),
      },
      select: { id: true, name: true },
    });
    return new Map(found.map(({ id, name }) => [id, name]));
  }

  // ─── Undo (§9.2, §9.3) ────────────────────────────────────────────────────

  /**
   * Base probe (the section item itself), plus the dish product the run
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
      const probed = items.filter(
        (item) =>
          !flagged.has(item.id) &&
          item.revert_status !== 'reverted' &&
          item.entity === this.key &&
          item.action === 'created' &&
          item.store_id === storeId &&
          item.entity_id !== null,
      );
      if (probed.length === 0) return found;
      const sectionItems = await tx.menu_section_items.findMany({
        where: {
          id: { in: probed.map((item) => item.entity_id as number) },
          menu_section: { store_id: storeId },
        },
        select: { id: true, product_id: true },
      });
      const productBySectionItem = new Map(
        sectionItems.map((s) => [Number(s.id), Number(s.product_id)]),
      );
      const byRun = new Map<number, ImportRunItemV2[]>();
      for (const item of probed) {
        byRun.set(item.run_id, [...(byRun.get(item.run_id) ?? []), item]);
      }
      const useByProduct = new Map<
        number,
        { ref_table: string; ref_id: number } | null
      >();
      for (const [runId, runItems] of byRun) {
        const productIds = [
          ...new Set(
            runItems
              .map((item) => productBySectionItem.get(item.entity_id as number))
              .filter((id): id is number => id !== undefined),
          ),
        ];
        const created = await loadCollateralRefs(tx, {
          run_id: runId,
          store_id: storeId,
          entity: this.key,
          ref_tables: [MENU_ITEM_EFFECT_TABLES.product],
          ref_ids: productIds,
        });
        const createdIds = new Set(created.map((ref) => ref.ref_id));
        const falling = await this.fallingRecipes(
          tx,
          { run_id: runId, store_id: storeId },
          [...createdIds],
          (ctx as Pick<PosteriorProbeCtx, 'kept_item_ids'>).kept_item_ids,
        );
        for (const item of runItems) {
          const productId = productBySectionItem.get(item.entity_id as number);
          if (productId === undefined || !createdIds.has(productId)) continue;
          if (!useByProduct.has(productId)) {
            useByProduct.set(
              productId,
              await this.findDishUse(tx, productId, storeId, falling),
            );
          }
          const use = useByProduct.get(productId);
          if (use) {
            found.push({
              item_id: item.id,
              reason: 'used_downstream',
              ref: use,
            });
          }
        }
      }
    } catch (error) {
      this.logger.warn(
        `laterActivity(menu_items collaterals, ${items.length} items) could not probe: ${(error as Error)?.message ?? String(error)}`,
      );
    }
    return found;
  }

  /** §9.5: a menu line uses its dish. */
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
        SELECT i."id", 'products' AS entity, i."product_id" AS entity_id
        FROM "menu_section_items" i
        JOIN "menu_sections" s ON s."id" = i."menu_section_id" AND ${tenantSql(store, 's')}
        WHERE i."id" = ANY(${ids}::int[])`,
    );
  }

  /**
   * Withdraws everything the run created around this dish, in reverse order
   * of creation. What the run created comes from its `relation_link`
   * effects (`MENU_ITEM_EFFECT_TABLES`), read by run and referenced id, so
   * the item that empties a collateral withdraws it whatever the undo order:
   * 1. When the dish product was created by the run and is already used
   *    (orders, kitchen tickets, bookings, productions…), nothing is touched
   *    and the item is `used_downstream`.
   * 2. The section item is removed (like «quitar del menú»).
   * 3. The visibility flags the run promoted on an existing dish go back to
   *    `false` when every placement it keeps predates the run (it was on
   *    those menus with the flags `false`) and they are still the `true`
   *    `addItem` set (a later manual change, or a placement added since the
   *    run started, keeps them).
   * 4. The dish product the run created is archived, when it is on no menu.
   * 5. The section and the menu the run created are deleted when they are
   *    empty and have no availability windows (no history of their own,
   *    §9.1 regla 3); otherwise they stay, and the item that recorded them
   *    says so.
   * Every write carries the store explicitly: `tx` has no store scope.
   */
  protected override async revertCreated(
    item: BulkImportUndoItem,
    tx: Record<string, unknown>,
  ): Promise<BulkImportUndoOutcome> {
    const client = tx as unknown as RevertClient;
    const storeId = item.store_id;

    const [found] = await client.menu_section_items.findMany({
      where: { id: item.entity_id, menu_section: { store_id: storeId } },
      select: {
        id: true,
        product_id: true,
        menu_section_id: true,
        menu_section: { select: { menu_id: true } },
      },
    });
    if (!found) {
      return {
        status: 'skipped',
        reason: 'not_found',
        message: 'El plato ya no está en esa sección.',
      };
    }
    const productId = Number(found.product_id);
    const sectionId = Number(found.menu_section_id);
    const menuId =
      found.menu_section?.menu_id !== undefined
        ? Number(found.menu_section.menu_id)
        : null;

    const refs = await loadCollateralRefs(client, {
      run_id: item.run_id,
      store_id: storeId,
      entity: this.key,
      ref_tables: MENU_ITEM_EFFECT_TABLE_LIST,
      ref_ids: [productId, sectionId, ...(menuId !== null ? [menuId] : [])],
    });
    const created = (table: string, id: number): CollateralRef | undefined =>
      refs.find((ref) => ref.ref_table === table && ref.ref_id === id);
    const recordedHere = (ref: CollateralRef | undefined): boolean =>
      ref !== undefined && item.id !== undefined && ref.item_id === item.id;

    const createdProduct = created(MENU_ITEM_EFFECT_TABLES.product, productId);
    if (createdProduct) {
      const use = await this.findDishUse(client, productId, storeId);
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
      where: { product_id: productId, menu_section: { store_id: storeId } },
    });

    if (createdProduct) {
      if (placements === 0) {
        await client.products.updateMany({
          where: {
            id: productId,
            store_id: storeId,
            state: { not: 'archived' },
          },
          data: { state: 'archived', updated_at: new Date() },
        });
      } else if (recordedHere(createdProduct)) {
        notes.push('El plato creado sigue en otro menú; no se archiva.');
      }
    } else {
      const promoted = VISIBILITY_FLAGS.filter((flag) =>
        created(MENU_ITEM_EFFECT_TABLES[flag], productId),
      );
      // Placements that predate the run were there while the flags were
      // `false`, so they do not hold the promotion; one placed since the run
      // started (another row of the run, or someone later) keeps it.
      const placedSinceRun =
        promoted.length === 0 || placements === 0
          ? 0
          : await this.placementsSinceRun(
              client,
              item.run_id,
              productId,
              storeId,
            );
      if (promoted.length > 0 && placedSinceRun === 0) {
        const restored = await this.restoreVisibility(
          client,
          productId,
          promoted,
          storeId,
        );
        if (!restored) {
          notes.push(
            'La visibilidad del plato cambió después de la importación; se deja como está.',
          );
        }
      }
    }

    const createdSection = created(MENU_ITEM_EFFECT_TABLES.section, sectionId);
    if (createdSection) {
      const kept = await this.removeEmptySection(client, sectionId, storeId);
      if (kept && recordedHere(createdSection)) {
        notes.push('La sección creada tiene otros platos; se conserva.');
      }
    }
    const createdMenu =
      menuId !== null
        ? created(MENU_ITEM_EFFECT_TABLES.menu, menuId)
        : undefined;
    if (createdMenu && menuId !== null) {
      const kept = await this.removeEmptyMenu(client, menuId, storeId);
      if (kept && recordedHere(createdMenu)) {
        notes.push('El menú creado tiene otras secciones; se conserva.');
      }
    }

    notes.push(
      ...(await this.sweepOrphans(
        client,
        item,
        storeId,
        new Set([
          `${MENU_ITEM_EFFECT_TABLES.product}#${productId}`,
          `${MENU_ITEM_EFFECT_TABLES.section}#${sectionId}`,
          ...(menuId !== null
            ? [`${MENU_ITEM_EFFECT_TABLES.menu}#${menuId}`]
            : []),
        ]),
      )),
    );

    return notes.length > 0
      ? { status: 'reverted', message: notes.join(' ') }
      : { status: 'reverted' };
  }

  /**
   * Records this item carries for failed rows of its page (see `applyPage`):
   * the dish product is archived when it is unused and on no menu, then the
   * sections and the menus are deleted when empty. One that is used or holds
   * something stays, with a note; it never blocks the item. `handled` are the
   * item's own records, already settled by `revertCreated`.
   */
  private async sweepOrphans(
    client: RevertClient,
    item: BulkImportUndoItem,
    storeId: number,
    handled: ReadonlySet<string>,
  ): Promise<string[]> {
    if (item.id === undefined) return [];
    const recorded = await loadCollateralRefs(client, {
      run_id: item.run_id,
      store_id: storeId,
      entity: this.key,
      ref_tables: [
        MENU_ITEM_EFFECT_TABLES.product,
        MENU_ITEM_EFFECT_TABLES.section,
        MENU_ITEM_EFFECT_TABLES.menu,
      ],
      item_ids: [item.id],
    });
    const orphans = recorded.filter(
      (ref) => !handled.has(`${ref.ref_table}#${ref.ref_id}`),
    );
    const of = (table: string) => [
      ...new Set(
        orphans.filter((r) => r.ref_table === table).map((r) => r.ref_id),
      ),
    ];
    const notes: string[] = [];
    let kept = false;
    for (const productId of of(MENU_ITEM_EFFECT_TABLES.product)) {
      const use = await this.findDishUse(client, productId, storeId);
      const placed = use
        ? 0
        : await client.menu_section_items.count({
            where: {
              product_id: productId,
              menu_section: { store_id: storeId },
            },
          });
      if (use || placed > 0) {
        kept = true;
        continue;
      }
      await client.products.updateMany({
        where: { id: productId, store_id: storeId, state: { not: 'archived' } },
        data: { state: 'archived', updated_at: new Date() },
      });
    }
    for (const sectionId of of(MENU_ITEM_EFFECT_TABLES.section)) {
      if (await this.removeEmptySection(client, sectionId, storeId))
        kept = true;
    }
    for (const menuId of of(MENU_ITEM_EFFECT_TABLES.menu)) {
      if (await this.removeEmptyMenu(client, menuId, storeId)) kept = true;
    }
    if (kept) {
      notes.push(
        'Lo que creó una fila fallida de esta carga ya se usa o tiene contenido; se conserva.',
      );
    }
    return notes;
  }

  /**
   * Puts back to `false` the `promoted` flags that are still the `true` that
   * `addItem` wrote. `false` when one changed since (someone hid or
   * re-published the dish): nothing is overwritten.
   */
  private async restoreVisibility(
    client: RevertClient,
    productId: number,
    promoted: readonly VisibilityFlag[],
    storeId: number,
  ): Promise<boolean> {
    const [current] = await client.products.findMany({
      where: { id: productId, store_id: storeId },
      select: { id: true, is_sellable: true, available_for_ecommerce: true },
    });
    if (!current) return true;
    const data: Record<string, unknown> = {};
    let changedAfter = false;
    for (const flag of promoted) {
      if (current[flag] === true) data[flag] = false;
      else changedAfter = true;
    }
    if (Object.keys(data).length > 0) {
      await client.products.updateMany({
        where: { id: productId, store_id: storeId },
        data: { ...data, updated_at: new Date() },
      });
    }
    return !changedAfter;
  }

  /**
   * Placements of the dish created at or after the run started (or of
   * unknown age), store-scoped through the section. Compared in SQL, so the
   * `timestamp` of the placement and the `timestamptz` of the run use the
   * same session time zone. `null` (keep the flags) when the answer is not a
   * count; a missing run counts every placement.
   */
  private async placementsSinceRun(
    client: RevertClient,
    runId: number,
    productId: number,
    storeId: number,
  ): Promise<number | null> {
    const scope = { store_id: storeId };
    const rows = await importScopedQueryRaw<{ n: unknown }[]>(
      client as unknown as Parameters<typeof importScopedQueryRaw>[0],
      importScopedSql`
        SELECT count(*)::int AS n
          FROM "menu_section_items" msi
          JOIN "menu_sections" s
            ON s."id" = msi."menu_section_id"
           AND ${tenantSql(scope, 's')}
         WHERE msi."product_id" = ${productId}
           AND (
             msi."created_at" IS NULL
             OR msi."created_at" >= COALESCE(
               (SELECT r."created_at"
                  FROM "import_runs" r
                 WHERE r."id" = ${runId}
                   AND ${tenantSql(scope, 'r')}),
               '-infinity'::timestamptz
             )
           )`,
    );
    const n = Number(rows?.[0]?.n);
    return Number.isSafeInteger(n) && n >= 0 ? n : null;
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
   * another store is never probed. `falling`: recipes that do not count
   * (see `fallingRecipes`); the undo itself passes none, so a dish whose
   * recipe is still active is never archived.
   */
  private async findDishUse(
    client: RevertClient,
    productId: number,
    storeId: number,
    falling: readonly number[] = [],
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
        where: {
          [dependent.foreignKey]: productId,
          ...(STORE_SCOPED_DEPENDENTS.has(dependent.model)
            ? { store_id: storeId }
            : {}),
          ...RECIPE_DEPENDENTS[dependent.model]?.(falling),
        },
        select: { id: true },
        take: 1,
      });
      if (row) return { ref_table: dependent.model, ref_id: Number(row.id) };
    }
    return null;
  }

  /**
   * Recipes the run created with these dishes (as the dish or as a component)
   * and that its undo takes out first (`recipes` ranks above `menu_items`).
   * The probe runs before anything is undone, so they are no use yet; same
   * rule as `own_items` of the shared probe: one that stayed `blocked` or
   * `failed` counts, unless a preview (`kept`) says it is tried again.
   */
  private async fallingRecipes(
    client: RevertClient,
    run: { run_id: number; store_id: number },
    productIds: readonly number[],
    kept?: readonly number[],
  ): Promise<number[]> {
    if (productIds.length === 0) return [];
    const scope = { store_id: run.store_id };
    const falls = Prisma.sql`i."revert_status" NOT IN ('blocked', 'failed')`;
    const rows = await importScopedQueryRaw<{ recipe_id: unknown }[]>(
      client as unknown as Parameters<typeof importScopedQueryRaw>[0],
      importScopedSql`
        SELECT r."id" AS recipe_id
          FROM "import_run_items" i
          JOIN "recipes" r
            ON r."id" = i."entity_id"
           AND ${tenantSql(scope, 'r')}
         WHERE i."run_id" = ${run.run_id}
           AND ${tenantSql(scope, 'i')}
           AND i."entity" = 'recipes'
           AND i."action" = 'created'
           AND ${kept ? Prisma.sql`(${falls} OR i."id" <> ALL(${kept.map(String)}::bigint[]))` : falls}
           AND (r."product_id" = ANY(${[...productIds]}::int[])
             OR EXISTS (
               SELECT 1 FROM "recipe_items" c
                WHERE c."recipe_id" = r."id"
                  AND c."component_product_id" = ANY(${[...productIds]}::int[])))`,
    );
    return (rows ?? [])
      .map((row) => Number(row.recipe_id))
      .filter((id) => Number.isSafeInteger(id) && id > 0);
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

const dishDependentLabel = (model: string): string =>
  DISH_PRODUCT_DEPENDENTS.find((d) => d.model === model)?.label ??
  'otro registro';
