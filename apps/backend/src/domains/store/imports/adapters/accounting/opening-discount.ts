import { OPENING_SOURCE_TYPE } from '../../../accounting/journal-entries/journal-entries.service';
import { importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { query, type Db } from './accounting-table-reader';
import { OPENING_VALUES } from './opening-balances.plan';

/**
 * Whether a live opening balance was loaded later WITHOUT what these items had
 * already recorded («Descontar lo ya registrado», §6.4): undoing them leaves
 * the books short of the file. Items of the opening portfolio (entry in their
 * receipt) and of the initial stock (entry of their adjustment).
 */
export async function discountedByOpening(db: Db, run: { id: number; store_id: number }, item_ids: readonly number[]): Promise<boolean> {
  if (item_ids.length === 0) return false;
  // Almost no store has one: the items are read only then.
  const openings = await query<{ id: number }>(
    db,
    importScopedSql`SELECT DISTINCT b."id" FROM "import_runs" r
        JOIN "accounting_entries" b ON b."organization_id" = r."organization_id" AND b."source_type" = ${OPENING_SOURCE_TYPE} AND b."status" = 'posted'
          -- The balance of this same import never discounts what it brings: that is D17 (§6.4).
          AND b."source_id" <> r."id"
        JOIN "import_decisions" d ON d."organization_id" = b."organization_id" AND d."run_id" = b."source_id"
          AND d."kind" = 'opening_double_count' AND d."status" = 'resolved' AND d."chosen" ->> 'value' = ${OPENING_VALUES.discount}
        WHERE r."id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'r')}`,
  );
  if (openings.length === 0) return false;
  const [found] = await query<{ discounted: boolean }>(
    db,
    importScopedSql`WITH items AS (
        SELECT i."id", i."organization_id", (i."receipt" ->> 'opening_entry_id')::int AS entry_id FROM "import_run_items" i
        WHERE i."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'i')} AND i."id" = ANY(${item_ids.map(BigInt)}::bigint[])
      ), recorded AS (
        SELECT e."id", e."organization_id", e."accounting_entity_id" FROM items i
          JOIN "accounting_entries" e ON e."organization_id" = i."organization_id" AND e."id" = i.entry_id
        UNION ALL
        SELECT e."id", e."organization_id", e."accounting_entity_id" FROM items i
          JOIN "import_run_effects" f ON f."item_id" = i."id" AND f."run_id" = ${run.id} AND f."kind" = 'inventory_adjustment'
          JOIN "inventory_adjustments" a ON a."id" = f."ref_id" AND a."organization_id" = i."organization_id" AND a."adjustment_type"::text = 'initial_load'
          JOIN "accounting_entries" e ON e."organization_id" = i."organization_id" AND e."source_type" = 'inventory.adjusted' AND e."source_id" = a."id"
      )
      SELECT EXISTS (SELECT 1 FROM recorded e
        JOIN "accounting_entries" b ON b."id" = ANY(${openings.map((o) => Number(o.id))}::int[]) AND b."organization_id" = e."organization_id"
          AND b."accounting_entity_id" = e."accounting_entity_id" AND b."id" > e."id") AS discounted`,
  );
  return !!found?.discounted;
}
