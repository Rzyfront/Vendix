import { Prisma } from '@prisma/client';
import { importSourceModule } from '../contracts/imports-contract';
import { importScopedQueryRaw, importScopedSql, tenantSql } from './import-tenant-sql';

/**
 * What an import must know of the ones it retries («Corregir ahora»): the
 * products they created and left without their initial stock. «Revisar» and
 * the load ask the same here. Reads only.
 */

interface RawReader {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
}

export interface ImportRetriedRuns {
  /** The runs this one retries, of any generation, without it. */
  retried: number[];
  /** `inventory_movements.source_module` of this run and of the ones it retries. */
  marks: string[];
}

/** This import and the ones it retries. */
export async function importRetriedRuns(db: RawReader, store_id: number, run_id: number): Promise<ImportRetriedRuns> {
  const found = await importScopedQueryRaw<{ id: number | bigint; public_id: string }[]>(
    db,
    importScopedSql`WITH RECURSIVE "up" AS (
        SELECT r."id", r."public_id", r."parent_run_id" FROM "import_runs" r WHERE r."id" = ${run_id} AND ${tenantSql({ store_id }, 'r')}
        UNION SELECT p."id", p."public_id", p."parent_run_id" FROM "import_runs" p JOIN "up" u ON p."id" = u."parent_run_id" WHERE ${tenantSql({ store_id }, 'p')}
      ) SELECT "id", "public_id"::text AS public_id FROM "up"`,
  );
  return {
    retried: found.map((r) => Number(r.id)).filter((id) => id !== run_id),
    marks: found.map((r) => importSourceModule(r.public_id)),
  };
}

/**
 * The product `p` (or its variant `id`) was created by an import this one
 * retries, and nobody else moved its stock: the rows that failed there may
 * still give it its initial stock. What this import and the ones it retries
 * already loaded (`marks`: another warehouse, another variant, another page)
 * does not count: a position that has its stock is not loaded again. Once
 * anything else moved it, nobody touches it, as with any product of the store
 * (§18.4.2).
 */
export function leftWithoutStock(store_id: number, { retried, marks }: ImportRetriedRuns, entity: 'products' | 'product_variants', id: Prisma.Sql): Prisma.Sql {
  if (retried.length === 0) return Prisma.sql`false`;
  return Prisma.sql`(EXISTS (SELECT 1 FROM "import_run_items" was
      WHERE was."run_id" = ANY(${[...retried]}::int[]) AND ${tenantSql({ store_id }, 'was')}
        AND was."entity" = ${entity} AND was."entity_id" = ${id} AND was."action" = 'created')
    AND NOT EXISTS (SELECT 1 FROM "inventory_movements" moved WHERE moved."product_id" = p."id"
      AND (moved."source_module" IS NULL OR moved."source_module" <> ALL(${[...marks]}::text[])))
    AND NOT EXISTS (SELECT 1 FROM "stock_levels" had WHERE had."product_id" = p."id" AND had."quantity_on_hand" <> 0
      AND NOT EXISTS (SELECT 1 FROM "inventory_movements" own_move WHERE own_move."product_id" = p."id" AND own_move."to_location_id" = had."location_id"
        AND own_move."product_variant_id" IS NOT DISTINCT FROM had."product_variant_id" AND own_move."source_module" = ANY(${[...marks]}::text[]))))`;
}
