import { Injectable } from '@nestjs/common';
import type { StageProgress } from '../contracts/imports-contract';
import type { ImportRunRow } from '../runs/import-run.view';
import {
  IMPORT_ANALYSIS_STAGES,
  importAnalysisStageMessage,
  initialImportStageProgress,
} from '../runs/import-run-state';

/** What the worker hands the pipeline for one run. */
export interface ImportAnalysisContext {
  run: ImportRunRow;
  /** Aborted on the analysis timeout (§8: 10 min). */
  signal: AbortSignal;
  /** `true` once the user cancelled the run (checked between stages). */
  isCancelled(): Promise<boolean>;
  /** Persists the progress; `false` if the run left `analyzing`. */
  report(stageProgress: StageProgress[]): Promise<boolean>;
}

export interface ImportAnalysisResult {
  /** Final status of the analysis (§2.2). */
  status: 'ready' | 'needs_input';
  stage_progress: StageProgress[];
}

/** The pipeline stopped because the run was cancelled meanwhile. */
export class ImportAnalysisCancelledError extends Error {
  constructor() {
    super('IMPORT_ANALYSIS_CANCELLED');
    this.name = 'ImportAnalysisCancelledError';
  }
}

/**
 * Stages 1–6 of the gateway (§2.1): format, extraction, normalization,
 * classification, mapping and preview. Injection token: f1-07 provides the
 * end-to-end implementation; until then `ImportAnalysisStubPipeline` only
 * walks the stages so the run, the queue and the polling can be exercised.
 */
export abstract class ImportAnalysisPipeline {
  abstract analyze(ctx: ImportAnalysisContext): Promise<ImportAnalysisResult>;
}

/**
 * Placeholder of the analysis (filled by f1-07): marks each stage running and
 * done, honouring cancellation and the timeout between stages, and leaves the
 * run `ready` with no tables. Writes nothing outside `import_runs`.
 */
@Injectable()
export class ImportAnalysisStubPipeline extends ImportAnalysisPipeline {
  async analyze(ctx: ImportAnalysisContext): Promise<ImportAnalysisResult> {
    const progress = initialImportStageProgress();
    for (const [index, stage] of IMPORT_ANALYSIS_STAGES.entries()) {
      if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error('aborted');
      if (await ctx.isCancelled()) throw new ImportAnalysisCancelledError();

      const startedAt = new Date().toISOString();
      progress[index] = {
        ...progress[index],
        status: 'running',
        started_at: startedAt,
        message: importAnalysisStageMessage(stage),
      };
      if (!(await ctx.report(progress))) throw new ImportAnalysisCancelledError();

      progress[index] = {
        ...progress[index],
        status: 'done',
        done: 0,
        total: 0,
        eta_seconds: 0,
        finished_at: new Date().toISOString(),
      };
    }
    return { status: 'ready', stage_progress: progress };
  }
}
