import {
  IMPORT_LIMITS,
  IMPORT_MAX_ROWS,
  IMPORT_SPLIT_MAX_ROWS,
} from '../../contracts/import-decisions';
import type {
  ImportSourceErrorCode,
  ImportSourceView,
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

/** Label of the offer whose execution belongs to u2-10 (`POST …/split`). */
export const IMPORT_SPLIT_OFFER_LABEL = 'Dividir en 2 importaciones';
export const IMPORT_REMOVE_FILE_LABEL = 'Quitar archivo';

/**
 * §12.1 · The `row_limit` published by the source verification in
 * `uploaded`, or `undefined` when the rows fit (`≤ IMPORT_MAX_ROWS`).
 * `can_split` is `null` while the rows fit two parts (u2-10 decides it when
 * stage 5 closes) and `false`, with its reason, above `IMPORT_SPLIT_MAX_ROWS`.
 */
export function importRowLimit(
  rows: number,
  count: ImportRowCount = {},
): ImportRowLimit | undefined {
  if (!Number.isFinite(rows)) return undefined;
  if (rows <= IMPORT_MAX_ROWS) {
    // A sheet cut by its read cap whose non-blank rows still fit: the data
    // goes on past the last row read (blank rows in between), so the real
    // count is unknown and the file cannot be split blindly.
    if (!count.atLeast || rows > (count.max ?? IMPORT_MAX_ROWS)) return undefined;
    return {
      rows,
      max: IMPORT_MAX_ROWS,
      split_max: IMPORT_SPLIT_MAX_ROWS,
      can_split: false,
      reason: importRowLimitMessage(rows, count),
    };
  }
  if (rows <= IMPORT_SPLIT_MAX_ROWS) {
    // Cut by its read cap with blank rows in between: the real count is
    // unknown and may exceed two parts, so the split is never offered (its
    // extraction would hit the same cap).
    if (count.atLeast) {
      return {
        rows,
        max: IMPORT_MAX_ROWS,
        split_max: IMPORT_SPLIT_MAX_ROWS,
        can_split: false,
        reason: importRowLimitMessage(rows, count),
      };
    }
    return {
      rows,
      max: IMPORT_MAX_ROWS,
      split_max: IMPORT_SPLIT_MAX_ROWS,
      can_split: null,
    };
  }
  return {
    rows,
    max: IMPORT_MAX_ROWS,
    split_max: IMPORT_SPLIT_MAX_ROWS,
    can_split: false,
    reason: importRowLimitMessage(rows, count),
  };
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
  for (const source of rowsBySource) {
    if (source == null) continue;
    if (typeof source === 'number') {
      total += source;
    } else {
      total += source.rows;
      atLeast ||= !!source.atLeast;
    }
  }
  return importRowLimit(total, { atLeast });
}

/** How a row count was obtained. */
export interface ImportRowCount {
  /** The read stopped at its cap: `rows` is a lower bound («más de N»). */
  atLeast?: boolean;
  /** Cap shown in the message; `IMPORT_MAX_ROWS` by default. */
  max?: number;
}

/** Copy of §14.9 (`row_limit`), with the real count. */
export function importRowLimitMessage(rows: number, count: ImportRowCount = {}): string {
  const shown = `${count.atLeast ? 'más de ' : ''}${formatImportCount(rows)}`;
  // The read cap is above IMPORT_SPLIT_MAX_ROWS (sheetRowCap): a lower bound
  // at or below it means blank rows in between and an unknown total.
  if (count.atLeast && rows <= IMPORT_SPLIT_MAX_ROWS) {
    return `Tu archivo tiene datos más allá de la fila ${formatImportCount(IMPORT_SPLIT_MAX_ROWS)}, con muchas filas en blanco en medio. Quita las filas en blanco (o divide el archivo) y vuelve a subirlo`;
  }
  if (rows > IMPORT_SPLIT_MAX_ROWS) {
    return `Tu archivo tiene ${shown} filas; es más de lo que podemos dividir. Reduce el archivo y vuelve a subirlo`;
  }
  return `Tu archivo tiene ${shown} filas; el máximo por importación es ${formatImportCount(count.max ?? IMPORT_MAX_ROWS)}`;
}

/** Offers that go with the message: split (≤ 100.000) and remove the file. */
export function importRowLimitOffers(rows: number, count: ImportRowCount = {}): string[] {
  const unknownTotal = !!count.atLeast && rows <= IMPORT_SPLIT_MAX_ROWS;
  return rows > IMPORT_SPLIT_MAX_ROWS || unknownTotal
    ? [IMPORT_REMOVE_FILE_LABEL]
    : [IMPORT_SPLIT_OFFER_LABEL, IMPORT_REMOVE_FILE_LABEL];
}

/**
 * Extraction found more rows than the run admits. It is a safety net: the
 * verification in `uploaded` already published `row_limit` and `analyze`
 * answers 409 `IMPORT_RUN_ROW_LIMIT` (u2-10) before an extractor runs.
 */
export class ImportRowLimitError extends Error {
  readonly code = 'IMPORT_RUN_ROW_LIMIT' as const;
  readonly row_limit: ImportRowLimit;
  readonly offers: string[];

  constructor(
    readonly rows: number,
    readonly max: number = IMPORT_MAX_ROWS,
    /** `rows` is a lower bound (the read stopped at its cap). */
    readonly atLeast = false,
  ) {
    super(importRowLimitMessage(rows, { atLeast, max }));
    this.name = 'ImportRowLimitError';
    this.row_limit = importRowLimit(rows, { atLeast, max }) ?? {
      rows,
      max,
      split_max: IMPORT_SPLIT_MAX_ROWS,
      can_split: null,
    };
    this.offers = importRowLimitOffers(rows, { atLeast, max });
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
    `Este archivo comprimido trae demasiados archivos (${formatImportCount(entries)}; el máximo son ${formatImportCount(IMPORT_ZIP_MAX_ENTRIES)}). Descomprímelo y sube solo los archivos que necesitas.`,
  );
}

export function tooManySheetsError(sheets: number): ImportExtractError {
  return new ImportExtractError(
    'too_many_sheets',
    `El libro tiene ${sheets} hojas y el máximo son ${IMPORT_LIMITS.maxSheetsPerWorkbook}. Guarda solo las hojas que necesitas e inténtalo otra vez.`,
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
