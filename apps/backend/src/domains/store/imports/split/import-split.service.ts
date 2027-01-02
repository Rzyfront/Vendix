import { randomUUID } from 'crypto';
import { Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ErrorCodes, VendixHttpException } from '@common/errors';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import {
  importScopedExecuteRaw,
  importScopedQueryRaw,
  importScopedSql,
  importScopedTx,
  tenantSql,
  type ImportTenantScope,
} from '../common/import-tenant-sql';
import { IMPORT_SPLIT_PARENT_SKU_KEY } from '../common/import-split-runs';
import { IMPORT_ALL_OR_NOTHING_TARGETS, IMPORT_LIMITS, IMPORT_MAX_ROWS, IMPORT_SPLIT_MAX_ROWS } from '../contracts/import-decisions';
import {
  IMPORT_BLOCKING_DECISION_KINDS,
  importTargetEnabled,
  type ImportDecisionKind,
  type ImportRunStatus,
  type ImportTargetKey,
} from '../contracts/imports-contract';
import { isSupplierDataHeader } from '../classify/cascade/signatures';
import { isSettledByAi, NO_SOURCE } from '../analysis/analysis-sources';
import { downloadSource } from '../analysis/import-analysis-pipeline';
import { readLedgerOf } from '../archive/import-rows-archive';
import { BankStatementImportTarget } from '../adapters/bank-statements/bank-statement.import-target';
import { BATCHES_KEY } from '../adapters/inventory-batches/run-batches';
import { expenseTableMayBeDocument, MAX_DOCUMENT_LINES } from '../adapters/expenses/expenses.import-target';
import { ImportApplyRepository } from '../apply/import-apply.repository';
import { stockColumnMovement } from '../apply/import-apply.types';
import {
  importLargeOn,
  importPeriodsOf,
  importRowLimitOptions,
  importSplitAsked,
  importSplitOn,
  type ImportRowLimit,
} from '../extract/tabular/tabular-limits';
import { countedImportRows, verifyImportSource } from '../extract/tabular/tabular-source-verifier';
import { documentTablePage } from '../extract/document/document-check.types';
import type { ImportRowLedger } from '../normalize/row-ledger';
import { IMPORT_TARGET_LABELS } from '../classify/cascade/target-labels';
import { textKey } from '../match/import-existing.core';
import { ImportTargetRegistry } from '../registry/import-target-registry';
import { nextImportRunNumber } from '../runs/import-run-number';
import { ImportRunAccessService, STAGING_EDIT_LEASE_KEY } from '../staging/import-run-access.service';
import { ImportRunLifecycleService } from '../staging/import-run-lifecycle.service';
import { ImportStagingDecisionsService } from '../staging/import-staging-decisions.service';
import { ImportStagingValidationService } from '../staging/import-staging-validation.service';
import { quantityDecimals, withQuantityDecimals } from '../staging/quantity-decimals';
import { readColumnMap } from '../staging/staging-layout';
import {
  IMPORT_ANALYSIS_SOURCES_KEY,
  IMPORT_PENDING_ANALYSIS_KEY,
  STAGING_IGNORED_TABLE_STATUSES,
  ADVANCES_TABLE_WHERE,
  importPendingAnalysis,
  type StagingRunRecord,
} from '../staging/staging.types';
import { BOOKINGS_TARGET } from '../staging/import-booking-advances';
import {
  clearSplitMark,
  hasUnsolvedPages,
  rowsToLoad,
  splitSources,
  splitStagedRows,
  unreadFiles,
  UNSOLVED_PAGES_DETAIL,
  UNSOLVED_PAGES_MESSAGE,
  waitsForUnsolvedPages,
  withoutRowLimit,
  type SplitSource,
} from './import-split-notice';
import { IMPORT_PERIODS_MESSAGE } from './import-periods.rules';
import {
  IMPORT_DIVIDED_FILES_MESSAGE,
  IMPORT_DIVIDED_MESSAGE,
  importSplitOrderMessage,
  IMPORT_SPLIT_PREVIOUS_DONE,
  importFilesRowLimit,
  importSplitReviewChanges,
  planImportSplit,
  splitRowLedger,
  ImportSplitStage,
  type ImportSplitOutcome,
  type ImportSplitPlan,
  type ImportSplitTable,
} from './import-split.rules';

/** `UPDATE … group_key = ANY($g)` binds at most this many keys (§4.6). */
export const IMPORT_SPLIT_GROUP_CHUNK = 5_000;

/** The cut moves up to 50.000 rows in ONE transaction (§4.6). */
const SPLIT_TX_OPTIONS = { timeout: 5 * 60_000, maxWait: 10_000 } as const;

/** `import_runs.context` key: end of part 1 the relations of part 2 were already resolved against. */
const RELATIONS_KEY = 'split_relations';

const PENDING_FILE_MESSAGE = 'Analiza primero el archivo que agregaste';

/**
 * `dependsOn` that only says what loads first, not that a row names the
 * other: products load after suppliers, but only a sheet with a column of the
 * supplier uses them. A balance in favour never names a booking: the table of
 * the advances of the bookings is not cut, each part makes its own (u6-38).
 */
const ORDER_ONLY: Readonly<Record<string, readonly string[]>> = { products: ['suppliers'], wallets_opening: ['bookings_opening'] };

/** What part 2 does not inherit from the context: it names files and an edit of part 1. */
const OWN_CONTEXT_KEYS: readonly string[] = [
  IMPORT_ANALYSIS_SOURCES_KEY,
  IMPORT_PENDING_ANALYSIS_KEY,
  STAGING_EDIT_LEASE_KEY,
  RELATIONS_KEY,
  IMPORT_SPLIT_PARENT_SKU_KEY,
];

/** Longest wait for the count of a file no upload counted; past it, the analysis counts it. */
const COUNT_TIMEOUT_MS = 45_000;

/** Files without rows until they are read: nothing to count before the analysis. */
const NOT_COUNTED = /\.(pdf|png|jpe?g|webp|heic|heif|gif)$/i;

/**
 * What one row travels with: its record, or for a row left out because it
 * repeats another of the file, the record of the one that stays. Apart they
 * would stop being a repetition.
 */
const CUT_KEY = Prisma.sql`COALESCE(CASE WHEN s."action" = 'skip' AND s."matched_by" IS NULL AND s."match_key" IS NOT NULL THEN (
    SELECT COALESCE(k."group_key", k."row_ref") FROM "import_staging_rows" k
    WHERE k."run_id" = s."run_id" AND k."store_id" = s."store_id" AND k."table_id" = s."table_id"
      AND k."match_key" = s."match_key" AND k."action" <> 'skip'
    ORDER BY k."row_number", k."id" LIMIT 1) END, s."group_key", s."row_ref")`;

/** The cut does not fit only because «Cantidad» of Productos goes with the batches (u6-08). */
const BATCHES_WITH_QUANTITY_MESSAGE =
  'Los lotes de un producto y su cantidad en la hoja de productos deben cargarse juntos y no caben en una sola parte. Quita la columna de cantidad de la hoja de productos y vuelve a subir el archivo: la existencia entra con los lotes';

const SPLIT_OFF_MESSAGE = 'Dividir una importación llega en una próxima versión. Divide el archivo y súbelo por partes.';

/** Cards recounted by every analysis: never copied to part 2. */
const NOT_COPIED_DECISION_KINDS: readonly string[] = ['row_limit', 'staging_capacity'];

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

/** Prisma JSON input of a value read back (`null` → SQL NULL). */
const jsonInput = (value: unknown): Prisma.InputJsonValue | typeof Prisma.DbNull =>
  value === null || value === undefined ? Prisma.DbNull : (value as Prisma.InputJsonValue);

/** Marks every pending/running analysis stage as done on the sibling run. */
function finalizeSiblingProgress(stageProgress: unknown, nowIso: string): Prisma.InputJsonValue {
  if (!Array.isArray(stageProgress)) return [] as unknown as Prisma.InputJsonValue;
  return stageProgress.map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const s = entry as Record<string, unknown>;
    if (s.status !== 'pending' && s.status !== 'running') return s;
    return {
      ...s,
      status: 'done',
      done: s.total ?? s.done ?? 0,
      eta_seconds: 0,
      finished_at: s.finished_at ?? nowIso,
    };
  }) as unknown as Prisma.InputJsonValue;
}

// ─── Service ────────────────────────────────────────────────────────────────

interface SplitRun {
  id: number;
  revision: number;
  public_id: string;
  store_id: number;
  organization_id: number;
  user_id: number;
  number: number;
  origin: string;
  context: unknown;
  status: string;
  stage_progress: unknown;
  lane: string | null;
  expires_at: Date | null;
  split_group_id: string | null;
  split_part: number | null;
  error_detail: unknown;
  created_at: Date;
}

interface CutTable {
  id: bigint;
  source_id: number;
  table_key: string;
  locator: string | null;
  target_key: string | null;
  atomicity: string | null;
  status: string;
  is_manual?: boolean;
  column_map?: unknown;
  document_header?: unknown;
}

/**
 * «Dividir en 2 importaciones» (odd/tasks/importador-universal.md §12.1,
 * §4.6; D6, R8, D5):
 * - `requestSplit`: `POST …/split`, only in `uploaded` (or in the
 *   `needs_input(decisions)` the analysis left with a splittable
 *   `row_limit`), marks the run as part 1 and starts its ONE analysis. A
 *   file added later and never analyzed is 409: «Analizar» goes first.
 * - `assertAnalyzeRowLimit`: `POST …/analyze` over 50.000 rows without the
 *   split, or over 100.000, is 409 `IMPORT_RUN_ROW_LIMIT`; the run is not
 *   touched (stays `uploaded`, original kept).
 * - `closeStructure`: at the end of stage 5, the cut by `group_key`; part 2
 *   is created in ONE transaction and its rows move with a tenant-scoped
 *   `UPDATE` of `run_id` + `table_id`, so the composite FKs hold.
 * - `assertConfirmOrder`: part 2 loads only after part 1 ended, and its
 *   relations are resolved again against the store.
 *
 * Writes no business data: only `import_*` rows of the run's own store.
 */
@Injectable()
export class ImportSplitService implements ImportSplitStage {
  private readonly logger = new Logger(ImportSplitService.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly access: ImportRunAccessService,
    private readonly lifecycle: ImportRunLifecycleService,
    private readonly decisions: ImportStagingDecisionsService,
    private readonly validation: ImportStagingValidationService,
    private readonly registry: ImportTargetRegistry,
    private readonly loads: ImportApplyRepository,
    /** Reads the files over 5 MB, which no upload counted (absent in unit specs). */
    @Optional() private readonly s3?: S3Service,
  ) {}

  // ─── POST …/split ─────────────────────────────────────────────────────────

  async requestSplit(publicId: string): Promise<{ public_id: string }> {
    const run = await this.access.authored(publicId);
    this.access.assertNoEditInFlight(run);
    if (!importSplitOn()) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, SPLIT_OFF_MESSAGE, { reason: 'split_off' });
    }
    if (await this.isDivided(run)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, IMPORT_DIVIDED_MESSAGE);
    }
    const reviewing = run.status === 'needs_input' && run.needs_input_reason === 'decisions';
    // Asked before, and the pages for the AI were left out: nobody cut it yet.
    const askedAndReady = run.status === 'ready' && importSplitAsked(run);
    if (run.status !== 'uploaded' && !reviewing && !askedAndReady) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    }
    // Its rows are not in the preview: the cut would leave it in part 1, which
    // no longer admits an analysis nor a change of files.
    if (await this.addedNotAnalyzed(run)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, PENDING_FILE_MESSAGE, { reason: 'pending_analysis' });
    }
    const noticed = record(run.error_detail).row_limit as ImportRowLimit | undefined;
    await this.countFiles(run);
    const { files, limit, live_ids } = await this.readLimit(run);
    if (files === 0) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SOURCE_NOT_FOUND, 'Sube al menos un archivo.');
    }
    if (run.status !== 'uploaded' && (await this.hasUnsolvedPages(run.id, live_ids))) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, UNSOLVED_PAGES_MESSAGE, { reason: 'unsolved_pages' });
    }
    // The notice of the pages keeps the rows of its last edit: the cut counts them again and says why not.
    const solved = waitsForUnsolvedPages(run.error_detail);
    const impossible = [limit, solved ? undefined : noticed].find((l) => l?.can_split === false);
    if (impossible) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ROW_LIMIT, impossible.reason, { row_limit: impossible });
    }
    if (run.status !== 'uploaded') {
      const staged = await this.stagedRows(run.id);
      if (staged <= IMPORT_MAX_ROWS && noticed?.can_split !== null && !solved) {
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      }
      // A file waiting for «Analizar» may already have the rows of another of
      // its sheets («Importar esta hoja»): never cut without reading it, part 1
      // could no longer be analyzed nor confirmed.
      const waiting = importPendingAnalysis(run).filter((id) => live_ids.includes(id));
      const unread = [...new Set([...waiting, ...(await this.unreadFiles(run, live_ids))])];
      // The rows are all in the preview (recount after the AI, §12.1 point 5):
      // the cut runs now and nothing is read again.
      // Also when the card only waited for some pages: leaving them out may have
      // brought it under the cap, and then there is nothing to cut nor to read.
      if ((staged > IMPORT_MAX_ROWS || solved) && !unread.length) return this.cutNow(run);
      // The analysis stopped at the cap without the rows of some file: only
      // those are read, so what was reviewed of the others stays.
      // With none waiting and all of them unread, the analysis already reads all.
      // Never a file the AI, or the person, already went through: it would ask
      // for its pages again. The ones it still waits for go to the AI (u5-43).
      const settled = new Set((await this.sourcesOf(run.id)).filter(isSettledByAi).map((s) => s.id));
      const reads = (unread.length ? unread : live_ids).filter((id) => waiting.includes(id) || !settled.has(id));
      if (waiting.length || reads.length < live_ids.length) await this.leavePending(run, reads.length ? reads : [NO_SOURCE]);
    }
    await this.mark(run);
    // The one analysis of the file (u2-04 `analyze`): a retry after a queue
    // failure finds the mark and only enqueues again.
    await this.lifecycle.analyze(run.public_id, { revision: run.revision });
    return { public_id: run.public_id };
  }

  /** A file added after the last analysis that none has read yet. */
  private async addedNotAnalyzed(run: StagingRunRecord): Promise<boolean> {
    const pending = run.status === 'uploaded' ? [] : importPendingAnalysis(run);
    if (!pending.length) return false;
    // One already read waits again when «Quitar archivo» leaves it without its
    // rows, or by «Importar esta hoja»: «Dividir» reads it.
    return (await this.sourcesOf(run.id)).some((s) => pending.includes(s.id) && !s.lane);
  }

  private hasUnsolvedPages(runId: number, live: readonly number[]): Promise<boolean> {
    return hasUnsolvedPages(this.prisma, runId, live);
  }

  private unreadFiles(run: Pick<StagingRunRecord, 'id'>, live: readonly number[]): Promise<number[]> {
    return unreadFiles(this.prisma, run.id, live);
  }

  /** What the next analysis reads (`analysis_sources`). */
  private async leavePending(run: StagingRunRecord, unread: readonly number[]): Promise<void> {
    const waiting = [...new Set([...importPendingAnalysis(run), ...unread])];
    const left = await this.prisma.import_runs.updateMany({
      where: { id: run.id, revision: run.revision, status: run.status },
      data: { context: { ...record(run.context), [IMPORT_PENDING_ANALYSIS_KEY]: waiting } as Prisma.InputJsonValue },
    });
    if ((left?.count ?? 0) === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
  }

  /** The run is part 1 from here on; its files say so too (u2-06). */
  private async mark(run: StagingRunRecord): Promise<string> {
    if (run.split_group_id) return run.split_group_id;
    const groupId = randomUUID();
    const marked = await this.prisma.import_runs.updateMany({
      where: { id: run.id, revision: run.revision, status: run.status, split_group_id: null },
      data: { split_group_id: groupId, split_part: 1 },
    });
    if ((marked?.count ?? 0) === 0) throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
    await this.prisma.import_sources.updateMany({ where: { run_id: run.id }, data: { split_group_id: groupId } });
    return groupId;
  }

  /**
   * «Dividir en 2» with the whole staging already written: under the lease of
   * an edit, so nobody changes a row meanwhile. Cut impossible: the card says
   * why and the answer is 409 `IMPORT_RUN_ROW_LIMIT`. Cut not needed any more:
   * the card goes and the run stays whole.
   */
  private async cutNow(run: StagingRunRecord): Promise<{ public_id: string }> {
    return this.access.edit(run, run.revision, async (bumped) => {
      await this.mark(bumped);
      const outcome = await this.closeStructure({ id: run.id });
      if (outcome.kind === 'not_requested') throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT);
      if (outcome.kind !== 'row_limit') await this.decisions.obsolete(run.id, null, 'row_limit');
      await this.prisma.import_runs.updateMany({
        where: { id: run.id, revision: bumped.revision },
        data: {
          error_detail: {
            ...withoutRowLimit(run.error_detail),
            ...(outcome.kind === 'not_needed' ? {} : { row_limit: outcome.row_limit }),
            ...(outcome.kind === 'row_limit' ? outcome.detail : {}),
          } as unknown as Prisma.InputJsonValue,
        },
      });
      await this.decisions.settle(bumped);
      if (outcome.kind === 'row_limit') {
        throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ROW_LIMIT, outcome.row_limit.reason, {
          row_limit: outcome.row_limit,
        });
      }
      return { public_id: run.public_id };
    });
  }

  // ─── Guards of the other routes ──────────────────────────────────────────

  /**
   * 409 `IMPORT_RUN_ROW_LIMIT` before an analysis that would only stop at the
   * cap: over 50.000 rows without «Dividir», or over 100.000 at all. The run
   * stays where it is and its original is kept (never `failed`); at most the
   * count of a file is written. A run already divided cannot be analyzed again (its rows live
   * in two runs now).
   */
  async assertAnalyzeRowLimit(publicId: string): Promise<void> {
    const run = await this.access.authored(publicId);
    if (await this.isDivided(run)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, `${importPeriodsOf(run.context) ? IMPORT_PERIODS_MESSAGE : IMPORT_DIVIDED_MESSAGE} No se puede analizar de nuevo.`);
    }
    // Whether it loads, is only kept or goes by periods is told by its tables (u6-12).
    if (importLargeOn()) return;
    // Past `uploaded`, only an analysis that stopped at the cap says the count
    // still holds: one asked to divide may have found that it fits.
    if (run.status !== 'uploaded' && !record(run.error_detail).row_limit) return;
    await this.countFiles(run);
    const { limit, message } = await this.readLimit(run);
    if (!limit || (limit.can_split === null && importSplitAsked(run))) return;
    // «Dividir» waits for the added file: its analysis stops at the cap and offers it.
    if (limit.can_split === null && (await this.addedNotAnalyzed(run))) return;
    throw new VendixHttpException(ErrorCodes.IMPORT_RUN_ROW_LIMIT, message ?? undefined, {
      row_limit: limit,
    });
  }

  /** The parts share their files: none is added to or taken out of only one of them. */
  async assertFilesEditable(publicId: string): Promise<void> {
    const run = await this.access.authored(publicId);
    if (await this.isDivided(run)) {
      const said = importPeriodsOf(run.context) ? `${IMPORT_PERIODS_MESSAGE} Sus archivos no se cambian por separado.` : IMPORT_DIVIDED_FILES_MESSAGE;
      throw new VendixHttpException(ErrorCodes.IMPORT_RUN_STATE_CONFLICT, said);
    }
  }

  async isDivided(run: { id: number; split_group_id?: string | null }): Promise<boolean> {
    return (await this.sibling(run)) !== null;
  }

  // ─── Stage 5 ───────────────────────────────────────────────────────────

  /**
   * Called by the fast lane once every row is written, mapped and related
   * (and read by the AI, if some page needed it): the groups of a product or
   * of an entry come from the mapped data. Asked to divide and over 50.000
   * rows, part 2 is created; otherwise the run goes on as one.
   */
  async closeStructure(runRef: { id: number }): Promise<ImportSplitOutcome> {
    const run = (await this.prisma.import_runs.findFirst({ where: { id: runRef.id } })) as SplitRun | null;
    if (!run || !importSplitAsked(run)) return { kind: 'not_requested' };
    if (await this.isDivided(run)) {
      // A worker killed after the cut: both parts together say how many there were.
      const rows = await this.prisma.import_staging_rows.count({
        where: { run: { is: { split_group_id: run.split_group_id } }, table: { is: { NOT: ADVANCES_TABLE_WHERE } } },
      });
      await this.settleAdvances(run);
      return { kind: 'split', row_limit: this.splitLimit(run, rows) };
    }

    const toLoad = await this.loadRows(run.id);
    if (toLoad <= IMPORT_MAX_ROWS) {
      await clearSplitMark(this.prisma, run);
      return { kind: 'not_needed' };
    }
    if (await this.hasUnsolvedPages(run.id, (await this.readLimit(run as unknown as StagingRunRecord)).live_ids)) {
      // Whole, with «Dividir» still offered: once they are solved the cut runs.
      return this.leaveWhole(run, {
        rows: toLoad,
        max: IMPORT_MAX_ROWS,
        split_max: IMPORT_SPLIT_MAX_ROWS,
        can_split: null,
        reason: UNSOLVED_PAGES_MESSAGE,
      }, UNSOLVED_PAGES_DETAIL);
    }
    const staged = await this.stagedRows(run.id);
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES] }, NOT: ADVANCES_TABLE_WHERE },
      select: {
        id: true,
        source_id: true,
        table_key: true,
        locator: true,
        target_key: true,
        atomicity: true,
        status: true,
        is_manual: true,
        column_map: true,
        document_header: true,
      },
      orderBy: { id: 'asc' },
    })) as CutTable[];
    const inCut = this.ordered(tables);
    for (const table of inCut) await this.fixGroups(run, table);

    const groups = await importScopedQueryRaw<{ table_id: bigint; g: string; n: number; lines: number }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT c."table_id", c.g, COUNT(*)::int AS n, (COUNT(*) FILTER (WHERE c.line))::int AS lines FROM (
          SELECT s."table_id", s."row_number", ${CUT_KEY} AS g,
            s."excluded" = false AND s."action" IS DISTINCT FROM 'skip' AS line
          FROM "import_staging_rows" s
          WHERE s."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 's')}
            AND s."table_id" = ANY(${inCut.map((t) => t.id)}::bigint[])) c
        GROUP BY 1, 2
        ORDER BY 1, MIN(c."row_number")`,
    );
    const twins = new Map<string, Map<string, string>>();
    for (const table of inCut) twins.set(String(table.id), await this.twinsOf(run, table));
    const stock = await this.stockTwins(run, inCut);
    for (const [table, own] of stock) twins.set(table, own);
    const byTable = new Map<string, { key: string; rows: number; twin?: string }[]>();
    /** Rows of each table that are lines of a document: neither excluded nor `skip`. */
    const lines = new Map<string, number>();
    for (const g of groups) {
      const key = String(g.table_id);
      const list = byTable.get(key) ?? [];
      list.push({ key: g.g, rows: Number(g.n), twin: twins.get(key)?.get(g.g) });
      byTable.set(key, list);
      lines.set(key, (lines.get(key) ?? 0) + Number(g.lines));
    }
    const cutTables: ImportSplitTable[] = inCut.map((t) => ({
      id: t.id,
      label: this.labelOf(t),
      target_key: t.target_key,
      atomicity: this.atomicityOf(t),
      // The page stays in part 1: apart from the table written for it, that part
      // would ask for it again and its lines would load in both.
      ai: t.table_key.startsWith('ai-') || (!!t.is_manual && documentTablePage({ ...t, is_manual: true }) !== null),
      document: this.documentOf(t, lines.get(String(t.id)) ?? 0),
      groups: byTable.get(String(t.id)) ?? [],
    }));
    const parents = this.parentsOf(inCut, cutTables);
    const plan = planImportSplit(cutTables, parents);
    if (!plan.ok) {
      // Would it fit if «Cantidad» of Productos did not say again what the batches do?
      const isColumn = (t: ImportSplitTable) => t.target_key === 'products' && stock.has(String(t.id));
      const apart = cutTables.map((t) => (isColumn(t) ? { ...t, groups: t.groups.map(({ key, rows }) => ({ key, rows })) } : t));
      const byColumn = cutTables.some(isColumn) && planImportSplit(apart, parents).ok;
      return this.leaveWhole(run, {
        rows: staged,
        max: IMPORT_MAX_ROWS,
        split_max: IMPORT_SPLIT_MAX_ROWS,
        can_split: false,
        reason: byColumn ? BATCHES_WITH_QUANTITY_MESSAGE : plan.reason,
      });
    }

    const sibling = await this.cut(run, inCut, plan, staged, [
      ...(await this.omittedTwins(run, plan, twins)),
      ...(await this.advancesOf(run, plan)),
    ]);
    if (!sibling) return { kind: 'not_requested' };
    this.logger.log(
      `[ImportSplit] run=${run.public_id} split: part1=${plan.part1_rows} part2=${plan.part2_rows} rows → ${sibling.public_id}`,
    );
    await this.settleAdvances(run);
    return { kind: 'split', row_limit: this.splitLimit(run, staged) };
  }

  /** Not cut: the card says why and what can be done. */
  private async leaveWhole(run: SplitRun, limit: ImportRowLimit, detail?: Readonly<Record<string, string>>): Promise<ImportSplitOutcome> {
    await this.decisions.ensure(run as unknown as StagingRunRecord, {
      kind: 'row_limit',
      table_id: null,
      impact: 'high',
      options: importRowLimitOptions(limit),
      details: { ...limit },
    });
    return { kind: 'row_limit', row_limit: limit, ...(detail ? { detail } : {}) };
  }

  /**
   * The analysis writes each row as its own group; the ones that make one
   * record (a product and its variants) are only known by its handler. The
   * same groups the load would make are stored before cutting by them.
   */
  private async fixGroups(run: SplitRun, table: CutTable): Promise<void> {
    const handler = table.target_key ? this.registry.get(table.target_key as ImportTargetKey) : undefined;
    if (!handler || !('previewTree' in handler) || typeof handler.previewTree !== 'function') return;
    const db = this.prisma.withoutScope();
    const rows = await this.loads.tableRows(db, run.store_id, run.id, table.id, IMPORT_LIMITS.validatePageSize);
    const current = new Map(rows.map((row) => [row.id, row.group_key]));
    const changed: { row_id: number; group_key: string }[] = [];
    for (const group of await handler.previewTree(rows)) {
      for (const row_id of group.row_ids) {
        if (current.has(row_id) && current.get(row_id) !== group.group_key) changed.push({ row_id, group_key: group.group_key });
      }
    }
    for (let i = 0; i < changed.length; i += IMPORT_SPLIT_GROUP_CHUNK) {
      await this.loads.saveGroupKeys(db, run.store_id, run.id, table.id, changed.slice(i, i + IMPORT_SPLIT_GROUP_CHUNK));
    }
  }

  /**
   * Twin of each row of a bank statement, by its cut key. Movements the bank
   * gives no id are told apart by their order among the identical ones of the
   * file: together, a part counts them alone, also when the other one no
   * longer has its rows. Excluded rows count in that order too.
   */
  private async twinsOf(run: SplitRun, table: CutTable): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const handler = table.target_key === 'bank_statement' ? this.registry.get('bank_statement') : undefined;
    if (!(handler instanceof BankStatementImportTarget)) return out;
    for (let after = 0n; ; ) {
      const rows = (await this.prisma.import_staging_rows.findMany({
        where: { run_id: run.id, store_id: run.store_id, table_id: table.id, id: { gt: after } },
        select: { id: true, row_ref: true, group_key: true, data: true },
        orderBy: { id: 'asc' },
        take: IMPORT_LIMITS.validatePageSize,
      })) as { id: bigint; row_ref: string; group_key: string | null; data: unknown }[];
      for (const row of rows) {
        const twin = handler.twinKey(record(row.data));
        if (twin !== null) out.set(row.group_key ?? row.row_ref, `${table.source_id}:${twin}`);
      }
      if (rows.length < IMPORT_LIMITS.validatePageSize) return out;
      after = rows[rows.length - 1].id;
    }
  }

  /**
   * Products whose stock comes by batches (u6-08): their batches, their rows in
   * the stock sheets and the «Cantidad» of Productos are the same units, so
   * they go to one part. In two, part 1 would load the quantity without batch
   * before part 2 brings its batches. By product, as its variants share the
   * batch numbers. Empty while the module is off or the file has no batches.
   */
  private async stockTwins(run: SplitRun, tables: readonly CutTable[]): Promise<Map<string, Map<string, string>>> {
    const out = new Map<string, Map<string, string>>();
    if (!importTargetEnabled(BATCHES_KEY) || !tables.some((t) => t.target_key === BATCHES_KEY)) return out;
    /** Rows of a table: its SKU (`textKey`) and the group the cut moves. */
    const read = async (table: CutTable) =>
      (
        await importScopedQueryRaw<{ g: string; sku: string | null }[]>(
          this.prisma.withoutScope(),
          importScopedSql`SELECT ${CUT_KEY} AS g, s."data" ->> 'sku' AS sku FROM "import_staging_rows" s
            WHERE s."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 's')} AND s."table_id" = ${table.id}`,
        )
      ).flatMap(({ g, sku }) => (textKey(sku) ? [{ group: g, sku: textKey(sku) as string }] : []));
    const productOf = new Map<string, string>();
    const columns: { table: CutTable; rows: { group: string; sku: string }[] }[] = [];
    for (const table of tables.filter((t) => t.target_key === 'products')) {
      const rows = await read(table);
      for (const { group, sku } of rows) if (!productOf.has(sku)) productOf.set(sku, `${table.id}:${group}`);
      if (stockColumnMovement(table.column_map) !== null) columns.push({ table, rows });
    }
    const twinOf = (sku: string): string => `stock:${productOf.get(sku) ?? sku}`;
    const batched = new Set<string>();
    for (const table of tables.filter((t) => t.target_key === BATCHES_KEY)) {
      const own = new Map((await read(table)).map(({ group, sku }) => [group, twinOf(sku)]));
      for (const twin of own.values()) batched.add(twin);
      out.set(String(table.id), own);
    }
    for (const table of tables.filter((t) => t.target_key === 'inventory_adjustments')) columns.push({ table, rows: await read(table) });
    for (const { table, rows } of columns) {
      const own = new Map(rows.flatMap(({ group, sku }) => (batched.has(twinOf(sku)) ? [[group, twinOf(sku)] as const] : [])));
      if (own.size > 0) out.set(String(table.id), own);
    }
    return out;
  }

  /**
   * Rows of the sheets left out («No importar esta hoja») that are identical to
   * a movement going to part 2: they do not load, but they count in its order
   * among the identical ones of the file, so they go along.
   */
  private async omittedTwins(
    run: SplitRun,
    plan: Extract<ImportSplitPlan, { ok: true }>,
    twins: ReadonlyMap<string, ReadonlyMap<string, string>>,
  ): Promise<{ table: CutTable; groups: string[] }[]> {
    const moved = new Set<string>();
    for (const m of plan.moves) {
      const own = twins.get(String(m.table_id));
      if (!own?.size) continue;
      for (const g of m.groups) if (own.get(g) && !own.get(g)!.startsWith('stock:')) moved.add(own.get(g) as string);
    }
    if (!moved.size) return [];
    const omitted = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, target_key: 'bank_statement', status: { in: [...STAGING_IGNORED_TABLE_STATUSES] } },
      select: { id: true, source_id: true, table_key: true, locator: true, target_key: true, atomicity: true, status: true },
      orderBy: { id: 'asc' },
    })) as CutTable[];
    const out: { table: CutTable; groups: string[] }[] = [];
    for (const table of omitted) {
      const groups = [...(await this.twinsOf(run, table))].filter(([, twin]) => moved.has(twin)).map(([group]) => group);
      if (groups.length) out.push({ table, groups });
    }
    return out;
  }

  /**
   * The advances of the bookings that go to part 2 (u6-38): each one goes with
   * its booking, with what the person wrote, answered or left out in it. Like
   * the twins, they are outside every count of the file.
   */
  private async advancesOf(run: SplitRun, plan: Extract<ImportSplitPlan, { ok: true }>): Promise<{ table: CutTable; groups: string[] }[]> {
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, ...ADVANCES_TABLE_WHERE },
      select: { id: true, source_id: true, table_key: true, locator: true, target_key: true, atomicity: true, status: true },
      orderBy: { id: 'asc' },
    })) as CutTable[];
    if (!tables.length) return [];
    const moved = new Map(plan.moves.map((m) => [String(m.table_id), m.whole ? null : new Set(m.groups)]));
    const rows = await importScopedQueryRaw<{ id: bigint; g: string; from_id: bigint; from_g: string }[]>(
      this.prisma.withoutScope(),
      importScopedSql`SELECT a."table_id" AS id, COALESCE(a."group_key", a."row_ref") AS g,
          s."table_id" AS from_id, ${CUT_KEY} AS from_g
        FROM "import_staging_rows" a
        JOIN "import_staging_rows" s ON s."run_id" = a."run_id" AND s."row_ref" = a."raw" ->> 'booking'
        WHERE a."run_id" = ${run.id} AND ${tenantSql({ store_id: run.store_id }, 'a')} AND ${tenantSql({ store_id: run.store_id }, 's')}
          AND a."table_id" = ANY(${tables.map((t) => t.id)}::bigint[])`,
    );
    return tables
      .map((table) => ({
        table,
        groups: [
          ...new Set(
            rows
              .filter((r) => {
                const groups = moved.get(String(r.from_id));
                return String(r.id) === String(table.id) && groups !== undefined && (groups === null || groups.has(r.from_g));
              })
              .map((r) => r.g),
          ),
        ],
      }))
      .filter((m) => m.groups.length > 0);
  }

  /** Each part looks again at the advances its bookings bring, and asks about them on its own. */
  private async settleAdvances(run: SplitRun): Promise<void> {
    const parts = (await this.prisma.import_runs.findMany({
      where: { split_group_id: run.split_group_id, store_id: run.store_id },
      orderBy: { split_part: 'asc' },
    })) as unknown as StagingRunRecord[];
    for (const part of parts) {
      if (!(await this.prisma.import_tables.count({ where: { run_id: part.id, OR: [{ target_key: BOOKINGS_TARGET }, ADVANCES_TABLE_WHERE] } }))) continue;
      await this.validation.revalidateStockSheets(part, null);
      // Part 1 is still in its analysis, or in the edit that divides it.
      if (part.id !== run.id) await this.decisions.settle(part);
    }
  }

  // ─── POST …/confirm guard ──────────────────────────────────────────────

  /**
   * §12.1 «Orden de carga»: a part with `split_part > 1` confirms only once
   * the previous one is in `IMPORT_SPLIT_PREVIOUS_DONE` (it loaded, it was
   * undone or it will never load). Then its relations are resolved again
   * against the store with the batched resolver of u2-04: what part 1
   * created now exists. If that changes what the person accepted — new rows
   * with errors, rows that now load, rows to create that now exist, or
   * nothing left to load — 409
   * `IMPORT_RUN_REVISION_CONFLICT`: they see it first, so who accepted
   * «Guardar archivo» never ends up loading. The next click goes on.
   *
   * It rewrites the rows, so it is an edit like any other (§7.6): under its
   * lease and with a new revision, no other «Importar» nor edit runs
   * meanwhile. Returns the revision to confirm when it did.
   */
  async assertConfirmOrder(publicId: string, revision?: number): Promise<number | undefined> {
    const run = await this.access.authored(publicId);
    if (!run.split_group_id || (run.split_part ?? 1) <= 1) return;
    const previous = (await this.prisma.import_runs.findFirst({
      where: { store_id: run.store_id, split_group_id: run.split_group_id, split_part: (run.split_part as number) - 1 },
      select: { id: true, public_id: true, number: true, status: true, completed_at: true, apply_job_id: true },
      // A part by periods made again takes the place of the one that failed (u6-12).
      orderBy: { id: 'desc' },
    })) as { id: number; public_id: string; number: number; status: string; completed_at: Date | null; apply_job_id: string | null } | null;
    if (previous && !IMPORT_SPLIT_PREVIOUS_DONE.includes(previous.status as ImportRunStatus)) {
      throw new VendixHttpException(ErrorCodes.IMPORT_SPLIT_ORDER, importSplitOrderMessage((run.split_part as number) - 1), {
        blocked_by_part: (run.split_part as number) - 1,
        sibling: { public_id: previous.public_id, number: previous.number, status: previous.status },
      });
    }
    if (run.status !== 'ready') return; // confirm answers its own 409
    if (revision !== undefined && revision !== run.revision) return; // confirm answers 409 revision conflict directly
    this.access.assertNoEditInFlight(run);
    // Once per end of part 1, and per undo of it: a second click does not
    // resolve 50.000 rows again. «Continuar» may end in the same status with
    // the same `completed_at`; its job is another.
    const context = record(run.context);
    const undone = previous ? await this.lastUndo(run.store_id, previous.id) : null;
    const resolved = `${previous?.status ?? 'gone'}:${previous?.completed_at?.toISOString() ?? ''}${previous?.apply_job_id ? `:${previous.apply_job_id}` : ''}${undone === null ? '' : `:r${undone}`}`;
    if (context[RELATIONS_KEY] === resolved) return;

    return this.access.edit(run, run.revision, async (bumped) => {
      const before = await this.rowStates(run.id);
      const tables = (await this.prisma.import_tables.findMany({
        // The advances of the bookings go with their sheet.
        where: { run_id: run.id, status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES] }, NOT: ADVANCES_TABLE_WHERE },
        select: { id: true, target_key: true },
        orderBy: { id: 'asc' },
      })) as { id: bigint; target_key: string | null }[];
      for (const table of tables) {
        if (!table.target_key || !this.registry.has(table.target_key as ImportTargetKey)) continue;
        await this.validation.revalidateTable(bumped, table.id);
      }
      const after = await this.rowStates(run.id);
      const newIn = (now: Set<string>, then: Set<string>): number => [...now].filter((id) => !then.has(id)).length;
      const new_errors = newIn(after.errors, before.errors);
      const now_loading = newIn(after.loads, before.loads);
      const created = [...before.creates];
      const now_updating = created.filter((id) => after.updates.has(id)).length;
      const now_skipped = created.filter((id) => after.skips.has(id)).length;
      await this.prisma.import_runs.updateMany({
        where: { id: run.id, revision: bumped.revision, status: 'ready' },
        data: { context: { ...record(bumped.context), [RELATIONS_KEY]: resolved } as Prisma.InputJsonValue },
      });
      // A card may have opened (e.g. a warehouse to choose): the run waits for it.
      await this.decisions.settle(bumped);
      const changes = importSplitReviewChanges({
        new_errors,
        now_loading,
        now_updating,
        now_skipped,
        before: before.loads.size,
        after: after.loads.size,
      });
      if (changes) {
        throw new VendixHttpException(
          ErrorCodes.IMPORT_RUN_REVISION_CONFLICT,
          `Revisamos de nuevo las relaciones con lo que cargó la parte ${(run.split_part as number) - 1}: ${changes}. Revísalo antes de cargar.`,
          { revision: bumped.revision, new_errors, now_loading, now_updating, now_skipped },
        );
      }
      return bumped.revision;
    });
  }

  // ─── Internals ───────────────────────────────────────────────────────────

  /** Last finished undo of a run: a second partial one leaves its status and `completed_at` as they were. */
  private async lastUndo(storeId: number, runId: number): Promise<number | null> {
    const last = await this.prisma.import_reverts.findFirst({
      where: { run_id: runId, store_id: storeId, finished_at: { not: null } },
      select: { id: true },
      orderBy: [{ finished_at: 'desc' }, { id: 'desc' }],
    });
    return last?.id ?? null;
  }

  /** Rows of the run with an error, the ones that would load (as the counts of the screen) and what each would do. */
  private async rowStates(runId: number): Promise<Record<'errors' | 'loads' | 'creates' | 'updates' | 'skips', Set<string>>> {
    const rows = (await this.prisma.import_staging_rows.findMany({
      where: { run_id: runId, excluded: false, table: { is: { status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES] } } } },
      select: { id: true, status: true, action: true },
    })) as { id: bigint; status: string; action: string | null }[];
    const states = { errors: new Set<string>(), loads: new Set<string>(), creates: new Set<string>(), updates: new Set<string>(), skips: new Set<string>() };
    for (const row of rows) {
      const id = row.id.toString();
      if (row.status === 'error') states.errors.add(id);
      else if (row.action === 'skip') states.skips.add(id);
      else if (row.action === 'create' || row.action === 'update') {
        states.loads.add(id);
        states[row.action === 'create' ? 'creates' : 'updates'].add(id);
      }
    }
    return states;
  }

  private sourcesOf(runId: number): Promise<SplitSource[]> {
    return splitSources(this.prisma, runId);
  }

  /** Files of the run and their reading cap, as the screen shows it. */
  private async readLimit(
    run: Pick<StagingRunRecord, 'id' | 'context' | 'error_detail'>,
  ): Promise<ReturnType<typeof importFilesRowLimit>> {
    return importFilesRowLimit(run, await this.sourcesOf(run.id));
  }

  /**
   * Counts the files of a run still `uploaded` that nobody counted (§12.1
   * point 1). An upload counts its own; the ones over 5 MB went straight to
   * S3, so they are read here, in the parse thread. Best effort: a file that
   * cannot be read, or takes too long, is left to the analysis, which stops at
   * the same cap. Only with «Dividir» on (O5): before it there is nothing to
   * offer and the analysis already says it.
   */
  private async countFiles(run: StagingRunRecord): Promise<void> {
    if (run.status !== 'uploaded' || !this.s3 || !importSplitOn()) return;
    const sources = (await this.prisma.import_sources.findMany({
      where: { run_id: run.id, storage_status: { in: ['stored', 'pending_upload'] }, row_count_estimate: null, s3_key: { not: null } },
      select: { id: true, s3_key: true, sha256: true, file_name: true, mime: true },
      orderBy: { id: 'asc' },
    })) as { id: number; s3_key: string; sha256: string; file_name: string; mime: string | null }[];
    const signal = AbortSignal.timeout(COUNT_TIMEOUT_MS);
    for (const source of sources) {
      if (NOT_COUNTED.test(source.file_name)) continue;
      try {
        const buffer = await downloadSource(this.s3, source);
        const rows = countedImportRows(await verifyImportSource({ buffer, file_name: source.file_name, mime: source.mime }, { signal, run_id: run.id }));
        if (rows === null) continue;
        await this.prisma.import_sources.updateMany({
          where: { id: source.id, row_count_estimate: null, run: { is: { status: 'uploaded' } } },
          data: { row_count_estimate: rows },
        });
      } catch (error) {
        this.logger.warn(`[ImportSplit] run=${run.public_id} source=${source.id} not counted: ${(error as Error)?.message ?? error}`);
      }
    }
  }

  private loadRows(runId: number): Promise<number> {
    return rowsToLoad(this.prisma, runId);
  }

  private stagedRows(runId: number): Promise<number> {
    return splitStagedRows(this.prisma, runId);
  }

  private async sibling(
    run: { id: number; split_group_id?: string | null },
  ): Promise<{ public_id: string; number: number } | null> {
    if (!run.split_group_id) return null;
    return (await this.prisma.import_runs.findFirst({
      where: { split_group_id: run.split_group_id, id: { not: run.id } },
      select: { public_id: true, number: true },
    })) as { public_id: string; number: number } | null;
  }

  private splitLimit(run: SplitRun, rows?: number): ImportRowLimit {
    const previous = record(record(run.error_detail).row_limit);
    return {
      rows: rows ?? (typeof previous.rows === 'number' ? previous.rows : 0),
      max: IMPORT_MAX_ROWS,
      split_max: IMPORT_SPLIT_MAX_ROWS,
      can_split: true,
    };
  }

  /** Topological order of the targets (§5.4), tables without target last. */
  private ordered(tables: CutTable[]): CutTable[] {
    const known = [
      ...new Set(
        tables
          .map((t) => t.target_key)
          .filter((k): k is string => !!k && this.registry.has(k as ImportTargetKey)),
      ),
    ] as ImportTargetKey[];
    const rank = new Map(this.registry.loadOrder(known).map((k, i) => [k as string, i]));
    return [...tables].sort((a, b) => {
      const ra = rank.get(a.target_key ?? '') ?? Number.MAX_SAFE_INTEGER;
      const rb = rank.get(b.target_key ?? '') ?? Number.MAX_SAFE_INTEGER;
      return ra !== rb ? ra - rb : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  private atomicityOf(t: CutTable): string | null {
    // As the load decides it: the target rules over what the table says.
    if (IMPORT_ALL_OR_NOTHING_TARGETS.includes(t.target_key ?? '')) return 'table';
    if (t.atomicity) return t.atomicity;
    if (!t.target_key) return null;
    const handler = this.registry.has(t.target_key as ImportTargetKey)
      ? this.registry.get(t.target_key as ImportTargetKey)
      : undefined;
    if (handler && 'atomicity' in handler && typeof handler.atomicity === 'string') {
      return handler.atomicity;
    }
    return null;
  }

  /**
   * The document a table is the lines of, or `null` when each row stands
   * alone. A purchase or a receipt may take several tables of its file (one
   * per page), so the ones of the file go together.
   *
   * The cut runs before anybody reviews: expenses without a date column may be
   * a receipt whose date and total are still to be written, and in two parts
   * each would get the whole total. Past the lines a receipt admits it is a
   * list, and is shared out. `lines`: the rows its load would count.
   */
  private documentOf(t: CutTable, lines: number): string | null {
    if (t.target_key === 'purchase_orders') return `source:${t.source_id}`;
    if (t.target_key === 'document_lines') return `table:${t.id}`;
    if (t.target_key !== 'expenses') return null;
    const handler = this.registry.get('expenses');
    const covered = handler?.headerCoveredFields?.({ document_header: t.document_header, column_map: t.column_map });
    return covered?.length || (lines <= MAX_DOCUMENT_LINES && expenseTableMayBeDocument(t)) ? `expenses:${t.source_id}` : null;
  }

  /** Parent tables (§12.1 rule 1): another table of the run, of another target, uses them. */
  private parentsOf(rawTables: readonly CutTable[], tables: readonly ImportSplitTable[]): Set<bigint> {
    const byId = new Map(rawTables.map((t) => [String(t.id), t]));
    const live = tables.filter((t) => t.groups.length > 0 && t.target_key);
    return new Set(
      live
        .filter((parent) =>
          live.some(
            (child) =>
              child.target_key !== parent.target_key && this.uses(byId.get(String(child.id)) as CutTable, parent.target_key as ImportTargetKey),
          ),
        )
        .map((parent) => parent.id),
    );
  }

  /**
   * Whether the rows of `child` name records of `parent`: a column relates
   * them, or holds the field its handler relates to it. In doubt, yes: a
   * column nobody mapped yet, or a dependency the handler does not say how it
   * reads.
   */
  private uses(child: CutTable, parent: ImportTargetKey): boolean {
    const columns = readColumnMap(child.column_map);
    if (columns.some((c) => c.relation?.to_target === parent)) return true;
    const handler = this.registry.get(child.target_key as ImportTargetKey);
    const declared = (handler?.relations ?? []).filter((r) => r.target === parent);
    if (declared.length) {
      const mapped = new Set(columns.map((c) => c.field).filter(Boolean));
      return !columns.length || columns.some((c) => !c.field) || declared.some((r) => r.required || mapped.has(r.field));
    }
    if (!(handler?.dependsOn ?? []).includes(parent)) return false;
    if (!ORDER_ONLY[child.target_key as string]?.includes(parent)) return true;
    if (parent !== 'suppliers') return false;
    return !columns.length || columns.some((c) => !c.header || isSupplierDataHeader(c.header) || /\bnit\b/i.test(c.header));
  }

  private labelOf(t: CutTable): string {
    const label = t.target_key ? IMPORT_TARGET_LABELS[t.target_key as ImportTargetKey] : undefined;
    return label ?? t.locator ?? t.target_key ?? 'sin módulo';
  }

  /**
   * Part 2 in ONE transaction (§4.6): its run, its own sources (same sha256,
   * key and version as part 1), mirror tables, copied decisions and the rows
   * moved with `run_id` and `table_id` together. `null` when the run moved
   * meanwhile (cancelled, another analysis): nothing is written.
   */
  private async cut(
    run: SplitRun,
    tables: CutTable[],
    plan: Extract<ImportSplitPlan, { ok: true }>,
    staged: number,
    omitted: readonly { table: CutTable; groups: string[] }[] = [],
  ): Promise<{ public_id: string; number: number } | null> {
    const scope: ImportTenantScope = { store_id: run.store_id };
    const storeId = run.store_id;
    const orgId = run.organization_id;
    return importScopedTx(
      this.prisma.withoutScope(),
      scope,
      async (tx) => {
        const locked = await importScopedQueryRaw<{ status: string; revision: number }[]>(
          tx,
          importScopedSql`SELECT "status", "revision" FROM "import_runs" WHERE "id" = ${run.id} AND ${tenantSql(scope)} FOR UPDATE`,
        );
        if (locked[0]?.status !== run.status || locked[0].revision !== run.revision) return null;
        const already = (await tx.import_runs.findFirst({
          where: { store_id: storeId, split_group_id: run.split_group_id, id: { not: run.id } },
          select: { public_id: true, number: true },
        })) as { public_id: string; number: number } | null;
        if (already) return already;

        const byId = new Map(tables.map((t) => [String(t.id), t]));
        const moving = [
          ...plan.moves.map((m) => ({ ...m, table: byId.get(String(m.table_id)) as CutTable, omitted: false })),
          // Left out in both parts: outside every count of what loads.
          ...omitted.map((o) => ({ table_id: o.table.id, whole: false, groups: o.groups, rows: 0, table: o.table, omitted: true })),
        ];

        // Decisions copied: the run's and those of every mirrored table.
        const decisions = (await tx.import_decisions.findMany({
          where: {
            run_id: run.id,
            store_id: storeId,
            status: { not: 'obsolete' },
            kind: { notIn: [...NOT_COPIED_DECISION_KINDS] },
            OR: [{ table_id: null }, { table_id: { in: moving.map((m) => m.table_id) } }],
          },
          orderBy: { id: 'asc' },
        })) as Array<Record<string, unknown> & { table_id: bigint | null; kind: string; impact: string; status: string }>;
        const blocking = decisions.some(
          (d) =>
            d.status === 'open' &&
            (d.impact === 'high' || IMPORT_BLOCKING_DECISION_KINDS.includes(d.kind as ImportDecisionKind)),
        );

        const rowLimit = this.splitLimit(run, staged);
        const nowIso = new Date().toISOString();
        const sibling = (await tx.import_runs.create({
          data: {
            store_id: storeId,
            organization_id: orgId,
            // Its number comes at the end: nobody sees this one.
            number: -run.id,
            user_id: run.user_id,
            origin: run.origin,
            context: jsonInput(
              run.context && Object.fromEntries(Object.entries(record(run.context)).filter(([key]) => !OWN_CONTEXT_KEYS.includes(key))),
            ),
            status: blocking ? 'needs_input' : 'ready',
            needs_input_reason: blocking ? 'decisions' : null,
            stage_progress: finalizeSiblingProgress(run.stage_progress, nowIso),
            lane: run.lane,
            expires_at: run.expires_at,
            split_group_id: run.split_group_id,
            split_part: 2,
            error_detail: { row_limit: rowLimit } as unknown as Prisma.InputJsonValue,
            // One window for both parts: 72 h from the upload (§12.1 point 6).
            created_at: run.created_at,
          },
          select: { id: true, public_id: true },
        })) as { id: number; public_id: string };

        // Own source rows, same object (u1-01: no unique on s3_key).
        const sourceIds = [...new Set(moving.map((m) => m.table.source_id))];
        const sources = (await tx.import_sources.findMany({
          where: { run_id: run.id, store_id: storeId, id: { in: sourceIds } },
        })) as Array<Record<string, unknown> & { id: number }>;
        const sourceMap = new Map<number, number>();
        for (const s of sources) {
          const created = (await tx.import_sources.create({
            data: {
              run_id: sibling.id,
              store_id: storeId,
              organization_id: orgId,
              s3_key: s.s3_key as string | null,
              s3_version_id: s.s3_version_id as string | null,
              sha256: s.sha256 as string,
              content_fingerprint: s.content_fingerprint as string | null,
              file_name: s.file_name as string,
              size_bytes: s.size_bytes as bigint,
              format_class: s.format_class as string | null,
              mime: s.mime as string | null,
              page_count: s.page_count as number | null,
              lane: s.lane as string | null,
              storage_status: s.storage_status as string,
              origin_ref: s.origin_ref as string | null,
              row_count_estimate: s.row_count_estimate as number | null,
              split_group_id: run.split_group_id,
              // Same clocks as part 1: the 72 h cap and the delete backoff.
              created_at: s.created_at as Date,
              updated_at: s.updated_at as Date,
            },
            select: { id: true },
          })) as { id: number };
          sourceMap.set(s.id, created.id);
        }
        // A corrected file points at the one of ITS part, or at none.
        for (const s of sources) {
          const replaced = /^replaces_source:(\d+)$/.exec((s.origin_ref as string | null) ?? '')?.[1];
          if (!replaced) continue;
          const twin = sourceMap.get(Number(replaced));
          await tx.import_sources.updateMany({
            where: { id: sourceMap.get(s.id), run_id: sibling.id, store_id: storeId },
            data: { origin_ref: twin === undefined ? null : `replaces_source:${twin}`, updated_at: s.updated_at as Date },
          });
        }

        // Mirror tables (new ids, source of part 2).
        const full = (await tx.import_tables.findMany({
          where: { run_id: run.id, store_id: storeId, id: { in: moving.map((m) => m.table_id) } },
        })) as Array<Record<string, unknown> & { id: bigint; source_id: number }>;
        const mirrorOf = new Map<string, bigint>();
        for (const t of full) {
          // Both parts read their quantities as the whole column told (u5-55).
          const decimals = await quantityDecimals(tx, t as unknown as Parameters<typeof quantityDecimals>[1]);
          if (decimals) {
            t.decided_by = withQuantityDecimals(t.decided_by, decimals);
            await tx.import_tables.updateMany({
              where: { id: t.id, run_id: run.id, store_id: storeId },
              data: { decided_by: t.decided_by as Prisma.InputJsonValue },
            });
          }
          const mirror = (await tx.import_tables.create({
            data: {
              run_id: sibling.id,
              store_id: storeId,
              organization_id: orgId,
              source_id: sourceMap.get(t.source_id) as number,
              table_key: t.table_key as string,
              locator: t.locator as string | null,
              target_key: t.target_key as string | null,
              movement: t.movement as string | null,
              source_system: t.source_system as string | null,
              column_map: jsonInput(t.column_map ?? []) as Prisma.InputJsonValue,
              decided_by: jsonInput(t.decided_by),
              confidence: t.confidence as Prisma.Decimal | null,
              signature_hash: t.signature_hash as string | null,
              status: t.status as string,
              deferred_kind: t.deferred_kind as string | null,
              unsupported_kind: t.unsupported_kind as string | null,
              is_manual: t.is_manual as boolean,
              is_payroll: t.is_payroll as boolean,
              layout: t.layout as string | null,
              layout_ops: jsonInput(t.layout_ops),
              document_header: jsonInput(t.document_header),
              classifier_payload: jsonInput(t.classifier_payload),
              atomicity: t.atomicity as string | null,
              apply_order: t.apply_order as number | null,
              source_totals: jsonInput(t.source_totals),
              row_count: 0,
            },
            select: { id: true },
          })) as { id: bigint };
          mirrorOf.set(String(t.id), mirror.id);
        }

        for (const d of decisions) {
          await tx.import_decisions.create({
            data: {
              run_id: sibling.id,
              store_id: storeId,
              organization_id: orgId,
              table_id: d.table_id === null ? null : (mirrorOf.get(String(d.table_id)) as bigint),
              kind: d.kind,
              impact: d.impact,
              options: jsonInput(d.options ?? []) as Prisma.InputJsonValue,
              suggested: jsonInput(d.suggested),
              suggested_by: d.suggested_by as string | null,
              chosen: jsonInput(d.chosen),
              chosen_by: d.chosen_by as string | null,
              chosen_at: d.chosen_at as Date | null,
              status: d.status,
            },
          });
        }

        // How the whole sheet is grouped, for the part that keeps no parent SKU.
        const shared = moving.filter((m) => !m.whole && m.table.target_key === 'products').map((m) => m.table_id);
        const named = shared.length
          ? await importScopedQueryRaw<{ table_id: bigint }[]>(
              tx,
              importScopedSql`SELECT DISTINCT s."table_id" FROM "import_staging_rows" s
                WHERE s."run_id" = ${run.id} AND ${tenantSql(scope, 's')} AND s."table_id" = ANY(${shared}::bigint[])
                  AND s."excluded" = false AND s."status" <> 'excluded' AND (s."action" <> 'skip' OR s."matched_by" IS NOT NULL)
                  AND COALESCE(btrim(s."data" ->> 'parent_sku'), '') <> ''`,
            )
          : [];
        if (named.length) {
          const ids = named.map((n) => String(n.table_id));
          for (const [part, tables] of [
            [run.id, ids],
            [sibling.id, ids.map((id) => String(mirrorOf.get(id)))],
          ] as const) {
            await importScopedExecuteRaw(
              tx,
              importScopedSql`UPDATE "import_runs"
                SET "context" = CASE WHEN jsonb_typeof("context") = 'object' THEN "context" ELSE '{}'::jsonb END
                  || jsonb_build_object(${IMPORT_SPLIT_PARENT_SKU_KEY}::text, to_jsonb(${[...tables]}::text[]))
                WHERE "id" = ${part} AND ${tenantSql(scope)}`,
            );
          }
        }

        // The rows: run_id and table_id change together in one statement.
        let moved = 0;
        for (const m of moving) {
          const mirror = mirrorOf.get(String(m.table_id)) as bigint;
          if (m.whole) {
            moved += await importScopedExecuteRaw(
              tx,
              importScopedSql`UPDATE "import_staging_rows"
                SET "run_id" = ${sibling.id}, "table_id" = ${mirror}, "updated_at" = now()
                WHERE "run_id" = ${run.id} AND ${tenantSql(scope)} AND "table_id" = ${m.table_id}`,
            );
            continue;
          }
          for (let i = 0; i < m.groups.length; i += IMPORT_SPLIT_GROUP_CHUNK) {
            const keys = m.groups.slice(i, i + IMPORT_SPLIT_GROUP_CHUNK);
            const rows = await importScopedExecuteRaw(
              tx,
              importScopedSql`UPDATE "import_staging_rows" AS s
                SET "run_id" = ${sibling.id}, "table_id" = ${mirror}, "updated_at" = now()
                WHERE s."run_id" = ${run.id} AND ${tenantSql(scope, 's')} AND s."table_id" = ${m.table_id}
                  AND ${CUT_KEY} = ANY(${keys}::text[])`,
            );
            if (m.omitted) m.rows += rows;
            else moved += rows;
          }
        }
        if (moved !== plan.part2_rows) {
          // The staging changed under the cut: roll everything back.
          throw new Error(`IMPORT_SPLIT_ROWS_MISMATCH expected=${plan.part2_rows} moved=${moved}`);
        }

        // §18.1: what the file brought is shared out, never counted twice.
        for (const t of full) {
          const mirror = mirrorOf.get(String(t.id)) as bigint;
          if (!t.row_ledger) continue;
          const ledgers = splitRowLedger(
            // Confirming counts again the rows the person added to each part.
            readLedgerOf(t.row_ledger as unknown as ImportRowLedger),
            await importScopedQueryRaw<{ from: number; to: number }[]>(
              tx,
              importScopedSql`SELECT MIN(n)::int AS "from", MAX(n)::int AS "to" FROM (
                  SELECT "row_number" AS n, "row_number" - ROW_NUMBER() OVER (ORDER BY "row_number") AS run
                  FROM "import_staging_rows"
                  WHERE "run_id" = ${sibling.id} AND "table_id" = ${mirror} AND ${tenantSql(scope)}) r
                GROUP BY run ORDER BY 1`,
            ),
          );
          await tx.import_tables.updateMany({
            where: { id: t.id, run_id: run.id, store_id: storeId },
            data: { row_ledger: ledgers.part1 as unknown as Prisma.InputJsonValue },
          });
          await tx.import_tables.updateMany({
            where: { id: mirror, run_id: sibling.id, store_id: storeId },
            data: { row_ledger: ledgers.part2 as unknown as Prisma.InputJsonValue },
          });
        }

        // Counts of both runs; a table emptied by the cut leaves part 1.
        for (const m of moving) {
          const mirror = mirrorOf.get(String(m.table_id)) as bigint;
          const left = await tx.import_staging_rows.count({ where: { run_id: run.id, store_id: storeId, table_id: m.table_id } });
          await tx.import_tables.updateMany({ where: { id: mirror, run_id: sibling.id, store_id: storeId }, data: { row_count: m.rows } });
          await tx.import_tables.updateMany({
            where: { id: m.table_id, run_id: run.id, store_id: storeId },
            data: { row_count: left, ...(left === 0 && !m.omitted ? { status: 'skipped' } : {}) },
          });
          if (left === 0) {
            await tx.import_decisions.updateMany({
              where: { run_id: run.id, store_id: storeId, table_id: m.table_id, status: { not: 'obsolete' } },
              data: { status: 'obsolete' },
            });
          }
        }
        const tablesLeft = await tx.import_tables.count({
          where: { run_id: run.id, store_id: storeId, status: { notIn: [...STAGING_IGNORED_TABLE_STATUSES] } },
        });
        await tx.import_runs.updateMany({
          where: { id: run.id, store_id: storeId },
          data: { row_count: staged - moved, table_count: tablesLeft },
        });
        // Last of all: its lock lives until the commit, and «Nueva importación»
        // of the store waits for it.
        const number = await nextImportRunNumber(tx, storeId);
        await tx.import_runs.updateMany({
          where: { id: sibling.id, store_id: storeId },
          data: { number, row_count: moved, table_count: plan.moves.length },
        });
        return { public_id: sibling.public_id, number };
      },
      SPLIT_TX_OPTIONS,
    );
  }
}
