import type { ImportJobSnapshot } from '../contracts/import-target-handler.types';
import { IMPORT_LIMITS } from '../contracts/import-decisions';

/** BullMQ job name inside `IMPORT_ANALYZE_QUEUE`. */
export const IMPORT_ANALYZE_JOB_NAME = 'analyze';

/**
 * One job per run and revision: a re-analysis (new revision) is a new job, and
 * a duplicated enqueue of the same revision is deduplicated by BullMQ.
 */
export const importAnalyzeJobId = (publicId: string, revision: number): string =>
  `analyze-${publicId}-r${revision}`;

/** Keep finished jobs one day (the run row is the source of truth). */
export const IMPORT_ANALYZE_JOB_RETENTION_SECONDS = 24 * 60 * 60;

/** Wait before retrying a job whose store has no free analysis slot. */
export const IMPORT_ANALYZE_SLOT_RETRY_MS = 5_000;

/** Times a job runs again because S3 did not answer; after them the run fails. */
export const IMPORT_ANALYZE_STORAGE_RETRIES = 3;

/** Wait before each of those retries, times its number (20, 40 and 60 s). */
export const IMPORT_ANALYZE_STORAGE_RETRY_MS = 20_000;

/**
 * Longest wait for a free slot before the run fails: two lifetimes of a slot
 * (`analyzeCounterTtlSeconds`), enough for the store's running analyses to end
 * or for a dead worker's slot to expire.
 */
export const IMPORT_ANALYZE_MAX_SLOT_WAIT_MS =
  2 * IMPORT_LIMITS.analyzeCounterTtlSeconds * 1000;

/**
 * Longest wait for the AI estimate (`AiEstimatePort`, u4-04) once the
 * analysis ended in `needs_input/ai_consent`. It runs after the analysis
 * timeout race, so it has its own bound: past it the run is «sin estimado».
 */
export const IMPORT_ANALYZE_ESTIMATE_TIMEOUT_MS = 30_000;

/** Job data: the snapshot of who started the run (never client payload). */
export interface ImportAnalyzeJobData extends ImportJobSnapshot {
  revision: number;
  /** ISO instant the job was enqueued (bounds the wait for a slot). */
  enqueued_at: string;
  /**
   * `after_ai`: the AI lane handed its tables back (stages 4–7 only).
   * Absent = `initial` (jobs enqueued by `ImportRunsService.create`).
   */
  phase?: 'initial' | 'after_ai';
  /** Retries already used because S3 did not answer (`IMPORT_ANALYZE_STORAGE_RETRIES`). */
  storage_retries?: number;
  /** Queued again by the sweep (u5-21): if this one dies too, the run ends `failed`. */
  recovered?: true;
}

export type ImportAnalyzeOutcome =
  | 'analyzed'
  | 'skipped'
  | 'cancelled'
  | 'timed_out'
  | 'failed';
