import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { DocumentPagesService } from '@common/ai-ingest/documents/document-pages.service';
import { VendixHttpException } from '@common/errors';
import { S3Service, isS3NotFoundError } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import { detectedFormatRefusal } from '../common/import-scope';
import { importFormatOffMessage } from '../contracts/import-decisions';
import type { ImportLargeMode, StageProgress } from '../contracts/imports-contract';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { writeNativePageTexts } from '../extract/document/page-range.preparer';
import { pdfTextLaneOutcome } from '../extract/document/pdf-text-table.extractor';
import { isReadByParts, openLargeSource, type LargeSource } from '../extract/tabular/large-source';
import {
  IMPORT_LARGE_MODE_KEY,
  importLargeModeOf,
  importLargeOn,
  importLargeRowLimit,
  importPeriodsOf,
  importRowLimitOptions,
  importSplitAsked,
  ImportExtractError,
  importRunRowLimit,
  type ImportExtractReason,
  type ImportRowLimit,
} from '../extract/tabular/tabular-limits';
import {
  verifyImportSource,
  type ImportSourceVerification,
} from '../extract/tabular/tabular-source-verifier';
import {
  IMPORT_ANALYSIS_STAGES,
  importAnalysisStageMessage,
  initialImportStageProgress,
  type ImportAnalysisStageKey,
} from '../runs/import-run-state';
import { waitsForUnsolvedPages } from '../split/import-split-notice';
import { ImportPeriodsStage } from '../split/import-periods.rules';
import { ImportSplitStage } from '../split/import-split.rules';
import { STAGING_IGNORED_TABLE_STATUSES, type StagingRunRecord } from '../staging/staging.types';
import type { ImportAiWork } from './ai-estimate.port';
import {
  analysisSourcesOf,
  pendingAiWork,
  replacedChain,
  selectAnalysisSources,
  stillGoodSource,
  type FastLaneSourceRow,
} from './analysis-sources';
import {
  ImportAnalysisCancelledError,
  ImportAnalysisPipeline,
  ImportAnalysisUnreadableError,
  UPLOAD_GONE_MESSAGE,
  downloadSource,
  readingStorage,
  type ImportAnalysisContext,
  type ImportAnalysisResult,
} from './import-analysis-pipeline';
import { ImportDecisionCardsPort, ImportStoredSourcePort } from './import-analysis.ports';
import {
  ImportTableAnalysisService,
  type AnalysisStages,
  type SourceProblem,
  type TabularSource,
  type WholeReading,
} from './import-table-analysis.service';

/** What E0–E2 learned of one source (persisted on `import_sources`). */
interface SourceOutcome {
  source_id: number;
  row: FastLaneSourceRow;
  verification: ImportSourceVerification;
  /** Mandatory L work of the source, if any. */
  ai_work: ImportAiWork | null;
  problem: { code: string; message: string } | null;
  /** Too big for the analysis: it is only read whole, by parts (u6-12). */
  whole?: LargeSource;
}

/** A file the analysis cannot hold, and the reading by parts can. */
const READ_WHOLE_REASONS: readonly ImportExtractReason[] = [
  'too_many_sheets',
  'uncompressed_too_large',
  'file_too_large',
  'parse_out_of_memory',
  'parse_timeout',
];
const LARGE_WITH_OTHERS_MESSAGE =
  'Un archivo de este tamaño va solo en su importación. Quita los demás archivos, o quita este y súbelo en otra importación.';
const LARGE_TO_LOAD_MESSAGE =
  'Este archivo es muy grande para cargarlo en una sola importación. Puedes guardarlo todo para consultarlo, o quitarlo y subirlo por partes.';

const ALL_UNREADABLE_MESSAGE =
  'No pudimos leer ninguno de los archivos. Revisa que no estén dañados y súbelos en Excel, CSV o texto con columnas.';
const PDF_UNREADABLE_MESSAGE =
  'No pudimos abrir este PDF. Revisa que no esté dañado ni protegido con contraseña.';
const NO_SOURCES_MESSAGE =
  'No encontramos archivos guardados para analizar. Vuelve a subirlos.';

/** Classes without columns: PDF and photos have their own readers. */
const NOT_TABULAR: readonly string[] = ['pdf', 'image'];

/** `error_detail.sources` of an earlier analysis. */
function sourceProblems(detail: unknown): SourceProblem[] {
  const list = detail && typeof detail === 'object' ? (detail as { sources?: unknown }).sources : null;
  return Array.isArray(list)
    ? list.filter((p): p is SourceProblem => !!p && typeof p === 'object' && typeof (p as SourceProblem).source_id === 'number')
    : [];
}

/**
 * A limit refusal of `DocumentPagesService` (`PdfPageLimitError`, a
 * `BadRequestException` with a Spanish message such as «El PDF excede el
 * máximo de 500 páginas…»): its own message tells the real cause, unlike the
 * generic «No pudimos abrir este PDF».
 */
function pdfLimitMessage(error: unknown): string | null {
  if (!(error instanceof BadRequestException)) return null;
  const message = error.message;
  return typeof message === 'string' && /\b(excede|máximo)\b/i.test(message)
    ? message
    : null;
}

/**
 * Fast lane (`import-analyze`, §3.2): E0–E2 of every source WITHOUT AI
 * and without rendering, then the lane decision of §7.2 «Regla de
 * consentimiento».
 *
 * - A file over 5 MB went straight to S3 and is still `pending_upload` (u6-21a):
 *   its size, encryption and sha256 are checked first and it becomes `stored`.
 *   One that did not arrive, or is another one, is a problem of that file.
 * - E0 · `verifyImportSource` (u1-04): class by bytes, cheap row count in
 *   the parse thread and the C4 fingerprint. Persists `format_class`,
 *   `row_count_estimate` and `content_fingerprint`.
 * - E1 · PDF → `classifyPdfPages` (u4-00, text only, no image is produced);
 *   persists `page_count`, `pages_total`, `page_modes` and, for `image`
 *   pages, `pages_pending`. A photo is a one-page source; free text without
 *   delimiters (class `text`) is one block of L work.
 * - Lane: with mandatory L work the run ends in `needs_input/ai_consent`
 *   (`ai_unavailable` with plan cap 0) through `pdfTextLaneOutcome`, the one
 *   rule of E2. `ai_consent` is never written here and the AI lane is never
 *   enqueued here: that is `POST …/ai-read` (u4-04) through
 *   `ImportAiLaneDispatcher`.
 * - Files outside `IMPORT_ENABLED_SCOPE` (§16.1) fail here by their bytes,
 *   before any AI work: text without columns never asks for consent.
 * - Run over `IMPORT_MAX_ROWS` read, or over `max_rows` to load (§12.1):
 *   `needs_input/decisions` with the `row_limit` in `error_detail`.
 *
 * - Files with columns go through stages 3–7 (`ImportTableAnalysisService`):
 *   tables, mapping, cards and rows in the staging, without AI. The run ends
 *   `ready`, or `needs_input/decisions` with a blocking card open.
 * - An added or corrected file (`context.analysis_sources`) is the only one
 *   read; a file replaced by a corrected one is never read again. When the
 *   corrected one cannot be read, the file it replaces still counts, with its
 *   rows and the person's edits.
 *
 * Reads its own store only (`StorePrismaService` scoped by the job's isolated
 * context) and writes only `import_*` rows of the run: no domain write
 * service is reachable.
 */
@Injectable()
export class ImportFastLanePipeline extends ImportAnalysisPipeline {
  private readonly logger = new Logger(ImportFastLanePipeline.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly pages: DocumentPagesService,
    private readonly plan: ImportPlanCapabilitiesService,
    private readonly tables: ImportTableAnalysisService,
    private readonly cards: ImportDecisionCardsPort,
    private readonly uploads: ImportStoredSourcePort,
    /** u2-10: «Dividir en 2» (§12.1); absent in unit specs. */
    @Optional() private readonly split?: ImportSplitStage,
    /** u6-12: entries of several years, by year and month; absent in unit specs. */
    @Optional() private readonly periods?: ImportPeriodsStage,
  ) {
    super();
  }

  async analyze(ctx: ImportAnalysisContext): Promise<ImportAnalysisResult> {
    const progress = initialImportStageProgress();
    const stage = new StageWalker(ctx, progress);

    if (ctx.phase === 'after_ai') {
      // The AI lane handed its tables back (u4-02): E0–E2 already ran.
      for (const key of IMPORT_ANALYSIS_STAGES) await stage.skip(key);
      if (!importSplitAsked(ctx.run)) return this.review(ctx.run.id, progress);
      const read = await this.runRecord(ctx);
      // Pages read again and not counted (`closeAiRead` closes the notice or
      // renews it): the card stays, and only the person cuts (u5-43).
      if (waitsForUnsolvedPages(read.error_detail)) return this.review(read.id, progress);
      return this.cutOrReview(read, progress, (await this.sourcesOf(read)).all, []);
    }

    const run = await this.runRecord(ctx);
    if (importSplitAsked(run) && (await this.split?.isDivided(run))) {
      // A worker killed after the cut: reading the file again would bring back
      // to part 1 the rows that already are in part 2.
      for (const key of IMPORT_ANALYSIS_STAGES) await stage.skip(key);
      return this.cutOrReview(run, progress, (await this.sourcesOf(run)).all, []);
    }
    const { selected, kept, all, unreadable, isStaged } = await this.sourcesOf(run);
    const large = importLargeOn() && !importSplitAsked(run) && !importPeriodsOf(run.context);

    // `reading` counts bytes (its unit in `initialImportStageProgress`).
    await stage.start(
      'reading',
      selected.reduce((sum, s) => sum + Number(s.size_bytes), 0),
    );
    let outcomes: SourceOutcome[] = [];
    const problems: SourceProblem[] = [];
    /** The corrected file cannot be read: the one it replaces still counts, with what the person did there. */
    const fallBack = (source: FastLaneSourceRow): FastLaneSourceRow[] => {
      unreadable.add(source.id);
      const old = stillGoodSource(source, all, unreadable);
      if (!old || kept.includes(old) || outcomes.some((o) => o.source_id === old.id)) return [];
      if (!isStaged(old)) return [old];
      // Its rows are already in the preview: nothing to read again.
      kept.push(old);
      return [];
    };
    /** E0–E1 of each file, and of the ones they replace while they cannot be read. */
    const read = async (files: readonly FastLaneSourceRow[]): Promise<SourceOutcome[]> => {
      const good: SourceOutcome[] = [];
      const queue = [...files];
      for (let source = queue.shift(); source; source = queue.shift()) {
        await stage.checkpoint();
        const outcome = await this.readSource(ctx.run, source, ctx.signal, large);
        unreadable.delete(source.id);
        if (outcome.problem) {
          problems.push({ source_id: source.id, ...outcome.problem });
          const next = fallBack(source);
          queue.push(...next.filter((s) => !queue.includes(s)));
        } else {
          good.push(outcome);
          outcomes.push(outcome);
        }
        if (stage.running('reading')) await stage.advance(selected.includes(source) ? Number(source.size_bytes) : 0);
      }
      return good;
    };
    let pending = await read(selected);
    await stage.done();

    await stage.start('detecting', selected.length);
    // A run without stored sources has nothing to analyze: never an empty
    // `ready`.
    if (selected.length === 0 && kept.length === 0) {
      throw new ImportAnalysisUnreadableError(NO_SOURCES_MESSAGE);
    }
    /** Nothing to review: no file could be read, now nor before. */
    const assertReadable = async (): Promise<void> => {
      if (outcomes.length || kept.some((s) => !unreadable.has(s.id)) || (await this.hasStagedRows(run.id))) return;
      // One file: its own cause (e.g. the page limit); several: the summary.
      throw new ImportAnalysisUnreadableError(
        problems.length === 1 ? problems[0].message : ALL_UNREADABLE_MESSAGE,
      );
    };
    await assertReadable();
    await stage.done();

    const finish = async (rowLimit?: ImportRowLimit): Promise<ImportAnalysisResult> => {
      const detail = this.errorDetail(run, kept, problems, rowLimit);
      if (!rowLimit) return { ...(await this.review(run.id, progress)), ...detail };
      if (await this.hasTables(run.id)) await this.rowLimitCard(run, rowLimit);
      return {
        status: 'needs_input',
        needs_input_reason: 'decisions',
        stage_progress: progress,
        ...detail,
      };
    };

    for (;;) {
      const rowLimit = importRunRowLimit([
        ...outcomes.map(({ verification: v }) =>
          v.row_count_estimate == null
            ? null
            : { rows: v.row_count_estimate, atLeast: v.row_count_lower_bound },
        ),
        ...kept.filter((s) => !unreadable.has(s.id)).map((s) => s.row_count_estimate),
      ]);
      if (large && (rowLimit || outcomes.some((o) => o.whole) || importLargeModeOf(run.context))) {
        const read = await this.readLarge(ctx, run, { outcomes, kept, problems, rowLimit }, stage);
        if (read === 'divided') return this.analyze(ctx);
        // Only what the analysis always reads: the choice has nothing to say.
        if (read !== 'small') {
          if (!read.good) await assertReadable();
          return read.row_limit ? finish(read.row_limit) : finish();
        }
      }
      // Asked to divide and it fits in two parts: everything is read, then cut.
      if (rowLimit && !(importSplitAsked(run) && rowLimit.can_split === null)) {
        for (const key of ['classifying', 'relating', 'validating'] as const) await stage.skip(key);
        return finish(rowLimit);
      }
      const tabular = pending.filter((o) => !o.ai_work && !NOT_TABULAR.includes(o.verification.format ?? ''));
      const analysed = await this.tables.analyze(
        run,
        tabular.map((o) => ({
          row: o.row,
          verification: o.verification,
          replaces: replacedChain(o.row, all),
          semantics: new Map(),
        })),
        stage,
        ctx.signal,
      );
      problems.push(...analysed.problems);
      if (analysed.row_limit) return finish(analysed.row_limit);
      // The store's staging is full: its card comes first («Reintentar análisis»).
      if (!analysed.fits) return finish();
      // Without a table with data (only headers) the file is as good as
      // unreadable: the one it corrects still counts.
      const failed = new Set(analysed.problems.map((p) => p.source_id));
      const empty = outcomes.filter((o) => failed.has(o.source_id)).map((o) => o.row);
      outcomes = outcomes.filter((o) => !failed.has(o.source_id));
      pending = await read(empty.flatMap(fallBack));
      if (!pending.length) break;
    }
    await assertReadable();

    const aiWork = [
      ...outcomes.map((o) => o.ai_work).filter((w): w is ImportAiWork => w !== null),
      ...pendingAiWork(kept),
    ];
    const lane = pdfTextLaneOutcome(
      { ai_pages: aiWork.flatMap((w) => w.pages) },
      { aiPlanEnabled: aiWork.length ? await this.aiPlanEnabled(ctx) : true },
    );
    // With pages for the AI, the cut waits for the reading and counts its rows.
    if (lane.status === 'ready') return this.cutOrReview(run, progress, kept, problems);
    return {
      status: 'needs_input',
      needs_input_reason: lane.reason,
      ai_work: aiWork,
      stage_progress: progress,
      ...this.errorDetail(run, kept, problems),
    };
  }

  /**
   * A file over the reading cap (§18.2, u6-12). It is read whole, by parts and
   * without the staging. With no table a module would load it only is kept,
   * and the run goes on by itself. Otherwise the person says: keep it all, or
   * take it out; entries of several years can also load by periods.
   */
  private async readLarge(
    ctx: ImportAnalysisContext,
    run: StagingRunRecord,
    files: { outcomes: SourceOutcome[]; kept: readonly FastLaneSourceRow[]; problems: SourceProblem[]; rowLimit?: ImportRowLimit },
    stage: StageWalker,
  ): Promise<{ good: boolean; row_limit?: ImportRowLimit } | 'divided' | 'small'> {
    const { outcomes, kept, problems, rowLimit } = files;
    const tabular = outcomes.filter((o) => !o.ai_work && !NOT_TABULAR.includes(o.verification.format ?? ''));
    const over = !!rowLimit || outcomes.some((o) => o.whole);
    if (!tabular.length || (!over && (tabular.length < outcomes.length || kept.length > 0))) return 'small';
    const skip = async (keys: readonly ImportAnalysisStageKey[]) => {
      for (const key of keys) if (!stage.running(key)) await stage.skip(key);
    };
    if (tabular.length < outcomes.length || kept.length > 0) {
      // Nothing of what the others already have is touched.
      await skip(['classifying', 'relating', 'validating']);
      const rows = rowLimit?.rows ?? 0;
      return { good: true, row_limit: importLargeRowLimit(rows, LARGE_WITH_OTHERS_MESSAGE, []) };
    }
    const sources: TabularSource[] = [];
    for (const o of tabular) {
      const whole = o.whole ?? (await this.openWhole(o.row, ctx.signal));
      sources.push({ row: o.row, verification: { ...o.verification, detected: whole.detected }, replaces: [], semantics: new Map(), whole });
    }
    const reading = await this.tables.readWhole(run, sources, stage, ctx.signal);
    problems.push(...reading.problems);
    const good = reading.problems.length < sources.length;
    const mode = importLargeModeOf(run.context);
    if (!good || !reading.loadable.length || mode === 'archive') {
      await this.tables.leaveOut(run, reading.loadable);
      // From here on the count of its rows is no cap (`importFilesRowLimit`).
      if (good && mode !== 'archive') await this.keepMode(run, 'archive');
      await skip(['relating', 'validating']);
      return { good };
    }
    const why = await this.periodsRefusal(run, sources, reading);
    let refused: string | null = null;
    if (mode === 'periods' && !why) {
      await stage.start('relating', 0);
      refused = (await this.periods?.divide(run, {
        reading,
        rows: () => this.tables.wholeRows(run, reading.loadable, ctx.signal),
        checkpoint: () => stage.checkpoint(),
      })) ?? null;
      if (!refused) return 'divided';
      await stage.done();
    } else {
      await skip(['relating']);
    }
    await skip(['validating']);
    const options: ImportLargeMode[] = why || refused ? ['archive'] : ['archive', 'periods'];
    return { good, row_limit: importLargeRowLimit(reading.rows, refused ?? (mode === 'periods' && why ? why : LARGE_TO_LOAD_MESSAGE), options) };
  }

  /** Why the tables that load cannot go by periods; `null` when they can. */
  private async periodsRefusal(run: StagingRunRecord, sources: readonly TabularSource[], reading: WholeReading): Promise<string | null> {
    if (!this.periods || sources.length > 1 || reading.problems.length) return LARGE_TO_LOAD_MESSAGE;
    return this.periods.refusal(run, reading.loadable);
  }

  private async openWhole(source: FastLaneSourceRow, signal: AbortSignal): Promise<LargeSource> {
    try {
      const whole = await this.storedWhole(source, signal);
      if (whole) return whole;
    } catch (error) {
      if (!(error instanceof ImportExtractError) || error.reason === 'cancelled') throw error;
      throw new ImportAnalysisUnreadableError(error.message);
    }
    throw new ImportAnalysisUnreadableError(ALL_UNREADABLE_MESSAGE);
  }

  /** S3 not answering is tried again later; what is wrong with the file is of the file. */
  private async storedWhole(source: FastLaneSourceRow, signal: AbortSignal): Promise<LargeSource | null> {
    let refused: ImportExtractError | null = null;
    const whole = await readingStorage(async () => {
      try {
        return await openLargeSource(this.s3, source.s3_key as string, source, signal);
      } catch (error) {
        if (isS3NotFoundError(error)) refused = new ImportExtractError('unreadable', UPLOAD_GONE_MESSAGE);
        else if (error instanceof ImportExtractError) refused = error;
        else throw error;
        return null;
      }
    });
    if (refused) throw refused as ImportExtractError;
    return whole;
  }

  private async keepMode(run: StagingRunRecord, mode: ImportLargeMode): Promise<void> {
    await this.prisma.import_runs.updateMany({
      where: { id: run.id, revision: run.revision, status: 'analyzing' },
      data: { context: { ...((run.context ?? {}) as Prisma.InputJsonObject), [IMPORT_LARGE_MODE_KEY]: mode } },
    });
  }

  /**
   * End of the analysis: with «Dividir» asked, part 2 is born here with its
   * rows (§12.1 point 4). When the cut is impossible its card is open and the
   * run waits in `needs_input(decisions)` with its rows and its original.
   */
  private async cutOrReview(
    run: StagingRunRecord,
    progress: StageProgress[],
    kept: readonly FastLaneSourceRow[],
    problems: readonly SourceProblem[],
  ): Promise<ImportAnalysisResult> {
    const cut = importSplitAsked(run) ? await this.split?.closeStructure({ id: run.id }) : undefined;
    const rowLimit = cut?.kind === 'split' || cut?.kind === 'row_limit' ? cut.row_limit : undefined;
    const detail = this.errorDetail(run, kept, problems, rowLimit);
    if (cut?.kind === 'row_limit') {
      return {
        status: 'needs_input',
        needs_input_reason: 'decisions',
        stage_progress: progress,
        error_detail: { ...detail.error_detail, ...cut.detail },
      };
    }
    return { ...(await this.review(run.id, progress)), ...detail };
  }

  /** `ready`, or `needs_input/decisions` while a blocking card is open (§13.2). */
  private async review(
    runId: number,
    progress: StageProgress[],
  ): Promise<ImportAnalysisResult> {
    return (await this.cards.blockingOpen(runId)) > 0
      ? { status: 'needs_input', needs_input_reason: 'decisions', stage_progress: progress }
      : { status: 'ready', stage_progress: progress };
  }

  /** The run as the staging sees it, read after it moved to `analyzing`. */
  private async runRecord(ctx: ImportAnalysisContext): Promise<StagingRunRecord> {
    const run = (await this.prisma.import_runs.findFirst({
      where: { id: ctx.run.id, revision: ctx.run.revision, status: 'analyzing' },
    })) as StagingRunRecord | null;
    if (!run) throw new ImportAnalysisCancelledError();
    return run;
  }

  /** The files to read now and the ones an earlier analysis already covered. */
  private async sourcesOf(run: StagingRunRecord): Promise<{
    selected: FastLaneSourceRow[];
    kept: FastLaneSourceRow[];
    all: FastLaneSourceRow[];
    /** Files an earlier analysis could not read. */
    unreadable: Set<number>;
    /** Whether an earlier analysis already covered a file. */
    isStaged: (source: FastLaneSourceRow) => boolean;
  }> {
    const all = (await this.prisma.import_sources.findMany({
      where: { run_id: run.id, storage_status: { in: ['stored', 'pending_upload'] } },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        s3_key: true,
        file_name: true,
        mime: true,
        size_bytes: true,
        sha256: true,
        storage_status: true,
        origin_ref: true,
        format_class: true,
        lane: true,
        row_count_estimate: true,
        pages_pending: true,
      },
    })) as FastLaneSourceRow[];
    const only = analysisSourcesOf(run.context);
    const unfinished = only.length ? await this.unfinished(run, all, only) : new Set<number>();
    const unreadable = new Set(sourceProblems(run.error_detail).map((p) => p.source_id));
    return {
      ...selectAnalysisSources(all, only, unfinished, unreadable),
      all,
      unreadable,
      isStaged: (s) => only.length > 0 && !only.includes(s.id) && !unfinished.has(s.id),
    };
  }

  /**
   * Files with columns an earlier analysis left without their rows (it
   * stopped at the row cap or at a full staging): analysing only the added
   * file would leave them out of the preview for good.
   */
  private async unfinished(
    run: StagingRunRecord,
    all: readonly FastLaneSourceRow[],
    only: readonly number[],
  ): Promise<Set<number>> {
    const failed = new Set(sourceProblems(run.error_detail).map((p) => p.source_id));
    const candidates = all.filter(
      (s) =>
        !only.includes(s.id) &&
        !failed.has(s.id) &&
        s.lane !== 'ai' &&
        !NOT_TABULAR.includes(s.format_class ?? ''),
    );
    if (!candidates.length) return new Set();
    const tables = (await this.prisma.import_tables.findMany({
      where: { run_id: run.id, source_id: { in: candidates.map((s) => s.id) } },
      select: { source_id: true, status: true, row_count: true },
    })) as { source_id: number; status: string; row_count: number }[];
    return new Set(
      candidates
        .filter((s) => {
          const own = tables.filter((t) => t.source_id === s.id);
          return (
            !own.length ||
            own.some((t) => t.row_count === 0 && !STAGING_IGNORED_TABLE_STATUSES.includes(t.status))
          );
        })
        .map((s) => s.id),
    );
  }

  private async hasStagedRows(runId: number): Promise<boolean> {
    return (await this.prisma.import_staging_rows.count({ where: { run_id: runId } })) > 0;
  }

  private async hasTables(runId: number): Promise<boolean> {
    return (await this.prisma.import_tables.count({ where: { run_id: runId } })) > 0;
  }

  /**
   * The run already has a preview (other files, or tables classified before
   * the cap to load), so the cap also needs its card: without it an edit
   * could leave the run ready without the rows of the file.
   */
  private async rowLimitCard(run: StagingRunRecord, limit: ImportRowLimit): Promise<void> {
    await this.cards.ensure(run, {
      kind: 'row_limit',
      table_id: null,
      impact: 'high',
      options: importRowLimitOptions(limit),
      details: { ...limit },
    });
  }

  /**
   * `error_detail` of the run: what failed now plus what already had failed in
   * the files not read again. `{}` clears the detail of an earlier analysis.
   */
  private errorDetail(
    run: StagingRunRecord,
    kept: readonly FastLaneSourceRow[],
    problems: readonly SourceProblem[],
    rowLimit?: ImportRowLimit,
  ): { error_detail?: Record<string, unknown> } {
    const before = sourceProblems(run.error_detail).filter((p) => kept.some((s) => s.id === p.source_id));
    const sources = [...before, ...problems];
    if (!sources.length && !rowLimit) return run.error_detail ? { error_detail: {} } : {};
    return {
      error_detail: {
        ...(sources.length ? { sources } : {}),
        ...(rowLimit ? { row_limit: rowLimit } : {}),
      },
    };
  }

  private async aiPlanEnabled(ctx: ImportAnalysisContext): Promise<boolean> {
    // Read-only (`AiPoolService.getStatus`); unreadable pool = enabled.
    return (await this.plan.forStore(ctx.run.store_id)).ai_plan_enabled;
  }

  /**
   * E1 (§7.2, u4-02): native text of each page for the page viewer (u4-06),
   * without rendering. Best effort: a failed write never makes the PDF
   * unreadable (the viewer then shows no text for that page).
   */
  private async storeNativeTexts(
    run: ImportAnalysisContext['run'],
    sourceId: number,
    pages: readonly { page_number: number; text: string }[],
  ): Promise<void> {
    try {
      await writeNativePageTexts(
        this.s3,
        {
          organization_id: run.organization_id,
          store_id: run.store_id,
          public_id: run.public_id,
          source_id: sourceId,
        },
        pages,
      );
    } catch (error) {
      this.logger.warn(
        `[ImportFastLane] source=${sourceId} page texts not stored: ${(error as Error)?.name ?? 'Error'}`,
      );
    }
  }

  /**
   * Checks a file the browser sent straight to S3 and leaves it `stored` with
   * its version (its encryption is part of the check). Answers why it cannot
   * be read, or `null`. The write is a compare-and-set, so a retried job finds
   * it `stored` and does not check it again.
   */
  private async confirmUpload(
    run: ImportAnalysisContext['run'],
    source: FastLaneSourceRow,
    s3_key: string,
  ): Promise<string | null> {
    let version: string | null;
    try {
      const verified = await readingStorage(() =>
        this.uploads.verifyStoredSource(
          { organization_id: run.organization_id, store_id: run.store_id, public_id: run.public_id },
          { s3_key, sha256: source.sha256 ?? '', size_bytes: Number(source.size_bytes) },
        ),
      );
      version = verified.s3_version_id;
    } catch (error) {
      if (error instanceof VendixHttpException) return error.message;
      // It was there a moment ago.
      if (isS3NotFoundError(error)) return UPLOAD_GONE_MESSAGE;
      throw error;
    }
    const stored = await this.prisma.import_sources.updateMany({
      where: {
        id: source.id,
        storage_status: 'pending_upload',
        run: { is: { status: 'analyzing', revision: run.revision } },
      },
      data: { storage_status: 'stored', s3_version_id: version },
    });
    if (stored.count > 0) return null;
    // Another attempt of this job did it, or the run or its file are gone.
    const now = await this.prisma.import_sources.findFirst({
      where: { id: source.id, run_id: run.id },
      select: { storage_status: true },
    });
    return now?.storage_status === 'stored' ? null : UPLOAD_GONE_MESSAGE;
  }

  /** E0 + E1 of one source; the buffer is dropped before the next source. */
  private async readSource(
    run: ImportAnalysisContext['run'],
    source: FastLaneSourceRow,
    signal: AbortSignal,
    large = false,
  ): Promise<SourceOutcome> {
    if (!source.s3_key) {
      return this.unreadable(source, 'file_unreadable', ALL_UNREADABLE_MESSAGE);
    }
    if (source.storage_status === 'pending_upload') {
      const refusal = await this.confirmUpload(run, source, source.s3_key);
      if (refusal) return this.unreadable(source, 'file_unreadable', refusal);
    }
    if (large && isReadByParts(source.file_name, Number(source.size_bytes))) return this.readWholeSource(run, source, signal);
    let buffer: Buffer;
    try {
      buffer = await downloadSource(this.s3, source);
    } catch (error) {
      if (error instanceof ImportExtractError) return this.unreadable(source, error.code, error.message);
      throw error;
    }
    const verification = await verifyImportSource(
      { buffer, file_name: source.file_name, mime: source.mime },
      { signal, run_id: run.id },
    );
    if (large && verification.detected?.sheetFormat === 'xlsx' && verification.error && READ_WHOLE_REASONS.includes(verification.error.reason)) {
      return this.readWholeSource(run, source, signal);
    }
    const data: Prisma.import_sourcesUncheckedUpdateManyInput = {
      format_class: verification.format,
      row_count_estimate: verification.row_count_estimate,
      content_fingerprint: verification.content_fingerprint,
      lane: 'fast',
    };
    let aiWork: ImportAiWork | null = null;
    // Whatever its name said when it was uploaded: the bytes decide (§16.1).
    const refusal = detectedFormatRefusal(verification.detected, buffer);
    let problem: { code: string; message: string } | null = refusal
      ? { code: 'format_unsupported', message: refusal.message }
      : verification.error
        ? {
            code: verification.error.code,
            message: verification.detected ? verification.error.message : importFormatOffMessage(''),
          }
        : null;

    const detectedClass = verification.detected?.detected_class;
    if (!problem && verification.format === 'pdf') {
      try {
        const classified = await this.pages.classifyPdfPages(buffer);
        const imagePages = classified.pages
          .filter((p) => p.mode === 'image')
          .map((p) => p.page_number);
        data.page_count = classified.page_count;
        data.pages_total = classified.page_count;
        data.page_modes = classified.pages.map((p) => ({
          n: p.page_number,
          mode: p.mode,
        }));
        data.pages_pending = imagePages;
        if (imagePages.length) {
          aiWork = { source_id: source.id, kind: 'pdf_image_pages', pages: imagePages };
        }
        await this.storeNativeTexts(run, source.id, classified.pages);
      } catch (error) {
        this.logger.warn(
          `[ImportFastLane] source=${source.id} PDF not classified: ${(error as Error)?.message ?? error}`,
        );
        const limit = pdfLimitMessage(error);
        problem = limit
          ? { code: 'page_limit', message: limit }
          : { code: 'file_unreadable', message: PDF_UNREADABLE_MESSAGE };
      }
    } else if (!problem && verification.format === 'image') {
      aiWork = { source_id: source.id, kind: 'photo', pages: [1] };
      Object.assign(data, { page_count: 1, pages_total: 1, pages_pending: [1] });
    } else if (!problem && detectedClass === 'text') {
      // Free text without delimiters (delimited text is a `sheet`).
      aiWork = { source_id: source.id, kind: 'free_text', pages: [1] };
      Object.assign(data, { pages_total: 1, pages_pending: [1] });
    }
    if (aiWork) data.lane = 'ai';

    // Same statement as the state guard (§13.3): once the run left
    // `analyzing` (cancelled, failed) or moved to another revision, the job
    // writes nothing more on its sources.
    await this.prisma.import_sources.updateMany({
      where: {
        id: source.id,
        run: { is: { status: 'analyzing', revision: run.revision } },
      },
      data,
    });
    return { source_id: source.id, row: source, verification, ai_work: aiWork, problem };
  }

  /** E0 of a file the analysis cannot hold: its class, by its bytes; its rows are counted when it is read. */
  private async readWholeSource(
    run: ImportAnalysisContext['run'],
    source: FastLaneSourceRow,
    signal: AbortSignal,
  ): Promise<SourceOutcome> {
    let whole: LargeSource | null;
    try {
      whole = await this.storedWhole(source, signal);
    } catch (error) {
      if (error instanceof ImportExtractError && error.reason !== 'cancelled') return this.unreadable(source, error.code, error.message);
      throw error;
    }
    const refusal = whole ? detectedFormatRefusal(whole.detected, whole.input.buffer ?? Buffer.alloc(0)) : null;
    if (!whole || refusal || whole.detected.detected_class !== 'sheet') {
      return this.unreadable(source, 'format_unsupported', refusal?.message ?? importFormatOffMessage(''));
    }
    await this.prisma.import_sources.updateMany({
      where: { id: source.id, run: { is: { status: 'analyzing', revision: run.revision } } },
      data: { format_class: 'sheet', row_count_estimate: null, content_fingerprint: null, lane: 'fast' },
    });
    const known = this.unreadable(source, '', '');
    return { ...known, verification: { ...known.verification, detected: whole.detected, format: 'sheet' }, problem: null, whole };
  }

  private unreadable(
    source: FastLaneSourceRow,
    code: string,
    message: string,
  ): SourceOutcome {
    return {
      source_id: source.id,
      row: source,
      verification: {
        detected: null,
        format: null,
        tables: [],
        row_count_estimate: null,
        row_count_lower_bound: false,
        content_fingerprint: null,
      },
      ai_work: null,
      problem: { code, message },
    };
  }
}

/**
 * Walks the visible stages (§5 «Análisis»), checking the timeout and the
 * cancellation between steps and persisting the progress through
 * `ctx.report` (which also feeds the SSE).
 */
class StageWalker implements AnalysisStages {
  private index = -1;

  constructor(
    private readonly ctx: ImportAnalysisContext,
    private readonly progress: StageProgress[],
  ) {}

  async checkpoint(): Promise<void> {
    if (this.ctx.signal.aborted) {
      throw this.ctx.signal.reason ?? new Error('aborted');
    }
    if (await this.ctx.isCancelled()) throw new ImportAnalysisCancelledError();
  }

  running(key: ImportAnalysisStageKey): boolean {
    return this.progress[IMPORT_ANALYSIS_STAGES.indexOf(key)].status === 'running';
  }

  async start(key: ImportAnalysisStageKey, total: number): Promise<void> {
    await this.checkpoint();
    this.index = IMPORT_ANALYSIS_STAGES.indexOf(key);
    this.progress[this.index] = {
      ...this.progress[this.index],
      status: 'running',
      done: 0,
      total,
      started_at: new Date().toISOString(),
      message: importAnalysisStageMessage(key),
    };
    await this.report();
  }

  async advance(by: number): Promise<void> {
    const current = this.progress[this.index];
    this.progress[this.index] = { ...current, done: current.done + by };
    await this.report();
  }

  async done(): Promise<void> {
    const current = this.progress[this.index];
    this.progress[this.index] = {
      ...current,
      status: 'done',
      done: current.total ?? current.done,
      eta_seconds: 0,
      finished_at: new Date().toISOString(),
    };
  }

  async skip(key: ImportAnalysisStageKey): Promise<void> {
    await this.start(key, 0);
    await this.done();
  }

  private async report(): Promise<void> {
    if (!(await this.ctx.report(this.progress))) {
      throw new ImportAnalysisCancelledError();
    }
  }
}
