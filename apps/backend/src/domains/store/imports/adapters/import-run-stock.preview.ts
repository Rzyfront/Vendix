import { Prisma } from '@prisma/client';
import { isMeasurableDimension } from '@common/money-kernel/uom-conversion';
import type { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { loadKitchenContext, resolveKitchenFields } from '../../products/services/product-kitchen-fields.util';
import { parseProductTypeCell } from '../../products/services/product-type-cell.util';
import { stockColumnMovement } from '../apply/import-apply.types';
import { importRetriedRuns, leftWithoutStock } from '../common/import-retried-runs';
import { importSplitOtherParts } from '../common/import-split-runs';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { ImportStagingRow } from '../contracts/imports-contract';
import { isChosenRow, shownChanges } from '../match/import-existing-choice';
import { textKey } from '../match/import-existing.core';
import type { ImportMatchRow } from '../match/import-existing.types';
import type { ImportTargetRegistry } from '../registry/import-target-registry';
import { STAGING_IGNORED_TABLE_STATUSES, isStagingTableReplaced } from '../staging/staging.types';
import { BATCHES_KEY } from './inventory-batches/run-batches';
import type { ProductsPreviewGroup } from './products-import-target.adapter';
import { measureOf, stockedOf } from './products-measure';

/**
 * What a run WILL create that can receive stock (odd §18.4.2, u6-22): the
 * products and variants of its Products tables, as the writer's own tree
 * builds them, before anything is written. A stock sheet of the same file is
 * validated against it, and the entries of the initial stock are counted with
 * it. Reads only.
 */

/** A product or variant the run will create. */
export interface RunStockOwner {
  sku: string;
  /** Only variants: SKU of its product, whose batches they all share. */
  product_sku?: string;
  name: string;
  tracks: boolean;
  /** Cost its own row of Products gives it (0 = none). */
  cost: number;
  /** Only variants: cost of its product, the fallback of the stock writer. */
  product_cost: number;
  /** A product whose stock goes by variant: the SKUs of those variants. */
  variant_skus: string[] | null;
  /** The unit its inventory goes in, when it is kept by weight, volume or length (u5-60). */
  stock_unit?: string;
}

/** Quantity of the «Cantidad» column that has one single owner. */
export interface RunColumnStock {
  table_id: string;
  row_id: number;
  row_number: number;
  sku: string;
  quantity: number;
  unit_cost: number | null;
}

export interface RunStockCatalog {
  /** By `textKey` of the SKU. */
  owners: Map<string, RunStockOwner>;
  column: RunColumnStock[];
}

/** Sheets that give a product its first units. */
const STOCK_SHEETS = ['inventory_adjustments', BATCHES_KEY] as const;

/** Movements of a Products table that create records. */
const CREATES: ReadonlySet<string> = new Set(['create', 'upsert']);

/** Statuses of the other part of «Dividir» that leave nothing in the store: it never loads, or it was undone. */
export const PART_WITHOUT_PRODUCTS: ReadonlySet<string> = new Set(['cancelled', 'expired', 'failed', 'reverted']);
/** The ones that already loaded: what counts is in the store. */
export const PART_LOADED: ReadonlySet<string> = new Set(['completed', 'partial', 'reverting', 'partially_reverted']);

interface ProductsTree {
  previewTree(rows: ImportStagingRow[]): Promise<ProductsPreviewGroup[]>;
}

type TreeRow = ImportMatchRow & { table_id: string; reactivates?: boolean };

/**
 * Whether a product the file creates keeps inventory, with the rule of its
 * writer: a service never does, and a prepared dish only when the file asks.
 */
export function newProductTracks(typeCell: unknown, track: boolean | null | undefined): boolean {
  const type = parseProductTypeCell(typeCell);
  if (type === 'service') return false;
  const rule = resolveKitchenFields({ type, trackInventory: track ?? undefined }, null, { isRestaurant: true, stations: [] });
  return rule.trackInventory ?? track ?? true;
}

/** The row will be written: nothing left it out nor rejected it. */
const loads = (row: TreeRow | undefined): boolean =>
  !!row && (row.action === 'create' || row.action === 'update') && row.status !== 'error' && row.status !== 'excluded';

/** The unit of inventory its row was converted to. */
function keptIn(row: TreeRow): Pick<RunStockOwner, 'stock_unit'> {
  const unit = measureOf(row.data)?.stock_unit ?? stockedOf(row.data)?.unit;
  return unit ? { stock_unit: unit } : {};
}

export class ImportRunStockPreview {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly registry: Pick<ImportTargetRegistry, 'get'>,
  ) {}

  async read(storeId: number, runId: number): Promise<RunStockCatalog> {
    const out: RunStockCatalog = { owners: new Map(), column: [] };
    await this.addTables(out, storeId, runId);
    if (!(await this.loadsStockSheet(runId))) return out;
    await this.addOtherPart(out, storeId, runId);
    await this.addRetried(out, storeId, runId);
    return out;
  }

  /** What the Products tables of a run create. */
  private async addTables(out: RunStockCatalog, storeId: number, runId: number): Promise<void> {
    const products = this.registry.get('products') as unknown as Partial<ProductsTree> | undefined;
    if (typeof products?.previewTree !== 'function') return;
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: runId, target_key: 'products' },
      select: { id: true, status: true, movement: true, decided_by: true, column_map: true },
      orderBy: { id: 'asc' },
    })) as { id: bigint; status: string; movement: string | null; decided_by: unknown; column_map: unknown }[];
    for (const table of tables) {
      if (STAGING_IGNORED_TABLE_STATUSES.includes(table.status) || isStagingTableReplaced(table)) continue;
      const creates = !table.movement || CREATES.has(table.movement);
      const rows = await this.rowsOf(storeId, runId, table.id);
      // «Actualizar» creates nothing, but it brings back what an undo archived.
      if (!creates && !rows.some((row) => row.reactivates)) continue;
      const byId = new Map(rows.map((row) => [row.id, row]));
      const groups = await products.previewTree(rows);
      const parents = await this.storeProducts(storeId, groups);
      const { isRestaurant } = await loadKitchenContext(
        this.prisma,
        groups.map(({ node }) => ({ type: parseProductTypeCell(node.product_type) })),
        storeId,
      );
      const initial = stockColumnMovement(table.column_map) === 'initial_stock';
      for (const row of rows) this.addChosen(out, String(table.id), row, initial);
      for (const group of groups) {
        const head = byId.get(group.head_row_id);
        // What the store already had is in the file as a change, not as something new.
        if (head && (isChosenRow(head) || (!creates && !head.reactivates))) continue;
        // The writer rejects a new dish outside a restaurant.
        const rejected =
          !isRestaurant && !group.node.store_parent_id && parseProductTypeCell(group.node.product_type) === 'prepared';
        if (!rejected) this.addGroup(out, String(table.id), group, byId, parents, initial);
      }
    }
  }

  /**
   * «Dividir» (§12.1): the products go in part 1 and their stock sheet may be
   * in part 2, so the products of the other part count here too, with the cost
   * the file gives them. Before it loads, as its preview says; once it did,
   * only what it left in the store.
   */
  private async addOtherPart(out: RunStockCatalog, storeId: number, runId: number): Promise<void> {
    const db = this.prisma.withoutScope() as never;
    const [other] = await importSplitOtherParts(db, storeId, runId);
    if (!other || PART_WITHOUT_PRODUCTS.has(other.status)) return;
    const file: RunStockCatalog = { owners: new Map(), column: [] };
    await this.addTables(file, storeId, other.id);
    const created = PART_LOADED.has(other.status) ? await this.createdSkus(storeId, other.id) : null;
    for (const [key, owner] of file.owners) {
      if (!out.owners.has(key) && (!created || created.has(key))) out.owners.set(key, owner);
    }
  }

  /** Whether some sheet of the run may give a product its first units. */
  private async loadsStockSheet(runId: number): Promise<boolean> {
    const sheets = (await this.prisma.import_tables.findMany({
      where: { run_id: runId, target_key: { in: [...STOCK_SHEETS] }, movement: 'initial_stock' },
      select: { status: true, decided_by: true },
    })) as { status: string; decided_by: unknown }[];
    return sheets.some((t) => !STAGING_IGNORED_TABLE_STATUSES.includes(t.status) && !isStagingTableReplaced(t));
  }

  /**
   * «Corregir ahora» copies only the rows that failed: the products loaded
   * well, so their sheet stays in the import before. The ones still waiting
   * for their initial stock count here as the load finds them
   * ({@link leftWithoutStock}), with the name, unit and cost of the store.
   */
  private async addRetried(out: RunStockCatalog, storeId: number, runId: number): Promise<void> {
    const db = this.prisma.withoutScope() as never;
    const store = { store_id: storeId };
    const family = await importRetriedRuns(db, storeId, runId);
    if (family.retried.length === 0) return;
    const asked = importScopedSql`SELECT lower(btrim(r."data" ->> 'sku')) FROM "import_staging_rows" r JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
      WHERE r."run_id" = ${runId} AND ${tenantSql(store, 'r')} AND t."target_key" = ANY(${[...STOCK_SHEETS]}::text[]) AND t."movement" = 'initial_stock' AND r."excluded" = false`;
    const found = await importScopedQueryRaw<
      { sku: string; product_sku: string | null; name: string; tracks: boolean | null; cost: string | null; product_cost: string | null; variant_skus: string[] | null; unit: string | null; dimension: string | null }[]
    >(
      db,
      importScopedSql`
        SELECT p."sku", NULL AS product_sku, p."name", p."track_inventory" AS tracks, p."cost_price"::text AS cost, NULL AS product_cost,
          (SELECT array_agg(v."sku" ORDER BY v."id") FROM "product_variants" v WHERE v."product_id" = p."id") AS variant_skus, u."code" AS unit, u."dimension"::text AS dimension
        FROM "products" p LEFT JOIN "units_of_measure" u ON u."id" = p."stock_uom_id"
        WHERE ${tenantSql(store, 'p')} AND p."state"::text <> 'archived' AND lower(btrim(p."sku")) IN (${asked})
          AND ${leftWithoutStock(storeId, family, 'products', Prisma.sql`p."id"`)}
        UNION ALL
        SELECT v."sku", p."sku", COALESCE(v."name", p."name"), COALESCE(v."track_inventory_override", p."track_inventory"), v."cost_price"::text, p."cost_price"::text,
          NULL, u."code", u."dimension"::text
        FROM "product_variants" v JOIN "products" p ON p."id" = v."product_id" LEFT JOIN "units_of_measure" u ON u."id" = p."stock_uom_id"
        WHERE ${tenantSql(store, 'p')} AND p."state"::text <> 'archived' AND lower(btrim(v."sku")) IN (${asked})
          AND ${leftWithoutStock(storeId, family, 'product_variants', Prisma.sql`v."id"`)}`,
    );
    for (const { sku, product_sku, name, tracks, cost, product_cost, variant_skus, unit, dimension } of found) {
      const key = textKey(sku);
      if (!key || out.owners.has(key)) continue;
      out.owners.set(key, {
        sku, name, tracks: !!tracks, cost: Number(cost ?? 0), product_cost: Number(product_cost ?? 0), variant_skus,
        ...(product_sku ? { product_sku } : {}),
        ...(unit && isMeasurableDimension(dimension) ? { stock_unit: unit } : {}),
      });
    }
  }

  /** `textKey` of the SKUs a run created that are still in the store. */
  private async createdSkus(storeId: number, runId: number): Promise<Set<string>> {
    const store = { store_id: storeId };
    const found = await importScopedQueryRaw<{ sku: string | null }[]>(
      this.prisma.withoutScope() as never,
      importScopedSql`
        SELECT p."sku" FROM "import_run_items" i JOIN "products" p ON p."id" = i."entity_id"
        WHERE i."run_id" = ${runId} AND ${tenantSql(store, 'i')} AND i."entity" = 'products' AND i."action" = 'created'
          AND ${tenantSql(store, 'p')} AND p."state"::text <> 'archived'
        UNION ALL
        SELECT v."sku" FROM "import_run_items" i JOIN "product_variants" v ON v."id" = i."entity_id"
        JOIN "products" p ON p."id" = v."product_id"
        WHERE i."run_id" = ${runId} AND ${tenantSql(store, 'i')} AND i."entity" = 'product_variants' AND i."action" = 'created'
          AND ${tenantSql(store, 'p')} AND p."state"::text <> 'archived'`,
    );
    return new Set(found.flatMap((r) => textKey(r.sku) ?? []));
  }

  /** What a repeated product the person chose to change adds, or brings back (§18.4.3). */
  private addChosen(out: RunStockCatalog, tableId: string, row: TreeRow, initial: boolean): void {
    if (!isChosenRow(row) || !loads(row)) return;
    for (const { quantity, variant_skus, ...owner } of shownChanges(row.raw)?.creates ?? []) {
      const key = textKey(owner.sku);
      if (key && !out.owners.has(key)) out.owners.set(key, { ...owner, variant_skus: variant_skus ?? null, ...keptIn(row) });
      if (!initial || !owner.tracks || !((quantity ?? 0) > 0)) continue;
      out.column.push({ table_id: tableId, row_id: row.id, row_number: row.row_number, sku: owner.sku, quantity: quantity as number, unit_cost: owner.cost || null });
    }
  }

  private addGroup(
    out: RunStockCatalog,
    tableId: string,
    group: ProductsPreviewGroup,
    byId: ReadonlyMap<number, TreeRow>,
    parents: ReadonlyMap<number, { tracks: boolean; cost: number }>,
    initial: boolean,
  ): void {
    const { node } = group;
    const head = byId.get(group.head_row_id);
    const parent = node.store_parent_id ? parents.get(node.store_parent_id) : undefined;
    // A product with an error loads with none of its variants.
    if (!parent && (!head || head.status === 'error' || head.action === 'error')) return;
    const tracks = parent ? parent.tracks : newProductTracks(node.product_type, node.track_inventory);
    const productCost = parent ? parent.cost : (node.cost_price ?? 0);
    // A product with variants is not sold by weight from a file, whatever its row says.
    const unit = head && (node.variants.length === 0 || stockedOf(head.data)) ? keptIn(head) : {};
    const add = (owner: RunStockOwner) => {
      const key = textKey(owner.sku);
      if (key && !out.owners.has(key)) out.owners.set(key, { ...owner, ...unit });
    };
    const stock = (row: TreeRow, sku: string, quantity: number | undefined, cost: number | undefined) => {
      if (!initial || !sku || !tracks || !((quantity ?? 0) > 0)) return;
      out.column.push({
        table_id: tableId,
        row_id: row.id,
        row_number: row.row_number,
        sku,
        quantity: quantity as number,
        unit_cost: cost ?? null,
      });
    };

    if (!node.store_parent_id && loads(head) && head && (head.action === 'create' || head.reactivates)) {
      const withVariants = node.variants.length > 0;
      add({
        sku: node.sku,
        name: node.name,
        tracks,
        cost: productCost,
        product_cost: 0,
        variant_skus: withVariants ? node.variants.map((v) => v.sku).filter(Boolean) : null,
      });
      if (!withVariants) stock(head, node.sku, node.stock_quantity, node.cost_price);
    }
    node.variants.forEach((variant, i) => {
      const row = byId.get(group.variant_row_ids[i]);
      if (!row || !loads(row) || isChosenRow(row) || !variant.sku) return;
      add({
        sku: variant.sku,
        ...(node.sku ? { product_sku: node.sku } : {}),
        name: variant.name || node.name,
        tracks,
        cost: variant.cost_price ?? 0,
        product_cost: productCost,
        variant_skus: null,
      });
      // One cell with several variants («S;M;L») does not say whose the quantity is.
      if (group.variant_row_ids.filter((id) => id === row.id).length === 1) {
        stock(row, variant.sku, variant.stock_quantity, variant.cost_price);
      }
    });
  }

  /** The rows of a table that build its tree (the ones `previewTree` needs whole). */
  private async rowsOf(storeId: number, runId: number, tableId: bigint): Promise<TreeRow[]> {
    const found = await importScopedQueryRaw<
      {
        id: bigint | number;
        row_number: number;
        row_ref: string;
        action: string;
        status: string;
        matched_by: string | null;
        data: Record<string, unknown> | null;
        reactivates: boolean;
        shown: unknown;
      }[]
    >(
      this.prisma.withoutScope() as never,
      importScopedSql`
        SELECT r."id", r."row_number", r."row_ref", r."action", r."status", r."matched_by", r."data" - 'description' AS data,
          r."raw" -> 'shown' AS shown,
          COALESCE(r."errors" @> '[{"field": "sku", "code": "will_reactivate"}]'::jsonb, false) AS reactivates
        FROM "import_staging_rows" r
        WHERE ${tenantSql({ store_id: storeId }, 'r')} AND r."run_id" = ${runId} AND r."table_id" = ${tableId}
          AND r."excluded" = false AND r."status" <> 'excluded'
          AND (r."action" <> 'skip' OR r."matched_by" IS NOT NULL)
        ORDER BY r."id"`,
    );
    return found.map((r) => ({
      id: Number(r.id),
      table_id: String(tableId),
      row_ref: r.row_ref,
      row_number: Number(r.row_number),
      data: r.data ?? {},
      action: r.action as ImportStagingRow['action'],
      status: r.status as ImportStagingRow['status'],
      issues: [],
      matched_by: r.matched_by,
      reactivates: r.reactivates,
      raw: { shown: r.shown },
    }));
  }

  /** Products of the store the file only adds variants to. */
  private async storeProducts(
    storeId: number,
    groups: readonly ProductsPreviewGroup[],
  ): Promise<Map<number, { tracks: boolean; cost: number }>> {
    const ids = [...new Set(groups.flatMap((g) => g.node.store_parent_id ?? []))];
    if (ids.length === 0) return new Map();
    const found = await importScopedQueryRaw<{ id: number; tracks: boolean | null; cost: string | null }[]>(
      this.prisma.withoutScope() as never,
      importScopedSql`SELECT p."id", p."track_inventory" AS tracks, p."cost_price"::text AS cost FROM "products" p
        WHERE ${tenantSql({ store_id: storeId }, 'p')} AND p."id" = ANY(${ids}::int[])`,
    );
    return new Map(found.map((p) => [Number(p.id), { tracks: !!p.tracks, cost: Number(p.cost ?? 0) }]));
  }
}
