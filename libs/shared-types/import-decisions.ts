/**
 * IMPORT_DECISIONS — Rafael's real decisions (D1–D20, Q23/Q24/Q26) and the
 * limits of the universal importer. Changing a decision is changing one
 * constant here (and copying the file over its mirrors).
 *
 * Plan: odd/tasks/importador-universal.md (ODD v2) — D1–D20, §4.4 (draft
 * life and retention), §8 (AI against the store quota), §9 (undo), §12
 * (limits, single source `IMPORT_LIMITS`), §13.4 (retries). They replace the
 * provisional «recommended» answers Q1–Q10 of F0: there is no daily
 * classifier cap, no plan gate on formats, no 30-day original, no legacy
 * flags and no F1-only document targets.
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
 * Pure data + pure functions: no imports, no runtime dependencies (format
 * classes, deciders and target keys are spelled out as literals on purpose;
 * the contract spec pins them against `imports-contract.ts`).
 */

const MB = 1024 * 1024;
const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

const toTime = (value: Date | string): number =>
  value instanceof Date ? value.getTime() : new Date(value).getTime();

// ─── D1 · All the AI of the importer is charged to the store quota ──────────

/**
 * D1 · Both AI levels (the classifier K and the reader L) are charged to the
 * AI pool of the store. The only limit of a store is its quota (D1, D3): there
 * is no daily cap of classifier calls per store.
 */
export const IMPORT_AI_QUOTA_CHARGED_DECIDERS = ['classifier', 'llm'] as const;

/**
 * D3 · Closed list of AI apps that may call the engine with
 * `planGate: 'state_only'` (subscription state + pool, never the plan feature
 * gate nor `async_queue` units). Any other app keeps the full gate (§8.2).
 */
export const IMPORT_STATE_ONLY_APPS = [
  'import_classifier',
  'import_document_extract',
] as const;

export type ImportStateOnlyApp = (typeof IMPORT_STATE_ONLY_APPS)[number];

// ─── D3 · One capability level for every plan ───────────────────────────────

/**
 * D3 · Every plan imports every format class with every capability; the AI
 * cost is bounded only by the quota. Values are the format classes of
 * `IMPORT_FORMAT_CLASSES` (pinned by the contract spec).
 */
export const IMPORT_FORMATS_ALL_PLANS: readonly string[] = [
  'sheet',
  'pdf',
  'image',
  'json',
  'text',
  'xml',
  'zip',
  'bank',
];

// ─── D2 · Undo everything for 7 days ────────────────────────────────────────

/**
 * D2 · Undo covers everything (creations, updates, stock, entries) for this
 * many days, except records with later movements. Stock and accounting are
 * reverted by a compensating adjustment or entry, never by deleting.
 */
export const UNDO_WINDOW_DAYS = 7;

/**
 * The undo window (and the life of a `partial`) is counted from
 * `import_runs.completed_at`: the FIRST time the run leaves `applying` towards
 * `completed` or `partial`. It is fixed once and never moves (§4.6, §13.2).
 */
export const UNDO_WINDOW_ANCHOR = 'completed_at' as const;

/** `undo_until = completed_at + 7 days`, written in the same transaction. */
export function importUndoUntil(completedAt: Date | string): Date {
  return new Date(toTime(completedAt) + UNDO_WINDOW_DAYS * DAY_MS);
}

/** Runs whose anchor is at or before this instant are past undo. */
export function undoWindowCutoff(now: Date): Date {
  return new Date(now.getTime() - UNDO_WINDOW_DAYS * DAY_MS);
}

/** `now < undo_until` (validated when the undo is enqueued, §13.2). */
export function importUndoWindowOpen(
  undoUntil: Date | string | null | undefined,
  now: Date,
): boolean {
  if (undoUntil === null || undoUntil === undefined) return false;
  return now.getTime() < toTime(undoUntil);
}

/** «Continuar» a `partial` is accepted until `undo_until − 1 h` (§13.2). */
export const IMPORT_CONTINUE_MARGIN_MS = HOUR_MS;

/** `ImportRunView.can_continue_until`. */
export function importCanContinueUntil(
  undoUntil: Date | string | null | undefined,
): Date | null {
  if (undoUntil === null || undoUntil === undefined) return null;
  return new Date(toTime(undoUntil) - IMPORT_CONTINUE_MARGIN_MS);
}

// ─── D5 · The original file is deleted when the load ends ───────────────────

/**
 * D5 · The original (and its derived pages) is deleted when the load leaves
 * `applying`, when the run is cancelled, expires or its analysis fails, and
 * never lives longer than this many hours after the upload in any status
 * (§4.4, §11.3). There is no re-download of the original.
 */
export const IMPORT_ORIGINAL_MAX_AGE_HOURS = 72;

// ─── Draft life: 24 h, one manual extension, hard cap 72 h (§4.4, §8.5) ─────

/** An unconfirmed draft lives this long after its last edit. */
export const IMPORT_DRAFT_TTL_HOURS = 24;
/** «Guardar 2 días más»: the one manual extension. */
export const IMPORT_DRAFT_MANUAL_EXTENSION_HOURS = 48;
/** No extension (manual or automatic) goes past `created_at + 72 h`. */
export const IMPORT_DRAFT_MAX_AGE_HOURS = 72;
/** Automatic `ai_quota` extension: `expires_at = min(resets_at + 2 h, cap)`. */
export const IMPORT_AI_RESET_EXTENSION_HOURS = 2;
/** `resume_at_reset` / `read_at_reset` only if `resets_at + 30 min < cap`. */
export const IMPORT_AI_RESET_MARGIN_MINUTES = 30;

/** The one absolute cap of a draft: `created_at + 72 h`. */
export function importDraftHardCap(createdAt: Date | string): Date {
  return new Date(toTime(createdAt) + IMPORT_DRAFT_MAX_AGE_HOURS * HOUR_MS);
}

const capped = (candidate: number, createdAt: Date | string): Date =>
  new Date(Math.min(candidate, importDraftHardCap(createdAt).getTime()));

/** `expires_at` after an edit: 24 h from the edit, never past the cap. */
export function importDraftExpiresAfterEdit(
  editedAt: Date,
  createdAt: Date | string,
): Date {
  return capped(editedAt.getTime() + IMPORT_DRAFT_TTL_HOURS * HOUR_MS, createdAt);
}

export interface ImportDraftLife {
  created_at: Date | string;
  expires_at: Date | string;
  /** The manual extension was already used (the automatic one never counts). */
  manual_extension_used: boolean;
}

/**
 * `ImportRunView.can_extend`: the manual extension is still unused and there
 * is room before the cap. An automatic `ai_quota` extension does not consume
 * it (§8.5).
 */
export function importRunCanExtend(life: ImportDraftLife): boolean {
  return (
    !life.manual_extension_used &&
    toTime(life.expires_at) < importDraftHardCap(life.created_at).getTime()
  );
}

/**
 * The manual extension («Guardar 2 días más»): `null` when it is not allowed
 * (already used or no room left); otherwise the new `expires_at`, capped.
 */
export function importManualExtension(
  life: ImportDraftLife,
  now: Date,
): Date | null {
  if (!importRunCanExtend(life)) return null;
  const from = Math.max(toTime(life.expires_at), now.getTime());
  return capped(from + IMPORT_DRAFT_MANUAL_EXTENSION_HOURS * HOUR_MS, life.created_at);
}

/** `resets_at + 30 min < created_at + 72 h` (§8.4, §8.5). */
export function importAiResetFitsDraft(
  createdAt: Date | string,
  resetsAt: Date | string,
): boolean {
  return (
    toTime(resetsAt) + IMPORT_AI_RESET_MARGIN_MINUTES * MINUTE_MS <
    importDraftHardCap(createdAt).getTime()
  );
}

/**
 * Automatic extension of an `ai_quota` pause: when `resets_at` falls after
 * `expires_at`, `expires_at = min(resets_at + 2 h, created_at + 72 h)`. It
 * never shortens the draft and does not consume the manual extension.
 */
export function importAiQuotaExtension(
  life: Pick<ImportDraftLife, 'created_at' | 'expires_at'>,
  resetsAt: Date | string,
): Date {
  const current = toTime(life.expires_at);
  if (toTime(resetsAt) <= current) return new Date(current);
  const extended = capped(
    toTime(resetsAt) + IMPORT_AI_RESET_EXTENSION_HOURS * HOUR_MS,
    life.created_at,
  );
  return new Date(Math.max(current, extended.getTime()));
}

// ─── D6 · 50.000 rows, ready to grow ────────────────────────────────────────

/** D6 · Row cap per import run (all its tables, PDF and photos included). */
export const IMPORT_MAX_ROWS = 50_000;
/** «Dividir en 2 importaciones» (§12.1): at most two sibling runs. */
export const IMPORT_SPLIT_MAX_PARTS = 2;
/** Rows of a file that can still be split: `IMPORT_SPLIT_MAX_PARTS × IMPORT_MAX_ROWS`. */
export const IMPORT_SPLIT_MAX_ROWS = IMPORT_SPLIT_MAX_PARTS * IMPORT_MAX_ROWS;

/**
 * D21, §18.2 · Caps of what is only kept to be consulted, apart from the ones
 * of what loads into modules (calibrated by u6-12: MEDICION-CARGA.md).
 */
export const IMPORT_ARCHIVE_MAX_ROWS = 1_000_000;
/** A text (CSV): it goes by as it arrives, so its size costs no memory. */
export const IMPORT_ARCHIVE_MAX_BYTES = 500 * MB;
/** An Excel is held compressed while it is read by parts. */
export const IMPORT_ARCHIVE_MAX_WORKBOOK_BYTES = 200 * MB;
/** XML of an Excel read by parts, and of its shared texts: the only part held whole. */
export const IMPORT_ARCHIVE_MAX_UNCOMPRESSED_BYTES = 4_096 * MB;
export const IMPORT_ARCHIVE_MAX_STRINGS_BYTES = 256 * MB;

/**
 * §18.2 · Imports a file of entries may be shared out in, by year and month
 * (u6-12). «Dividir en 2» keeps its own cap (`IMPORT_SPLIT_MAX_PARTS`).
 */
export const IMPORT_PERIOD_MAX_PARTS = 120;

// ─── D21 · What each delivery switches on (§16.1, §18.4) ────────────────────

/** Delivery phases of the importer (§16.1). */
export type ImportScopePhase = 'B1' | 'O2' | 'O3' | 'O4' | 'O5' | 'O6';

/**
 * What a person may do with a row that already exists in the store (§18.4.1,
 * §18.4.3). B1 only left it as it is; O2 offers the four.
 */
export const IMPORT_EXISTING_CHOICES = [
  'keep',
  'update',
  'replace',
  'create_separate',
] as const;

export type ImportExistingChoice = (typeof IMPORT_EXISTING_CHOICES)[number];

export interface ImportEnabledScope {
  /** File extensions read today. Pasted text is a `.txt`. */
  formats: readonly string[];
  /**
   * Rows to LOAD per run: counted after classifying and only over the tables
   * that load. The reading cap is another one (`IMPORT_MAX_ROWS`).
   */
  max_rows: number;
  /** Targets whose module shows the «Importar» button. */
  launch_targets: readonly string[];
  existing_choices: readonly ImportExistingChoice[];
  /** K · the external classifier. */
  classifier: boolean;
  /** Text without columns, read by L. */
  free_text: boolean;
  undo: boolean;
  /**
   * Files over the reading cap: kept whole to be consulted, or entries shared
   * out by year and month (§18.2, u6-12). Switched on with O6.
   *
   * Not before these are measured in staging, on the machine of production
   * (`apps/backend/scripts/imports-e2e/b1/MEDICION-CARGA.md`):
   * - two big files at once, one of them a workbook near its cap: memory of
   *   the worker, and how long a small import of another store waits;
   * - a workbook near 200 MB alone: the same two figures;
   * - a book of 1.000.000 entry lines shared out by periods: memory and time;
   * - the big cases of `archive/import-archive-large.postgres.spec.ts`, which
   *   do not run in CI (`IMPORTS_LARGE_MEASURE`, `IMPORTS_LARGE_CASES`).
   */
  large_files: boolean;
  /**
   * Report that compares an import with the previous system (§18.2, u6-13).
   * Switched on with O6. What it compares is kept by every load, also while it
   * is off: nobody could work it out later.
   */
  reconciliation: boolean;
}

/**
 * The ONE gate of the importer. The server applies it on every entry and the
 * screen only reads it. The other half is `IMPORT_DEFERRED_KINDS`
 * (imports-contract.ts): a target is on when it is not in that list. Each
 * phase changes it with one line (table of §16.1); there are no flags per
 * store. Values of O2.
 */
export const IMPORT_ENABLED_SCOPE: ImportEnabledScope = {
  formats: ['xlsx', 'xls', 'csv', 'tsv', 'txt'],
  max_rows: 10_000,
  launch_targets: ['products', 'customers', 'inventory_adjustments'],
  existing_choices: IMPORT_EXISTING_CHOICES,
  classifier: false,
  free_text: false,
  undo: true,
  large_files: false,
  reconciliation: false,
};

/**
 * Movements that change a record the store already has. They need a choice
 * other than `keep` in `existing_choices`; the rest only create.
 */
export const IMPORT_EXISTING_MOVEMENTS: readonly string[] = [
  'update',
  'upsert',
  'price_update',
  'stock_count',
  'stock_adjustment',
];

/** `true` when the scope lets a table load with this movement. */
export function importMovementEnabled(
  movement: string,
  scope: Pick<ImportEnabledScope, 'existing_choices'> = IMPORT_ENABLED_SCOPE,
): boolean {
  return (
    !IMPORT_EXISTING_MOVEMENTS.includes(movement) ||
    scope.existing_choices.some((choice) => choice !== 'keep')
  );
}

/** Lower-case extension of a file name, without the dot; `''` without one. */
export function importFileExtension(name: string): string {
  const at = name.lastIndexOf('.');
  return at < 0 ? '' : name.slice(at + 1).trim().toLowerCase();
}

/** `true` when the scope reads files with this extension. */
export function importFormatEnabled(
  extension: string,
  scope: Pick<ImportEnabledScope, 'formats'> = IMPORT_ENABLED_SCOPE,
): boolean {
  return scope.formats.includes(extension.toLowerCase());
}

const FORMAT_NAMES: Readonly<Record<string, string>> = {
  xlsx: 'archivos de Excel',
  xls: 'archivos de Excel',
  csv: 'archivos CSV',
  tsv: 'archivos TSV',
  txt: 'archivos de texto',
  ods: 'hojas de OpenDocument',
  docx: 'documentos de Word',
  json: 'archivos JSON',
  xml: 'archivos XML',
  ofx: 'extractos bancarios',
  qfx: 'extractos bancarios',
  mt940: 'extractos bancarios',
  pdf: 'PDF',
  png: 'fotos',
  jpg: 'fotos',
  jpeg: 'fotos',
  webp: 'fotos',
  heic: 'fotos',
  zip: 'archivos ZIP',
};

/** «Todavía no leemos PDF. Expórtalo a Excel o CSV y súbelo» (§14.9). */
export function importFormatOffMessage(extension: string): string {
  const name = FORMAT_NAMES[extension.toLowerCase()] ?? 'este tipo de archivo';
  return `Todavía no leemos ${name}. Expórtalo a Excel o CSV y súbelo`;
}

/** Text without columns while `free_text` is off (§14.9). */
export const IMPORT_TEXT_WITHOUT_COLUMNS_MESSAGE =
  'Pega una tabla con columnas, por ejemplo copiada de Excel. La lectura de texto libre llega en una próxima versión';

/** Why an entry refused something outside the scope (`details.reason`). */
export const IMPORT_SCOPE_REJECTIONS = [
  'format_off',
  'text_without_columns',
  'target_off',
  'movement_off',
  'ai_off',
  'undo_off',
] as const;

export type ImportScopeRejection = (typeof IMPORT_SCOPE_REJECTIONS)[number];

// ─── D7 · Vex confirms in the chat up to 500 rows without high impact ───────

/**
 * D7 · Vex confirms in the chat up to this many rows and only when no
 * effective movement has `vex_handoff = true` (stock and accounting, D13);
 * otherwise Vex links the Importer with the run open.
 */
export const VEX_CHAT_CONFIRM_MAX_ROWS = 500;
/** `import_start` waits at most this long for the run to leave `analyzing`. */
export const IMPORT_VEX_START_WAIT_MS = 45_000;

// ─── D8 · Headers + up to 5 MASKED rows to the classifier ───────────────────

/**
 * D8 · The external classifier receives the headers plus up to this many
 * sample rows, masked by value (the masker and its markers belong to u2-01,
 * §3.4).
 */
export const CLASSIFIER_SAMPLE_ROWS = 5;

// ─── D9 · Accounting in the first delivery, all-or-nothing per table ────────

/**
 * D9 · Targets loaded with `atomicity = 'table'`: PUC, opening balances,
 * historical entries and opening receivables / payables. A table never loads
 * partially.
 *
 * `wallets_opening` and `layaway_opening` are left out on purpose, although
 * their atomicity is `table` too: here one row with an error blocks «Cargar»,
 * and a customer with a negative balance must not stop the others (§18.6.1).
 * What is wrong with the whole table marks every row instead (`planWallets`,
 * `planLayaways`).
 */
export const IMPORT_ALL_OR_NOTHING_TARGETS: readonly string[] = [
  'chart_of_accounts',
  'opening_balances',
  'journal_entries',
  'receivables_opening',
  'payables_opening',
];

/**
 * §6.3 · Structural predicate of an opening balance loaded by the legacy path
 * (it leaves no source mark): a non-voided manual entry with lines in classes
 * 1, 2 and 3 and at least this many distinct accounts.
 */
export const IMPORT_OPENING_LEGACY_MIN_ACCOUNTS = 8;

// ─── D15 · Past 7 days only a trace without personal data ───────────────────

/** `classifier_payload` / `document_header` purge: `min(undo_until, created_at + 7 d)`. */
export const IMPORT_PERSONAL_DATA_MAX_DAYS = 7;
/** Mapping cache entries unused this long are swept. */
export const IMPORT_MAPPING_CACHE_TTL_DAYS = 180;

// ─── Classification thresholds (§3.3; overridable in app metadata) ──────────

export const CLASSIFIER_DEFAULTS = {
  /** At or above: decide alone (low-impact movements only). */
  autoAcceptConfidence: 0.85,
  /** Below: show «no reconocido». */
  unrecognizedBelowConfidence: 0.5,
  callTimeoutMs: 3_000,
  tableTimeoutMs: 10_000,
} as const;

// ─── Retries (§13.4) ────────────────────────────────────────────────────────

/** The one backoff of the plan (same as `bulk-upload-job.types.ts:26-27`). */
export const IMPORT_RETRY_BACKOFF_MS = [2000, 4000, 8000] as const;

// ─── Limits (§12.1; single source, no unit declares its own figures) ────────

/** §7.4 / §12.1 · Own PDF ceiling of the importer apps (scanners keep 25 MiB). */
export const IMPORT_PDF_MAX_BYTES = 50 * MB;

/** Heap of the xlsx `worker_thread` (`XLSX_WORKER_HEAP_MB`). */
export const IMPORT_XLSX_WORKER_HEAP_MB = 512;
/** §12.1 · Uncompressed xlsx cap: ≤ thread heap / 4 (= 128 MB with 512 MB). */
export const IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES =
  (IMPORT_XLSX_WORKER_HEAP_MB * MB) / 4;
/** §3.2 · Maximum time of one xlsx parse (assumption, calibrated by u5-15). */
export const IMPORT_XLSX_PARSE_TIMEOUT_MS = 120_000;

/** Prisma interactive transaction options, per transaction type (§12.1). */
export interface ImportTransactionOptions {
  timeout: number;
  maxWait: number;
}

export const IMPORT_LIMITS = {
  maxFilesPerRun: 10,
  /** Per file, by format class. Classes not listed use `sheet`. */
  maxBytesByFormat: {
    sheet: 25 * MB,
    pdf: IMPORT_PDF_MAX_BYTES,
    image: 15 * MB,
    json: 25 * MB,
    text: 25 * MB,
    zip: 100 * MB,
  },
  maxBytesPerRun: 150 * MB,
  /** Above this size the file goes by presigned PUT straight to S3. */
  presignedUploadAboveBytes: 5 * MB,
  maxRowsPerRun: IMPORT_MAX_ROWS,
  maxRowsPerTable: IMPORT_MAX_ROWS,
  /**
   * Staging rows of a store counted ONLY over active runs (`analyzing`,
   * `needs_input`, `ready`, `queued`, `applying`). An analysis that would go
   * over stops before writing and opens `needs_input(decisions)` with the
   * `staging_capacity` card — never `failed` (§4.3).
   */
  maxLiveStagingRowsPerStore: 150_000,
  maxColumnsPerTable: 200,
  maxSheetsPerWorkbook: 20,
  maxCsvLineChars: 64 * 1024,
  /** PDF really read: 500 pages, always by ranges (§7.4). */
  maxPagesTotal: 500,
  /** PDF pages read WITH AI per run (native-text pages do not count). */
  maxAiPagesPerRun: 50,
  maxAiImagesPerRun: 20,
  /** Free text towards L, per run (≈ 50.000 tokens). */
  freeTextMaxChars: 200_000,
  /** Free-text batches, cut on a line break. */
  freeTextBatchChars: 8_000,
  /** Pages per AI batch (E3). */
  aiBatchPages: 2,
  xlsxMaxUncompressedBytes: IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES,
  xlsxWorkerHeapMb: IMPORT_XLSX_WORKER_HEAP_MB,
  xlsxParseTimeoutMs: IMPORT_XLSX_PARSE_TIMEOUT_MS,
  /** One xlsx parse per process (semaphore, §3.2). */
  xlsxConcurrentParsesPerProcess: 1,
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
  /** Fast lane analysis job. */
  analysisTimeoutMs: 10 * MINUTE_MS,
  /** AI lane job: 20 min, chained over the missing pages at 15 min. */
  aiJobTimeoutMs: 20 * MINUTE_MS,
  aiJobChainAfterMs: 15 * MINUTE_MS,
  /** Load (and undo) job: 1 h; at 55 min it saves the cursor and chains. */
  applyTimeoutMs: HOUR_MS,
  applyChainAfterMs: 55 * MINUTE_MS,
  /** Unconfirmed draft lifetime after the last edit (cap: 72 h, above). */
  unconfirmedStagingTtlHours: IMPORT_DRAFT_TTL_HOURS,
  /** Staging kept after the load, at most (same as the undo window). */
  completedStagingTtlDays: UNDO_WINDOW_DAYS,
  maxConcurrentAnalysesPerStore: 2,
  /** TTL of the per-store analysis counter (safety net if a worker dies). */
  analyzeCounterTtlSeconds: 15 * 60,
  analyzeQueueConcurrency: 3,
  maxConcurrentAppliesPerStore: 1,
  /** At most two runs of a store read with AI at once (§8.4). */
  maxConcurrentAiReadersPerStore: 2,
  maxNewRunsPerHourPerStore: 20,
  /** Server-side page of the editable staging table. */
  stagingPageSize: 200,
  /** Rows written to staging per statement (§4.3). */
  stagingWriteChunkRows: 1_000,
  /** Rows per `validateRows` call. */
  validatePageSize: 500,
  /** Rows per apply page in the load job. */
  applyPageSize: 100,
  /** Items per undo page (cursor, progress and lock renewal only). */
  revertPageSize: 500,
  /** `queued`: `moveToDelayed` every 30 s, at most 120 attempts (§13.2). */
  queuedRetryDelayMs: 30_000,
  queuedMaxAttempts: 120,
  /** Apply heartbeat and the reconciler's death threshold (§13.4). */
  heartbeatIntervalMs: 30_000,
  heartbeatStaleMs: 2 * MINUTE_MS,
  /** Load locks TTL (= `BULK_JOB_LOCK_TTL_SECONDS`), renewed every page. */
  lockTtlSeconds: 70 * 60,
  /** P2034 (serialization) retries of one undo item, with the one backoff. */
  p2034Backoff: IMPORT_RETRY_BACKOFF_MS,
  p2034MaxRetries: 3,
  /** Interactive transaction options per transaction type (assumptions, u5-15). */
  tx: {
    applyPage: { timeout: 15_000, maxWait: 5_000 },
    revertItem: { timeout: 15_000, maxWait: 5_000 },
    accountingTable: { timeout: 10 * MINUTE_MS, maxWait: 10_000 },
  } satisfies Record<string, ImportTransactionOptions>,
  /** A concurrent store entry waits at most this for an accounting table. */
  accountingConcurrentWaitMs: 2_000,
} as const;

/**
 * Staging budget of §4.3: `true` when the new rows still fit the live budget
 * of the store; `false` means `needs_input(decisions)` with `staging_capacity`
 * (never `failed`).
 */
export function importStagingFits(
  liveRowsOfStore: number,
  newRows: number,
): boolean {
  return liveRowsOfStore + newRows <= IMPORT_LIMITS.maxLiveStagingRowsPerStore;
}

export type ImportStagingBudgetOutcome =
  | { fits: true }
  | {
      fits: false;
      status: 'needs_input';
      needs_input_reason: 'decisions';
      decision_kind: 'staging_capacity';
    };

/** Where an analysis goes when its rows would exceed the live staging budget. */
export function importStagingBudgetOutcome(
  liveRowsOfStore: number,
  newRows: number,
): ImportStagingBudgetOutcome {
  return importStagingFits(liveRowsOfStore, newRows)
    ? { fits: true }
    : {
        fits: false,
        status: 'needs_input',
        needs_input_reason: 'decisions',
        decision_kind: 'staging_capacity',
      };
}
