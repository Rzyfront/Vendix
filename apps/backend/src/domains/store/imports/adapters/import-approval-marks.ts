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

/**
 * Open requests of the person that the table asked for, in order. `needed`:
 * another import that did not leave its adjustments out may still use it.
 */
export async function importRequestsToWithdraw(
  db: Client,
  scope: ImportTenantScope,
  { user_id, table_id, after }: { user_id: number; table_id: string; after: number },
): Promise<{ id: number; store_id: number; needed: boolean }[]> {
  const ended = [...STAGING_IGNORED_TABLE_STATUSES, 'applied', 'failed'];
  return importScopedQueryRaw<{ id: number; store_id: number; needed: boolean }[]>(
    db,
    importScopedSql`
      SELECT g."id", g."store_id", EXISTS (
        SELECT 1
        FROM jsonb_array_elements_text(g."request" -> 'import_tables') AS other(id)
        JOIN "import_tables" t ON t."id" = other.id::bigint AND ${tenantSql(scope, 't')}
        JOIN "import_runs" r ON r."id" = t."run_id" AND ${tenantSql(scope, 'r')}
        WHERE other.id <> ${table_id} AND r."status"::text = ANY(${[...WAITING_STATUSES]}::text[]) AND t."status"::text <> ALL(${ended}::text[])
          AND NOT EXISTS (
            SELECT 1 FROM "import_decisions" d
            WHERE d."table_id" = t."id" AND ${tenantSql(scope, 'd')} AND d."kind" = 'approval' AND d."status" = 'resolved'
              AND d."chosen" ->> 'value' = 'exclude')
      ) AS needed
      FROM "workflow_approval_gates" g
      WHERE ${tenantSql(scope, 'g')} AND g."status" = 'pending' AND g."requested_by_user_id" = ${user_id}
        AND g."request" ->> 'method' = ${GATE_RETRY_BY_REQUESTER} AND g."id" > ${after}
        AND g."request" -> 'import_tables' @> ${JSON.stringify([table_id])}::jsonb
      ORDER BY g."id" LIMIT ${IMPORT_WITHDRAW_BATCH}`,
  );
}
