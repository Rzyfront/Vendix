import { Prisma } from '@prisma/client';
import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';

type Db = Prisma.TransactionClient;

/**
 * Imports that count as one (PERLA-U311 N2): an import and the ones made from
 * it with «Reintentar filas con error», of any generation. A sheet that the
 * child loads replaces the same initial stock as the ones the original loaded.
 */
const familySql = (run_id: number, organization_id: number): Prisma.Sql =>
  Prisma.sql`WITH RECURSIVE "up" AS (
      SELECT r."id", r."parent_run_id" FROM "import_runs" r WHERE r."id" = ${run_id} AND ${tenantSql({ organization_id }, 'r')}
      UNION SELECT p."id", p."parent_run_id" FROM "import_runs" p JOIN "up" u ON p."id" = u."parent_run_id" WHERE ${tenantSql({ organization_id }, 'p')}
    ), "family" AS (
      SELECT u."id" FROM "up" u WHERE u."parent_run_id" IS NULL
      UNION SELECT c."id" FROM "import_runs" c JOIN "family" f ON c."parent_run_id" = f."id" WHERE ${tenantSql({ organization_id }, 'c')}
    )`;

/** Condition of a query over `alias`: its row is of an import of the family. */
export const inRunFamily = (alias: string, run: { id: number; organization_id: number }): Prisma.Sql =>
  Prisma.sql`${Prisma.raw(`"${alias}"`)}."run_id" IN (${familySql(run.id, run.organization_id)} SELECT "id" FROM "family")`;

/** Every import of the family, the original first. */
export async function runFamily(db: Db, run: { id: number; organization_id: number }): Promise<number[]> {
  const found = await importScopedQueryRaw<{ id: number }[]>(
    db,
    importScopedSql`${familySql(run.id, run.organization_id)}
      SELECT r."id" FROM "import_runs" r JOIN "family" f ON f."id" = r."id" WHERE ${tenantSql({ organization_id: run.organization_id }, 'r')} ORDER BY r."id"`,
  );
  return found.map((r) => Number(r.id));
}
