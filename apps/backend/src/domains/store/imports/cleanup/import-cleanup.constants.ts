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
/** Sources (original files) read per sweep to find the runs whose files go. */
export const IMPORT_CLEANUP_SOURCE_BATCH = 500;
/** Run items whose undo data is cleared per statement. */
export const IMPORT_CLEANUP_ITEM_CHUNK = 5_000;
/** Item chunks per sweep (bounds one tick; the next tick continues). */
export const IMPORT_CLEANUP_ITEM_MAX_CHUNKS = 20;
/** Listing pages (1000 objects each) read per legacy prefix per sweep. */
export const LEGACY_TEMP_MAX_PAGES_PER_PREFIX = 20;

// ─── Original file deletion (D5, §11.3, u2-06) ──────────────────────────────

/** `import_sources.storage_status` (§11.3). */
export type ImportSourceStorageStatus =
  | 'pending_upload'
  | 'stored'
  | 'delete_pending'
  | 'deleted'
  | 'delete_failed';

/** `import_sources.delete_reason` (§11.3). */
export type ImportSourceDeleteReason =
  | 'load_finished'
  | 'cancelled'
  | 'expired'
  | 'analysis_failed'
  | 'max_age'
  | 'lifecycle_rule';

/**
 * `delete_reason` of a source whose stored key pointed outside the prefixes
 * of the runs being deleted (an anomaly): its object is NOT deleted by the
 * importer — it may belong to a live run — the row keeps `s3_key` and the
 * 4-day S3 lifecycle rule removes the object. Never claimed again.
 */
export const IMPORT_SOURCE_LIFECYCLE_REASON: ImportSourceDeleteReason = 'lifecycle_rule';

/**
 * `import_sources.chat_attachment_kept`: what happened to the Vex chat
 * attachment a source was copied from (SP22). The plan names `NULL` and
 * `'linked'`; u2-06 adds `'deleted'` and `'missing'` so the sweep is
 * idempotent (the column has no CHECK). Readers (u2-11, the chat of u5-11):
 *
 * - `null`: not decided — the run has not left `applying`, or it ended
 *   without a load (cancelled, expired, analysis failed): the chat
 *   attachment STAYS. Never paint «Archivo eliminado tras importar» for it.
 * - `'deleted'`: the attachment row is gone («Archivo eliminado tras importar (#N)»).
 * - `'linked'`: kept because it is saved into a record; the attachment row
 *   still exists, so its `linked_entity_type` gives «El archivo se conserva
 *   porque está guardado en <registro>» (`importChatAttachmentKeptText`).
 * - `'missing'`: the attachment was already gone (or `origin_ref` broken).
 */
export type ImportChatAttachmentFate = 'deleted' | 'linked' | 'missing';

/**
 * Statuses of a run that already left the load (`applying`) towards an end:
 * its original goes and, if it came from Vex, the chat attachment too
 * (SP22). `reverting`/`reverted`/`partially_reverted` only come after one of
 * them, so they count as «salió de applying». `failed` counts only for a
 * load failure (`failure_code = 'apply_nothing_applied'`).
 */
export const IMPORT_SOURCE_LOAD_EXIT_STATUSES: readonly ImportRunStatus[] = [
  'completed',
  'partial',
  'reverting',
  'reverted',
  'partially_reverted',
];

/** Statuses that end a run before any load: the copy goes, the chat attachment stays. */
export const IMPORT_SOURCE_DRAFT_END_STATUSES: readonly ImportRunStatus[] = [
  'cancelled',
  'expired',
];

/** `import_runs.failure_code` of a load that applied nothing (the rest are analysis failures). */
export const IMPORT_LOAD_FAILURE_CODE = 'apply_nothing_applied';

/** `import_sources.origin_ref` of a source copied from a Vex chat attachment. */
export const IMPORT_VEX_ATTACHMENT_ORIGIN_PREFIX = 'vex_attachment:';

/**
 * A `delete_pending` source younger than this belongs to the job that is
 * deleting it right now (the post-move hook); the sweep only takes it after.
 */
export const IMPORT_SOURCE_PENDING_GRACE_MINUTES = 10;

/**
 * Backoff of a failed delete, in hours, by `delete_attempts` (1 → 1 h,
 * 2 → 2 h, 3 → 4 h, 4 → 8 h, 5+ → 12 h). The 72 h cap and the S3 lifecycle
 * rule (4 days) stay as the net.
 */
export const IMPORT_SOURCE_DELETE_BACKOFF_HOURS: readonly number[] = [1, 2, 4, 8, 12];

/** Sources that still hold a file the disposal may claim (`delete_pending` next). */
export const IMPORT_SOURCE_CLAIMABLE_STATUSES: readonly ImportSourceStorageStatus[] = [
  'pending_upload',
  'stored',
  'delete_failed',
];

/** Backoff, in hours, after `attempts` failed deletes (0 counts as the first). */
export function importSourceDeleteBackoffHours(attempts: number): number {
  const backoff = IMPORT_SOURCE_DELETE_BACKOFF_HOURS;
  return backoff[Math.min(Math.max(attempts, 1), backoff.length) - 1];
}

/**
 * `import_sources.chat_attachment_s3_keys` (§10.2): the S3 keys of a deleted
 * chat attachment still to purge, with their OWN retry counter. The
 * original's `delete_attempts` / `updated_at` never count these failures, so
 * neither backoff nor alert of one moves the other (§11.3 point 4).
 */
export interface ImportChatAttachmentKeys {
  keys: string[];
  /** Failed purges of these keys. */
  attempts: number;
  /**
   * ISO time of the last failed purge the sweep made; `null` = the row's
   * `updated_at` (the write that saved the keys, or the first failed purge
   * right after the attachment's commit).
   */
  failed_at: string | null;
}

/** JSON value of `chat_attachment_s3_keys`. */
export function importChatAttachmentKeysValue(
  keys: readonly string[],
  attempts = 0,
  failedAt: Date | null = null,
): { keys: string[]; attempts: number; failed_at: string | null } {
  return { keys: [...keys], attempts, failed_at: failedAt ? failedAt.toISOString() : null };
}

/**
 * Reads `chat_attachment_s3_keys` (also the bare array an earlier build of
 * this unit wrote: zero attempts). `null` = nothing to purge.
 */
export function parseImportChatAttachmentKeys(value: unknown): ImportChatAttachmentKeys | null {
  const strings = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((k): k is string => typeof k === 'string' && k.length > 0) : [];
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) return { keys: strings(value), attempts: 0, failed_at: null };
  if (typeof value !== 'object') return null;
  const obj = value as Record<string, unknown>;
  const attempts = Number(obj.attempts);
  const failedAt = typeof obj.failed_at === 'string' && !Number.isNaN(Date.parse(obj.failed_at))
    ? obj.failed_at
    : null;
  return {
    keys: strings(obj.keys),
    attempts: Number.isSafeInteger(attempts) && attempts > 0 ? attempts : 0,
    failed_at: failedAt,
  };
}

/** Failed attempts that raise one platform alert (§11.3 point 4). */
export const IMPORT_SOURCE_DELETE_ALERT_ATTEMPTS = 5;

/** Runs whose files are deleted per sweep (each one lists and deletes its prefix). */
export const IMPORT_SOURCE_DISPOSAL_RUN_BATCH = 50;

/** Listing pages (1000 versions each) read per prefix in one deletion. */
export const IMPORT_S3_PURGE_MAX_PAGES = 20;

/**
 * Version deletes in flight at once while purging a prefix: a PDF with
 * thousands of `pages/` must not cost thousands of sequential round trips.
 */
export const IMPORT_S3_PURGE_CONCURRENCY = 10;

// ─── Kept originals (D21, §18.2, u6-01) ─────────────────────────────────────

/** Sources read per sweep to find copies of runs that ended without loading. */
export const IMPORT_ARCHIVE_RELEASE_BATCH = 200;

/**
 * An unverified copy (`archive_key` without `archived_at`) of a run that
 * ended less than this ago may still be being written by its confirmation.
 */
export const IMPORT_ARCHIVE_UNVERIFIED_GRACE_MINUTES = 15;

/** Hours after the end of the run from which a failed release alerts (hourly retries before). */
export const IMPORT_ARCHIVE_RELEASE_ALERT_HOURS = 5;

/**
 * Hours after the end of a load whose chat attachment is still undecided
 * (every decision failed) that raise the `chat_decision` alert on each
 * failure. Read from the run, so a restart of the worker (which resets the
 * in-memory counter) never silences it; open alerts are grouped, not repeated.
 */
export const IMPORT_CHAT_DECISION_ALERT_HOURS = 24;

/**
 * Label of a source whose file is gone (`storage_status = 'deleted'`, §14).
 * The run view exposes the status; the screen of O5 (u5-*) paints this text.
 */
export const IMPORT_SOURCE_ORIGINAL_DELETED_TEXT = 'Archivo original eliminado';

/** Spanish name of each record a chat attachment can be saved into (`ATTACHABLE_ENTITY_TYPES`). */
export const IMPORT_LINKED_RECORD_LABELS: Readonly<Record<string, string>> = {
  customer: 'un cliente',
  order: 'un pedido',
  purchase_order: 'una orden de compra',
  supplier: 'un proveedor',
  expense: 'un gasto',
  product: 'un producto',
  stored_file: 'los documentos de un registro',
  // `linkTo` from the API bridge writes the catalog domain (route segment).
  customers: 'un cliente',
  orders: 'un pedido',
  purchase_orders: 'una orden de compra',
  'purchase-orders': 'una orden de compra',
  suppliers: 'un proveedor',
  expenses: 'un gasto',
  products: 'un producto',
};

/** «El archivo se conserva porque está guardado en <registro>» (SP22). */
export function importChatAttachmentKeptText(linkedEntityType: string | null | undefined): string {
  const record =
    (linkedEntityType && IMPORT_LINKED_RECORD_LABELS[linkedEntityType]) || 'un registro';
  return `El archivo se conserva porque está guardado en ${record}`;
}

/** «Archivo eliminado tras importar (#N)» (§10.2). */
export function importChatAttachmentDeletedText(runNumber: number): string {
  return `Archivo eliminado tras importar (#${runNumber})`;
}
