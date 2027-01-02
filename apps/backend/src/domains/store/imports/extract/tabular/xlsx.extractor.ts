import { sheetRowCap } from '@common/ai-ingest/sheets/sheet-parser.service';
import { fileExtension } from '@common/ai-ingest/ingest-file.detector';
import {
  IMPORT_LIMITS,
  IMPORT_MAX_ROWS,
  IMPORT_SPLIT_MAX_ROWS,
} from '../../contracts/import-decisions';
import type {
  ExtractorInput,
  ImportSourceMeta,
} from '../../contracts/import-target-handler.types';
import { readWholeSource } from './byte-source';
import { isWorkbookMime } from './csv-stream.extractor';
import type { ImportParseSemaphore } from './parse-semaphore';
import {
  IMPORT_FINGERPRINT_MAX_ROWS,
  assertImportSourceSize,
  assertImportWholeSize,
  importWholeMaxBytes,
} from './tabular-limits';
import type {
  TabularChunk,
  TabularExtractor,
  TabularExtractorContext,
  TabularExtractorDeps,
} from './tabular-extract.types';
import {
  TabularWorkerOutcome,
  runTabularWorker,
  runTabularWorkerToEnd,
  wholeFileOptions,
  wholeFileTimeoutMs,
} from './tabular-worker';
import { assertWorkbookFits } from './zip-guard';

const WORKBOOK_EXTENSIONS = ['xlsx', 'xlsm', 'xls', 'ods'];
const ZIP_SIGNATURE = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

/** xlsx / ods are ZIP containers: their directory is checked first. */
function preCheckWorkbook(buffer: Buffer, whole = false): void {
  if (whole) assertImportWholeSize('.xlsx', buffer.length);
  else assertImportSourceSize('sheet', buffer.length);
  if (buffer.subarray(0, 4).equals(ZIP_SIGNATURE)) assertWorkbookFits(buffer, whole);
}

export interface WorkbookCount {
  tables: { table_key: string; locator: string; rows: number }[];
  rows: number;
  /** A sheet went past the read cap: `rows` is a lower bound. */
  truncated: boolean;
  /** C4 · only when `rows ≤ IMPORT_FINGERPRINT_MAX_ROWS`; otherwise null. */
  content_fingerprint: string | null;
}

export interface XlsxRunOptions {
  /** Defaults to the process semaphore. */
  semaphore?: ImportParseSemaphore;
  /** Receives the peak heap of the thread (measurement, u5-15). */
  onOutcome?: (outcome: TabularWorkerOutcome) => void;
}

/**
 * Cheap count of a workbook (stage 0 verification, run still `uploaded`):
 * in the parse thread, rows are counted on the dense cells without building
 * row arrays, up to `sheetRowCap(IMPORT_SPLIT_MAX_ROWS)` per sheet. When the
 * last row read still has a value, `truncated` is set and `rows` is a lower
 * bound (the declared `<dimension>` is never trusted: it counts formatted
 * empty cells). ZIP workbooks are checked against a lying header in the
 * thread before SheetJS reads them. The C4
 * fingerprint is computed in the SAME thread, never in the job's.
 */
export async function countWorkbookRows(
  buffer: Buffer,
  fileName: string,
  options: XlsxRunOptions & { signal?: AbortSignal; run_id?: number } = {},
): Promise<WorkbookCount> {
  preCheckWorkbook(buffer);
  const outcome = await runTabularWorkerToEnd({
    mode: 'xlsx_count',
    bytes: buffer,
    run_id: options.run_id,
    signal: options.signal,
    semaphore: options.semaphore,
    options: {
      fileName,
      sheetRows: sheetRowCap(IMPORT_SPLIT_MAX_ROWS),
      fingerprintMaxRows: IMPORT_FINGERPRINT_MAX_ROWS,
    },
  });
  options.onOutcome?.(outcome);
  const payload = outcome.payload as unknown as WorkbookCount;
  return {
    tables: payload.tables ?? [],
    rows: payload.rows ?? 0,
    truncated: !!payload.truncated,
    content_fingerprint: payload.content_fingerprint ?? null,
  };
}

/** C4 fingerprint alone, in the parse thread (used for CSV ≤ 10.000 rows). */
export async function fingerprintInWorker(
  buffer: Buffer,
  fileName: string,
  options: XlsxRunOptions & { signal?: AbortSignal } = {},
): Promise<string> {
  const outcome = await runTabularWorkerToEnd({
    mode: 'fingerprint',
    bytes: buffer,
    signal: options.signal,
    semaphore: options.semaphore,
    options: { fileName },
  });
  return String(outcome.payload.content_fingerprint);
}

/**
 * Extractor `xlsx` (§3.1 etapa 2, §12.2): xlsx, xlsm, xls (BIFF, HTML or
 * XML 2003 exported by ERPs) and ods. SheetJS runs in its own
 * `worker_thread` (never `SheetParserService`, whose `XLSX.read` is
 * synchronous on the main thread) with `sheetRows =
 * sheetRowCap(IMPORT_SPLIT_MAX_ROWS)` (the read cap of the count),
 * one slot of the parse semaphore, capped heap and time. An xlsx is read by
 * parts, never whole in memory (`xlsx-stream.source.ts`, u5-18). Each sheet is one
 * table (`table_key = s<position>`, locator = sheet name), delivered in chunks
 * of ≤ 1.000 rows with backpressure; the hidden ones are marked (`hidden`) and
 * out of the row cap: one longer than the read cap is read to its end,
 * after the others (u6-21a).
 */
export class XlsxWorkerExtractor implements TabularExtractor {
  readonly key = 'xlsx';

  constructor(
    private readonly deps: TabularExtractorDeps = {},
    private readonly options: XlsxRunOptions = {},
  ) {}

  /** The detected mime decides; the extension only when the mime says nothing. */
  canHandle(src: ImportSourceMeta): boolean {
    if (src.format !== 'sheet') return false;
    if (isWorkbookMime(src.mime)) return true;
    if (src.mime.startsWith('text/') || src.mime === 'application/csv') return false;
    return WORKBOOK_EXTENSIONS.includes(fileExtension(src.file_name));
  }

  async *extract(
    input: ExtractorInput,
    ctx: TabularExtractorContext,
  ): AsyncGenerator<TabularChunk> {
    const buffer = await readWholeSource(
      input,
      this.deps,
      ctx.whole ? importWholeMaxBytes(input.file_name) : IMPORT_LIMITS.maxBytesByFormat.sheet,
      ctx.signal,
    );
    preCheckWorkbook(buffer, ctx.whole);
    const maxRows = ctx.maxRows ?? IMPORT_MAX_ROWS;
    yield* runTabularWorker(
      {
        mode: 'xlsx_extract',
        bytes: buffer,
        run_id: ctx.run_id,
        signal: ctx.signal,
        onWarning: ctx.onWarning,
        semaphore: this.options.semaphore,
        ...(ctx.whole ? { sharesTurn: true, timeoutMs: wholeFileTimeoutMs(buffer.length) } : {}),
        // Same read cap as the count of `uploaded`: a sheet whose data runs
        // past row `maxRows` through blank rows is read as it was counted,
        // so the run never fails here with fewer rows than the cap.
        options: { sheetRows: sheetRowCap(IMPORT_SPLIT_MAX_ROWS), maxRows, skipHidden: !!ctx.skipHidden, ...wholeFileOptions(ctx) },
      },
      this.options.onOutcome,
    );
  }
}
