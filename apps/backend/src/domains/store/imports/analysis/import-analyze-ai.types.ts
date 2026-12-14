import type { ImportJobSnapshot } from '../contracts/import-target-handler.types';

/** BullMQ job name inside `IMPORT_ANALYZE_AI_QUEUE`. */
export const IMPORT_ANALYZE_AI_JOB_NAME = 'analyze-ai';

/**
 * Global concurrency of the AI lane: 3, as `ai-scan`
 * (`common/ai-scan-jobs/ai-scan.processor.ts`, §3.2). Provisional until the
 * u5-15 measurement (SP11).
 */
export const IMPORT_ANALYZE_AI_CONCURRENCY = 3;

/**
 * BullMQ lock of an AI lane job. The reader renews it while a batch is in
 * flight; above one LLM call so a running batch is never seen as stalled.
 */
export const IMPORT_ANALYZE_AI_LOCK_DURATION_MS = 5 * 60 * 1000;

/** A store with every AI reader busy retries after 30 s (§8.4). */
export const IMPORT_ANALYZE_AI_SLOT_RETRY_MS = 30_000;

/**
 * Lifetime of one AI reader slot: one AI job (`aiJobTimeoutMs`, 20 min) plus
 * margin. A dead worker's slot frees itself after it.
 */
export const IMPORT_ANALYZE_AI_SLOT_TTL_SECONDS = 25 * 60;

/** Tries to hand the read tables back to the fast lane before failing. */
export const IMPORT_ANALYZE_AI_HANDBACK_ATTEMPTS = 3;

/** Base wait between hand-back tries (linear: 1×, 2×). */
export const IMPORT_ANALYZE_AI_HANDBACK_RETRY_MS = 500;

/** Keep finished jobs one day (the run row is the source of truth). */
export const IMPORT_ANALYZE_AI_JOB_RETENTION_SECONDS = 24 * 60 * 60;

/**
 * One AI job per run, revision and consent (`ai_pause_seq` changes on every
 * pause/resume, §8.5.1): a duplicated enqueue of the same acceptance is
 * deduplicated by BullMQ.
 */
export const importAnalyzeAiJobId = (
  publicId: string,
  revision: number,
  pauseSeq: number,
): string => `analyze-ai-${publicId}-r${revision}-p${pauseSeq}`;

/**
 * Fast-lane job that takes the AI lane's tables back (stages 4–7). Distinct
 * from `importAnalyzeJobId` so it is not deduplicated against the first pass.
 */
export const importAnalyzeAfterAiJobId = (
  publicId: string,
  revision: number,
  pauseSeq: number,
): string => `analyze-${publicId}-r${revision}-ai${pauseSeq}`;

/** Job data: the snapshot of who started the run (never client payload). */
export interface ImportAnalyzeAiJobData extends ImportJobSnapshot {
  revision: number;
  /** `import_runs.ai_pause_seq` at enqueue time. */
  pause_seq: number;
  enqueued_at: string;
}

export type ImportAnalyzeAiOutcome =
  | 'read'
  /** The reader moved the run itself (quota pause, new estimate, chaining). */
  | 'paused'
  | 'skipped'
  /** No registered acceptance on the run: the AI was NOT called (§7.2). */
  | 'no_consent'
  | 'cancelled';
