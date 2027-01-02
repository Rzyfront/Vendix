import { HttpException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import {
  DIRECT_VARIANT_AXES,
  buildVariantItem,
  extractRowAttributes,
  type ParsedProductNode,
  type ParsedVariantItem,
  type ProductTreeParsers,
} from '../../bulk-import/handlers/product-tree.util';
import { resolveCatalogInclusiveDefault } from '../../products/dto';
import type { ProductVariantService } from '../../products/services/product-variant.service';
import { assertProductSaleValid } from '../../products/services/product-sale.util';
import { assertProductTaxComboValid } from '../../products/services/product-tax-combination.util';
import { canApproveTaxesInContext } from '../../products/tax-review/product-tax-approval';
import { lodgingNightProductMessage, lodgingUnitTypesOf } from '../../products/services/lodging-night-product.util';
import { USAGE_NATURE_LABELS, effectiveUsageNature } from '../../products/services/product-usage-nature.util';
import { parseProductTypeCell } from '../../products/services/product-type-cell.util';
import { resolveBrand, resolveCategory, type CatalogRef } from '../../products/utils/catalog-refs';
import { CHOSEN_LOCK_WAIT_MS, isBusy, movedStock, type ChosenRowsWriter, type ChosenUnitPlan } from '../apply/import-chosen-rows';
import { IMPORT_STOCK_NOT_LOADED, type ImportApplyPageCtx, type ImportApplyRowItem, type ImportApplyRowResult } from '../apply/import-apply.types';
import type { ApplyCtx } from '../contracts/import-target-handler.types';
import type { ImportRowIssue } from '../contracts/imports-contract';
import {
  chosenValue,
  shownChanges,
  type ImportChosenRow,
  type ImportChosenScope,
  type ImportExistingPlan,
  type ImportShownOwner,
  type ImportShownStock,
} from '../match/import-existing-choice';
import { changeOf, nameKey, textKey, type ChangeKind } from '../match/import-existing.core';
import type { ImportExistingChange } from '../match/import-existing.types';
import { PROBE_VARIANT_ENTITY } from '../revert/posterior-activity.probe';
import { computeImportAfterHash } from './bulk-import-target.adapter';
import { measureOf, measuredData, stockBasis, stockedOf, type RowMeasure } from './products-measure';
import {
  IVA_EXCLUDED_LABEL,
  TAX_FIELD,
  TAX_NOT_APPROVED,
  VARIANT_PRODUCT_DATA_KEPT,
  bringsIva,
  loadChangesTaxes,
  saysTaxNotApproved,
  readProductTaxState,
  recordProductTaxChange,
} from './products-tax-change';
import { taxNames, type NamedTax, type TaxReading } from './products-tax-names';

/**
 * «Actualizar» and «Reemplazar» over a product of the store and its variants
 * (§18.4.3, u6-17). The product keeps its id, its sales and its history: only
 * the columns of the file change, a variant the product does not have is
 * added to it, and the variants the file does not name stay as they are.
 *
 * Its quantity never goes with the product: the one of a record the store has
 * is a count, and the one of something new its initial stock. The cost of an
 * existing product is changed by purchases and adjustments, never from here.
 */

type Tx = ApplyCtx['tx'];

/** Rows of one product of the file, as its tree reads them. */
export interface ProductExistingUnit {
  rows: ImportChosenRow[];
  /** Row with the data of the product; `null` when the file only names its variants. */
  head: ImportChosenRow | null;
  /** Variants of those rows; `item: null` = the row itself is one, read once its product is known. */
  variants: { row: ImportChosenRow; item: ParsedVariantItem | null }[];
}

/** The values of a sale the nature of a product may forbid. */
interface SaleValues {
  base_price?: number | null;
  sale_price?: number | null;
  is_on_sale?: boolean | null;
}
type SaleField = keyof SaleValues;

export interface ProductsChoiceServices {
  variants: Pick<ProductVariantService, 'createVariant'>;
  /** A store that is not responsible for VAT cannot add it to a product. */
  assertProductVatAssignmentAllowed(taxes: { tax_type: string | null }[]): Promise<void>;
  /** What the nature of a product leaves of the sale values somebody writes in it. */
  applyProductNature(values: SaleValues, product: { usage_nature?: string | null; is_ingredient?: boolean | null }): SaleValues;
  /** The catalogue changed: the search index reads it again. */
  announceChanges(store: { store_id: number; organization_id: number }, product_ids: number[]): void;
}

export interface ProductsExistingDeps {
  parsers: ProductTreeParsers;
  /** Snapshots the undo restores, by id. */
  readProducts(db: Tx, storeId: number, ids: number[], units?: boolean): Promise<Map<number, Record<string, unknown>>>;
  returnedUnits(db: Tx, before: Record<string, unknown>, measure: RowMeasure | null, cost: number | null): Promise<Record<string, unknown>>;
  saveUnits(db: Tx, storeId: number, id: number, values: Record<string, unknown>): Promise<void>;
  readVariants(db: Tx, storeId: number, where: { productIds: number[] }): Promise<Map<number, Record<string, unknown> & { product_id: number }>>;
  /** Categories and brands an import undo archived: the load brings them back without asking. */
  undoArchived(db: Tx, storeId: number): Promise<Record<'categories' | 'brands', ReadonlySet<number>>>;
  taxReader(db: Tx, storeId: number, organizationId: number, names: string[]): Promise<(name: string) => TaxReading<NamedTax>>;
  services?: ProductsChoiceServices;
}

const productSelect = {
  id: true,
  name: true,
  sku: true,
  slug: true,
  barcode: true,
  base_price: true,
  cost_price: true,
  sale_price: true,
  is_on_sale: true,
  description: true,
  weight: true,
  product_type: true,
  track_inventory: true,
  state: true,
  usage_nature: true,
  is_ingredient: true,
  is_sellable: true,
  brand_id: true,
  iva_excluded: true,
  stock_uom_id: true,
  stock_uom: { select: { code: true, dimension: true, factor_to_base: true } },
  price_unit_quantity: true,
  pricing_type: true,
  brands: { select: { name: true } },
  product_categories: { select: { category_id: true, categories: { select: { name: true } } }, orderBy: { category_id: 'asc' } },
  product_tax_assignments: {
    select: { tax_category_id: true, is_inclusive: true, tax_categories: { select: { name: true } } },
    orderBy: { tax_category_id: 'asc' },
  },
  product_variants: {
    select: {
      id: true,
      sku: true,
      name: true,
      barcode: true,
      price_override: true,
      cost_price: true,
      is_on_sale: true,
      sale_price: true,
      attributes: true,
      track_inventory_override: true,
    },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.productsSelect;

type ProductRecord = Prisma.productsGetPayload<{ select: typeof productSelect }>;
type VariantRecord = ProductRecord['product_variants'][number];

type ProductColumns = Prisma.productsUncheckedUpdateManyInput;
type VariantColumns = Prisma.product_variantsUncheckedUpdateManyInput;

interface NewVariant {
  row_id: number;
  dto: Parameters<ProductVariantService['createVariant']>[1];
}

/** What the rows of one product change in it. */
interface ProductPatch {
  data: ProductColumns;
  category_ids?: number[];
  taxes?: { tax_category_id: number; is_inclusive: boolean }[];
  /** Row whose tax stays because the person may not approve it. */
  tax_kept?: number;
  reactivates: boolean;
  variants: { row_id: number; id: number; data: VariantColumns }[];
  added: NewVariant[];
  byRow: Map<number, ImportExistingPlan>;
  /** SKU that takes the quantity of each row, once written. */
  stockSku: Map<number, string>;
  /** Of one that comes back from the archive: how it is sold and kept, and its cost when it was in another unit (u5-55). */
  units?: Record<string, unknown>;
}

const CLAIM_SAVEPOINT = 'import_apply_claim';

interface LockableRow {
  id: number;
  product_id: number;
  variant_id?: number | null;
  location_id?: number;
}

/** A row the page needs for itself. */
interface ClaimedRow {
  table: 'stock_levels' | 'products' | 'product_variants';
  id: number;
  product_id: number;
  strength: 'UPDATE' | 'NO KEY UPDATE';
}

interface ProductUnitPlan extends ChosenUnitPlan {
  record: ProductRecord;
  patch: ProductPatch;
}

const text = (value: unknown): string | null => (value === null || value === undefined ? null : String(value).trim() || null);
const filled = (data: Record<string, unknown>, field: string): boolean => text(data[field]) !== null;
/** «Reemplazar» with a column of the file whose cell is empty. */
const emptied = (row: ImportChosenRow, field: string, scope: ImportChosenScope): boolean =>
  chosenValue(row, field, scope) === null;
const names = (value: unknown): string[] => (text(value) ?? '').split(',').flatMap((name) => name.trim() || []);
const num = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));
const sameNumber = (a: unknown, b: unknown): boolean => num(a) === num(b);
const sameSet = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((id) => b.includes(id));

const issueOf = (field: string, code: string, message: string, severity: 'error' | 'warning' = 'error'): ImportRowIssue => ({ field, code, message, severity });

/** Message of a rule of the catalogue that refuses the change. */
function refusal(error: unknown): string {
  if (!(error instanceof HttpException)) throw error;
  const body = error.getResponse();
  const message = typeof body === 'string' ? body : (body as { message?: unknown }).message;
  return typeof message === 'string' ? message : error.message;
}

const plainAttributes = (value: unknown): Record<string, string> =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).flatMap(([axis, v]) => (text(v) ? [[axis, String(v)]] : [])))
    : {};

/** «Talla: S» and «talla: s» are the same variant. */
const attributesKey = (attributes: Record<string, string>): string =>
  Object.entries(attributes)
    .map(([axis, value]) => `${headerKey(axis)}=${nameKey(value)}`)
    .sort()
    .join('|');

/** The row speaks of the product itself, not only of one of its variants. */
const ownsProduct = (head: ImportChosenRow, alsoVariant: boolean, record: ProductRecord): boolean =>
  !alsoVariant || textKey(head.data.sku) === textKey(record.sku);

const axisField = (axis: string): string => DIRECT_VARIANT_AXES.find((a) => headerKey(a.label) === headerKey(axis))?.field ?? 'attr_value_1';

const cellText = (value: unknown): string => (value === true ? 'si' : value === false ? 'no' : (text(value) ?? ''));

/** The row alone, read as a variant of `product`. */
function rowAsVariant(row: ImportChosenRow, product: ProductRecord, parsers: ProductTreeParsers): ParsedVariantItem {
  const mapped = Object.fromEntries(Object.entries(row.data).flatMap(([field, value]) => (cellText(value) ? [[field, cellText(value)]] : [])));
  const parent: ParsedProductNode = { row_number: 1, name: product.name, sku: product.sku ?? '', base_price: Number(product.base_price), variants: [], source_rows: [], issues: [] };
  return buildVariantItem(parsers, 1, mapped, parent, extractRowAttributes(mapped, new Set()));
}

/** Its rows were converted to the units the product has now, or it is counted by unit and none was (u5-60). */
const inItsUnits = (unit: ProductExistingUnit, record: ProductRecord): boolean =>
  record.state === 'archived' || unit.rows.every((row) => (stockedOf(row.data)?.basis ?? null) === stockBasis(record));

/** The rows with their cells in the units of the product; a quantity nobody could convert to them is not counted. */
function asStocked(unit: ProductExistingUnit, record: ProductRecord): ProductExistingUnit {
  if (record.state === 'archived' || (stockBasis(record) === null && inItsUnits(unit, record))) return unit;
  const known = inItsUnits(unit, record);
  const converted = (row: ImportChosenRow): ImportChosenRow => {
    const { stock_quantity, ...rest } = measuredData(row.data);
    return { ...row, data: known && stock_quantity !== undefined ? { ...rest, stock_quantity } : rest };
  };
  const rows = new Map(unit.rows.map((row) => [row.id, converted(row)]));
  const of = (row: ImportChosenRow): ImportChosenRow => rows.get(row.id) ?? converted(row);
  return { rows: unit.rows.map(of), head: unit.head && of(unit.head), variants: unit.variants.map((v) => ({ ...v, row: of(v.row) })) };
}

type References = ReturnType<ProductsExistingWriter['references']>;

export class ProductsExistingWriter {
  constructor(private readonly deps: ProductsExistingDeps) {}

  /** Preview: what each row changes now. */
  async plan(units: readonly ProductExistingUnit[], scope: ImportChosenScope, ctx: ApplyCtx): Promise<Map<number, ImportExistingPlan>> {
    const records = await this.read(units.flatMap((unit) => unit.rows[0]?.existing_id ?? []), ctx);
    const refs = this.references(ctx, [...records.keys()]);
    const out = new Map<number, ImportExistingPlan>();
    for (const unit of units) {
      const record = records.get(unit.rows[0]?.existing_id ?? 0);
      if (!record) continue;
      const patch = await this.patchOf(unit, record, scope, ctx, refs, false);
      for (const [id, plan] of patch.byRow) out.set(id, plan);
    }
    return out;
  }

  /** Load: one unit per product of the file, by the id of its first row. */
  writer(units: ReadonlyMap<number, ProductExistingUnit>, scope: ImportChosenScope, ctx: ApplyCtx): ChosenRowsWriter<ProductUnitPlan> {
    const refs = this.references(ctx, [...units.values()].flatMap((unit) => unit.rows[0]?.existing_id ?? []));
    return {
      entity: 'products',
      plan: async (rows) => {
        const id = rows[0].existing_id as number;
        const counts = rows.flatMap((row) => {
          const stock = shownChanges(row.raw)?.stock;
          return stock ? [{ row_id: row.id, stock }] : [];
        });
        // Every row is already of this page (`claim`): nothing here waits for a sale.
        if ((await movedStock(ctx, counts)).size > 0) return null;
        const record = (await this.read([id], ctx)).get(id);
        const unit = units.get(rows[0].id);
        // Nor is it loaded with a quantity converted to a unit the product no longer has.
        if (!record || !unit || !inItsUnits(unit, record)) return null;
        const patch = await this.patchOf(unit, record, scope, ctx, refs, true);
        const failed = [...patch.byRow].flatMap(([row_id, { issues }]) => issues.filter((i) => i.severity === 'error').map((i) => ({ row_id, ...i })))[0];
        return {
          record,
          patch,
          changes: new Map([...patch.byRow].map(([row_id, { changes }]) => [row_id, changes])),
          ...(failed ? { error: { row_id: failed.row_id, code: failed.code, message: failed.message, field: failed.field } } : {}),
        };
      },
      write: (rows, plan) => this.write(rows, plan, ctx),
    };
  }

  // ── Locks ──────────────────────────────────────────────────────────────────

  /**
   * Takes at once every row the page will read or write (the stock of the
   * counts, the products and their variants) and answers the units whose rows
   * another operation still holds after a while.
   *
   * It never waits with a row in its hand, so it cannot deadlock: a sale
   * writes its order line first (`FOR KEY SHARE` on the product and the
   * variant, by the foreign key) and reserves the stock later, one product
   * after another in the order of the cart. When something is taken, the page
   * lets go of everything, waits for that one row and starts again.
   *
   * - `FOR NO KEY UPDATE` on the product and its variants lives with that
   *   line: the sale waits only for the stock, and takes its units from the
   *   counted ones.
   * - A count of something without stock yet has no level to lock: its product
   *   goes `FOR UPDATE`, so nobody gives it a level (or sells it) meanwhile.
   * - A new SKU of a variant is part of a key: that change needs `FOR UPDATE`.
   */
  async claim(units: readonly ProductExistingUnit[], ctx: ApplyCtx & Partial<Pick<ImportApplyPageCtx, 'options'>>): Promise<Set<ProductExistingUnit>> {
    const { tx } = ctx;
    const wanted = units.flatMap((unit) => {
      const id = unit.rows[0]?.existing_id;
      if (!id) return [];
      const shown = unit.rows.flatMap((row) => shownChanges(row.raw) ?? []);
      return [{ unit, id, counts: shown.flatMap(({ stock }) => stock ?? []), renames: shown.some(({ changes }) => changes.some((c) => c.field === 'sku')) }];
    });
    if (wanted.length === 0) return new Set();
    const until = Math.min(Date.now() + CHOSEN_LOCK_WAIT_MS, ctx.options?.deadline ?? Infinity);
    await tx.$executeRawUnsafe(`SAVEPOINT ${CLAIM_SAVEPOINT}`);
    for (;;) {
      const busy = await this.take(wanted, ctx);
      const left = until - Date.now();
      if (busy.length === 0 || left <= 0) {
        await tx.$executeRawUnsafe(`RELEASE SAVEPOINT ${CLAIM_SAVEPOINT}`);
        const ids = new Set(busy.map((row) => row.product_id));
        return new Set(wanted.filter(({ id }) => ids.has(id)).map(({ unit }) => unit));
      }
      await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${CLAIM_SAVEPOINT}`);
      try {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${Math.max(1, Math.floor(left))}`);
        await this.lock(busy[0].table, [busy[0].id], busy[0].strength, ctx, false);
      } catch (error) {
        if (!isBusy(error)) throw error;
      }
      await tx.$executeRawUnsafe(`ROLLBACK TO SAVEPOINT ${CLAIM_SAVEPOINT}`);
    }
  }

  /** Locks what is free of `wanted`, without waiting; answers what is not. */
  private async take(
    wanted: readonly { id: number; counts: readonly ImportShownStock[]; renames: boolean }[],
    ctx: ApplyCtx,
  ): Promise<ClaimedRow[]> {
    const products = new Map((await this.lockable('products', wanted.map(({ id }) => id), ctx)).map((row) => [row.id, row]));
    const levels = await this.lockable('stock_levels', wanted.filter(({ counts }) => counts.length > 0).map(({ id }) => id), ctx);
    const variants = await this.lockable('product_variants', wanted.map(({ id }) => id), ctx);
    const asked: ClaimedRow[] = [];
    for (const { id, counts, renames } of wanted) {
      const own = products.get(id);
      if (!own) continue;
      const found = counts.map((stock) =>
        levels.find((l) => l.product_id === stock.product_id && (l.variant_id ?? null) === (stock.variant_id ?? null) && l.location_id === stock.location_id),
      );
      asked.push(...found.flatMap((level) => (level ? [{ table: 'stock_levels' as const, id: level.id, product_id: id, strength: 'UPDATE' as const }] : [])));
      asked.push({ table: 'products', id, product_id: id, strength: found.every(Boolean) ? 'NO KEY UPDATE' : 'UPDATE' });
      asked.push(...variants.filter((v) => v.product_id === id).map((v) => ({ table: 'product_variants' as const, id: v.id, product_id: id, strength: renames ? ('UPDATE' as const) : ('NO KEY UPDATE' as const) })));
    }
    const busy: ClaimedRow[] = [];
    for (const table of ['stock_levels', 'products', 'product_variants'] as const) {
      for (const strength of ['UPDATE', 'NO KEY UPDATE'] as const) {
        const part = asked.filter((row) => row.table === table && row.strength === strength);
        if (part.length === 0) continue;
        const taken = new Set(await this.lock(table, part.map((row) => row.id), strength, ctx, true));
        busy.push(...part.filter((row) => !taken.has(row.id)));
      }
    }
    return busy;
  }

  /** Rows of `table` of those products of the store. */
  private async lockable(table: ClaimedRow['table'], productIds: readonly number[], ctx: ApplyCtx): Promise<LockableRow[]> {
    if (productIds.length === 0) return [];
    const own = Prisma.sql`p."id" = ANY(${[...new Set(productIds)]}::int[]) AND p."store_id" = ${ctx.snapshot.store_id}`;
    if (table === 'products') {
      return ctx.tx.$queryRaw<LockableRow[]>(Prisma.sql`SELECT p."id"::int AS id, p."id"::int AS product_id FROM "products" p WHERE ${own}`);
    }
    if (table === 'product_variants') {
      return ctx.tx.$queryRaw<LockableRow[]>(
        Prisma.sql`SELECT v."id"::int AS id, v."product_id"::int AS product_id FROM "product_variants" v JOIN "products" p ON p."id" = v."product_id" WHERE ${own} ORDER BY v."id"`,
      );
    }
    return ctx.tx.$queryRaw<LockableRow[]>(
      Prisma.sql`SELECT s."id"::int AS id, s."product_id"::int AS product_id, s."product_variant_id"::int AS variant_id, s."location_id"::int AS location_id
        FROM "stock_levels" s JOIN "products" p ON p."id" = s."product_id" WHERE ${own} ORDER BY s."id"`,
    );
  }

  /** Ids it locked; with `skip`, the taken ones are left out instead of waited for. */
  private async lock(table: ClaimedRow['table'], ids: readonly number[], strength: ClaimedRow['strength'], ctx: ApplyCtx, skip: boolean): Promise<number[]> {
    const found = await ctx.tx.$queryRaw<{ id: number }[]>(
      Prisma.sql`SELECT t."id"::int AS id FROM ${Prisma.raw(`"${table}"`)} t WHERE t."id" = ANY(${[...ids]}::int[]) ORDER BY t."id" FOR ${Prisma.raw(strength)}${Prisma.raw(skip ? ' SKIP LOCKED' : '')}`,
    );
    return found.map((row) => Number(row.id));
  }

  // ── Write ──────────────────────────────────────────────────────────────────

  private async write(rows: ImportChosenRow[], { record, patch }: ProductUnitPlan, ctx: ApplyCtx): Promise<ImportApplyRowResult[]> {
    const { tx } = ctx;
    const { store_id } = ctx.snapshot;
    const { id } = record;
    const before = (await this.deps.readProducts(tx, store_id, [id], patch.reactivates)).get(id) ?? {};
    // The cost has no `after`: the stock of this same run moves it.
    if (patch.units && 'cost_price' in patch.units) before.cost_price = record.cost_price === null ? null : String(record.cost_price);
    const variantsBefore = await this.deps.readVariants(tx, store_id, { productIds: [id] });
    const changesTax = !!patch.taxes || patch.data.iva_excluded !== undefined;
    const taxBefore = changesTax ? await readProductTaxState(tx, store_id, id) : null;

    const data: ProductColumns = { ...patch.data, ...(patch.reactivates ? { state: 'active' } : {}) };
    const touched = Object.keys(data).length > 0 || !!patch.category_ids || !!patch.taxes;
    if (touched) await tx.products.updateMany({ where: { id, store_id }, data: { ...data, updated_at: new Date() } });
    if (patch.units) await this.deps.saveUnits(tx, store_id, id, patch.units);
    if (patch.category_ids) {
      const ids = patch.category_ids;
      await tx.product_categories.deleteMany({ where: { product_id: id, products: { store_id }, category_id: { notIn: ids } } });
      if (ids.length > 0) await tx.product_categories.createMany({ data: ids.map((category_id) => ({ product_id: id, category_id })), skipDuplicates: true });
    }
    if (patch.taxes) {
      const { taxes } = patch;
      await tx.product_tax_assignments.deleteMany({ where: { product_id: id, products: { store_id }, tax_category_id: { notIn: taxes.map((t) => t.tax_category_id) } } });
      if (taxes.length > 0) await tx.product_tax_assignments.createMany({ data: taxes.map((tax) => ({ product_id: id, ...tax })), skipDuplicates: true });
    }
    const taxAfter = taxBefore ? await readProductTaxState(tx, store_id, id) : null;
    if (taxBefore && taxAfter) {
      await recordProductTaxChange(tx, { id, store_id, name: taxAfter.name }, taxBefore, taxAfter, { via: 'excel', batch_id: ctx.run_public_id });
    }
    for (const variant of patch.variants) {
      await tx.product_variants.updateMany({ where: { id: variant.id, product_id: id, products: { store_id } }, data: { ...variant.data, updated_at: new Date() } });
    }
    const added = new Map<number, number[]>();
    for (const { row_id, dto } of patch.added) {
      if (!this.deps.services) throw new Error('products import: ProductVariantService is required to add a variant');
      const created = await this.deps.services.variants.createVariant(id, dto, tx);
      added.set(row_id, [...(added.get(row_id) ?? []), created.id]);
    }

    const after = (await this.deps.readProducts(tx, store_id, [id], patch.reactivates)).get(id) ?? {};
    const variantsAfter = await this.deps.readVariants(tx, store_id, { productIds: [id] });
    const itemOf = (entity: string, entity_id: number, from: Record<string, unknown> | undefined, to: Record<string, unknown>): ImportApplyRowItem => ({
      entity,
      entity_id,
      action: from ? 'updated' : 'created',
      before: from ?? null,
      after: to,
      after_hash: computeImportAfterHash(to, Object.keys(to)),
    });
    const variantItem = (variantId: number): ImportApplyRowItem[] => {
      const { product_id: _own, ...to } = variantsAfter.get(variantId) ?? { product_id: 0 };
      const { product_id: _was, ...from } = variantsBefore.get(variantId) ?? { product_id: 0 };
      return Object.keys(to).length > 0 ? [itemOf(PROBE_VARIANT_ENTITY, variantId, variantsBefore.has(variantId) ? from : undefined, to)] : [];
    };
    return rows.map((row, i): ImportApplyRowResult => {
      const items = [
        // The product goes with its own row, or with the first one that is loaded.
        ...(touched && i === 0 ? [itemOf('products', id, before, after)] : []),
        ...patch.variants.filter((v) => v.row_id === row.id).flatMap((v) => variantItem(v.id)),
        ...(added.get(row.id) ?? []).flatMap(variantItem),
      ];
      const taxKept = patch.tax_kept === row.id;
      const changes = (patch.byRow.get(row.id)?.changes ?? []).filter((change) => !taxKept || change.field !== TAX_FIELD).length;
      const notices = taxKept && !saysTaxNotApproved(row.issues) ? { notices: [TAX_NOT_APPROVED] } : {};
      if (items.length === 0 && changes === 0 && !shownChanges(row.raw)?.stock) return { row_id: BigInt(row.id), status: 'skipped', ...notices };
      const stock_sku = patch.stockSku.get(row.id);
      return {
        row_id: BigInt(row.id),
        status: 'updated',
        entity_id: items[0]?.entity === 'products' || items.length === 0 ? id : items[0].entity_id,
        items,
        ...notices,
        ...(stock_sku ? { stock_sku } : {}),
        ...(patch.reactivates ? { reactivated: true as const } : {}),
      };
    });
  }

  // ── What the file changes ──────────────────────────────────────────────────

  private async read(ids: number[], ctx: ApplyCtx): Promise<Map<number, ProductRecord>> {
    if (ids.length === 0) return new Map();
    const found = await ctx.tx.products.findMany({ where: { id: { in: [...new Set(ids)] }, store_id: ctx.snapshot.store_id }, select: productSelect });
    return new Map((found as unknown as ProductRecord[]).map((record) => [record.id, record]));
  }

  /**
   * What the rows of a page ask of the store besides their product: categories
   * and brands by name, each one asked once, and the room type of the products
   * of Hotelería, asked once for all of them.
   */
  private references(ctx: ApplyCtx, productIds: readonly number[]) {
    const known = new Map<string, Promise<CatalogRef | null>>();
    let rooms: Promise<Map<number, string>> | undefined;
    return {
      byName: (kind: 'categories' | 'brands', name: string): Promise<CatalogRef | null> => {
        const key = `${kind}:${name.toLowerCase()}`;
        const resolve = kind === 'categories' ? resolveCategory : resolveBrand;
        const found = known.get(key) ?? resolve(ctx.tx, ctx.snapshot.store_id, name, { findOnly: true });
        known.set(key, found);
        return found;
      },
      roomTypeOf: async (productId: number): Promise<string | undefined> => {
        rooms ??= lodgingUnitTypesOf(ctx.tx, ctx.snapshot.store_id, productIds);
        return (await rooms).get(productId);
      },
    };
  }

  private async patchOf(
    file: ProductExistingUnit,
    record: ProductRecord,
    scope: ImportChosenScope,
    ctx: ApplyCtx,
    refs: References,
    /** The catalogue phase already created what the preview announced. */
    loading: boolean,
  ): Promise<ProductPatch> {
    const unit = asStocked(file, record);
    const patch: ProductPatch = {
      data: {},
      reactivates: record.state === 'archived',
      variants: [],
      added: [],
      byRow: new Map(unit.rows.map((row) => [row.id, { changes: [], issues: [] }])),
      stockSku: new Map(),
    };
    const { head, variants } = this.settle(unit, record);
    if (patch.reactivates) {
      for (const plan of patch.byRow.values()) plan.changes.push({ field: 'record_state', before: 'Archivado', after: 'Activo' });
      await this.reactivationIssues(unit, record, patch, ctx);
    }
    if (head) await this.productPatch(head, variants.some((v) => v.row.id === head.id && v.single), record, scope, ctx, refs, loading, patch);
    await this.variantsPatch(head, variants, record, scope, ctx, refs, patch);
    await this.lodgingIssue(head ?? unit.rows[0], record, refs, patch);
    if (patch.reactivates) {
      const measure = head && variants.length === 0 && record.product_variants.length === 0 ? measureOf(head.data) : null;
      const cost = head && filled(head.data, 'cost_price') ? this.deps.parsers.parseMoney(cellText(head.data.cost_price)) : null;
      patch.units = await this.deps.returnedUnits(ctx.tx, { stock_uom_id: record.stock_uom_id }, measure, cost);
    }
    this.quantities(head, variants, record, patch);
    return patch;
  }

  /** The night of a room type changes its name and its state only from Hotelería, as in the product itself. */
  private async lodgingIssue(row: ImportChosenRow, record: ProductRecord, refs: References, patch: ProductPatch): Promise<void> {
    if (!patch.reactivates && patch.data.name === undefined) return;
    const roomType = await refs.roomTypeOf(record.id);
    if (roomType === undefined) return;
    patch.byRow.get(row.id)?.issues.push(issueOf('name', 'lodging_product', `${lodgingNightProductMessage(roomType)}.`));
  }

  /** Sale values the nature of the product does not take: what its own rule changes of them. */
  private forbiddenSale(record: ProductRecord): ReadonlySet<SaleField> {
    const asked = { base_price: 1, sale_price: 1, is_on_sale: true };
    const left = this.deps.services?.applyProductNature({ ...asked }, { usage_nature: effectiveUsageNature(record), is_ingredient: record.is_ingredient }) ?? asked;
    const out = new Set((Object.keys(asked) as SaleField[]).filter((field) => left[field] !== asked[field]));
    // Without an offer its price says nothing.
    if (out.has('is_on_sale')) out.add('sale_price');
    return out;
  }

  /**
   * `next`, unless the product does not take it: then it keeps what it has and
   * the row says so. Clearing a value is always allowed.
   */
  private saleValue<T>(field: SaleField, stored: unknown, next: T, record: ProductRecord, plan: ImportExistingPlan): T | undefined {
    if (!next || !this.forbiddenSale(record).has(field)) return next;
    if (changeOf(field, stored, next, field === 'is_on_sale' ? 'text' : 'number', true).length > 0 && !plan.issues.some((i) => i.code === 'sale_not_allowed')) {
      const nature = USAGE_NATURE_LABELS[effectiveUsageNature(record)];
      const what = this.forbiddenSale(record).has('base_price') ? 'no lleva precio de venta ni oferta' : 'no lleva oferta';
      plan.issues.push(issueOf(field, 'sale_not_allowed', `Este producto es de «${nature}» y ${what}: la fila no lo cambia.`, 'warning'));
    }
    return undefined;
  }

  /**
   * Whose data each row brings. A row without variants of its own that names
   * a variant of the product, and not the product, is that variant.
   */
  private settle(unit: ProductExistingUnit, record: ProductRecord) {
    const { parsers } = this.deps;
    const isProduct = (row: ImportChosenRow): boolean => {
      const [sku, barcode] = [textKey(row.data.sku), textKey(row.data.barcode)];
      if ((sku && sku === textKey(record.sku)) || (barcode && barcode === textKey(record.barcode))) return true;
      return !record.product_variants.some((v) => (sku && sku === textKey(v.sku)) || (barcode && barcode === textKey(v.barcode)));
    };
    const lone = unit.head && unit.variants.length === 0 && !isProduct(unit.head) ? unit.head : null;
    const listed = lone ? [{ row: lone, item: null }] : unit.variants;
    const taken = new Set<number>();
    const variants = listed.map(({ row, item: read }) => {
      const item = read ?? rowAsVariant(row, record, parsers);
      const single = listed.filter((v) => v.row.id === row.id).length === 1;
      const own = this.variantOf(row, item, single, record, taken);
      if (own) taken.add(own.id);
      return { row, item, single, own };
    });
    return { head: lone ? null : unit.head, variants };
  }

  /** The variant of the product `item` is: by its SKU, its barcode or its attributes. */
  private variantOf(row: ImportChosenRow, item: ParsedVariantItem, single: boolean, record: ProductRecord, taken: ReadonlySet<number>): VariantRecord | undefined {
    const open = record.product_variants.filter((v) => !taken.has(v.id));
    const by = (key: string | null, of: (v: VariantRecord) => string | null) => (key ? open.find((v) => of(v) === key) : undefined);
    const attributes = attributesKey(item.attributes);
    return (
      by(textKey(item.sku), (v) => textKey(v.sku)) ??
      (single ? by(textKey(row.data.sku), (v) => textKey(v.sku)) : undefined) ??
      (single ? by(textKey(row.data.barcode), (v) => textKey(v.barcode)) : undefined) ??
      by(attributes || null, (v) => attributesKey(plainAttributes(v.attributes)))
    );
  }

  private async productPatch(
    head: ImportChosenRow,
    /** The row is also one variant: its SKU and its barcode are of the variant. */
    alsoVariant: boolean,
    record: ProductRecord,
    scope: ImportChosenScope,
    ctx: ApplyCtx,
    refs: References,
    loading: boolean,
    patch: ProductPatch,
  ): Promise<void> {
    const { parsers } = this.deps;
    const plan = patch.byRow.get(head.id) as ImportExistingPlan;
    const { data } = head;
    const cell = (field: string, required = false) => chosenValue(head, field, scope, { required });
    const put = <K extends keyof ProductColumns>(field: string, column: K, next: ProductColumns[K] | undefined, kind: ChangeKind = 'text') => {
      if (next === undefined) return;
      const found = changeOf(field, record[column as keyof ProductRecord], next, kind, true);
      if (found.length === 0) return;
      plan.changes.push(...found);
      patch.data[column] = next;
    };
    /** A cell the reader does not understand is left out: it never clears. */
    const read = <T>(field: string, parse: (value: string) => T | null): T | null | undefined => {
      const value = cell(field);
      return value === undefined || value === null ? value : (parse(cellText(value)) ?? undefined);
    };

    put('name', 'name', text(cell('name', true)) ?? undefined);
    const derived = textKey(data.sku) === textKey(data.barcode);
    if (!alsoVariant) {
      const sku = text(cell('sku', true));
      if (sku && !derived && textKey(sku) !== textKey(record.sku)) put('sku', 'sku', sku);
      put('barcode', 'barcode', read('barcode', text));
    }
    if (ownsProduct(head, alsoVariant, record)) {
      const allowed = <T>(field: SaleField, next: T) => this.saleValue(field, record[field], next, record, plan);
      put('base_price', 'base_price', allowed('base_price', filled(data, 'base_price') ? (parsers.parseMoney(cellText(data.base_price)) ?? undefined) : undefined), 'number');
      const sale = allowed('sale_price', read('sale_price', (value) => parsers.parseMoney(value)));
      const onSale = allowed('is_on_sale', read('is_on_sale', (value) => parsers.parseBoolean(value)));
      put('sale_price', 'sale_price', sale, 'number');
      // Without an offer price there is no offer.
      put('is_on_sale', 'is_on_sale', onSale === null || (sale === null && onSale === undefined) ? false : onSale);
      const { base_price = record.base_price, sale_price = record.sale_price, is_on_sale = record.is_on_sale } = patch.data as unknown as Partial<ProductRecord>;
      try {
        assertProductSaleValid({ base_price, sale_price, is_on_sale }, patch.data as unknown as Partial<ProductRecord>);
      } catch (error) {
        plan.issues.push(issueOf('sale_price', 'invalid_sale_price', refusal(error)));
      }
    }
    put('description', 'description', read('description', text));
    const service = record.product_type === 'service';
    if (!service) put('weight', 'weight', read('weight', (value) => parsers.parseMoney(value)), 'number');

    await this.brandPatch(cell('brand_name'), record, ctx, refs, loading, plan, patch);
    await this.categoriesPatch(cell('category_names'), record, ctx, refs, loading, plan, patch);
    await this.taxesPatch(head, cell('tax_category_names'), record, ctx, loading, plan, patch);
    await this.trackingPatch(head, record, scope, ctx, plan, patch);

    const type = filled(data, 'product_type') ? parseProductTypeCell(data.product_type) : null;
    if (type && type !== record.product_type) {
      plan.issues.push(issueOf('product_type', 'product_type_not_changed', 'El tipo de un producto que ya existe no se cambia desde aquí: se conserva el que tiene.', 'warning'));
    } else if (emptied(head, 'product_type', scope)) {
      plan.issues.push(issueOf('product_type', 'product_type_not_changed', 'La fila trae el tipo vacío: se conserva el que tiene el producto.', 'warning'));
    }
    if (!alsoVariant) this.costNotice(head, record.cost_price, scope, plan);

    const { sku, barcode } = patch.data as { sku?: string; barcode?: string | null };
    if (sku || barcode) plan.issues.push(...(await this.takenIssues({ sku, barcode, product_id: record.id }, ctx)));
  }

  private async brandPatch(
    value: unknown,
    record: ProductRecord,
    ctx: ApplyCtx,
    refs: References,
    loading: boolean,
    plan: ImportExistingPlan,
    patch: ProductPatch,
  ): Promise<void> {
    if (value === undefined) return;
    const name = text(value);
    const found = name ? await refs.byName('brands', name) : null;
    if (found && found.id === record.brand_id) return;
    const changes = changeOf('brand_name', record.brands?.name, name, 'list', true);
    if (changes.length === 0) return;
    if (name && (loading ? found?.state !== 'active' : await this.staysArchived('brands', found, ctx))) {
      plan.issues.push(this.missingReference('brand_name', 'marca', name, found));
      return;
    }
    plan.changes.push(...changes);
    patch.data.brand_id = found?.id ?? null;
  }

  private async categoriesPatch(
    value: unknown,
    record: ProductRecord,
    ctx: ApplyCtx,
    refs: References,
    loading: boolean,
    plan: ImportExistingPlan,
    patch: ProductPatch,
  ): Promise<void> {
    if (value === undefined) return;
    const wanted = names(value);
    const found = await Promise.all(wanted.map((name) => refs.byName('categories', name)));
    const ids = [...new Set(found.flatMap((ref) => ref?.id ?? []))];
    if (found.every(Boolean) && sameSet(ids, record.product_categories.map((c) => c.category_id))) return;
    for (const [i, ref] of found.entries()) {
      if (loading ? ref?.state === 'active' : !(await this.staysArchived('categories', ref, ctx))) continue;
      plan.issues.push(this.missingReference('category_names', 'categoría', wanted[i], ref));
      return;
    }
    plan.changes.push({
      field: 'category_names',
      before: record.product_categories.flatMap((c) => c.categories?.name ?? []).join(', ') || null,
      after: wanted.join(', ') || null,
    });
    patch.category_ids = ids;
  }

  /** One a person archived: the load does not bring it back, so the preview does not promise it. */
  private async staysArchived(kind: 'categories' | 'brands', found: CatalogRef | null, ctx: ApplyCtx): Promise<boolean> {
    if (!found || found.state === 'active') return false;
    return !(await this.deps.undoArchived(ctx.tx, ctx.snapshot.store_id))[kind].has(found.id);
  }

  private missingReference(field: string, noun: string, name: string, found: CatalogRef | null): ImportRowIssue {
    return issueOf(
      field,
      'reference_missing',
      found
        ? `La ${noun} «${found.name}» está ${found.state === 'archived' ? 'archivada' : 'inactiva'}: reactívala o quítala de la fila.`
        : `La ${noun} «${name}» no se creó antes de la carga; vuelve a revisar la tabla.`,
    );
  }

  /**
   * A tax changes only when the person may approve it (T37.5): without that
   * the rest of the row goes on and the row says it. An IVA takes the product
   * out of «Excluido de IVA», as everywhere else; an empty cell never puts it in.
   */
  private async taxesPatch(
    head: ImportChosenRow,
    value: unknown,
    record: ProductRecord,
    ctx: ApplyCtx & Partial<Pick<ImportApplyPageCtx, 'options'>>,
    loading: boolean,
    plan: ImportExistingPlan,
    patch: ProductPatch,
  ): Promise<void> {
    if (value === undefined) return;
    const { store_id, organization_id } = ctx.snapshot;
    const sent = taxNames(value);
    const read = sent.map(await this.deps.taxReader(ctx.tx, store_id, organization_id, sent));
    const error = read.find((reading) => reading.error)?.error;
    if (error) {
      plan.issues.push(issueOf(TAX_FIELD, 'tax_not_found', error));
      return;
    }
    const wanted = [...new Map(read.flatMap(({ tax }) => (tax ? [[tax.id, tax.name] as const] : [])))];
    if (sent.length > 0 && wanted.length === 0) return;
    const ids = wanted.map(([id]) => id);
    const stored = new Map(record.product_tax_assignments.map((t) => [t.tax_category_id, t.is_inclusive]));
    const same = sameSet(ids, [...stored.keys()]);
    if (same && !record.iva_excluded) return;
    const categories = await ctx.tx.tax_categories.findMany({
      where: { id: { in: ids } },
      select: { id: true, name: true, tax_type: true, is_inclusive: true, tax_rates: { select: { is_inclusive: true, store_id: true }, orderBy: { id: 'asc' } } },
    });
    const endsExclusion = record.iva_excluded === true && bringsIva(categories);
    if (same && !endsExclusion) return;
    const listed = (excluded: boolean, taxes: readonly string[]): string | null => [...(excluded ? [IVA_EXCLUDED_LABEL] : []), ...taxes].join(', ') || null;
    const change: ImportExistingChange = {
      field: TAX_FIELD,
      before: listed(record.iva_excluded === true, record.product_tax_assignments.flatMap((t) => t.tax_categories?.name ?? [])),
      after: listed(record.iva_excluded === true && !endsExclusion, wanted.map(([, name]) => name)),
    };
    if (!(loading ? loadChangesTaxes(ctx, head) : canApproveTaxesInContext())) {
      patch.tax_kept = head.id;
      if (!loading) plan.issues.push(TAX_NOT_APPROVED);
      // Shown to somebody who could approve it: the rest of the row is still what that person saw.
      else if (!saysTaxNotApproved(head.issues)) plan.changes.push(change);
      return;
    }
    try {
      assertProductTaxComboValid(categories, { storeId: store_id, existingTaxCategoryIds: [...stored.keys()] });
      await this.deps.services?.assertProductVatAssignmentAllowed(categories);
    } catch (error) {
      plan.issues.push(issueOf(TAX_FIELD, 'tax_not_allowed', refusal(error)));
      return;
    }
    plan.changes.push(change);
    if (endsExclusion) patch.data.iva_excluded = false;
    if (same) return;
    // A tax the product keeps stays included or added as it was.
    const inclusive = new Map(categories.map((category) => [category.id, resolveCatalogInclusiveDefault(category)]));
    patch.taxes = ids.map((tax_category_id) => ({ tax_category_id, is_inclusive: stored.get(tax_category_id) ?? inclusive.get(tax_category_id) ?? false }));
  }

  /** Keeping inventory or not moves stock when there is some: that is decided in the product. */
  private async trackingPatch(
    head: ImportChosenRow,
    record: ProductRecord,
    scope: ImportChosenScope,
    ctx: ApplyCtx,
    plan: ImportExistingPlan,
    patch: ProductPatch,
  ): Promise<void> {
    if (record.product_type !== 'service' && emptied(head, 'track_inventory', scope)) {
      plan.issues.push(issueOf('track_inventory', 'track_inventory_not_changed', 'La fila trae «Controla inventario» vacío: se conserva como está en el producto.', 'warning'));
      return;
    }
    const tracks = filled(head.data, 'track_inventory') ? this.deps.parsers.parseBoolean(cellText(head.data.track_inventory)) : null;
    if (tracks === null || tracks === !!record.track_inventory || record.product_type === 'service') return;
    const why =
      record.product_variants.length > 0
        ? 'tiene variantes'
        : (await ctx.tx.stock_reservations.count({ where: { product_id: record.id, status: 'active' } })) > 0
          ? 'tiene unidades reservadas'
          : !tracks && (await this.baseStock(record.id, ctx)) !== 0
            ? 'tiene existencias'
            : null;
    if (why) {
      plan.issues.push(issueOf('track_inventory', 'track_inventory_not_changed', `«Controla inventario» no se cambia desde aquí porque el producto ${why}: hazlo desde el producto.`, 'warning'));
      return;
    }
    plan.changes.push(...changeOf('track_inventory', !!record.track_inventory, tracks));
    patch.data.track_inventory = tracks;
  }

  private async baseStock(product_id: number, ctx: ApplyCtx): Promise<number> {
    const found = await ctx.tx.stock_levels.aggregate({ where: { product_id, product_variant_id: null }, _sum: { quantity_on_hand: true } });
    return found._sum.quantity_on_hand ?? 0;
  }

  private async variantsPatch(
    head: ImportChosenRow | null,
    variants: ReturnType<ProductsExistingWriter['settle']>['variants'],
    record: ProductRecord,
    scope: ImportChosenScope,
    ctx: ApplyCtx,
    refs: References,
    patch: ProductPatch,
  ): Promise<void> {
    const nextBase = Number(patch.data.base_price ?? record.base_price);
    for (const { row, item, single, own } of variants) {
      const plan = patch.byRow.get(row.id) as ImportExistingPlan;
      // With several variants in one row, or with those of the product, each value says whose it is.
      const label = Object.values(item.attributes).join(' ') || item.name;
      const tag = single && row.id !== head?.id ? '' : `${label}: `;
      const show = (changes: ImportExistingChange[]) =>
        plan.changes.push(...changes.map(({ field, before, after }) => ({ field, before: before === null ? null : `${tag}${before}`, after: after === null ? null : `${tag}${after}` })));
      if (own) await this.variantPatch({ row, item, single, own }, head, record, nextBase, scope, ctx, patch, show);
      else await this.variantAdded({ row, item }, record, nextBase, ctx, patch, show);
    }
    for (const row of new Set(variants.map((variant) => variant.row))) {
      if (row.id !== head?.id) await this.productDataNotice(row, head, record, ctx, refs, patch);
    }
    if (patch.added.length > 0) await this.additionIssues(record, ctx, patch);
  }

  /** The brand, the categories and the taxes are of the product: what the row of a variant says of them changes nothing. */
  private async productDataNotice(row: ImportChosenRow, head: ImportChosenRow | null, record: ProductRecord, ctx: ApplyCtx, refs: References, patch: ProductPatch): Promise<void> {
    const same = (a: unknown, b: unknown): boolean => {
      const [one, other] = [a, b].map((value) => names(value).map(headerKey).sort());
      return JSON.stringify(one) === JSON.stringify(other);
    };
    /** The row says something else than what the product is left with: what its own row says, or what it has. */
    const differs = (field: string, stored: readonly string[]): boolean =>
      filled(row.data, field) && !same(row.data[field], head && filled(head.data, field) ? head.data[field] : stored.join(','));
    const kept: { field: string; label: string }[] = [];
    if (differs('brand_name', [record.brands?.name ?? ''])) kept.push({ field: 'brand_name', label: 'la marca' });
    if (differs('category_names', record.product_categories.flatMap((c) => c.categories?.name ?? []))) {
      // The same categories, written in another way, are found by their name.
      const found = await Promise.all(names(row.data.category_names).map((name) => refs.byName('categories', name)));
      const ids = [...new Set(found.flatMap((ref) => ref?.id ?? []))];
      const own = !(head && filled(head.data, 'category_names'));
      if (!(own && found.every(Boolean) && sameSet(ids, record.product_categories.map((c) => c.category_id)))) kept.push({ field: 'category_names', label: 'la categoría' });
    }
    if (differs(TAX_FIELD, record.product_tax_assignments.flatMap((t) => t.tax_categories?.name ?? []))) kept.push({ field: TAX_FIELD, label: 'el impuesto' });
    if (kept.length === 0) return;
    const what = kept.map(({ label }) => label).join(', ').replace(/, ([^,]*)$/, ' y $1');
    patch.byRow
      .get(row.id)
      ?.issues.push(issueOf(kept[0].field, VARIANT_PRODUCT_DATA_KEPT, `No cambia ${what}: es un dato del producto «${record.name}», no de la variante. Cámbialo en el producto.`, 'warning'));
  }

  private async variantPatch(
    { row, item, single, own }: { row: ImportChosenRow; item: ParsedVariantItem; single: boolean; own: VariantRecord },
    head: ImportChosenRow | null,
    record: ProductRecord,
    nextBase: number,
    scope: ImportChosenScope,
    ctx: ApplyCtx,
    patch: ProductPatch,
    show: (changes: ImportExistingChange[]) => void,
  ): Promise<void> {
    const { parsers } = this.deps;
    const plan = patch.byRow.get(row.id) as ImportExistingPlan;
    const data: VariantColumns = {};
    const put = <K extends keyof VariantColumns>(field: string, column: K, next: VariantColumns[K] | undefined, kind: ChangeKind = 'text') => {
      if (next === undefined) return;
      const found = changeOf(field, own[column as keyof VariantRecord], next, kind, true);
      if (found.length === 0) return;
      show(found);
      data[column] = next;
    };
    const read = <T>(field: string, parse: (value: string) => T | null): T | null | undefined => {
      const value = chosenValue(row, field, scope);
      return value === undefined || value === null ? value : (parse(cellText(value)) ?? undefined);
    };
    const allowed = <T>(field: SaleField, stored: unknown, next: T) => this.saleValue(field, stored, next, record, plan);
    const price = allowed('base_price', own.price_override ?? record.base_price, item.price_override);
    if (price !== undefined) {
      const effective = own.price_override ?? record.base_price;
      // The row of the product already shows the price its variants inherit: one of a variant alone does not.
      const inherited = row.id === head?.id && own.price_override === null && ownsProduct(head, single, record);
      if (!sameNumber(effective, price) && !inherited) show(changeOf('base_price', effective, price, 'number'));
      const next = sameNumber(price, nextBase) ? null : price;
      if (!sameNumber(own.price_override, next)) data.price_override = next;
    }
    if (single) {
      const sku = text(row.data.sku);
      const derived = textKey(sku) === textKey(row.data.barcode);
      // A SKU the tree makes («CAM-S») or the one of the product renames nothing.
      if (sku && !derived && textKey(sku) === textKey(item.sku) && textKey(sku) !== textKey(own.sku) && textKey(sku) !== textKey(record.sku)) put('sku', 'sku', sku);
      put('barcode', 'barcode', read('barcode', text));
      const name = text(row.data.name);
      if (name && row.id !== head?.id && nameKey(name) !== nameKey(record.name) && nameKey(name) !== nameKey(patch.data.name)) put('name', 'name', name);
      const sale = allowed('sale_price', own.sale_price, read('sale_price', (value) => parsers.parseMoney(value)));
      const onSale = allowed('is_on_sale', own.is_on_sale, read('is_on_sale', (value) => parsers.parseBoolean(value)));
      put('sale_price', 'sale_price', sale, 'number');
      put('is_on_sale', 'is_on_sale', onSale === null || (sale === null && onSale === undefined) ? false : onSale);
      this.attributesPatch(item, own, record, plan, data, show);
      this.costNotice(row, own.cost_price, scope, plan);
      if (data.sale_price !== undefined || data.is_on_sale !== undefined || data.price_override !== undefined) {
        const next = { ...own, ...data } as unknown as Pick<VariantRecord, 'is_on_sale' | 'sale_price' | 'price_override'>;
        this.saleIssue(plan, next, Number(next.price_override ?? nextBase));
      }
    }
    const { sku, barcode } = data as { sku?: string; barcode?: string | null };
    if (sku || barcode) plan.issues.push(...(await this.takenIssues({ sku, barcode, product_id: record.id, variant_id: own.id }, ctx)));
    if (Object.keys(data).length > 0) patch.variants.push({ row_id: row.id, id: own.id, data });
    patch.stockSku.set(row.id, String((data.sku as string | undefined) ?? own.sku));
  }

  /** An axis the file writes; the ones it leaves empty tell the variant apart and stay. */
  private attributesPatch(
    item: ParsedVariantItem,
    own: VariantRecord,
    record: ProductRecord,
    plan: ImportExistingPlan,
    data: VariantColumns,
    show: (changes: ImportExistingChange[]) => void,
  ): void {
    // Attributes saved in another shape are not of the importer: they stay.
    if (Array.isArray(own.attributes)) return;
    const stored = plainAttributes(own.attributes);
    const next = { ...stored };
    const changes: ImportExistingChange[] = [];
    for (const [axis, value] of Object.entries(item.attributes)) {
      const key = Object.keys(stored).find((k) => headerKey(k) === headerKey(axis)) ?? axis;
      if (nameKey(stored[key]) === nameKey(value)) continue;
      changes.push(...changeOf(axisField(axis), stored[key], value));
      next[key] = value;
    }
    if (changes.length === 0) return;
    const twin = record.product_variants.find((v) => v.id !== own.id && attributesKey(plainAttributes(v.attributes)) === attributesKey(next));
    if (twin) {
      plan.issues.push(issueOf(changes[0].field, 'variant_repeated', `El producto ya tiene esa variante con el SKU ${twin.sku}.`));
      return;
    }
    show(changes);
    data.attributes = { ...(own.attributes as Prisma.JsonObject | null), ...next };
  }

  private async variantAdded(
    { row, item }: { row: ImportChosenRow; item: ParsedVariantItem },
    record: ProductRecord,
    nextBase: number,
    ctx: ApplyCtx,
    patch: ProductPatch,
    show: (changes: ImportExistingChange[]) => void,
  ): Promise<void> {
    const plan = patch.byRow.get(row.id) as ImportExistingPlan;
    const sku = text(item.sku);
    if (!sku) {
      plan.issues.push(issueOf('sku', 'required', 'Falta el SKU de la variante. Escribe su SKU o su código de barras.'));
      return;
    }
    const allowed = <T>(field: SaleField, stored: unknown, next: T) => this.saleValue(field, stored, next, record, plan);
    const own_price = allowed('base_price', nextBase, item.price_override);
    const price = own_price === undefined || sameNumber(own_price, nextBase) ? null : own_price;
    const sale_price = allowed('sale_price', null, item.sale_price);
    const is_on_sale = allowed('is_on_sale', false, item.is_on_sale);
    show([
      ...changeOf('sku', null, sku),
      ...changeOf('barcode', null, item.barcode),
      ...Object.entries(item.attributes).flatMap(([axis, value]) => changeOf(axisField(axis), null, value)),
      ...changeOf('base_price', null, own_price, 'number'),
    ]);
    if (is_on_sale) this.saleIssue(plan, { is_on_sale: true, sale_price }, Number(price ?? nextBase));
    plan.issues.push(...(await this.takenIssues({ sku, barcode: item.barcode, product_id: record.id, variant_id: 0 }, ctx)));
    patch.added.push({
      row_id: row.id,
      dto: {
        sku,
        name: item.name,
        attributes: item.attributes,
        ...(item.barcode ? { barcode: item.barcode } : {}),
        ...(price === null ? {} : { price_override: price }),
        ...(item.cost_price === undefined ? {} : { cost_price: item.cost_price }),
        ...(is_on_sale === undefined ? {} : { is_on_sale }),
        ...(sale_price === undefined ? {} : { sale_price }),
      } as NewVariant['dto'],
    });
    patch.stockSku.set(row.id, sku);
  }

  private saleIssue(plan: ImportExistingPlan, next: { is_on_sale?: boolean | null; sale_price?: unknown }, price: number): void {
    const sale = Number(next.sale_price ?? 0);
    if (!next.is_on_sale || (sale > 0 && sale < price)) return;
    plan.issues.push(issueOf('sale_price', 'invalid_sale_price', `El precio de oferta de la variante (${sale}) debe ser mayor que 0 y menor que su precio (${price}).`));
  }

  /** What stops a product from getting a variant, said before the load. */
  private async additionIssues(record: ProductRecord, ctx: ApplyCtx, patch: ProductPatch): Promise<void> {
    const { id } = record;
    const why =
      record.state !== 'active' && !patch.reactivates
        ? 'está inactivo: actívalo primero'
        : (await ctx.tx.recipe_items.count({ where: { component_product_id: id } })) > 0
          ? 'es insumo de una receta: quítalo de ella primero'
          : (await ctx.tx.stock_reservations.count({ where: { product_id: id, product_variant_id: null, status: 'active' } })) > 0
            ? 'tiene unidades reservadas: libéralas primero'
            : record.product_variants.length === 0 && (await this.baseStock(id, ctx)) !== 0
              ? 'tiene existencias sin variante: repártelas desde el producto primero'
              : null;
    if (!why) return;
    for (const row_id of new Set(patch.added.map((variant) => variant.row_id))) {
      patch.byRow.get(row_id)?.issues.push(issueOf('sku', 'variant_not_allowed', `No se puede agregar la variante: el producto ${why}.`));
    }
  }

  private costNotice(row: ImportChosenRow, stored: unknown, scope: ImportChosenScope, plan: ImportExistingPlan): void {
    if (Number(stored ?? 0) > 0 && emptied(row, 'cost_price', scope)) {
      plan.issues.push(issueOf('cost_price', 'cost_not_updated', 'La fila trae el costo vacío: el del producto se conserva. Cambia con una compra o un ajuste de inventario.', 'warning'));
      return;
    }
    const cost = filled(row.data, 'cost_price') ? this.deps.parsers.parseMoney(cellText(row.data.cost_price)) : null;
    if (cost === null || sameNumber(cost, stored ?? 0)) return;
    plan.issues.push(
      issueOf('cost_price', 'cost_not_updated', 'El costo de un producto existente no se cambia desde el catálogo: entra con una compra o un ajuste de inventario.', 'warning'),
    );
  }

  // ── Codes somebody else has ────────────────────────────────────────────────

  private async takenIssues(own: { sku?: string | null; barcode?: string | null; product_id: number; variant_id?: number }, ctx: ApplyCtx): Promise<ImportRowIssue[]> {
    const { store_id } = ctx.snapshot;
    const out: ImportRowIssue[] = [];
    const check = async (field: 'sku' | 'barcode', value: string, noun: string) => {
      const equals = { equals: value, mode: 'insensitive' as const };
      const product = await ctx.tx.products.findFirst({
        where: { store_id, state: { not: 'archived' }, [field]: equals, ...(own.variant_id === undefined ? { id: { not: own.product_id } } : {}) },
        select: { name: true },
      });
      const variant = product
        ? null
        : await ctx.tx.product_variants.findFirst({
            where: { products: { store_id, state: { not: 'archived' } }, [field]: equals, ...(own.variant_id ? { id: { not: own.variant_id } } : {}) },
            select: { products: { select: { name: true } } },
          });
      const presentation =
        product || variant || field === 'sku'
          ? null
          : await ctx.tx.product_price_tier_assignments.findFirst({ where: { barcode: value, product: { store_id } }, select: { product: { select: { name: true } } } });
      const owner = product?.name ?? variant?.products?.name ?? presentation?.product?.name;
      if (owner) out.push(issueOf(field, 'key_in_use', `El ${noun} ${value} ya lo usa «${owner}». Escribe otro.`));
    };
    if (own.sku) await check('sku', own.sku, 'SKU');
    if (own.barcode) await check('barcode', own.barcode, 'código de barras');
    return out;
  }

  /** An archived product comes back only while nobody took its address, nor its codes or the ones of its variants. */
  private async reactivationIssues(unit: ProductExistingUnit, record: ProductRecord, patch: ProductPatch, ctx: ApplyCtx): Promise<void> {
    const own = [record, ...record.product_variants];
    const codes = [
      ...own.flatMap(({ sku }) => (sku ? [{ sku: { equals: sku, mode: 'insensitive' as const } }] : [])),
      ...own.flatMap(({ barcode }) => (barcode ? [{ barcode }] : [])),
    ];
    const live = { store_id: ctx.snapshot.store_id, id: { not: record.id }, state: { not: 'archived' as const } };
    const product = await ctx.tx.products.findFirst({ where: { ...live, OR: [{ slug: record.slug }, ...codes] }, select: { name: true } });
    const variant =
      product || codes.length === 0
        ? null
        : await ctx.tx.product_variants.findFirst({ where: { products: live, OR: codes }, select: { products: { select: { name: true } } } });
    const name = product?.name ?? variant?.products?.name;
    if (!name) return;
    patch.byRow.get(unit.rows[0].id)?.issues.push(issueOf('sku', 'key_in_use', `No se puede reactivar: «${name}» ya usa su nombre o sus códigos.`));
  }

  // ── Quantity ───────────────────────────────────────────────────────────────

  /**
   * The quantity of a row goes to its variant, or to the product without
   * variants: a count when the store has it, its initial stock when the row
   * adds it or brings it back. Otherwise the row says why it moves nothing.
   */
  private quantities(
    head: ImportChosenRow | null,
    variants: ReturnType<ProductsExistingWriter['settle']>['variants'],
    record: ProductRecord,
    patch: ProductPatch,
  ): void {
    const productTracks = !!(patch.data.track_inventory ?? record.track_inventory);
    const productCost = Number((patch.units && 'cost_price' in patch.units ? patch.units.cost_price : record.cost_price) ?? 0);
    const tracksOf = (own?: VariantRecord): boolean => own?.track_inventory_override ?? productTracks;
    /** With the quantity and the cost in the unit of its inventory, when it comes back sold by weight. */
    const cells = (row: ImportChosenRow) => (patch.units && row.id === head?.id ? measuredData(row.data) : row.data);
    const costOf = (row: ImportChosenRow): number => this.deps.parsers.parseMoney(cellText(cells(row).cost_price)) ?? 0;
    const finalSku = (v: VariantRecord): string => String((patch.variants.find((p) => p.id === v.id)?.data.sku as string | undefined) ?? v.sku);
    const grows = variants.length > 0 || record.product_variants.length > 0;
    const ofProduct = record.sku ? { product_sku: record.sku } : {};
    for (const [row_id, plan] of patch.byRow) {
      const mine = variants.filter((v) => v.row.id === row_id);
      const row = mine[0]?.row ?? (head?.id === row_id ? head : null);
      if (!row) continue;
      const quantity = this.deps.parsers.parseInteger(cellText(cells(row).stock_quantity));
      const isHead = head?.id === row_id;
      const owners: ImportShownOwner[] = mine
        .filter(({ own, item }) => (!own || patch.reactivates) && text(item.sku))
        .map(({ own, item }) => ({
          sku: own ? finalSku(own) : item.sku,
          name: own?.name ?? item.name,
          tracks: tracksOf(own),
          cost: costOf(row) || Number(own?.cost_price ?? 0),
          product_cost: productCost,
          ...ofProduct,
        }));
      if (patch.reactivates && row_id === [...patch.byRow.keys()][0]) {
        // Its other variants come back with it.
        const named = new Set(variants.flatMap(({ own }) => own?.id ?? []));
        const rest = record.product_variants.filter((v) => !named.has(v.id));
        owners.push(...rest.map((v) => ({ sku: v.sku, name: v.name ?? record.name, tracks: tracksOf(v), cost: Number(v.cost_price ?? 0), product_cost: productCost, ...ofProduct })));
        const sku = text(patch.data.sku) ?? record.sku;
        if (sku) {
          owners.push({
            sku,
            name: record.name,
            tracks: productTracks,
            cost: (isHead && !grows && costOf(row)) || productCost,
            product_cost: 0,
            ...(grows ? { variant_skus: [...record.product_variants.map(finalSku), ...patch.added.flatMap((v) => v.dto.sku ?? [])] } : {}),
          });
        }
      }
      if (owners.length > 0) plan.creates = owners;
      if (quantity === null) continue;

      const single = mine.length === 1 ? mine[0] : null;
      // The quantity of a product whose variants bring theirs is theirs.
      const theirs = mine.length === 0 && variants.some((v) => filled(v.row.data, 'stock_quantity'));
      const note = (code: string, message: string) => {
        if (quantity !== 0 && !theirs) plan.stock_note = { code, message };
      };
      if (!single && (mine.length > 1 || grows)) {
        note(
          mine.length > 1 ? 'multi_variant_cell' : 'variants_without_quantity',
          mine.length > 1
            ? 'La cantidad no se carga: la fila trae varias variantes y no dice de cuál es.'
            : 'La cantidad no se carga: el producto tiene variantes y su inventario va por variante.',
        );
      } else if (!tracksOf(single?.own)) {
        note('stock_not_tracked', 'La cantidad no se carga: este producto no controla inventario.');
      } else if (patch.reactivates || (single && !single.own)) {
        const sku = single ? (single.own ? finalSku(single.own) : single.item.sku) : (text(patch.data.sku) ?? record.sku);
        const owner = owners.find((o) => o.sku === sku);
        if (owner && quantity > 0) owner.quantity = quantity;
        if (!single && sku) patch.stockSku.set(row_id, sku);
      } else {
        const sku = single?.own ? single.own.sku : record.sku;
        if (!sku) note(IMPORT_STOCK_NOT_LOADED, 'La cantidad no se carga: el producto no tiene SKU.');
        else {
          plan.count = { sku, quantity };
          if (!single) patch.stockSku.set(row_id, text(patch.data.sku) ?? sku);
        }
      }
    }
  }
}
