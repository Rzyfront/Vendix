import {
  BATCH_CLASSIFIER_DEFAULTS,
  ClassifierProfile,
} from '../../../../ai-engine/classifier/classifier-client.service';

/**
 * AI pieces of the universal importer (plan §2.3, §6.2, §8 · D1/D3/D14).
 *
 * The seed rows live in `prisma/seeds/import-ai.application.ts` and repeat
 * these values as literals (seeds cannot import `src/`);
 * `import-ai.application.spec.ts` fails when they drift.
 */

/** `ai_engine_applications.key` of the K level (typed-choice classifier). */
export const IMPORT_CLASSIFIER_APP_KEY = 'import_classifier';

/**
 * Generic L level: PDF, images and free text → raw tables (u4-02).
 * Category `async_queue`, but called with `planGate: 'state_only'` (it is in
 * `IMPORT_STATE_ONLY_APPS`): subscription state + store pool, never the plan
 * feature gate nor `async_queue` units (plan §8.2, D3).
 */
export const IMPORT_DOCUMENT_EXTRACT_APP_KEY = 'import_document_extract';

/**
 * Every engine application the importer extracts with. All of them are
 * `async_queue` with the real tokens of every call charged to the store pool
 * (D1). Only the importer's own apps (`IMPORT_STATE_ONLY_APPS`) skip the
 * plan feature gate and its units (D3); the scanners keep their gate.
 */
export const IMPORT_EXTRACTION_APP_KEYS: readonly string[] = [
  'customer_import_ocr',
  'member_roster_ocr',
  'inventory_count_ocr',
  IMPORT_DOCUMENT_EXTRACT_APP_KEY,
];

/** Client profile of `import_classifier`: batch timeouts read from `metadata`. */
export const IMPORT_CLASSIFIER_PROFILE: ClassifierProfile = {
  appKey: IMPORT_CLASSIFIER_APP_KEY,
  errorCodePrefix: 'IMPORT_CLASSIFIER',
  ...BATCH_CLASSIFIER_DEFAULTS,
};

/**
 * Monthly platform ceiling of classifier calls (all stores) and the share of
 * it that raises the alert. It only ALERTS, it never cuts (D1/D3): every
 * call is charged to the store pool. Overridable in the `import_classifier`
 * metadata (`monthly_calls_global`, `global_alert_ratio`). There is no
 * per-store daily cap.
 */
export const IMPORT_CLASSIFIER_GLOBAL_MONTHLY_CALLS_DEFAULT = 100_000;
export const IMPORT_CLASSIFIER_GLOBAL_ALERT_RATIO_DEFAULT = 0.8;

/** `metadata` keys of `import_classifier` read by the quota service. */
export const IMPORT_CLASSIFIER_QUOTA_METADATA = {
  monthlyGlobal: 'monthly_calls_global',
  alertRatio: 'global_alert_ratio',
} as const;

/**
 * D1 · Estimate of a classifier call whose provider did not report usage:
 * `⌈characters / 4⌉ + 50` tokens per request, marked `estimated: true`
 * (plan §8.2).
 */
export const IMPORT_CLASSIFIER_ESTIMATE_OVERHEAD_TOKENS = 50;
