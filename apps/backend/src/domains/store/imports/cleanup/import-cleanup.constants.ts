import type { ImportRunStatus, NeedsInputReason } from '../contracts/imports-contract';

/**
 * Retention sweep of the universal importer (ODD importador-universal T0.6,
 * S12, §7 «Vida y borrado»). The business windows live in
 * `contracts/import-decisions.ts` (`IMPORT_LIMITS.unconfirmedStagingTtlHours`,
 * `IMPORT_LIMITS.completedStagingTtlDays`, `UNDO_WINDOW_DAYS`,
 * `IMPORT_ORIGINAL_MAX_AGE_HOURS`); this file only holds the technical knobs
 * of the sweep and the legacy temp prefixes it cleans.
 */

/**
 * Runs never confirmed that still wait for the user. Past the unconfirmed
 * staging life they become `expired` (their staging is about to go, so they
 * can no longer be confirmed).
 */
export const IMPORT_CLEANUP_EXPIRABLE_STATUSES: readonly ImportRunStatus[] = [
  'uploaded',
  'analyzing',
  'needs_input',
  'ready',
];

/**
 * `needs_input` reasons the sweep never expires: `approval` comes from the
 * load (pages may be applied) and the load reconciler (u2-07) owns its end —
 * `partial` with «Deshacer» for a continuation, `expired` only when nothing
 * was applied, always through the guard of u0-03 and its hooks.
 */
export const IMPORT_CLEANUP_RECONCILED_NEEDS_INPUT_REASONS: readonly NeedsInputReason[] = ['approval'];

/**
 * Runs the user cancelled before loading: their staging goes once the
 * unconfirmed life (counted from `created_at`) is over. An `expired` run
 * loses its staging on the next sweep (it can no longer be confirmed).
 */
export const IMPORT_CLEANUP_CANCELLED_STATUSES: readonly ImportRunStatus[] = [
  'cancelled',
];

/**
 * Runs that went through a load: their staging is kept for the undo window
 * after `UNDO_WINDOW_ANCHOR` of the run and then goes. `applying` and
 * `reverting` are never touched.
 */
export const IMPORT_CLEANUP_FINISHED_STATUSES: readonly ImportRunStatus[] = [
  'completed',
  'partial',
  'failed',
  'reverted',
];

/** Runs whose undo data (`before`, `receipt`) is never cleared while in them. */
export const IMPORT_CLEANUP_BUSY_STATUSES: readonly ImportRunStatus[] = [
  'applying',
  'reverting',
];

/**
 * Legacy temp prefixes written by the pre-gateway importers and scanners
 * with no deletion of their own (§1 «Lo que ya existe»). Every object under
 * them is transient: the job that reads it runs within the hour.
 */
export const LEGACY_TEMP_PREFIXES: readonly string[] = [
  'ai-scans/',
  'tmp/bulk-employees/',
  'tmp/bulk-products/',
  'tmp/bulk-adjustments/',
  'tmp/bulk-images/',
  'tmp/bulk-customers/',
];

/**
 * Age after which a legacy temp object is deleted. Their sessions live 1 h in
 * Redis and their jobs 1 h; 7 days leaves room for a manual retry or an
 * investigation without keeping them forever.
 */
export const LEGACY_TEMP_RETENTION_DAYS = 7;

/** Runs handled per sweep for each staging rule. */
export const IMPORT_CLEANUP_RUN_BATCH = 50;
/** Staging rows deleted per statement (a run holds up to 50.000). */
export const IMPORT_CLEANUP_STAGING_CHUNK = 5_000;
/** Staging chunks per sweep (bounds one tick; the next tick continues). */
export const IMPORT_CLEANUP_STAGING_MAX_CHUNKS = 100;
/** Sources (original files) handled per sweep (≤ 1000: one DeleteObjects). */
export const IMPORT_CLEANUP_SOURCE_BATCH = 500;
/** Run items whose undo data is cleared per statement. */
export const IMPORT_CLEANUP_ITEM_CHUNK = 5_000;
/** Item chunks per sweep (bounds one tick; the next tick continues). */
export const IMPORT_CLEANUP_ITEM_MAX_CHUNKS = 20;
/** Listing pages (1000 objects each) read per legacy prefix per sweep. */
export const LEGACY_TEMP_MAX_PAGES_PER_PREFIX = 20;
