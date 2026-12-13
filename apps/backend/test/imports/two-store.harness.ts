import { randomUUID } from 'crypto';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import {
  assertDisposableDatabase,
  describeDestructiveE2E,
} from '../../src/testing/destructive-e2e.guard';

/**
 * Two-store harness of the universal importer (odd/tasks/
 * importador-universal.md §4.5, unit u3-01). Every target handler, the runner
 * (u2-05) and the E2E of u5-17 use it WITHOUT editing it.
 *
 * - Store A and store B belong to DIFFERENT organizations; store C belongs to
 *   A's organization (a use in another store of the same organization).
 * - `tx` is a transaction of the base Prisma client with NO store scope: the
 *   same client a writer gets as `ctx.tx` (`$transaction` goes to the
 *   unscoped `baseClient`, `src/prisma/base/base-prisma.service.ts:45-47`).
 *   Whatever a handler writes or reads through it carries the tenant only if
 *   the handler puts it there.
 * - Everything runs in ONE transaction that is ALWAYS rolled back: nothing is
 *   left in the database, even when the spec passes.
 *
 * Real Postgres only, behind the repository guard for database specs:
 *
 *   VENDIX_DESTRUCTIVE_E2E=1 DATABASE_URL=postgresql://…@localhost:5432/vendix_test \
 *     npx jest --config jest.isolated.config.js --runInBand --runTestsByPath <spec>
 *
 * The database needs the current schema (`prisma db push` or
 * `prisma migrate deploy` on the disposable database).
 */

/** `describe` that only runs against a disposable database (skipped otherwise). */
export const describeTwoStores: jest.Describe = describeDestructiveE2E;

export interface HarnessStore {
  organization_id: number;
  store_id: number;
  /** Default inventory location of the store. */
  location_id: number;
  /** A user of the organization (owner of runs and documents). */
  user_id: number;
}

export interface HarnessRun {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  /** One `import_tables` row of the run (items need it). */
  table_id: number;
}

export type HarnessValue =
  | string
  | number
  | boolean
  | Date
  | null
  | Record<string, unknown>
  | unknown[];

export interface TwoStoreHarness {
  /** Unscoped transaction client, like the writers' `ctx.tx`. */
  tx: Prisma.TransactionClient;
  /** Store A (organization 1). */
  a: HarnessStore;
  /** Store B (organization 2, another tenant). */
  b: HarnessStore;
  /** Store C (organization of A). */
  c: HarnessStore;
  /**
   * Inserts one row and returns its `id` (`null` for tables without one).
   * Required columns without a default that `values` omits get a dummy of
   * their type (unique text, 0, first enum label, `{}`, now), so a spec only
   * writes what it asserts on. Foreign keys stay enforced: pass them.
   */
  insert(
    table: string,
    values: Record<string, HarnessValue>,
  ): Promise<number | null>;
  /** A run of `store` with one source and one table, in `completed` by default. */
  createRun(
    store: HarnessStore,
    values?: Record<string, HarnessValue>,
  ): Promise<HarnessRun>;
  /** An `import_reverts` row of `run`; returns its `public_id`. */
  createRevert(
    run: HarnessRun,
    values?: Record<string, HarnessValue>,
  ): Promise<string>;
  /** `SET LOCAL TimeZone` of the harness transaction (e.g. `America/Bogota`). */
  setTimeZone(zone: string): Promise<void>;
}

const ROLLBACK = Symbol('two-store-harness-rollback');

let client: PrismaClient | null = null;
let pool: Pool | null = null;

/** Base client (no scope extensions), shared by the specs of one file. */
function baseClient(): PrismaClient {
  if (!client) {
    assertDisposableDatabase();
    pool = new Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    client = new PrismaClient({ adapter: new PrismaPg(pool) });
  }
  return client;
}

/** Closes the shared client; call it in `afterAll`. */
export async function closeTwoStoreHarness(): Promise<void> {
  await client?.$disconnect();
  await pool?.end().catch(() => undefined);
  client = null;
  pool = null;
}

interface ColumnInfo {
  column_name: string;
  udt_name: string;
  data_type: string;
  required: boolean;
  max_length: number | null;
}

const columnCache = new Map<string, ColumnInfo[]>();
const IDENT = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/;

async function columnsOf(
  tx: Prisma.TransactionClient,
  table: string,
): Promise<ColumnInfo[]> {
  const cached = columnCache.get(table);
  if (cached) return cached;
  const rows = await tx.$queryRaw<ColumnInfo[]>(Prisma.sql`
    SELECT column_name, udt_name, data_type,
      (is_nullable = 'NO' AND column_default IS NULL AND is_identity = 'NO') AS required,
      character_maximum_length AS max_length
    FROM information_schema.columns
    WHERE table_schema = current_schema() AND table_name = ${table}
    ORDER BY ordinal_position`);
  if (rows.length === 0)
    throw new Error(`two-store harness: unknown table "${table}"`);
  columnCache.set(table, rows);
  return rows;
}

let sequence = 0;

/** Dummy value of a required column the spec did not set. */
async function dummyFor(
  tx: Prisma.TransactionClient,
  column: ColumnInfo,
): Promise<HarnessValue> {
  sequence += 1;
  const unique = `h${process.pid}_${Date.now().toString(36)}_${sequence}`;
  if (column.data_type === 'USER-DEFINED') {
    const labels = await tx.$queryRaw<{ label: string }[]>(Prisma.sql`
      SELECT e.enumlabel AS label FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid
      WHERE t.typname = ${column.udt_name} ORDER BY e.enumsortorder LIMIT 1`);
    return labels[0]?.label ?? null;
  }
  switch (column.udt_name) {
    case 'int2':
    case 'int4':
    case 'int8':
    case 'numeric':
    case 'float4':
    case 'float8':
      return 0;
    case 'bool':
      return false;
    case 'json':
    case 'jsonb':
      return {};
    case 'date':
    case 'timestamp':
    case 'timestamptz':
      return new Date();
    case 'uuid':
      return randomUUID();
    default:
      if (column.data_type === 'ARRAY') return [];
      // The tail (sequence) keeps it unique when the column is short.
      return column.max_length
        ? unique.slice(-Math.min(40, column.max_length))
        : unique.slice(0, 40);
  }
}

/** SQL literal cast of a bound value for `udt_name`. */
function castFor(column: ColumnInfo): string {
  if (column.data_type === 'ARRAY')
    return `"${column.udt_name.replace(/^_/, '')}"[]`;
  return `"${column.udt_name}"`;
}

function serialize(value: HarnessValue): unknown {
  if (value instanceof Date) return value.toISOString();
  if (value !== null && typeof value === 'object') return JSON.stringify(value);
  return value;
}

async function insertRow(
  tx: Prisma.TransactionClient,
  table: string,
  values: Record<string, HarnessValue>,
): Promise<number | null> {
  if (!IDENT.test(table))
    throw new Error(`two-store harness: invalid table "${table}"`);
  const columns = await columnsOf(tx, table);
  const known = new Map(columns.map((c) => [c.column_name, c]));
  for (const key of Object.keys(values)) {
    if (!known.has(key))
      throw new Error(`two-store harness: ${table}.${key} does not exist`);
  }
  const row: [ColumnInfo, HarnessValue][] = [];
  for (const column of columns) {
    if (column.column_name in values)
      row.push([column, values[column.column_name]]);
    else if (column.required) row.push([column, await dummyFor(tx, column)]);
  }
  const names = row.map(([c]) => `"${c.column_name}"`).join(', ');
  const params = row.map(([c], i) =>
    c.data_type === 'ARRAY'
      ? `$${i + 1}::${castFor(c)}`
      : `$${i + 1}::text::${castFor(c)}`,
  );
  const hasId = known.has('id');
  const sql =
    row.length === 0
      ? `INSERT INTO "${table}" DEFAULT VALUES${hasId ? ' RETURNING "id"' : ''}`
      : `INSERT INTO "${table}" (${names}) VALUES (${params.join(', ')})${hasId ? ' RETURNING "id"' : ''}`;
  const bound = row.map(([c, v]) =>
    c.data_type === 'ARRAY' ? v : serialize(v),
  );
  if (!hasId) {
    await tx.$executeRawUnsafe(sql, ...bound);
    return null;
  }
  const result = await tx.$queryRawUnsafe<{ id: number | bigint }[]>(
    sql,
    ...bound,
  );
  return Number(result[0].id);
}

async function createStore(
  tx: Prisma.TransactionClient,
  label: string,
  organizationId?: number,
): Promise<HarnessStore> {
  const tag = `${label}-${process.pid}-${Date.now().toString(36)}-${++sequence}`;
  const organization_id =
    organizationId ??
    ((await insertRow(tx, 'organizations', {
      name: `Org ${tag}`,
      slug: `org-${tag}`.toLowerCase(),
      email: `${tag}@harness.test`.toLowerCase(),
    })) as number);
  const store_id = (await insertRow(tx, 'stores', {
    organization_id,
    name: `Store ${tag}`,
    slug: `store-${tag}`.toLowerCase(),
  })) as number;
  const location_id = (await insertRow(tx, 'inventory_locations', {
    organization_id,
    store_id,
    name: `Bodega ${tag}`,
    code: `B-${tag}`.slice(0, 40),
  })) as number;
  const user_id = (await insertRow(tx, 'users', {
    organization_id,
    username: `user-${tag}`.toLowerCase(),
    email: `user-${tag}@harness.test`.toLowerCase(),
    first_name: 'Harness',
    last_name: label,
    password: 'not-a-real-hash',
  })) as number;
  return { organization_id, store_id, location_id, user_id };
}

/**
 * Runs `fn` with stores A, B and C inside one unscoped transaction and rolls
 * it back afterwards (also when `fn` fails). Returns what `fn` returned.
 */
export async function withTwoStores<T>(
  fn: (harness: TwoStoreHarness) => Promise<T>,
  options: { isolationLevel?: Prisma.TransactionIsolationLevel } = {},
): Promise<T> {
  let outcome: { value: T } | null = null;
  try {
    await baseClient().$transaction(
      async (tx) => {
        const a = await createStore(tx, 'A');
        const b = await createStore(tx, 'B');
        const c = await createStore(tx, 'C', a.organization_id);
        let runNumber = 0;
        const harness: TwoStoreHarness = {
          tx,
          a,
          b,
          c,
          insert: (table, values) => insertRow(tx, table, values),
          createRun: async (store, values = {}) => {
            runNumber += 1;
            const now = new Date();
            const id = (await insertRow(tx, 'import_runs', {
              store_id: store.store_id,
              organization_id: store.organization_id,
              user_id: store.user_id,
              number: runNumber,
              status: 'completed',
              applied_at: now,
              completed_at: now,
              undo_until: new Date(now.getTime() + 7 * 24 * 3600 * 1000),
              ...values,
            })) as number;
            const [{ public_id }] = await tx.$queryRaw<{ public_id: string }[]>(
              Prisma.sql`SELECT public_id::text AS public_id FROM import_runs WHERE id = ${id} AND store_id = ${store.store_id}`,
            );
            const source_id = (await insertRow(tx, 'import_sources', {
              run_id: id,
              store_id: store.store_id,
              organization_id: store.organization_id,
              file_name: 'harness.xlsx',
              sha256: 'a'.repeat(64),
              size_bytes: 1,
            })) as number;
            const table_id = (await insertRow(tx, 'import_tables', {
              run_id: id,
              store_id: store.store_id,
              organization_id: store.organization_id,
              source_id,
              table_key: 's1',
            })) as number;
            return {
              id,
              public_id,
              store_id: store.store_id,
              organization_id: store.organization_id,
              table_id,
            };
          },
          createRevert: async (run, values = {}) => {
            const store = [a, b, c].find(
              (s) => s.store_id === run.store_id,
            ) as HarnessStore;
            const id = (await insertRow(tx, 'import_reverts', {
              run_id: run.id,
              store_id: run.store_id,
              organization_id: run.organization_id,
              user_id: store.user_id,
              scope: 'all',
              ...values,
            })) as number;
            const [{ public_id }] = await tx.$queryRaw<{ public_id: string }[]>(
              Prisma.sql`SELECT public_id::text AS public_id FROM import_reverts WHERE id = ${id} AND store_id = ${run.store_id}`,
            );
            return public_id;
          },
          setTimeZone: async (zone) => {
            await tx.$executeRawUnsafe(
              `SELECT set_config('TimeZone', $1, true)`,
              zone,
            );
          },
        };
        outcome = { value: await fn(harness) };
        throw ROLLBACK;
      },
      { timeout: 120_000, maxWait: 30_000, ...options },
    );
  } catch (error) {
    if (error !== ROLLBACK) throw error;
  }
  if (!outcome)
    throw new Error('two-store harness: the callback did not finish');
  return (outcome as { value: T }).value;
}
