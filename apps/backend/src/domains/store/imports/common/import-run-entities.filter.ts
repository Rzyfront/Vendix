import { Prisma } from '@prisma/client';
import {
  type ImportScopedSql,
  type ImportTenantScope,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
} from './import-tenant-sql';

/**
 * «Ver lo importado» (odd/tasks/importador-universal.md §16.5, SP17): the
 * records of a list that one import created or updated, without the undone
 * ones (`import_run_items.revert_status`).
 *
 * `import_run_items.entity_id` has no foreign key (it points to a different
 * table per entity), so Prisma cannot join it, and an import can load 50,000
 * records, more than the values one query accepts. The filter is therefore the
 * runs of consecutive records OF THE STORE that the import touched: in the
 * common case (a load creates its records one after another) one range.
 *
 * The ranges are exact only among the records of the store: the `where` they
 * are added to must already be scoped to that same store.
 */
export type ImportRunEntity = 'products' | 'customers';

export const IMPORT_RUN_ENTITIES: readonly ImportRunEntity[] = ['products', 'customers'];

/** Actions that count as «imported»; `linked`, `stock_set`… only name the record. */
const IMPORTED_ACTIONS = ['created', 'updated'] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Postgres looks a list of ids up by hash, but checks the ranges one after
 * another for every row: thousands of them take seconds. Above this many, the
 * short ones are written as ids while the query still has room for its values
 * (32,767 at most, and the other filters of the list need theirs).
 */
const FEW_RANGES = 20;
const MAX_PARAMS = 28_000;

/** Consecutive records of the store, both ends included. */
export interface ImportRunIdRange {
  from: number;
  to: number;
}

export type ImportRunIdFilter =
  | { id: { in: number[] } }
  | { id: { gte: number; lte: number } }
  | { OR: ({ id: { in: number[] } } | { id: { gte: number; lte: number } })[] };

/** Where the records of the store are listed: the universe the ranges are cut from. */
const STORE_RECORDS: Record<ImportRunEntity, { table: Prisma.Sql; column: Prisma.Sql }> = {
  products: { table: Prisma.raw('"products"'), column: Prisma.raw('"id"') },
  customers: { table: Prisma.raw('"store_users"'), column: Prisma.raw('"user_id"') },
};

/** `SELECT entity_id …`: what the import created or updated and still stands. */
export function importRunEntityIdsSql(
  store_id: number,
  publicId: string,
  entity: ImportRunEntity,
): ImportScopedSql {
  const scope: ImportTenantScope = { store_id };
  return importScopedSql`
    SELECT i."entity_id"
      FROM "import_run_items" i
      JOIN "import_runs" r ON r."id" = i."run_id" AND ${tenantSql(scope, 'r')}
     WHERE ${tenantSql(scope, 'i')}
       AND r."public_id" = ${publicId.toLowerCase()}::uuid
       AND i."entity" = ${entity}
       AND i."entity_id" IS NOT NULL
       AND i."action" IN (${Prisma.join([...IMPORTED_ACTIONS])})
       AND i."revert_status" <> 'reverted'`;
}

function importRunRangesSql(store_id: number, publicId: string, entity: ImportRunEntity): ImportScopedSql {
  const { table, column } = STORE_RECORDS[entity];
  return importScopedSql`
    WITH imported AS (${importRunEntityIdsSql(store_id, publicId, entity)}),
    records AS (
      SELECT DISTINCT t.${column} AS "id" FROM ${table} t WHERE ${tenantSql({ store_id }, 't')}
    ),
    placed AS (
      SELECT s."id",
             s."id" IN (SELECT "entity_id" FROM imported) AS hit,
             row_number() OVER (ORDER BY s."id") AS place
        FROM records s
    ),
    hits AS (
      SELECT "id", place - row_number() OVER (ORDER BY "id") AS run
        FROM placed
       WHERE hit
    )
    SELECT min("id")::int AS "from", max("id")::int AS "to"
      FROM hits
     GROUP BY run
     ORDER BY 1`;
}

/** Prisma condition of the ranges; without any, one that matches nobody. */
export function importRunRangesWhere(ranges: readonly ImportRunIdRange[]): ImportRunIdFilter {
  const single = ranges.filter((r) => r.from === r.to).map((r) => r.from);
  const long = ranges.filter((r) => r.from !== r.to).sort((a, b) => a.to - a.from - (b.to - b.from));
  // Too many ranges: the shortest ones go one by one to the list of ids.
  let params = single.length + long.length * 2;
  while (long.length > FEW_RANGES) {
    const size = long[0].to - long[0].from + 1;
    if (params + size - 2 > MAX_PARAMS) break;
    params += size - 2;
    const { from } = long.shift()!;
    for (let i = 0; i < size; i += 1) single.push(from + i);
  }
  const spans = long.sort((a, b) => a.from - b.from).map((r) => ({ id: { gte: r.from, lte: r.to } }));
  if (spans.length === 0) return { id: { in: single } };
  if (spans.length === 1 && single.length === 0) return spans[0];
  return { OR: [...(single.length ? [{ id: { in: single } }] : []), ...spans] };
}

/**
 * Condition for the list of `entity` in `store_id`. An import of another store,
 * one that does not exist or an unreadable id gives the empty list: never an
 * error that tells whether it exists.
 */
export async function importRunEntitiesWhere(
  client: Parameters<typeof importScopedQueryRaw>[0],
  store_id: number,
  publicId: unknown,
  entity: ImportRunEntity,
): Promise<ImportRunIdFilter> {
  if (typeof publicId !== 'string' || !UUID_RE.test(publicId)) return importRunRangesWhere([]);
  const rows = await importScopedQueryRaw<ImportRunIdRange[]>(
    client,
    importRunRangesSql(store_id, publicId, entity),
  );
  return importRunRangesWhere(rows.map((r) => ({ from: Number(r.from), to: Number(r.to) })));
}
