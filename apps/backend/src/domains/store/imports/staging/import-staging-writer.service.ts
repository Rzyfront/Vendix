import { Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  IMPORT_LIMITS,
  importStagingBudgetOutcome,
} from '../contracts/import-decisions';
import {
  checkImportRunTransition,
  importDocumentRowRef,
  importSheetRowRef,
  type ImportRunStatus,
  type ImportTargetKey,
  type NeedsInputReason,
} from '../contracts/imports-contract';
import { aiTableGroups, aiTablePeers, isAiTable, isUndecided } from '../analysis/ai-table-groups';
import { documentTablePage } from '../extract/document/document-check.types';
import { CascadeTargetCatalog, importTargetChoices } from '../classify/cascade/target-catalog';
import { IMPORT_TARGET_LABELS } from '../classify/cascade/target-labels';
import {
  importLoadRowLimit,
  importSplitAsked,
} from '../extract/tabular/tabular-limits';
import { hasSomethingUnread, refreshNotice, releaseNotice, rowLimitCard, rowsToLoad, waitsForUnsolvedPages } from '../split/import-split-notice';
import { ImportRunAccessService } from './import-run-access.service';
import { ImportStagingDecisionsService } from './import-staging-decisions.service';
import { ImportStagingValidationService } from './import-staging-validation.service';
import { ImportStagingRepository, type StagingInsertRow } from './import-staging.repository';
import {
  columnsByHeader,
  compileLayout,
  fileCells,
  movedRef,
  readColumnMap,
  readLayoutOps,
  readRaw,
  type CompiledLayout,
} from './staging-layout';
import {
  STAGING_IGNORED_TABLE_STATUSES,
  STAGING_REPLACED_BY_KEY,
  type StagingRaw,
  type StagingRowDoubt,
  type StagingRowRecord,
  type StagingRowUpdate,
  type StagingRunRecord,
  type StagingTableRecord,
} from './staging.types';

/** Statuses in which the analysis may still write staging rows. */
const WRITABLE: readonly ImportRunStatus[] = ['analyzing'];

/** Row ref of a sheet row, or of a document row when `page` is known (§4.3). */
export function stagingRowRef(sourceId: number, tableKey: string, rowNumber: number, page?: number, rowInPage?: number): string {
  return page !== undefined
    ? importDocumentRowRef(sourceId, page, rowInPage ?? rowNumber)
    : importSheetRowRef(sourceId, tableKey, rowNumber);
}

/** What the person did to a row of the replaced table, in the columns of the new one. */
interface CarriedRow {
  edits: Record<string, string>;
  edited: boolean;
  excluded: boolean;
}

/**
 * Columns the corrected table shares with the one it replaces, old position →
 * new one. `null` when they share less than half: it is another list, and its
 * rows have nothing to do with the old ones.
 */
function sharedColumns(
  oldTable: StagingTableRecord,
  newTable: StagingTableRecord,
  widths: { before: number; after: number },
): Map<number, number> | null {
  const entries = (table: StagingTableRecord) =>
    readColumnMap(table.column_map).filter((c) => typeof c.column_index === 'number');
  const [before, after] = [entries(oldTable), entries(newTable)];
  const at = columnsByHeader(
    before,
    after.map((c) => ({ index: c.column_index as number, header_key: headerKey(String(c.header ?? '')) })),
  );
  // Columns neither map names stay in their place.
  const named = new Set([...before, ...after].map((c) => c.column_index));
  for (let i = 0; i < Math.min(widths.before, widths.after); i++) if (!named.has(i)) at.set(i, i);
  return at.size > 0 && at.size * 2 >= Math.min(widths.before, widths.after) ? at : null;
}

/** One extracted row handed to the writer. */
export interface StagingExtractedRow {
  /** 1-based, stable across retries (the idempotency key with the table). */
  row_number: number;
  cells: string[];
  /** Text of the file where `cells` holds a reading of it (`StagingRaw.file`). */
  file?: Record<string, string>;
  /** Cells that are numbers of the file (`StagingRaw.native`). */
  native?: string[];
  /** Cells of a count merged over several rows (`StagingRaw.merged`). */
  merged?: string[];
  page?: number;
  row_in_page?: number;
  confidence?: number | null;
  /** Why the extractor doubts the row (kept in `raw.doubt`, shown as a warning). */
  doubt?: StagingRowDoubt;
  /** Positions in `cells` the model was not sure of. */
  uncertain?: number[];
  /** Positions in `cells` with a value that could not be put back. */
  unrecovered?: number[];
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
    /** Modules a card offers when nobody says them. */
    @Optional() private readonly catalog?: CascadeTargetCatalog,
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
            ...(r.file ? { file: r.file } : {}),
            ...(r.native?.length ? { native: r.native } : {}),
            ...(r.merged?.length ? { merged: r.merged } : {}),
            ...(r.doubt ? { doubt: { code: r.doubt.code, message: r.doubt.message } } : {}),
            ...(r.uncertain?.length ? { uncertain: r.uncertain } : {}),
            ...(r.unrecovered?.length ? { unrecovered: r.unrecovered } : {}),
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
   * finds in-file duplicates in SQL and validates in pages of 500. A table read
   * from a document is not checked here but once per file, with
   * {@link checkDocuments}, when all of them are ready. `regrouped`: the
   * {@link documentTables} read before a page was read again.
   */
  async prepareTable(
    run: StagingRunRecord,
    tableId: bigint,
    checkpoint?: () => Promise<void>,
    regrouped?: readonly bigint[],
  ): Promise<void> {
    await this.validation.revalidateTable(run, tableId, checkpoint, { documents: false, ...(regrouped ? { regrouped } : {}) });
  }

  /** {@link prepareTable} of the tables that got their module together (u4-09): what depends on them, once. */
  async prepareTables(run: StagingRunRecord, tableIds: readonly bigint[], checkpoint?: () => Promise<void>): Promise<void> {
    if (tableIds.length) await this.validation.revalidateTables(run, tableIds, checkpoint, { documents: false });
  }

  /** The other pages of the documents of `tableIds`, while these still say which ones (u4-07). */
  async documentTables(run: StagingRunRecord, tableIds: readonly bigint[]): Promise<bigint[]> {
    if (tableIds.length === 0) return [];
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, id: { in: [...tableIds] } },
      omit: { row_ledger: true },
    })) as StagingTableRecord[];
    const found = new Set<bigint>();
    for (const table of tables) (await this.validation.documentTables(run, table)).forEach((id) => found.add(id));
    return [...found];
  }

  /** Checks what the AI read so far (E4, u4-03): also when the read stops half way. */
  async checkDocuments(run: StagingRunRecord, sourceId?: number, checkpoint?: () => Promise<void>): Promise<void> {
    await this.validation.validateDocuments(run, sourceId, checkpoint);
  }

  /**
   * «¿A qué módulo va esta tabla?»: a table without a clear module (a page
   * read again, §7.6) never loads nor is lost in silence, because its open
   * card keeps the run in `needs_input(decisions)`. `again` replaces the
   * answer it had: answering validates the table. Without `options` it offers
   * every module that is on, the one it has, or leaving it out. A page whose
   * question is already open in another one of its group (u4-09) opens none.
   */
  async askTarget(
    run: StagingRunRecord,
    tableId: bigint,
    options?: { value: string; label: string }[],
    again = false,
  ): Promise<void> {
    const table = (await this.prisma.import_tables.findFirst({
      where: { id: tableId, run_id: run.id },
      select: { target_key: true, status: true },
    })) as { target_key: string | null; status: string } | null;
    if (!table || STAGING_IGNORED_TABLE_STATUSES.includes(table.status)) return;
    if (again) await this.decisions.obsolete(run.id, tableId, 'target');
    else if (await this.decisions.find(run.id, tableId, 'target')) return;
    else if (!table.target_key && (await this.askedInGroup(run.id, tableId))) return;
    await this.decisions.ensure(run, {
      kind: 'target',
      table_id: tableId,
      impact: 'high',
      options: options ?? this.targetChoices(table.target_key),
      ...(table.target_key ? { suggested: table.target_key } : {}),
    });
  }

  /** The module the table has first, when the catalog does not list it (or nobody has the catalog). */
  private targetChoices(own: string | null): { value: string; label: string }[] {
    const choices = importTargetChoices(this.catalog ?? { list: () => [] });
    return !own || choices.some((c) => c.value === own)
      ? choices
      : [{ value: own, label: IMPORT_TARGET_LABELS[own as ImportTargetKey] ?? own }, ...choices];
  }

  /**
   * Before the run stops waiting for the AI («Seguir sin IA», the last page left
   * out or written by hand): what was read, checked with the rows that stay
   * (u5-43). A process that died between deleting a page half read and checking
   * the rest (`AiPauseService`) left the totals of before, and nobody else
   * would look at them again.
   */
  async recheckRead(run: StagingRunRecord): Promise<void> {
    const tables = (await this.tablesOf(run.id)).filter((t) => isAiTable(t) && !STAGING_IGNORED_TABLE_STATUSES.includes(t.status));
    const waiting = await this.waitingForAi(run.id, tables);
    const stale: bigint[] = [];
    for (const table of tables) {
      if (!waiting.has(table.id) && (await this.rowsOf(run.id, table.id)) !== table.row_count) stale.push(table.id);
    }
    await this.prepareTables(run, stale);
    await this.checkDocuments(run);
  }

  private rowsOf(runId: number, tableId: bigint): Promise<number> {
    return this.prisma.import_staging_rows.count({ where: { run_id: runId, table_id: tableId } });
  }

  /**
   * «Nunca queda una página sin módulo y sin explicación» (u4-09): the groups
   * the AI read with neither a module nor a live question get ONE card. A table
   * without rows has nothing to take anywhere: it never asks (u5-43). No AI
   * and no classification: it is what holds when nobody could decide. `skip`:
   * tables still being read; by default, the ones of the pages waiting for the
   * AI, whose rows leave if nobody reads the rest.
   */
  async askUndecided(run: StagingRunRecord, skip?: ReadonlySet<bigint>): Promise<void> {
    const groups = await this.unasked(run.id);
    if (!groups.length) return;
    const reading = skip ?? (await this.waitingForAi(run.id, groups.flat()));
    for (const group of groups) {
      for (const table of group) {
        if (reading.has(table.id) || (await this.rowsOf(run.id, table.id)) === 0) continue;
        await this.askTarget(run, table.id);
        break;
      }
    }
  }

  private async waitingForAi(runId: number, tables: readonly StagingTableRecord[]): Promise<Set<bigint>> {
    const sources = (await this.prisma.import_sources.findMany({
      where: { run_id: runId },
      select: { id: true, pages_pending: true },
    })) as { id: number; pages_pending: number[] | null }[];
    const pending = new Map(sources.map((s) => [s.id, new Set(s.pages_pending ?? [])]));
    return new Set(tables.filter((t) => pending.get(t.source_id)?.has(documentTablePage(t) ?? 0)).map((t) => t.id));
  }

  /** Tables without a module of the groups where no card asks for it. */
  private async unasked(runId: number): Promise<StagingTableRecord[][]> {
    const tables = await this.tablesOf(runId);
    const undecided = tables.filter((t) => isAiTable(t) && isUndecided(t));
    if (!undecided.length) return [];
    const asked = await this.decisions.asked(runId, undecided.map((t) => t.id), 'target');
    return aiTableGroups(tables)
      .map((group) => group.filter(isUndecided))
      .filter((group) => group.length > 0 && !group.some((t) => asked.has(t.id)));
  }

  /** Another page of its group already asks where they all go. */
  private async askedInGroup(runId: number, tableId: bigint): Promise<boolean> {
    const peers = aiTablePeers(await this.tablesOf(runId), { id: tableId }).filter(isUndecided);
    return (await this.decisions.asked(runId, peers.map((t) => t.id), 'target')).size > 0;
  }

  private async tablesOf(runId: number): Promise<StagingTableRecord[]> {
    return (await this.prisma.import_tables.findMany({
      where: { run_id: runId },
      omit: { row_ledger: true },
      orderBy: { id: 'asc' },
    })) as StagingTableRecord[];
  }

  /**
   * After an AI read closes (§12.1): what it read is checked and the run's
   * rows are recounted; above `max_rows` a `row_limit` card reopens the run in
   * `needs_input(decisions)`. Returns `true` when the cap was exceeded.
   *
   * Pages read again under the notice «Quedaron páginas sin leer»: it closes
   * if everything fits now and nothing is left to read (u5-59), and stays as it
   * was if something is, also with `true`; over the cap, «Dividir» stays there
   * and nothing is cut until the person asks for it (u5-43).
   */
  async closeAiRead(run: StagingRunRecord): Promise<boolean> {
    await this.askUndecided(run, new Set());
    await this.checkDocuments(run);
    const limit = importLoadRowLimit(await rowsToLoad(this.prisma, run.id));
    const noticed = await this.noticed(run.id);
    if (noticed && !limit) {
      if (await hasSomethingUnread(this.prisma, noticed)) {
        await this.moveToDecisions(run);
        return true;
      }
      await releaseNotice(this.prisma, this.decisions, noticed);
    }
    // «Dividir» already asked: the cut at the end of the analysis takes these rows (u2-10).
    const cutPending = !noticed && limit?.can_split === null && (await this.splitPending(run.id));
    if (!limit || cutPending) {
      // Back under the cap (reduced file): an old card no longer holds.
      await this.decisions.obsolete(run.id, null, 'row_limit');
      return false;
    }
    if (noticed) await refreshNotice(this.prisma, this.decisions, noticed, limit);
    else await this.decisions.ensure(run, rowLimitCard(limit));
    await this.moveToDecisions(run);
    return true;
  }

  /** The run as it is now, if it waits under the notice of the unsolved pages. */
  private async noticed(runId: number): Promise<StagingRunRecord | null> {
    const run = (await this.prisma.import_runs.findFirst({ where: { id: runId } })) as StagingRunRecord | null;
    return run && waitsForUnsolvedPages(run.error_detail) ? run : null;
  }

  /** The run was asked to be divided and has no part 2 yet. */
  private async splitPending(runId: number): Promise<boolean> {
    const run = await this.prisma.import_runs.findFirst({
      where: { id: runId },
      select: { split_group_id: true, split_part: true, context: true },
    });
    if (!run || !importSplitAsked(run)) return false;
    return (await this.prisma.import_runs.count({ where: { split_group_id: run.split_group_id, id: { not: runId } } })) === 0;
  }

  /**
   * A corrected file uploaded to the same run (§7.6): its rows replace the
   * old table's. Rows that did not change keep the person's edits and
   * exclusions, and the rows they added by hand come along; the old table
   * leaves the run (`skipped`, `decided_by.replaced_by`, rows deleted) and the
   * preview no longer serves it. Safe to run again after a killed worker.
   */
  async reconcileCorrectedTable(
    run: StagingRunRecord,
    oldTableId: bigint,
    newTableId: bigint,
    checkpoint?: () => Promise<void>,
  ): Promise<number> {
    const [oldTable, newTable] = (await Promise.all([
      this.prisma.import_tables.findFirst({ where: { id: oldTableId, run_id: run.id }, omit: { row_ledger: true } }),
      this.prisma.import_tables.findFirst({ where: { id: newTableId, run_id: run.id }, omit: { row_ledger: true } }),
    ])) as (StagingTableRecord | null)[];
    if (!oldTable || !newTable) return 0;
    // Same mapping as the table it replaces, unless the analysis decided one.
    if (!Array.isArray(newTable.column_map) || newTable.column_map.length === 0) {
      const inherited = {
        target_key: oldTable.target_key,
        movement: oldTable.movement,
        column_map: oldTable.column_map ?? [],
        layout_ops: oldTable.layout_ops ?? null,
      };
      Object.assign(newTable, inherited);
      await this.prisma.import_tables.updateMany({
        where: { id: newTableId, run_id: run.id },
        data: {
          ...inherited,
          column_map: inherited.column_map as Prisma.InputJsonValue,
          layout_ops: (inherited.layout_ops ?? Prisma.DbNull) as Prisma.InputJsonValue,
        },
      });
    }
    const kept = await this.carryRows(run, oldTable, newTable);
    const regrouped = await this.validation.documentTables(run, oldTable);
    await this.validation.revalidateTable(run, newTableId, checkpoint, { documents: false });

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
    // The document was validated with both versions of the table in the run.
    await this.validation.revalidateDocuments(run, [newTableId, ...regrouped], checkpoint);
    return kept;
  }

  /**
   * Takes what the person did to the rows of `oldTable` to the same rows of
   * `newTable`. Two rows are the same when the file says the same in every
   * column both versions have, found by header: never by the text the staging
   * reads (one more row can change how a whole column is read) nor by
   * `match_key` (it already includes the edits). Equal rows pair in order.
   */
  private async carryRows(run: StagingRunRecord, oldTable: StagingTableRecord, newTable: StagingTableRecord): Promise<number> {
    const tenant = this.access.tenantOf(run);
    const before = { layout: compileLayout(readLayoutOps(oldTable.layout_ops)), where: { run_id: run.id, table_id: oldTable.id } };
    const after = { layout: compileLayout(readLayoutOps(newTable.layout_ops)), where: { run_id: run.id, table_id: newTable.id } };
    const width = await this.repo.maxWidth(tenant, run.id, newTable.id);
    const at = sharedColumns(oldTable, newTable, {
      before: (await this.repo.maxWidth(tenant, run.id, oldTable.id)) - before.layout.merges.length,
      after: width - after.layout.merges.length,
    });
    if (!at) return 0;
    const pairs = [...at];
    /** Shared content of a row; `null` for a row added by hand (the file says nothing in it). */
    const contentOf = (raw: StagingRaw, layout: CompiledLayout, columns: readonly number[]): string | null => {
      const cells = fileCells(raw, layout);
      return cells.every((c) => c === '') ? null : JSON.stringify(columns.map((i) => cells[i] ?? ''));
    };
    const oldContent = (raw: StagingRaw) => contentOf(raw, before.layout, pairs.map(([from]) => from));
    const newContent = (raw: StagingRaw) => contentOf(raw, after.layout, pairs.map(([, to]) => to));
    const carriedOf = (row: StagingRowRecord, raw: StagingRaw): CarriedRow | null => {
      const edits: Record<string, string> = {};
      for (const [ref, value] of Object.entries(raw.edits ?? {})) {
        const next = movedRef(ref, at);
        if (next !== null) edits[next] = value;
      }
      const edited = Object.keys(edits).length > 0;
      // A row a layout op removed was not left out by the person.
      const excluded = row.excluded && !raw.layout_dropped;
      return edited || excluded ? { edits, edited, excluded } : null;
    };

    // Only the contents worth following stay in memory.
    const contents = new Set<string>();
    const added = new Map<string, CarriedRow>();
    await this.eachPage({ ...before.where, OR: [{ edited: true }, { excluded: true }] }, (rows) => {
      for (const row of rows) {
        const raw = readRaw(row.raw);
        const carried = carriedOf(row, raw);
        if (!carried) continue;
        const content = oldContent(raw);
        if (content !== null) contents.add(content);
        else if (carried.edited) added.set(row.row_ref, carried);
      }
    });
    if (!contents.size && !added.size) return 0;

    const seen = new Map<string, number>();
    /** Content plus its turn among the equal rows. */
    const turnOf = (content: string | null): string | null => {
      if (content === null || !contents.has(content)) return null;
      const turn = (seen.get(content) ?? 0) + 1;
      seen.set(content, turn);
      return `${turn}|${content}`;
    };
    const carriedRows = new Map<string, CarriedRow>();
    if (contents.size) {
      await this.eachPage(before.where, (rows) => {
        for (const row of rows) {
          const raw = readRaw(row.raw);
          const turn = turnOf(oldContent(raw));
          const carried = turn === null ? null : carriedOf(row, raw);
          if (turn !== null && carried) carriedRows.set(turn, carried);
        }
      });
      seen.clear();
    }

    let kept = 0;
    let last = 0;
    /** Rows by hand a killed attempt had already brought. */
    const brought = new Set<string>();
    await this.eachPage(after.where, async (rows) => {
      const matched: { row: StagingRowRecord; raw: StagingRaw; carried: CarriedRow }[] = [];
      for (const row of rows) {
        last = row.row_number;
        const raw = readRaw(row.raw);
        if (raw.added_from !== undefined) brought.add(raw.added_from);
        const turn = turnOf(newContent(raw));
        const carried = turn === null ? undefined : carriedRows.get(turn);
        if (carried) matched.push({ row, raw, carried });
      }
      await this.repo.updateRows(
        tenant,
        run.id,
        matched.map(
          ({ row, raw, carried }): StagingRowUpdate => ({
            id: row.id,
            raw: { ...raw, edits: carried.edits },
            excluded: carried.excluded,
            ...(carried.excluded ? { status: 'excluded' as const } : {}),
          }),
        ),
      );
      await this.markEdited(run, matched.filter((m) => m.carried.edited).map((m) => m.row.id));
      kept += matched.length;
    });

    const pending = [...added].filter(([ref]) => !brought.has(ref));
    for (let i = 0; i < pending.length; i += IMPORT_LIMITS.validatePageSize) {
      const chunk = pending.slice(i, i + IMPORT_LIMITS.validatePageSize).map(([added_from, carried]): StagingInsertRow => {
        const row_number = ++last;
        const row_ref = stagingRowRef(newTable.source_id, newTable.table_key, row_number);
        const cells = Array<string>(Math.max(1, width)).fill('');
        return { row_ref, row_number, group_key: row_ref, raw: { cells, edits: carried.edits, added_from } };
      });
      await this.repo.insertChunk(tenant, run.id, newTable.id, chunk, WRITABLE);
    }
    if (added.size) {
      await this.eachPage(after.where, async (rows) => {
        const mine = rows.flatMap((row) => {
          const carried = added.get(readRaw(row.raw).added_from ?? '');
          return carried ? [{ row, carried }] : [];
        });
        const excluded = mine.filter((m) => m.carried.excluded);
        await this.repo.updateRows(tenant, run.id, excluded.map((m) => ({ id: m.row.id, excluded: true, status: 'excluded' as const })));
        await this.markEdited(run, mine.map((m) => m.row.id));
      });
    }
    return kept + added.size;
  }

  private async markEdited(run: StagingRunRecord, ids: bigint[]): Promise<void> {
    if (!ids.length) return;
    await this.prisma.import_staging_rows.updateMany({ where: { run_id: run.id, id: { in: ids } }, data: { edited: true } });
  }

  /** The rows of `where`, by pages, in the order of the file. */
  private async eachPage(
    where: Prisma.import_staging_rowsWhereInput,
    fn: (rows: StagingRowRecord[]) => void | Promise<void>,
  ): Promise<void> {
    let last = 0;
    for (;;) {
      const page = (await this.prisma.import_staging_rows.findMany({
        where: { ...where, row_number: { gt: last } },
        orderBy: { row_number: 'asc' },
        take: IMPORT_LIMITS.validatePageSize,
      })) as StagingRowRecord[];
      if (page.length) await fn(page);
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
