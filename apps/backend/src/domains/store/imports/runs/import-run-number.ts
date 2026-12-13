/**
 * Per-store «#N» of an import run (odd/tasks/importador-universal.md §4.6):
 * `pg_advisory_xact_lock(hashtext('import-run-number:' || store_id))` + max + 1,
 * inside the same transaction that inserts the run.
 *
 * The lock MUST be taken in a PREVIOUS statement: in READ COMMITTED each
 * statement takes its data snapshot when it starts, so a lock inside a CTE of
 * the same statement would be waited for after the snapshot and two concurrent
 * creations would read the same MAX. `UNIQUE (store_id, number)` is the net.
 *
 * Shared by `ImportRunsService` and the Postgres spec, so the spec exercises
 * the production SQL.
 */
export const IMPORT_RUN_NUMBER_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtext('import-run-number:' || ($1::int)::text))`;

export const IMPORT_RUN_NEXT_NUMBER_SQL = `SELECT (COALESCE(MAX(number), 0) + 1)::int AS next FROM import_runs WHERE store_id = $1::int`;

/** The raw surface of a Prisma interactive transaction this helper needs. */
export interface ImportRunNumberTx {
  $executeRawUnsafe(query: string, ...values: unknown[]): Promise<unknown>;
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
}

/**
 * Takes the store's lock and returns the next number. Call it inside the
 * transaction that inserts the run: the lock is released on commit/rollback.
 */
export async function nextImportRunNumber(
  tx: ImportRunNumberTx,
  storeId: number,
): Promise<number> {
  await tx.$executeRawUnsafe(IMPORT_RUN_NUMBER_LOCK_SQL, storeId);
  const rows = await tx.$queryRawUnsafe<Array<{ next: number | bigint }>>(
    IMPORT_RUN_NEXT_NUMBER_SQL,
    storeId,
  );
  return Number(rows[0]?.next ?? 1);
}
