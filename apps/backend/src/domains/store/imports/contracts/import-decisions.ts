/**
 * IMPORT_DECISIONS — the ONE place for the provisional business decisions and
 * the limits of the universal importer. Changing a decision is changing one
 * constant here (and copying the file over its mirrors).
 *
 * Decisions: odd/tasks/importador-universal.md §12.3 (Q1–Q10, provisional,
 * 7-dic, recommended options). Limits: §8 (phase 1 assumptions), §2.1, §6.2, §7.
 *
 * Canonical source. Same pattern as `ai-attachments.ts`: it lives in
 * `libs/shared-types` and is copied BYTE FOR BYTE to the two runtimes, because
 * no executable package is shared between Nest and Angular:
 *
 *   - apps/backend/src/domains/store/imports/contracts/import-decisions.ts
 *   - apps/frontend/src/app/shared/constants/import-decisions.ts
 *
 * `apps/backend/src/domains/store/imports/contracts/imports-contract.spec.ts`
 * fails if any copy drifts. Edit this file, then copy it over both mirrors.
 *
 * Pure data + pure functions: no imports, no runtime dependencies (the format
 * classes and target keys are spelled out as literals on purpose).
 */

const MB = 1024 * 1024;

// ─── Provisional decisions (§12.3) ──────────────────────────────────────────

/**
 * Q1 = B · Only the LLM level (PDF, images, free text) consumes the plan's AI
 * quota. The classifier is paid by Vendix, capped per store per day (default
 * below, overridable in the `import_classifier` application metadata) and by a
 * monthly platform ceiling that alerts; at a cap it degrades to the user.
 */
export const IMPORT_AI_QUOTA_CHARGED_DECIDERS: readonly string[] = ['llm'];
export const IMPORT_CLASSIFIER_DAILY_CALLS_PER_STORE_DEFAULT = 200;

/**
 * Q2 = A · Undo covers everything (creations, updates, stock, entries) for
 * this many days, except records with later movements. Stock and accounting
 * are reverted by a compensating adjustment or entry, never by deleting.
 */
export const UNDO_WINDOW_DAYS = 7;

/**
 * Column of `import_runs` the undo window (and the finished-staging life) is
 * counted from. Until the run has a dedicated `completed_at`, the anchor is
 * its last change (`updated_at`): any later write to the run only extends
 * the window, never shortens it. The undo service and the retention sweep
 * must both use this anchor and `undoWindowCutoff`, so they never disagree.
 */
export const UNDO_WINDOW_ANCHOR = 'updated_at' as const;

/** Runs whose `UNDO_WINDOW_ANCHOR` is at or before this instant are past undo. */
export function undoWindowCutoff(now: Date): Date {
  return new Date(now.getTime() - UNDO_WINDOW_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * Q3 = B · Every plan imports sheets, CSV, JSON and text; PDF, images and AI
 * classification only on plans with AI. Values are format classes.
 */
export const IMPORT_FORMATS_ALL_PLANS: readonly string[] = [
  'sheet',
  'json',
  'text',
];
export const IMPORT_FORMATS_AI_PLANS_ONLY: readonly string[] = ['pdf', 'image'];

/** Q5 = B · The original file is kept (re-downloadable) this many days. */
export const ORIGINAL_FILE_RETENTION_DAYS = 30;

/**
 * Q6 = B · Row cap per import in F1. A single constant, adjusted with the F0
 * measurement; above it the user splits the file (never cut silently).
 */
export const IMPORT_MAX_ROWS = 50_000;

/**
 * Q7 = C · Vex confirms in the chat up to this many rows and only without
 * high-impact decisions; above it (or with stock/accounting) Vex links the
 * Importer with the run open.
 */
export const VEX_CHAT_CONFIRM_MAX_ROWS = 500;

/**
 * Q8 = A · The external classifier receives the headers plus up to this many
 * sample rows, MASKED (documents, emails, phones and person names are replaced
 * by their shape, e.g. [NIT-10], [EMAIL], [TELEFONO], [NOMBRE]).
 */
export const CLASSIFIER_SAMPLE_ROWS = 5;
export const CLASSIFIER_MASK_TOKENS = {
  document: (digits: number): string => `[NIT-${digits}]`,
  email: '[EMAIL]',
  phone: '[TELEFONO]',
  personName: '[NOMBRE]',
} as const;

/**
 * Q9 = B · Accounting arrives in F3, all-or-nothing: an unbalanced entry is
 * never loaded partially. Target keys loaded as a single unit.
 */
export const IMPORT_ALL_OR_NOTHING_TARGETS: readonly string[] = [
  'journal_entries',
];

/**
 * Q10 = B · F1 reads PDF and photos ONLY for these targets (reusing the
 * customer, member-roster and inventory-count scanners); generic PDF/photos
 * arrive in F2. Because the count by photo is in F1, the compensating stock
 * adjustment of §9.2 is in F1 too.
 */
export const IMPORT_F1_DOCUMENT_TARGETS: readonly string[] = [
  'customers',
  'memberships',
  'inventory_adjustments',
];

// ─── Classification thresholds (§2.3; overridable in app metadata) ──────────

export const CLASSIFIER_DEFAULTS = {
  /** At or above: decide alone (low-impact movements only). */
  autoAcceptConfidence: 0.85,
  /** Below: show «no reconocido». */
  unrecognizedBelowConfidence: 0.5,
  callTimeoutMs: 3_000,
  tableTimeoutMs: 10_000,
} as const;

// ─── Limits (§8, §2.1, §7) ──────────────────────────────────────────────────

export const IMPORT_LIMITS = {
  maxFilesPerRun: 10,
  /** Per file, by format class. Classes not listed use `sheet`. */
  maxBytesByFormat: {
    sheet: 25 * MB,
    pdf: 120 * MB,
    image: 15 * MB,
  },
  maxBytesPerRun: 150 * MB,
  /** Above this size the file goes by presigned PUT straight to S3. */
  presignedUploadAboveBytes: 5 * MB,
  maxRowsPerRun: IMPORT_MAX_ROWS,
  maxColumnsPerTable: 200,
  maxSheetsPerWorkbook: 20,
  maxAiPdfPagesPerRun: 50,
  maxAiImagesPerRun: 20,
  acceptedExtensions: [
    'xlsx',
    'xls',
    'ods',
    'csv',
    'tsv',
    'txt',
    'docx',
    'json',
    'xml',
    'ofx',
    'qfx',
    'mt940',
    'pdf',
    'png',
    'jpg',
    'jpeg',
    'webp',
    'heic',
    'zip',
  ] as readonly string[],
  analysisTimeoutMs: 10 * 60 * 1000,
  applyTimeoutMs: 60 * 60 * 1000,
  /** Unconfirmed staging lifetime. */
  unconfirmedStagingTtlHours: 24,
  /** Staging kept after completion (same as the undo window). */
  completedStagingTtlDays: UNDO_WINDOW_DAYS,
  maxConcurrentAnalysesPerStore: 2,
  /** TTL of the per-store analysis counter (safety net if a worker dies). */
  analyzeCounterTtlSeconds: 15 * 60,
  analyzeQueueConcurrency: 3,
  maxConcurrentAppliesPerStore: 1,
  maxNewRunsPerHourPerStore: 20,
  /** Server-side page of the editable staging table. */
  stagingPageSize: 200,
  /** Rows per apply page in the load job. */
  applyPageSize: 100,
  /** Presigned GET to re-download the original from the history. */
  originalDownloadUrlTtlSeconds: 5 * 60,
} as const;

// ─── Legacy importer flags (Q4 = B, §11.3) ──────────────────────────────────

/**
 * Q4 = B · One cycle of coexistence: per-store flag `imports.legacy_<type>`
 * (the button opens the gateway, the old importer stays hidden and support can
 * re-enable it per store); it is deleted in the following phase. Single
 * registry of every flag key; `flagPhase` is the phase that introduces it.
 */
export interface ImportLegacyFlag {
  type: string;
  key: `imports.legacy_${string}`;
  /** Inventory id (odd/tasks/importador-universal-inventario.md). */
  inventory: string;
  flagPhase: 'F1' | 'F2' | 'F3';
}

export const importLegacyFlagKey = (type: string): `imports.legacy_${string}` =>
  `imports.legacy_${type}`;

const legacyFlag = (
  type: string,
  inventory: string,
  flagPhase: ImportLegacyFlag['flagPhase'],
): ImportLegacyFlag => ({
  type,
  key: importLegacyFlagKey(type),
  inventory,
  flagPhase,
});

export const IMPORT_LEGACY_FLAGS: readonly ImportLegacyFlag[] = [
  legacyFlag('products', 'D1', 'F1'),
  legacyFlag('customers', 'D3', 'F1'),
  legacyFlag('employees', 'D4', 'F1'),
  legacyFlag('inventory_adjustments', 'D5', 'F1'),
  legacyFlag('customers_ai', 'E1', 'F1'),
  legacyFlag('memberships_scan', 'E2', 'F1'),
  legacyFlag('inventory_count_scan', 'E3', 'F1'),
  legacyFlag('vex_bulk_import', 'A', 'F1'),
  legacyFlag('product_images', 'D2', 'F2'),
  legacyFlag('serial_numbers', 'D8', 'F2'),
  legacyFlag('pop', 'D9', 'F2'),
  legacyFlag('dispatch_notes', 'D10', 'F2'),
  legacyFlag('organization_inventory_adjustments', 'D6', 'F3'),
  legacyFlag('bank_statements', 'D7', 'F3'),
];
