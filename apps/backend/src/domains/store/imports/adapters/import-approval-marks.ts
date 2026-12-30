import { Prisma } from '@prisma/client';
import { GATE_RETRY_BY_REQUESTER } from '../../workflows/gates/approval-gate';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  type ImportTenantScope,
} from '../common/import-tenant-sql';
import type { ImportRunStatus } from '../contracts/imports-contract';
import { STAGING_IGNORED_TABLE_STATUSES } from '../staging/staging.types';

/** Requests closed per stretch. */
export const IMPORT_WITHDRAW_BATCH = 200;

/** Statuses of an import that may still use what it asked for. */
const WAITING_STATUSES: readonly ImportRunStatus[] = ['needs_input', 'ready', 'queued', 'applying', 'partial'];

type Client = Parameters<typeof importScopedQueryRaw>[0] & Parameters<typeof importScopedExecuteRaw>[0];

interface OpenRequest {
  id: number;
  request: unknown;
}

const tablesOf = (request: unknown): string[] => {
  const tables = (request as { import_tables?: unknown } | null)?.import_tables;
  return Array.isArray(tables) ? tables.map(String) : [];
};

/**
 * Leaves in every open request (`request.import_tables`) the import table that
 * needs it. What a request asks for does not say it: the final quantity of an
 * «Ajuste» moves with the stock, and two imports of the same person may need
 * the same request. It is out of the hash, so the request is still found.
 */
export async function markImportRequests(
  db: Client,
  scope: ImportTenantScope,
  requests: readonly OpenRequest[],
  tableId: string,
): Promise<void> {
  const ids = requests.filter(({ request }) => !tablesOf(request).includes(tableId)).map(({ id }) => id);
  if (ids.length === 0) return;
  const mark = JSON.stringify([tableId]);
  await importScopedExecuteRaw(
    db,
    importScopedSql`UPDATE "workflow_approval_gates" AS g
      SET "request" = jsonb_set(g."request", '{import_tables}', COALESCE(g."request" -> 'import_tables', '[]'::jsonb) || ${mark}::jsonb)
      WHERE ${tenantSql(scope, 'g')} AND g."id" = ANY(${ids}::int[]) AND g."status" = 'pending'
        AND NOT COALESCE(g."request" -> 'import_tables' @> ${mark}::jsonb, false)`,
  );
}

/** An import that did not leave its adjustments out may still use the request `g`; `own` = tables that do not count. */
const neededBySomebody = (scope: ImportTenantScope, own: Prisma.Sql): Prisma.Sql => Prisma.sql`EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(g."request" -> 'import_tables') AS other(id)
        JOIN "import_tables" t ON t."id" = other.id::bigint AND ${tenantSql(scope, 't')}
        JOIN "import_runs" r ON r."id" = t."run_id" AND ${tenantSql(scope, 'r')}
        WHERE NOT (${own}) AND r."status"::text = ANY(${[...WAITING_STATUSES]}::text[])
          AND t."status"::text <> ALL(${[...STAGING_IGNORED_TABLE_STATUSES, 'applied', 'failed']}::text[])
          AND NOT EXISTS (
            SELECT 1 FROM "import_decisions" d
            WHERE d."table_id" = t."id" AND ${tenantSql(scope, 'd')} AND d."kind" = 'approval' AND d."status" = 'resolved'
              AND d."chosen" ->> 'value' = 'exclude'))`;

/**
 * Open requests of the person that the table asked for, in order. `needed`:
 * another import that did not leave its adjustments out may still use it.
 */
export async function importRequestsToWithdraw(
  db: Client,
  scope: ImportTenantScope,
  { user_id, table_id, after }: { user_id: number; table_id: string; after: number },
): Promise<{ id: number; store_id: number; needed: boolean }[]> {
  return importScopedQueryRaw<{ id: number; store_id: number; needed: boolean }[]>(
    db,
    importScopedSql`
      SELECT g."id", g."store_id", ${neededBySomebody(scope, Prisma.sql`other.id = ${table_id}`)} AS needed
      FROM "workflow_approval_gates" g
      WHERE ${tenantSql(scope, 'g')} AND g."status" = 'pending' AND g."requested_by_user_id" = ${user_id}
        AND g."request" ->> 'method' = ${GATE_RETRY_BY_REQUESTER} AND g."id" > ${after}
        AND g."request" -> 'import_tables' @> ${JSON.stringify([table_id])}::jsonb
      ORDER BY g."id" LIMIT ${IMPORT_WITHDRAW_BATCH}`,
  );
}

/** How many times the reconciler tries to close one request the load could not close. */
export const IMPORT_WITHDRAW_RETRIES = 5;

/** How long a request stays of the process that took it: one that died while closing it does not keep it. */
const WITHDRAW_TAKEN = Prisma.sql`interval '10 minutes'`;

/** Tries already made (`request.withdraw_tries`) and who is making one (`request.withdraw_taken_at`): both out of its hash. */
const TRIES = Prisma.sql`COALESCE((g."request" ->> 'withdraw_tries')::int, 0)`;
/** With the one of a process that took it and never came back to say how it went. */
const TRIES_MADE = Prisma.sql`(${TRIES} + CASE WHEN g."request" ->> 'withdraw_taken_at' IS NULL THEN 0 ELSE 1 END)`;
const WORTH_A_TRY = Prisma.sql`${TRIES_MADE} < ${IMPORT_WITHDRAW_RETRIES}
        AND COALESCE((g."request" ->> 'withdraw_taken_at')::timestamptz < now() - ${WITHDRAW_TAKEN}, true)`;

/** Takes the request for this process, right before trying to close it; `false` = another one has it, or it had its tries. */
export async function takeRequestToWithdraw(db: Client, scope: ImportTenantScope, id: number): Promise<boolean> {
  const taken = await importScopedExecuteRaw(
    db,
    importScopedSql`UPDATE "workflow_approval_gates" AS g
      SET "request" = g."request" || jsonb_build_object('withdraw_taken_at', now(), 'withdraw_tries', ${TRIES_MADE})
      WHERE ${tenantSql(scope, 'g')} AND g."id" = ${id} AND g."status" = 'pending' AND ${WORTH_A_TRY}`,
  );
  return taken > 0;
}

/** One try that did not close it: it counts, and the next one may take the request. */
export async function countWithdrawTry(db: Client, scope: ImportTenantScope, id: number): Promise<void> {
  await importScopedExecuteRaw(
    db,
    importScopedSql`UPDATE "workflow_approval_gates" AS g
      SET "request" = jsonb_set(g."request" - 'withdraw_taken_at', '{withdraw_tries}', to_jsonb(${TRIES} + 1))
      WHERE ${tenantSql(scope, 'g')} AND g."id" = ${id} AND g."status" = 'pending'`,
  );
}

/**
 * Tables of an import whose adjustments the person left out and that still
 * have an open request nobody else may use: the load could not close it, or
 * the import was cancelled before its job. It only reads: a try counts when it
 * is made ({@link countWithdrawTry}), and one whose turn expired half way counts
 * when the next one takes the request.
 */
export async function importTablesToWithdraw(
  db: Client,
  run: { id: number; store_id: number; organization_id: number; user_id: number },
): Promise<string[]> {
  const scope = { organization_id: run.organization_id };
  const store = { store_id: run.store_id };
  const left = await importScopedQueryRaw<{ id: string }[]>(
    db,
    importScopedSql`SELECT DISTINCT t."id"::text AS id FROM "import_tables" t
      JOIN "import_decisions" d ON d."table_id" = t."id" AND ${tenantSql(store, 'd')}
      WHERE ${tenantSql(store, 't')} AND t."run_id" = ${run.id}
        AND d."kind" = 'approval' AND d."status" = 'resolved' AND d."chosen" ->> 'value' = 'exclude'`,
  );
  if (left.length === 0) return [];
  const own = left.map(({ id }) => id);
  const found = await importScopedQueryRaw<{ import_tables: unknown }[]>(
    db,
    importScopedSql`SELECT g."request" -> 'import_tables' AS import_tables FROM "workflow_approval_gates" g
      WHERE ${tenantSql(scope, 'g')} AND g."status" = 'pending' AND g."requested_by_user_id" = ${run.user_id}
        AND g."request" ->> 'method' = ${GATE_RETRY_BY_REQUESTER} AND ${WORTH_A_TRY}
        AND g."request" -> 'import_tables' ?| ${own}::text[]
        AND NOT ${neededBySomebody(scope, Prisma.sql`other.id = ANY(${own}::text[])`)}`,
  );
  const marked = new Set(found.flatMap(({ import_tables }) => tablesOf({ import_tables })));
  return own.filter((id) => marked.has(id));
}
