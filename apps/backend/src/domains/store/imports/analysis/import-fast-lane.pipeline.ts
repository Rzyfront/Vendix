import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { DocumentPagesService } from '@common/ai-ingest/documents/document-pages.service';
import { S3Service } from '@common/services/s3.service';
import { StorePrismaService } from '../../../../prisma/services/store-prisma.service';
import type { StageProgress } from '../contracts/imports-contract';
import { ImportPlanCapabilitiesService } from '../ai/import-plan-capabilities.service';
import { writeNativePageTexts } from '../extract/document/page-range.preparer';
import { pdfTextLaneOutcome } from '../extract/document/pdf-text-table.extractor';
import { importRunRowLimit } from '../extract/tabular/tabular-limits';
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
import { ImportSplitStage, type ImportSplitOutcome } from '../split/import-split.rules';
import type { ImportAiWork } from './ai-estimate.port';
import {
  ImportAnalysisCancelledError,
  ImportAnalysisPipeline,
  ImportAnalysisUnreadableError,
  type ImportAnalysisContext,
  type ImportAnalysisResult,
} from './import-analysis-pipeline';

/** Row of `import_sources` the fast lane reads. */
interface FastLaneSourceRow {
  id: number;
  s3_key: string | null;
  file_name: string;
  mime: string | null;
  size_bytes: bigint | number;
}

/** What E0–E2 learned of one source (persisted on `import_sources`). */
interface SourceOutcome {
  source_id: number;
  verification: ImportSourceVerification;
  /** Mandatory L work of the source, if any. */
  ai_work: ImportAiWork | null;
  problem: { code: string; message: string } | null;
}

const ALL_UNREADABLE_MESSAGE =
  'No pudimos leer ninguno de los archivos. Revisa que no estén dañados y que sean Excel, CSV, PDF, imágenes, JSON, XML, Word, texto o ZIP.';
const PDF_UNREADABLE_MESSAGE =
  'No pudimos abrir este PDF. Revisa que no esté dañado ni protegido con contraseña.';
const NO_SOURCES_MESSAGE =
  'No encontramos archivos guardados para analizar. Vuelve a subirlos.';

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
 * Fast lane (`import-analyze`, §3.2): E0–E2 of every stored source WITHOUT AI
 * and without rendering, then the lane decision of §7.2 «Regla de
 * consentimiento».
 *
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
 * - Run over `IMPORT_MAX_ROWS` (§12.1): `needs_input/decisions` with the
 *   `row_limit` in `error_detail` (u2-10 offers «Dividir en 2»).
 *
 * Stages 4–7 (classification, mapping, staging) are wired by u2-04 on top of
 * the cascade (u2-02); here they only advance. Reads its own store only
 * (`StorePrismaService` scoped by the job's isolated context) and writes only
 * `import_sources` of the run: no domain write service is reachable.
 */
@Injectable()
export class ImportFastLanePipeline extends ImportAnalysisPipeline {
  private readonly logger = new Logger(ImportFastLanePipeline.name);

  constructor(
    private readonly prisma: StorePrismaService,
    private readonly s3: S3Service,
    private readonly pages: DocumentPagesService,
    private readonly plan: ImportPlanCapabilitiesService,
    /** u2-10: «Dividir en 2» cuts when stage 5 closes (§12.1). */
    @Optional() private readonly split?: ImportSplitStage,
  ) {
    super();
  }

  async analyze(ctx: ImportAnalysisContext): Promise<ImportAnalysisResult> {
    const progress = initialImportStageProgress();
    const stage = new StageWalker(ctx, progress);

    let outcomes: SourceOutcome[] = [];
    let problems: { source_id: number; code: string; message: string }[] = [];
    if (ctx.phase === 'initial') {
      const sources = (await this.prisma.import_sources.findMany({
        where: { run_id: ctx.run.id, storage_status: 'stored' },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          s3_key: true,
          file_name: true,
          mime: true,
          size_bytes: true,
        },
      })) as FastLaneSourceRow[];

      // `reading` counts bytes (its unit in `initialImportStageProgress`).
      await stage.start(
        'reading',
        sources.reduce((sum, s) => sum + Number(s.size_bytes), 0),
      );
      for (const source of sources) {
        await stage.checkpoint();
        outcomes.push(await this.readSource(ctx.run, source, ctx.signal));
        await stage.advance(Number(source.size_bytes));
      }
      await stage.done();

      await stage.start('detecting', outcomes.length);
      // A run without stored sources has nothing to analyze: never an empty
      // `ready`.
      if (outcomes.length === 0) {
        throw new ImportAnalysisUnreadableError(NO_SOURCES_MESSAGE);
      }
      if (outcomes.every((o) => o.problem)) {
        // One file: its own cause (e.g. the page limit); several: the summary.
        throw new ImportAnalysisUnreadableError(
          outcomes.length === 1
            ? (outcomes[0].problem?.message ?? ALL_UNREADABLE_MESSAGE)
            : ALL_UNREADABLE_MESSAGE,
        );
      }
      problems = outcomes.flatMap((o) =>
        o.problem ? [{ source_id: o.source_id, ...o.problem }] : [],
      );
      outcomes = outcomes.filter((o) => !o.problem);
      await stage.done();
    } else {
      // The AI lane handed its tables back (u4-02): E0–E2 already ran.
      await stage.skip('reading');
      await stage.skip('detecting');
    }

    const rowLimit =
      ctx.phase === 'initial'
        ? importRunRowLimit(
            outcomes.map(({ verification: v }) =>
              v.row_count_estimate == null
                ? null
                : { rows: v.row_count_estimate, atLeast: v.row_count_lower_bound },
            ),
          )
        : undefined;
    // With «Dividir» asked, the cut waits for the AI reading (L) of the run
    // and counts its rows (§12.1 point 5).
    const aiPending = ctx.phase === 'initial' && outcomes.some((o) => o.ai_work !== null);
    let split: ImportSplitOutcome = { kind: 'not_requested' };
    for (const key of ['classifying', 'relating', 'validating'] as const) {
      await stage.start(key, 0);
      if (key === 'relating' && this.split) {
        split = await this.split.closeStructure(ctx.run, {
          ai_pending: aiPending,
          estimated_rows: rowLimit?.rows ?? 0,
        });
      }
      await stage.done();
    }

    if (split.kind === 'row_limit') {
      // Cut impossible: blocking `row_limit` card, original kept (§12.1 point 4).
      return {
        status: 'needs_input',
        needs_input_reason: 'decisions',
        stage_progress: progress,
        error_detail: {
          ...(problems.length ? { sources: problems } : {}),
          row_limit: split.row_limit,
        },
      };
    }
    if (ctx.phase === 'after_ai') {
      return {
        status: 'ready',
        stage_progress: progress,
        ...(split.kind === 'split' && { error_detail: { row_limit: split.row_limit } }),
      };
    }
    const detail =
      split.kind === 'split'
        ? { ...(problems.length ? { sources: problems } : {}), row_limit: split.row_limit }
        : problems.length
          ? { sources: problems }
          : undefined;

    // «Dividir» asked and splittable: the cut ran (or waits for L) instead.
    const splitHandles =
      split.kind === 'split' || (split.kind === 'waiting_ai' && rowLimit?.can_split === null);
    if (rowLimit && !splitHandles) {
      return {
        status: 'needs_input',
        needs_input_reason: 'decisions',
        stage_progress: progress,
        error_detail: { ...detail, row_limit: rowLimit },
      };
    }

    const aiWork = outcomes
      .map((o) => o.ai_work)
      .filter((w): w is ImportAiWork => w !== null);
    const lane = pdfTextLaneOutcome(
      { ai_pages: aiWork.flatMap((w) => w.pages) },
      { aiPlanEnabled: aiWork.length ? await this.aiPlanEnabled(ctx) : true },
    );
    if (lane.status === 'ready') {
      return { status: 'ready', stage_progress: progress, error_detail: detail };
    }
    return {
      status: 'needs_input',
      needs_input_reason: lane.reason,
      ai_work: aiWork,
      stage_progress: progress,
      error_detail: detail,
    };
  }

  private async aiPlanEnabled(ctx: ImportAnalysisContext): Promise<boolean> {
    // Read-only (`AiPoolService.getStatus`); unreadable pool = enabled.
    return (await this.plan.forStore(ctx.run.store_id)).ai_plan_enabled;
  }

  /** E0 + E1 of one source; the buffer is dropped before the next source. */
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

  private async readSource(
    run: ImportAnalysisContext['run'],
    source: FastLaneSourceRow,
    signal: AbortSignal,
  ): Promise<SourceOutcome> {
    if (!source.s3_key) {
      return this.unreadable(source.id, 'file_unreadable', ALL_UNREADABLE_MESSAGE);
    }
    const buffer = await this.s3.downloadFile(source.s3_key);
    const verification = await verifyImportSource(
      { buffer, file_name: source.file_name, mime: source.mime },
      { signal },
    );
    const data: Prisma.import_sourcesUncheckedUpdateManyInput = {
      format_class: verification.format,
      row_count_estimate: verification.row_count_estimate,
      content_fingerprint: verification.content_fingerprint,
      lane: 'fast',
    };
    let aiWork: ImportAiWork | null = null;
    let problem = verification.error
      ? { code: verification.error.code, message: verification.error.message }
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
    return { source_id: source.id, verification, ai_work: aiWork, problem };
  }

  private unreadable(
    sourceId: number,
    code: string,
    message: string,
  ): SourceOutcome {
    return {
      source_id: sourceId,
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
class StageWalker {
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
