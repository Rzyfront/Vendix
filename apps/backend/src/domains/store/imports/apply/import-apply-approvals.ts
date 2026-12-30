import { importScopedQueryRaw, importScopedSql, tenantSql } from '../common/import-tenant-sql';
import type { ImportTargetRegistry } from '../registry/import-target-registry';
import { IMPORT_LIMITS } from '../contracts/import-decisions';
import {
  IMPORT_CHOSEN_STOCK_MOVEMENT,
  hasChoiceHooks,
  isChosenRow,
  shownChanges,
  shownCountRow,
} from '../match/import-existing-choice';
import type { ImportMatchRow } from '../match/import-existing.types';
import type { ImportTargetKey, MovementKind } from '../contracts/imports-contract';
import { STAGING_IGNORED_TABLE_STATUSES, STAGING_REPLACED_BY_KEY } from '../staging/staging.types';
import type { ImportApplyDb, ImportApplyRepository, ImportApplyTableRow } from './import-apply.repository';
import { isApplyCapableHandler, isImportApprovalRequiredError, type ImportApplyHandler } from './import-apply.types';

/**
 * Approvals of a load (SP21, §5.3.2), asked the same way by the job before it
 * writes a table and by the reconciler while the import waits: the two must
 * agree on what is asked, or the load would never go on.
 */

/** Target of the rows a quantity column derives. */
export const STOCK_TARGET: ImportTargetKey = 'inventory_adjustments';
/** Targets whose rows are the adjustment itself. */
const ADJUSTMENT_TARGETS: readonly ImportTargetKey[] = [STOCK_TARGET, 'org_inventory_adjustments', 'inventory_batches'];
export const STOCK_MOVEMENTS: ReadonlySet<MovementKind> = new Set(['initial_stock', 'stock_count', 'stock_adjustment']);

/** A quantity column of the table writes stock. */
export const writesColumnStock = (table: Pick<ImportApplyTableRow, 'column_movements'>): boolean =>
  table.column_movements.some((m) => STOCK_MOVEMENTS.has(m));

/** Handler of the stock rows a page derives; `null` when it is not registered. */
export function importStockHandler(registry: Pick<ImportTargetRegistry, 'has' | 'get'>): ImportApplyHandler | null {
  const handler = registry.has(STOCK_TARGET) ? registry.get(STOCK_TARGET) : null;
  return isApplyCapableHandler(handler) ? handler : null;
}

export type ImportApprovalRequest = (rows: ImportMatchRow[]) => Promise<unknown>;

/** «Excluir conteos y ajustes» in the `approval` card of a table. */
export const importAdjustmentsExcluded = (decisions: Partial<Record<string, string>>): boolean => decisions.approval === 'exclude';

type ApprovalTable = Pick<ImportApplyTableRow, 'movement' | 'column_movements'>;

/** Who asks for the approvals of a table, with which rows; `null` = the table asks for none. */
function approvalsOf(
  registry: Pick<ImportTargetRegistry, 'has' | 'get'>,
  handler: ImportApplyHandler | null | undefined,
  table: ApprovalTable,
): { stock: ImportApplyHandler; movement: MovementKind | undefined; rowsOf(rows: ImportMatchRow[]): ImportMatchRow[] } | null {
  if (handler?.requestApprovals) return { stock: handler, movement: table.movement ?? undefined, rowsOf: (rows) => rows };
  if (!hasChoiceHooks(handler) || !writesColumnStock(table)) return null;
  const stock = importStockHandler(registry);
  if (!stock?.requestApprovals) return null;
  return {
    stock,
    movement: IMPORT_CHOSEN_STOCK_MOVEMENT,
    rowsOf: (rows) =>
      rows.flatMap((row) => {
        const shown = isChosenRow(row) && row.status !== 'error' ? shownChanges(row.raw)?.stock : undefined;
        return shown ? [shownCountRow(row, shown)] : [];
      }),
  };
}

/**
 * What asks for the approvals of `table`: its own handler, or the stock one
 * for the counts of a Products table (§18.4.3: the quantity of the products
 * the store already had, as the preview showed them, which their page writes
 * with the approved requests). `null` = the table asks for none, or the person
 * left its adjustments out.
 */
export function importApprovalRequest(
  registry: Pick<ImportTargetRegistry, 'has' | 'get'>,
  handler: ImportApplyHandler | null | undefined,
  table: ApprovalTable,
  decisions: Partial<Record<string, string>>,
): ImportApprovalRequest | null {
  if (importAdjustmentsExcluded(decisions)) return null;
  const own = approvalsOf(registry, handler, table);
  if (!own) return null;
  return async (rows) => {
    const asked = own.rowsOf(rows);
    return asked.length > 0 ? own.stock.requestApprovals!(asked, { movement: own.movement, decisions }) : null;
  };
}

/**
 * What closes, by stretches, the requests of `table` once the person leaves
 * its adjustments out; `null` = nothing to close.
 */
export function importApprovalWithdrawal(
  registry: Pick<ImportTargetRegistry, 'has' | 'get'>,
  handler: ImportApplyHandler | null | undefined,
  table: ApprovalTable & Pick<ImportApplyTableRow, 'id'>,
  decisions: Partial<Record<string, string>>,
  options: { limited?: boolean } = {},
): ((after: number) => Promise<{ closed: number; failed: number; next: number | null }>) | null {
  const stock = importAdjustmentsExcluded(decisions) ? approvalsOf(registry, handler, table)?.stock : null;
  return stock?.withdrawApprovals ? (after) => stock.withdrawApprovals!(String(table.id), after, options) : null;
}

/** A table whose adjustments «Excluir ajustes y seguir» leaves out, with how many rows still to load. */
export interface ImportPendingAdjustments {
  table_id: bigint;
  rows: number;
}

/**
 * Adjustments a load that waits for approvals still has ahead, approved or
 * not: the counts and adjustments of its stock tables and the counts of the
 * products the store already had. An initial load is not one of them, unless
 * it is the table that waits (an organization counts where there was stock).
 * The screen says this number and the action leaves out these same tables.
 */
export async function importPendingAdjustments(
  db: Parameters<typeof importScopedQueryRaw>[0],
  run: { id: number; store_id: number },
  waiting: string,
): Promise<ImportPendingAdjustments[]> {
  const scope = { store_id: run.store_id };
  const ended = [...STAGING_IGNORED_TABLE_STATUSES, 'applied', 'failed'];
  const found = await importScopedQueryRaw<{ table_id: string; rows: number }[]>(
    db,
    importScopedSql`
      SELECT t."id"::text AS table_id, count(r."id")::int AS rows
      FROM "import_tables" t
      LEFT JOIN "import_staging_rows" r ON r."table_id" = t."id" AND r."run_id" = t."run_id" AND ${tenantSql(scope, 'r')}
        AND r."excluded" = false AND r."status" IN ('valid', 'warning') AND r."action" IS DISTINCT FROM 'skip'
        AND r."id" > COALESCE((t."apply_cursor" ->> 'last_row_id')::bigint, 0)
        AND (t."target_key" <> 'products'
          OR (r."action" = 'update' AND r."matched_by" IS NOT NULL AND r."raw" #> '{shown,stock}' IS NOT NULL))
      WHERE ${tenantSql(scope, 't')} AND t."run_id" = ${run.id} AND t."status" <> ALL(${ended}::text[])
        AND COALESCE(t."decided_by" ->> ${STAGING_REPLACED_BY_KEY}, '') = ''
        AND (t."id"::text = ${waiting} OR t."target_key" = 'products'
          OR (t."target_key" = ANY(${[...ADJUSTMENT_TARGETS]}::text[]) AND t."movement" IN ('stock_count', 'stock_adjustment')))
      GROUP BY t."id"
      HAVING count(r."id") > 0 OR t."id"::text = ${waiting}
      ORDER BY t."id"`,
  );
  return found.map(({ table_id, rows }) => ({ table_id: BigInt(table_id), rows: Number(rows) }));
}

/** `error_detail.approval.table_id`: the table a load that waits for approvals stopped at. */
export function importWaitingTable(detail: unknown): string | null {
  const id = (detail as { approval?: { table_id?: unknown } } | null | undefined)?.approval?.table_id;
  return typeof id === 'string' || typeof id === 'number' ? String(id) : null;
}

export interface ImportApprovalsAsked {
  /** Some request is still to be answered. */
  waiting: boolean;
  /** Of every row still ahead, the pages already approved included. */
  required: number;
  approved: number;
  /** Without an approval in the pages that wait: one with every answer has none. */
  pending: number;
  /** Rows of the pages that wait. */
  held: ImportMatchRow[];
}

/** Asks for the approvals of the rows still ahead of the cursor, in pages of 500 (idempotent). */
export async function askImportApprovals(
  repo: Pick<ImportApplyRepository, 'pageRows'>,
  db: ImportApplyDb,
  run: { id: number; store_id: number },
  table: Pick<ImportApplyTableRow, 'id' | 'cursor'>,
  request: ImportApprovalRequest,
  heldCap = 0,
): Promise<ImportApprovalsAsked> {
  const out: ImportApprovalsAsked = { waiting: false, required: 0, approved: 0, pending: 0, held: [] };
  let after = table.cursor.last_row_id;
  for (;;) {
    const rows = await repo.pageRows(db, run.store_id, run.id, table.id, after, IMPORT_LIMITS.validatePageSize);
    if (rows.length === 0) break;
    let counts: { required?: unknown; approved?: unknown } | null = null;
    try {
      counts = ((await request(rows)) ?? null) as typeof counts;
    } catch (error) {
      if (!isImportApprovalRequiredError(error)) throw error;
      // Answered with some «no»: it counts, and nobody waits for it.
      counts = error;
      if (error.status === 'pending') {
        out.waiting = true;
        out.pending += Math.max(0, error.required - error.approved - (error.rejected ?? 0));
        if (out.held.length < heldCap) out.held.push(...rows);
      }
    }
    // A page with every answer may also return its figures instead of throwing them.
    out.required += Number(counts?.required ?? 0);
    out.approved += Number(counts?.approved ?? 0);
    after = rows.reduce((max, r) => (BigInt(r.id) > BigInt(max) ? String(r.id) : max), String(rows[0].id));
    if (rows.length < IMPORT_LIMITS.validatePageSize) break;
  }
  return out;
}
