import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { VendixHttpException } from '@common/errors';
import { isS3NotFoundError } from '@common/services/s3.service';
import type { StageProgress } from '../contracts/imports-contract';
import { ImportExtractError } from '../extract/tabular/tabular-limits';
import type { ImportRunRow } from '../runs/import-run.view';
import type { ImportAiWork } from './ai-estimate.port';
import {
  IMPORT_ANALYSIS_STAGES,
  importAnalysisStageMessage,
  initialImportStageProgress,
} from '../runs/import-run-state';

/**
 * Which pass of the fast lane runs (§3.2):
 * - `initial`: E0–E2 over the sources (no AI, no rendering);
 * - `after_ai`: the AI lane handed its tables back; E0–E2 are not repeated.
 */
export type ImportAnalysisPhase = 'initial' | 'after_ai';

/** What the worker hands the pipeline for one run. */
export interface ImportAnalysisContext {
  run: ImportRunRow;
  phase: ImportAnalysisPhase;
  /** Aborted on the analysis timeout (§8: 10 min). */
  signal: AbortSignal;
  /** `true` once the user cancelled the run (checked between stages). */
  isCancelled(): Promise<boolean>;
  /** Persists the progress; `false` if the run left `analyzing`. */
  report(stageProgress: StageProgress[]): Promise<boolean>;
}

/**
 * Where the fast lane leaves the run (§13.2, edges out of `analyzing`):
 * - `ready`;
 * - `needs_input/decisions` (with an optional `error_detail` for the view);
 * - `needs_input/ai_consent` (or `ai_unavailable` when the plan's AI cap is
 *   0) with the mandatory L work found in E0–E2. The AI lane is NOT enqueued
 *   here: only `POST …/ai-read` (u4-04) does, once `ai_consent` exists.
 */
export type ImportAnalysisResult = (
  | { status: 'ready' }
  | { status: 'needs_input'; needs_input_reason: 'decisions' }
  | {
      status: 'needs_input';
      needs_input_reason: 'ai_consent' | 'ai_unavailable';
      ai_work: ImportAiWork[];
    }
) & {
  stage_progress: StageProgress[];
  /**
   * Saved in `import_runs.error_detail` for the view (u2-04): `row_limit`
   * (§12.1) and the sources that could not be read while others could
   * (`sources: [{ source_id, code, message }]`). No row data.
   */
  error_detail?: Record<string, unknown>;
};

/** The pipeline stopped because the run was cancelled meanwhile. */
export class ImportAnalysisCancelledError extends Error {
  constructor() {
    super('IMPORT_ANALYSIS_CANCELLED');
    this.name = 'ImportAnalysisCancelledError';
  }
}

/** Every source failed verification: the run ends `failed/file_unreadable`. */
export class ImportAnalysisUnreadableError extends Error {
  constructor(readonly userMessage: string) {
    super('IMPORT_ANALYSIS_FILE_UNREADABLE');
    this.name = 'ImportAnalysisUnreadableError';
  }
}

/** S3 did not answer: the job runs again later and no file is marked as bad (u6-21a). */
export class ImportAnalysisStorageError extends Error {
  constructor(cause: unknown) {
    super(`IMPORT_ANALYSIS_STORAGE: ${(cause as Error)?.message ?? String(cause)}`);
    this.name = 'ImportAnalysisStorageError';
  }
}

/** Reads from S3 telling «it did not answer» from «the file is not there or is another one». */
export async function readingStorage<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof VendixHttpException || isS3NotFoundError(error)) throw error;
    throw new ImportAnalysisStorageError(error);
  }
}

export const UPLOAD_GONE_MESSAGE = 'Este archivo ya no está guardado. Súbelo de nuevo.';
const UPLOAD_CHANGED_MESSAGE = 'Este archivo cambió después de subirlo. Súbelo de nuevo.';

/**
 * The bytes of a file of the run: exactly the ones that were announced and
 * checked, whatever was uploaded to its key since then. A file that is gone or
 * is another one is a problem of that file (`ImportExtractError`), never of
 * the run.
 */
export async function downloadSource(
  s3: { downloadFile(key: string): Promise<Buffer> },
  source: { s3_key: string | null; sha256?: string },
): Promise<Buffer> {
  let buffer: Buffer;
  try {
    buffer = await readingStorage(() => s3.downloadFile(source.s3_key as string));
  } catch (error) {
    if (isS3NotFoundError(error)) throw new ImportExtractError('unreadable', UPLOAD_GONE_MESSAGE);
    throw error;
  }
  if (source.sha256 && createHash('sha256').update(buffer).digest('hex') !== source.sha256.toLowerCase()) {
    throw new ImportExtractError('unreadable', UPLOAD_CHANGED_MESSAGE);
  }
  return buffer;
}

/**
 * Fast lane of the gateway (§3.1 stages 1–7, §3.2 `import-analyze`).
 * Injection token: `ImportFastLanePipeline` is the module binding (E0–E2 and
 * the lane decision); `ImportAnalysisStubPipeline` only walks the stages.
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
