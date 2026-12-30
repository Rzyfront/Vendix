import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from './import-tenant-sql';

/**
 * What the two parts of «Dividir en 2 importaciones» (§12.1) must know of each
 * other once they are two runs. Reads only.
 */

/**
 * `import_runs.context` key: tables of the part (ids) that come from a sheet
 * with some parent SKU, written by the cut.
 */
export const IMPORT_SPLIT_PARENT_SKU_KEY = 'split_parent_sku';

interface RawReader {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

/** The other part of the same file: what it created belongs to this import too. Empty for a run that was not divided. */
export async function importSplitOtherParts(db: RawReader, storeId: number, runId: number): Promise<{ id: number; public_id: string; status: string }[]> {
  const found = await importScopedQueryRaw<{ id: number | bigint; public_id: string; status: string }[]>(
    db,
    importScopedSql`SELECT o."id", o."public_id"::text AS public_id, o."status" FROM "import_runs" r
      JOIN "import_runs" o ON o."store_id" = r."store_id" AND o."split_group_id" = r."split_group_id" AND o."id" <> r."id"
      WHERE r."id" = ${runId} AND ${tenantSql({ store_id: storeId }, 'r')}`,
  );
  return found.map((r) => ({ id: Number(r.id), public_id: r.public_id, status: r.status }));
}

/** Which of `productIds` the other part of the same file created. */
export async function importSplitCreatedProducts(db: RawReader, storeId: number, runId: number, productIds: readonly number[]): Promise<Set<number>> {
  if (productIds.length === 0) return new Set();
  const store = { store_id: storeId };
  const found = await importScopedQueryRaw<{ id: number | bigint }[]>(
    db,
    importScopedSql`SELECT DISTINCT i."entity_id" AS id FROM "import_runs" r
      JOIN "import_runs" o ON o."store_id" = r."store_id" AND o."split_group_id" = r."split_group_id" AND o."id" <> r."id"
      JOIN "import_run_items" i ON i."run_id" = o."id" AND i."store_id" = o."store_id"
      WHERE r."id" = ${runId} AND ${tenantSql(store, 'r')} AND i."entity" = 'products' AND i."action" = 'created'
        AND i."entity_id" = ANY(${[...productIds]}::int[])`,
  );
  return new Set(found.map((row) => Number(row.id)));
}

/**
 * Whether the sheet this table is a part of named some parent SKU before it
 * was divided. That changes how EVERY row of the sheet is grouped, so a part
 * left without any of those rows still has to be read the same way. It stops
 * counting once the person unassigns the column.
 */
export async function importSplitNamedParentSku(db: RawReader, storeId: number, tableId: string): Promise<boolean> {
  const [found] = await importScopedQueryRaw<{ yes: boolean }[]>(
    db,
    importScopedSql`SELECT EXISTS (SELECT 1 FROM "import_tables" t
      JOIN "import_runs" r ON r."id" = t."run_id" AND r."store_id" = t."store_id"
      WHERE t."id"::text = ${tableId} AND ${tenantSql({ store_id: storeId }, 't')} AND r."split_group_id" IS NOT NULL
        AND r."context" -> ${IMPORT_SPLIT_PARENT_SKU_KEY}::text @> to_jsonb(t."id"::text)
        AND t."column_map" @> '[{"field": "parent_sku"}]'::jsonb) AS yes`,
  );
  return found?.yes === true;
}
