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
 * BullMQ lock of an AI lane job, renewed by the worker's own lock extender
 * (BullMQ) while the job runs; above one LLM call so a running batch is
 * never seen as stalled.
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
 * Wait before a chained AI job (the same job, `moveToDelayed`) reads again
 * after the 15-minute deadline (`IMPORT_LIMITS.aiJobChainAfterMs`, §3.2,
 * §8.5 «moveToDelayed(0)»): none, it only gives its slot back first.
 */
export const IMPORT_ANALYZE_AI_CHAIN_DELAY_MS = 0;

/**
 * Identity of one acceptance inside the job ids: the instant it was given
 * (`ai_consent.accepted_at`, epoch ms). A re-acceptance in the same pause
 * (spend-cap stop of u4-02: «vuelve a needs_input/ai_consent… tras
 * reaceptar», same revision and `ai_pause_seq`) writes a new `accepted_at`,
 * so it gets a new job instead of colliding with the retained one.
 */
export const importAiConsentKey = (acceptedAt: string): string => {
  const epoch = Date.parse(acceptedAt);
  return Number.isFinite(epoch) ? String(epoch) : acceptedAt.replace(/[^0-9A-Za-z]/g, '');
};

/**
 * One AI job per run, revision, pause (`ai_pause_seq`, §8.5.1) and
 * acceptance (`importAiConsentKey`): a duplicated enqueue of the same
 * acceptance is deduplicated by BullMQ; a new acceptance is a new job.
 */
export const importAnalyzeAiJobId = (
  publicId: string,
  revision: number,
  pauseSeq: number,
  acceptedAt: string,
): string =>
  `analyze-ai-${publicId}-r${revision}-p${pauseSeq}-a${importAiConsentKey(acceptedAt)}`;

/**
 * `import_runs.ai_resume_job_id` of a reading accepted with `ai-read`
 * (u5-21), written in the statement that moves the run to `analyzing`: the
 * sweep then knows that this revision belongs to the AI lane although BullMQ
 * lost its job. Not the job id itself, which does not fit the column (64).
 */
export const importAiAcceptedMark = (revision: number, pauseSeq: number, acceptedAt: string): string =>
  `ai-read-r${revision}-p${pauseSeq}-a${importAiConsentKey(acceptedAt)}`;

/**
 * Fast-lane job that takes the AI lane's tables back (stages 4–7). Distinct
 * from `importAnalyzeJobId` so it is not deduplicated against the first pass,
 * and per acceptance so the hand-back of a re-acceptance is not swallowed by
 * the retained hand-back of the previous one.
 */
export const importAnalyzeAfterAiJobId = (
  publicId: string,
  revision: number,
  pauseSeq: number,
  acceptedAt: string,
): string =>
  `analyze-${publicId}-r${revision}-ai${pauseSeq}-a${importAiConsentKey(acceptedAt)}`;

/** Job data: the snapshot of who started the run (never client payload). */
export interface ImportAnalyzeAiJobData extends ImportJobSnapshot {
  revision: number;
  /** `import_runs.ai_pause_seq` at enqueue time. */
  pause_seq: number;
  /**
   * `ai_consent.accepted_at` at enqueue time: a job of a superseded
   * acceptance (re-accepted meanwhile) is skipped. u4-04/u4-05 write the
   * acceptance BEFORE calling `ImportAiLaneDispatcher.enqueue`.
   */
  accepted_at: string;
  enqueued_at: string;
  /**
   * Deferred resume of an `ai_quota` pause (`resume_at_reset`,
   * `read_at_reset`; u4-05, §8.5.1), job id
   * `importAiResumeJobId(public_id, pause_seq)`. Before reading, the job
   * checks the run and its sources and passes the run to `analyzing` with the
   * barrier on `pause_seq` (`AiPauseService.beginResume`); then the flag is
   * cleared and `revision` / `accepted_at` take the run's current values.
   * `resume_now` passes the barrier in the request, so its job has no flag.
   */
  resume?: 'at_reset';
  /**
   * Reread of pages (u4-06, §7.6): `accepted_at` is the one of its `reread`
   * batches in `import_sources.ai_batches`, not of `ai_consent`, which may
   * not exist and is never touched.
   */
  reread?: true;
}

export type ImportAnalyzeAiOutcome =
  | 'read'
  /** The reader moved the run itself (quota pause, new estimate, chaining). */
  | 'paused'
  | 'skipped'
  /** No registered acceptance on the run: the AI was NOT called (§7.2). */
  | 'no_consent'
  /**
   * A deferred resume that could not read (original deleted, draft expired,
   * nothing pending): the AI was NOT called and the run keeps its pause with
   * `ai_consent.resume_error` (§8.5 d).
   */
  | 'resume_refused'
  | 'cancelled';
