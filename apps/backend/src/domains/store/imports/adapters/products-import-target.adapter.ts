import { Prisma } from '@prisma/client';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { RequestContextService } from '@common/context/request-context.service';
import type { UomRef } from '@common/money-kernel/uom-conversion';
import { generateSlug } from '@common/utils/slug.util';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { BulkImportEntityHandler } from '../../bulk-import/bulk-import.types';
import {
  buildProductTree,
  extractRowAttributes,
  toBulkProductPayload,
  type ParsedProductNode,
  type ParsedVariantItem,
  type ProductTreeParsers,
  type ProductTreeRawRow,
  type ProductTreeTableFacts,
  type StoreProductRef,
} from '../../bulk-import/handlers/product-tree.util';
import { BULK_ENTITY_PROFILES } from '../../bulk-import/services/bulk-column-mapper.service';
import type { ProductsBulkService } from '../../products/products-bulk.service';
import { INITIAL_QUANTITY_NOT_FOR_PREPARED } from '../../products/services/product-kitchen-fields.util';
import { parseProductTypeCell } from '../../products/services/product-type-cell.util';
import { TAX_APPROVE_PERMISSION, canApproveTaxesInContext } from '../../products/tax-review/product-tax-approval';
import { syncProductSaleUoms } from '../../products/services/sale-uoms-sync.util';
import { salesTaxTypeWhere } from '../../taxes/utils/sales-tax-type.util';
import { cleanupVariantForeignKeys } from '../../products/services/product-variant.service';
import {
  resolveBrand,
  resolveCategory,
  type CatalogRef,
} from '../../products/utils/catalog-refs';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportScopedSql,
  type ImportTenantScope,
} from '../common/import-tenant-sql';
import { importSplitCreatedProducts, importSplitNamedParentSku } from '../common/import-split-runs';
import type {
  ApplyCtx,
  ApplyRowResult,
  ImportTargetHandler,
  ImportValidateScope,
  RevertCtx,
} from '../contracts/import-target-handler.types';
import {
  bestCandidate,
  changeOf,
  decideProductGroup,
  derivedIssue,
  nameKey,
  textKey,
  type ExistingKey,
} from '../match/import-existing.core';
import {
  candidatesOf,
  loadReadScope,
  idsByText,
  MANY_VALUES,
  readExistingProducts,
  requestReadScope,
  type ExistingRawClient,
  type ExistingReadScope,
} from '../match/import-existing.reader';
import { givesBack, takenKeys, type ImportReturnedKey } from '../match/import-taken-keys';
import type { AdoptedRows, ImportAdoptionHook, ImportOriginals, ImportUpdateAdoptionHook, InterruptedRows, InterruptedUpdates } from '../match/import-interrupted';
import {
  IMPORT_CHOSEN_STOCK_MOVEMENT,
  isChangingChoice,
  isChosenRow,
  shownChanges,
  shownCountRow,
  type ImportChoiceHooks,
  type ImportChosenRow,
  type ImportShownStock,
  type ImportChosenScope,
  type ImportExistingPlan,
} from '../match/import-existing-choice';
import { fileRowOf, fileRowsWith, type ImportFileRepeatHooks, type ImportFileRow, type ImportFileScope } from '../match/import-file-repeats';
import { busyRow, writeChosenRows } from '../apply/import-chosen-rows';
import type { ImportApplyPageCtx, ImportApplyRowResult } from '../apply/import-apply.types';
import {
  isLeftOutRow,
  type ImportExistingDetail,
  type ImportExistingHooks,
  type ImportExistingVerdicts,
  type ImportMatchRow,
  type ImportTogetherScope,
} from '../match/import-existing.types';
import {
  IMPORT_TARGET_MOVEMENTS,
  IMPORT_TARGET_PERMISSIONS,
  type FieldSpec,
  type FieldSpecType,
  type ImportRowIssue,
  type ImportRowValidation,
  type ImportRunEffect,
  type ImportRunItem,
  type ImportStagingRow,
  type LaterActivity,
  type MovementKind,
  type RelationSpec,
  type RevertOutcome,
} from '../contracts/imports-contract';
import {
  PRODUCT_VARIANT_ENTITY_TABLE,
  PROBE_VARIANT_ENTITY,
  PosteriorActivityProbe,
  mergeLaterActivity,
  type ProbeDependent,
  type ProbeEntityTable,
} from '../revert/posterior-activity.probe';
import { USED_IN_OTHER_STORE_KEY } from '../revert/import-revert-words';
import { usedInOtherStore } from '../revert/undo-guard';
import {
  VARIANT_REFERENCING_TABLES,
  type VariantReference,
} from '../revert/variant-references';
import { newProductTracks } from './import-run-stock.preview';
import { IMPORT_NEW_REFERENCE, type ImportNewReferenceIssue } from '../staging/staging.types';
import { ProductsExistingWriter, type ProductExistingUnit, type ProductsChoiceServices } from './products-existing.writer';
import {
  BulkImportTargetAdapter,
  computeImportAfterHash,
  type BulkImportTargetAdapterConfig,
} from './bulk-import-target.adapter';
import {
  MEASURE_CODES,
  MEASURE_DECISION,
  SOLD_BY_UNIT,
  answeredUnits,
  asksMeasure,
  canAskMeasure,
  countsWithoutUnit,
  doubtfulQuantity,
  howToWrite,
  measureCard,
  measureNotices,
  measureNumber,
  measureOf,
  measureRow,
  measuredData,
  notConverted,
  readMeasureAnswer,
  readsDecimal,
  settlesDoubt,
  stockBasis,
  stockUnitOf,
  stockedOf,
  stockedRow,
  unitAsSize,
  unusedMeasure,
  withMeasure,
  withStocked,
  withoutMeasure,
  type MeasureAnswer,
  type MeasureCard,
  type MeasuredProduct,
  type RowMeasure,
} from './products-measure';
import { TAX_READ_CODE, saysRate, taxNames, taxReader, type NamedTax, type TaxReading } from './products-tax-names';
import { TAX_NOT_APPROVED, bringsIva, loadChangesTaxes, readProductTaxState, recordProductTaxChange, saysTaxNotApproved } from './products-tax-change';

/**
 * Products target of the universal importer (odd/tasks/importador-universal.md
 * §5.3.1 «Productos», «Variantes», «Categorías y marcas», «Impuestos de
 * producto», «Precios», «Variante en producto ajeno», «Reactivar lo que un
 * deshacer desactivó»; unit u3-03, rescue of f0-07). Covers R4, R5, R8, D2.
 *
 * Como dueño de una tienda que migra su catálogo con el Importador, quiero
 * cargar productos con sus variantes, precios, categorías, marcas e impuestos
 * desde un archivo para no digitarlos; y si me equivoco, deshacer la carga y
 * que todo quede como estaba (D2), sin perder ventas ni órdenes que ya usen
 * lo importado.
 *
 * Writer (C1): `ProductsBulkService.uploadProducts`, the same one the legacy
 * paths use, untouched. It opens its own transactions (`undo: 'best_effort'`),
 * so the runner records the items after it writes (§3.5, §13.4). It is called
 * WITHOUT `initialLoad`, `allowVariantStock` nor `stock_quantity`: the writer
 * never runs `applyInitialLoadAdjustment`. The «Cantidad» column becomes one
 * stock row per product or variant row ({@link stockRows}) that the runner
 * loads with the adapter of u3-05 (`inventory_adjustments`), same `group_key`,
 * `source_module = importSourceModule(run.public_id)` (§5.3.1, §5.4).
 *
 * Variants follow the writer's tree (`buildProductTree`, pure function shared
 * with the legacy handler): explicit `parent_sku` (parent in the file or in
 * the store), A (contiguous variant rows), B («S; M; L» in one cell) and C
 * (one row per combination under a repeated name). The preview and the load
 * build the SAME tree ({@link previewTree}).
 *
 * Integration contract with the runner (u2-05) and the undo engine (u3-13);
 * steps 1 and 3 are the optional hooks `prepareReferences` and `stockRows`
 * of `ImportTargetHandler` (contracts/import-target-handler.types.ts):
 * 1. {@link prepareReferences}`(rows, ctx)` runs BEFORE the page, in its own
 *    transaction that commits before {@link applyPage}: it creates (or
 *    reactivates) the categories and brands of the page with
 *    `resolveCategory`/`resolveBrand` in `ctx.tx` and returns one item per
 *    record it wrote (`exact`). It also reactivates a product a previous
 *    import undo archived (only for create, update and upsert tables). The
 *    writer runs outside `ctx.tx` and only sees committed rows, so they must
 *    be committed first, and the runner records these items BEFORE the page.
 *    Enforced, not trusted: before the writer the page reads them on the base
 *    client (another connection) and a row whose reference is not committed
 *    fails closed with `reference_uncommitted` (no silent «sin marca», no
 *    wait on `ctx.tx`). A head row the page rejects anyway creates nothing.
 * 2. {@link applyPage} resolves those references by name (they must exist and
 *    be active), calls the writer with the ids, and returns per row the items
 *    it wrote ({@link ProductsApplyRowResult.items}: the product, and each
 *    variant as `product_variants`), with `before`, `after` and `after_hash`
 *    already captured, and the row's `group_key` (row_ref of its head row).
 *    A page must hold whole groups (the runner pages by `group_key`). The
 *    page transaction must be READ COMMITTED (checked: it throws otherwise):
 *    the adapter reads with `ctx.tx` what the writer committed. For a
 *    product the run already holds an item for (reactivated in step 1, or
 *    written by an earlier table of the run) it merges into that item
 *    (§4.6) instead of emitting another; a reactivated product whose row
 *    fails goes back to archived in `ctx.tx`. The writer commits each chunk
 *    of {@link WRITER_CHUNK} products on its own: the page size must keep the
 *    writer inside the page transaction window, or those products would be
 *    committed with no items (sized by u2-05/u5-15).
 * 3. {@link stockRows} turns the «Cantidad» of the applied rows into rows of
 *    the u3-05 target, emitted by the runner after the products.
 *
 * Undo (§9.3, D2), inside the undo engine's transaction:
 * - product created → archived (the whole tree goes with it), unless sold,
 *   ordered, quoted, dispatched, reserved or moved by others; product updated
 *   → price, data, categories and taxes restored while `after_hash` holds;
 * - variant of a product the run created → nothing to write: the parent is
 *   archived with its tree (a used variant blocks the whole tree);
 * - variant the run ADDED to a foreign product: (1) stock loaded by the run →
 *   never deleted, u3-05 compensates it to 0 and it stays
 *   `blocked/used_downstream` («XL quedó en 0; elimínala desde el producto si
 *   ya no la necesitas»); (2) any row outside the run in the tables of
 *   `variant-references.ts` → `blocked/used_downstream`; (3) otherwise it is
 *   deleted in the item's transaction with `cleanupVariantForeignKeys`;
 * - product reactivated (archived by a previous undo) → archived again with
 *   the data it had, under the same rules as a created one plus the
 *   `after_hash` of everything the page wrote;
 * - category or brand created → archived unless a foreign product uses it;
 *   reactivated → archived again while nobody changed its state and no live
 *   foreign product uses it.
 */

/** Notice of a SKU two sheets of the file bring (u6-17). */
const SKU_REPEATED_IN_FILE = 'sku_repeated_in_file';

// ─── Fields and relations ──────────────────────────────────────────────────

interface ProductFieldDef {
  key: string;
  label: string;
  type: FieldSpecType;
  required?: boolean;
  max_length?: number;
  examples?: string[];
  unit?: string;
  description?: string;
}

/**
 * Fields of the products target. Keys are the writer's canonical keys
 * (`BULK_ENTITY_PROFILES.products`), so the preview, the tree and the writer
 * read the same names; synonyms come from that same profile.
 */
const PRODUCT_FIELD_DEFS: readonly ProductFieldDef[] = [
  { key: 'name', label: 'Nombre', type: 'string', required: true, max_length: 255, examples: ['Camiseta básica'] },
  { key: 'sku', label: 'SKU', type: 'string', max_length: 100, examples: ['CAM-001'] },
  { key: 'barcode', label: 'Código de barras', type: 'string', max_length: 64, examples: ['7701234567890'] },
  { key: 'base_price', label: 'Precio de venta', type: 'money', required: true, examples: ['45000'] },
  { key: 'cost_price', label: 'Costo', type: 'money', examples: ['28000'] },
  { key: 'stock_quantity', label: 'Cantidad', type: 'integer', examples: ['12'], description: 'Lo que diga la tarjeta «¿Qué es la columna Cantidad?»: stock inicial, conteo o ajuste. Se carga como movimiento de inventario, no en el producto.' },
  { key: 'brand_name', label: 'Marca', type: 'reference', max_length: 100 },
  { key: 'category_names', label: 'Categorías', type: 'reference', description: 'Varias separadas por coma.' },
  { key: 'description', label: 'Descripción', type: 'text' },
  { key: 'product_type', label: 'Tipo de producto', type: 'string', description: '«Servicio» crea un servicio y «Preparado», un plato (solo restaurantes); cualquier otro valor, un producto físico.' },
  { key: 'track_inventory', label: 'Controla inventario', type: 'boolean' },
  { key: 'is_on_sale', label: 'En oferta', type: 'boolean' },
  { key: 'sale_price', label: 'Precio de oferta', type: 'money' },
  { key: 'tax_category_names', label: 'Impuestos', type: 'reference', description: 'Varios separados por coma; deben existir en la tienda.' },
  { key: 'weight', label: 'Peso', type: 'number', unit: 'kg' },
  { key: 'parent_sku', label: 'SKU padre', type: 'string', max_length: 100, description: 'Convierte la fila en variante del producto con ese SKU.' },
  { key: 'row_type', label: 'Tipo de fila', type: 'string' },
  { key: 'variant_size', label: 'Talla', type: 'string' },
  { key: 'variant_color', label: 'Color', type: 'string' },
  { key: 'variant_diameter', label: 'Diámetro', type: 'string' },
  { key: 'variant_material', label: 'Material', type: 'string' },
  { key: 'attr_name_1', label: 'Atributo 1', type: 'string' },
  { key: 'attr_value_1', label: 'Valor atributo 1', type: 'string' },
  { key: 'attr_name_2', label: 'Atributo 2', type: 'string' },
  { key: 'attr_value_2', label: 'Valor atributo 2', type: 'string' },
  { key: 'attr_name_3', label: 'Atributo 3', type: 'string' },
  { key: 'attr_value_3', label: 'Valor atributo 3', type: 'string' },
];

export const PRODUCTS_IMPORT_FIELDS: readonly FieldSpec[] = PRODUCT_FIELD_DEFS.map(
  ({ required, ...def }) => ({
    ...def,
    required: required ?? false,
    synonyms: [...((BULK_ENTITY_PROFILES.products.synonyms as Record<string, string[]>)[def.key] ?? [])],
  }),
);

/**
 * References of a product row (§2.2, §4.3). Categories and brands are created
 * after the preview shows «Se creará…» (`ask_create`); taxes must exist. The
 * supplier is not a field of this target: its column is not loaded nor
 * creates suppliers (§18.4.1) and the table says so in
 * `supplier_column_not_loaded`. The product–supplier link brings it (e2-07).
 */
export const PRODUCTS_IMPORT_RELATIONS: readonly RelationSpec[] = [
  { field: 'category_names', target: 'categories', target_field: 'name', cardinality: 'many_to_many', on_missing: 'ask_create' },
  { field: 'brand_name', target: 'brands', target_field: 'name', cardinality: 'many_to_one', on_missing: 'ask_create' },
  { field: 'tax_category_names', target: 'tax_categories', target_field: 'name', cardinality: 'many_to_many', on_missing: 'error' },
];

/** Movements of the products target (u0-03 catalogue). */
export const PRODUCTS_IMPORT_MOVEMENTS: readonly MovementKind[] =
  IMPORT_TARGET_MOVEMENTS.products;

/** Fields a `price_update` row changes (the writer never rewrites the cost of an existing product). */
const PRICE_FIELDS = ['base_price', 'sale_price', 'is_on_sale'] as const;

/** Variation above which a price change warns (§5.3.1 «Precios»). */
export const PRODUCTS_PRICE_CHANGE_WARN_RATIO = 0.5;

/** Writer chunk (same as the legacy handler). */
const WRITER_CHUNK = 100;

/** Parent SKUs per query: a whole table may name more than the 32.767 parameters Postgres takes. */
const PARENT_LOOKUP_CHUNK = 5_000;

/** Filter of the products of the store with one of `skus`, ignoring capitals: many of them read the store once, not once each. */
async function withSku(db: ExistingRawClient, store_id: number, skus: string[]): Promise<Prisma.productsWhereInput> {
  if (skus.length < MANY_VALUES) return { OR: skus.map((sku) => ({ sku: { equals: sku, mode: 'insensitive' } })) };
  return { id: { in: await idsByText(db, { store_id }, 'products', [[{ column: 'sku', values: skus }]]) } };
}

/** Length of `products.slug`. */
const SLUG_MAX = 255;

/** Variant axis columns (one variant per value; «S; M; L» splits on ; and |). */
const VARIANT_AXIS_FIELDS = ['variant_size', 'variant_color', 'variant_diameter', 'variant_material'] as const;
const VARIANT_ATTR_INDEXES = [1, 2, 3] as const;

/** Columns of `products` the import writes and the undo restores (never stock nor cost). */
export const PRODUCT_TRACKED_COLUMNS = [
  'name',
  'barcode',
  'base_price',
  'sale_price',
  'is_on_sale',
  'description',
  'brand_id',
  'weight',
  'product_type',
  'track_inventory',
  'state',
  // «Excluido de IVA» goes with the taxes: an IVA in the file ends it.
  'iva_excluded',
] as const;

/** How a product is sold and kept (u5-55): written, and given back, only with one that comes back from the archive. */
const MEASURE_COLUMNS = ['pricing_type', 'stock_uom_id', 'purchase_uom_id', 'purchase_to_stock_factor', 'price_unit_quantity'] as const;
const SALE_UNITS_KEY = 'sale_units';
/** Relation lists of a product the import writes and the undo restores. */
const CATEGORY_LIST_KEY = 'category_ids';
const TAX_LIST_KEY = 'tax_categories';
/** What an undo gives back of a product that came back: its data and its units. */
const REACTIVATED_KEYS = [...PRODUCT_TRACKED_COLUMNS, CATEGORY_LIST_KEY, TAX_LIST_KEY, ...MEASURE_COLUMNS, SALE_UNITS_KEY] as const;

/** Columns of `product_variants` the import writes and the undo restores. */
export const VARIANT_TRACKED_COLUMNS = [
  'sku',
  'name',
  'barcode',
  'price_override',
  'is_on_sale',
  'sale_price',
  'attributes',
  'image_id',
] as const;

/** Staging field → `products` column. */
const PRODUCT_FIELD_COLUMN: Readonly<Record<string, string>> = {
  name: 'name',
  barcode: 'barcode',
  base_price: 'base_price',
  sale_price: 'sale_price',
  is_on_sale: 'is_on_sale',
  description: 'description',
  brand_name: 'brand_id',
  weight: 'weight',
  product_type: 'product_type',
  track_inventory: 'track_inventory',
};

/** Copy keys of the undo outcomes (the history screen renders them, §14.9). */
export const PRODUCTS_REVERT_MESSAGE_KEYS = {
  variant_zeroed: 'imports.revert.products.variant_zeroed',
  variant_used: 'imports.revert.products.variant_used',
  variant_with_parent: 'imports.revert.products.variant_with_parent',
  variant_deleted: 'imports.revert.products.variant_deleted',
  product_archived: 'imports.revert.products.archived',
  product_restored: 'imports.revert.products.restored',
  reference_archived: 'imports.revert.products.reference_archived',
  changed_after_import: 'imports.revert.products.changed_after_import',
  used_downstream: 'imports.revert.products.used_downstream',
} as const;

/** «XL quedó en 0; elimínala desde el producto si ya no la necesitas». */
export const variantZeroedMessage = (label: string): string =>
  `${label} quedó en 0; elimínala desde el producto si ya no la necesitas`;

/** Undo outcome of this target: the contract plus the visible text. */
export interface ProductsRevertOutcome extends RevertOutcome {
  message?: string;
}

// ─── Integration types (runner u2-05, undo engine u3-13) ────────────────────

/** Entities of the items this target records. */
export type ProductsItemEntity =
  | 'products'
  | 'categories'
  | 'brands'
  | typeof PROBE_VARIANT_ENTITY;

/** One `import_run_items` row the runner records for this target. */
export interface ProductsImportItem {
  entity: ProductsItemEntity;
  entity_id: number;
  action: 'created' | 'updated';
  before: Record<string, unknown> | null;
  after: Record<string, unknown>;
  after_hash: string;
}

/** Result of one staging row: the frozen contract plus what the runner records. */
export interface ProductsApplyRowResult extends ApplyRowResult {
  /** `row_ref` of the head row of the row's product group. */
  group_key?: string;
  /** Items of the row, in write order (product first, then its variants). */
  items?: ProductsImportItem[];
  /** Shown on the row (e.g. what the writer ignored). */
  warnings?: string[];
  /** Said by the load and not by «Revisar»: stays in the row. */
  notices?: ImportRowIssue[];
  /**
   * SKU that carries the row's «Cantidad»: the row's own variant, or the
   * product when it has no variants; absent when the row's quantity has no
   * single owner (a B row with several variants from one cell).
   */
  stock_sku?: string;
  /** The import brought the product back after an undo archived it: its stock is loaded as a new one's. */
  reactivated?: true;
}

/** One item written by {@link ProductsImportTargetAdapter.prepareReferences}. */
export interface ProductsReferenceItem extends ProductsImportItem {
  /** Staging rows that use it (their `group_key` is the item's when one). */
  row_ids: number[];
  group_key: string | null;
}

/** A row for the u3-05 stock target, built from the «Cantidad» column. */
export interface ProductsStockRow {
  /** Source staging row: the runner keeps its `row_ref` and `group_key`. */
  row_id: number;
  row_ref: string;
  group_key: string;
  data: { sku: string; quantity: number; unit_cost?: number };
  /** When it is not the one of the «Cantidad» column. */
  movement?: MovementKind;
}

/** One product group of the preview: what the writer will build. */
export interface ProductsPreviewGroup {
  /** Staging row of the product (head of the group). */
  head_row_id: number;
  group_key: string;
  row_ids: number[];
  node: ParsedProductNode;
  /**
   * Staging row id of each `node.variants[i]` (same index). Variants pair
   * with their rows by id, never by `row_number`: a table that merges
   * several sources repeats sheet row numbers.
   */
  variant_row_ids: number[];
  /** Some variant row has an error: the product loads without it, and it still has variants. */
  missing_variants?: boolean;
}

/** Variants of `group` that the staging row `rowId` declared. */
const variantsOfRow = (group: ProductsPreviewGroup, rowId: number) =>
  group.node.variants.filter((_, i) => group.variant_row_ids[i] === rowId);

// ─── Helpers ─────────────────────────────────────────────────────────────────

type Db = Prisma.TransactionClient;

const isEmpty = (value: unknown): boolean =>
  value === null ||
  value === undefined ||
  (typeof value === 'string' && value.trim() === '');

const filled = (data: Record<string, unknown>, field: string): boolean =>
  !isEmpty(data[field]);

const keyValue = (value: unknown): string | null =>
  isEmpty(value) ? null : String(value).trim().toLowerCase();

const text = (value: unknown): string | null =>
  isEmpty(value) ? null : String(value).trim();

const toNumber = (value: unknown): number | null => {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) ? parsed : null;
};

/** Names of a comma separated cell (the writer's split). */
const splitNames = (value: unknown): string[] =>
  isEmpty(value)
    ? []
    : String(value)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);

const issue = (
  field: string | undefined,
  code: string,
  message: string,
  severity: 'error' | 'warning' = 'error',
): ImportRowIssue => ({ ...(field ? { field } : {}), code, message, severity });

/** A staging value as the string the tree reads (`mapped`). */
const mappedValue = (value: unknown): string =>
  value === null || value === undefined
    ? ''
    : typeof value === 'boolean'
      ? value
        ? 'si'
        : 'no'
      : String(value);

const toMapped = (data: Record<string, unknown>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(data)) {
    const v = mappedValue(value);
    if (v !== '') out[key] = v;
  }
  return out;
};

const hasVariantSignals = (data: Record<string, unknown>): boolean =>
  filled(data, 'parent_sku') ||
  filled(data, 'row_type') ||
  VARIANT_AXIS_FIELDS.some((f) => filled(data, f)) ||
  VARIANT_ATTR_INDEXES.some((n) => filled(data, `attr_name_${n}`) && filled(data, `attr_value_${n}`));

/** «S, M, L»: several values, but the writer splits only on ; and |. «37,5» is one. */
const isCommaList = (value: string): boolean => !/[;|]/.test(value) && /,\s*[^\d\s]/.test(value);

/** A new product that keeps inventory and has no variants: the only one a file can sell by weight (u5-55). */
const canBeMeasured = (data: Record<string, unknown>, parsers: ProductTreeParsers): boolean =>
  !hasVariantSignals(data) && newProductTracks(data.product_type, parsers.parseBoolean(data.track_inventory));

/** What a row in another unit needs of its product (u5-60). */
const LIVE_MEASURED_SELECT = {
  sku: true,
  barcode: true,
  base_price: true,
  sale_price: true,
  cost_price: true,
  track_inventory: true,
  pricing_type: true,
  price_unit_quantity: true,
  stock_uom: { select: { code: true, dimension: true, factor_to_base: true } },
  product_variants: { select: { sku: true, barcode: true, price_override: true, sale_price: true, cost_price: true, track_inventory_override: true } },
} satisfies Prisma.productsSelect;

interface LiveMeasured extends MeasuredProduct {
  id: number;
  sku: string | null;
  barcode: string | null;
  base_price: unknown;
  sale_price: unknown;
  cost_price: unknown;
  track_inventory: boolean | null;
  product_variants: { sku: string | null; barcode: string | null; price_override: unknown; sale_price: unknown; cost_price: unknown; track_inventory_override: boolean | null }[];
}

/** The record is the one of the SKU or the barcode of the row. */
const namedBy = (data: Record<string, unknown>) => {
  const [sku, barcode] = [textKey(data.sku), textKey(data.barcode)];
  return (record: { sku: string | null; barcode: string | null }): boolean =>
    (sku !== null && textKey(record.sku) === sku) || (barcode !== null && textKey(record.barcode) === barcode);
};

/** The cells of a row in the units of `product`, or of its variant the row names; only for one with {@link stockUnitOf}. */
function readLiveRow(
  data: Record<string, unknown>,
  product: LiveMeasured,
  { catalog, answer, parsers, priceOnly, addsVariant }: { catalog: ReadonlyMap<string, UomRef>; answer: MeasureAnswer | null; parsers: ProductTreeParsers; priceOnly: boolean; addsVariant: boolean },
): ReturnType<typeof stockedRow> {
  const has = namedBy(data);
  const variants = product.product_variants ?? [];
  const variant = has(product) ? undefined : variants.find(has);
  const ofVariant = !!variant || addsVariant || hasVariantSignals(data);
  const tracks = variant?.track_inventory_override ?? (!!product.track_inventory || parsers.parseBoolean(data.track_inventory) === true);
  const money = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
  return stockedRow({
    data,
    product,
    stock: stockUnitOf(product) as UomRef,
    catalog,
    answer,
    counts: priceOnly
      ? false
      : !ofVariant && variants.length > 0
        ? 'el producto tiene variantes y su inventario va por variante'
        : tracks || 'este producto no controla inventario',
    adds: ofVariant && !variant && !has(product),
    file: { base_price: parsers.parseMoney(data.base_price), sale_price: parsers.parseMoney(data.sale_price), cost_price: parsers.parseMoney(data.cost_price) },
    stored: {
      base_price: money(variant?.price_override ?? product.base_price),
      sale_price: money((variant ?? product).sale_price),
      cost_price: money((variant ?? product).cost_price),
    },
  });
}

/** `group` with only the rows in `ids`; `null` when its product row is not one of them. */
function onlyRows(group: ProductsPreviewGroup, ids: ReadonlySet<number>): ProductsPreviewGroup | null {
  const row_ids = group.row_ids.filter((id) => ids.has(id));
  if (row_ids.length === group.row_ids.length) return group;
  if (row_ids.length === 0 || (!group.node.store_parent_id && !ids.has(group.head_row_id))) return null;
  const kept = group.variant_row_ids.map((id) => ids.has(id));
  return {
    ...group,
    head_row_id: ids.has(group.head_row_id) ? group.head_row_id : row_ids[0],
    row_ids,
    variant_row_ids: group.variant_row_ids.filter((_, i) => kept[i]),
    node: { ...group.node, variants: group.node.variants.filter((_, i) => kept[i]) },
    missing_variants: kept.includes(false),
  };
}

/** Status and action derived from the issues (the base rule). */
function settle(validation: ImportRowValidation): ImportRowValidation {
  const hasError = validation.issues.some((i) => i.severity === 'error');
  const hasWarning = validation.issues.some((i) => i.severity === 'warning');
  return {
    ...validation,
    status: hasError ? 'error' : hasWarning ? 'warning' : 'valid',
    action: hasError
      ? 'error'
      : validation.action === 'error'
        ? validation.existing_id != null
          ? 'update'
          : 'create'
        : validation.action,
  };
}

/** JSON-safe, canonical copy (Decimal/Date via `toJSON`, sorted keys). */
function jsonSafe(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (typeof value === 'object') {
    const withJson = value as { toJSON?: () => unknown };
    if (typeof withJson.toJSON === 'function') return jsonSafe(withJson.toJSON());
    const source = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(source)
        .sort()
        .map((key) => [key, jsonSafe(source[key])]),
    );
  }
  return value;
}

const pick = (
  values: Record<string, unknown>,
  keys: readonly string[],
): Record<string, unknown> =>
  Object.fromEntries(keys.map((key) => [key, values[key] ?? null]));

const hashOf = (values: Record<string, unknown>): string =>
  computeImportAfterHash(values, Object.keys(values));

/** Message of a writer or database error, without internals. */
function errorMessage(error: unknown, fallback: string): string {
  const message = (error as { message?: unknown })?.message;
  return typeof message === 'string' && message.trim() !== '' ? message : fallback;
}

function rows<T>(db: Pick<Db, '$queryRaw'>, query: ImportScopedSql): Promise<T[]> {
  return importScopedQueryRaw<T[]>(db, query);
}

/** Variant label of a message: its attribute values («XL»), else SKU or name. */
function variantLabel(variant: Record<string, unknown>): string {
  const attrs = variant.attributes;
  if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
    const values = Object.values(attrs as Record<string, unknown>)
      .map((v) => (v === null || v === undefined ? '' : String(v).trim()))
      .filter(Boolean);
    if (values.length > 0) return values.join(' ');
  }
  return text(variant.sku) ?? text(variant.name) ?? 'La variante';
}

/** Product of the store as the tree sees it (parent of explicit variants). */
interface StoreProductRow {
  id: number;
  sku: string | null;
  name: string;
  base_price: unknown;
  has_multiple_price_tiers: boolean | null;
}

// ─── Probe specs ─────────────────────────────────────────────────────────────

const PRODUCTS_ENTITY_TABLE: ProbeEntityTable = { table: 'products', tenant: 'store_id' };
const CATEGORIES_ENTITY_TABLE: ProbeEntityTable = { table: 'categories', tenant: 'store_id' };
const BRANDS_ENTITY_TABLE: ProbeEntityTable = { table: 'brands', tenant: 'store_id' };

/** A plan the run loaded falls with the product: it is cancelled first and lets its reservation go (u6-10). */
const OWN_LAYAWAY = 'layaway_opening';
/** Reservations of a layaway plan apart: only those have a plan the run may have loaded. */
const OF_LAYAWAY = `d."reserved_for_type"::text = 'layaway'`;
/**
 * Rows that make a product the run CREATED «already used» (§5.3.1
 * «Posterior»: sales, purchase orders, dispatch notes, quotations,
 * reservations, foreign movements). Stock the run itself loaded is not a use:
 * its movements carry the run mark and u3-05 compensates them.
 */
const PRODUCT_DEPENDENTS: readonly ProbeDependent[] = [
  { table: 'order_items', column: 'product_id', tenant: 'none' },
  { table: 'sales_order_items', column: 'product_id', tenant: 'none' },
  { table: 'purchase_order_items', column: 'product_id', tenant: 'none', ref_column: 'purchase_order_id', own_items: { entity: 'purchase_orders', column: 'purchase_order_id' } },
  { table: 'dispatch_note_items', column: 'product_id', tenant: 'none' },
  { table: 'quotation_items', column: 'product_id', tenant: 'none' },
  { table: 'invoice_items', column: 'product_id', tenant: 'none' },
  { table: 'layaway_items', column: 'product_id', tenant: 'none', own_items: { entity: OWN_LAYAWAY, column: 'layaway_plan_id' } },
  { table: 'return_order_items', column: 'product_id', tenant: 'none' },
  { table: 'stock_transfer_items', column: 'product_id', tenant: 'none' },
  { table: 'stock_reservations', column: 'product_id', tenant: 'organization_id', where: `d."status" = 'active' AND NOT ${OF_LAYAWAY}` },
  { table: 'stock_reservations', column: 'product_id', tenant: 'organization_id', where: `d."status" = 'active' AND ${OF_LAYAWAY}`, own_items: { entity: OWN_LAYAWAY, column: 'reserved_for_id' } },
  { table: 'bookings', column: 'product_id', tenant: 'store_id' },
  // Tarjeta de fidelidad: el premio y lo que suma sello.
  { table: 'loyalty_program_versions', column: 'reward_product_id', tenant: 'none' },
  { table: 'loyalty_program_items', column: 'product_id', tenant: 'none' },
  { table: 'loyalty_program_store_items', column: 'product_id', tenant: 'store_id' },
  { table: 'recipes', column: 'product_id', tenant: 'store_id', own_items: { entity: 'recipes', column: 'id' } },
  // Insumo de una receta que no es de este archivo.
  { table: 'recipe_items', column: 'component_product_id', ref_column: 'recipe_id', tenant: 'none', own_items: { entity: 'recipes', column: 'recipe_id' } },
  // Adición de otro producto.
  { table: 'product_options', column: 'component_product_id', tenant: 'store_id', where: `d."is_active" = true` },
  { table: 'inventory_movements', column: 'product_id', tenant: 'organization_id', source_module_column: 'source_module' },
];

/** A product of the run (alive after this undo) is not a «foreign» use. */
const OWN_PRODUCT_ROW = { entity: 'products', column: 'product_id' } as const;

/** A category the run created is used by a product outside the run. */
const CATEGORY_DEPENDENTS: readonly ProbeDependent[] = [
  { table: 'product_categories', column: 'category_id', ref_column: 'product_id', tenant: 'none', own_items: OWN_PRODUCT_ROW },
];

/** A brand the run created is used by a product outside the run. */
const BRAND_DEPENDENTS: readonly ProbeDependent[] = [
  { table: 'products', column: 'brand_id', tenant: 'store_id', where: `d."state" <> 'archived'`, own_items: { entity: 'products', column: 'id' } },
];

/**
 * A product a previous import undo archived and this run REACTIVATED: its
 * undo archives it again, so the same uses as a created product block it.
 * The load and undo movements of the runs whose `created` item was reverted
 * (its old life, already compensated) are not a use.
 */
const REACTIVATED_PRODUCT_DEPENDENTS: readonly ProbeDependent[] = PRODUCT_DEPENDENTS.map((dependent) =>
  dependent.table === 'inventory_movements'
    ? {
        ...dependent,
        where: `NOT EXISTS (SELECT 1 FROM "import_run_items" pi
          JOIN "import_runs" pr ON pr."id" = pi."run_id" AND pr."store_id" = pi."store_id"
          WHERE pi."entity" = 'products' AND pi."entity_id" = d."product_id"
            AND pi."action" = 'created' AND pi."revert_status" = 'reverted'
            AND (d."source_module" = 'imports:' || pr."public_id"::text
              OR d."source_module" IN (SELECT 'import_revert:' || rv."public_id"::text
                FROM "import_reverts" rv WHERE rv."run_id" = pr."id")))`,
      }
    : dependent,
);

/**
 * A category this run reactivated: a live product outside the run that uses
 * it blocks (archived products of its old life do not).
 */
const REACTIVATED_CATEGORY_DEPENDENTS: readonly ProbeDependent[] = CATEGORY_DEPENDENTS.map((dependent) => ({
  ...dependent,
  where: `EXISTS (SELECT 1 FROM "products" lp WHERE lp."id" = d."product_id" AND lp."state" <> 'archived')`,
}));

/**
 * Item that reactivated an archived record (state archived/inactive →
 * active): its undo archives the record again, like a created one.
 */
function isReactivation(item: Pick<ImportRunItem, 'action' | 'before' | 'after'>): boolean {
  const before = (item.before ?? {}) as Record<string, unknown>;
  const after = (item.after ?? {}) as Record<string, unknown>;
  return item.action === 'updated' && typeof before.state === 'string' && before.state !== 'active' && after.state === 'active';
}

/** The probe's `created` rules over reactivation items (same id, same outcome). */
const asCreated = (items: ImportRunItem[]): ImportRunItem[] =>
  items.filter(isReactivation).map((item) => ({ ...item, action: 'created' as ImportRunItem['action'] }));

/** Stock traces of a variant: they only count for a variant of a foreign product. */
const VARIANT_STOCK_TRACE_TABLES: ReadonlySet<string> = new Set([
  'stock_levels',
  'inventory_movements',
  'inventory_batches',
  'inventory_adjustments',
  'inventory_cost_layers',
  'inventory_transactions',
  'inventory_valuation_snapshots',
]);

/**
 * Variant of a product the run created: stock the run loaded does not block
 * (the product is archived with its tree and u3-05 compensates the stock);
 * every other reference does, plus movements outside the run.
 */
const CREATED_TREE_VARIANT_REFERENCES: readonly VariantReference[] =
  VARIANT_REFERENCING_TABLES.filter((ref) => !VARIANT_STOCK_TRACE_TABLES.has(ref.table)).flatMap((ref): VariantReference[] => {
    // The variant is archived with its product, never deleted: a plan of this run that falls keeps its lines.
    if (ref.table === 'layaway_items') return [{ ...ref, own_items: { entity: OWN_LAYAWAY, column: 'layaway_plan_id' } }];
    if (ref.table !== 'stock_reservations') return [ref];
    return [{ ...ref, blocks_when: `NOT ${OF_LAYAWAY}` }, { ...ref, blocks_when: OF_LAYAWAY, own_items: { entity: OWN_LAYAWAY, column: 'reserved_for_id' } }];
  });
const CREATED_TREE_VARIANT_MOVEMENTS: readonly ProbeDependent[] = [
  { table: 'inventory_movements', column: 'product_variant_id', tenant: 'organization_id', source_module_column: 'source_module' },
];

const STOCK_EFFECT_KINDS = ['inventory_adjustment', 'inventory_movement'];

// ─── Validation (rescue of f0-07 over the base adapter) ─────────────────────

/** No SKU nor barcode to take it from (R21-4): the importer never invents one. */
const PRODUCT_KEY_REQUIRED = issue('sku', 'required', 'Falta el SKU del producto. Escribe su SKU o su código de barras.');
const VARIANT_KEY_REQUIRED = issue('sku', 'required', 'Falta el SKU de la variante. Escribe su SKU o su código de barras.');

/** Validator config: the base resolves existing products by SKU like the writer. */
const VALIDATOR_CONFIG: BulkImportTargetAdapterConfig = {
  key: 'products',
  movements: PRODUCTS_IMPORT_MOVEMENTS,
  fields: PRODUCTS_IMPORT_FIELDS,
  relations: PRODUCTS_IMPORT_RELATIONS,
  // SKU and barcode detect duplicates in the file; only the SKU finds an
  // existing product (the writer looks products up by SKU).
  matchKeys: [['sku'], ['barcode']],
  matchColumns: { sku: 'sku' },
  // The writer ignores archived products (QUI-1097).
  matchWhere: { state: { not: 'archived' } },
  model: 'products',
  columns: [...PRODUCT_TRACKED_COLUMNS],
  archive: () => ({ state: 'archived' }),
  dependents: [],
};

/** Store and run of the validated rows, from a scoped read. */
interface StagingAnchor {
  storeId: number;
  runId: number;
}

/** A staging row of the table, as the tree reads it. */
interface TableRow {
  id: number;
  row_number: number;
  row_ref: string;
  data: Record<string, unknown>;
}

/** Where a row sits in the tree. */
type TreeRole =
  | { kind: 'product'; group: ProductsPreviewGroup }
  | { kind: 'variant'; group: ProductsPreviewGroup }
  | { kind: 'store_variant'; group: ProductsPreviewGroup; parent_id: number; parent_sku: string }
  | { kind: 'orphan'; node: ParsedProductNode };

/**
 * Source of a row (the leading `<source_id>` of its row_ref, §3.5): rows of a
 * table that merges several sources keep each source's sheet order instead
 * of interleaving equal row numbers (pattern A reads contiguous rows).
 */
function sourceOf(rowRef: string): number {
  const source = Number.parseInt(rowRef, 10);
  return Number.isFinite(source) ? source : 0;
}

/**
 * Builds the product groups of `rows` with the writer's tree. `rows` must be
 * whole groups, in sheet order; the tree reads them by position, so its
 * `row_number` is the position (staging row numbers may repeat across
 * sources of one table).
 */
function buildGroups(
  tableRows: readonly TableRow[],
  storeProducts: ReadonlyMap<string, StoreProductRef>,
  parsers: ProductTreeParsers,
  table: ProductTreeTableFacts = {},
): { groups: ProductsPreviewGroup[]; roles: Map<number, TreeRole> } {
  const ordered = [...tableRows].sort(
    (a, b) => sourceOf(a.row_ref) - sourceOf(b.row_ref) || a.row_number - b.row_number || a.id - b.id,
  );
  const byPosition = new Map<number, TableRow>();
  ordered.forEach((row, i) => byPosition.set(i + 1, row));
  const build = (dataOf: (row: TableRow) => Record<string, unknown>) =>
    buildProductTree(ordered.map((row, i): ProductTreeRawRow => ({ row_number: i + 1, mapped: toMapped(dataOf(row)) })), storeProducts, parsers, table).nodes;
  // Sold by weight: with the quantity and the cost in the unit of its inventory.
  let nodes = build((row) => measuredData(row.data));
  // Never a product with variants, whatever its row says: no unit is saved with it.
  const byUnit = new Set(nodes.filter((node) => node.variants.length > 0 || node.is_orphan_variant).flatMap((node) => [node.row_number, ...node.source_rows]));
  if ([...byUnit].some((position) => measureOf(byPosition.get(position)?.data ?? {}))) {
    const rows = new Set([...byUnit].map((position) => byPosition.get(position)));
    nodes = build((row) => (rows.has(row) && measureOf(row.data) ? withoutMeasure(row.data) : measuredData(row.data)));
  }
  const groups: ProductsPreviewGroup[] = [];
  const roles = new Map<number, TreeRole>();
  for (const node of nodes) {
    if (node.is_orphan_variant) {
      const row = byPosition.get(node.row_number);
      if (row) roles.set(row.id, { kind: 'orphan', node });
      continue;
    }
    const memberPositions = node.store_parent_id
      ? node.source_rows
      : [node.row_number, ...node.source_rows.filter((n) => n !== node.row_number)];
    const members = [...new Set(memberPositions)]
      .map((n) => byPosition.get(n))
      .filter((row): row is TableRow => row !== undefined);
    if (members.length === 0) continue;
    const head = members[0];
    const group: ProductsPreviewGroup = {
      head_row_id: head.id,
      group_key: head.row_ref,
      row_ids: members.map((row) => row.id),
      variant_row_ids: node.variants.map((v) => byPosition.get(v.row_number)?.id ?? -1),
      node: {
        ...node,
        // Positions back to sheet rows.
        row_number: head.row_number,
        source_rows: members.map((row) => row.row_number),
        variants: node.variants.map((v) => ({
          ...v,
          row_number: byPosition.get(v.row_number)?.row_number ?? v.row_number,
        })),
      },
    };
    groups.push(group);
    for (const row of members) {
      if (node.store_parent_id) {
        roles.set(row.id, {
          kind: 'store_variant',
          group,
          parent_id: node.store_parent_id,
          parent_sku: node.sku,
        });
      } else {
        roles.set(row.id, { kind: row.id === head.id ? 'product' : 'variant', group });
      }
    }
  }
  return { groups, roles };
}

/**
 * A part of «Dividir» (§12.1) groups its rows as the whole sheet did: with a
 * parent SKU that went to the other part, a repeated name still groups nothing
 * here. Asked only when it can change something.
 */
async function splitTableFacts(
  db: () => Db,
  storeId: number | undefined,
  tableId: string | bigint | number | undefined,
  tableRows: readonly TableRow[],
): Promise<ProductTreeTableFacts> {
  if (!storeId || tableId === undefined) return {};
  if (!tableRows.some((row) => hasVariantSignals(row.data)) || tableRows.some((row) => filled(row.data, 'parent_sku'))) return {};
  return (await importSplitNamedParentSku(db(), storeId, String(tableId))) ? { has_parent_sku: true } : {};
}

/** What {@link ProductsRowValidator} keeps for the pages of a whole-table pass (`scope.pass`). */
const ANCHOR_IN_PASS = 'products_anchor';
/** Rows asked at once for it. */
const ANCHOR_IDS = 5_000;
const SIGNALS_IN_PASS = 'products_variant_signals';
const TREE_IN_PASS = 'products_tree';
interface TreeInPass {
  counting: string;
  tree: { groups: ProductsPreviewGroup[]; roles: Map<number, TreeRole>; data: Map<number, Record<string, unknown>> };
}

/**
 * Row validation of the products target: the base adapter (fields, in-file
 * duplicates by SKU or barcode, existing products by SKU like the writer)
 * plus the writer's variant tree and its rules (f0-07 rescue, ported to the
 * v2 decisions).
 */
class ProductsRowValidator extends BulkImportTargetAdapter {
  constructor(
    handler: BulkImportEntityHandler,
    prisma: StorePrismaService,
    private readonly parsers: ProductTreeParsers,
  ) {
    super(handler, prisma, VALIDATOR_CONFIG);
  }

  /** Same rules and messages as the writer's dry run. */
  protected override validateRowData(
    row: ImportStagingRow,
    scope: ImportValidateScope,
  ): ImportRowIssue[] {
    const issues: ImportRowIssue[] = [];
    const negative = (field: string, code: string, message: string) => {
      const value = toNumber(row.data[field]);
      if (value !== null && value < 0) issues.push(issue(field, code, message));
    };
    negative('base_price', 'invalid_price', 'El precio de venta debe ser un número mayor o igual a 0.');
    negative('sale_price', 'invalid_price', 'El precio de oferta debe ser un número mayor o igual a 0.');
    negative('cost_price', 'invalid_cost', 'El costo no puede ser negativo.');
    negative('stock_quantity', 'invalid_stock', 'La cantidad en inventario no puede ser negativa.');
    if (scope.movement === 'price_update') {
      if (!PRICE_FIELDS.some((f) => filled(row.data, f))) {
        issues.push(issue('base_price', 'price_required', 'La fila no trae un precio para actualizar.'));
      }
      if (filled(row.data, 'cost_price')) {
        issues.push(
          issue('cost_price', 'cost_not_updated', 'El costo de un producto existente no se cambia desde el catálogo: entra con una compra o un ajuste de inventario.', 'warning'),
        );
      }
    }
    return issues;
  }

  override async refineValidations(
    validations: ImportRowValidation[],
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
  ): Promise<ImportRowValidation[]> {
    // What an earlier validation decided of the measure of a row says nothing now.
    const now = rows.map((row) => ({ ...row, data: withoutMeasure(row.data) }));
    const roles = new Map<number, TreeRole>();
    const { validations: refined, live } = await this.withStockUnits(await this.refineRows(validations, now, scope, roles), now, scope, roles);
    return this.withMeasures(refined, now, scope, live);
  }

  /**
   * Rows of a product the store keeps in grams, millilitres… (u5-60): their
   * quantity goes in that unit and the row says it, or asks for its own. It
   * keeps its units, whatever the card answered. `live`: the rows it settled.
   */
  private async withStockUnits(
    validations: ImportRowValidation[],
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
    roles: ReadonlyMap<number, TreeRole>,
  ): Promise<{ validations: ImportRowValidation[]; live: ReadonlySet<number> }> {
    const live = new Set<number>();
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const asked = validations.flatMap((validation) => {
      const row = rowById.get(validation.row_id);
      if (!row || validation.action === 'skip') return [];
      const role = roles.get(row.id);
      const id = (isChosenRow(row) ? row.existing_id : validation.existing_id) ?? null;
      // A variant of the file finds its product by the row of that product.
      const sku = id === null && role?.kind === 'variant' ? keyValue(role.group.node.sku) : null;
      return id !== null || sku ? [{ row_id: row.id, id, sku }] : [];
    });
    const products = await this.measuredProducts(asked.flatMap(({ id }) => id ?? []), asked.flatMap(({ sku }) => sku ?? []));
    if (products.length === 0) return { validations, live };
    const byId = new Map(products.map((product) => [product.id, product]));
    const bySku = new Map(products.flatMap((product) => (keyValue(product.sku) ? [[keyValue(product.sku) as string, product] as const] : [])));
    const owner = new Map(asked.map(({ row_id, id, sku }) => [row_id, id !== null ? byId.get(id) : bySku.get(sku as string)]));
    const catalog = await this.units();
    const answer = readMeasureAnswer((scope.decisions as Partial<Record<string, string>> | undefined)?.[MEASURE_DECISION]);
    const settled = validations.map((validation) => {
      const product = owner.get(validation.row_id);
      const row = rowById.get(validation.row_id);
      const role = roles.get(validation.row_id);
      if (!product || !row) return validation;
      live.add(row.id);
      const priceOnly = scope.movement === 'price_update';
      const { stocked, reads, issues } = readLiveRow(row.data, product, { catalog, answer, parsers: this.parsers, priceOnly, addsVariant: role?.kind === 'variant' || role?.kind === 'store_variant' });
      const priced = priceOnly && !!stocked && (stocked.base_price !== undefined || stocked.sale_price !== undefined);
      const data = stocked ? withStocked(row.data, stocked) : row.data;
      const kept = validation.issues.filter(
        (i) => !(reads && !priceOnly && i.field === 'stock_quantity' && i.code === 'invalid_type') && !(priced && i.code === 'price_change'),
      );
      return settle({
        ...validation,
        data,
        issues: [
          ...kept,
          ...issues.map((i) => issue(i.field, i.code, i.message, i.severity)),
          ...(priced
            ? this.priceChangeIssues({ ...row, data: measuredData(data) }, { base_price: Number(product.base_price), sale_price: product.sale_price === null ? null : Number(product.sale_price) })
            : []),
        ],
      });
    });
    return { validations: settled, live };
  }

  /** The products of the store with those ids or SKUs that keep their inventory by weight, volume or length. */
  private async measuredProducts(ids: number[], skus: string[]): Promise<LiveMeasured[]> {
    const wanted = [...new Set(skus)];
    const found: LiveMeasured[] = [];
    const read = async (which: Prisma.productsWhereInput) => {
      const page = (await this.prisma.products.findMany({
        where: { state: { not: 'archived' }, stock_uom_id: { not: null }, ...which },
        select: { id: true, ...LIVE_MEASURED_SELECT },
      })) as unknown as LiveMeasured[] | undefined;
      found.push(...(page ?? []).filter((product) => stockUnitOf(product)));
    };
    if (ids.length > 0) await read({ id: { in: [...new Set(ids)] } });
    for (let i = 0; i < wanted.length; i += PARENT_LOOKUP_CHUNK) {
      await read(await withSku(this.prisma.withoutScope() as unknown as ExistingRawClient, requestReadScope(this.key).store_id, wanted.slice(i, i + PARENT_LOOKUP_CHUNK)));
    }
    return [...new Map(found.map((product) => [product.id, product])).values()];
  }

  /**
   * Quantities with decimals (u5-55). With «se venden por peso» the row is
   * loaded converted; while nobody answers it waits, and with «por unidad» it
   * keeps its error. Only a new product without variants takes a measure, or
   * one that comes back from the archive: one of the store keeps its units (`settled`: {@link withStockUnits}).
   */
  private async withMeasures(validations: ImportRowValidation[], rows: ImportStagingRow[], scope: ImportValidateScope, settled: ReadonlySet<number>): Promise<ImportRowValidation[]> {
    const decision = (scope.decisions as Partial<Record<string, string>> | undefined)?.[MEASURE_DECISION];
    const answer = readMeasureAnswer(decision);
    const byUnit = decision === SOLD_BY_UNIT;
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const said = (row: ImportStagingRow): boolean => !settled.has(row.id) && (!!answer || asksMeasure(row.data) || doubtfulQuantity(row.data) !== null);
    const live = validations.flatMap((v) => {
      const row = rowById.get(v.row_id);
      return row && v.action !== 'skip' && said(row) ? [row] : [];
    });
    if (scope.movement === 'price_update' || live.length === 0) return validations;
    const catalog = await this.units();
    const measurable = new Set((await this.measurable(live, rows, scope)).map((row) => row.id));
    return validations.map((validation) => {
      const row = rowById.get(validation.row_id);
      if (!row || validation.action === 'skip' || !said(row)) return validation;
      const doubt = doubtfulQuantity(row.data);
      const others = validation.issues.filter((i) => !(i.field === 'stock_quantity' && i.code === 'invalid_type'));
      const quantity = (code: string, message: string, severity: 'error' | 'warning' = 'error') =>
        settle({ ...validation, data: row.data, issues: [...others, issue('stock_quantity', code, message, severity)] });
      const both = doubt ? `La cantidad puede ser ${measureNumber(doubt.decimal)} o ${measureNumber(doubt.thousands)}` : '';
      if (doubt?.contradicted) {
        return quantity('quantity_unclear', `${both}: en esta columna los decimales vienen con punto y con coma. ${howToWrite(doubt)}`);
      }
      /** Counted by unit: what has decimals is an error and what may have them is said. */
      const counted = (): ImportRowValidation => {
        const other = answer && measurable.has(row.id) ? unusedMeasure(row.data, answer) : null;
        const plain = (): ImportRowValidation => {
          const count = this.parsers.parseInteger(row.data.stock_quantity) ?? 0;
          if (answer && count > 0 && measurable.has(row.id) && countsWithoutUnit(row.data)) {
            const by = answeredUnits(answer);
            return settle({
              ...validation,
              data: row.data,
              issues: [
                ...validation.issues,
                issue('stock_quantity', 'quantity_without_unit', `No dice su unidad: se carga como ${measureNumber(count)} ${count === 1 ? 'unidad' : 'unidades'}. Si se vende por ${by.join(' o ')}, escribe la cantidad con su unidad: «${count} ${by[0]}».`, 'warning'),
              ],
            });
          }
          if (!other || asksMeasure(row.data)) return { ...validation, data: row.data };
          const by = other.answered.join(' o ');
          return settle({
            ...validation,
            data: row.data,
            issues: [
              ...validation.issues,
              issue('stock_quantity', 'measure_not_used', `Dice ${measureNumber(other.quantity)} ${other.unit}, pero respondiste para ${by}: se carga como ${measureNumber(other.quantity)} unidades. Si se vende por peso o medida, escribe la cantidad en ${by}.`, 'warning'),
            ],
          });
        };
        const size = unitAsSize(row.data);
        if (!doubt && size && validation.issues.length !== others.length) {
          return quantity('invalid_type', `La cantidad trae decimales y «${size}», de la columna «Medida», se tomó como talla. Si es la unidad, elige «No importar esta columna» en «Medida» y te preguntaremos cómo se vende.`);
        }
        const measure = notConverted(row.data);
        if (!doubt && measure && validation.issues.length !== others.length) {
          return quantity('invalid_type', `La cantidad trae decimales y está en ${measure}, que no se pueden convertir. Escríbela en kg, g, lb, litros o metros.`);
        }
        if (!doubt) return plain();
        const settled = !!answer && settlesDoubt(row.data, answer);
        if (settled && readsDecimal(row.data, answer)) {
          return quantity('invalid_type', `La cantidad ${measureNumber(doubt.decimal)} tiene decimales y este producto se cuenta por unidades. Escríbela entera, sin punto ni coma.`);
        }
        if (settled) return plain();
        // Nobody is asked about one of the store: it is counted in the units it has.
        if (asksMeasure(row.data) && row.existing_id != null && !isChosenRow(row) && !measurable.has(row.id)) {
          return quantity('invalid_type', `${both}. Este producto ya está en tu tienda: escríbela entera, sin punto ni coma.`);
        }
        if (byUnit && asksMeasure(row.data)) return quantity('invalid_type', `${both}. Si se vende por unidad, escríbela entera, sin punto ni coma.`);
        return quantity('quantity_doubtful', `${both}: se carga como ${measureNumber(doubt.thousands)}. Si no es así, corrígela.`, 'warning');
      };
      if (!measurable.has(row.id)) return counted();
      if (!answer || !settlesDoubt(row.data, answer)) {
        // Nobody asks about a row in boxes: it keeps its error.
        if (byUnit || !canAskMeasure(row.data, catalog)) return counted();
        return quantity('measure_pending', 'La cantidad trae decimales: responde si se vende por peso.', 'warning');
      }
      const result = measureRow(row.data, answer, catalog, this.parsers.parseMoney(row.data.cost_price));
      if (result.kind === 'none') return counted();
      if (result.kind === 'error') return settle({ ...validation, data: row.data, issues: [...others, issue(result.field, result.code, result.message)] });
      return settle({
        ...validation,
        data: withMeasure(row.data, result.measure),
        issues: [...others, ...measureNotices(result).map((n) => issue(n.field, n.code, n.message, 'warning'))],
      });
    });
  }

  /**
   * The rows of `asked` a file can sell by weight (u5-55): the ones of a
   * product without variants, neither in its row nor in the others of the
   * table. One that is already in the store only when its product comes back
   * from the archive. The card asks about these and only these are converted.
   * `loaded`: the rows of this pass, with what they say now.
   */
  async measurable(asked: ImportStagingRow[], loaded: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportStagingRow[]> {
    const own = asked.filter((row) => canBeMeasured(row.data, this.parsers));
    if (own.length === 0) return [];
    const anchor = await this.loadAnchor(loaded.map((row) => row.id), scope);
    const { roles } = await this.tree(loaded.filter((row) => !isLeftOutRow(row)), loaded, scope, anchor);
    const known = [...new Set(own.flatMap((row) => (row.existing_id ? [row.existing_id] : [])))];
    const archived =
      known.length === 0
        ? []
        : ((await this.prisma.products.findMany({
            where: { id: { in: known }, state: 'archived' },
            select: { id: true, track_inventory: true, product_variants: { select: { id: true }, take: 1 } },
          })) as { id: number; track_inventory: boolean; product_variants: { id: number }[] }[]);
    const back = new Map(archived.map((product) => [product.id, product.track_inventory && product.product_variants.length === 0]));
    return own.filter((row) => {
      const role = roles.get(row.id);
      if (role && (role.kind !== 'product' || role.group.node.variants.length > 0)) return false;
      return isChosenRow(row) ? !!back.get(row.existing_id ?? 0) : row.existing_id == null || back.has(row.existing_id);
    });
  }

  /** Units the products can be sold by, by code. */
  async units(): Promise<ReadonlyMap<string, UomRef>> {
    const found = (await this.prisma.units_of_measure.findMany({
      where: { code: { in: [...MEASURE_CODES] }, is_active: true },
      select: { id: true, code: true, name: true, dimension: true, factor_to_base: true, is_base: true, is_stock_eligible: true },
    })) as UomRef[];
    return new Map(found.map((unit) => [unit.code, unit]));
  }

  private async refineRows(
    validations: ImportRowValidation[],
    rows: ImportStagingRow[],
    scope: ImportValidateScope,
    /** Filled with where each row sits in the tree. */
    roles: Map<number, TreeRole>,
  ): Promise<ImportRowValidation[]> {
    if (scope.movement === 'price_update') {
      // A price row only needs the SKU and a price (checked in validateRowData).
      validations = validations.map((v) =>
        v.issues.some((i) => i.code === 'required' && (i.field === 'name' || i.field === 'base_price'))
          ? settle({
              ...v,
              issues: v.issues.filter((i) => !(i.code === 'required' && (i.field === 'name' || i.field === 'base_price'))),
            })
          : v,
      );
    }
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const active = validations
      .filter((v) => v.action !== 'skip')
      .map((v) => rowById.get(v.row_id))
      .filter((row): row is ImportStagingRow => row !== undefined);
    if (active.length === 0) return validations;

    const anchor = await this.loadAnchor(rows.map((row) => row.id), scope);
    // A row that repeats a record of the store is not loaded, but it still
    // counts in the tree: its variants are not left without a product.
    const tree = await this.tree(rows.filter((row) => !isLeftOutRow(row)), rows, scope, anchor);
    for (const row of rows) {
      const role = tree.roles.get(row.id);
      if (role) roles.set(row.id, role);
    }
    const barcodeIssues = await this.findBarcodesInUse(
      active.filter((row) => {
        const role = tree.roles.get(row.id);
        return !role || role.kind === 'product';
      }),
      validations,
    );
    const references = await this.referenceIssues(active, anchor);
    const reactivations =
      scope.movement === 'price_update'
        ? new Map<number, { issue: ImportRowIssue; product_id: number }>()
        : await this.productReactivations(
            active.filter((row) => !tree.roles.get(row.id) || tree.roles.get(row.id)?.kind === 'product'),
            validations,
            anchor,
          );
    const taxes =
      scope.movement === 'price_update'
        ? new Map<number, ImportRowIssue>()
        : await this.taxIssues(
            validations.flatMap((v) => {
              const row = rowById.get(v.row_id);
              const role = tree.roles.get(v.row_id);
              // A repeated row the person chose to change says it in its own before and after.
              if (!row || v.action === 'skip' || (role && role.kind !== 'product') || isChosenRow(row)) return [];
              const product_id = reactivations.get(row.id)?.product_id ?? (scope.movement === 'create' ? null : v.existing_id);
              return product_id ? [{ row, product_id }] : [];
            }),
            anchor,
          );
    const prices =
      scope.movement === 'price_update'
        ? await this.currentPrices(validations.map((v) => v.existing_id))
        : new Map<number, { base_price: number; sale_price: number | null }>();

    return validations.map((validation) => {
      if (validation.action === 'skip') return validation;
      const row = rowById.get(validation.row_id);
      if (!row) return validation;
      const role = tree.roles.get(row.id);
      const extra: ImportRowIssue[] = [];

      if (role?.kind === 'orphan') {
        return settle({ ...validation, existing_id: null, issues: [...this.variantIssues(validation), this.orphanIssue(row)] });
      }
      if (role?.kind === 'variant' || role?.kind === 'store_variant') {
        if (scope.movement === 'price_update') {
          return settle({
            ...validation,
            issues: [
              ...this.variantIssues(validation),
              issue('parent_sku', 'variant_price_update', 'Para cambiar el precio de una variante usa «Actualizar» con su producto.'),
            ],
          });
        }
        const inStore = role.kind === 'store_variant';
        return settle({
          ...validation,
          existing_id: inStore ? role.parent_id : null,
          action: inStore ? 'update' : 'create',
          issues: [
            ...this.variantIssues(validation),
            // Only the row of the product creates them (`prepareReferences`).
            ...(references.get(row.id) ?? []).filter(({ code }) => code !== IMPORT_NEW_REFERENCE),
            ...this.rowShapeIssues(row, role.group),
            ...(inStore ? [] : this.untrackedStockIssues(row, role.group)),
            ...(variantsOfRow(role.group, row.id).some((variant) => !variant.sku) ? [VARIANT_KEY_REQUIRED] : []),
            ...(inStore
              ? [
                  issue(
                    'parent_sku',
                    'variant_added_to_store_product',
                    `La variante se agrega o actualiza en el producto existente «${role.parent_sku}». Al deshacer la importación se quita solo si nadie la usó.`,
                    'warning',
                  ),
                ]
              : []),
          ],
        });
      }

      if (!filled(row.data, 'sku')) {
        // The writer needs a SKU to find or create the product.
        extra.push(PRODUCT_KEY_REQUIRED);
      }
      const barcode = barcodeIssues.get(row.id);
      if (barcode) extra.push(barcode);
      extra.push(...(references.get(row.id) ?? []));
      const tax = taxes.get(row.id);
      if (tax) extra.push(tax);
      extra.push(...this.rowShapeIssues(row, role?.kind === 'product' ? role.group : undefined));
      if (validation.existing_id == null && scope.movement !== 'price_update') {
        if (role?.kind === 'product') extra.push(...this.lostVariantIssues(row, role.group));
        extra.push(...this.untrackedStockIssues(row, role?.kind === 'product' ? role.group : undefined));
      }
      const reactivation = reactivations.get(row.id);
      if (reactivation) {
        extra.push(reactivation.issue);
        if (scope.movement === 'update') {
          // «Actualizar» finds the product the load reactivates (it is archived now).
          return settle({
            ...validation,
            existing_id: reactivation.product_id,
            action: 'update',
            issues: [...validation.issues.filter((i) => i.code !== 'not_found_for_update'), ...extra],
          });
        }
      }
      if (scope.movement === 'price_update') {
        if (validation.existing_id == null) {
          extra.push(issue('sku', 'not_found_for_update', 'No existe un producto con este SKU para actualizar su precio.'));
        } else {
          extra.push(...this.priceChangeIssues(row, prices.get(validation.existing_id)));
        }
      }
      return extra.length > 0
        ? settle({ ...validation, issues: [...validation.issues, ...extra] })
        : validation;
    });
  }

  /**
   * The writer's tree of the table, or an empty one when no row of the table
   * can be a variant (then every row is a product). Loaded rows count with
   * their current, possibly edited, data. The pages of a whole-table pass
   * share it: which rows count is asked again on each page.
   */
  async tree(
    active: ImportStagingRow[],
    loaded: ImportStagingRow[],
    scope: ImportValidateScope,
    anchor: StagingAnchor | null,
  ): Promise<{ groups: ProductsPreviewGroup[]; roles: Map<number, TreeRole>; data: Map<number, Record<string, unknown>> }> {
    const empty = { groups: [], roles: new Map<number, TreeRole>(), data: new Map<number, Record<string, unknown>>() };
    const local = loaded.some((row) => hasVariantSignals(row.data));
    if (!local && !(anchor && (await this.tableHasVariantSignals(anchor, scope)))) {
      return empty;
    }
    const activeIds = new Set(active.map((row) => row.id));
    /** The rows given are the ones of the table that count, with no other in or out. */
    const sameRows = (counted: ReadonlyMap<number, unknown>): boolean =>
      active.every((row) => counted.has(row.id)) && loaded.every((row) => activeIds.has(row.id) || !counted.has(row.id));
    const pass = scope.whole_table ? scope.pass : undefined;
    const counting = pass && anchor ? await this.countingRows(anchor, scope) : null;
    const kept = pass?.get(TREE_IN_PASS) as TreeInPass | undefined;
    if (kept && kept.counting === counting && sameRows(kept.tree.data)) return kept.tree;
    const tableRows = anchor ? await this.loadTableRows(anchor, scope) : [];
    const current = new Map(loaded.map((row) => [row.id, row]));
    const merged: TableRow[] = [];
    const seen = new Set<number>();
    for (const row of tableRows) {
      seen.add(row.id);
      const edited = current.get(row.id);
      if (edited && !activeIds.has(row.id)) continue;
      merged.push(edited ? { ...row, data: edited.data, row_number: edited.row_number } : row);
    }
    for (const row of active) {
      if (!seen.has(row.id)) {
        merged.push({ id: row.id, row_number: row.row_number, row_ref: row.row_ref, data: row.data });
      }
    }
    const storeProducts = await this.storeParents(merged);
    const facts = await splitTableFacts(() => this.prisma.withoutScope() as unknown as Db, anchor?.storeId, scope.table_id, merged);
    const tree = { ...buildGroups(merged, storeProducts, this.parsers, facts), data: new Map(merged.map((row) => [row.id, row.data])) };
    if (counting !== null && sameRows(new Map(tableRows.map((row) => [row.id, row])))) pass?.set(TREE_IN_PASS, { counting, tree } satisfies TreeInPass);
    return tree;
  }

  /** Non-archived store products whose SKU some row names as its parent. */
  async storeParents(tableRows: readonly TableRow[]): Promise<Map<string, StoreProductRef>> {
    const skus = [
      ...new Set(
        tableRows.map((row) => keyValue(row.data.parent_sku)).filter((s): s is string => s !== null),
      ),
    ];
    const out = new Map<string, StoreProductRef>();
    if (skus.length === 0) return out;
    const found: StoreProductRow[] = [];
    for (let i = 0; i < skus.length; i += PARENT_LOOKUP_CHUNK) {
      found.push(
        ...((await this.prisma.products.findMany({
          where: {
            state: { not: 'archived' },
            ...(await withSku(this.prisma.withoutScope() as unknown as ExistingRawClient, requestReadScope(this.key).store_id, skus.slice(i, i + PARENT_LOOKUP_CHUNK))),
          },
          select: { id: true, sku: true, name: true, base_price: true, has_multiple_price_tiers: true },
        })) as StoreProductRow[]),
      );
    }
    for (const p of found) {
      const sku = keyValue(p.sku);
      if (sku && !out.has(sku)) {
        out.set(sku, {
          id: p.id,
          sku: String(p.sku),
          name: p.name,
          base_price: Number(p.base_price ?? 0),
          has_multiple_price_tiers: Boolean(p.has_multiple_price_tiers),
        });
      }
    }
    return out;
  }

  /**
   * Warnings of the row's shape in the tree: a «Cantidad» with no single
   * owner (the head of a product whose variants come from other rows or from
   * several values of one cell; the writer never spreads it, like the legacy
   * `PARENT_STOCK_IGNORED_WITH_VARIANTS`), and an axis cell with commas,
   * which stays ONE variant (the writer splits only on ; and |: «37,5»).
   */
  private rowShapeIssues(row: ImportStagingRow, group: ProductsPreviewGroup | undefined): ImportRowIssue[] {
    const out: ImportRowIssue[] = [];
    const quantity = this.parsers.parseInteger(row.data.stock_quantity);
    if (group && quantity !== null && quantity > 0 && group.node.variants.length > 0) {
      const owned = variantsOfRow(group, row.id).length;
      if (owned !== 1) {
        out.push(
          issue(
            'stock_quantity',
            'parent_stock_ignored',
            `Se ignorará la cantidad de la fila (${quantity}): el producto «${group.node.name}» tiene variantes y el stock se carga por variante, no se reparte desde el padre.`,
            'warning',
          ),
        );
      }
    }
    for (const field of VARIANT_AXIS_FIELDS) {
      const value = text(row.data[field]);
      if (value && isCommaList(value)) {
        out.push(
          issue(
            field,
            'variant_values_comma',
            group && group.node.variants.length === 0
              ? `«${value}» no se guardará: para crear una variante por cada valor, sepáralos con «;» o «|».`
              : `«${value}» queda como una sola variante: para varias en una celda, sepáralas con «;» o «|».`,
            'warning',
          ),
        );
      }
    }
    return out;
  }

  /** A name that comes in one row is a simple product: its «Talla» and its «Color» have no variant to be kept in. */
  private lostVariantIssues(row: ImportStagingRow, group: ProductsPreviewGroup): ImportRowIssue[] {
    if (group.node.variants.length > 0 || group.missing_variants) return [];
    const attributes = Object.entries(extractRowAttributes(toMapped(row.data), new Set())).filter(([, value]) => !isCommaList(value));
    if (attributes.length === 0) return [];
    const field = VARIANT_AXIS_FIELDS.find((axis) => filled(row.data, axis)) ?? 'attr_value_1';
    const said = attributes.map(([axis, value]) => `«${axis} ${value}»`).join(', ');
    return [
      issue(
        field,
        'variant_data_not_saved',
        `No se guardará ${said}: el producto viene en una sola fila y se crea sin variantes. Para conservarlo, escríbelo en el nombre.`,
        'warning',
      ),
    ];
  }

  /** The quantity of a new product that keeps no inventory is not loaded (§18.4.2). */
  private untrackedStockIssues(row: ImportStagingRow, group: ProductsPreviewGroup | undefined): ImportRowIssue[] {
    if (!((this.parsers.parseInteger(row.data.stock_quantity) ?? 0) > 0)) return [];
    const type = group ? group.node.product_type : row.data.product_type;
    const track = group ? group.node.track_inventory : this.parsers.parseBoolean(row.data.track_inventory);
    if (newProductTracks(type, track)) return [];
    const kind = parseProductTypeCell(type);
    const message =
      kind === 'prepared' && track == null
        ? INITIAL_QUANTITY_NOT_FOR_PREPARED
        : kind === 'service'
          ? 'La cantidad no se carga: un servicio no lleva inventario.'
          : 'La cantidad no se carga: el archivo dice que este producto no controla inventario.';
    return [issue('stock_quantity', 'stock_not_tracked', message, 'warning')];
  }

  private variantIssues(validation: ImportRowValidation): ImportRowIssue[] {
    // A variant inherits name and price and is not matched as a product.
    return validation.issues.filter(
      (i) =>
        i.code !== 'not_found_for_update' &&
        i.code !== 'exists_in_store' &&
        !(i.code === 'required' && (i.field === 'name' || i.field === 'base_price')),
    );
  }

  private orphanIssue(row: ImportStagingRow): ImportRowIssue {
    return filled(row.data, 'parent_sku')
      ? issue('parent_sku', 'orphan_variant', `El SKU padre «${String(row.data.parent_sku).trim()}» no está en el archivo ni en la tienda. Corrige el SKU padre, quítalo para crear la fila como producto o excluye la fila; nunca se inventa el padre.`)
      : issue('row_type', 'orphan_variant', 'La fila es una variante, pero no hay un producto antes de ella en el archivo. Corrígela o exclúyela; nunca se inventa el padre.');
  }

  private priceChangeIssues(
    row: ImportStagingRow,
    current: { base_price: number; sale_price: number | null } | undefined,
  ): ImportRowIssue[] {
    if (!current) return [];
    const out: ImportRowIssue[] = [];
    const check = (field: 'base_price' | 'sale_price', label: string) => {
      const next = this.parsers.parseMoney(row.data[field]);
      const before = current[field];
      if (next === null || before === null || before <= 0) return;
      if (Math.abs(next - before) / before > PRODUCTS_PRICE_CHANGE_WARN_RATIO) {
        out.push(issue(field, 'price_change', `El ${label} cambia más de la mitad: de ${before} a ${next}.`, 'warning'));
      }
    };
    check('base_price', 'precio de venta');
    check('sale_price', 'precio de oferta');
    return out;
  }

  private async currentPrices(
    ids: (number | null | undefined)[],
  ): Promise<Map<number, { base_price: number; sale_price: number | null }>> {
    const wanted = [...new Set(ids.filter((id): id is number => typeof id === 'number'))];
    if (wanted.length === 0) return new Map();
    const found = (await this.prisma.products.findMany({
      where: { id: { in: wanted } },
      select: { id: true, base_price: true, sale_price: true },
    })) as { id: number; base_price: unknown; sale_price: unknown }[];
    return new Map(
      found.map((p) => [
        p.id,
        { base_price: Number(p.base_price), sale_price: p.sale_price === null ? null : Number(p.sale_price) },
      ]),
    );
  }

  /**
   * Category, brand and tax references of the rows: a tax that does not
   * exist is an error; a category or brand that will be created, reactivated
   * (archived by an import undo) or needs the `reactivate_inactive` card
   * (archived by a person) is shown on the row.
   */
  private async referenceIssues(
    active: ImportStagingRow[],
    anchor: StagingAnchor | null,
  ): Promise<Map<number, ImportRowIssue[]>> {
    const out = new Map<number, ImportRowIssue[]>();
    if (!anchor) return out;
    const add = (rowId: number, i: ImportRowIssue) => out.set(rowId, [...(out.get(rowId) ?? []), i]);
    const catalog = this.prisma.withoutScope() as unknown as Db;
    const store = (await catalog.stores.findUnique({ where: { id: anchor.storeId }, select: { organization_id: true } })) as {
      organization_id: number;
    } | null;
    const readTax = taxReader(await saleTaxes(catalog, anchor.storeId, store?.organization_id ?? null));
    const seen = new Map<string, CatalogRef | null>();
    const lookup = async (kind: 'categories' | 'brands', name: string) => {
      const key = `${kind}:${headerKey(name)}`;
      if (!seen.has(key)) {
        seen.set(
          key,
          kind === 'categories'
            ? await resolveCategory(catalog, anchor.storeId, name, { findOnly: true })
            : await resolveBrand(catalog, anchor.storeId, name, { findOnly: true }),
        );
      }
      return seen.get(key) ?? null;
    };
    const undoArchived = await undoArchivedIds(catalog, anchor.storeId);
    for (const row of active) {
      for (const { error, notice } of taxNames(row.data.tax_category_names).map(readTax)) {
        if (error) add(row.id, issue('tax_category_names', 'tax_not_found', error));
        if (notice) add(row.id, issue('tax_category_names', TAX_READ_CODE, notice, 'warning'));
      }
      const refs: { kind: 'categories' | 'brands'; field: string; noun: string; names: string[] }[] = [
        { kind: 'categories', field: 'category_names', noun: 'categoría', names: splitNames(row.data.category_names) },
        { kind: 'brands', field: 'brand_name', noun: 'marca', names: text(row.data.brand_name) ? [String(text(row.data.brand_name))] : [] },
      ];
      for (const ref of refs) {
        for (const name of ref.names) {
          const found = await lookup(ref.kind, name);
          if (!found) {
            const created: ImportNewReferenceIssue = {
              ...issue(ref.field, IMPORT_NEW_REFERENCE, `Se creará la ${ref.noun} «${name}».`, 'warning'),
              reference: name,
            };
            add(row.id, created);
          } else if (found.state !== 'active') {
            add(
              row.id,
              undoArchived[ref.kind].has(found.id)
                ? issue(ref.field, 'will_reactivate', `Se reactivará la ${ref.noun} «${found.name}» (la archivó el deshacer de una importación).`, 'warning')
                : issue(ref.field, 'reactivate_inactive', `La ${ref.noun} «${found.name}» está archivada: decide si reactivarla u omitir la fila.`, 'warning'),
            );
          }
        }
      }
    }
    return out;
  }

  /**
   * Rows that change the tax of a product the store has (T37.5): without the
   * permission the load leaves it as it is, and an IVA ends «Excluido de IVA».
   */
  private async taxIssues(
    changing: readonly { row: ImportStagingRow; product_id: number }[],
    anchor: StagingAnchor | null,
  ): Promise<Map<number, ImportRowIssue>> {
    const out = new Map<number, ImportRowIssue>();
    const asked = changing.filter(({ row }) => taxNames(row.data.tax_category_names).length > 0);
    if (!anchor || asked.length === 0) return out;
    const db = this.prisma.withoutScope() as unknown as Db;
    const store = (await db.stores.findUnique({ where: { id: anchor.storeId }, select: { organization_id: true } })) as { organization_id: number } | null;
    const readTax = taxReader(await saleTaxes(db, anchor.storeId, store?.organization_id ?? null));
    const products = await readProducts(db, anchor.storeId, asked.map(({ product_id }) => product_id));
    const approves = canApproveTaxesInContext();
    for (const { row, product_id } of asked) {
      const sent = taxNames(row.data.tax_category_names).map(readTax);
      const known = sent.flatMap(({ tax }) => tax ?? []);
      // An unknown tax is already the error of the row, and «0 %» without one leaves the product as it is.
      if (sent.some(({ error }) => error) || known.length === 0) continue;
      const { changes, ends_exclusion } = taxesChange(products.get(product_id), known);
      if (changes && !approves) out.set(row.id, TAX_NOT_APPROVED);
      else if (ends_exclusion) {
        out.set(row.id, issue('tax_category_names', 'iva_exclusion_ends', 'El producto está excluido de IVA: con el IVA del archivo deja de estarlo.', 'warning'));
      }
    }
    return out;
  }

  /**
   * Rows whose SKU has no live product but one archived by an import undo:
   * the load reactivates it instead of creating another (u3-03). A product
   * archived by a person stays archived and the writer creates a new one
   * (QUI-1097, H23).
   */
  private async productReactivations(
    active: ImportStagingRow[],
    validations: ImportRowValidation[],
    anchor: StagingAnchor | null,
  ): Promise<Map<number, { issue: ImportRowIssue; product_id: number }>> {
    const out = new Map<number, { issue: ImportRowIssue; product_id: number }>();
    if (!anchor) return out;
    const existing = new Map(validations.map((v) => [v.row_id, v.existing_id]));
    const candidates = active.filter((row) => existing.get(row.id) == null && keyValue(row.data.sku) !== null);
    if (candidates.length === 0) return out;
    const db = this.prisma.withoutScope() as unknown as Db;
    const found = await reactivableProducts(
      db,
      anchor.storeId,
      candidates.map((row) => keyValue(row.data.sku) as string),
    );
    for (const row of candidates) {
      const hit = found.get(keyValue(row.data.sku) as string);
      if (hit) {
        out.set(row.id, {
          issue: issue('sku', 'will_reactivate', `Se reactivará el producto que archivó el deshacer de la importación #${hit.run_number}.`, 'warning'),
          product_id: hit.id,
        });
      }
    }
    return out;
  }

  /** Reads the whole table: once per whole-table pass, whatever its pages. */
  private async tableHasVariantSignals(anchor: StagingAnchor, scope: ImportValidateScope): Promise<boolean> {
    const pass = scope.whole_table ? scope.pass : undefined;
    const known = pass?.get(SIGNALS_IN_PASS) as boolean | undefined;
    if (known !== undefined) return known;
    const filledSql = (field: string) => Prisma.sql`coalesce(btrim(r."data" ->> ${field}::text), '') <> ''`;
    const [found] = await rows<{ yes: boolean }>(
      this.prisma.withoutScope() as unknown as Db,
      importScopedSql`
        SELECT EXISTS (
          SELECT 1 FROM "import_staging_rows" r
          WHERE ${tenantSql({ store_id: anchor.storeId }, 'r')} AND r."run_id" = ${anchor.runId}
            AND r."table_id"::text = ${scope.table_id} AND r."status" <> 'excluded'
            AND (${Prisma.join(
              [
                filledSql('parent_sku'),
                filledSql('row_type'),
                ...VARIANT_AXIS_FIELDS.map(filledSql),
                ...VARIANT_ATTR_INDEXES.map((n) => Prisma.sql`(${filledSql(`attr_name_${n}`)} AND ${filledSql(`attr_value_${n}`)})`),
              ],
              ' OR ',
            )})
        ) AS yes`,
    );
    pass?.set(SIGNALS_IN_PASS, found?.yes === true);
    return found?.yes === true;
  }

  /** The rows of the table that count in the tree; the store goes in each query. */
  private countedSql(anchor: StagingAnchor, scope: ImportValidateScope): Prisma.Sql {
    return Prisma.sql`r."run_id" = ${anchor.runId}
          AND r."table_id"::text = ${scope.table_id}
          AND r."status" <> 'excluded' AND (coalesce(r."action", '') <> 'skip' OR r."matched_by" IS NOT NULL)`;
  }

  /** Which rows count now, as one value: another set of rows gives another. */
  private async countingRows(anchor: StagingAnchor, scope: ImportValidateScope): Promise<string> {
    const [found] = await rows<{ counting: string }>(
      this.prisma.withoutScope() as unknown as Db,
      importScopedSql`
        SELECT count(*) || ':' || coalesce(sum(hashint8extended(r."id", 0)::numeric), 0) AS counting
        FROM "import_staging_rows" r WHERE ${tenantSql({ store_id: anchor.storeId }, 'r')} AND ${this.countedSql(anchor, scope)}`,
    );
    return found.counting;
  }

  /** Every active row of the table (whole groups), in sheet order. */
  private async loadTableRows(anchor: StagingAnchor, scope: ImportValidateScope): Promise<TableRow[]> {
    const found = await rows<{ id: bigint | number; row_number: number; row_ref: string; data: Record<string, unknown> }>(
      this.prisma.withoutScope() as unknown as Db,
      importScopedSql`
        SELECT r."id", r."row_number", r."row_ref", r."data"
        FROM "import_staging_rows" r
        WHERE ${tenantSql({ store_id: anchor.storeId }, 'r')} AND ${this.countedSql(anchor, scope)}
        ORDER BY r."row_number", r."id"`,
    );
    return found.map((r) => ({
      id: Number(r.id),
      row_number: Number(r.row_number),
      row_ref: r.row_ref,
      data: r.data ?? {},
    }));
  }

  /** Store and run of the rows, read with the store scope. */
  async loadAnchor(rowIds: number[], scope: ImportValidateScope): Promise<StagingAnchor | null> {
    if (rowIds.length === 0) return null;
    const pass = scope.whole_table ? scope.pass : undefined;
    const known = pass?.get(ANCHOR_IN_PASS) as StagingAnchor | undefined;
    if (known) return known;
    let found: { run_id: number | bigint; store_id: number | bigint } | undefined;
    // In parts: a whole table is more ids than a query takes.
    for (let i = 0; i < rowIds.length && !found; i += ANCHOR_IDS) {
      [found] = (await this.prisma.import_staging_rows.findMany({
        where: {
          id: { in: rowIds.slice(i, i + ANCHOR_IDS).map((id) => BigInt(id)) },
          table_id: BigInt(scope.table_id),
          ...(scope.run_id !== undefined ? { run_id: scope.run_id } : {}),
        },
        select: { run_id: true, store_id: true },
        take: 1,
      })) as { run_id: number | bigint; store_id: number | bigint }[];
    }
    if (!found) return null;
    const anchor: StagingAnchor = { storeId: Number(found.store_id), runId: Number(found.run_id) };
    pass?.set(ANCHOR_IN_PASS, anchor);
    return anchor;
  }

  /**
   * Writer's `BARCODE_IN_USE`: the barcode belongs to a product, variant or
   * sales presentation of the store other than the product the row updates.
   */
  private async findBarcodesInUse(
    candidates: ImportStagingRow[],
    validations: ImportRowValidation[],
  ): Promise<Map<number, ImportRowIssue>> {
    const result = new Map<number, ImportRowIssue>();
    const barcodeOf = (data: Record<string, unknown>) => text(data.barcode);
    const barcodes = [...new Set(candidates.map((r) => barcodeOf(r.data)).filter((b): b is string => b !== null))];
    if (barcodes.length === 0) return result;
    const [products, variants, presentations] = (await Promise.all([
      this.prisma.products.findMany({
        where: { barcode: { in: barcodes }, state: { not: 'archived' } },
        select: { id: true, barcode: true, name: true },
      }),
      this.prisma.product_variants.findMany({
        where: { barcode: { in: barcodes }, products: { state: { not: 'archived' } } },
        select: { product_id: true, barcode: true, products: { select: { name: true } } },
      }),
      this.prisma.product_price_tier_assignments.findMany({
        where: { barcode: { in: barcodes } },
        select: { product_id: true, barcode: true, product: { select: { name: true, state: true } } },
      }),
    ])) as [
      { id: number; barcode: string | null; name: string }[],
      { product_id: number; barcode: string | null; products: { name: string } | null }[],
      { product_id: number; barcode: string | null; product: { name: string; state: string } | null }[],
    ];
    const rank = { product: 0, variant: 1, presentation: 2 } as const;
    const owners = new Map<string, { kind: keyof typeof rank; productId: number; name: string | null; archived: boolean }>();
    const add = (barcode: string | null, owner: { kind: keyof typeof rank; productId: number; name: string | null; archived: boolean }) => {
      if (!barcode) return;
      const current = owners.get(barcode);
      if (!current || rank[owner.kind] < rank[current.kind]) owners.set(barcode, owner);
    };
    for (const p of products) add(p.barcode, { kind: 'product', productId: p.id, name: p.name, archived: false });
    for (const v of variants) add(v.barcode, { kind: 'variant', productId: v.product_id, name: v.products?.name ?? null, archived: false });
    for (const t of presentations) add(t.barcode, { kind: 'presentation', productId: t.product_id, name: t.product?.name ?? null, archived: t.product?.state === 'archived' });
    const existingByRow = new Map(validations.map((v) => [v.row_id, v.existing_id]));
    for (const row of candidates) {
      const barcode = barcodeOf(row.data);
      const owner = barcode === null ? undefined : owners.get(barcode);
      if (!owner || owner.productId === existingByRow.get(row.id)) continue;
      const where = owner.kind === 'variant' ? 'una variante' : owner.kind === 'presentation' ? 'una presentación de venta' : 'otro producto';
      const ownerName = owner.name ? ` del producto ${owner.archived ? 'archivado ' : ''}"${owner.name}"` : '';
      result.set(row.id, issue('barcode', 'barcode_in_use', `El código de barras ya está en uso por ${where}${ownerName} de esta tienda`));
    }
    return result;
  }
}

// ─── Shared reads ────────────────────────────────────────────────────────────

type SaleTax = NamedTax;

/**
 * Sales taxes a product row may name: of the store, or of its organization
 * with no store (the taxes screen's rule, `taxes.service.ts`), not archived, without the legacy withholding categories (`salesTaxTypeWhere`,
 * the same filter as the taxes screen; a withholding is never a product tax).
 */
async function saleTaxes(
  db: Db,
  storeId: number,
  organizationId: number | null,
): Promise<SaleTax[]> {
  return (await db.tax_categories.findMany({
    where: {
      archived_at: null,
      // The organization's own taxes carry no store: a sister store's tax
      // also carries the organization (default-taxes seeder), never this one's.
      OR: [{ store_id: storeId }, ...(organizationId !== null ? [{ organization_id: organizationId, store_id: null }] : [])],
      AND: [salesTaxTypeWhere()],
    },
    select: {
      id: true,
      name: true,
      store_id: true,
      tax_type: true,
      tax_rates: { where: { OR: [{ store_id: storeId }, { store_id: null }] }, select: { rate: true } },
    },
    orderBy: { id: 'asc' },
  })) as SaleTax[];
}

/** What the taxes of a file would change in a product of the store. */
function taxesChange(current: Record<string, unknown> | undefined, sent: readonly Pick<SaleTax, 'id' | 'tax_type'>[]): { changes: boolean; ends_exclusion: boolean } {
  const own = ((current?.[TAX_LIST_KEY] as { tax_category_id: number }[] | undefined) ?? []).map((t) => t.tax_category_id);
  const ids = new Set(sent.map((t) => t.id));
  const ends_exclusion = current?.iva_excluded === true && bringsIva(sent);
  return { changes: ends_exclusion || own.length !== ids.size || own.some((id) => !ids.has(id)), ends_exclusion };
}

/** Ids of categories, brands and products a previous import undo archived. */
async function undoArchivedIds(
  db: Pick<Db, '$queryRaw'>,
  storeId: number,
  entities: readonly ('categories' | 'brands')[] = ['categories', 'brands'],
): Promise<Record<'categories' | 'brands', Set<number>>> {
  const found = await rows<{ entity: string; entity_id: number }>(
    db,
    importScopedSql`
      SELECT DISTINCT i."entity", i."entity_id"::int AS entity_id
      FROM "import_run_items" i
      WHERE ${tenantSql({ store_id: storeId }, 'i')}
        AND i."entity" = ANY(${[...entities]}::text[])
        AND i."action" = 'created' AND i."revert_status" = 'reverted'
        AND i."entity_id" IS NOT NULL`,
  );
  const out = { categories: new Set<number>(), brands: new Set<number>() };
  for (const row of found) out[row.entity as 'categories' | 'brands']?.add(Number(row.entity_id));
  return out;
}

/**
 * Lower-cased SKU → product archived by an import undo (and only by it) with
 * no live product holding that SKU: the import reactivates it.
 */
async function reactivableProducts(
  db: Pick<Db, '$queryRaw'>,
  storeId: number,
  skus: string[],
): Promise<Map<string, { id: number; run_number: number }>> {
  const wanted = [...new Set(skus)];
  if (wanted.length === 0) return new Map();
  const found = await rows<{ sku: string; id: number; run_number: number }>(
    db,
    importScopedSql`
      SELECT DISTINCT ON (lower(btrim(p."sku"))) lower(btrim(p."sku")) AS sku, p."id", r."number"::int AS run_number
      FROM "products" p
      JOIN "import_run_items" i ON i."entity" = 'products' AND i."entity_id" = p."id"
        AND i."action" = 'created' AND i."revert_status" = 'reverted' AND i."store_id" = p."store_id"
      JOIN "import_runs" r ON r."id" = i."run_id" AND r."store_id" = p."store_id"
      WHERE ${tenantSql({ store_id: storeId }, 'p')} AND p."state" = 'archived'
        AND lower(btrim(p."sku")) = ANY(${wanted}::text[])
        AND NOT EXISTS (
          SELECT 1 FROM "products" live
          WHERE live."store_id" = p."store_id" AND live."state" <> 'archived' AND live."id" <> p."id"
            AND (lower(btrim(live."sku")) = lower(btrim(p."sku"))
              OR live."slug" = p."slug"
              OR (p."barcode" IS NOT NULL AND live."barcode" = p."barcode")))
      ORDER BY lower(btrim(p."sku")), p."id" DESC`,
  );
  return new Map(found.map((r) => [r.sku, { id: Number(r.id), run_number: Number(r.run_number) }]));
}

/** Snapshot of products: tracked columns plus their category and tax lists. */
async function readProducts(
  db: Db,
  storeId: number,
  ids: number[],
  /** Also its units ({@link MEASURE_COLUMNS}). */
  units = false,
): Promise<Map<number, Record<string, unknown>>> {
  const wanted = [...new Set(ids)];
  if (wanted.length === 0) return new Map();
  const found = (await db.products.findMany({
    where: { id: { in: wanted }, store_id: storeId },
    select: {
      id: true,
      sku: true,
      ...Object.fromEntries([...PRODUCT_TRACKED_COLUMNS, ...(units ? MEASURE_COLUMNS : [])].map((c) => [c, true])),
      ...(units ? { product_sale_uoms: { select: { uom_id: true, is_principal: true } } } : {}),
      product_categories: { select: { category_id: true } },
      product_tax_assignments: { select: { tax_category_id: true, is_inclusive: true } },
    } as Prisma.productsSelect,
  })) as unknown as (Record<string, unknown> & {
    id: number;
    product_categories: { category_id: number }[];
    product_tax_assignments: { tax_category_id: number; is_inclusive: boolean }[];
    product_sale_uoms?: { uom_id: number; is_principal: boolean | null }[];
  })[];
  return new Map(
    found.map((p) => {
      const values: Record<string, unknown> = {};
      for (const column of PRODUCT_TRACKED_COLUMNS) values[column] = jsonSafe(p[column]);
      if (units) {
        for (const column of MEASURE_COLUMNS) values[column] = jsonSafe(p[column]);
        values[SALE_UNITS_KEY] = (p.product_sale_uoms ?? [])
          .map((unit) => ({ is_principal: unit.is_principal === true, uom_id: unit.uom_id }))
          .sort((a, b) => a.uom_id - b.uom_id);
      }
      values.sku = p.sku ?? null;
      values[CATEGORY_LIST_KEY] = p.product_categories.map((c) => c.category_id).sort((a, b) => a - b);
      values[TAX_LIST_KEY] = p.product_tax_assignments
        .map((t) => ({ is_inclusive: Boolean(t.is_inclusive), tax_category_id: t.tax_category_id }))
        .sort((a, b) => a.tax_category_id - b.tax_category_id);
      return [p.id, values];
    }),
  );
}

/**
 * Units of a product that comes back from the archive (u5-55): the ones of the
 * file, or by unit as a new one. In another unit of inventory the cost it had
 * says nothing: the one of the file takes its place.
 */
async function returnedUnits(db: Db, before: Record<string, unknown>, measure: RowMeasure | null, cost: number | null): Promise<Record<string, unknown>> {
  const codes = measure ? [measure.unit, measure.stock_unit] : [];
  const found = codes.length > 0 ? await db.units_of_measure.findMany({ where: { code: { in: codes } }, select: { id: true, code: true } }) : [];
  const idOf = (code: string): number => {
    const unit = found.find((u) => u.code === code);
    if (!unit) throw new Error(`units_of_measure ${code} not found`);
    return unit.id;
  };
  const units = measure
    ? {
        pricing_type: measure.pricing_type,
        stock_uom_id: idOf(measure.stock_unit),
        purchase_uom_id: idOf(measure.unit),
        purchase_to_stock_factor: measure.scale,
        price_unit_quantity: measure.scale,
        [SALE_UNITS_KEY]: [{ is_principal: true, uom_id: idOf(measure.unit) }],
      }
    : { pricing_type: 'unit', stock_uom_id: null, purchase_uom_id: null, purchase_to_stock_factor: null, price_unit_quantity: 1, [SALE_UNITS_KEY]: [] };
  return { ...units, ...((before.stock_uom_id ?? null) !== units.stock_uom_id ? { cost_price: measure ? measure.cost : cost } : {}) };
}

/** Writes in a product what `values` has of its units, and the cost in them. */
async function saveUnits(db: Db, storeId: number, id: number, values: Record<string, unknown>): Promise<void> {
  const data = Object.fromEntries([...MEASURE_COLUMNS, 'cost_price'].flatMap((column) => (column in values ? [[column, values[column]]] : [])));
  if (Object.keys(data).length > 0) await db.products.updateMany({ where: { id, store_id: storeId }, data: data as Prisma.productsUpdateManyMutationInput });
  if (Array.isArray(values[SALE_UNITS_KEY])) await syncProductSaleUoms(db, id, values[SALE_UNITS_KEY] as { uom_id: number; is_principal: boolean }[]);
}

/** Snapshot of variants of the store (through their product). */
async function readVariants(
  db: Db,
  storeId: number,
  where: { ids?: number[]; productIds?: number[] },
): Promise<Map<number, Record<string, unknown> & { product_id: number }>> {
  const ids = [...new Set(where.ids ?? [])];
  const productIds = [...new Set(where.productIds ?? [])];
  if (ids.length === 0 && productIds.length === 0) return new Map();
  const found = (await db.product_variants.findMany({
    where: {
      products: { store_id: storeId },
      OR: [
        ...(ids.length > 0 ? [{ id: { in: ids } }] : []),
        ...(productIds.length > 0 ? [{ product_id: { in: productIds } }] : []),
      ],
    },
    select: {
      id: true,
      product_id: true,
      ...Object.fromEntries(VARIANT_TRACKED_COLUMNS.map((c) => [c, true])),
    } as Prisma.product_variantsSelect,
  })) as unknown as (Record<string, unknown> & { id: number; product_id: number })[];
  return new Map(
    found.map((v) => {
      const values: Record<string, unknown> & { product_id: number } = { product_id: v.product_id };
      for (const column of VARIANT_TRACKED_COLUMNS) values[column] = jsonSafe(v[column]);
      return [v.id, values];
    }),
  );
}

/** Current cost of the products and of their variants (not a tracked column). */
async function readCosts(db: Db, storeId: number, productIds: number[]): Promise<Record<'products' | 'variants', Map<number, unknown>>> {
  const ids = [...new Set(productIds)];
  const products = await db.products.findMany({ where: { id: { in: ids }, store_id: storeId }, select: { id: true, cost_price: true } });
  const variants = await db.product_variants.findMany({
    where: { product_id: { in: ids }, products: { store_id: storeId } },
    select: { id: true, cost_price: true },
  });
  const byId = (list: { id: number; cost_price: unknown }[]) => new Map(list.map((record) => [record.id, record.cost_price]));
  return { products: byId(products), variants: byId(variants) };
}

/** What a column has is what the writer was given; nothing given, nothing to compare. */
const savedText = (saved: unknown, sent: unknown): boolean => sent === undefined || nameKey(saved) === nameKey(sent);
/** The attributes the writer was given, whatever the order they come back in. */
const sameAttributes = (saved: unknown, sent: Record<string, string>): boolean =>
  hashOf({ attributes: jsonSafe(saved ?? {}) }) === hashOf({ attributes: jsonSafe(sent) });
/** The same, but for the cents the column rounds. */
const savedNumber = (saved: unknown, sent: unknown): boolean =>
  sent === undefined || (saved !== null && saved !== undefined && Math.abs(Number(saved) - Number(sent)) <= 0.0051);
/** The page that commits loads the stock and, with it, the cost the writer did not save. */
const savedCost = (saved: unknown, sent: unknown): boolean => saved === null || savedNumber(saved, sent);

/** The variant has everything the writer was given for it; one without a SKU is not written. */
const savedVariant = (saved: Record<string, unknown> | undefined, sent: ParsedVariantItem, cost: unknown): boolean =>
  saved
    ? savedText(saved.name, sent.name) &&
      sameAttributes(saved.attributes, sent.attributes) &&
      savedText(saved.barcode, sent.barcode) &&
      savedNumber(saved.price_override, sent.price_override) &&
      savedNumber(saved.sale_price, sent.sale_price) &&
      (sent.is_on_sale === undefined || saved.is_on_sale === sent.is_on_sale) &&
      savedCost(cost, sent.cost_price)
    : !keyValue(sent.sku);

// ─── Adapter ─────────────────────────────────────────────────────────────────

export class ProductsImportTargetAdapter
  implements ImportTargetHandler, ImportExistingHooks, ImportAdoptionHook, ImportUpdateAdoptionHook, ImportChoiceHooks, ImportFileRepeatHooks
{
  readonly derivedFields = ['sku'] as const;
  readonly fileRepeatCodes = [SKU_REPEATED_IN_FILE] as const;
  readonly repeatsAcrossFiles = true;

  private readonly existing: ProductsExistingWriter;
  /** Repeated products each run changed, until their page commits. */
  private readonly changedProducts = new Map<string, Set<number>>();

  private readonly validator: ProductsRowValidator;

  readonly key = 'products' as const;
  readonly movements = PRODUCTS_IMPORT_MOVEMENTS;
  readonly fields = PRODUCTS_IMPORT_FIELDS;
  readonly relations = PRODUCTS_IMPORT_RELATIONS;
  // §2.1 etapa 8: proveedores → productos (load order; the link is e2-07).
  readonly dependsOn = ['suppliers'] as const;
  readonly matchKeys = [['sku'], ['barcode']] as const;
  readonly requiredPermission = IMPORT_TARGET_PERMISSIONS.products.load;
  readonly revertPermission = IMPORT_TARGET_PERMISSIONS.products.revert as readonly string[];
  readonly atomicity = 'page' as const;
  // `uploadProducts` does not take `tx` (§5.3.1 «Modo»).
  readonly undo = 'best_effort' as const;

  constructor(
    handler: BulkImportEntityHandler,
    private readonly prisma: StorePrismaService,
    private readonly writer: Pick<ProductsBulkService, 'uploadProducts'>,
    private readonly parsers: ProductTreeParsers,
    /** Missing only where nobody changes a repeated product (classification, specs). */
    private readonly choice?: ProductsChoiceServices,
  ) {
    this.validator = new ProductsRowValidator(handler, prisma, parsers);
    this.existing = new ProductsExistingWriter({ parsers, readProducts, readVariants, returnedUnits, saveUnits, undoArchived: undoArchivedIds, taxReader: (...args) => this.taxReader(...args), services: choice });
  }

  /** D13: only stock and accounting are high impact; the quantity column has its own card. */
  impact(): 'low' {
    return 'low';
  }

  // ── Preview (§4.2) ─────────────────────────────────────────────────────────

  validateRows(rows: ImportStagingRow[], scope: ImportValidateScope): Promise<ImportRowValidation[]> {
    return this.validator.validateRows(rows, scope);
  }

  /**
   * What the table is asked about its quantities with decimals (u5-55); `null`
   * = nothing. `rows`: the ones that bring them, or that say a unit already
   * answered. `unitless`: others are whole and say no unit.
   */
  async measureCard(rows: readonly ImportStagingRow[], scope: ImportValidateScope, unitless = false): Promise<MeasureCard | null> {
    if (scope.movement === 'price_update') return null;
    const candidates = await this.validator.measurable([...rows], [...rows], scope);
    if (candidates.length === 0) return null;
    return measureCard(
      candidates.map(({ data }) => ({
        name: text(data.name) ?? text(data.sku) ?? 'Sin nombre',
        data,
        price: this.parsers.parseMoney(data.base_price),
        cost: this.parsers.parseMoney(data.cost_price),
      })),
      (scope.decisions as Partial<Record<string, string>> | undefined)?.[MEASURE_DECISION] ?? null,
      await this.validator.units(),
      unitless,
    );
  }

  // ── Repeated rows (§18.4.1) ────────────────────────────────────────────────

  /** A product or variant without a SKU takes its barcode. */
  deriveKeys(data: Record<string, unknown>): { data: Record<string, unknown>; issue?: ImportRowIssue } {
    const barcode = text(data.barcode);
    if (filled(data, 'sku') || !barcode) return { data };
    return {
      data: { ...data, sku: barcode },
      issue: derivedIssue('sku', `La fila no trae SKU: se usará su código de barras ${barcode}. Puedes cambiarlo.`),
    };
  }

  async findExisting(stagingRows: ImportMatchRow[], scope: ImportValidateScope): Promise<ImportExistingVerdicts> {
    const counted = stagingRows.filter((row) => !isLeftOutRow(row));
    const anchor = await this.validator.loadAnchor(stagingRows.map((row) => row.id), scope);
    const tree = await this.validator.tree(counted, stagingRows, scope, anchor);
    return this.compareExisting(
      this.prisma.withoutScope() as unknown as ExistingRawClient,
      requestReadScope(this.key),
      stagingRows,
      tree,
      tree.data,
      anchor?.runId,
    );
  }

  async recheckExisting(stagingRows: ImportMatchRow[], ctx: ApplyCtx): Promise<ImportExistingVerdicts> {
    if (stagingRows.length === 0) return new Map();
    this.assertTenant(ctx);
    return this.compareExisting(
      ctx.tx as unknown as ExistingRawClient,
      loadReadScope(ctx),
      stagingRows,
      await this.pageTree(stagingRows, ctx),
      new Map(),
      ctx.snapshot.run_id,
    );
  }

  /** The other rows of the products `rows` belong to. */
  async rowsTogether(stagingRows: ImportMatchRow[], scope: ImportValidateScope): Promise<number[]> {
    const counted = stagingRows.filter((row) => !isLeftOutRow(row));
    const anchor = await this.validator.loadAnchor(stagingRows.map((row) => row.id), scope);
    const { groups } = await this.validator.tree(counted, stagingRows, scope, anchor);
    const ids = new Set(counted.map((row) => row.id));
    return groups.filter((group) => group.row_ids.some((id) => ids.has(id))).flatMap((group) => group.row_ids);
  }

  // ── Repeated rows the person chose to change (§18.4.3) ─────────────────────

  /** A product takes one choice with all its rows. */
  choiceGroup(stagingRows: ImportMatchRow[], scope: ImportTogetherScope): Promise<number[]> {
    return this.rowsTogether(stagingRows, scope);
  }

  async planExisting(chosen: ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx): Promise<Map<number, ImportExistingPlan>> {
    if (chosen.length === 0) return new Map();
    const own: ImportValidateScope = { table_id: String(chosen[0].table_id), run_id: ctx.snapshot.run_id };
    const anchor = await this.validator.loadAnchor(chosen.map((row) => row.id), own);
    const tree = await this.validator.tree(chosen, chosen, own, anchor);
    // A page may cut a product: its other rows count, and only the ones asked get an answer.
    const asked = new Map(chosen.map((row) => [row.id, row]));
    const missing = tree.groups.filter((group) => group.row_ids.some((id) => asked.has(id))).flatMap((group) => group.row_ids.filter((id) => !asked.has(id)));
    const others = await this.chosenByIds(missing, ctx);
    return this.existing.plan(this.unitsOf([...chosen, ...others], tree.groups), scope, ctx);
  }

  async applyExisting(chosen: ImportChosenRow[], scope: ImportChosenScope, ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    if (chosen.length === 0) return [];
    this.assertTenant(ctx);
    const units = this.unitsOf(chosen, (await this.pageTree(chosen, ctx)).whole);
    const byFirst = new Map(units.map((unit) => [unit.rows[0].id, unit]));
    const busy = await this.existing.claim(units, ctx);
    const free = units.filter((unit) => !busy.has(unit));
    const results = [
      ...[...busy].flatMap((unit) => unit.rows.map(busyRow)),
      ...(await writeChosenRows(free.map((unit) => unit.rows), ctx, this.existing.writer(byFirst, scope, ctx))),
    ];
    const written = new Set(results.flatMap((r) => (r.status === 'updated' && (r.items?.length ?? 0) > 0 ? [Number(r.row_id)] : [])));
    const changed = chosen.flatMap((row) => (written.has(row.id) && row.existing_id ? [row.existing_id] : []));
    if (changed.length > 0) this.changedProducts.set(ctx.run_public_id, new Set([...(this.changedProducts.get(ctx.run_public_id) ?? []), ...changed]));
    return results;
  }

  /** The products of those counts, their variants and their stock, locked as the page did (`claim`); only the stock is going to change. */
  async claimCounts(counts: readonly { row: ImportChosenRow; stock: ImportShownStock }[], ctx: ApplyCtx): Promise<Set<number>> {
    this.assertTenant(ctx);
    const units = counts.map(({ row, stock }): ProductExistingUnit => ({ rows: [{ ...row, raw: { shown: { changes: [], stock } } }], head: null, variants: [] }));
    return new Set([...(await this.existing.claim(units, ctx))].flatMap((unit) => unit.rows.map((row) => row.id)));
  }

  /** The search index reads again the products the page changed. */
  async afterCommit(runPublicId: string, { store_id, organization_id }: { store_id: number; organization_id: number }): Promise<void> {
    const changed = this.changedProducts.get(runPublicId);
    this.changedProducts.delete(runPublicId);
    if (changed) this.choice?.announceChanges({ store_id, organization_id }, [...changed]);
  }

  /** The products of a page and their variants, before its writer commits on its own (§13.4). */
  async originalsOf(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ImportOriginals> {
    const storeId = ctx.snapshot.store_id;
    const productIds = [...new Set(stagingRows.flatMap((row) => (row.existing_id ? [Number(row.existing_id)] : [])))];
    return {
      products: Object.fromEntries(await readProducts(ctx.tx, storeId, productIds)),
      [PROBE_VARIANT_ENTITY]: Object.fromEntries(await readVariants(ctx.tx, storeId, { productIds })),
    };
  }

  /** `chosen` by product of the file, the row of the product first. */
  private unitsOf(chosen: readonly ImportChosenRow[], groups: readonly ProductsPreviewGroup[]): ProductExistingUnit[] {
    const byId = new Map(chosen.map((row) => [row.id, row]));
    const seen = new Set<number>();
    const units: ProductExistingUnit[] = [];
    for (const group of groups) {
      const found = group.row_ids.flatMap((id) => byId.get(id) ?? []);
      if (found.length === 0) continue;
      const own = found.filter((row) => row.existing_id === found[0].existing_id);
      own.forEach((row) => seen.add(row.id));
      units.push({
        rows: own,
        head: group.node.store_parent_id ? null : (own.find((row) => row.id === group.head_row_id) ?? null),
        variants: group.node.variants.flatMap((item, i) => {
          const row = own.find((r) => r.id === group.variant_row_ids[i]);
          return row ? [{ row, item }] : [];
        }),
      });
    }
    for (const row of chosen) {
      if (seen.has(row.id)) continue;
      // A variant whose product is not in the file, nor live in the store.
      const variant = filled(row.data, 'parent_sku');
      units.push({ rows: [row], head: variant ? null : row, variants: variant ? [{ row, item: null }] : [] });
    }
    return units;
  }

  private async chosenByIds(ids: readonly number[], ctx: ApplyCtx): Promise<ImportChosenRow[]> {
    if (ids.length === 0) return [];
    const found = await ctx.tx.import_staging_rows.findMany({
      where: { id: { in: ids.map(BigInt) }, run_id: ctx.snapshot.run_id, store_id: ctx.snapshot.store_id },
      orderBy: { id: 'asc' },
    });
    return found.flatMap((row): ImportChosenRow[] =>
      row.matched_by && row.existing_id && isChangingChoice(row.existing_choice)
        ? [
            {
              id: Number(row.id),
              table_id: String(row.table_id),
              row_ref: row.row_ref,
              row_number: row.row_number,
              data: (row.data ?? {}) as Record<string, unknown>,
              action: 'update',
              status: 'valid',
              issues: [],
              existing_id: row.existing_id,
              group_key: row.group_key,
              matched_by: row.matched_by,
              existing_choice: row.existing_choice,
              choice: row.existing_choice,
            },
          ]
        : [],
    );
  }

  /**
   * One SKU in two sheets of the file: both rows look new and the second one
   * would end in an error. Said in the preview; inside one sheet the
   * duplicates of the table already ask.
   */
  async fileRepeats(scope: ImportFileScope): Promise<Map<number, ImportRowIssue>> {
    const out = new Map<number, ImportRowIssue>();
    if (scope.table_ids.length < 2) return out;
    const db = this.prisma.withoutScope() as unknown as ExistingRawClient;
    const found = await fileRowsWith(db, scope, null);
    const skusOf = this.skusOfSheets(found);
    const first = new Map<string, ImportFileRow>();
    for (const row of found) {
      for (const sku of skusOf.get(row.id) ?? []) {
        const key = textKey(sku) as string;
        const other = first.get(key);
        if (!other) first.set(key, row);
        if (!other || other.table_id === row.table_id || out.has(row.id)) continue;
        out.set(
          row.id,
          issue('sku', SKU_REPEATED_IN_FILE, `El SKU ${sku} ya está en la ${fileRowOf(other, row)}, que se carga primero: esta fila saldrá con error. Cambia el SKU o exclúyela.`, 'warning'),
        );
      }
    }
    return out;
  }

  /** The SKUs each row writes: its own, and the ones the tree of its sheet makes («S; M; L» of CAM: CAM, CAM-S…). */
  private skusOfSheets(found: readonly ImportFileRow[]): Map<number, string[]> {
    const out = new Map(found.map((row) => [row.id, text(row.data.sku) ? [String(text(row.data.sku))] : []]));
    const sheets = new Map<string, ImportFileRow[]>();
    for (const row of found) {
      const sheet = sheets.get(row.table_id);
      if (sheet) sheet.push(row);
      else sheets.set(row.table_id, [row]);
    }
    for (const sheet of sheets.values()) {
      if (!sheet.some((row) => hasVariantSignals(row.data))) continue;
      const { groups } = buildGroups(sheet.map((row) => ({ ...row, row_ref: `0:0:${row.row_number}` })), new Map(), this.parsers);
      for (const { node, head_row_id, variant_row_ids } of groups) {
        if (node.variants.length === 0) continue;
        const own = new Map<number, string[]>([[head_row_id, node.sku ? [node.sku] : []]]);
        node.variants.forEach(({ sku }, i) => own.set(variant_row_ids[i], [...(own.get(variant_row_ids[i]) ?? []), ...(sku ? [sku] : [])]));
        for (const [id, skus] of own) out.set(id, skus);
      }
    }
    return out;
  }

  /**
   * Compares whole products (the product row with its variants) with the ones
   * of the store. `siblings` has the data of the rows of those products that
   * are not in `stagingRows`; only the rows given get a verdict. `runId`: the
   * product its other part created («Dividir», §12.1) is of the same file, so
   * its variants here are new and are added to it.
   */
  private async compareExisting(
    db: ExistingRawClient,
    scope: ExistingReadScope,
    stagingRows: ImportMatchRow[],
    tree: { groups: ProductsPreviewGroup[]; roles: Map<number, TreeRole> },
    siblings: ReadonlyMap<number, Record<string, unknown>>,
    runId: number | undefined,
  ): Promise<ImportExistingVerdicts> {
    const own = new Map(stagingRows.map((row) => [row.id, row.data]));
    const dataOf = (id: number): Record<string, unknown> => own.get(id) ?? siblings.get(id) ?? {};
    const grouped = tree.groups.filter((group) => group.row_ids.some((id) => own.has(id)));
    const inGroup = new Set(grouped.flatMap((group) => group.row_ids));
    const alone = stagingRows.filter((row) => !inGroup.has(row.id));
    const all = [...inGroup, ...alone.map((row) => row.id)].map(dataOf);
    // The SKUs the tree makes («S; M; L» of CAM: CAM-S…) are the ones the load writes.
    const made = new Map<number, string[]>();
    for (const group of grouped) {
      group.node.variants.forEach((variant, i) => {
        const id = group.variant_row_ids[i];
        if (variant.sku && textKey(variant.sku) !== textKey(dataOf(id).sku)) made.set(id, [...(made.get(id) ?? []), variant.sku]);
      });
    }
    const found = await readExistingProducts(db, scope, {
      skus: [...all.flatMap((data) => [textKey(data.sku), textKey(data.parent_sku)]), ...[...made.values()].flat().map(textKey)],
      barcodes: all.map((data) => textKey(data.barcode)),
      names: all.map((data) => nameKey(data.name)),
    });
    const keysOf = (id: number): { id: number; keys: ExistingKey[] } => {
      const data = dataOf(id);
      const keys: ExistingKey[] = [];
      const [sku, barcode] = [textKey(data.sku), textKey(data.barcode)];
      if (sku) keys.push({ by: 'sku', field: 'sku', value: String(text(data.sku)), derived: sku === barcode, candidates: candidatesOf(found.sku, [sku]) });
      if (barcode) keys.push({ by: 'barcode', field: 'barcode', value: String(text(data.barcode)), candidates: candidatesOf(found.barcode, [barcode]) });
      const taken = (made.get(id) ?? []).flatMap((value): ExistingKey[] => {
        const candidates = candidatesOf(found.sku, [textKey(value)]);
        return candidates.length > 0 ? [{ by: 'sku', field: 'sku', value, derived: true, candidates }] : [];
      });
      keys.push(...taken);
      return { id, keys };
    };
    /** The product of the store the row says it is a variant of. */
    const parentOf = (id: number) => {
      const sku = textKey(dataOf(id).parent_sku);
      const record = sku ? bestCandidate(candidatesOf(found.sku, [sku])) : undefined;
      return record ? { sku: String(text(dataOf(id).parent_sku)), record } : undefined;
    };
    const nameOf = (id: number) => {
      const value = text(dataOf(id).name);
      return value ? { field: 'name', value } : null;
    };

    const parentIds = grouped.flatMap((group) => group.node.store_parent_id ?? []);
    const ofOtherPart =
      runId === undefined ? new Set<number>() : await importSplitCreatedProducts(db as unknown as Db, scope.store_id, runId, parentIds);

    const out: ImportExistingVerdicts = new Map();
    const keep = (verdicts: ImportExistingVerdicts): void => {
      for (const [id, verdict] of verdicts) if (own.has(id)) out.set(id, verdict);
    };
    for (const group of grouped) {
      const headId = group.head_row_id;
      if (group.node.store_parent_id && ofOtherPart.has(group.node.store_parent_id)) {
        // Each variant by its own codes: only one that is already there is left out.
        for (const id of group.row_ids) keep(decideProductGroup({ rows: [keysOf(id)], name: null, homonyms: [] }));
        continue;
      }
      keep(
        decideProductGroup({
          rows: group.row_ids.map(keysOf),
          name: nameOf(headId),
          homonyms: candidatesOf(found.name, [nameKey(dataOf(headId).name)]),
          ...(group.node.store_parent_id ? { parent: parentOf(headId) } : {}),
        }),
      );
    }
    for (const row of alone) {
      // An orphan variant is an error of its own; an archived product of the
      // store still counts as its product.
      const orphan = tree.roles.get(row.id)?.kind === 'orphan';
      const parent = orphan ? parentOf(row.id) : undefined;
      keep(
        decideProductGroup({
          rows: [keysOf(row.id)],
          name: nameOf(row.id),
          homonyms: orphan ? [] : candidatesOf(found.name, [nameKey(row.data.name)]),
          ...(parent ? { parent } : {}),
        }),
      );
    }
    return out;
  }

  /**
   * What the file says different of the product, or of the variant with the
   * row's SKU or barcode. A variant the product does not have shows its own
   * values with nothing before.
   */
  async describeExisting(
    described: Parameters<ImportExistingHooks['describeExisting']>[0],
    ctx: ApplyCtx,
  ): Promise<Map<number, ImportExistingDetail>> {
    const out = new Map<number, ImportExistingDetail>();
    if (described.length === 0) return out;
    const products = await ctx.tx.products.findMany({
      where: { id: { in: [...new Set(described.map((row) => row.existing_id))] }, store_id: ctx.snapshot.store_id },
      select: {
        id: true,
        name: true,
        state: true,
        sku: true,
        barcode: true,
        base_price: true,
        cost_price: true,
        stock_quantity: true,
        is_on_sale: true,
        sale_price: true,
        description: true,
        weight: true,
        track_inventory: true,
        pricing_type: true,
        price_unit_quantity: true,
        stock_uom: LIVE_MEASURED_SELECT.stock_uom,
        brands: { select: { name: true } },
        product_categories: { select: { categories: { select: { name: true } } } },
        product_tax_assignments: { select: { tax_categories: { select: { name: true } } } },
        product_variants: {
          select: { id: true, sku: true, barcode: true, price_override: true, cost_price: true, stock_quantity: true, is_on_sale: true, sale_price: true, track_inventory_override: true },
        },
      },
    });
    const rated = described.flatMap((row) => (saysRate(row.data.tax_category_names) ? taxNames(row.data.tax_category_names) : []));
    const readTax = await this.taxReader(ctx.tx, ctx.snapshot.store_id, ctx.snapshot.organization_id, rated);
    /** «19» as the tax it is; what is not found stays as the file says it. */
    const taxesOf = (value: unknown): unknown =>
      saysRate(value)
        ? taxNames(value).flatMap((name) => {
            const { tax, error } = readTax(name);
            return tax?.name ?? (error ? name : []);
          })
        : value;
    const byId = new Map(products.map((product) => [product.id, product]));
    const measured = products.some((product) => product.state !== 'archived' && stockUnitOf(product));
    const catalog = measured ? await this.validator.units() : new Map<string, UomRef>();
    for (const { id, existing_id, matched_by, data: cells } of described) {
      const product = byId.get(existing_id);
      if (!product) continue;
      const has = namedBy(cells);
      // In the units of the product, as it would be loaded; what cannot be read in them is asked after choosing.
      let data = cells;
      if (product.state !== 'archived' && stockUnitOf(product)) {
        const own = withoutMeasure(cells);
        const { stocked } = readLiveRow(own, product, { catalog, answer: null, parsers: this.parsers, priceOnly: false, addsVariant: !has(product) && matched_by !== 'name' });
        const { stock_quantity: _quantity, ...rest } = own;
        data = stocked ? measuredData(withStocked(own, stocked)) : rest;
      }
      const money = (field: string) => this.parsers.parseMoney(data[field]);
      const own = (record: { sku: unknown; barcode: unknown; cost_price: unknown; stock_quantity: unknown; is_on_sale: unknown; sale_price: unknown }, price: unknown) => [
        ...changeOf('sku', record.sku, data.sku),
        ...changeOf('barcode', record.barcode, data.barcode),
        ...changeOf('base_price', price, money('base_price'), 'number'),
        ...changeOf('cost_price', record.cost_price, money('cost_price'), 'number'),
        ...changeOf('stock_quantity', record.stock_quantity, this.parsers.parseInteger(data.stock_quantity), 'number'),
        ...changeOf('is_on_sale', record.is_on_sale, this.parsers.parseBoolean(data.is_on_sale)),
        ...changeOf('sale_price', record.sale_price, money('sale_price'), 'number'),
      ];
      const variant = has(product) ? undefined : product.product_variants.find(has);
      if (variant) {
        out.set(id, { label: product.name, changes: own(variant, variant.price_override ?? product.base_price) });
        continue;
      }
      if (!has(product) && matched_by !== 'name') {
        const fresh = ['sku', 'barcode', ...VARIANT_AXIS_FIELDS, 'base_price', 'stock_quantity'];
        out.set(id, { label: product.name, changes: fresh.flatMap((field) => changeOf(field, null, data[field])) });
        continue;
      }
      out.set(id, {
        label: product.name,
        changes: [
          ...changeOf('name', product.name, data.name),
          ...own(product, product.base_price),
          ...changeOf('brand_name', product.brands?.name, data.brand_name, 'list'),
          ...changeOf('category_names', product.product_categories.map((c) => c.categories?.name).filter(Boolean), data.category_names, 'list'),
          ...changeOf('tax_category_names', product.product_tax_assignments.map((t) => t.tax_categories?.name).filter(Boolean), taxesOf(data.tax_category_names), 'list'),
          ...changeOf('description', product.description, data.description),
          ...changeOf('weight', product.weight, money('weight'), 'number'),
          ...changeOf('track_inventory', product.track_inventory, this.parsers.parseBoolean(data.track_inventory)),
        ],
      });
    }
    return out;
  }

  /**
   * Product groups of `rows` exactly as the writer will build them (same
   * `buildProductTree`): the head row of each group is its `group_key`.
   * `rows` must be whole groups (a table or a page of whole groups).
   */
  async previewTree(rows: ImportStagingRow[]): Promise<ProductsPreviewGroup[]> {
    const tableRows = rows
      .filter((row) => row.status !== 'excluded' && !isLeftOutRow(row))
      .map((row) => ({ id: row.id, row_number: row.row_number, row_ref: row.row_ref, data: row.data }));
    const storeProducts = await this.validator.storeParents(tableRows);
    const facts = await splitTableFacts(
      () => this.prisma.withoutScope() as unknown as Db,
      RequestContextService.getContext()?.store_id,
      rows[0]?.table_id,
      tableRows,
    );
    return buildGroups(tableRows, storeProducts, this.parsers, facts).groups;
  }

  // ── Load ───────────────────────────────────────────────────────────────────

  /**
   * Step 1 of the load (contract above): creates or reactivates, inside
   * `ctx.tx`, the categories and brands the page names, and reactivates the
   * products a previous import undo archived. Returns one item per record it
   * wrote. The runner commits this transaction before {@link applyPage}.
   *
   * - A category or brand that does not exist is created (`created`).
   * - One archived by an import undo is reactivated (`updated`, `before`
   *   keeps `state`); one archived by a person only with the resolved card
   *   `reactivate_inactive = 'reactivate'` (otherwise the rows fail at load).
   * - Only what the writer will apply: the head row of each product the
   *   page writes (not variant rows, not variants added to a store product,
   *   never a `price_update` table). Their items carry their own
   *   `group_key` (`ref:<entity>:<id>`): undoing some rows never drags a
   *   category or brand other products of the run use.
   * - A product reactivated here keeps its whole snapshot in `before`
   *   (`state: 'archived'`) and `after`; {@link applyPage} rewrites `after`
   *   and `after_hash` of that item with what the page wrote, so the undo
   *   guard covers every column it restores.
   */
  async prepareReferences(
    stagingRows: ImportStagingRow[],
    ctx: ApplyCtx,
    decisions: ImportValidateScope['decisions'] = {},
  ): Promise<ProductsReferenceItem[]> {
    const storeId = ctx.snapshot.store_id;
    this.assertTenant(ctx);
    const loadable = stagingRows.filter((row) => row.action !== 'skip' && row.action !== 'error' && row.status !== 'excluded' && row.status !== 'error');
    if (loadable.length === 0) return [];
    const movement = await this.tableMovement(ctx.tx, ctx, stagingRows);
    if (!movement || movement === 'price_update') return [];
    const { roles, groups } = await this.pageTree(loadable, ctx);
    // Head rows of the products the page writes: the only rows whose
    // category, brand and taxes reach the writer (payloadOf).
    const productHeads = loadable.filter((row) => roles.get(row.id)?.kind === 'product');
    const reactivable = await reactivableProducts(
      ctx.tx,
      storeId,
      productHeads.map((row) => keyValue(row.data.sku)).filter((s): s is string => s !== null),
    );
    // A repeated product is written by `applyExisting`: here only the
    // categories and brands the preview said it changes.
    const chosen = new Set(productHeads.filter(isChosenRow).map((row) => row.id));
    const changes = (row: ImportStagingRow, field: string): boolean =>
      !chosen.has(row.id) || !!shownChanges(row.raw)?.changes.some((change) => change.field === field);
    const doomed = await this.doomedHeads(productHeads.filter((row) => !chosen.has(row.id)), movement, reactivable, ctx);
    // A head the page will reject anyway (a «Crear» on a live SKU, an
    // «Actualizar» with nothing to update, an unknown tax) creates no
    // category or brand and reactivates nothing: no collateral of a row
    // that never loads shows up in the catalog until the undo.
    const heads = productHeads.filter((row) => !doomed.has(row.id));
    const items = new Map<string, ProductsReferenceItem>();
    const undoArchived = await undoArchivedIds(ctx.tx, storeId);
    const reactivatePerson = decisions?.reactivate_inactive === 'reactivate';
    const groupOf = (row: ImportStagingRow) => row.group_key ?? row.row_ref;

    const touch = (key: string, row: ImportStagingRow, make: () => ProductsReferenceItem) => {
      const existing = items.get(key);
      if (existing) {
        if (!existing.row_ids.includes(row.id)) existing.row_ids.push(row.id);
        return;
      }
      items.set(key, make());
    };

    for (const row of heads) {
      const refs: { kind: 'categories' | 'brands'; names: string[] }[] = [
        { kind: 'categories', names: changes(row, 'category_names') ? splitNames(row.data.category_names) : [] },
        { kind: 'brands', names: text(row.data.brand_name) && changes(row, 'brand_name') ? [String(text(row.data.brand_name))] : [] },
      ];
      for (const ref of refs) {
        for (const name of ref.names) {
          const resolve = ref.kind === 'categories' ? resolveCategory : resolveBrand;
          const found = await resolve(ctx.tx, storeId, name, { findOnly: true });
          if (!found) {
            const created = (await resolve(ctx.tx, storeId, name, {
              description: 'Creada automáticamente por el importador',
            })) as CatalogRef;
            const after = { name: created.name, state: 'active' };
            touch(`${ref.kind}:${created.id}`, row, () => ({
              entity: ref.kind,
              entity_id: created.id,
              action: 'created',
              before: null,
              after,
              after_hash: hashOf(after),
              row_ids: [row.id],
              group_key: `ref:${ref.kind}:${created.id}`,
            }));
            continue;
          }
          if (found.state === 'active' || items.has(`${ref.kind}:${found.id}`)) {
            const known = items.get(`${ref.kind}:${found.id}`);
            if (known && !known.row_ids.includes(row.id)) known.row_ids.push(row.id);
            continue;
          }
          if (!undoArchived[ref.kind].has(found.id) && !reactivatePerson) continue;
          await importScopedExecuteRaw(
            ctx.tx,
            importScopedSql`UPDATE ${Prisma.raw(ref.kind === 'categories' ? '"categories"' : '"brands"')}
              SET "state" = 'active'::${Prisma.raw(ref.kind === 'categories' ? 'category_state_enum' : 'brand_state_enum')}
              WHERE "id" = ${found.id} AND ${tenantSql({ store_id: storeId })}`,
          );
          const after = { state: 'active' };
          touch(`${ref.kind}:${found.id}`, row, () => ({
            entity: ref.kind,
            entity_id: found.id,
            action: 'updated',
            before: { state: found.state },
            after,
            after_hash: hashOf(after),
            row_ids: [row.id],
            group_key: `ref:${ref.kind}:${found.id}`,
          }));
        }
      }
    }

    // Products archived by an import undo: reactivated, not duplicated.
    const productRows = heads.filter((row) => !chosen.has(row.id));
    const archivedIds = [...reactivable.values()].map((p) => p.id);
    const archivedSnapshots = await readProducts(ctx.tx, storeId, archivedIds, true);
    const archivedCosts = archivedIds.length > 0 ? (await readCosts(ctx.tx, storeId, archivedIds)).products : new Map<number, unknown>();
    const withVariants = new Set(groups.filter((group) => group.node.variants.length > 0).map((group) => group.head_row_id));
    for (const row of productRows) {
      const sku = keyValue(row.data.sku);
      const hit = sku ? reactivable.get(sku) : undefined;
      if (!hit || items.has(`products:${hit.id}`)) continue;
      await importScopedExecuteRaw(
        ctx.tx,
        importScopedSql`UPDATE "products" SET "state" = 'active'::product_state_enum, "updated_at" = now()
          WHERE "id" = ${hit.id} AND "state" = 'archived' AND ${tenantSql({ store_id: storeId })}`,
      );
      // Whole snapshot: the page then writes over this product without an
      // item of its own (one item per record and run) and refreshes `after`;
      // the undo puts it back archived with the data it had.
      const snapshot = pick(archivedSnapshots.get(hit.id) ?? {}, [...REACTIVATED_KEYS]);
      // It comes back as a new one: by unit, unless the file sells it by weight (the page writes it then).
      const measure = withVariants.has(row.id) ? null : measureOf(row.data);
      const units = await returnedUnits(ctx.tx, snapshot, measure, this.parsers.parseMoney(row.data.cost_price));
      await saveUnits(ctx.tx, storeId, hit.id, units);
      const after = { ...snapshot, ...pick(units, [...MEASURE_COLUMNS, SALE_UNITS_KEY]), state: 'active' };
      items.set(`products:${hit.id}`, {
        entity: 'products',
        entity_id: hit.id,
        action: 'updated',
        // The cost has no `after`: the stock of this same run moves it.
        before: { ...snapshot, state: 'archived', ...('cost_price' in units ? { cost_price: jsonSafe(archivedCosts.get(hit.id)) } : {}) },
        after,
        after_hash: hashOf(after),
        row_ids: [row.id],
        group_key: groupOf(row),
      });
    }
    return [...items.values()];
  }

  /**
   * Head rows {@link writeGroups} rejects before calling the writer, with the
   * same rules: «Crear» on a live product of the store, «Actualizar» with no
   * live or reactivable product, a tax the store does not have.
   */
  private async doomedHeads(
    heads: readonly ImportStagingRow[],
    movement: MovementKind,
    reactivable: ReadonlyMap<string, unknown>,
    ctx: ApplyCtx,
  ): Promise<Set<number>> {
    const storeId = ctx.snapshot.store_id;
    const skus = [...new Set(heads.map((row) => keyValue(row.data.sku)).filter((s): s is string => s !== null))];
    const live = new Set<string>();
    const measured = heads.some((row) => measureOf(row.data));
    if (skus.length > 0 && (movement !== 'upsert' || measured)) {
      const found = (await ctx.tx.products.findMany({
        where: { store_id: storeId, state: { not: 'archived' }, ...(await withSku(ctx.tx, storeId, skus)) },
        select: { sku: true },
      })) as { sku: string | null }[];
      for (const p of found) {
        const sku = keyValue(p.sku);
        if (sku) live.add(sku);
      }
    }
    const sent = [...new Set(heads.flatMap((row) => taxNames(row.data.tax_category_names)))];
    const readTax = await this.taxReader(ctx.tx, storeId, ctx.snapshot.organization_id, sent);
    const out = new Set<number>();
    for (const row of heads) {
      const sku = keyValue(row.data.sku);
      const isLive = sku !== null && live.has(sku);
      const isReactivable = sku !== null && reactivable.has(sku);
      if (
        (movement === 'create' && isLive) ||
        (isLive && measureOf(row.data) !== null) ||
        (movement === 'update' && !isLive && !isReactivable) ||
        taxNames(row.data.tax_category_names).some((name) => readTax(name).error)
      ) {
        out.add(row.id);
      }
    }
    return out;
  }

  /**
   * Step 2: writes the page with the writer (no stock, no initial load) and
   * returns per row the items it wrote, with `before`/`after`/`after_hash`.
   */
  async applyPage(stagingRows: ImportStagingRow[], ctx: ApplyCtx): Promise<ProductsApplyRowResult[]> {
    const { tx, snapshot } = ctx;
    const storeId = snapshot.store_id;
    this.assertTenant(ctx);
    await this.assertReadCommitted(ctx);
    const movement = await this.tableMovement(tx, ctx, stagingRows);
    const results = new Map<number, ProductsApplyRowResult>();
    const loadable: ImportStagingRow[] = [];
    for (const row of stagingRows) {
      const rowId = BigInt(row.id);
      if (row.action === 'skip' || row.status === 'excluded') {
        results.set(row.id, { row_id: rowId, status: 'skipped' });
      } else if (row.action === 'error' || row.status === 'error') {
        results.set(row.id, { row_id: rowId, status: 'error', error: { code: 'invalid_row', message: 'La fila tiene errores; corrígela en Revisar' } });
      } else if (!movement) {
        results.set(row.id, { row_id: rowId, status: 'error', error: { code: 'movement_required', message: 'La tabla no tiene un movimiento de productos válido (crear, actualizar, crear y actualizar o precios)' } });
      } else {
        loadable.push(row);
      }
    }

    if (loadable.length > 0 && movement) {
      const { groups, roles } = await this.pageTree(loadable, ctx);
      for (const row of loadable) {
        const role = roles.get(row.id);
        if (role?.kind === 'orphan') {
          results.set(row.id, { row_id: BigInt(row.id), status: 'error', error: { code: 'orphan_variant', field: 'parent_sku', message: 'La variante no tiene su producto en el archivo ni en la tienda; nunca se inventa el padre.' } });
        }
      }
      const rowById = new Map(loadable.map((row) => [row.id, row]));
      // A variant without a SKU would be created with no item, no stock and
      // no notice: its row is an error and the rest of the product loads.
      const complete = groups.flatMap((group) => {
        const missing = new Set(group.variant_row_ids.filter((_, i) => !group.node.variants[i].sku));
        if (missing.size === 0) return [group];
        for (const id of missing.has(group.head_row_id) ? group.row_ids : missing) {
          const { code, field, message } = VARIANT_KEY_REQUIRED;
          results.set(id, { row_id: BigInt(id), status: 'error', group_key: group.group_key, error: { code, field, message } });
        }
        return onlyRows(group, new Set(group.row_ids.filter((id) => !results.has(id)))) ?? [];
      });
      const written = await this.writeGroups(
        complete.filter((g) => g.row_ids.every((id) => !results.has(id))),
        rowById,
        movement,
        ctx,
      );
      for (const [rowId, result] of written) results.set(rowId, result);
    }
    return stagingRows.map(
      (row) =>
        results.get(row.id) ?? {
          row_id: BigInt(row.id),
          status: 'error',
          error: { code: 'not_in_group', message: 'La fila no quedó en ningún producto del archivo.' },
        },
    );
  }

  /**
   * Products and variants an interrupted page left (§13.4), answered like
   * {@link applyPage}: the item of the product and of each variant, and the
   * SKU that receives the «Cantidad», which was not loaded. Variants added to
   * a product an earlier page of the run created have no product of their
   * own: they are looked for in that one.
   */
  async adoptCreated({ matched, unmatched, createdByPage }: InterruptedRows, ctx: ApplyCtx): Promise<AdoptedRows> {
    const out: AdoptedRows = new Map();
    this.assertTenant(ctx);
    const storeId = ctx.snapshot.store_id;
    const loadable = [...matched.map(({ row }) => row), ...unmatched];
    if (loadable.length === 0) return out;
    const recordOf = new Map(matched.map(({ row, record_id }) => [row.id, record_id]));
    const rowById = new Map<number, ImportStagingRow>(loadable.map((row) => [row.id, row]));
    const { groups } = await this.pageTree(loadable, ctx);
    const owned = groups.flatMap((group) => {
      const productId = recordOf.get(group.head_row_id) ?? group.node.store_parent_id;
      return productId ? [{ group, productId }] : [];
    });
    const variants = await readVariants(ctx.tx, storeId, { productIds: [...new Set(owned.map((o) => o.productId))] });
    const fresh = await createdByPage('product_variants', [...variants.keys()]);
    const heads = await readProducts(ctx.tx, storeId, owned.filter(({ group }) => !group.node.store_parent_id).map((o) => o.productId));
    const costs = await readCosts(ctx.tx, storeId, owned.map((o) => o.productId));
    for (const { group, productId } of owned) {
      const added = group.node.store_parent_id !== undefined;
      // The interrupted page took its unit of sale with it.
      if (!added) await this.saveSaleUnit(ctx.tx, productId, group, rowById);
      const stored = new Map([...variants].filter(([, v]) => v.product_id === productId).map(([id, v]) => [keyValue(v.sku), id]));
      const idsOf = (list: readonly { sku?: unknown }[]) => list.flatMap((v) => (keyValue(v.sku) ? [stored.get(keyValue(v.sku))] : []));
      const variantWhole = (sent: ParsedVariantItem): boolean => {
        const id = stored.get(keyValue(sent.sku));
        return savedVariant(id === undefined ? undefined : variants.get(id), sent, id === undefined ? null : costs.variants.get(id));
      };
      const results = await this.groupResults(
        group,
        productId,
        added ? productId : null,
        rowById,
        new Map(),
        new Map(added ? [...variants].filter(([id]) => !fresh.has(id)) : []),
        'create',
        ctx,
      );
      if (!added) {
        const all = idsOf(group.node.variants);
        const complete =
          all.every((id) => id !== undefined && fresh.has(id)) &&
          new Set(all).size === stored.size &&
          group.node.variants.every(variantWhole) &&
          (await this.productWhole(group, rowById.get(group.head_row_id) as ImportStagingRow, heads.get(productId), costs.products.get(productId), ctx)).whole;
        for (const id of group.row_ids) out.set(id, complete ? (results.get(id) ?? null) : null);
        continue;
      }
      for (const id of group.row_ids) {
        const own = idsOf(variantsOfRow(group, id));
        // Not written yet: the writer adds it to the product.
        if (own.every((variant) => variant === undefined)) continue;
        const complete = own.every((variant) => variant !== undefined && fresh.has(variant)) && variantsOfRow(group, id).every(variantWhole);
        out.set(id, complete ? (results.get(id) ?? null) : null);
      }
    }
    return out;
  }

  /**
   * Products of the store an interrupted page changed (u6-34), answered like
   * {@link applyPage} with what they said before it. The cost is left out: the
   * writer keeps the one of a product the store has.
   */
  async adoptUpdated(updated: InterruptedUpdates, originals: ImportOriginals, ctx: ApplyCtx): Promise<AdoptedRows> {
    const out: AdoptedRows = new Map();
    if (updated.length === 0) return out;
    this.assertTenant(ctx);
    const storeId = ctx.snapshot.store_id;
    const recordOf = new Map(updated.map(({ row, record_id }) => [row.id, record_id]));
    const rowById = new Map<number, ImportStagingRow>(updated.map(({ row }) => [row.id, row]));
    const productIds = [...new Set(recordOf.values())];
    const movement = await this.tableMovement(ctx.tx, ctx, [...rowById.values()]);
    const products = await readProducts(ctx.tx, storeId, productIds);
    const variants = await readVariants(ctx.tx, storeId, { productIds });
    const before = {
      products: new Map(Object.entries(originals.products ?? {}).map(([id, values]) => [Number(id), values])),
      variants: new Map(
        Object.entries(originals[PROBE_VARIANT_ENTITY] ?? {}).map(([id, values]) => [Number(id), values as Record<string, unknown> & { product_id: number }]),
      ),
    };
    const variantsOf = (from: ReadonlyMap<number, Record<string, unknown> & { product_id: number }>, id: number) =>
      Object.fromEntries([...from].filter(([, variant]) => variant.product_id === id));
    const { groups } = await this.pageTree([...rowById.values()], ctx);
    for (const group of groups) {
      const productId = recordOf.get(group.head_row_id) as number;
      const [was, saved] = [before.products.get(productId), products.get(productId)];
      const answer = (of: (rowId: number) => ProductsApplyRowResult | null) => group.row_ids.forEach((id) => out.set(id, of(id)));
      if (!was || !saved || !movement || group.row_ids.some((id) => recordOf.get(id) !== productId)) {
        answer(() => null);
        continue;
      }
      const stored = variantsOf(variants, productId);
      const bySku = new Map(Object.values(stored).map((variant) => [keyValue(variant.sku), variant]));
      const head = rowById.get(group.head_row_id) as ImportStagingRow;
      const variantsWhole = group.node.variants.every((sent) => savedVariant(bySku.get(keyValue(sent.sku)), sent, null));
      const { whole, tax_kept } =
        variantsWhole && group.node.store_parent_id === undefined
          ? await this.productWhole(group, head, saved, null, ctx, movement, was)
          : { whole: variantsWhole, tax_kept: false };
      const untouched = hashOf({ product: was, variants: variantsOf(before.variants, productId) }) === hashOf({ product: saved, variants: stored });
      // The tax was all it changed, and «Revisar» did not say it would stay: the
      // page was cut before writing it, and nobody can say it was for lack of a
      // permission. No answer: the row was not loaded.
      if (whole && tax_kept && untouched && !saysTaxNotApproved(head.issues)) continue;
      if (whole) {
        const results = await this.groupResults(group, productId, productId, rowById, before.products, before.variants, movement, ctx);
        // The same notice as the page nobody cut, and only when «Revisar» had not said it.
        const notices = tax_kept && !saysTaxNotApproved(head.issues) ? { notices: [TAX_NOT_APPROVED] } : {};
        answer((id) => {
          const result = results.get(id);
          if (!result) return null;
          return id === head.id ? { ...(tax_kept ? onlyTaxStayed(result, head) : result), ...notices } : result;
        });
      } else if (!untouched) {
        answer(() => null);
      }
    }
    // A row of no product cannot be told apart.
    const grouped = new Set(groups.flatMap((group) => group.row_ids));
    for (const id of rowById.keys()) if (!grouped.has(id)) out.set(id, null);
    return out;
  }

  /**
   * The product has everything the writer was given for it. It is compared
   * with the payload, never with the cells: the writer finds a category by its
   * slug and a tax without its «%», keeps each one once, takes a weight of 0 as
   * none, and a service has neither weight nor stock. `tax_kept`: the file
   * brought another tax and the product still has its own.
   */
  private async productWhole(
    group: ProductsPreviewGroup,
    head: ImportStagingRow,
    saved: Record<string, unknown> | undefined,
    cost: unknown,
    ctx: ApplyCtx,
    movement: MovementKind = 'create',
    /** The product as the page found it, when it changes one of the store. */
    existing?: Record<string, unknown>,
  ): Promise<{ whole: boolean; tax_kept: boolean }> {
    const { payload, tax_kept: kept } = await this.payloadOf(group, head, movement, existing, ctx);
    if (!saved || !payload) return { whole: false, tax_kept: false };
    const type = parseProductTypeCell(payload.product_type);
    const service = saved.product_type === 'service';
    const sameIds = (ids: unknown, sent: unknown): boolean =>
      sent === undefined || [...(ids as number[])].sort((a, b) => a - b).join() === [...(sent as number[])].sort((a, b) => a - b).join();
    // Who closes the import does not know what the person could approve: the
    // taxes of a product of the store are the ones of the file or its own, and
    // «Excluido de IVA» goes with them. Anything else is a change of somebody.
    const sent = (payload.tax_category_ids as number[] | undefined) ?? kept;
    const taxes = existing && sent ? await ctx.tx.tax_categories.findMany({ where: { id: { in: sent } }, select: { id: true, tax_type: true } }) : [];
    const own = (from: Record<string, unknown>): number[] => (from[TAX_LIST_KEY] as { tax_category_id: number }[]).map((t) => t.tax_category_id);
    const asSent = !!sent && sameIds(own(saved), sent) && (saved.iva_excluded === true) === (existing?.iva_excluded === true && !bringsIva(taxes));
    const asBefore = !!existing && sameIds(own(saved), own(existing)) && saved.iva_excluded === existing.iva_excluded;
    const taxesWhole = existing ? asSent || asBefore : sent ? asSent : saved.iva_excluded !== true;
    const whole =
      taxesWhole &&
      savedText(saved.sku, payload.sku) &&
      savedText(saved.name, payload.name) &&
      savedText(saved.barcode, payload.barcode) &&
      savedText(saved.description, payload.description) &&
      savedNumber(saved.base_price, payload.base_price) &&
      savedNumber(saved.sale_price, payload.sale_price) &&
      savedCost(cost, payload.cost_price) &&
      (payload.is_on_sale === undefined || saved.is_on_sale === payload.is_on_sale) &&
      (!type || saved.product_type === type) &&
      (service || payload.track_inventory === undefined || saved.track_inventory === payload.track_inventory) &&
      (service || !payload.weight || savedNumber(saved.weight, payload.weight)) &&
      (payload.brand_id === undefined || saved.brand_id === payload.brand_id) &&
      sameIds(saved[CATEGORY_LIST_KEY], payload.category_ids);
    return { whole, tax_kept: whole && !!sent && !asSent };
  }

  /**
   * Step 3: one row of the u3-05 stock target per applied row with a
   * «Cantidad» (the product, or the variant of the row). The runner emits
   * them after the products, same `group_key`, with the movement chosen in
   * the `column_movement` card. The quantity goes to the row's variant, or
   * to the product when it has no variants; a pattern B row (several variants
   * from one cell) has no single owner and the writer never spreads it: not
   * emitted.
   */
  stockRows(stagingRows: ImportStagingRow[], results: ProductsApplyRowResult[]): ProductsStockRow[] {
    const byRow = new Map(results.map((r) => [Number(r.row_id), r]));
    const out: ProductsStockRow[] = [];
    for (const row of stagingRows) {
      const result = byRow.get(row.id);
      if (!result || (result.status !== 'created' && result.status !== 'updated')) continue;
      const data = measuredData(row.data);
      const quantity = this.parsers.parseInteger(data.stock_quantity);
      const chosen = isChosenRow(row);
      const shown = chosen ? shownChanges(row.raw) : null;
      if (shown?.stock) {
        // The product the store already had is counted, as the preview showed it.
        const { sku, quantity: counted } = shownCountRow(row, { sku: text(result.stock_sku) ?? shown.stock.sku, after: shown.stock.after }).data as { sku: string; quantity: number };
        out.push({ row_id: row.id, row_ref: row.row_ref, group_key: result.group_key ?? row.group_key ?? row.row_ref, movement: IMPORT_CHOSEN_STOCK_MOVEMENT, data: { sku, quantity: counted } });
        continue;
      }
      // Of a chosen row only what it adds or brings back takes initial stock.
      if (chosen && !shown?.creates?.some((owner) => owner.quantity)) continue;
      // A 0 on a record the row created loads nothing (u3-05 rejects an
      // initial stock ≤ 0); on an existing one it may be a count to 0.
      if (quantity === null || (quantity === 0 && (result.status === 'created' || result.reactivated))) continue;
      const sku = text(result.stock_sku);
      if (!sku) continue;
      const unitCost = this.parsers.parseMoney(data.cost_price);
      out.push({
        row_id: row.id,
        row_ref: row.row_ref,
        group_key: result.group_key ?? row.row_ref,
        data: { sku, quantity, ...(unitCost !== null ? { unit_cost: unitCost } : {}) },
      });
    }
    return out;
  }

  // ── Capture (contract) ─────────────────────────────────────────────────────

  /** Tracked columns and lists of `ids` (products), inside `ctx.tx` with the store explicit. */
  async snapshotBefore(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.captureProducts(ids, fields, ctx);
  }

  async captureAfter(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    return this.captureProducts(ids, fields, ctx);
  }

  private async captureProducts(ids: number[], fields: string[], ctx: ApplyCtx): Promise<Record<number, object>> {
    const keys = this.trackedKeys(fields);
    const found = await readProducts(ctx.tx, ctx.snapshot.store_id, ids);
    const out: Record<number, object> = {};
    for (const [id, values] of found) out[id] = pick(values, keys);
    return out;
  }

  /** Staging fields (or columns) → tracked keys of a product. */
  private trackedKeys(fields: readonly string[]): string[] {
    const keys = new Set<string>();
    for (const field of fields) {
      if (field === 'category_names' || field === CATEGORY_LIST_KEY) keys.add(CATEGORY_LIST_KEY);
      else if (field === 'tax_category_names' || field === TAX_LIST_KEY) for (const key of [TAX_LIST_KEY, 'iva_excluded']) keys.add(key);
      else {
        const column = PRODUCT_FIELD_COLUMN[field] ?? field;
        if ((PRODUCT_TRACKED_COLUMNS as readonly string[]).includes(column)) keys.add(column);
      }
    }
    return [...keys];
  }

  // ── Undo (§9.3) ────────────────────────────────────────────────────────────

  async laterActivity(items: ImportRunItem[], ctx: RevertCtx): Promise<LaterActivity[]> {
    return (await this.assess(items, ctx, false)).blocks;
  }

  async revert(items: ImportRunItem[], _effects: ImportRunEffect[], ctx: RevertCtx): Promise<ProductsRevertOutcome[]> {
    const { probe, blocks, facts } = await this.assess(items, ctx, true);
    const blockOf = new Map(blocks.map((b) => [b.item_id, b]));
    const outcomes: ProductsRevertOutcome[] = [];
    // Reverse order: variants and updates before the records they hang from.
    for (const item of [...items].sort((a, b) => b.id - a.id)) {
      if (item.revert_status === 'reverted') {
        outcomes.push({ item_id: item.id, status: 'reverted', reason: 'already_reverted', message_key: 'import_revert.already_reverted' });
        continue;
      }
      const block = blockOf.get(item.id);
      if (block || !probe) {
        outcomes.push(this.blockedOutcome(item, block, facts));
        continue;
      }
      outcomes.push(await this.revertOne(item, ctx, facts, probe.run.store_id, probe.run.public_id));
    }
    const byId = new Map(outcomes.map((o) => [o.item_id, o]));
    return items.map((item) => byId.get(item.id) as ProductsRevertOutcome);
  }

  /** Facts of the items read once per call (ids only). */
  private async loadFacts(items: ImportRunItem[], ctx: RevertCtx, storeId: number, runId: number): Promise<RevertFacts> {
    const variantIds = items.filter((i) => i.entity === PROBE_VARIANT_ENTITY && i.entity_id !== null).map((i) => i.entity_id as number);
    const variants = await readVariants(ctx.tx, storeId, { ids: variantIds });
    const parentIds = [...new Set([...variants.values()].map((v) => v.product_id))];
    const createdParents = new Set<number>();
    if (parentIds.length > 0) {
      const found = await rows<{ entity_id: number }>(
        ctx.tx,
        importScopedSql`SELECT DISTINCT i."entity_id"::int AS entity_id FROM "import_run_items" i
          WHERE ${tenantSql({ store_id: storeId }, 'i')} AND i."run_id" = ${runId}
            AND i."entity" = 'products'
            AND (i."action" = 'created'
              OR (i."action" = 'updated' AND i."before" ->> 'state' = 'archived' AND i."after" ->> 'state' = 'active'))
            AND i."entity_id" = ANY(${parentIds}::int[])`,
      );
      for (const r of found) createdParents.add(Number(r.entity_id));
    }
    // «XL quedó en 0» only when it is true: every stock effect of the run on
    // the variant was compensated (u3-05 undid it: `compensated_by_ref_id`
    // or its item `reverted`) and the variant has no stock left.
    const zeroed = new Set<number>();
    if (variantIds.length > 0) {
      const found = await rows<{ variant_id: number }>(
        ctx.tx,
        importScopedSql`SELECT f."variant_id"::int AS variant_id FROM "import_run_effects" f
          JOIN "import_run_items" si ON si."id" = f."item_id" AND ${tenantSql({ store_id: storeId }, 'si')}
          WHERE ${tenantSql({ store_id: storeId }, 'f')} AND f."run_id" = ${runId}
            AND f."kind" = ANY(${STOCK_EFFECT_KINDS}::text[])
            AND f."variant_id" = ANY(${variantIds}::int[])
          GROUP BY f."variant_id"
          HAVING bool_and(f."compensated_by_ref_id" IS NOT NULL OR si."revert_status" = 'reverted')
            AND (SELECT coalesce(sum(sl."quantity_on_hand"), 0) FROM "stock_levels" sl
              WHERE sl."product_variant_id" = f."variant_id") = 0`,
      );
      for (const r of found) zeroed.add(Number(r.variant_id));
    }
    return { variants, createdParents, zeroed };
  }

  private async assess(
    items: ImportRunItem[],
    ctx: RevertCtx,
    /** Right before writing: nothing of the run is still to be undone apart from `items`. */
    undoing: boolean,
  ): Promise<{ probe: PosteriorActivityProbe | null; blocks: LaterActivity[]; facts: RevertFacts }> {
    const empty: RevertFacts = { variants: new Map(), createdParents: new Set(), zeroed: new Set() };
    const probe = await PosteriorActivityProbe.open(items, ctx);
    if (!probe) {
      return { probe, blocks: items.map((item) => ({ item_id: item.id, reason: 'not_found' as const })), facts: empty };
    }
    const storeId = probe.run.store_id;
    const probed = probe.probed(items);
    const facts = await this.loadFacts(probed, ctx, storeId, probe.run.run_id);
    const of = (entity: string, action?: string) =>
      probed.filter((i) => i.entity === entity && (action === undefined || i.action === action) && i.entity_id !== null);
    const unknown = probed
      .filter(
        (i) =>
          !['products', 'categories', 'brands', PROBE_VARIANT_ENTITY].includes(i.entity) ||
          (i.action !== 'created' && i.action !== 'updated') ||
          i.entity_id === null,
      )
      .map((i) => ({ item_id: i.id, reason: 'not_found' as const }));

    const variants = of(PROBE_VARIANT_ENTITY);
    const variantGone = variants
      .filter((i) => !facts.variants.has(i.entity_id as number))
      .map((i) => ({ item_id: i.id, reason: 'not_found' as const }));
    const createdVariants = variants.filter((i) => i.action === 'created' && facts.variants.has(i.entity_id as number));
    const inCreatedTree = createdVariants.filter((i) => facts.createdParents.has(facts.variants.get(i.entity_id as number)!.product_id));
    const onForeign = createdVariants.filter((i) => !facts.createdParents.has(facts.variants.get(i.entity_id as number)!.product_id));
    const targets = (list: ImportRunItem[]) => list.map((i) => ({ item_id: i.id, variant_id: i.entity_id as number }));

    const found = mergeLaterActivity(
      probe.outOfRun(items),
      unknown,
      probe.windowExpired(items),
      await probe.notFound(of('products'), PRODUCTS_ENTITY_TABLE),
      await probe.notFound(of('categories'), CATEGORIES_ENTITY_TABLE),
      await probe.notFound(of('brands'), BRANDS_ENTITY_TABLE),
      variantGone,
      await usedInOtherStore(probe, of('products', 'created'), { entity_table: PRODUCTS_ENTITY_TABLE, dependents: PRODUCT_DEPENDENTS }),
      await usedInOtherStore(probe, asCreated(of('products', 'updated')), { entity_table: PRODUCTS_ENTITY_TABLE, dependents: REACTIVATED_PRODUCT_DEPENDENTS }),
      // Variant on a foreign product: any row outside the run, its own stock included (§5.3.1 rule 1-2).
      await probe.variantReferences(targets(onForeign)),
      // Variant of a product the run created: falls with the tree; only foreign uses block.
      await probe.variantReferences(targets(inCreatedTree), CREATED_TREE_VARIANT_REFERENCES),
      await probe.createdDependents(inCreatedTree, { entity_table: PRODUCT_VARIANT_ENTITY_TABLE, dependents: CREATED_TREE_VARIANT_MOVEMENTS }),
      await probe.createdDependents(of('products', 'created'), { entity_table: PRODUCTS_ENTITY_TABLE, dependents: PRODUCT_DEPENDENTS }),
      await probe.createdDependents(of('categories', 'created'), { entity_table: CATEGORIES_ENTITY_TABLE, dependents: CATEGORY_DEPENDENTS }),
      await probe.createdDependents(of('brands', 'created'), { entity_table: BRANDS_ENTITY_TABLE, dependents: BRAND_DEPENDENTS }),
      // Reactivated records are archived again by the undo: probed like created ones (D2).
      await probe.createdDependents(asCreated(of('products', 'updated')), { entity_table: PRODUCTS_ENTITY_TABLE, dependents: REACTIVATED_PRODUCT_DEPENDENTS }),
      await probe.createdDependents(asCreated(of('categories', 'updated')), { entity_table: CATEGORIES_ENTITY_TABLE, dependents: REACTIVATED_CATEGORY_DEPENDENTS }),
      await probe.createdDependents(asCreated(of('brands', 'updated')), { entity_table: BRANDS_ENTITY_TABLE, dependents: BRAND_DEPENDENTS }),
      await this.changedAfterImport(probed, ctx, storeId, facts),
      this.taxBlocks(probed, facts),
    );
    const held = new Set(found.map((b) => b.item_id));
    const blocks = mergeLaterActivity(
      found,
      await takenKeys(ctx, probed, held, await this.returnedKeys(probed.filter((i) => !held.has(i.id)), ctx, storeId, facts), undoing),
    );
    // A run product that stays alive in this same pass keeps the categories
    // and the brand the run created for it: the probe only sees blocks the
    // engine already persisted, so the ones of this pass are added here.
    const refBlocks = await this.referencesOfBlockedProducts(probed, blocks, ctx, storeId);
    // A variant of a run product (created or reactivated) falls with its
    // parent: if the parent stays, the variant stays with the same reason
    // (never «reverted with its parent» under a live parent).
    const parentBlock = new Map<number, LaterActivity>();
    for (const item of of('products')) {
      const block = blocks.find((b) => b.item_id === item.id && b.reason !== 'not_found');
      if (block) parentBlock.set(item.entity_id as number, block);
    }
    const treeBlocks: LaterActivity[] = [];
    for (const item of inCreatedTree) {
      const block = parentBlock.get(facts.variants.get(item.entity_id as number)!.product_id);
      if (block) treeBlocks.push({ item_id: item.id, reason: block.reason, ...(block.ref ? { ref: block.ref } : {}), ...(block.message_key ? { message_key: block.message_key } : {}) });
    }
    return { probe, blocks: mergeLaterActivity(blocks, refBlocks, treeBlocks), facts };
  }

  /**
   * Giving back a tax also needs whoever approves it (T37.5). Without the
   * permission the whole product stays, with its variants; the engine keeps
   * the stock the run loaded on it.
   */
  private taxBlocks(items: ImportRunItem[], facts: RevertFacts): LaterActivity[] {
    if (canApproveTaxesInContext()) return [];
    const changed = items.filter((item) => item.entity === 'products' && givesBackTax(item));
    const kept = new Set(changed.map((item) => item.entity_id));
    const variants = items.filter((item) => item.entity === PROBE_VARIANT_ENTITY && kept.has(facts.variants.get(item.entity_id as number)?.product_id ?? null));
    return [...changed, ...variants].map((item) => ({ item_id: item.id, reason: 'tax_not_approved' as const }));
  }

  /**
   * Category and brand items of this call whose record a product item of
   * this call (blocked, so it stays alive) uses: `used_downstream`, never
   * archived under a live product.
   */
  private async referencesOfBlockedProducts(
    items: ImportRunItem[],
    blocks: LaterActivity[],
    ctx: RevertCtx,
    storeId: number,
  ): Promise<LaterActivity[]> {
    const blocked = new Set(blocks.filter((b) => b.reason !== 'not_found').map((b) => b.item_id));
    const liveProducts = [
      ...new Set(
        items.filter((i) => i.entity === 'products' && i.entity_id !== null && blocked.has(i.id)).map((i) => i.entity_id as number),
      ),
    ];
    const refs = items.filter(
      (i) => (i.entity === 'categories' || i.entity === 'brands') && i.entity_id !== null && !blocked.has(i.id),
    );
    if (liveProducts.length === 0 || refs.length === 0) return [];
    const store: ImportTenantScope = { store_id: storeId };
    const usedCategories = new Map<number, number>();
    const usedBrands = new Map<number, number>();
    for (const r of await rows<{ category_id: number; product_id: number }>(
      ctx.tx,
      importScopedSql`SELECT pc."category_id"::int AS category_id, pc."product_id"::int AS product_id
        FROM "product_categories" pc JOIN "products" p ON p."id" = pc."product_id" AND ${tenantSql(store, 'p')}
        WHERE pc."product_id" = ANY(${liveProducts}::int[])`,
    )) {
      if (!usedCategories.has(Number(r.category_id))) usedCategories.set(Number(r.category_id), Number(r.product_id));
    }
    for (const r of await rows<{ brand_id: number; product_id: number }>(
      ctx.tx,
      importScopedSql`SELECT p."brand_id"::int AS brand_id, p."id"::int AS product_id FROM "products" p
        WHERE ${tenantSql(store, 'p')} AND p."id" = ANY(${liveProducts}::int[]) AND p."brand_id" IS NOT NULL`,
    )) {
      if (!usedBrands.has(Number(r.brand_id))) usedBrands.set(Number(r.brand_id), Number(r.product_id));
    }
    const out: LaterActivity[] = [];
    for (const item of refs) {
      const productId = (item.entity === 'categories' ? usedCategories : usedBrands).get(item.entity_id as number);
      if (productId !== undefined) {
        out.push({ item_id: item.id, reason: 'used_downstream', ref: { ref_table: 'products', ref_id: productId } });
      }
    }
    return out;
  }

  /**
   * C9: the values the run wrote (columns and, for products, the category and
   * tax lists) must still hash to `after_hash`; otherwise
   * `changed_after_import`. A variant the run added that got an image after
   * the import also counts (the import never sets one).
   */
  private async changedAfterImport(
    items: ImportRunItem[],
    ctx: RevertCtx,
    storeId: number,
    facts: RevertFacts,
  ): Promise<LaterActivity[]> {
    const found: LaterActivity[] = [];
    const products = items.filter((i) => i.entity === 'products' && i.entity_id !== null);
    const current = await readProducts(ctx.tx, storeId, products.map((i) => i.entity_id as number), true);
    const refs = items.filter((i) => (i.entity === 'categories' || i.entity === 'brands') && i.entity_id !== null);
    const refState = new Map<string, Record<string, unknown>>();
    for (const entity of ['categories', 'brands'] as const) {
      const ids = refs.filter((i) => i.entity === entity).map((i) => i.entity_id as number);
      if (ids.length === 0) continue;
      const delegate = (entity === 'categories' ? ctx.tx.categories : ctx.tx.brands) as unknown as {
        findMany(args: unknown): Promise<{ id: number; name: string; state: string }[]>;
      };
      for (const r of await delegate.findMany({ where: { id: { in: ids }, store_id: storeId }, select: { id: true, name: true, state: true } })) {
        refState.set(`${entity}:${r.id}`, { name: r.name, state: r.state });
      }
    }
    for (const item of items) {
      if (item.entity_id === null) continue;
      let values: Record<string, unknown> | undefined;
      if (item.entity === 'products') values = current.get(item.entity_id);
      else if (item.entity === PROBE_VARIANT_ENTITY) values = facts.variants.get(item.entity_id);
      else if (item.entity === 'categories' || item.entity === 'brands') values = refState.get(`${item.entity}:${item.entity_id}`);
      else continue;
      if (!values) continue; // not_found comes from the ownership probe
      if (item.entity === PROBE_VARIANT_ENTITY && item.action === 'created' && values.image_id !== null && values.image_id !== undefined) {
        found.push({ item_id: item.id, reason: 'changed_after_import' });
        continue;
      }
      const keys = Object.keys(item.after ?? {});
      if (!item.after_hash || keys.length === 0 || hashOf(pick(values, keys)) !== item.after_hash) {
        found.push({ item_id: item.id, reason: 'changed_after_import' });
      }
    }
    return found;
  }

  /** SKU and barcode the products and variants had before, with who has them today in the store. */
  private async returnedKeys(items: ImportRunItem[], ctx: RevertCtx, storeId: number, facts: RevertFacts): Promise<ImportReturnedKey[]> {
    const parentOf = (item: ImportRunItem) =>
      item.entity === PROBE_VARIANT_ENTITY ? facts.variants.get(item.entity_id as number)?.product_id : (item.entity_id ?? undefined);
    const asked = (['sku', 'barcode'] as const).flatMap((field) =>
      items
        .filter((i) => (i.entity === 'products' || i.entity === PROBE_VARIANT_ENTITY) && givesBack(i, field))
        // The variants of a product that goes back to the archive go with it.
        .filter((i) => i.entity === 'products' || !facts.createdParents.has(parentOf(i) as number))
        .map((item) => ({ item, field, key: textKey(item.before?.[field]) as string })),
    );
    if (asked.length === 0) return [];
    const store: ImportTenantScope = { store_id: storeId };
    const keysOf = (field: string) => [...new Set(asked.filter((a) => a.field === field).map((a) => a.key))];
    const [skus, barcodes] = [keysOf('sku'), keysOf('barcode')];
    const found = await rows<{ product_id: number; variant_id: number | null; sku: string | null; barcode: string | null }>(
      ctx.tx,
      importScopedSql`SELECT p."id"::int AS product_id, NULL::int AS variant_id, p."sku", p."barcode" FROM "products" p
          WHERE ${tenantSql(store, 'p')} AND p."state"::text <> 'archived'
            AND (lower(btrim(p."sku")) = ANY(${skus}::text[]) OR lower(btrim(p."barcode")) = ANY(${barcodes}::text[]))
        UNION ALL
        SELECT p."id"::int, v."id"::int, v."sku", v."barcode" FROM "product_variants" v JOIN "products" p ON p."id" = v."product_id"
          WHERE ${tenantSql(store, 'p')} AND p."state"::text <> 'archived'
            AND (lower(btrim(v."sku")) = ANY(${skus}::text[]) OR lower(btrim(v."barcode")) = ANY(${barcodes}::text[]))`,
    );
    return asked.map(({ item, field, key }) => ({
      item,
      field,
      owners: found
        .filter((o) => textKey(o[field]) === key)
        // Its own record; a product and its variants may share a code, two variants may not.
        .filter((o) =>
          o.product_id !== parentOf(item) || (item.entity === PROBE_VARIANT_ENTITY && o.variant_id !== null && o.variant_id !== item.entity_id),
        )
        .map((o) => ({
          ...(o.variant_id === null
            ? { entity: 'products', id: o.product_id }
            : { entity: PROBE_VARIANT_ENTITY, id: o.variant_id, parent: { entity: 'products', id: o.product_id } }),
          ref: { ref_table: 'products', ref_id: o.product_id },
        })),
    }));
  }

  private blockedOutcome(item: ImportRunItem, block: LaterActivity | undefined, facts: RevertFacts): ProductsRevertOutcome {
    const reason = block?.reason ?? 'not_found';
    if (reason === 'not_found') {
      return { item_id: item.id, status: 'not_applicable', reason, message_key: 'import_revert.not_found' };
    }
    const variant = item.entity === PROBE_VARIANT_ENTITY && item.entity_id !== null ? facts.variants.get(item.entity_id) : undefined;
    const zeroed =
      reason === 'used_downstream' &&
      variant !== undefined &&
      item.action === 'created' &&
      !facts.createdParents.has(variant.product_id) &&
      facts.zeroed.has(item.entity_id as number);
    if (zeroed) {
      return {
        item_id: item.id,
        status: 'blocked',
        reason,
        ...(block?.ref ? { ref: block.ref } : {}),
        message_key: PRODUCTS_REVERT_MESSAGE_KEYS.variant_zeroed,
        message: variantZeroedMessage(variantLabel(variant)),
      };
    }
    return {
      item_id: item.id,
      status: 'blocked',
      reason,
      ...(block?.ref ? { ref: block.ref } : {}),
      message_key:
        block?.message_key === USED_IN_OTHER_STORE_KEY
          ? USED_IN_OTHER_STORE_KEY
          : reason === 'changed_after_import'
          ? PRODUCTS_REVERT_MESSAGE_KEYS.changed_after_import
          : variant && reason !== 'key_taken' && reason !== 'tax_not_approved'
            ? PRODUCTS_REVERT_MESSAGE_KEYS.variant_used
            : `import_revert.${reason}`,
    };
  }

  private async revertOne(item: ImportRunItem, ctx: RevertCtx, facts: RevertFacts, storeId: number, runPublicId: string): Promise<ProductsRevertOutcome> {
    const id = item.entity_id as number;
    const store: ImportTenantScope = { store_id: storeId };
    const done = (key: string, extra: Partial<ProductsRevertOutcome> = {}): ProductsRevertOutcome => ({
      item_id: item.id,
      status: 'reverted',
      message_key: key,
      ...extra,
    });

    if (item.entity === PROBE_VARIANT_ENTITY) {
      const variant = facts.variants.get(id);
      if (!variant) return { item_id: item.id, status: 'not_applicable', reason: 'not_found', message_key: 'import_revert.not_found' };
      if (item.action === 'updated') {
        await this.restoreVariant(ctx.tx, storeId, id, item.before ?? {});
        return done(PRODUCTS_REVERT_MESSAGE_KEYS.product_restored);
      }
      if (facts.createdParents.has(variant.product_id)) {
        // The parent is archived with its whole tree (§5.3.1, H22).
        return done(PRODUCTS_REVERT_MESSAGE_KEYS.variant_with_parent);
      }
      // §5.3.1 «Variante en producto ajeno» rule 3: no stock and no row anywhere.
      await cleanupVariantForeignKeys(ctx.tx, id);
      const deleted = await importScopedExecuteRaw(
        ctx.tx,
        importScopedSql`DELETE FROM "product_variants" v USING "products" p
          WHERE v."id" = ${id} AND p."id" = v."product_id" AND ${tenantSql(store, 'p')}`,
      );
      return deleted > 0
        ? done(PRODUCTS_REVERT_MESSAGE_KEYS.variant_deleted)
        : { item_id: item.id, status: 'not_applicable', reason: 'not_found', message_key: 'import_revert.not_found' };
    }

    if (item.entity === 'categories' || item.entity === 'brands') {
      const table = item.entity === 'categories' ? '"categories"' : '"brands"';
      const enumType = item.entity === 'categories' ? 'category_state_enum' : 'brand_state_enum';
      const state = item.action === 'created' ? 'archived' : String(item.before?.state ?? 'archived');
      await importScopedExecuteRaw(
        ctx.tx,
        importScopedSql`UPDATE ${Prisma.raw(table)} SET "state" = ${state}::${Prisma.raw(enumType)}
          WHERE "id" = ${id} AND ${tenantSql(store)}`,
      );
      return done(PRODUCTS_REVERT_MESSAGE_KEYS.reference_archived);
    }

    // products
    if (item.action === 'created') {
      await importScopedExecuteRaw(
        ctx.tx,
        importScopedSql`UPDATE "products" SET "state" = 'archived'::product_state_enum, "updated_at" = now()
          WHERE "id" = ${id} AND ${tenantSql(store)}`,
      );
      return done(PRODUCTS_REVERT_MESSAGE_KEYS.product_archived);
    }
    const taxNow = givesBackTax(item) ? await readProductTaxState(ctx.tx, storeId, id) : null;
    await this.restoreProduct(ctx.tx, storeId, id, item.before ?? {});
    const taxBack = taxNow ? await readProductTaxState(ctx.tx, storeId, id) : null;
    if (taxNow && taxBack) {
      await recordProductTaxChange(ctx.tx, { id, store_id: storeId, name: taxBack.name }, taxNow, taxBack, {
        via: 'revert',
        batch_id: ctx.revert_public_id,
        reverts_batch_id: runPublicId,
      });
    }
    return done(PRODUCTS_REVERT_MESSAGE_KEYS.product_restored);
  }

  /** Restores the columns and lists of `before` (the hash already matched). */
  private async restoreProduct(tx: Db, storeId: number, id: number, before: Record<string, unknown>): Promise<void> {
    const data: Record<string, unknown> = {};
    // The SKU is only of the items of a repeated product (u6-17).
    for (const column of ['sku', ...PRODUCT_TRACKED_COLUMNS]) {
      if (column in before) data[column] = before[column];
    }
    if (Object.keys(data).length > 0) {
      await tx.products.updateMany({ where: { id, store_id: storeId }, data: { ...data, updated_at: new Date() } as Prisma.productsUpdateManyMutationInput });
    }
    await saveUnits(tx, storeId, id, before);
    if (Array.isArray(before[CATEGORY_LIST_KEY])) {
      const ids = (before[CATEGORY_LIST_KEY] as unknown[]).map(Number);
      await tx.product_categories.deleteMany({ where: { product_id: id, products: { store_id: storeId }, category_id: { notIn: ids } } });
      if (ids.length > 0) {
        await tx.product_categories.createMany({ data: ids.map((category_id) => ({ product_id: id, category_id })), skipDuplicates: true });
      }
    }
    if (Array.isArray(before[TAX_LIST_KEY])) {
      const list = before[TAX_LIST_KEY] as { tax_category_id: number; is_inclusive: boolean }[];
      await tx.product_tax_assignments.deleteMany({ where: { product_id: id, products: { store_id: storeId } } });
      if (list.length > 0) {
        await tx.product_tax_assignments.createMany({
          data: list.map((t) => ({ product_id: id, tax_category_id: Number(t.tax_category_id), is_inclusive: Boolean(t.is_inclusive) })),
        });
      }
    }
  }

  private async restoreVariant(tx: Db, storeId: number, id: number, before: Record<string, unknown>): Promise<void> {
    const data: Record<string, unknown> = {};
    for (const column of VARIANT_TRACKED_COLUMNS) {
      if (!(column in before)) continue;
      const value = before[column];
      data[column] = column === 'attributes' && value === null ? Prisma.DbNull : value;
    }
    if (Object.keys(data).length === 0) return;
    await tx.product_variants.updateMany({
      where: { id, products: { store_id: storeId } },
      data: { ...data, updated_at: new Date() } as Prisma.product_variantsUpdateManyMutationInput,
    });
  }

  // ── Load internals ─────────────────────────────────────────────────────────

  /** The writer reads the tenant from the request context: it must be the run's. */
  private assertTenant(ctx: ApplyCtx): void {
    const context = RequestContextService.asyncLocalStorage.getStore();
    if (context?.store_id !== ctx.snapshot.store_id || context?.organization_id !== ctx.snapshot.organization_id) {
      throw new Error(`products import: request context store ${String(context?.store_id)} is not the run store ${ctx.snapshot.store_id}`);
    }
  }

  /** Movement of the page's table (`import_tables.movement`), or `null` when foreign. */
  private async tableMovement(tx: Db, ctx: ApplyCtx, stagingRows: ImportStagingRow[]): Promise<MovementKind | null> {
    const tableIds = [...new Set(stagingRows.map((r) => String(r.table_id)))];
    if (tableIds.length !== 1) return null;
    const store: ImportTenantScope = { store_id: ctx.snapshot.store_id };
    const [found] = await rows<{ movement: string | null }>(
      tx,
      importScopedSql`SELECT t."movement" FROM "import_tables" t
        JOIN "import_runs" r ON r."id" = t."run_id" AND ${tenantSql(store, 'r')}
        WHERE t."id"::text = ${tableIds[0]} AND r."public_id" = ${ctx.run_public_id}::uuid AND ${tenantSql(store, 't')}`,
    );
    const movement = found?.movement ?? null;
    return movement && (this.movements as readonly string[]).includes(movement) ? (movement as MovementKind) : null;
  }

  /**
   * The products `loadable` makes, with the shape {@link previewTree} gave
   * them over the whole table. The tree reads more than the rows it writes:
   * one `parent_sku` anywhere in the table changes how every row is grouped,
   * a name repeated in another group makes its size a variant, and a row with
   * an error still counts as a variant of its product. All of it is read from
   * the staging rows, so a resumed page builds the same tree.
   */
  private async pageTree(
    loadable: readonly ImportStagingRow[],
    ctx: ApplyCtx,
  ): Promise<{ groups: ProductsPreviewGroup[]; roles: Map<number, TreeRole>; whole: ProductsPreviewGroup[] }> {
    const storeId = ctx.snapshot.store_id;
    const ids = new Set(loadable.map((row) => row.id));
    const own: TableRow[] = loadable.map((row) => ({ id: row.id, row_number: row.row_number, row_ref: row.row_ref, data: row.data }));
    const keys = [...new Set(loadable.flatMap((row) => row.group_key ?? []))];
    // The table of the page, in its run and store, without what the preview left out.
    const store: ImportTenantScope = { store_id: storeId };
    const inTable = Prisma.sql`s."run_id" = (SELECT r."id" FROM "import_runs" r
          WHERE r."public_id" = ${ctx.run_public_id}::uuid AND ${tenantSql(store, 'r')})
        AND s."table_id" = ${BigInt(loadable[0].table_id)} AND s."excluded" = false
        AND s."status" <> 'excluded' AND (s."action" <> 'skip' OR s."matched_by" IS NOT NULL)`;
    const siblings =
      keys.length === 0
        ? []
        : (
            await rows<{ id: bigint | number; row_number: number; row_ref: string; data: Record<string, unknown> | null }>(
              ctx.tx,
              importScopedSql`SELECT s."id", s."row_number", s."row_ref", s."data" FROM "import_staging_rows" s
                WHERE ${tenantSql(store, 's')} AND ${inTable} AND s."status" = 'error' AND s."group_key" = ANY(${keys}::text[])`,
            )
          )
            .map((row) => ({ id: Number(row.id), row_number: Number(row.row_number), row_ref: row.row_ref, data: row.data ?? {} }))
            .filter((row) => !ids.has(row.id));
    const tableRows = [...own, ...siblings];
    // Only rows that look like variants are read differently.
    const [found] = tableRows.some((row) => hasVariantSignals(row.data))
      ? await rows<{ yes: boolean }>(
          ctx.tx,
          importScopedSql`SELECT EXISTS (SELECT 1 FROM "import_staging_rows" s
            WHERE ${tenantSql(store, 's')} AND ${inTable} AND coalesce(btrim(s."data" ->> 'parent_sku'), '') <> '') AS yes`,
        )
      : [];
    const has_parent_sku =
      found?.yes === true || (await splitTableFacts(() => ctx.tx, storeId, loadable[0].table_id, tableRows)).has_parent_sku === true;
    // With `parent_sku` in the table names group nothing.
    const repeated_names = has_parent_sku ? undefined : await this.namesRepeatedElsewhere(ctx.tx, store, inTable, tableRows);
    const tree = buildGroups(tableRows, await this.storeParentsIn(ctx.tx, storeId, tableRows), this.parsers, { has_parent_sku, repeated_names });
    return { roles: tree.roles, whole: tree.groups, groups: tree.groups.flatMap((group) => onlyRows(group, ids) ?? []) };
  }

  /**
   * Names (`headerKey`) of variant-looking rows that appear once in
   * `tableRows` and again in some other row of the table.
   */
  private async namesRepeatedElsewhere(
    tx: Db,
    store: ImportTenantScope,
    inTable: Prisma.Sql,
    tableRows: readonly TableRow[],
  ): Promise<Set<string>> {
    const nameOf = (row: TableRow): string => headerKey(toMapped(row.data).name ?? '');
    const counts = new Map<string, number>();
    for (const row of tableRows) counts.set(nameOf(row), (counts.get(nameOf(row)) ?? 0) + 1);
    const alone = new Set(tableRows.filter((row) => hasVariantSignals(row.data)).map(nameOf).filter((key) => key && counts.get(key) === 1));
    if (alone.size === 0) return new Set();
    // SQL narrows by the letters and digits alone; `headerKey` decides.
    const found = await rows<{ name: string; total: bigint | number }>(
      tx,
      importScopedSql`SELECT s."data" ->> 'name' AS name, count(*) AS total FROM "import_staging_rows" s
        WHERE ${tenantSql(store, 's')} AND ${inTable}
          AND regexp_replace(lower(normalize(s."data" ->> 'name', NFD)), '[^a-z0-9]', '', 'g')
            = ANY(${[...alone].map((key) => key.replace(/ /g, ''))}::text[])
        GROUP BY 1`,
    );
    const totals = new Map<string, number>();
    for (const { name, total } of found) totals.set(headerKey(name), (totals.get(headerKey(name)) ?? 0) + Number(total));
    return new Set([...alone].filter((key) => (totals.get(key) ?? 0) >= 2));
  }

  private async storeParentsIn(tx: Db, storeId: number, tableRows: TableRow[]): Promise<Map<string, StoreProductRef>> {
    const skus = [...new Set(tableRows.map((r) => keyValue(r.data.parent_sku)).filter((s): s is string => s !== null))];
    const out = new Map<string, StoreProductRef>();
    if (skus.length === 0) return out;
    const found = (await tx.products.findMany({
      where: { store_id: storeId, state: { not: 'archived' }, ...(await withSku(tx, storeId, skus)) },
      select: { id: true, sku: true, name: true, base_price: true, has_multiple_price_tiers: true },
    })) as StoreProductRow[];
    for (const p of found) {
      const sku = keyValue(p.sku);
      if (sku && !out.has(sku)) {
        out.set(sku, { id: p.id, sku: String(p.sku), name: p.name, base_price: Number(p.base_price ?? 0), has_multiple_price_tiers: Boolean(p.has_multiple_price_tiers) });
      }
    }
    return out;
  }

  /** Active category/brand id for `name`, or an error message (prepare did not run, or archived). */
  private async referenceId(
    tx: Db,
    storeId: number,
    kind: 'categories' | 'brands',
    name: string,
  ): Promise<number | string> {
    const found =
      kind === 'categories'
        ? await resolveCategory(tx, storeId, name, { findOnly: true })
        : await resolveBrand(tx, storeId, name, { findOnly: true });
    const noun = kind === 'categories' ? 'categoría' : 'marca';
    if (!found) return `La ${noun} «${name}» no se creó antes de la carga; vuelve a revisar la tabla.`;
    if (found.state !== 'active') {
      const status = found.state === 'archived' ? 'archivada' : 'inactiva';
      return `La ${noun} «${found.name}» está ${status}: reactívala o quítala de la fila.`;
    }
    return found.id;
  }

  private async taxReader(tx: Db, storeId: number, organizationId: number, names: string[]): Promise<(name: string) => TaxReading<SaleTax>> {
    return taxReader(names.length === 0 ? [] : await saleTaxes(tx, storeId, organizationId));
  }

  /**
   * The page reads what the writer committed in its own transactions through
   * `ctx.tx`: only READ COMMITTED sees it. Under REPEATABLE READ or
   * SERIALIZABLE the rows would come out `skipped` with no items and the
   * records would stay out of the undo, silently (contract with u2-05).
   */
  private async assertReadCommitted(ctx: ApplyCtx): Promise<void> {
    const [found] = await rows<{ level: string }>(
      ctx.tx,
      importScopedSql`SELECT current_setting('transaction_isolation') AS level FROM "import_runs" r
        WHERE ${tenantSql({ store_id: ctx.snapshot.store_id }, 'r')} AND r."public_id" = ${ctx.run_public_id}::uuid`,
    );
    if (!found) {
      throw new Error(`products import page: run ${ctx.run_public_id} not found in store ${ctx.snapshot.store_id}`);
    }
    if (found.level !== 'read committed') {
      throw new Error(
        `products import page must run in READ COMMITTED (got ${found.level}): the writer commits on its own and the page reads it back`,
      );
    }
  }

  /**
   * The pending `created`/`updated` item this run already holds for each
   * product (a reactivation of {@link prepareReferences}, or a record an
   * earlier table of the run created or updated). The page merges into it
   * (§4.6: one item per record and run) instead of emitting a second one.
   */
  private async runProductItems(ctx: ApplyCtx, ids: number[]): Promise<Map<number, RunProductItem>> {
    const out = new Map<number, RunProductItem>();
    if (ids.length === 0) return out;
    const found = await rows<RunProductItem & { entity_id: number }>(
      ctx.tx,
      importScopedSql`SELECT i."id"::int AS id, i."entity_id"::int AS entity_id, i."action", i."before", i."after", i."row_ref"
        FROM "import_run_items" i
        JOIN "import_runs" r ON r."id" = i."run_id" AND ${tenantSql({ store_id: ctx.snapshot.store_id }, 'r')}
        WHERE ${tenantSql({ store_id: ctx.snapshot.store_id }, 'i')} AND r."public_id" = ${ctx.run_public_id}::uuid
          AND i."entity" = 'products' AND i."entity_id" = ANY(${ids}::int[])
          AND i."action" IN ('created', 'updated') AND i."revert_status" = 'pending'
        ORDER BY i."id"`,
    );
    for (const r of found) {
      const id = Number(r.entity_id);
      if (!out.has(id)) out.set(id, { id: Number(r.id), action: r.action, before: r.before, after: r.after, row_ref: r.row_ref });
    }
    return out;
  }

  /**
   * The run's user for `validateStoreAccess`, with its CURRENT role
   * assignments (store and scope of each, QUI-72), like the legacy job
   * snapshot (`snapshotBulkJobUser`): an owner or organization admin without
   * a `store_users` row keeps access, a role removed since the run started
   * no longer grants it.
   */
  private async writerUser(ctx: ApplyCtx): Promise<Record<string, unknown>> {
    const assignments = (await ctx.tx.user_roles.findMany({
      where: { user_id: ctx.snapshot.user_id },
      select: { id: true, user_id: true, role_id: true, store_id: true, roles: { select: { id: true, name: true } } },
    })) as unknown[];
    return {
      id: ctx.snapshot.user_id,
      store_id: ctx.snapshot.store_id,
      organization_id: ctx.snapshot.organization_id,
      roles: ctx.snapshot.roles,
      user_roles: assignments,
    };
  }

  /**
   * After the page wrote over a product this run already holds an item for
   * (§4.6, like the runner's `ON CONFLICT`): the item keeps its `action` and
   * `before`; `after`/`after_hash` become what the page left over its keys
   * plus the ones this row touched, so a later edit is
   * `changed_after_import` and its undo archives it without a false block
   * (D2). An `updated` item gains the `before` of the keys it did not track
   * yet (their value before this page, untouched by the earlier table).
   * Read with `ctx.tx` after the writer committed: READ COMMITTED.
   */
  private async mergeRunItem(
    ctx: ApplyCtx,
    item: RunProductItem,
    current: Record<string, unknown>,
    previous: Record<string, unknown> | undefined,
    touched: string[],
  ): Promise<void> {
    const store: ImportTenantScope = { store_id: ctx.snapshot.store_id };
    const known = Object.keys(item.after ?? {});
    const extra = isReactivation(item) ? REACTIVATED_KEYS : [];
    const keys = [...new Set([...known, ...extra, ...touched])];
    const after = pick(current, keys);
    let before = item.before;
    if (item.action === 'updated' && before) {
      const missing = keys.filter((k) => !(k in before!));
      before = { ...(previous ? pick(previous, missing) : {}), ...before };
    }
    await importScopedExecuteRaw(
      ctx.tx,
      importScopedSql`UPDATE "import_run_items" i SET "after" = ${JSON.stringify(after)}::jsonb, "after_hash" = ${hashOf(after)},
          "before" = ${before === null ? null : JSON.stringify(before)}::jsonb
        WHERE ${tenantSql(store, 'i')} AND i."id" = ${item.id} AND i."revert_status" = 'pending'`,
    );
  }

  /** Writer payload of a group, without stock nor initial load. */
  private async payloadOf(
    group: ProductsPreviewGroup,
    head: ImportStagingRow,
    movement: MovementKind,
    existing: Record<string, unknown> | undefined,
    ctx: ApplyCtx,
  ): Promise<{ payload?: Record<string, unknown>; tax_kept?: number[]; error?: { code: string; field?: string; message: string } }> {
    const storeId = ctx.snapshot.store_id;
    const raw = toBulkProductPayload(group.node);
    const payload: Record<string, unknown> = { ...raw };
    delete payload.stock_quantity;
    delete payload.brand_name;
    delete payload.category_names;
    delete payload.tax_category_names;
    // The writer rejects a type it does not know (QUI-1274). Files of other
    // systems bring their own («simple», «variable»): as before, the row loads
    // without it (new product: physical; existing one: keeps its type).
    if (parseProductTypeCell(payload.product_type) === null) delete payload.product_type;
    if (Array.isArray(payload.variants)) {
      payload.variants = (payload.variants as Record<string, unknown>[]).map((v) => {
        const { stock_quantity: _stock, ...rest } = v;
        return rest;
      });
    }

    if (movement === 'price_update') {
      if (!existing) return { error: { code: 'not_found_for_update', field: 'sku', message: 'No existe un producto con este SKU para actualizar su precio.' } };
      const price: Record<string, unknown> = { sku: group.node.sku, name: existing.name };
      price.base_price = filled(head.data, 'base_price') ? group.node.base_price : Number(existing.base_price);
      if (group.node.sale_price !== undefined) price.sale_price = group.node.sale_price;
      if (group.node.is_on_sale !== undefined) price.is_on_sale = group.node.is_on_sale;
      return { payload: price };
    }
    if (group.node.store_parent_id) {
      // Only adds or updates variants of a store product: the parent keeps its data.
      return { payload: { sku: group.node.sku, name: group.node.name, base_price: group.node.base_price, variants: payload.variants } };
    }

    // Taxes first: an unknown tax is the row's real error (step 1 skipped
    // its category and brand for it, see doomedHeads).
    const taxes = taxNames(head.data.tax_category_names);
    let tax_kept: number[] | undefined;
    if (taxes.length > 0) {
      const readTax = await this.taxReader(ctx.tx, storeId, ctx.snapshot.organization_id, taxes);
      const ids: number[] = [];
      for (const { tax, error } of taxes.map(readTax)) {
        if (error) return { error: { code: 'tax_not_found', field: 'tax_category_names', message: error } };
        if (tax) ids.push(tax.id);
      }
      // «0 %» without a tax of that rate: nothing is assigned, and nothing is taken off.
      if (ids.length === 0) delete payload.tax_category_ids;
      // The one of a product the store has changes only with the permission of the person who loads (T37.5).
      else if (existing && !loadChangesTaxes(ctx, head)) tax_kept = [...new Set(ids)];
      else payload.tax_category_ids = [...new Set(ids)];
    }
    const brand = text(head.data.brand_name);
    if (brand) {
      const id = await this.referenceId(ctx.tx, storeId, 'brands', brand);
      if (typeof id === 'string') return { error: { code: 'reference_missing', field: 'brand_name', message: id } };
      payload.brand_id = id;
    }
    const categories = splitNames(head.data.category_names);
    if (categories.length > 0) {
      const ids: number[] = [];
      for (const name of categories) {
        const id = await this.referenceId(ctx.tx, storeId, 'categories', name);
        if (typeof id === 'string') return { error: { code: 'reference_missing', field: 'category_names', message: id } };
        ids.push(id);
      }
      payload.category_ids = [...new Set(ids)];
    }
    if (existing) {
      // The catalog never rewrites the cost of an existing product (writer).
      delete payload.cost_price;
      // The payload always carries `name` and `base_price` (0 when the column
      // is missing) and the writer applies them on update: a row without them
      // keeps the product's own, so it never zeroes a price the item does
      // not track (and the undo could not give back).
      if (!filled(head.data, 'base_price')) payload.base_price = Number(existing.base_price);
      if (!filled(head.data, 'name')) payload.name = existing.name;
    }
    const measure = group.node.variants.length === 0 ? measureOf(head.data) : null;
    if (measure) {
      // The same columns the product editor saves; its unit of sale goes apart (`saveSaleUnit`).
      payload.pricing_type = measure.pricing_type;
      payload.stock_uom_code = measure.stock_unit;
      payload.purchase_uom_code = measure.unit;
      payload.price_unit_quantity = measure.scale;
    }
    return { payload, ...(tax_kept ? { tax_kept } : {}) };
  }

  /** Writes the groups with the writer and builds the row results. */
  private async writeGroups(
    groups: ProductsPreviewGroup[],
    rowById: Map<number, ImportStagingRow>,
    movement: MovementKind,
    ctx: ApplyCtx,
  ): Promise<Map<number, ProductsApplyRowResult>> {
    const out = new Map<number, ProductsApplyRowResult>();
    const storeId = ctx.snapshot.store_id;
    const fail = (group: ProductsPreviewGroup, error: { code: string; field?: string; message: string }) => {
      for (const rowId of group.row_ids) out.set(rowId, { row_id: BigInt(rowId), status: 'error', group_key: group.group_key, error });
    };

    // Existing products (live, by SKU) and their variants, before the writer.
    const skus = [...new Set(groups.map((g) => keyValue(g.node.sku)).filter((s): s is string => s !== null))];
    const liveBySku = new Map<string, number>();
    const basisOf = new Map<number, string | null>();
    if (skus.length > 0) {
      const live = (await ctx.tx.products.findMany({
        where: { store_id: storeId, state: { not: 'archived' }, ...(await withSku(ctx.tx, storeId, skus)) },
        select: { id: true, sku: true, pricing_type: true, price_unit_quantity: true, stock_uom: LIVE_MEASURED_SELECT.stock_uom },
      })) as unknown as ({ id: number; sku: string | null } & MeasuredProduct)[];
      for (const p of live) {
        const sku = keyValue(p.sku);
        if (sku && !liveBySku.has(sku)) liveBySku.set(sku, p.id);
        basisOf.set(p.id, stockBasis(p));
      }
    }
    const beforeProducts = await readProducts(ctx.tx, storeId, [...liveBySku.values()]);
    const runItems = await this.runProductItems(ctx, [...liveBySku.values()]);
    const beforeVariants = await readVariants(ctx.tx, storeId, { productIds: [...liveBySku.values()] });
    const now = new Map(beforeProducts);
    // An earlier attempt of the page may have written them already: the undo gives back what they said before it.
    const originals = (ctx as ApplyCtx & Partial<Pick<ImportApplyPageCtx, 'options'>>).options?.originals;
    if (originals) {
      const kept = originals[PROBE_VARIANT_ENTITY] ?? {};
      for (const [id, values] of Object.entries(originals.products ?? {})) {
        if (!beforeProducts.has(Number(id))) continue;
        beforeProducts.set(Number(id), values);
        // A variant the first attempt added has no original: it is a created one.
        for (const [variantId, variant] of beforeVariants) if (variant.product_id === Number(id) && !(variantId in kept)) beforeVariants.delete(variantId);
      }
      for (const [id, values] of Object.entries(kept)) beforeVariants.set(Number(id), values as Record<string, unknown> & { product_id: number });
    }

    /** Head rows whose tax would have changed; `taxKept`: the ones «Revisar» had not told. */
    const taxStays = new Set<number>();
    const taxKept = new Set<number>();
    const pending: { group: ProductsPreviewGroup; payload: Record<string, unknown>; existingId: number | null }[] = [];
    const reactivatedHeads: { group: ProductsPreviewGroup; item: RunProductItem; productId: number }[] = [];
    for (const group of groups) {
      const head = rowById.get(group.head_row_id) as ImportStagingRow;
      const existingId = group.node.store_parent_id ?? liveBySku.get(keyValue(group.node.sku) ?? '') ?? null;
      const ownItem = existingId !== null && !group.node.store_parent_id ? runItems.get(existingId) : undefined;
      // A product this run reactivated (prepareReferences) is the row's own
      // product, not a clash: «Crear» loads it like «Crear y actualizar».
      const reactivatedByRun = ownItem !== undefined && isReactivation(ownItem);
      const cameBack = reactivatedByRun && ownItem.row_ref === head.row_ref;
      // Only the row that brought it back sends it to the archive again when it fails.
      if (cameBack) reactivatedHeads.push({ group, item: ownItem, productId: existingId as number });
      if (movement === 'create' && existingId !== null && !group.node.store_parent_id && !reactivatedByRun) {
        fail(group, { code: 'exists_in_store', field: 'sku', message: 'Ya existe un producto con este SKU. La fila no se cargó y ese producto queda igual.' });
        continue;
      }
      if (existingId !== null && !cameBack && group.node.variants.length === 0 && measureOf(head.data)) {
        fail(group, MEASURE_ON_LIVE);
        continue;
      }
      if (existingId !== null && !cameBack && group.row_ids.some((id) => (stockedOf(rowById.get(id)?.data ?? {})?.basis ?? null) !== (basisOf.get(existingId) ?? null))) {
        fail(group, STOCK_UNIT_CHANGED);
        continue;
      }
      if ((movement === 'update' || movement === 'price_update') && existingId === null) {
        fail(group, { code: 'not_found_for_update', field: 'sku', message: 'No existe un producto con este SKU para actualizar.' });
        continue;
      }
      const prepared = await this.payloadOf(group, head, movement, existingId !== null ? beforeProducts.get(existingId) : undefined, ctx);
      if (prepared.error) {
        fail(group, prepared.error);
        continue;
      }
      if (prepared.tax_kept && existingId !== null) {
        const sent = await ctx.tx.tax_categories.findMany({ where: { id: { in: prepared.tax_kept } }, select: { id: true, tax_type: true } });
        if (taxesChange(now.get(existingId), sent).changes) {
          taxStays.add(head.id);
          if (!saysTaxNotApproved(head.issues)) taxKept.add(head.id);
        }
      }
      pending.push({ group, payload: prepared.payload as Record<string, unknown>, existingId });
    }

    const reactivatedIds = new Set(reactivatedHeads.map((r) => r.productId));
    const uncommitted = await this.uncommittedForWriter(pending, reactivatedIds, storeId);
    const ready = pending.filter(({ group, payload, existingId }) => {
      const missing = uncommitted(payload, existingId);
      if (missing) fail(group, { code: 'reference_uncommitted', message: missing });
      return !missing;
    });
    pending.length = 0;
    pending.push(...ready);
    await this.giveFreeSlugs(pending, storeId, ctx.tx);

    const user = pending.length > 0 ? await this.writerUser(ctx) : null;
    for (let i = 0; i < pending.length; i += WRITER_CHUNK) {
      const chunk = pending.slice(i, i + WRITER_CHUNK);
      let results: { status: string; action?: string; product?: { id?: number } | null; message?: string; error_code?: string }[];
      try {
        // No `initialLoad`, no `allowVariantStock`: the writer never touches stock (§5.3.1).
        const res = await this.asWhoLoads(ctx, () =>
          this.writer.uploadProducts({ products: chunk.map((p) => p.payload) as never }, user, { taxBatchId: ctx.run_public_id }),
        );
        results = res.results;
      } catch (error) {
        const message = errorMessage(error, 'No se pudo registrar el lote de productos');
        for (const { group } of chunk) fail(group, { code: 'writer_failed', message });
        continue;
      }
      for (const [j, { group, existingId }] of chunk.entries()) {
        const written = results[j];
        if (!written || written.status !== 'success' || written.product?.id === undefined) {
          fail(group, {
            code: written?.error_code ?? (written?.status === 'skipped' ? 'skipped' : 'writer_failed'),
            message: written?.message || 'El servicio de productos no guardó la fila.',
          });
          continue;
        }
        const productId = Number(written.product.id);
        await this.saveSaleUnit(ctx.tx, productId, group, rowById);
        const rowResults = await this.groupResults(group, productId, existingId, rowById, beforeProducts, beforeVariants, movement, ctx, runItems.get(productId));
        const head = rowById.get(group.head_row_id) as ImportStagingRow;
        for (const [rowId, result] of rowResults) {
          const own = taxStays.has(rowId) ? onlyTaxStayed(result, head) : result;
          out.set(rowId, taxKept.has(rowId) ? { ...own, notices: [TAX_NOT_APPROVED] } : own);
        }
      }
    }
    // A product prepareReferences reactivated whose row then failed goes back
    // to how it was: it never reappears in the catalog without the row's data.
    for (const { group, item, productId } of reactivatedHeads) {
      if (out.get(group.head_row_id)?.status === 'error') await this.undoReactivation(ctx, item, productId);
    }
    return out;
  }

  /** «Se vende por kg»: the main unit of sale, which the bulk writer does not take (u5-55). */
  private async saveSaleUnit(db: Db, productId: number, group: ProductsPreviewGroup, rowById: ReadonlyMap<number, ImportStagingRow>): Promise<void> {
    const measure = group.node.variants.length === 0 ? measureOf(rowById.get(group.head_row_id)?.data ?? {}) : null;
    if (!measure) return;
    const unit = (await db.units_of_measure.findUnique({ where: { code: measure.unit }, select: { id: true } })) as { id: number } | null;
    if (!unit) throw new Error(`units_of_measure ${measure.unit} not found`);
    await syncProductSaleUoms(db, productId, [{ uom_id: unit.id, is_principal: true }]);
  }

  /**
   * The writer asks its context whether the person may change taxes, and the
   * one of a job is an older copy: it gets what the person may do now.
   */
  private asWhoLoads<T>(ctx: ApplyCtx, fn: () => Promise<T>): Promise<T> {
    const current = RequestContextService.asyncLocalStorage.getStore();
    if (!current) return fn();
    const permissions = (current.permissions ?? []).filter((name) => name !== TAX_APPROVE_PERMISSION);
    if (loadChangesTaxes(ctx, {})) permissions.push(TAX_APPROVE_PERMISSION);
    const { granted } = (ctx as ApplyCtx & Partial<Pick<ImportApplyPageCtx, 'options'>>).options ?? {};
    return RequestContextService.runIsolated({ ...current, is_super_admin: granted === 'all', permissions }, fn);
  }

  /**
   * The writer makes the web address (slug) from the name alone and rejects a
   * repeated one, but a new SKU under a name already in use is a new product
   * (§18.4.1), as «Revisar» says. The first one keeps the slug of the name;
   * the others add their SKU to it.
   */
  private async giveFreeSlugs(
    pending: readonly { group: ProductsPreviewGroup; payload: Record<string, unknown>; existingId: number | null }[],
    storeId: number,
    db: Db,
  ): Promise<void> {
    const ending = (base: string, end: string) => (end ? `${base.slice(0, SLUG_MAX - end.length - 1)}-${end}`.replace(/^-+/, '') : base);
    const created = pending
      .filter(({ existingId }) => existingId === null)
      .map(({ group, payload }) => {
        const base = generateSlug(String(payload.name ?? ''));
        const withSku = ending(base, generateSlug(String(payload.sku ?? '')));
        // The row id is the last resort: no other row has it.
        return { payload, options: [base, withSku, ending(withSku, String(group.head_row_id))] };
      });
    if (created.length === 0) return;
    const saved = (await db.products.findMany({
      where: { store_id: storeId, state: { not: 'archived' }, slug: { in: [...new Set(created.flatMap((c) => c.options))] } },
      select: { slug: true },
    })) as { slug: string }[];
    const taken = new Set(['', ...saved.map((p) => p.slug)]);
    for (const { payload, options } of created) {
      const free = options.find((slug) => !taken.has(slug));
      if (free === undefined) continue;
      taken.add(free);
      if (free !== options[0]) payload.slug = free;
    }
  }

  /**
   * The writer reads and writes on its own connection: it only sees what is
   * COMMITTED. A brand it cannot see is dropped silently («Subiendo producto
   * sin marca», `validateProductData`), and a category, brand or product row
   * still uncommitted in `ctx.tx` makes it wait on `ctx.tx` while `ctx.tx`
   * waits on it. So, before the writer, the brands, categories and
   * reactivated products of the payloads are read OUTSIDE `ctx.tx` (base
   * client, store explicit): a group whose reference is not committed and
   * active fails closed, the writer never runs for it. This is how step 1 of
   * the contract ({@link prepareReferences} committed before the page) is
   * enforced instead of trusted.
   */
  private async uncommittedForWriter(
    pending: readonly { payload: Record<string, unknown> }[],
    reactivatedIds: ReadonlySet<number>,
    storeId: number,
  ): Promise<(payload: Record<string, unknown>, existingId: number | null) => string | null> {
    const brandIds = new Set<number>();
    const categoryIds = new Set<number>();
    for (const { payload } of pending) {
      if (typeof payload.brand_id === 'number') brandIds.add(payload.brand_id);
      for (const id of (payload.category_ids as number[] | undefined) ?? []) categoryIds.add(id);
    }
    if (brandIds.size === 0 && categoryIds.size === 0 && reactivatedIds.size === 0) return () => null;
    const base = this.prisma.withoutScope() as unknown as Db;
    const [brands, categories, products] = await Promise.all([
      brandIds.size === 0
        ? []
        : base.brands.findMany({ where: { store_id: storeId, id: { in: [...brandIds] }, state: 'active' }, select: { id: true } }),
      categoryIds.size === 0
        ? []
        : base.categories.findMany({ where: { store_id: storeId, id: { in: [...categoryIds] }, state: 'active' }, select: { id: true } }),
      reactivatedIds.size === 0
        ? []
        : base.products.findMany({ where: { store_id: storeId, id: { in: [...reactivatedIds] }, state: 'active' }, select: { id: true } }),
    ]);
    const seen = {
      brands: new Set((brands as { id: number }[]).map((b) => b.id)),
      categories: new Set((categories as { id: number }[]).map((c) => c.id)),
      products: new Set((products as { id: number }[]).map((p) => p.id)),
    };
    const contract = 'la fase previa de catálogo debe confirmarse antes de la carga; vuelve a intentar la carga.';
    return (payload, existingId) => {
      if (typeof payload.brand_id === 'number' && !seen.brands.has(payload.brand_id)) {
        return `La marca de la fila aún no está confirmada para el servicio de productos: ${contract}`;
      }
      if (((payload.category_ids as number[] | undefined) ?? []).some((id) => !seen.categories.has(id))) {
        return `Una categoría de la fila aún no está confirmada para el servicio de productos: ${contract}`;
      }
      if (existingId !== null && reactivatedIds.has(existingId) && !seen.products.has(existingId)) {
        return `El producto reactivado aún no está confirmado para el servicio de productos: ${contract}`;
      }
      return null;
    };
  }

  /**
   * The row of a reactivated product failed: the product returns to its
   * previous state (archived) and its item's `after` becomes that same
   * `before`, so the undo of the run reverts it as a no-op instead of
   * blocking it as `changed_after_import`.
   */
  private async undoReactivation(ctx: ApplyCtx, item: RunProductItem, productId: number): Promise<void> {
    const store: ImportTenantScope = { store_id: ctx.snapshot.store_id };
    const { cost_price, ...before } = item.before ?? {};
    const state = String(before.state ?? 'archived');
    await saveUnits(ctx.tx, ctx.snapshot.store_id, productId, { ...before, ...(cost_price === undefined ? {} : { cost_price }) });
    await importScopedExecuteRaw(
      ctx.tx,
      importScopedSql`UPDATE "products" SET "state" = ${state}::product_state_enum, "updated_at" = now()
        WHERE "id" = ${productId} AND "state" = 'active' AND ${tenantSql(store)}`,
    );
    await importScopedExecuteRaw(
      ctx.tx,
      importScopedSql`UPDATE "import_run_items" i SET "after" = ${JSON.stringify(before)}::jsonb, "after_hash" = ${hashOf(before)}
        WHERE ${tenantSql(store, 'i')} AND i."id" = ${item.id} AND i."revert_status" = 'pending'`,
    );
  }

  /** Items of one written group, with `before`, `after` and `after_hash`. */
  private async groupResults(
    group: ProductsPreviewGroup,
    productId: number,
    existingId: number | null,
    rowById: Map<number, ImportStagingRow>,
    beforeProducts: Map<number, Record<string, unknown>>,
    beforeVariants: Map<number, Record<string, unknown> & { product_id: number }>,
    movement: MovementKind,
    ctx: ApplyCtx,
    runItem?: RunProductItem,
  ): Promise<Map<number, ProductsApplyRowResult>> {
    const storeId = ctx.snapshot.store_id;
    const out = new Map<number, ProductsApplyRowResult>();
    const [afterProduct] = [...(await readProducts(ctx.tx, storeId, [productId], true)).values()];
    const afterVariants = await readVariants(ctx.tx, storeId, { productIds: [productId] });
    const variantIdBySku = new Map<string, number>();
    for (const [id, v] of afterVariants) {
      const sku = keyValue(v.sku);
      if (sku) variantIdBySku.set(sku, id);
    }
    const head = rowById.get(group.head_row_id) as ImportStagingRow;
    const before = existingId !== null ? beforeProducts.get(existingId) : undefined;
    const productCreated = existingId === null || existingId !== productId;
    const touched = [
      ...new Set(
        movement === 'price_update'
          ? this.trackedKeys(PRICE_FIELDS.filter((f) => filled(head.data, f)))
          : this.trackedKeys(Object.keys(head.data).filter((f) => filled(head.data, f))),
      ),
    ];
    const merged = runItem !== undefined && afterProduct !== undefined && !group.node.store_parent_id;
    const reactivated = merged && isReactivation(runItem);
    if (merged) await this.mergeRunItem(ctx, runItem, afterProduct, before, touched);

    const productItem = (): ProductsImportItem | null => {
      if (!afterProduct || group.node.store_parent_id || merged) return null;
      if (productCreated) {
        const after = pick(afterProduct, ['sku', ...PRODUCT_TRACKED_COLUMNS, CATEGORY_LIST_KEY, TAX_LIST_KEY]);
        return { entity: 'products', entity_id: productId, action: 'created', before: null, after, after_hash: hashOf(after) };
      }
      // No tracked column in the row (e.g. SKU + «Cantidad», a count from the
      // products table): nothing to restore, no item (its empty `after`
      // would block the undo as `changed_after_import`).
      if (touched.length === 0) return null;
      const keys = touched;
      const after = pick(afterProduct, keys);
      return {
        entity: 'products',
        entity_id: productId,
        action: 'updated',
        before: before ? pick(before, keys) : null,
        after,
        after_hash: hashOf(after),
      };
    };

    const variantItem = (sku: string): ProductsImportItem | null => {
      const id = variantIdBySku.get(sku.trim().toLowerCase());
      if (id === undefined) return null;
      const after = pick(afterVariants.get(id) as Record<string, unknown>, VARIANT_TRACKED_COLUMNS);
      const prior = beforeVariants.get(id);
      if (!prior) return { entity: PROBE_VARIANT_ENTITY as ProductsItemEntity, entity_id: id, action: 'created', before: null, after, after_hash: hashOf(after) };
      return {
        entity: PROBE_VARIANT_ENTITY as ProductsItemEntity,
        entity_id: id,
        action: 'updated',
        before: pick(prior, VARIANT_TRACKED_COLUMNS),
        after,
        after_hash: hashOf(after),
      };
    };

    const ignoredWarnings = (row: ImportStagingRow): string[] => {
      const w: string[] = [];
      if (!productCreated && filled(row.data, 'cost_price') && row.id === head.id) {
        w.push('Se ignoró el costo y se conservó el del producto existente.');
      }
      return w;
    };

    for (const rowId of group.row_ids) {
      const row = rowById.get(rowId) as ImportStagingRow;
      const items: ProductsImportItem[] = [];
      if (rowId === head.id) {
        const p = productItem();
        if (p) items.push(p);
      }
      for (const variant of variantsOfRow(group, rowId)) {
        if (!variant.sku) continue;
        const v = variantItem(variant.sku);
        if (v) items.push(v);
      }
      const rowVariants = variantsOfRow(group, rowId).filter((v) => v.sku);
      const stockSku =
        rowVariants.length === 1
          ? rowVariants[0].sku
          : group.node.variants.length === 0 && !group.missing_variants && rowId === head.id && !group.node.store_parent_id
            ? text(afterProduct?.sku)
            : null;
      const main = items[0];
      // The head of a product the writer saved with no item of its own (merged
      // into the run's item, or no tracked column): still `updated`, so its
      // «Cantidad» reaches u3-05.
      const headWritten = rowId === head.id && afterProduct !== undefined && !group.node.store_parent_id;
      out.set(rowId, {
        row_id: BigInt(rowId),
        status: main ? (main.action === 'created' ? 'created' : 'updated') : headWritten ? 'updated' : 'skipped',
        ...(main ? { entity_id: main.entity_id } : headWritten ? { entity_id: productId } : {}),
        // Variants added to a store product are independent (§9.3): one
        // group per row, so undoing one never drags the others.
        group_key: group.node.store_parent_id ? row.row_ref : group.group_key,
        items,
        ...(stockSku ? { stock_sku: stockSku } : {}),
        ...(reactivated ? { reactivated: true as const } : {}),
        ...(ignoredWarnings(row).length > 0 ? { warnings: ignoredWarnings(row) } : {}),
      });
    }
    return out;
  }
}

/**
 * The tax of the file stays out for lack of its approver. When it was all the
 * row brought new, the product is as it was: the row is not an update, and
 * there is nothing of it to undo. One with a quantity still has its stock to load.
 */
function onlyTaxStayed(result: ProductsApplyRowResult, head: ImportStagingRow): ProductsApplyRowResult {
  const [item, ...others] = result.items ?? [];
  if (result.status !== 'updated' || !item || others.length > 0 || item.entity !== 'products' || item.action !== 'updated') return result;
  if (filled(head.data, 'stock_quantity') || !item.before || hashOf(item.before) !== hashOf(item.after ?? {})) return result;
  return { row_id: result.row_id, status: 'skipped', entity_id: item.entity_id, group_key: result.group_key, items: [], ...(result.warnings ? { warnings: result.warnings } : {}) };
}

/** A product of the store keeps its units (u5-55): one created since «Revisar», or by another row of the file, is not turned into grams. */
const MEASURE_ON_LIVE = {
  code: 'measure_product_exists',
  field: 'stock_quantity',
  message: 'Este producto ya está en tu tienda y conserva la unidad que tiene: la fila no se cargó y el producto queda igual. Corrige la cantidad en su unidad de inventario.',
};

/** The units of the product are not the ones its rows were converted to (u5-60). */
const STOCK_UNIT_CHANGED = {
  code: 'stock_unit_changed',
  field: 'stock_quantity',
  message: 'La unidad de inventario de este producto no es la que tenía cuando revisaste el archivo: la fila no se cargó y el producto queda igual. Revisa la cantidad y vuelve a cargarla.',
};

/** Pending item this run holds for a product (merged into by later pages). */
interface RunProductItem {
  id: number;
  action: ImportRunItem['action'];
  before: ImportRunItem['before'];
  after: ImportRunItem['after'];
  /** Row that made it. */
  row_ref: string | null;
}

/** Undoing `item` changes the tax of its product: the taxes or «Excluido de IVA» were others before. */
function givesBackTax(item: Pick<ImportRunItem, 'action' | 'before' | 'after'>): boolean {
  if (item.action !== 'updated' || !item.before) return false;
  const keys = [TAX_LIST_KEY, 'iva_excluded'].filter((key) => key in item.before!);
  return keys.length > 0 && hashOf(pick(item.before, keys)) !== hashOf(pick(item.after ?? {}, keys));
}

/** Per-call facts of the undo (read once). */
interface RevertFacts {
  variants: Map<number, Record<string, unknown> & { product_id: number }>;
  /** Products this run created or reactivated (parents whose tree falls with them). */
  createdParents: Set<number>;
  /** Variants the run loaded stock on, compensated by u3-05 and now at 0. */
  zeroed: Set<number>;
}
