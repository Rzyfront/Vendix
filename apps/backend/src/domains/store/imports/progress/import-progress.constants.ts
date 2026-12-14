/**
 * Tuning of the import progress (odd/tasks/importador-universal.md §5, S6).
 * Provisional values: the ONE place to change them once F0 measures real runs.
 */
export const IMPORT_PROGRESS_TUNING = {
  /** The estimate is recalibrated with the real speed at most this often. */
  recalibrateEveryMs: 2_000,
  /** Moving average of units/s over the last N recalibration windows. */
  rateWindowSamples: 5,
  /** «Está tardando más de lo normal» once a stage lasts this × its estimate. */
  slowFactor: 2,
  /**
   * Base cost per kind of source, in seconds per unit, used by the analysis
   * before the first measurement (§5 «costo base por tipo»).
   */
  baseSecondsPerUnit: {
    /** Spreadsheet/CSV/JSON/text, per MB read. */
    sheet_mb: 1.5,
    /** One PDF page (extraction or OCR). */
    pdf_page: 3,
    /** One photo or scanned image. */
    image: 6,
    /** One table classified or related. */
    table: 2,
    /** One row validated. */
    row: 0.002,
  },
  /**
   * `import_runs.stage_progress` is written at most this often while a stage
   * advances (§13.1 «Persistencia»); a new stage, table, source or status is
   * written at once.
   */
  persistMinIntervalMs: 5_000,
  /**
   * Between those writes the executor still checks for a cancellation (or a
   * newer revision) at most this often, so stopping does not wait up to 5 s.
   */
  cancelCheckMinIntervalMs: 1_000,
  /** Same-stage progress events of one run go out at most this often. */
  publishMinIntervalMs: 1_000,
  /** Runs whose last publication is remembered (bounded memory). */
  publishTrackedRunsMax: 500,
} as const;

export type ImportEtaCostKind =
  keyof typeof IMPORT_PROGRESS_TUNING.baseSecondsPerUnit;
