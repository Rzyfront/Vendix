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
import type { ImportApplyDb, ImportApplyRepository, ImportApplyTableRow } from './import-apply.repository';
import { isApplyCapableHandler, isImportApprovalRequiredError, type ImportApplyHandler } from './import-apply.types';

/**
 * Approvals of a load (SP21, §5.3.2), asked the same way by the job before it
 * writes a table and by the reconciler while the import waits: the two must
 * agree on what is asked, or the load would never go on.
 */

/** Target of the rows a quantity column derives. */
export const STOCK_TARGET: ImportTargetKey = 'inventory_adjustments';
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

/**
 * What asks for the approvals of `table`: its own handler, or the stock one
 * for the counts of a Products table (§18.4.3: the quantity of the products
 * the store already had, as the preview showed them, which their page writes
 * with the approved requests). `null` = the table asks for none.
 */
export function importApprovalRequest(
  registry: Pick<ImportTargetRegistry, 'has' | 'get'>,
  handler: ImportApplyHandler | null | undefined,
  table: Pick<ImportApplyTableRow, 'movement' | 'column_movements'>,
  decisions: Partial<Record<string, string>>,
): ImportApprovalRequest | null {
  if (handler?.requestApprovals) {
    const scope = { movement: table.movement ?? undefined, decisions };
    return (rows) => handler.requestApprovals!(rows, scope);
  }
  if (!hasChoiceHooks(handler) || !writesColumnStock(table) || decisions.approval === 'exclude') return null;
  const stock = importStockHandler(registry);
  if (!stock?.requestApprovals) return null;
  const scope = { movement: IMPORT_CHOSEN_STOCK_MOVEMENT, decisions };
  return async (rows) => {
    const counts = rows.flatMap((row) => {
      const shown = isChosenRow(row) && row.status !== 'error' ? shownChanges(row.raw)?.stock : undefined;
      return shown ? [shownCountRow(row, shown)] : [];
    });
    return counts.length > 0 ? stock.requestApprovals!(counts, scope) : null;
  };
}

export interface ImportApprovalsAsked {
  /** Some request is still to be answered. */
  waiting: boolean;
  /** Of every row still ahead, the pages already approved included. */
  required: number;
  approved: number;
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
  const out: ImportApprovalsAsked = { waiting: false, required: 0, approved: 0, held: [] };
  let after = table.cursor.last_row_id;
  for (;;) {
    const rows = await repo.pageRows(db, run.store_id, run.id, table.id, after, IMPORT_LIMITS.validatePageSize);
    if (rows.length === 0) break;
    let counts: { required?: unknown; approved?: unknown } | null = null;
    try {
      counts = ((await request(rows)) ?? null) as typeof counts;
    } catch (error) {
      if (!isImportApprovalRequiredError(error)) throw error;
      if (error.status === 'pending') {
        counts = error;
        out.waiting = true;
        if (out.held.length < heldCap) out.held.push(...rows);
      }
    }
    // A page with every answer returns its figures instead of throwing them.
    out.required += Number(counts?.required ?? 0);
    out.approved += Number(counts?.approved ?? 0);
    after = rows.reduce((max, r) => (BigInt(r.id) > BigInt(max) ? String(r.id) : max), String(rows[0].id));
    if (rows.length < IMPORT_LIMITS.validatePageSize) break;
  }
  return out;
}
