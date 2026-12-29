import {
  DetectedImportFile,
  detectImportFile,
} from '@common/ai-ingest/ingest-file.detector';
import {
  normalizeUploadFileName,
  sha256Hex,
} from '../../../bulk-uploads/bulk-file-fingerprint.util';
import { IMPORT_SPLIT_MAX_ROWS } from '../../contracts/import-decisions';
import type { ImportSourceMeta } from '../../contracts/import-target-handler.types';
import type {
  ImportFormatClass,
  ImportSourceErrorCode,
} from '../../contracts/imports-contract';
import { isBlankRow } from './csv-stream.extractor';
import type { ImportParseSemaphore } from './parse-semaphore';
import {
  IMPORT_FINGERPRINT_MAX_ROWS,
  IMPORT_FREE_TEXT_HEADER,
  ImportExtractError,
  ImportExtractReason,
  ImportRowLimit,
  assertImportSourceSize,
  importRowLimit,
} from './tabular-limits';
import { TabularExtractorRegistry } from './tabular-extractors';
import { countWorkbookRows, fingerprintInWorker } from './xlsx.extractor';
import { productImagesTable, zipTabularEntries } from './zip.extractor';

/** Same extension rule as `computeBulkFileFingerprint` (C4). */
const SPREADSHEET_EXTENSION = /\.(xlsx|xlsm|xls|csv|ods)$/i;

export interface VerifiedTable {
  table_key: string;
  locator: string;
  /** Data rows (non-blank rows minus the header). */
  rows: number;
}

/**
 * Result of the verification of one source in `uploaded` (§3.1 etapa 0,
 * §12.1 punto 1): format class, cheap row count per table (without staging),
 * the C4 fingerprint and, above 50.000 rows, the `row_limit` the run view
 * publishes. Nothing is written here: the analysis lane persists it
 * (`import_sources.detected_type`, `row_count_estimate`, `content_fingerprint`).
 */
export interface ImportSourceVerification {
  detected: DetectedImportFile | null;
  format: ImportFormatClass | null;
  tables: VerifiedTable[];
  /** `null` when rows are only known after reading (PDF, photos, free text, bank). */
  row_count_estimate: number | null;
  /** A workbook sheet went past the count cap: `row_count_estimate` is a lower bound. */
  row_count_lower_bound: boolean;
  /** C4 · comparable with `bulk_upload_logs.file_hash`; null above 10.000 rows. */
  content_fingerprint: string | null;
  row_limit?: ImportRowLimit;
  error?: { code: ImportSourceErrorCode; reason: ImportExtractReason; message: string };
}

export interface VerifyImportSourceInput {
  buffer: Buffer;
  /** Original name as uploaded; sanitized like the legacy path for C4. */
  file_name: string;
  mime?: string | null;
}

export interface VerifyImportSourceOptions {
  signal?: AbortSignal;
  /** Import the file belongs to, for the log. */
  run_id?: number;
  semaphore?: ImportParseSemaphore;
}

/**
 * Rows to keep of a file read while its run is still `uploaded` (§12.1 point
 * 1). `null` when nothing counted them, or when the read stopped at its cap
 * below what two parts hold: that number is not a count, and only the analysis
 * says what is wrong with the file.
 */
export function countedImportRows(
  read: Pick<ImportSourceVerification, 'row_count_estimate' | 'row_count_lower_bound'>,
): number | null {
  const rows = read.row_count_estimate;
  return rows !== null && read.row_count_lower_bound && rows <= IMPORT_SPLIT_MAX_ROWS ? null : rows;
}

/** Classes whose rows are counted now; the rest are known after reading. */
const COUNTED_BY_EXTRACTION = new Set(['sheet', 'json', 'docx', 'xml']);

/**
 * Verifies one stored source while the run stays `uploaded`. Workbooks are
 * counted (and fingerprinted) in the parse thread; delimited text, JSON,
 * Word, XML and ZIP are counted by streaming their extractor without keeping
 * rows. Above `IMPORT_MAX_ROWS` it returns `row_limit` with its message.
 *
 * Wiring (outside this unit's files): u2-03 calls it from the short
 * `import-analyze` job with the source in `uploaded` and persists
 * `detected_type`, `row_count_estimate` and `content_fingerprint`; u2-04
 * publishes `row_limit` in `ImportSourceView`.
 * The caller must not start another workbook parse while iterating an
 * extractor: the parse semaphore has capacity 1 and would wait on itself.
 */
export async function verifyImportSource(
  input: VerifyImportSourceInput,
  options: VerifyImportSourceOptions = {},
): Promise<ImportSourceVerification> {
  const fileName = normalizeUploadFileName(input.file_name);
  const detected = detectImportFile({
    buffer: input.buffer,
    originalName: fileName,
    mimeType: input.mime,
  });
  const base: ImportSourceVerification = {
    detected,
    format: detected?.format ?? null,
    tables: [],
    row_count_estimate: null,
    row_count_lower_bound: false,
    content_fingerprint: null,
  };
  if (!detected) {
    return {
      ...base,
      error: {
        code: 'format_unsupported',
        reason: 'unsupported',
        message:
          'No reconocemos este tipo de archivo. Sube Excel, CSV, PDF, imágenes, JSON, XML, Word, texto o ZIP.',
      },
    };
  }
  try {
    assertImportSourceSize(detected.detected_class, input.buffer.length);
    const isWorkbook =
      detected.detected_class === 'sheet' && detected.sheetFormat !== 'csv';
    let tables: VerifiedTable[] = [];
    let rows: number | null = null;
    let fingerprint: string | null = null;
    let fingerprintDone = false;
    let lowerBound = false;

    if (isWorkbook) {
      const counted = await countWorkbookRows(input.buffer, fileName, options);
      tables = counted.tables;
      rows = counted.rows;
      lowerBound = counted.truncated;
      fingerprint = counted.content_fingerprint;
      fingerprintDone = true;
    } else if (detected.detected_class === 'zip') {
      ({ tables, rows, lowerBound } = await countZip(input.buffer, options));
    } else if (COUNTED_BY_EXTRACTION.has(detected.detected_class)) {
      ({ tables, rows } = await countByExtraction(input.buffer, fileName, detected, options));
    }

    if (!fingerprintDone && (rows === null || rows <= IMPORT_FINGERPRINT_MAX_ROWS)) {
      // Spreadsheet names (CSV included) are read with SheetJS by the legacy
      // fingerprint: that read happens in the parse thread, never here.
      fingerprint = SPREADSHEET_EXTENSION.test(fileName)
        ? await fingerprintInWorker(input.buffer, fileName, options)
        : sha256Hex(input.buffer);
    }
    const limit =
      rows === null ? undefined : importRowLimit(rows, { atLeast: lowerBound });
    return {
      ...base,
      tables,
      row_count_estimate: rows,
      row_count_lower_bound: lowerBound,
      content_fingerprint: fingerprint,
      ...(limit ? { row_limit: limit } : {}),
    };
  } catch (error) {
    if (error instanceof ImportExtractError) {
      return {
        ...base,
        error: { code: error.code, reason: error.reason, message: error.message },
      };
    }
    throw error;
  }
}

/**
 * Streams the source through its extractor without a row cap and keeps only
 * counts: one chunk (≤ 1.000 rows) in memory at a time. A table whose only
 * content is free text for L has no row count (`null`).
 */
async function countByExtraction(
  buffer: Buffer,
  fileName: string,
  detected: DetectedImportFile,
  options: VerifyImportSourceOptions,
): Promise<{ tables: VerifiedTable[]; rows: number | null }> {
  const registry = new TabularExtractorRegistry({}, { semaphore: options.semaphore });
  const meta: ImportSourceMeta = {
    source_id: 0,
    file_name: fileName,
    mime: detected.mime,
    format: detected.format,
    size_bytes: buffer.length,
  };
  const extractor = registry.pick(meta);
  if (!extractor) return { tables: [], rows: null };
  const byTable = new Map<
    string,
    { locator: string; nonBlank: number; freeText: boolean; structural: boolean }
  >();
  for await (const chunk of extractor.extract(
    { ...meta, buffer },
    {
      store_id: 0,
      locale: 'es-CO',
      signal: options.signal,
      maxRows: Number.POSITIVE_INFINITY,
    },
  )) {
    const entry = byTable.get(chunk.table_key) ?? {
      locator: chunk.locator,
      nonBlank: 0,
      freeText: chunk.headers?.[0] === IMPORT_FREE_TEXT_HEADER,
      // JSON keys, XML elements and the UBL header come as `headers`: every
      // row is data. Otherwise the first non-blank row is the header.
      structural: Array.isArray(chunk.headers),
    };
    for (const row of chunk.rows) if (!isBlankRow(row)) entry.nonBlank++;
    byTable.set(chunk.table_key, entry);
  }
  const tables: VerifiedTable[] = [];
  let rows = 0;
  let onlyFreeText = byTable.size > 0;
  for (const [table_key, t] of byTable) {
    if (t.freeText) continue;
    onlyFreeText = false;
    if (t.nonBlank === 0) continue;
    const dataRows = t.structural ? t.nonBlank : t.nonBlank - 1;
    tables.push({ table_key, locator: t.locator, rows: dataRows });
    rows += dataRows;
  }
  return { tables, rows: onlyFreeText ? null : rows };
}

/**
 * Cheap count of a ZIP: the same guarded entries as the extractor; a
 * workbook entry is counted in the parse thread (`countWorkbookRows`, no row
 * arrays) and any other entry streams through its extractor keeping counts.
 * Tables are named `z<n>-<key>` like the extractor's.
 */
async function countZip(
  buffer: Buffer,
  options: VerifyImportSourceOptions,
): Promise<{ tables: VerifiedTable[]; rows: number | null; lowerBound: boolean }> {
  const images = productImagesTable(buffer);
  if (images) {
    const { table_key, locator, rows } = images;
    return {
      tables: [{ table_key, locator, rows: rows.length }],
      rows: rows.length,
      lowerBound: false,
    };
  }
  const tables: VerifiedTable[] = [];
  let rows = 0;
  let counted = false;
  let lowerBound = false;
  let index = 0;
  for await (const entry of zipTabularEntries(buffer, undefined, options.signal)) {
    const isWorkbook =
      entry.detected.detected_class === 'sheet' && entry.detected.sheetFormat !== 'csv';
    let part: { tables: VerifiedTable[]; rows: number | null };
    if (isWorkbook) {
      const workbook = await countWorkbookRows(entry.data, entry.name, options);
      part = workbook;
      lowerBound ||= workbook.truncated;
    } else {
      part = await countByExtraction(entry.data, entry.name, entry.detected, options);
    }
    index++;
    if (part.rows === null) continue;
    counted = true;
    rows += part.rows;
    for (const t of part.tables) {
      tables.push({
        table_key: `z${index}-${t.table_key}`,
        locator: `${entry.name} · ${t.locator}`,
        rows: t.rows,
      });
    }
  }
  return { tables, rows: counted || index === 0 ? rows : null, lowerBound };
}
