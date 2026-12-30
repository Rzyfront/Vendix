import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../../common/import-tenant-sql';
import { importTargetEnabled, type ImportTargetKey } from '../../contracts/imports-contract';
import { textKey } from '../../match/import-existing.core';
import { IMPORT_OUTCOME_CODES } from '../../outcomes/import-row-outcomes.types';
import { STAGING_IGNORED_TABLE_STATUSES, STAGING_REPLACED_BY_KEY } from '../../staging/staging.types';

/**
 * Batches a file brings, for the rest of its stock (§18.3, u6-08). The
 * quantity of a product that comes by batches is the sum of them: its
 * «Cantidad» in Products and its rows in a stock sheet say the same units
 * again. Reads only, and only while the batches target is on.
 */

export const BATCHES_KEY = 'inventory_batches' satisfies ImportTargetKey;

/** Rows of a stock sheet left out because the batches of the product are its stock. */
export const STOCK_IN_BATCHES = IMPORT_OUTCOME_CODES.stockInBatches;
/** Batches left out because the person chose the stock without them. */
export const BATCH_NOT_CHOSEN = IMPORT_OUTCOME_CODES.batchNotChosen;
/** Rows of a sheet of batches without units: there is nothing to load. */
export const BATCH_EMPTY = IMPORT_OUTCOME_CODES.batchEmpty;

const NONE: ReadonlySet<string> = new Set();

/**
 * Marks the batches with an error of a product none of whose batches can load,
 * when the person chose the batches: its stock does not load without batch.
 */
export const BATCHES_ONLY = 'batches_only';

/** Tables `t` of batches of a run that are going to be loaded. */
export const liveBatchTables = (): Prisma.Sql =>
  Prisma.sql`t."target_key" = ${BATCHES_KEY} AND t."movement" = 'initial_stock'
    AND t."status" <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES]}::text[])
    AND COALESCE(t."decided_by" ->> ${STAGING_REPLACED_BY_KEY}, '') = ''`;

/**
 * `textKey` of the products and variants whose stock is the one of their
 * batches. A batch that failed while it loaded still counts: its reason is on
 * its row, and the quantity without batch never takes its place in silence.
 * The same of the ones the review rejected, once the person chose the batches
 * ({@link BATCHES_ONLY}).
 */
export async function readBatchedSkus(db: Parameters<typeof importScopedQueryRaw>[0], storeId: number, runId: number | null | undefined): Promise<ReadonlySet<string>> {
  if (!runId || !importTargetEnabled(BATCHES_KEY)) return NONE;
  const found = await importScopedQueryRaw<{ sku: string | null }[]>(
    db,
    importScopedSql`
      SELECT DISTINCT r."data" ->> 'sku' AS sku
      FROM "import_staging_rows" r JOIN "import_tables" t ON t."id" = r."table_id" AND t."run_id" = r."run_id"
      WHERE ${tenantSql({ store_id: storeId }, 'r')} AND r."run_id" = ${runId} AND ${liveBatchTables()}
        AND r."excluded" = false
        AND (r."action" = 'create' OR (r."action" = 'error' AND r."errors" @> ${JSON.stringify([{ code: BATCHES_ONLY }])}::jsonb))`,
  );
  return new Set(found.flatMap(({ sku }) => textKey(sku) ?? []));
}
