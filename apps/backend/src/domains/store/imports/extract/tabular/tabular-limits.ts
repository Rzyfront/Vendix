import {
  IMPORT_ARCHIVE_MAX_BYTES,
  IMPORT_ARCHIVE_MAX_WORKBOOK_BYTES,
  IMPORT_ENABLED_SCOPE,
  IMPORT_LIMITS,
  IMPORT_MAX_ROWS,
  IMPORT_SPLIT_MAX_ROWS,
} from '../../contracts/import-decisions';
import {
  IMPORT_LARGE_MODES,
  type ImportLargeMode,
  type ImportPeriodsView,
  type ImportSourceErrorCode,
  type ImportSourceView,
} from '../../contracts/imports-contract';

/**
 * Limits, errors and offers of stages 1–2 (format and extraction) of the
 * importer (plan §3.1, §3.2, §12.1). Every figure comes from `IMPORT_LIMITS`
 * (owner u0-03); this file only names the two values that are NOT importer
 * limits but parity / queue facts, each with its source.
 */

/**
 * C4 · `content_fingerprint` is only computed when the source has at most
 * this many rows: the legacy path never accepts more
 * (`ProductsBulkService.MAX_BATCH_SIZE`, products-bulk.service.ts:91), so a
 * bigger file can never be a repeat of a legacy upload. Above it the column
 * stays `NULL` and only the byte sha256 is compared (§4.6).
 */
export const IMPORT_FINGERPRINT_MAX_ROWS = 10_000;

/**
 * §3.2 · `lockDuration` of the `import-analyze` queue: strictly above the
 * longest xlsx parse (`IMPORT_LIMITS.xlsxParseTimeoutMs`) plus one minute of
 * margin for the rest of the job (the plan's assumption: 180 s), so a job that
 * waits on its parse thread is never seen as stalled.
 */
export const IMPORT_ANALYZE_LOCK_DURATION_MS =
  IMPORT_LIMITS.xlsxParseTimeoutMs + 60_000;

/**
 * §11.2 «Bombas» · Most entries a ZIP container (zip, xlsx, ods, docx) may
 * declare: «entradas de un ZIP ≤ 500 y profundidad 1». The figure is the
 * plan's, not this unit's; `IMPORT_LIMITS` (u0-03) does not carry it yet, so
 * it is named here until it moves there. It is checked from the end of
 * central directory record BEFORE the directory is parsed: AdmZip keeps
 * ~9 KB of heap per entry, so 200.000 empty entries (16 MB) would take
 * ~1,7 GB of the job thread.
 */
export const IMPORT_ZIP_MAX_ENTRIES = 500;

/** Rows of one chunk handed by an extractor (§3.5 `RawTableChunk`, ≤ 1.000). */
export const IMPORT_EXTRACT_CHUNK_ROWS = IMPORT_LIMITS.stagingWriteChunkRows;

/** Header of the single column of a free-text table (L reads it, §7.2). */
export const IMPORT_FREE_TEXT_HEADER = '__free_text__';

/** Why a source cannot be extracted (the user sees `message`). */
export type ImportExtractReason =
  | 'file_too_large'
  | 'uncompressed_too_large'
  | 'too_many_sheets'
  | 'too_many_files'
  | 'too_many_entries'
  | 'zip_bomb'
  | 'nested_archive'
  | 'line_too_long'
  | 'record_too_large'
  | 'free_text_too_long'
  | 'parse_timeout'
  | 'parse_out_of_memory'
  | 'unreadable'
  | 'unsupported'
  | 'cancelled';

const REASON_TO_SOURCE_CODE: Record<ImportExtractReason, ImportSourceErrorCode> =
  {
    file_too_large: 'file_unreadable',
    uncompressed_too_large: 'file_unreadable',
    too_many_sheets: 'file_unreadable',
    too_many_files: 'file_unreadable',
    too_many_entries: 'file_unreadable',
    zip_bomb: 'file_unreadable',
    nested_archive: 'format_unsupported',
    line_too_long: 'file_unreadable',
    record_too_large: 'file_unreadable',
    free_text_too_long: 'file_unreadable',
    parse_timeout: 'file_unreadable',
    parse_out_of_memory: 'file_unreadable',
    unreadable: 'file_unreadable',
    unsupported: 'format_unsupported',
    cancelled: 'file_unreadable',
  };

/**
 * A source that cannot be extracted within its limits. `code` is the
 * `ImportSourceView.error.code` the run shows; `reason` and `message` (for the
 * person, Spanish) say exactly why. The original is never cut silently.
 */
export class ImportExtractError extends Error {
  readonly code: ImportSourceErrorCode;

  constructor(
    readonly reason: ImportExtractReason,
    message: string,
  ) {
    super(message);
    this.name = 'ImportExtractError';
    this.code = REASON_TO_SOURCE_CODE[reason];
  }
}

/** `73412` → `73.412` (es-CO grouping without depending on ICU data). */
export function formatImportCount(value: number): string {
  return String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, '.');
}

const toMb = (bytes: number): number => Math.ceil(bytes / 1024 / 1024);

export type ImportRowLimit = NonNullable<ImportSourceView['row_limit']>;

export const IMPORT_LARGE_LABELS: Readonly<Record<ImportLargeMode, string>> = {
  archive: 'Guardar todo para consulta',
  periods: 'Cargar los asientos por periodos',
};
export const IMPORT_REMOVE_FILE_LABEL = 'Quitar archivo';
/** The way out of any `row_limit` card: a smaller file (§14.9). */
export const IMPORT_ROW_LIMIT_OPTIONS = [{ value: 'remove_file', label: IMPORT_REMOVE_FILE_LABEL }] as const;

/** What the card of `limit` offers: «Dividir» too while it may be possible (§12.1 point 5). */
export function importRowLimitOptions(limit: ImportRowLimit): { value: string; label: string }[] {
  const split = limit.can_split === null ? [{ value: 'split', label: 'Dividir en 2 importaciones' }] : [];
  const large = (limit.large_options ?? []).map((value) => ({ value, label: IMPORT_LARGE_LABELS[value] }));
  return [...split, ...large, ...IMPORT_ROW_LIMIT_OPTIONS];
}

/**
 * «Dividir en 2 importaciones» (§12.1, u2-10) opens with the delivery that
 * loads 50.000 rows per import (O5, §16.1): with a lower `max_rows` neither
 * part could be loaded, so there is nothing to offer.
 */
export function importSplitOn(): boolean {
  return IMPORT_ENABLED_SCOPE.max_rows >= IMPORT_MAX_ROWS;
}

/** «Dividir en 2» was asked for this run and it is still whole or its first part. */
export function importSplitAsked(run: { split_group_id?: string | null; split_part?: number | null; context?: unknown }): boolean {
  return importSplitOn() && !!run.split_group_id && run.split_part === 1 && !importPeriodsOf(run.context);
}

// ─── Files over the reading cap (§18.2, u6-12) ─────────────────────────────

/** Switched on with O6: until then a file over the cap is refused as always. */
export const importLargeOn = (): boolean => IMPORT_ENABLED_SCOPE.large_files;

/** `import_runs.context` key: what the person chose for a file over the cap. */
export const IMPORT_LARGE_MODE_KEY = 'large_mode';
/** `import_runs.context` key: the part of a file shared out by year and month. */
export const IMPORT_PERIODS_KEY = 'periods';

const contextValue = (context: unknown, key: string): unknown =>
  context && typeof context === 'object' && !Array.isArray(context) ? (context as Record<string, unknown>)[key] : undefined;

export function importLargeModeOf(context: unknown): ImportLargeMode | null {
  const mode = contextValue(context, IMPORT_LARGE_MODE_KEY);
  return IMPORT_LARGE_MODES.find((m) => m === mode) ?? null;
}

/** What each part of a file shared out by periods knows of its group; the plan is only in the first one. */
export interface ImportPeriodsContext {
  plan?: Pick<ImportPeriodsView, 'parts' | 'years' | 'total'>;
  /** Revision its analysis was asked with by the chain: once the person touches it, only they confirm. */
  auto_revision?: number;
  /** The chain left it for the person: the ones after it wait. */
  stopped?: true;
  /** Times in a row a step failed because a service did not answer. */
  tries?: number;
  /** «Continuar» went on without it: the person had discarded or undone it, or it loaded half. */
  left_out?: true;
  /** Another import took its place after it failed. */
  made_again?: true;
}

export function importPeriodsOf(context: unknown): ImportPeriodsContext | null {
  const value = contextValue(context, IMPORT_PERIODS_KEY);
  return value && typeof value === 'object' ? (value as ImportPeriodsContext) : null;
}

/** The notice of a file over the cap whose tables are already known. */
export function importLargeRowLimit(rows: number, reason: string, options: ImportLargeMode[]): ImportRowLimit {
  const known = importRowLimit(rows);
  return {
    rows,
    max: IMPORT_MAX_ROWS,
    split_max: IMPORT_SPLIT_MAX_ROWS,
    can_split: known?.can_split === null ? null : false,
    reason,
    ...(options.length ? { large_options: options } : {}),
  };
}

const rowLimit = (rows: number, max: number, reason: string, splittable: boolean): ImportRowLimit => ({
  rows,
  max,
  split_max: IMPORT_SPLIT_MAX_ROWS,
  // `null`: «Dividir» is offered; the cut says whether it was possible.
  ...(splittable && importSplitOn() && rows <= IMPORT_SPLIT_MAX_ROWS ? { can_split: null } : { can_split: false, reason }),
});

/**
 * Reading cap (§12.1, §18.1): rows of the files, before classifying. The
 * `row_limit` the source verification publishes, or `undefined` when the
 * rows fit (`≤ IMPORT_MAX_ROWS`). A sheet cut by its read cap whose non-blank
 * rows still fit does not: its data goes on past the last row read.
 */
export function importRowLimit(
  rows: number,
  count: ImportRowCount = {},
): ImportRowLimit | undefined {
  if (!Number.isFinite(rows)) return undefined;
  if (rows <= IMPORT_MAX_ROWS && (!count.atLeast || rows > (count.max ?? IMPORT_MAX_ROWS))) return undefined;
  // A lower bound is not a count: nobody knows whether two parts would hold it.
  return rowLimit(rows, IMPORT_MAX_ROWS, importRowLimitMessage(rows, count), !count.atLeast);
}

/**
 * Loading cap (`IMPORT_ENABLED_SCOPE.max_rows`): rows of the tables that
 * load, once classified. What does not load never counts.
 */
export function importLoadRowLimit(rows: number): ImportRowLimit | undefined {
  const max = IMPORT_ENABLED_SCOPE.max_rows;
  if (rows <= max) return undefined;
  return rowLimit(
    rows,
    max,
    `Hay ${formatImportCount(rows)} filas por cargar y el máximo por importación es ${formatImportCount(max)}. Divide el archivo y súbelo por partes`,
    true,
  );
}

/**
 * Same rule over every source of the run (the cap is per run, §12.1). A
 * source counted only up to its read cap (`{ rows, atLeast: true }`, e.g. a
 * workbook cut by `sheetRows`) makes the total a lower bound too: the message
 * says «más de N».
 */
export function importRunRowLimit(
  rowsBySource: readonly (number | { rows: number; atLeast?: boolean } | null | undefined)[],
): ImportRowLimit | undefined {
  let total = 0;
  let atLeast = false;
  let files = 0;
  for (const source of rowsBySource) {
    if (source == null) continue;
    if ((typeof source === 'number' ? source : source.rows) > 0) files++;
    if (typeof source === 'number') {
      total += source;
    } else {
      total += source.rows;
      atLeast ||= !!source.atLeast;
    }
  }
  return importRowLimit(total, { atLeast, files });
}

/** How a row count was obtained. */
export interface ImportRowCount {
  /** The read stopped at its cap: `rows` is a lower bound («más de N»). */
  atLeast?: boolean;
  /** Cap shown in the message; `IMPORT_MAX_ROWS` by default. */
  max?: number;
  /** Files with rows the count adds up; 1 by default. */
  files?: number;
}

/** Copy of §14.9 (`row_limit`), with the real count. */
export function importRowLimitMessage(rows: number, count: ImportRowCount = {}): string {
  const shown = `${count.atLeast ? 'más de ' : ''}${formatImportCount(rows)}`;
  // The read cap is above IMPORT_SPLIT_MAX_ROWS (sheetRowCap): a lower bound
  // at or below it means blank rows in between and an unknown total.
  if (count.atLeast && rows <= IMPORT_SPLIT_MAX_ROWS) {
    return `Tu archivo tiene datos más allá de la fila ${formatImportCount(IMPORT_SPLIT_MAX_ROWS)}, con muchas filas en blanco en medio. Quita las filas en blanco (o divide el archivo) y vuelve a subirlo`;
  }
  if ((count.files ?? 1) > 1) {
    return `Tus ${count.files} archivos suman ${shown} filas y podemos leer hasta ${formatImportCount(count.max ?? IMPORT_MAX_ROWS)} por importación. Quita alguno y súbelo en otra importación`;
  }
  return `Tu archivo tiene ${shown} filas y podemos leer hasta ${formatImportCount(count.max ?? IMPORT_MAX_ROWS)}. Divide el archivo y súbelo por partes`;
}

/**
 * Extraction found more rows than the run admits. It is a safety net: the
 * verification in `uploaded` already published `row_limit` before an
 * extractor runs.
 */
export class ImportRowLimitError extends Error {
  readonly code = 'IMPORT_RUN_ROW_LIMIT' as const;
  readonly row_limit: ImportRowLimit;

  constructor(
    readonly rows: number,
    readonly max: number = IMPORT_MAX_ROWS,
    /** `rows` is a lower bound (the read stopped at its cap). */
    readonly atLeast = false,
  ) {
    super(importRowLimitMessage(rows, { atLeast, max }));
    this.name = 'ImportRowLimitError';
    this.row_limit = importRowLimit(rows, { atLeast, max }) ?? rowLimit(rows, max, this.message, false);
  }
}

// ─── Size checks (§12.1) ────────────────────────────────────────────────────

type SizedClass = keyof typeof IMPORT_LIMITS.maxBytesByFormat;

/** Bytes admitted for a detected class (classes not listed use `sheet`). */
export function importMaxBytesFor(detectedClass: string): number {
  const byFormat = IMPORT_LIMITS.maxBytesByFormat as Record<string, number>;
  if (detectedClass === 'pdf_text' || detectedClass === 'pdf_scan') {
    return byFormat.pdf;
  }
  if (detectedClass === 'docx' || detectedClass === 'xml') {
    return byFormat.text;
  }
  return byFormat[detectedClass as SizedClass] ?? byFormat.sheet;
}

/** Throws `file_too_large` when the source is over its class cap. */
export function assertImportSourceSize(
  detectedClass: string,
  sizeBytes: number,
): void {
  const max = importMaxBytesFor(detectedClass);
  if (sizeBytes > max) {
    throw new ImportExtractError(
      'file_too_large',
      `El archivo pesa ${toMb(sizeBytes)} MB y el máximo para este tipo es ${toMb(max)} MB. Divídelo en archivos más pequeños.`,
    );
  }
}

/**
 * Bytes admitted for a file read whole, without the staging (§18.2, u6-12):
 * a text goes by as it arrives from S3; a workbook is held while it is read.
 * The rest (xls, ods, Word, JSON…) keep the cap of the analysis.
 */
export function importWholeMaxBytes(fileName: string): number {
  if (/\.(csv|tsv|txt)$/i.test(fileName)) return IMPORT_ARCHIVE_MAX_BYTES;
  if (/\.(xlsx|xlsm)$/i.test(fileName)) return IMPORT_ARCHIVE_MAX_WORKBOOK_BYTES;
  return IMPORT_LIMITS.maxBytesByFormat.sheet;
}

export function assertImportWholeSize(fileName: string, sizeBytes: number): void {
  const max = importWholeMaxBytes(fileName);
  if (sizeBytes <= max) return;
  const way = max === IMPORT_ARCHIVE_MAX_WORKBOOK_BYTES ? 'Guárdalo como CSV o divídelo' : 'Divídelo';
  throw new ImportExtractError('file_too_large', `El archivo pesa ${toMb(sizeBytes)} MB y el máximo para guardarlo es ${toMb(max)} MB. ${way} en archivos más pequeños.`);
}

export function uncompressedTooLargeError(declared: number): ImportExtractError {
  return new ImportExtractError(
    'uncompressed_too_large',
    `El archivo ocupa ${toMb(declared)} MB al abrirlo y el máximo son ${toMb(IMPORT_LIMITS.xlsxMaxUncompressedBytes)} MB. Divídelo en archivos más pequeños o guarda solo las hojas que necesitas.`,
  );
}

/** The tabular entries of a ZIP declare more than the uncompressed cap. */
export function zipUncompressedTooLargeError(declared: number): ImportExtractError {
  return new ImportExtractError(
    'uncompressed_too_large',
    `Las tablas del ZIP ocupan ${toMb(declared)} MB al abrirlas y el máximo son ${toMb(IMPORT_LIMITS.xlsxMaxUncompressedBytes)} MB. Súbelas en varios ZIP más pequeños o en importaciones separadas.`,
  );
}

export function tooManyZipEntriesError(entries: number): ImportExtractError {
  return new ImportExtractError(
    'too_many_entries',
    `Este archivo comprimido trae demasiados archivos (${formatImportCount(entries)}; el máximo son ${formatImportCount(IMPORT_ZIP_MAX_ENTRIES)}), contando las carpetas. Divídelo en varios ZIP más pequeños o sube solo los archivos que necesitas.`,
  );
}

export function tooManySheetsError(sheets: number): ImportExtractError {
  return new ImportExtractError(
    'too_many_sheets',
    `El libro tiene ${sheets} hojas y el máximo son ${IMPORT_LIMITS.maxSheetsPerWorkbook}. Divide el libro en varios archivos`,
  );
}

// ─── Free text (§12.1 «Texto libre hacia L») ────────────────────────────────

export function freeTextTooLongError(chars: number): ImportExtractError {
  return new ImportExtractError(
    'free_text_too_long',
    `El texto tiene ${formatImportCount(chars)} caracteres y el máximo para leerlo es ${formatImportCount(IMPORT_LIMITS.freeTextMaxChars)}. Conviértelo a tabla (columnas separadas por comas o tabulaciones) o divídelo en partes.`,
  );
}

/**
 * Cuts free text into batches of at most `IMPORT_LIMITS.freeTextBatchChars`,
 * on a line break whenever the batch has one (§7.2). Throws
 * `free_text_too_long` above `IMPORT_LIMITS.freeTextMaxChars`.
 */
export function splitImportFreeText(text: string): string[] {
  const clean = text.replace(/\r\n?/g, '\n');
  if (clean.length > IMPORT_LIMITS.freeTextMaxChars) {
    throw freeTextTooLongError(clean.length);
  }
  const max = IMPORT_LIMITS.freeTextBatchChars;
  const batches: string[] = [];
  let rest = clean.trim();
  while (rest.length > max) {
    const cut = rest.lastIndexOf('\n', max);
    const at = cut > 0 ? cut : max;
    const head = rest.slice(0, at).trim();
    if (head) batches.push(head);
    rest = rest.slice(at).trim();
  }
  if (rest) batches.push(rest);
  return batches;
}
