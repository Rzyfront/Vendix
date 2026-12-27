import { Injectable } from '@nestjs/common';
import type { ImportAiConsent, StageProgress } from '../contracts/imports-contract';
import type { ImportRunRow } from '../runs/import-run.view';

/**
 * Source failures (`error_detail.sources[].code`) that repeat the same way:
 * the reader never plans those sources again, so a resume neither counts nor
 * checks their pages (u4-05).
 */
export const IMPORT_AI_FINAL_SOURCE_FAILURES: ReadonlySet<string> = new Set([
  'heic_unsupported',
  'format_unsupported',
]);

/** What the AI lane hands the reader for one accepted run. */
export interface ImportAiLaneReadContext {
  run: ImportRunRow;
  /** The registered acceptance (the processor checked it); `null` only with `reread`. */
  consent: ImportAiConsent | null;
  /** Reads only the `reread` batches registered with this acceptance (u4-06, §7.6). */
  reread?: { accepted_at: string };
  /** Aborted when the job must stop (shutdown, cancellation). */
  signal: AbortSignal;
  /** `true` once the user cancelled the run (check between batches). */
  isCancelled(): Promise<boolean>;
  /** Persists the progress; `false` if the run left `analyzing`. */
  report(stageProgress: StageProgress[]): Promise<boolean>;
}

/**
 * - `read`: every accepted page was read (or excluded); the processor hands
 *   the run back to the fast lane (stages 4–7).
 * - `paused`: the reader already moved the run (`needs_input/ai_quota`,
 *   `ai_consent` with a new estimate, `subscription_state`; u4-02/u4-05) or
 *   chained its own continuation: nothing is handed back.
 */
export type ImportAiLaneReadResult = { outcome: 'read' } | { outcome: 'paused' };

/**
 * E1r–E4 of the generic document reader (§7.2), run by the AI lane only
 * after `ai_consent` exists. u4-02 binds the real reader (render of the
 * accepted pages, D8 masking, `extractWithUsage` batch by batch, charge to
 * the store pool); u4-05 adds the 15-minute chaining and the quota pause.
 *
 * The real reader DOES charge the store AI pool (AiPoolService), so it must
 * live outside `analysis/`: architecture.spec.ts forbids charging calls in the
 * whole import graph of the analysis workers. u4-02 binds it from its own
 * folder (or adjusts that guardrail explicitly).
 */
export abstract class ImportAiLaneReader {
  abstract read(ctx: ImportAiLaneReadContext): Promise<ImportAiLaneReadResult>;
}

/** Thrown by the placeholder reader: there is no AI reader bound yet. */
export class ImportAiLaneReaderUnavailableError extends Error {
  constructor() {
    super('IMPORT_AI_LANE_READER_UNAVAILABLE');
    this.name = 'ImportAiLaneReaderUnavailableError';
  }
}

/**
 * Placeholder until u4-02: reads nothing, calls no AI and charges nothing.
 * Unreachable in practice: the AI lane is only enqueued once `ai_consent`
 * exists, and only `POST …/ai-read` (u4-04) registers it. If a job ever got
 * here it fails (the processor leaves the run `failed/analysis_infra`)
 * instead of answering `read`, which would hand the run back to the fast
 * lane and end it `ready` without the `image` pages ever being read.
 */
@Injectable()
export class PendingImportAiLaneReader extends ImportAiLaneReader {
  async read(): Promise<ImportAiLaneReadResult> {
    throw new ImportAiLaneReaderUnavailableError();
  }
}
