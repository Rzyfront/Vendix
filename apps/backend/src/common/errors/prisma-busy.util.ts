import { Prisma } from '@prisma/client';

/**
 * Prisma error codes that mean "the database is saturated right now, retry":
 *
 * - P2028 — interactive transaction expired (or could not start within
 *   `maxWait`). Prisma rolled it back; nothing it wrote survives.
 * - P2024 — timed out waiting for a free connection in the pool.
 *
 * Neither is a bug in the request, so the client gets a 503 `SYS_BUSY_001`
 * with a retry message instead of a generic 500. Services that wrap errors in
 * their own exception must rethrow these untouched so the global filter can
 * map them.
 */
export const PRISMA_BUSY_CODES: ReadonlySet<string> = new Set(['P2028', 'P2024']);

export function isPrismaBusyError(
  error: unknown,
): error is Prisma.PrismaClientKnownRequestError {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    PRISMA_BUSY_CODES.has(error.code)
  );
}

/** PostgreSQL: `lock_timeout` (55P03) and `statement_timeout` (57014). */
const POSTGRES_TIMEOUT_CODES: ReadonlySet<string> = new Set(['55P03', '57014']);

/**
 * A statement cut by a limit the caller set with `SET LOCAL`. Prisma reports it
 * as P2010 (raw SQL) or P2039 (models) and keeps PostgreSQL's code in `meta`.
 */
export function isPostgresTimeoutError(
  error: unknown,
): error is Prisma.PrismaClientKnownRequestError {
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  const meta = error.meta as
    | { driverAdapterError?: { cause?: { originalCode?: string } } }
    | undefined;
  return POSTGRES_TIMEOUT_CODES.has(
    meta?.driverAdapterError?.cause?.originalCode ?? '',
  );
}
