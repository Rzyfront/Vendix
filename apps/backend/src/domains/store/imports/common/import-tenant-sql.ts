import { Prisma } from '@prisma/client';

/**
 * Mandatory tenant for every importer query that the scoped Prisma services
 * do not reach (odd/tasks/importador-universal.md §4.5): `$transaction`
 * (it goes to the unscoped base client), raw SQL, `upsert`,
 * `findFirstOrThrow` and `findUniqueOrThrow`.
 *
 * - Compile time: a scope without exactly one of `store_id` /
 *   `organization_id` does not type-check, and the raw runners only accept an
 *   `ImportScopedSql` (built by `importScopedSql`), never a plain `Prisma.sql`.
 * - Run time: a missing or invalid tenant, a query whose template does not
 *   interpolate a `tenantSql` fragment, or an unbranded query throws
 *   `ImportTenantScopeError` before touching the database.
 */
export type ImportTenantScope =
  | { store_id: number; organization_id?: never }
  | { organization_id: number; store_id?: never };

type TenantColumn = 'store_id' | 'organization_id';

export class ImportTenantScopeError extends Error {
  constructor(message: string) {
    super(`Import tenant scope: ${message}`);
    this.name = 'ImportTenantScopeError';
  }
}

declare const SCOPED_BRAND: unique symbol;

/** A raw query that provably carries a tenant predicate. */
export type ImportScopedSql = Prisma.Sql & { readonly [SCOPED_BRAND]: true };

const tenantFragments = new WeakSet<Prisma.Sql>();
const scopedQueries = new WeakSet<Prisma.Sql>();

const IDENTIFIER = /^[a-z_][a-z0-9_]{0,62}$/;

/** `Prisma.Sql` is not exposed as a runtime class by every client build. */
const isSqlObject = (value: unknown): value is Prisma.Sql =>
  typeof value === 'object' && value !== null;

const validId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

function resolveTenant(scope: unknown): { column: TenantColumn; id: number } {
  if (!scope || typeof scope !== 'object') {
    throw new ImportTenantScopeError('a store_id or organization_id is required');
  }
  const { store_id, organization_id } = scope as Record<string, unknown>;
  const hasStore = store_id !== undefined;
  const hasOrg = organization_id !== undefined;
  if (hasStore === hasOrg) {
    throw new ImportTenantScopeError(
      'exactly one of store_id or organization_id is required',
    );
  }
  const column: TenantColumn = hasStore ? 'store_id' : 'organization_id';
  const id = hasStore ? store_id : organization_id;
  if (!validId(id)) {
    throw new ImportTenantScopeError(`${column} must be a positive integer`);
  }
  return { column, id };
}

/** Validates a scope and returns it narrowed (throws otherwise). */
export function assertImportTenantScope(scope: ImportTenantScope): ImportTenantScope {
  resolveTenant(scope);
  return scope;
}

/**
 * `"store_id" = $n` (or `"<alias>"."organization_id" = $n`) with the id bound
 * as a parameter. The only way to produce the fragment `importScopedSql`
 * accepts.
 */
export function tenantSql(scope: ImportTenantScope, alias?: string): Prisma.Sql {
  const { column, id } = resolveTenant(scope);
  if (alias !== undefined && !IDENTIFIER.test(alias)) {
    throw new ImportTenantScopeError(`invalid table alias "${alias}"`);
  }
  const target = alias ? `"${alias}"."${column}"` : `"${column}"`;
  const fragment = Prisma.sql`${Prisma.raw(target)} = ${id}`;
  tenantFragments.add(fragment);
  return fragment;
}

/**
 * Tagged template for importer raw SQL: at least one interpolated value must
 * be a fragment built by `tenantSql`, otherwise it throws.
 */
export function importScopedSql(
  strings: TemplateStringsArray,
  ...values: unknown[]
): ImportScopedSql {
  if (!values.some((v) => isSqlObject(v) && tenantFragments.has(v))) {
    throw new ImportTenantScopeError(
      'raw query without a tenantSql(store_id | organization_id) predicate',
    );
  }
  const query = Prisma.sql(strings, ...(values as Prisma.Sql[]));
  scopedQueries.add(query);
  return query as ImportScopedSql;
}

function assertScoped(query: Prisma.Sql): void {
  if (!isSqlObject(query) || !scopedQueries.has(query)) {
    throw new ImportTenantScopeError('query was not built with importScopedSql');
  }
}

interface RawClient {
  $queryRaw<T = unknown>(query: Prisma.Sql): Promise<T>;
  $executeRaw(query: Prisma.Sql): Promise<number>;
}

/** `$queryRaw` that only accepts a tenant-scoped query. */
export function importScopedQueryRaw<T = unknown>(
  client: Pick<RawClient, '$queryRaw'>,
  query: ImportScopedSql,
): Promise<T> {
  assertScoped(query);
  return client.$queryRaw<T>(query);
}

/** `$executeRaw` that only accepts a tenant-scoped query. */
export function importScopedExecuteRaw(
  client: Pick<RawClient, '$executeRaw'>,
  query: ImportScopedSql,
): Promise<number> {
  assertScoped(query);
  return client.$executeRaw(query);
}

/**
 * Explicit tenant predicate for `upsert` / `findFirstOrThrow` /
 * `findUniqueOrThrow` / `updateMany` where clauses. Throws when `where`
 * already names a different tenant.
 */
export function tenantWhere<W extends object>(
  scope: ImportTenantScope,
  where: W,
): W & Partial<Record<TenantColumn, number>> {
  const { column, id } = resolveTenant(scope);
  const current = (where as Record<string, unknown>)[column];
  if (current !== undefined && current !== id) {
    throw new ImportTenantScopeError(`where already targets another ${column}`);
  }
  return { ...where, [column]: id };
}

interface TxClient {
  $transaction<R>(
    fn: (tx: Prisma.TransactionClient) => Promise<R>,
    options?: {
      maxWait?: number;
      timeout?: number;
      isolationLevel?: Prisma.TransactionIsolationLevel;
    },
  ): Promise<R>;
}

/**
 * `$transaction` with a mandatory tenant: validates the scope before opening
 * it and hands the callback the `tenantSql` fragment to interpolate.
 */
export async function importScopedTx<R>(
  client: TxClient | { $transaction: (...args: never[]) => unknown },
  scope: ImportTenantScope,
  fn: (tx: Prisma.TransactionClient, tenant: Prisma.Sql) => Promise<R>,
  options?: {
    maxWait?: number;
    timeout?: number;
    isolationLevel?: Prisma.TransactionIsolationLevel;
  },
): Promise<R> {
  const tenant = tenantSql(scope);
  const run = (client as TxClient).$transaction.bind(client) as TxClient['$transaction'];
  return options
    ? run((tx) => fn(tx, tenant), options)
    : run((tx) => fn(tx, tenant));
}
