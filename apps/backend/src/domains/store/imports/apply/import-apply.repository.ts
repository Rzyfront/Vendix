import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  checkImportRunTransition,
  isImportMovementKind,
  isImportTargetKey,
  type ImportRowIssue,
  type ImportRunFailureCode,
  type ImportRunStatus,
  type ImportStagingRow,
  type ImportTargetKey,
  type MovementKind,
  type NeedsInputReason,
  type StageProgress,
} from '../contracts/imports-contract';
import { IMPORT_LIMITS, importUndoUntil } from '../contracts/import-decisions';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  tenantSql,
  tenantWhere,
  type ImportTenantScope,
} from '../common/import-tenant-sql';
import { clearRowOutcomes, settleRowOutcomes, writeOutcomesOutsideTheLoad } from '../outcomes/import-row-outcomes.store';
import { derivedIssues } from '../match/import-existing.core';
import { readPageMark, type ImportPageMark } from '../match/import-interrupted';
import type { ImportExistingVerdict, ImportMatchRow } from '../match/import-existing.types';
import { decisionColumn } from '../staging/import-staging-decisions.service';
import { importDecisionKey, isStagingTableReplaced } from '../staging/staging.types';
import { ImportRunTransitionHooks, type ImportRunMove } from '../runs/import-run-hooks';
import { importDraftExpiry } from '../runs/import-run-draft-life';
import { importPagesDone, readApplyCursor, type ImportPagesDb } from './import-apply-pages';
import { IMPORT_STOCK_NOT_LOADED, STOCK_QUANTITY_FIELD } from './import-apply.types';
import type {
  ImportApplyCursor,
  ImportApplyRowEffect,
  ImportApplyRowError,
  ImportStockNotLoaded,
} from './import-apply.types';

/**
 * Database side of the load job (§3.1 etapa 9, §4.2 rules 4–5, §4.6). Every
 * statement runs on the client it receives — the unscoped base client or a
 * transaction of it, which `StorePrismaService` does not reach (§4.5) — so
 * EVERY predicate carries the run's `store_id` explicitly (`tenantSql` /
 * `tenantWhere`, u0-03).
 */

/** Unscoped client or transaction (`ctx.tx` of the handlers). */
export type ImportApplyDb = Prisma.TransactionClient;

export interface ImportApplyRunRow {
  id: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  status: ImportRunStatus;
  needs_input_reason: string | null;
  context: Record<string, unknown> | null;
  apply_job_id: string | null;
  applied_at: Date | null;
  completed_at: Date | null;
  undo_until: Date | null;
  cancel_requested_at: Date | null;
  confirmed_revision: number | null;
  error_detail: Record<string, unknown> | null;
  stage_progress: StageProgress[];
}

export interface ImportApplyTableRow {
  id: bigint;
  source_id: number;
  target_key: ImportTargetKey | null;
  movement: MovementKind | null;
  status: string;
  atomicity: 'page' | 'table' | null;
  apply_order: number | null;
  cursor: ImportApplyCursor;
  /** Page a best-effort writer started and never committed (§13.4). */
  page_mark: ImportPageMark | null;
  /** Movements chosen for columns of the table (`column_map[].movement`). */
  column_movements: MovementKind[];
  /** `column_map` as stored (headers feed the mapping cache, u2-02). */
  column_map: unknown;
}

/** One item to write (§4.6 `import_run_items`). */
export interface ImportApplyItemInput {
  table_id: bigint;
  row_ref: string;
  entity: string;
  entity_id: number | null;
  action: string;
  movement: MovementKind | null;
  group_key: string | null;
  undo_mode: 'exact' | 'best_effort';
  /** Rows of the file behind the record (several for a category or brand). */
  normalized_row: { row_ref: string; data: Record<string, unknown> }[];
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  after_hash: string | null;
  receipt: object | null;
  applied_at: Date;
}

export interface ImportApplyCountersDelta {
  created: number;
  updated: number;
  skipped: number;
  errors: number;
}

/** Statuses whose rows the load writes (the rest never reach a handler). */
const LOADABLE_ROW_STATUSES = ['valid', 'warning'];

/** Tables the load never touches (§4.6 + u2-04 `STAGING_IGNORED_TABLE_STATUSES`). */
export const IMPORT_APPLY_IGNORED_TABLE_STATUSES: readonly string[] = [
  'skipped',
  'deferred',
  'unsupported',
];

/** Whole groups of a table, ready to be written together. */
export interface ImportApplyGroupPage {
  rows: ImportStagingRow[];
  /** `apply_cursor.last_row_id` once the page commits. */
  last_row_id: string;
  /** No group is left after this page. */
  last: boolean;
}

const store = (storeId: number): ImportTenantScope => ({ store_id: storeId });

/** Reasons of a stock that may still go in: nothing is wrong with the row. */
export const IMPORT_LATE_STOCK_REASONS = ['stock_busy', 'stock_no_time'] as const;

/** Row a load may still write. */
const isLoadableRow = Prisma.sql`(s."excluded" = false AND s."status" = ANY(${LOADABLE_ROW_STATUSES}::text[]))`;

/** Row whose notice says its stock is still waiting. */
const isLateRow = Prisma.sql`s."errors" @> ANY(${IMPORT_LATE_STOCK_REASONS.map((reason) => JSON.stringify([{ code: IMPORT_STOCK_NOT_LOADED, reason }]))}::text[]::jsonb[])`;

/** What a row left without its stock says. */
export const stockNoticeOf = ({ reason, message, nothing_saved }: ImportStockNotLoaded): { reason: string; message: string } => ({
  reason,
  message: `${nothing_saved ? 'El producto quedó como estaba, sin cambiar su inventario' : 'Se guardó el producto, pero no su inventario'}: ${message}`,
});

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

type StagingRecord = Prisma.import_staging_rowsGetPayload<{}>;

const toStagingRow = (r: StagingRecord): ImportMatchRow => ({
  id: Number(r.id),
  table_id: String(r.table_id),
  row_ref: r.row_ref,
  row_number: r.row_number,
  data: (record(r.data) ?? {}) as Record<string, unknown>,
  action: r.action as ImportStagingRow['action'],
  status: r.status as ImportStagingRow['status'],
  existing_id: r.existing_id,
  matched_by: r.matched_by,
  existing_choice: r.existing_choice as ImportStagingRow['existing_choice'],
  issues: Array.isArray(r.errors) ? (r.errors as unknown as ImportStagingRow['issues']) : [],
  group_key: r.group_key,
  match_key: r.match_key,
  raw: record(r.raw),
  edited: r.edited,
  row_version: r.row_version,
  extraction_confidence:
    r.extraction_confidence === null ? null : Number(r.extraction_confidence),
});

function columnMovements(columnMap: unknown): MovementKind[] {
  if (!Array.isArray(columnMap)) return [];
  const out = new Set<MovementKind>();
  for (const entry of columnMap) {
    const movement = record(entry)?.movement;
    if (isImportMovementKind(movement)) out.add(movement);
  }
  return [...out];
}

/** Text value of a resolved decision (`chosen` is a value or `{ value }`). */
function chosenValue(chosen: unknown): string | null {
  if (chosen === null || chosen === undefined) return null;
  if (typeof chosen === 'object' && 'value' in (chosen as object)) {
    return chosenValue((chosen as { value: unknown }).value);
  }
  return typeof chosen === 'object' ? null : String(chosen);
}

const jsonb = (value: unknown): Prisma.Sql =>
  value === null || value === undefined
    ? Prisma.sql`NULL::jsonb`
    : Prisma.sql`${JSON.stringify(value)}::jsonb`;

/** Source of a move: compare-and-set on status, reason and owner job. */
export interface ImportRunMoveFrom {
  status: ImportRunStatus;
  needs_input_reason?: NeedsInputReason | null;
  job_id: string | null;
}

/** Target of a move along the state machine (§13.2). */
export interface ImportRunMoveTo {
  status: ImportRunStatus;
  needs_input_reason?: NeedsInputReason | null;
  failure_code?: ImportRunFailureCode | null;
  error_detail?: Record<string, unknown> | null;
}

/** Moves that end a load with its count, and the ones that end it as if it had not started. */
const LOAD_ENDS: readonly ImportRunStatus[] = ['completed', 'partial', 'failed'];
const LOAD_DROPS: readonly ImportRunStatus[] = ['ready', 'cancelled', 'expired'];

/**
 * Budget of the move with its count. The sheets that do not load have no row
 * cap: their results are written before, in stretches (`prepareLoadEnd`), so
 * the move only completes the tables that do. Under `heartbeatStaleMs`. Every
 * caller of `casMove` that ends a load uses it.
 */
export const LOAD_END_TX = { timeout: 100_000, maxWait: 5_000 } as const;

interface TransactionStarter {
  $transaction<R>(fn: (tx: ImportApplyDb) => Promise<R>, options: { maxWait?: number; timeout?: number }): Promise<R>;
}

/**
 * Rows of a page found by their key alone, like `updateRows` of the staging: a
 * big load runs before Postgres has statistics of it, and with the plain
 * condition it reads every row of the run for each page. `+ 0` keeps the
 * indexes of the run out of the search; the condition is still checked.
 */
const ofRun = (runId: number): Prisma.Sql => Prisma.sql`s."run_id" + 0 = ${runId}::int`;

@Injectable()
export class ImportApplyRepository {
  /**
   * Post-move seam of u2-07 (bell, `import.run.finished`, cancel key).
   * Optional: the runner specs build the repository without it.
   */
  constructor(@Optional() private readonly hooks?: ImportRunTransitionHooks) {}

  async loadRun(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
  ): Promise<ImportApplyRunRow | null> {
    const found = await db.import_runs.findFirst({
      where: tenantWhere(store(storeId), { id: runId }),
      select: {
        id: true,
        public_id: true,
        store_id: true,
        organization_id: true,
        user_id: true,
        status: true,
        needs_input_reason: true,
        context: true,
        apply_job_id: true,
        applied_at: true,
        completed_at: true,
        undo_until: true,
        cancel_requested_at: true,
        confirmed_revision: true,
        error_detail: true,
        stage_progress: true,
      },
    });
    if (!found) return null;
    return {
      ...found,
      status: found.status as ImportRunStatus,
      context: record(found.context),
      error_detail: record(found.error_detail),
      stage_progress: Array.isArray(found.stage_progress)
        ? (found.stage_progress as unknown as StageProgress[])
        : [],
    };
  }

  /** Tables the load can write, any order (the runner orders them). */
  async loadTables(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
  ): Promise<ImportApplyTableRow[]> {
    const rows = await db.import_tables.findMany({
      where: tenantWhere(store(storeId), {
        run_id: runId,
        target_key: { not: null },
        status: { notIn: [...IMPORT_APPLY_IGNORED_TABLE_STATUSES] },
      }),
      select: {
        id: true,
        source_id: true,
        target_key: true,
        movement: true,
        status: true,
        atomicity: true,
        apply_order: true,
        apply_cursor: true,
        page_mark: true,
        column_map: true,
        decided_by: true,
      },
      orderBy: { id: 'asc' },
    });
    return rows
      // A table replaced by a corrected file is gone (u2-04).
      .filter((t) => !isStagingTableReplaced(t))
      .map((t) => ({
        id: t.id,
        source_id: t.source_id,
        target_key: isImportTargetKey(t.target_key) ? t.target_key : null,
        movement: isImportMovementKind(t.movement) ? t.movement : null,
        status: t.status,
        atomicity: t.atomicity === 'table' || t.atomicity === 'page' ? t.atomicity : null,
        apply_order: t.apply_order,
        cursor: readApplyCursor(t.apply_cursor),
        page_mark: readPageMark(t.page_mark),
        column_movements: columnMovements(t.column_map),
        column_map: t.column_map,
      }));
  }

  /** Fixes `apply_order` and `atomicity` of each table (once per run, §4.6). */
  async saveTablePlan(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    plan: readonly { table_id: bigint; apply_order: number; atomicity: 'page' | 'table' }[],
  ): Promise<void> {
    for (const t of plan) {
      await db.import_tables.updateMany({
        where: tenantWhere(store(storeId), { id: t.table_id, run_id: runId }),
        data: { apply_order: t.apply_order, atomicity: t.atomicity },
      });
    }
  }

  /** Loadable rows of a table after `afterRowId`, by ascending id. */
  async pageRows(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tableId: bigint,
    afterRowId: string | null,
    limit: number,
  ): Promise<ImportMatchRow[]> {
    const rows = await db.import_staging_rows.findMany({
      where: tenantWhere(store(storeId), {
        run_id: runId,
        table_id: tableId,
        excluded: false,
        status: { in: LOADABLE_ROW_STATUSES },
        ...(afterRowId ? { id: { gt: BigInt(afterRowId) } } : {}),
      }),
      orderBy: { id: 'asc' },
      take: limit,
    });
    return rows.map(toStagingRow);
  }

  /**
   * Next page of WHOLE groups (`group_key`) after `afterRowId`, or `null` at
   * the end: as many groups as fit in `limit` rows, and at least one. Groups
   * go by the id of their first row — any status, so a row that turns into an
   * error never moves its group — and a group whose rows are apart in the
   * sheet still comes in one page.
   */
  async pageGroups(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tableId: bigint,
    afterRowId: string | null,
    limit: number,
  ): Promise<ImportApplyGroupPage | null> {
    const scope = store(storeId);
    const taken: { id: bigint; group_key: string | null }[] = [];
    let size = 0;
    let last = false;
    let after = BigInt(afterRowId ?? 0);
    let take = limit + 1;
    // Reads ahead by id and looks up only the groups of those rows. One query
    // that finds every head of the table turns quadratic while Postgres has no
    // statistics of the run, and a recent run has none.
    walk: for (;;) {
      const ahead = await db.import_staging_rows.findMany({
        where: tenantWhere(scope, { run_id: runId, table_id: tableId, id: { gt: after } }),
        select: { id: true, group_key: true, excluded: true, status: true },
        orderBy: { id: 'asc' },
        take,
      });
      const groups = await this.groupSizes(
        db,
        storeId,
        runId,
        tableId,
        ahead.flatMap((row) => (row.group_key === null ? [] : [row.group_key])),
      );
      for (const row of ahead) {
        const group = row.group_key === null ? undefined : groups.get(row.group_key);
        if (group && group.first_id !== row.id) continue;
        const n = group ? group.loadable : Number(!row.excluded && LOADABLE_ROW_STATUSES.includes(row.status));
        if (n === 0) continue;
        if (taken.length > 0 && size + n > limit) break walk;
        taken.push(row);
        size += n;
      }
      if (ahead.length < take) {
        last = true;
        break;
      }
      after = ahead[ahead.length - 1].id;
      take = Math.min(take * 2, IMPORT_LIMITS.validatePageSize);
    }
    if (taken.length === 0) return null;
    const keys = taken.flatMap((h) => (h.group_key === null ? [] : [h.group_key]));
    const rows = await db.import_staging_rows.findMany({
      where: tenantWhere(scope, {
        run_id: runId,
        table_id: tableId,
        excluded: false,
        status: { in: LOADABLE_ROW_STATUSES },
        OR: [{ id: { in: taken.map((h) => h.id) } }, { group_key: { in: keys } }],
      }),
      orderBy: { id: 'asc' },
    });
    return {
      rows: rows.map(toStagingRow),
      last_row_id: taken[taken.length - 1].id.toString(),
      last,
    };
  }

  /** First row (any status) and loadable rows of each group of a table. */
  private async groupSizes(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tableId: bigint,
    keys: readonly string[],
  ): Promise<Map<string, { first_id: bigint; loadable: number }>> {
    if (keys.length === 0) return new Map();
    const found = await importScopedQueryRaw<{ group_key: string; first_id: string; loadable: number }[]>(
      db,
      importScopedSql`SELECT r."group_key", MIN(r."id")::text AS first_id,
          (COUNT(*) FILTER (WHERE r."excluded" = false AND r."status" = ANY(${LOADABLE_ROW_STATUSES}::text[])))::int AS loadable
        FROM "import_staging_rows" r
        WHERE r."run_id" = ${runId} AND r."table_id" = ${tableId} AND ${tenantSql(store(storeId), 'r')}
          AND r."group_key" = ANY(${[...new Set(keys)]}::text[])
        GROUP BY r."group_key"`,
    );
    return new Map(found.map((g) => [g.group_key, { first_id: BigInt(g.first_id), loadable: g.loadable }]));
  }

  /** Every row of a table that is not excluded, errors too, by ascending id. */
  async tableRows(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tableId: bigint,
    pageSize: number,
  ): Promise<ImportStagingRow[]> {
    const out: ImportStagingRow[] = [];
    for (;;) {
      const last = out[out.length - 1];
      const rows = await db.import_staging_rows.findMany({
        where: tenantWhere(store(storeId), {
          run_id: runId,
          table_id: tableId,
          excluded: false,
          ...(last ? { id: { gt: BigInt(last.id) } } : {}),
        }),
        orderBy: { id: 'asc' },
        take: pageSize,
      });
      out.push(...rows.map(toStagingRow));
      if (rows.length < pageSize) return out;
    }
  }

  /**
   * Rows that repeat a record that appeared after the preview (§18.4.1): they
   * stay as «Ya existe» or «Posible repetido» and are not written. The notice
   * of a derived key stays, as in the preview.
   */
  async markExistingRows(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    rows: readonly { row: ImportMatchRow; verdict: Extract<ImportExistingVerdict, { kind: 'skip' }> }[],
  ): Promise<void> {
    if (rows.length === 0) return;
    const values = rows.map(({ row, verdict }) => ({
      id: row.id,
      matched_by: verdict.matched_by,
      existing_id: verdict.existing_id,
      errors: [...derivedIssues(row.issues), verdict.issue],
    }));
    await importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_staging_rows" AS s
        SET "action" = 'skip', "status" = 'warning', "matched_by" = v.matched_by,
            "existing_id" = v.existing_id, "errors" = v.errors, "updated_at" = now()
        FROM jsonb_to_recordset(${jsonb(values)}) AS v(id bigint, matched_by text, existing_id int, errors jsonb)
        WHERE s."id" = v.id AND ${ofRun(runId)} AND ${tenantSql(store(storeId), 's')}`,
    );
  }

  /**
   * Stores the group of each row (`group_key`). The ids go twice on purpose:
   * with old statistics Postgres crossed the whole sheet with each batch (39 s
   * for 5.000 of 73.412 rows; 2,4 s with `= ANY`). Without that line 9 of the
   * 87 cases of `import-split.service.spec` ran out of their 120 s; with it, none.
   */
  async saveGroupKeys(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tableId: bigint,
    entries: readonly { row_id: number; group_key: string }[],
  ): Promise<void> {
    if (entries.length === 0) return;
    await importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_staging_rows" AS s SET "group_key" = v.group_key
        FROM unnest(${entries.map((e) => BigInt(e.row_id))}::bigint[], ${entries.map((e) => e.group_key)}::text[])
          AS v(row_id, group_key)
        WHERE s."id" = v.row_id AND s."id" = ANY(${entries.map((e) => BigInt(e.row_id))}::bigint[])
          AND ${ofRun(runId)} AND s."table_id" + 0 = ${tableId}::bigint
          AND ${tenantSql(store(storeId), 's')}`,
    );
  }

  /** Loadable rows still ahead of the cursor of each table (progress total). */
  async countLoadable(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tableIds: readonly bigint[],
  ): Promise<number> {
    if (tableIds.length === 0) return 0;
    return db.import_staging_rows.count({
      where: tenantWhere(store(storeId), {
        run_id: runId,
        table_id: { in: [...tableIds] },
        excluded: false,
        status: { in: LOADABLE_ROW_STATUSES },
      }),
    });
  }

  /**
   * Loadable rows a previous job already passed (their group starts at or
   * before `apply_cursor`), so a resumed or chained load shows its progress
   * over the whole run.
   */
  async countPassed(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tables: readonly { id: bigint; last_row_id: string | null }[],
  ): Promise<number> {
    let passed = 0;
    for (const t of tables) {
      if (!t.last_row_id) continue;
      const last = BigInt(t.last_row_id);
      const [found] = await importScopedQueryRaw<{ n: number }[]>(
        db,
        importScopedSql`SELECT COUNT(*)::int AS n FROM "import_staging_rows" r
          WHERE r."run_id" = ${runId} AND r."table_id" = ${t.id} AND ${tenantSql(store(storeId), 'r')}
            AND r."excluded" = false AND r."status" = ANY(${LOADABLE_ROW_STATUSES}::text[])
            AND ${this.passedRows(storeId, runId, t.id, last)}`,
      );
      passed += found?.n ?? 0;
    }
    return passed;
  }

  /** `r` is of a group that starts at or before `last`: a page already wrote or left it out. */
  private passedRows(storeId: number, runId: number, tableId: bigint, last: bigint): Prisma.Sql {
    return Prisma.sql`(r."id" <= ${last} OR COALESCE(r."group_key" IN (
      SELECT p."group_key" FROM "import_staging_rows" p
      WHERE p."run_id" = ${runId} AND p."table_id" = ${tableId} AND ${tenantSql(store(storeId), 'p')}
        AND p."id" <= ${last} AND p."group_key" IS NOT NULL), false))`;
  }

  /** Of `storeIds`, those of the run's organization (an organization run never leaves it). */
  async storesOfOrganization(db: ImportApplyDb, organizationId: number, storeIds: readonly number[]): Promise<Set<number>> {
    if (storeIds.length === 0) return new Set();
    const rows = await db.stores.findMany({
      where: { id: { in: [...storeIds] }, organization_id: organizationId },
      select: { id: true },
    });
    return new Set(rows.map((r) => r.id));
  }

  /**
   * Row actions a table still has to load (its movements when none was
   * chosen): the pages before `last_row_id` are done.
   */
  async rowActions(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tableId: bigint,
    last_row_id: string | null,
  ): Promise<string[]> {
    const rows = await importScopedQueryRaw<{ action: string }[]>(
      db,
      importScopedSql`SELECT DISTINCT r."action" FROM "import_staging_rows" r
        WHERE r."run_id" = ${runId} AND r."table_id" = ${tableId} AND r."excluded" = false
          AND r."status" = ANY(${LOADABLE_ROW_STATUSES}::text[]) AND ${tenantSql(store(storeId), 'r')}
          ${last_row_id ? Prisma.sql`AND NOT ${this.passedRows(storeId, runId, tableId, BigInt(last_row_id))}` : Prisma.empty}`,
    );
    return rows.map((r) => r.action);
  }

  /** Resolved decisions of a table (and run-wide ones), by kind. */
  async tableDecisions(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tableId: bigint,
  ): Promise<Partial<Record<string, string>>> {
    const rows = await db.import_decisions.findMany({
      where: tenantWhere(store(storeId), {
        run_id: runId,
        status: 'resolved',
        OR: [{ table_id: tableId }, { table_id: null }],
      }),
      select: { kind: true, chosen: true, table_id: true, suggested: true },
      orderBy: { id: 'asc' },
    });
    const out: Partial<Record<string, string>> = {};
    // Run-wide first, the table's own decision wins.
    for (const row of [...rows].sort((a, b) => Number(a.table_id !== null) - Number(b.table_id !== null))) {
      const value = chosenValue(row.chosen);
      if (value !== null) out[importDecisionKey(row.kind, decisionColumn(row.suggested))] = value;
    }
    return out;
  }

  /**
   * One item per (entity, action) and run, with the merge of §4.2 rule 4:
   * an `updated` (or a second `created`) over an entity that already has a
   * `created`/`updated` item of the run goes INTO that item through the
   * partial unique index of u1-01 — it keeps `action` and `before` of the
   * first (a column only the later one changed adds its own `before`, so the
   * undo also restores it), takes `after`/`after_hash` of the last state and appends its
   * `row_ref` to `normalized_row` (once: a retried page never appends twice).
   * Other actions use the plain unique `(run_id, entity, entity_id, action)`.
   * Returns the item id.
   */
  async upsertItem(
    tx: ImportApplyDb,
    run: { id: number; store_id: number; organization_id: number },
    item: ImportApplyItemInput,
  ): Promise<bigint> {
    const scope = store(run.store_id);
    const mergeable = item.action === 'created' || item.action === 'updated';
    const conflict = mergeable
      ? Prisma.sql`("run_id", "entity", "entity_id") WHERE "action" IN ('created', 'updated')`
      : Prisma.sql`("run_id", "entity", "entity_id", "action")`;
    const normalized = item.normalized_row;
    // A `price_set` on an entity that already has its created/updated item
    // in this run merges into it (§4.2 rule 4): no second item.
    if (item.action === 'price_set' && item.entity_id !== null) {
      const merged = await importScopedQueryRaw<{ id: bigint }[]>(
        tx,
        importScopedSql`UPDATE "import_run_items" AS i SET
            "after" = COALESCE(${jsonb(item.after)}, i."after"),
            "after_hash" = COALESCE(${item.after_hash}::text, i."after_hash"),
            "normalized_row" = CASE
              WHEN COALESCE(i."normalized_row", '[]'::jsonb) @> ${jsonb(normalized)}
                THEN i."normalized_row"
              ELSE COALESCE(i."normalized_row", '[]'::jsonb) || ${jsonb(normalized)}
            END
          WHERE i."run_id" = ${run.id} AND i."entity" = ${item.entity}
            AND i."entity_id" = ${item.entity_id}::int AND i."action" IN ('created', 'updated')
            AND ${tenantSql(scope, 'i')}
          RETURNING i."id"`,
      );
      if (merged[0]) return BigInt(merged[0].id);
    }
    // INSERT … SELECT with explicit casts: the EXISTS on the run in its store
    // is the tenant predicate, so an item never lands on another store's run.
    const selectList = Prisma.sql`${run.id}::int, ${run.store_id}::int,
        ${run.organization_id}::int, ${item.table_id}::bigint, ${item.row_ref}::text,
        ${item.entity}::text, ${item.entity_id}::int, ${item.action}::text,
        ${item.movement}::text, ${item.group_key}::text, ${item.undo_mode}::text,
        ${jsonb(normalized)}, ${jsonb(item.before)}, ${jsonb(item.after)},
        ${item.after_hash}::text, ${jsonb(item.receipt)}, ${item.applied_at}::timestamptz`;
    const columns = Prisma.sql`("run_id", "store_id", "organization_id", "table_id", "row_ref",
        "entity", "entity_id", "action", "movement", "group_key", "undo_mode", "normalized_row",
        "before", "after", "after_hash", "receipt", "applied_at")`;
    // A record without its id yet (historical entry in the same tx, §6.1):
    // NULL never conflicts, plain insert.
    const onConflict =
      item.entity_id === null
        ? Prisma.empty
        : Prisma.sql`ON CONFLICT ${conflict}
        DO UPDATE SET
          "before" = CASE
            WHEN i."action" = 'updated' AND EXCLUDED."action" = 'updated' AND i."before" IS NOT NULL
              THEN COALESCE(EXCLUDED."before", '{}'::jsonb) || i."before"
            ELSE i."before"
          END,
          "after" = COALESCE(EXCLUDED."after", i."after"),
          "after_hash" = COALESCE(EXCLUDED."after_hash", i."after_hash"),
          "receipt" = COALESCE(i."receipt", EXCLUDED."receipt"),
          "normalized_row" = CASE
            WHEN COALESCE(i."normalized_row", '[]'::jsonb) @> EXCLUDED."normalized_row"
              THEN i."normalized_row"
            ELSE COALESCE(i."normalized_row", '[]'::jsonb) || EXCLUDED."normalized_row"
          END
        WHERE ${tenantSql(scope, 'i')}`;
    const rows = await importScopedQueryRaw<{ id: bigint }[]>(
      tx,
      importScopedSql`INSERT INTO "import_run_items" AS i ${columns}
        SELECT ${selectList}
        WHERE EXISTS (SELECT 1 FROM "import_runs" r WHERE r."id" = ${run.id} AND ${tenantSql(scope, 'r')})
        ${onConflict}
        RETURNING i."id"`,
    );
    if (!rows[0]) {
      throw new Error(`Import item of run ${run.id} could not be written for store ${run.store_id}`);
    }
    return BigInt(rows[0].id);
  }

  /** Effects of one item (§4.2 rule 5), ids and amounts only: all in one query, their ids in the order they come. */
  async insertEffects(
    tx: ImportApplyDb,
    run: { id: number; store_id: number; organization_id: number },
    itemId: bigint,
    effects: readonly ImportApplyRowEffect[],
  ): Promise<number> {
    if (effects.length === 0) return 0;
    const values = effects.map((e) => ({
      kind: e.kind,
      ref_table: e.ref_table,
      ref_id: e.ref_id ?? null,
      product_id: e.product_id ?? null,
      variant_id: e.variant_id ?? null,
      location_id: e.location_id ?? null,
      qty: e.qty ?? null,
      amount: e.amount ?? null,
      value_before: e.value_before ?? null,
      value_after: e.value_after ?? null,
      ref_status: e.ref_status ?? null,
    }));
    return importScopedExecuteRaw(
      tx,
      importScopedSql`INSERT INTO "import_run_effects" (
          "run_id", "store_id", "organization_id", "item_id", "kind", "ref_table", "ref_id",
          "product_id", "variant_id", "location_id", "qty", "amount", "value_before",
          "value_after", "ref_status")
        SELECT ${run.id}::int, ${run.store_id}::int, ${run.organization_id}::int, ${itemId}::bigint,
          e.v ->> 'kind', e.v ->> 'ref_table', (e.v ->> 'ref_id')::int,
          (e.v ->> 'product_id')::int, (e.v ->> 'variant_id')::int, (e.v ->> 'location_id')::int,
          (e.v ->> 'qty')::numeric, (e.v ->> 'amount')::numeric,
          (e.v ->> 'value_before')::numeric, (e.v ->> 'value_after')::numeric, e.v ->> 'ref_status'
        FROM jsonb_array_elements(${jsonb(values)}) WITH ORDINALITY AS e(v, n)
        WHERE EXISTS (
          SELECT 1 FROM "import_run_items" i
          WHERE i."id" = ${itemId} AND i."run_id" = ${run.id} AND ${tenantSql(store(run.store_id), 'i')})
        ORDER BY e.n`,
    );
  }

  /** Writes the load errors on their staging rows (error report, §13.5). */
  async markRowErrors(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    errors: readonly { row_id: bigint; error: ImportApplyRowError }[],
  ): Promise<void> {
    for (const { row_id, error } of errors) {
      const issue = {
        code: error.code,
        message: error.message,
        severity: 'error',
        stage: 'apply',
        ...(error.field ? { field: error.field } : {}),
        ...(error.http_status ? { http_status: error.http_status } : {}),
      };
      await importScopedExecuteRaw(
        db,
        importScopedSql`UPDATE "import_staging_rows"
          SET "status" = 'error',
              "errors" = COALESCE("errors", '[]'::jsonb) || ${jsonb([issue])}
          WHERE "id" = ${row_id} AND "run_id" = ${runId} AND ${tenantSql(store(storeId))}`,
      );
    }
  }

  /**
   * Notice on rows whose record was saved without its stock (§18.1). The
   * status stays: the row is loaded, and retrying it would create the record
   * again.
   */
  async addStockNotices(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    notices: readonly ImportStockNotLoaded[],
  ): Promise<void> {
    await this.addRowNotices(
      db,
      storeId,
      runId,
      notices.map((notice) => ({
        row_id: notice.row_id,
        issue: { code: IMPORT_STOCK_NOT_LOADED, ...stockNoticeOf(notice), severity: 'warning', field: STOCK_QUANTITY_FIELD },
      })),
    );
  }

  /**
   * Rows of `rowIds` that still say their stock was not loaded, locked until
   * the end of `db` (u5-37). One the person left out after a cut is not loaded.
   */
  async rowsWithoutStock(db: ImportApplyDb, storeId: number, runId: number, rowIds: readonly number[]): Promise<Set<number>> {
    if (rowIds.length === 0) return new Set();
    const rows = await importScopedQueryRaw<{ id: unknown }[]>(
      db,
      importScopedSql`SELECT s."id" FROM "import_staging_rows" s
        WHERE s."id" = ANY(${rowIds.map((id) => BigInt(id))}::bigint[]) AND s."run_id" = ${runId} AND ${tenantSql(store(storeId), 's')}
          AND ${isLoadableRow} AND s."errors" @> ${JSON.stringify([{ code: IMPORT_STOCK_NOT_LOADED }])}::jsonb
        ORDER BY s."id" FOR UPDATE`,
    );
    return new Set(rows.map((row) => Number(row.id)));
  }

  /**
   * Since when a movement of a product of this page is somebody else's (`late.since`):
   * the clock of the database, the only one every process shares. Whoever writes the
   * movement may stamp it with the clock of its own server (Prisma does), so when
   * the server of the load is behind, its time is the one that misses nothing.
   */
  async pageClock(db: ImportApplyDb, storeId: number, runId: number, started: Date): Promise<Date> {
    const [row] = await importScopedQueryRaw<{ since: Date }[]>(
      db,
      importScopedSql`SELECT LEAST(now(), ${started.toISOString()}::timestamptz) AS since FROM "import_runs"
        WHERE "id" = ${runId} AND ${tenantSql(store(storeId))}`,
    );
    return row?.since ?? started;
  }

  /** Adds to the notice of the rows whose stock still waits: what is needed to load it after a cut, or why it waits now. */
  async updateLateNotices(db: ImportApplyDb, storeId: number, runId: number, notices: readonly { row_id: number; patch: object }[]): Promise<void> {
    if (notices.length === 0) return;
    await importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_staging_rows" AS s
        SET "errors" = (
          SELECT jsonb_agg(
            CASE WHEN i.issue ->> 'code' = ${IMPORT_STOCK_NOT_LOADED} AND i.issue ->> 'reason' = ANY(${[...IMPORT_LATE_STOCK_REASONS]}::text[])
              THEN i.issue || v.patch::jsonb ELSE i.issue END ORDER BY i.n)
          FROM jsonb_array_elements(s."errors") WITH ORDINALITY AS i(issue, n))
        FROM unnest(${notices.map((n) => BigInt(n.row_id))}::bigint[], ${notices.map((n) => JSON.stringify(n.patch))}::text[]) AS v(row_id, patch)
        WHERE s."id" = v.row_id AND ${ofRun(runId)} AND ${tenantSql(store(storeId), 's')} AND ${isLateRow}`,
    );
  }

  /** Tables of `tableIds` with some row whose stock still waits. */
  async tablesWithLateStock(db: ImportApplyDb, storeId: number, runId: number, tableIds: readonly bigint[]): Promise<Set<string>> {
    const found = await importScopedQueryRaw<{ table_id: string }[]>(
      db,
      importScopedSql`SELECT DISTINCT s."table_id"::text AS table_id FROM "import_staging_rows" s
        WHERE s."run_id" = ${runId} AND s."table_id" = ANY(${[...tableIds]}::bigint[]) AND ${tenantSql(store(storeId), 's')} AND ${isLoadableRow} AND ${isLateRow}`,
    );
    return new Set(found.map((row) => row.table_id));
  }

  /**
   * Rows whose stock waits with what it needs (`late`) and that the cursor has
   * not passed: they come from a load that went back to «Lista» and nobody
   * touched them since, so they wait for {@link lateStockRows} and not for a page.
   */
  async lateRowsAhead(db: ImportApplyDb, storeId: number, runId: number, tableId: bigint, lastRowId: string | null): Promise<Set<number>> {
    const found = await importScopedQueryRaw<{ id: unknown }[]>(
      db,
      importScopedSql`SELECT r."id" FROM "import_staging_rows" r JOIN "import_staging_rows" s ON s."id" = r."id"
        WHERE r."run_id" = ${runId} AND r."table_id" = ${tableId} AND ${tenantSql(store(storeId), 'r')}
          AND ${isLoadableRow} AND ${isLateRow}
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(s."errors") AS i(issue)
            WHERE i.issue ->> 'code' = ${IMPORT_STOCK_NOT_LOADED} AND jsonb_typeof(i.issue -> 'late') = 'object')
          ${lastRowId ? Prisma.sql`AND NOT ${this.passedRows(storeId, runId, tableId, BigInt(lastRowId))}` : Prisma.empty}`,
    );
    return new Set(found.map((row) => Number(row.id)));
  }

  /**
   * Rows of a table whose stock still waits, by ascending id, with what their
   * notice kept to load it (`late`). A notice without it says why, no more.
   */
  async lateStockRows(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tableId: bigint,
    { after, limit, only }: { after: number; limit: number; only?: readonly number[] },
  ): Promise<{ row: ImportMatchRow; late: Record<string, unknown> }[]> {
    const own = only ? Prisma.sql`AND s."id" = ANY(${only.map((id) => BigInt(id))}::bigint[])` : Prisma.empty;
    const found = await importScopedQueryRaw<{ id: unknown; late: unknown }[]>(
      db,
      importScopedSql`SELECT s."id", n.late FROM "import_staging_rows" s
        CROSS JOIN LATERAL (
          SELECT i.issue -> 'late' AS late FROM jsonb_array_elements(s."errors") AS i(issue)
          WHERE i.issue ->> 'code' = ${IMPORT_STOCK_NOT_LOADED} AND jsonb_typeof(i.issue -> 'late') = 'object' LIMIT 1) n
        WHERE s."run_id" = ${runId} AND s."table_id" = ${tableId} AND s."id" > ${BigInt(after)} AND ${tenantSql(store(storeId), 's')}
          AND ${isLoadableRow} AND ${isLateRow} ${own}
        ORDER BY s."id" LIMIT ${limit}`,
    );
    if (found.length === 0) return [];
    const kept = new Map(found.map(({ id, late }) => [Number(id), late as Record<string, unknown>]));
    const rows = await db.import_staging_rows.findMany({
      where: tenantWhere(store(storeId), { run_id: runId, table_id: tableId, id: { in: [...kept.keys()].map((id) => BigInt(id)) } }),
      orderBy: { id: 'asc' },
    });
    return rows.map((row) => ({ row: toStagingRow(row), late: kept.get(Number(row.id)) as Record<string, unknown> }));
  }

  /**
   * Rows whose product or variant (by the SKU the load gave it) had inventory
   * movements since its page that this run did not make: the other warehouse of
   * the same SKU may be already in, and a product brought back has its old ones.
   */
  async rowsWithMovements(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    rows: readonly { row_id: number; sku: string; since: Date }[],
  ): Promise<Set<number>> {
    if (rows.length === 0) return new Set();
    const found = await importScopedQueryRaw<{ row_id: number }[]>(
      db,
      importScopedSql`WITH asked AS (
          SELECT a.row_id, a.sku, (a.since::timestamptz AT TIME ZONE 'UTC') AS since
          FROM unnest(${rows.map((row) => row.row_id)}::int[], ${rows.map((row) => row.sku)}::text[], ${rows.map((row) => row.since.toISOString())}::text[]) AS a(row_id, sku, since)
        ), owned AS (
          SELECT a.row_id, a.since, p."id" AS product_id, NULL::int AS variant_id FROM asked a
            JOIN "products" p ON p."sku" = a.sku AND p."state" <> 'archived' AND ${tenantSql(store(storeId), 'p')}
          UNION SELECT a.row_id, a.since, p."id", v."id" FROM asked a
            JOIN "product_variants" v ON v."sku" = a.sku
            JOIN "products" p ON p."id" = v."product_id" AND p."state" <> 'archived' AND ${tenantSql(store(storeId), 'p')}
        )
        SELECT o.row_id FROM owned o
        WHERE (SELECT count(*) FROM "inventory_transactions" t
            WHERE t."product_id" = o.product_id AND t."product_variant_id" IS NOT DISTINCT FROM o.variant_id AND t."created_at" >= o.since)
          > (SELECT count(*) FROM "import_run_items" i JOIN "inventory_adjustments" j ON j."id" = i."entity_id"
            WHERE i."run_id" = ${runId} AND ${tenantSql(store(storeId), 'i')} AND i."entity" = 'inventory_adjustments'
              AND j."product_id" = o.product_id AND j."product_variant_id" IS NOT DISTINCT FROM o.variant_id AND j."created_at" >= o.since)`,
    );
    return new Set(found.map((row) => Number(row.row_id)));
  }

  /** Takes out the notice of {@link addStockNotices}; the other issues of the row stay in their order. */
  async clearStockNotices(db: ImportApplyDb, storeId: number, runId: number, rowIds: readonly number[]): Promise<void> {
    if (rowIds.length === 0) return;
    await importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_staging_rows" AS s
        SET "errors" = (
          SELECT COALESCE(jsonb_agg(i.issue ORDER BY i.n), '[]'::jsonb)
          FROM jsonb_array_elements(s."errors") WITH ORDINALITY AS i(issue, n)
          WHERE i.issue ->> 'code' IS DISTINCT FROM ${IMPORT_STOCK_NOT_LOADED})
        WHERE s."id" = ANY(${rowIds.map((id) => BigInt(id))}::bigint[]) AND s."run_id" = ${runId} AND ${tenantSql(store(storeId), 's')}`,
    );
  }

  /**
   * Adds a notice to rows that did load; what «Revisar» told them stays. The
   * notices of a row go together, in their order: an UPDATE writes each row
   * once, so with one line per notice only one of them would be kept.
   */
  async addRowNotices(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    notices: readonly { row_id: number; issue: ImportRowIssue & { reason?: string } }[],
  ): Promise<void> {
    if (notices.length === 0) return;
    const byRow = new Map<number, object[]>();
    for (const { row_id, issue } of notices) byRow.set(row_id, [...(byRow.get(row_id) ?? []), { ...issue, stage: 'apply' }]);
    await importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_staging_rows" AS s
        SET "errors" = COALESCE(s."errors", '[]'::jsonb) || v.issue::jsonb
        FROM unnest(${[...byRow.keys()].map((id) => BigInt(id))}::bigint[], ${[...byRow.values()].map((issues) => JSON.stringify(issues))}::text[]) AS v(row_id, issue)
        WHERE s."id" = v.row_id AND ${ofRun(runId)} AND ${tenantSql(store(storeId), 's')}`,
    );
  }

  /**
   * Marks the loadable rows of a table that are still ahead of its cursor with
   * one error (a table that cannot load). The rows of its committed pages are
   * already in the store: they keep their result and are never retried.
   */
  async markTableRowsError(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    table: { id: bigint; last_row_id: string | null },
    error: ImportApplyRowError,
  ): Promise<number> {
    const issue = {
      code: error.code,
      message: error.message,
      severity: 'error',
      stage: 'apply',
      ...(error.http_status ? { http_status: error.http_status } : {}),
    };
    return importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_staging_rows" AS r
        SET "status" = 'error', "errors" = COALESCE(r."errors", '[]'::jsonb) || ${jsonb([issue])}
        WHERE r."run_id" = ${runId} AND r."table_id" = ${table.id} AND r."excluded" = false
          AND r."status" = ANY(${LOADABLE_ROW_STATUSES}::text[]) AND ${tenantSql(store(storeId), 'r')}
          ${table.last_row_id ? Prisma.sql`AND NOT ${this.passedRows(storeId, runId, table.id, BigInt(table.last_row_id))}` : Prisma.empty}`,
    );
  }

  async saveTable(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    tableId: bigint,
    data: { status?: string; cursor?: ImportApplyCursor; page_mark?: ImportPageMark | null },
  ): Promise<void> {
    await db.import_tables.updateMany({
      where: tenantWhere(store(storeId), { id: tableId, run_id: runId }),
      data: {
        ...(data.status ? { status: data.status } : {}),
        ...(data.cursor ? { apply_cursor: data.cursor as unknown as Prisma.InputJsonValue } : {}),
        ...(data.page_mark !== undefined
          ? { page_mark: (data.page_mark ?? Prisma.DbNull) as unknown as Prisma.InputJsonValue }
          : {}),
      },
    });
  }

  /** Adds to `import_runs.counters` in the caller's transaction. */
  async addCounters(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    delta: ImportApplyCountersDelta,
  ): Promise<void> {
    if (!delta.created && !delta.updated && !delta.skipped && !delta.errors) return;
    await importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_runs" SET "counters" =
          COALESCE("counters", '{}'::jsonb) || jsonb_build_object(
            'created', COALESCE(("counters"->>'created')::int, 0) + ${delta.created}::int,
            'updated', COALESCE(("counters"->>'updated')::int, 0) + ${delta.updated}::int,
            'skipped', COALESCE(("counters"->>'skipped')::int, 0) + ${delta.skipped}::int,
            'errors', COALESCE(("counters"->>'errors')::int, 0) + ${delta.errors}::int)
        WHERE "id" = ${runId} AND ${tenantSql(store(storeId))}`,
    );
  }

  /** {@link importPagesDone} */
  async pagesDone(db: ImportApplyDb, storeId: number, runId: number): Promise<number> {
    return importPagesDone(db as unknown as ImportPagesDb, storeId, runId);
  }

  /** Some row failed while loading, or a table did: the run did not just find everything there. */
  async hasLoadErrors(db: ImportApplyDb, storeId: number, runId: number): Promise<boolean> {
    const failed = await db.import_tables.findFirst({
      where: tenantWhere(store(storeId), { run_id: runId, status: 'failed' }),
      select: { id: true },
    });
    if (failed) return true;
    const [row] = await importScopedQueryRaw<{ id: string }[]>(
      db,
      importScopedSql`SELECT "id"::text AS id FROM "import_staging_rows"
        WHERE "run_id" = ${runId} AND ${tenantSql(store(storeId))} AND "status" = 'error'
          AND "errors" @> '[{"stage": "apply", "severity": "error"}]'::jsonb LIMIT 1`,
    );
    return row !== undefined;
  }

  /** `queued → applying` by THIS job only (entrance barrier, §3.2). */
  async claimApplying(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    jobId: string,
    now: Date,
  ): Promise<boolean> {
    const claimed = await importScopedQueryRaw<{ id: number }[]>(
      db,
      importScopedSql`UPDATE "import_runs"
        SET "status" = 'applying', "needs_input_reason" = NULL,
            "applied_at" = COALESCE("applied_at", ${now}), "heartbeat_at" = ${now}, "updated_at" = ${now}
        WHERE "id" = ${runId} AND ${tenantSql(store(storeId))}
          AND "status" = 'queued' AND "apply_job_id" = ${jobId}
        RETURNING "id"`,
    );
    return claimed.length > 0;
  }

  /**
   * Entrance barrier of a chained job and the heartbeat (§3.2, §13.4): writes
   * only while the run is `applying` and owned by `jobId`.
   */
  async touch(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    jobId: string,
    now: Date,
  ): Promise<boolean> {
    const touched = await importScopedQueryRaw<{ id: number }[]>(
      db,
      importScopedSql`UPDATE "import_runs" SET "heartbeat_at" = ${now}
        WHERE "id" = ${runId} AND ${tenantSql(store(storeId))}
          AND "status" = 'applying' AND "apply_job_id" = ${jobId}
        RETURNING "id"`,
    );
    return touched.length > 0;
  }

  /**
   * Owner barrier INSIDE a business transaction (§3.2, §13.4): a read, never
   * a write. `FOR KEY SHARE` keeps the row from being deleted but does not
   * conflict with the non-key `UPDATE` of the heartbeat timer, so an
   * accounting table of 10 min keeps beating from its own connection. A
   * moved run (`moveRun` compare-and-sets `apply_job_id`) fails this check on
   * the next page and at the end of the table.
   */
  async isOwner(db: ImportApplyDb, storeId: number, runId: number, jobId: string): Promise<boolean> {
    const owned = await importScopedQueryRaw<{ id: number }[]>(
      db,
      importScopedSql`SELECT "id" FROM "import_runs"
        WHERE "id" = ${runId} AND ${tenantSql(store(storeId))}
          AND "status" = 'applying' AND "apply_job_id" = ${jobId}
        FOR KEY SHARE`,
    );
    return owned.length > 0;
  }

  /** Progress of the load (stage `apply`), keeping the analysis stages. */
  async saveProgress(
    db: ImportApplyDb,
    storeId: number,
    runId: number,
    status: ImportRunStatus,
    current: StageProgress[],
    apply: StageProgress,
  ): Promise<StageProgress[]> {
    // A load after a stopped undo («Continuar»): the bar of that undo is history.
    const next = [...current.filter((s) => s.stage !== 'apply' && s.stage !== 'revert'), apply];
    await db.import_runs.updateMany({
      where: tenantWhere(store(storeId), { id: runId, status }),
      data: { stage_progress: next as unknown as Prisma.InputJsonValue },
    });
    return next;
  }

  /**
   * One move of the load along the state machine (§13.2) with its guard
   * (`checkImportRunTransition`, u0-03), compare-and-set on the source status
   * and the owning job. The FIRST exit of `applying` to `completed`/`partial`
   * fixes `completed_at` and `undo_until` in the same statement. Returns
   * `false` when another actor moved the run first or the guard rejects.
   */
  async moveRun(
    db: ImportApplyDb,
    run: Pick<ImportApplyRunRow, 'id' | 'store_id' | 'completed_at' | 'error_detail'>,
    from: ImportRunMoveFrom,
    to: ImportRunMoveTo,
    now: Date,
  ): Promise<boolean> {
    // The count of the rows is written with the move (§18.1). `db` may
    // already be a transaction (a spec, a caller that opened one).
    const inTx = (fn: (tx: ImportApplyDb) => Promise<ImportRunMove | null>): Promise<ImportRunMove | null> =>
      '$transaction' in db && typeof db.$transaction === 'function'
        ? (db as unknown as TransactionStarter).$transaction(fn, LOAD_END_TX)
        : fn(db);
    if ('$transaction' in db && typeof db.$transaction === 'function' && LOAD_ENDS.includes(to.status)) {
      await this.prepareLoadEnd(db, run);
    }
    const move = await inTx((tx) => this.casMove(tx, run, from, to, now));
    if (!move) return false;
    await this.afterMove(move);
    return true;
  }

  /**
   * Results of the sheets that do not load, committed by stretches before the
   * move that ends the load. Harmless if the move then loses its
   * compare-and-set: they say the same whoever ends it.
   */
  async prepareLoadEnd(db: ImportApplyDb, run: Pick<ImportApplyRunRow, 'id' | 'store_id'>): Promise<void> {
    await writeOutcomesOutsideTheLoad(db, run);
  }

  /**
   * The compare-and-set of `moveRun` WITHOUT its post-move hooks: for a
   * caller that moves inside its own transaction (the reconciler holds the
   * run row) and fires `afterMove` once it committed — the hooks read and
   * lock the row from another connection. `db` must be a transaction: the
   * result of every row and `import_runs.tally` are written with the move
   * that ends the load, and a load that goes back or is discarded with
   * nothing written leaves none (§18.1, §18.2).
   */
  async casMove(
    db: ImportApplyDb,
    run: Pick<ImportApplyRunRow, 'id' | 'store_id' | 'completed_at' | 'error_detail'>,
    from: ImportRunMoveFrom,
    to: ImportRunMoveTo,
    now: Date,
  ): Promise<ImportRunMove | null> {
    const pagesDone = await this.pagesDone(db, run.store_id, run.id);
    const check = checkImportRunTransition(
      { status: from.status, needs_input_reason: from.needs_input_reason ?? null },
      { status: to.status, needs_input_reason: to.needs_input_reason ?? null },
      { pages_done: pagesDone, completed_at: run.completed_at, failure_code: to.failure_code ?? null },
    );
    if (!check.ok) return null;
    const moved = await db.import_runs.updateMany({
      where: tenantWhere(store(run.store_id), {
        id: run.id,
        status: from.status,
        // `needs_input` is one status with several reasons: the CAS pins it.
        ...(from.status === 'needs_input' && from.needs_input_reason
          ? { needs_input_reason: from.needs_input_reason }
          : {}),
        ...(from.job_id !== null ? { apply_job_id: from.job_id } : {}),
      }),
      data: {
        status: to.status,
        needs_input_reason: to.needs_input_reason ?? null,
        ...(to.failure_code ? { failure_code: to.failure_code } : {}),
        ...(to.error_detail !== undefined
          ? { error_detail: (to.error_detail ?? Prisma.DbNull) as Prisma.InputJsonValue }
          : {}),
        ...(check.sets_completion ? { completed_at: now, undo_until: importUndoUntil(now) } : {}),
        // A first load that stops for an approval gets a fresh life to obtain
        // it: its `expires_at` dates from the analysis, maybe almost gone (or
        // absent). A continuation waits until `undo_until` instead (§13.2).
        ...(to.status === 'needs_input' && to.needs_input_reason === 'approval' && run.completed_at === null
          ? { expires_at: importDraftExpiry(now) }
          : {}),
        // The result of its rows is known: their historical archive is due (§18.2, u6-02).
        ...(LOAD_ENDS.includes(to.status) ? { archive_status: 'pending' } : {}),
      },
    });
    if (moved.count === 0) return null;
    if (LOAD_ENDS.includes(to.status)) await settleRowOutcomes(db, run);
    else if (LOAD_DROPS.includes(to.status)) await clearRowOutcomes(db, run);
    if (to.status === 'ready') await this.rewindLoad(db, run);
    return {
      run_id: run.id,
      store_id: run.store_id,
      from: { status: from.status, needs_input_reason: from.needs_input_reason ?? null },
      to: { status: to.status, needs_input_reason: to.needs_input_reason ?? null },
      sets_completion: check.sets_completion,
      job_id: from.job_id,
    };
  }

  /**
   * A load that goes back to «Lista» wrote nothing, and from there the person
   * may change any row: the next one starts over. With the old cursor, a row
   * edited or included again behind it would never load, and nothing would
   * say so (u5-32). The stock that waits with what it needs keeps its notice:
   * {@link lateRowsAhead} finds it. A failed table keeps its errors and its state.
   */
  private async rewindLoad(db: ImportApplyDb, run: Pick<ImportApplyRunRow, 'id' | 'store_id'>): Promise<void> {
    const where = tenantWhere(store(run.store_id), { run_id: run.id });
    const tables = await db.import_tables.findMany({ where, select: { id: true, status: true, apply_cursor: true } });
    const walked = tables.filter((t) => t.status !== 'failed' && (t.status === 'applied' || readApplyCursor(t.apply_cursor).last_row_id !== null));
    if (walked.length === 0) return;
    const ids = walked.map((t) => BigInt(t.id));
    // The other notices of the load are said again by the page that writes the row.
    await importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_staging_rows" AS s
        SET "errors" = (
          SELECT COALESCE(jsonb_agg(i.issue ORDER BY i.n), '[]'::jsonb)
          FROM jsonb_array_elements(s."errors") WITH ORDINALITY AS i(issue, n)
          WHERE NOT (i.issue ->> 'stage' = 'apply' AND i.issue ->> 'severity' = 'warning')
            OR jsonb_typeof(i.issue -> 'late') = 'object')
        WHERE s."run_id" = ${run.id} AND s."table_id" = ANY(${ids}::bigint[]) AND ${tenantSql(store(run.store_id), 's')}
          AND s."errors" @> '[{"stage":"apply","severity":"warning"}]'::jsonb`,
    );
    const failed = await importScopedQueryRaw<{ table_id: string; n: number }[]>(
      db,
      importScopedSql`SELECT s."table_id"::text AS table_id, count(*)::int AS n FROM "import_staging_rows" s
        WHERE s."run_id" = ${run.id} AND ${tenantSql(store(run.store_id), 's')} AND s."excluded" = false AND s."status" = 'error'
          AND s."errors" @> '[{"stage":"apply"}]'::jsonb
        GROUP BY s."table_id"`,
    );
    const errorsOf = new Map(failed.map((row) => [row.table_id, Number(row.n)]));
    for (const table of walked) {
      const cursor: ImportApplyCursor = { last_row_id: null, pages_done: 0, pages_seen: 0, written: 0, errors: errorsOf.get(String(table.id)) ?? 0 };
      await this.saveTable(db, run.store_id, run.id, BigInt(table.id), { ...(table.status === 'applied' ? { status: 'ready' } : {}), cursor });
    }
    const counters = { created: 0, updated: 0, skipped: 0, errors: [...errorsOf.values()].reduce((sum, n) => sum + n, 0) };
    await importScopedExecuteRaw(
      db,
      importScopedSql`UPDATE "import_runs" SET "counters" = COALESCE("counters", '{}'::jsonb) || ${jsonb(counters)}
        WHERE "id" = ${run.id} AND ${tenantSql(store(run.store_id))}`,
    );
  }

  /** Post-move hooks (bell, `import.run.finished`) of a committed move. */
  async afterMove(move: ImportRunMove): Promise<void> {
    await this.hooks?.afterMove(move);
  }

  /** `import.run.finished` again for an ended run that kept its Vex reservation. */
  async reclaimFinished(run: { id: number; store_id: number }): Promise<boolean> {
    return (await this.hooks?.reclaimFinished(run)) ?? false;
  }
}
