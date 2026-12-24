import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  IMPORT_LIMITS,
  IMPORT_MAX_ROWS,
  importStagingBudgetOutcome,
} from '../contracts/import-decisions';
import {
  checkImportRunTransition,
  importDocumentRowRef,
  importSheetRowRef,
  type ImportRunStatus,
  type NeedsInputReason,
} from '../contracts/imports-contract';
import {
  importRowLimit,
  importRowLimitOffers,
  IMPORT_REMOVE_FILE_LABEL,
  IMPORT_SPLIT_OFFER_LABEL,
} from '../extract/tabular/tabular-limits';
import { ImportRunAccessService } from './import-run-access.service';
import { ImportStagingDecisionsService } from './import-staging-decisions.service';
import { ImportStagingValidationService } from './import-staging-validation.service';
import { ImportStagingRepository, type StagingInsertRow } from './import-staging.repository';
import { readRaw } from './staging-layout';
import { STAGING_REPLACED_BY_KEY, type StagingRowDoubt, type StagingRowRecord, type StagingRunRecord, type StagingTableRecord } from './staging.types';

/** Statuses in which the analysis may still write staging rows. */
const WRITABLE: readonly ImportRunStatus[] = ['analyzing'];

/** Row ref of a sheet row, or of a document row when `page` is known (§4.3). */
export function stagingRowRef(sourceId: number, tableKey: string, rowNumber: number, page?: number, rowInPage?: number): string {
  return page !== undefined
    ? importDocumentRowRef(sourceId, page, rowInPage ?? rowNumber)
    : importSheetRowRef(sourceId, tableKey, rowNumber);
}

/** What the file said in a row, without the person's edits. */
const contentOf = (row: Pick<StagingRowRecord, 'raw'>): string => JSON.stringify(readRaw(row.raw).cells);

/** One extracted row handed to the writer. */
export interface StagingExtractedRow {
  /** 1-based, stable across retries (the idempotency key with the table). */
  row_number: number;
  cells: string[];
  page?: number;
  row_in_page?: number;
  confidence?: number | null;
  /** Why the extractor doubts the row (kept in `raw.doubt`, shown as a warning). */
  doubt?: StagingRowDoubt;
}

export interface StagingTableInput {
  source_id: number;
  table_key: string;
  locator: string | null;
  layout: 'grid' | 'raw' | null;
}

/** Outcome of the staging budget check (§4.3). */
export type StagingCapacityOutcome = { fits: true } | { fits: false; live_rows: number };

/**
 * Stage 5–6 writes of the analysis (§3.1, §4.3): what the extractor (f1-07)
 * calls to stage rows. Every write is idempotent — tables upsert by
 * `(run_id, source_id, table_key)` and rows insert with
 * `ON CONFLICT (table_id, row_number) DO NOTHING` — so a worker killed in the
 * middle and retried resumes from `max(row_number)` and never duplicates a
 * row (no false «SKU repetidos»).
 */
@Injectable()
export class ImportStagingWriterService {
  constructor(
    private readonly prisma: StorePrismaService,
    private readonly repo: ImportStagingRepository,
    private readonly access: ImportRunAccessService,
    private readonly validation: ImportStagingValidationService,
    private readonly decisions: ImportStagingDecisionsService,
  ) {}

  /**
   * Staging budget of the store (§4.3) for `newRows` more rows: when it does
   * not fit the run goes to `needs_input(decisions)` with a `staging_capacity`
   * card («Reintentar análisis») — never `failed`. Only live runs count
   * (`analyzing`, `needs_input`, `ready`, `queued`, `applying`).
   */
  async reserveCapacity(run: StagingRunRecord, newRows: number): Promise<StagingCapacityOutcome> {
    const tenant = this.access.tenantOf(run);
    const live = await this.repo.liveStagingRuns(tenant, run.id);
    const liveRows = live.reduce((sum, r) => sum + r.rows, 0);
    const outcome = importStagingBudgetOutcome(liveRows, newRows);
    if (outcome.fits) {
      await this.decisions.obsolete(run.id, null, 'staging_capacity');
      return { fits: true };
    }
    await this.decisions.ensure(run, {
      kind: 'staging_capacity',
      table_id: null,
      impact: 'high',
      options: [{ value: 'retry', label: 'Reintentar análisis' }],
      details: {
        live_rows: liveRows,
        new_rows: newRows,
        max: IMPORT_LIMITS.maxLiveStagingRowsPerStore,
        runs: live.map((r) => ({ public_id: r.public_id, number: r.number, rows: r.rows })),
      },
    });
    await this.moveToDecisions(run);
    return { fits: false, live_rows: liveRows };
  }

  /** The table of the run (created or found again on a retry); `null` if the run left `analyzing`. */
  async ensureTable(run: StagingRunRecord, table: StagingTableInput): Promise<bigint | null> {
    return this.repo.ensureTable(this.access.tenantOf(run), run.id, table, WRITABLE);
  }

  /** Where a retried extractor resumes: the last row written (0 when none). */
  async resumeFrom(run: StagingRunRecord, tableId: bigint): Promise<number> {
    return this.repo.maxRowNumber(this.access.tenantOf(run), run.id, tableId);
  }

  /**
   * Writes rows in chunks of `stagingWriteChunkRows`. Rows already written
   * (same `row_number`) are ignored by the database, not by this code, so a
   * retry that re-sends them is harmless. Returns the rows really inserted.
   */
  async writeRows(
    run: StagingRunRecord,
    table: Pick<StagingTableRecord, 'id' | 'source_id' | 'table_key'>,
    rows: readonly StagingExtractedRow[],
  ): Promise<number> {
    const tenant = this.access.tenantOf(run);
    let inserted = 0;
    for (let i = 0; i < rows.length; i += IMPORT_LIMITS.stagingWriteChunkRows) {
      const chunk: StagingInsertRow[] = rows.slice(i, i + IMPORT_LIMITS.stagingWriteChunkRows).map((r) => {
        const row_ref = stagingRowRef(table.source_id, table.table_key, r.row_number, r.page, r.row_in_page);
        return {
          row_ref,
          row_number: r.row_number,
          group_key: row_ref,
          raw: {
            cells: r.cells.map((c) => (c == null ? '' : String(c))),
            ...(r.doubt ? { doubt: { code: r.doubt.code, message: r.doubt.message } } : {}),
          },
          extraction_confidence: r.confidence ?? null,
        };
      });
      inserted += await this.repo.insertChunk(tenant, run.id, table.id, chunk, WRITABLE);
    }
    return inserted;
  }

  /**
   * Stage 6 of one table: projects the rows through its column map and
   * layout ops — the u2-02 `format_ops` included: `CascadePersistenceService`
   * stores them in `import_tables.layout_ops` as `split` / `parse` ops with
   * `suggested_by`, applied here like the manual ones —, resolves relations by batches,
   * finds in-file duplicates in SQL and validates in pages of 500.
   */
  async prepareTable(run: StagingRunRecord, tableId: bigint): Promise<void> {
    await this.validation.revalidateTable(run, tableId);
  }

  /**
   * After an AI read closes (§12.1): the run's rows are recounted; above
   * `IMPORT_MAX_ROWS` a `row_limit` card reopens the run in
   * `needs_input(decisions)`. Returns `true` when the cap was exceeded.
   */
  async closeAiRead(run: StagingRunRecord): Promise<boolean> {
    const rows = await this.repo.countRunRows(this.access.tenantOf(run), run.id);
    if (rows <= IMPORT_MAX_ROWS) {
      // Back under the cap (split, reduced file): an old card no longer holds.
      await this.decisions.obsolete(run.id, null, 'row_limit');
      return false;
    }
    const limit = importRowLimit(rows);
    const offers = importRowLimitOffers(rows);
    await this.decisions.ensure(run, {
      kind: 'row_limit',
      table_id: null,
      impact: 'high',
      options: offers.map((label) => ({
        value: label === IMPORT_SPLIT_OFFER_LABEL ? 'split' : label === IMPORT_REMOVE_FILE_LABEL ? 'remove_file' : label,
        label,
      })),
      details: { ...(limit ?? {}), reason: 'ai_read' },
    });
    await this.moveToDecisions(run);
    return true;
  }

  /**
   * A corrected file uploaded to the same run (§7.6): its rows replace the
   * old table's. Rows that did not change keep the person's edits and
   * exclusions (matched by the cells the file brought); the old table
   * leaves the run (`skipped`, `decided_by.replaced_by`, rows deleted) and the
   * preview no longer serves it.
   */
  async reconcileCorrectedTable(run: StagingRunRecord, oldTableId: bigint, newTableId: bigint): Promise<number> {
    const [oldTable, newTable] = (await Promise.all([
      this.prisma.import_tables.findFirst({ where: { id: oldTableId, run_id: run.id } }),
      this.prisma.import_tables.findFirst({ where: { id: newTableId, run_id: run.id } }),
    ])) as (StagingTableRecord | null)[];
    if (!oldTable || !newTable) return 0;
    // Same mapping as the table it replaces, unless the analysis decided one.
    if (!Array.isArray(newTable.column_map) || newTable.column_map.length === 0) {
      await this.prisma.import_tables.updateMany({
        where: { id: newTableId, run_id: run.id },
        data: {
          target_key: oldTable.target_key,
          movement: oldTable.movement,
          column_map: (oldTable.column_map ?? []) as Prisma.InputJsonValue,
          layout_ops: (oldTable.layout_ops ?? Prisma.DbNull) as Prisma.InputJsonValue,
        },
      });
    }
    await this.validation.revalidateTable(run, newTableId);

    // Rows are matched by what the file says (`raw.cells`), never by
    // `match_key`: that one already includes the person's edits, so a row
    // whose SKU they fixed would not find itself. Equal rows pair in order.
    const touchedRows = { run_id: run.id, table_id: oldTableId, OR: [{ edited: true }, { excluded: true }] };
    const contents = new Set<string>();
    await this.eachRow(touchedRows, (r) => void contents.add(contentOf(r)));

    let kept = 0;
    if (contents.size) {
      const seen = new Map<string, number>();
      /** Content plus its turn among the equal rows, only for the contents worth it. */
      const turnOf = (r: StagingRowRecord): string | null => {
        const content = contentOf(r);
        if (!contents.has(content)) return null;
        const turn = (seen.get(content) ?? 0) + 1;
        seen.set(content, turn);
        return `${turn}|${content}`;
      };
      const carried = new Map<string, Pick<StagingRowRecord, 'raw' | 'edited' | 'excluded'>>();
      await this.eachRow({ run_id: run.id, table_id: oldTableId }, (r) => {
        const turn = turnOf(r);
        if (turn && (r.edited || r.excluded)) carried.set(turn, r);
      });
      seen.clear();
      const touched: bigint[] = [];
      await this.eachRow({ run_id: run.id, table_id: newTableId }, async (r) => {
        const turn = turnOf(r);
        const old = turn ? carried.get(turn) : undefined;
        if (!old) return;
        await this.prisma.import_staging_rows.updateMany({
          where: { id: r.id, run_id: run.id },
          data: {
            raw: { ...readRaw(r.raw), edits: readRaw(old.raw).edits ?? {} } as unknown as Prisma.InputJsonValue,
            edited: old.edited,
            excluded: old.excluded,
            ...(old.excluded ? { status: 'excluded' } : {}),
          },
        });
        touched.push(r.id);
        kept++;
      });
      for (let i = 0; i < touched.length; i += IMPORT_LIMITS.validatePageSize) {
        await this.validation.revalidateRows(run, newTableId, touched.slice(i, i + IMPORT_LIMITS.validatePageSize));
      }
    }
    // The old table leaves the run: its rows go (they would weigh twice in the
    // store budget and in the row cap) and it stays only as a trace.
    await this.prisma.import_staging_rows.deleteMany({ where: { run_id: run.id, table_id: oldTableId } });
    await this.prisma.import_tables.updateMany({
      where: { id: oldTableId, run_id: run.id },
      data: {
        status: 'skipped',
        decided_by: {
          ...((oldTable.decided_by && typeof oldTable.decided_by === 'object' ? oldTable.decided_by : {}) as Record<string, unknown>),
          [STAGING_REPLACED_BY_KEY]: newTableId.toString(),
        } as Prisma.InputJsonValue,
      },
    });
    await this.decisions.obsoleteTable(run.id, oldTableId);
    return kept;
  }

  /** Every row of `where`, by pages, in the order of the file. */
  private async eachRow(
    where: Prisma.import_staging_rowsWhereInput,
    fn: (row: StagingRowRecord) => void | Promise<void>,
  ): Promise<void> {
    let last = 0;
    for (;;) {
      const page = (await this.prisma.import_staging_rows.findMany({
        where: { ...where, row_number: { gt: last } },
        orderBy: { row_number: 'asc' },
        take: IMPORT_LIMITS.validatePageSize,
      })) as StagingRowRecord[];
      for (const row of page) await fn(row);
      if (page.length < IMPORT_LIMITS.validatePageSize) return;
      last = page[page.length - 1].row_number;
    }
  }

  /** `analyzing` / review → `needs_input(decisions)` (compare-and-set). */
  private async moveToDecisions(run: StagingRunRecord): Promise<void> {
    const reason = (run.needs_input_reason ?? null) as NeedsInputReason | null;
    const to = { status: 'needs_input' as ImportRunStatus, needs_input_reason: 'decisions' as NeedsInputReason };
    const from = { status: run.status as ImportRunStatus, needs_input_reason: reason };
    if (from.status === to.status && from.needs_input_reason === to.needs_input_reason) return;
    if (!checkImportRunTransition(from, to, { pages_done: 0, completed_at: run.completed_at }).ok) return;
    await this.prisma.import_runs.updateMany({
      where: { id: run.id, status: run.status, needs_input_reason: run.needs_input_reason },
      data: to,
    });
  }
}
