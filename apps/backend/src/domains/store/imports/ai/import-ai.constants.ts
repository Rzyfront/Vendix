import {
  BATCH_CLASSIFIER_DEFAULTS,
  ClassifierProfile,
} from '../../../../ai-engine/classifier/classifier-client.service';
import type { AIFeatureKey } from '../../subscriptions/types/access.types';

/**
 * AI pieces of the universal importer (plan §2.3, §6.2, §12.3 Q1/Q3).
 *
 * The seed rows live in `prisma/seeds/import-ai.application.ts` and repeat
 * these values as literals (seeds cannot import `src/`);
 * `import-ai.application.spec.ts` fails when they drift.
 */

/** `ai_engine_applications.key` of the K level (typed-choice classifier). */
export const IMPORT_CLASSIFIER_APP_KEY = 'import_classifier';

/**
 * Generic L level: PDF, images and free text → raw tables (F2, f2-01).
 * Category `async_queue`, like every scanner (plan §6.2).
 */
export const IMPORT_DOCUMENT_EXTRACT_APP_KEY = 'import_document_extract';

/**
 * Every engine application the importer extracts with. All of them are
 * `async_queue` (1 plan unit per run `requestId`, real tokens to the pool).
 * F1 reuses the E1–E3 scanners (Q10 = B); the generic one arrives in F2.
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
 * Q1 = B · Monthly platform ceiling of classifier calls (all stores) and the
 * share of it that raises the alert. Provisional; overridable in the
 * `import_classifier` metadata (`monthly_calls_global`, `global_alert_ratio`).
 * The per-store daily default lives in `import-decisions.ts`
 * (`IMPORT_CLASSIFIER_DAILY_CALLS_PER_STORE_DEFAULT`).
 */
export const IMPORT_CLASSIFIER_GLOBAL_MONTHLY_CALLS_DEFAULT = 100_000;
export const IMPORT_CLASSIFIER_GLOBAL_ALERT_RATIO_DEFAULT = 0.8;

/** `metadata` keys of `import_classifier` read by the quota service. */
export const IMPORT_CLASSIFIER_QUOTA_METADATA = {
  dailyPerStore: 'daily_calls_per_store',
  monthlyGlobal: 'monthly_calls_global',
  alertRatio: 'global_alert_ratio',
} as const;

/**
 * Q3 = B · The subscription feature that means «plan with AI» for the
 * importer: `text_generation`, the legacy key of the platform capability
 * `module_ai` («IA en los módulos: textos, extracción de documentos…»).
 * Not `async_queue`: every new plan gets it as engine configuration
 * (`AI_ENGINE_PLAN_DEFAULTS`), so it does not tell plans apart.
 */
export const IMPORT_AI_PLAN_FEATURE: AIFeatureKey = 'text_generation';
