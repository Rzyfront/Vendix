import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';

/**
 * Entity of the item where a run writes down the initial loads it took out
 * (§6.5.1, u3-11): it is not a record of the store, so the undo and the
 * counters leave it out.
 */
export const INITIAL_STOCK_REGISTER = 'initial_stock_entries';
export const INITIAL_STOCK_REGISTER_EFFECT = 'relation_link';

/**
 * Whether a period has initial loads taken out by an import that has not
 * published its entries, or that is bringing them back: closing it would leave
 * the month without its inventory (§6.5.1 point 1.3).
 */
export async function periodWaitsForInitialStock(db: Prisma.TransactionClient, organization_id: number, fiscal_period_id: number): Promise<boolean> {
  const found = await importScopedQueryRaw<{ id: bigint }[]>(
    db,
    importScopedSql`SELECT i."id" FROM "import_run_items" i
      JOIN "import_runs" r ON r."id" = i."run_id"
      JOIN "import_run_effects" f ON f."item_id" = i."id" AND f."run_id" = i."run_id" AND f."kind" = ${INITIAL_STOCK_REGISTER_EFFECT}
        AND f."compensated_by_ref_id" IS NULL AND f."ref_status" = 'posted'
      JOIN "accounting_entries" e ON e."id" = f."ref_id" AND e."organization_id" = i."organization_id"
      WHERE ${tenantSql({ organization_id }, 'i')} AND i."entity" = ${INITIAL_STOCK_REGISTER} AND e."fiscal_period_id" = ${fiscal_period_id}
        AND (r."status" = 'reverting' OR NOT EXISTS (SELECT 1 FROM "import_run_items" h
          WHERE h."run_id" = i."run_id" AND h."table_id" = i."table_id" AND h."entity" = 'journal_entries' AND h."action" = 'posted'))
      LIMIT 1`,
  );
  return found.length > 0;
}
