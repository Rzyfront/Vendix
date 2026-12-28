import { Readable, Transform, pipeline } from 'stream';
import { IMPORT_LIMITS, IMPORT_MAX_ROWS } from '../../contracts/import-decisions';
import type {
  ExtractorInput,
  ImportSourceMeta,
} from '../../contracts/import-target-handler.types';
import { fileExtension } from '@common/ai-ingest/ingest-file.detector';
import {
  CsvDelimiter,
  SNIFF_BYTES,
  decodeTextStream,
  detectDelimiter,
  openByteSource,
  throwIfAborted,
} from './byte-source';
import {
  IMPORT_EXTRACT_CHUNK_ROWS,
  ImportExtractError,
  ImportRowLimitError,
  formatImportCount,
} from './tabular-limits';
import type {
  TabularChunk,
  TabularExtractor,
  TabularExtractorContext,
  TabularExtractorDeps,
} from './tabular-extract.types';

// eslint-disable-next-line @typescript-eslint/no-require-imports -- csv-parse only ships `exports` (same as sheet-parser.service)
const { parse: csvParseStream } = require('csv-parse') as {
  parse: (options: Record<string, unknown>) => Transform;
};

export interface DelimitedTableOptions {
  table_key: string;
  locator: string;
  /** Detected from the first 64 KB when not given (`,` by default). */
  delimiter?: CsvDelimiter;
}

/** A row with no non-blank cell (it keeps its row number as `[]`). */
export const isBlankRow = (row: readonly unknown[]): boolean =>
  row.every((cell) => String(cell ?? '').trim() === '');

/**
 * Splits the first `SNIFF_BYTES` worth of text off a text stream so the
 * delimiter can be detected, then replays it ahead of the rest.
 */
async function withSample(
  text: AsyncIterable<string>,
): Promise<{ sample: string; stream: AsyncGenerator<string> }> {
  const iterator = text[Symbol.asyncIterator]();
  let sample = '';
  let finished = false;
  while (sample.length < SNIFF_BYTES) {
    const next = await iterator.next();
    if (next.done) {
      finished = true;
      break;
    }
    sample += next.value;
  }
  async function* replay(): AsyncGenerator<string> {
    try {
      if (sample) yield sample;
      if (finished) return;
      while (true) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      if (!finished) await iterator.return?.();
    }
  }
  return { sample, stream: replay() };
}

/**
 * Delimited text → chunks of ≤ 1.000 rows, streaming end to end: the parser
 * pulls text only while the consumer pulls chunks (Node stream backpressure),
 * so memory holds one chunk plus the stream buffers, never the table.
 *
 * Rows keep their physical record number (`first_row_number`, 1-based; a
 * blank record is `[]`). Records longer than `maxCsvLineChars` fail the
 * source; cells past `maxColumnsPerTable` are cut with a warning. Data rows
 * (non-blank rows minus the header) over `ctx.maxRows` raise
 * `ImportRowLimitError` with the full count.
 */
export async function* extractDelimitedText(
  text: AsyncIterable<string>,
  options: DelimitedTableOptions,
  ctx: TabularExtractorContext,
): AsyncGenerator<TabularChunk> {
  const { sample, stream } = await withSample(text);
  const delimiter = options.delimiter ?? detectDelimiter(sample) ?? ',';
  const maxRows = ctx.whole ? Number.POSITIVE_INFINITY : (ctx.maxRows ?? IMPORT_MAX_ROWS);
  const maxColumns = ctx.whole ? Number.POSITIVE_INFINITY : IMPORT_LIMITS.maxColumnsPerTable;

  const parser = csvParseStream({
    delimiter,
    record_delimiter: ['\r\n', '\n', '\r'],
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: false,
    max_record_size: IMPORT_LIMITS.maxCsvLineChars,
    // Records buffered ahead of the consumer: far below one chunk.
    highWaterMark: 64,
  });
  const source = Readable.from(stream, { objectMode: false });
  let failure: unknown = null;
  pipeline(source, parser, (error) => {
    if (error) failure = error;
  });

  let rows: unknown[][] = [];
  let firstRow = 1;
  let rowNumber = 0;
  let nonBlank = 0;
  let overLimit = false;
  let warnedColumns = false;
  try {
    for await (const record of parser as AsyncIterable<string[]>) {
      throwIfAborted(ctx.signal);
      rowNumber++;
      let row: string[] = record.length === 1 && record[0] === '' ? [] : record;
      if (row.length > maxColumns) {
        row = row.slice(0, maxColumns);
        if (!warnedColumns) {
          warnedColumns = true;
          ctx.onWarning?.({
            code: 'columns_truncated',
            locator: options.locator,
            message: `${options.locator} tiene más de ${maxColumns} columnas; se leyeron las primeras ${maxColumns}.`,
          });
        }
      }
      if (!isBlankRow(row)) nonBlank++;
      if (nonBlank - 1 > maxRows) overLimit = true;
      // Past the cap only the count continues (cheap, nothing is kept).
      if (overLimit) continue;
      rows.push(row);
      if (rows.length === IMPORT_EXTRACT_CHUNK_ROWS) {
        yield {
          table_key: options.table_key,
          locator: options.locator,
          rows,
          first_row_number: firstRow,
          done: false,
        };
        firstRow += rows.length;
        rows = [];
      }
    }
  } catch (error) {
    throw mapCsvError(error ?? failure, options.locator);
  } finally {
    parser.destroy();
    source.destroy();
  }
  if (failure) throw mapCsvError(failure, options.locator);
  if (overLimit) throw new ImportRowLimitError(Math.max(0, nonBlank - 1), maxRows);
  yield {
    table_key: options.table_key,
    locator: options.locator,
    rows,
    first_row_number: firstRow,
    done: true,
    value_rows: nonBlank,
  };
}

/**
 * Cheap count of a delimited text (stage 0 verification): the same parser,
 * nothing kept. Returns the data rows (non-blank minus the header).
 */
export async function countDelimitedRows(
  text: AsyncIterable<string>,
  delimiter: CsvDelimiter | undefined,
  signal?: AbortSignal,
): Promise<number> {
  let nonBlank = 0;
  // `maxRows: Infinity`: counting never stops at the cap.
  for await (const chunk of extractDelimitedText(
    text,
    { table_key: 's1', locator: 'CSV', delimiter },
    { store_id: 0, locale: 'es-CO', signal, maxRows: Number.POSITIVE_INFINITY },
  )) {
    for (const row of chunk.rows) if (!isBlankRow(row)) nonBlank++;
  }
  return Math.max(0, nonBlank - 1);
}

function mapCsvError(error: unknown, locator: string): Error {
  if (error instanceof ImportExtractError || error instanceof ImportRowLimitError) {
    return error;
  }
  const code = (error as { code?: string })?.code;
  if (code === 'CSV_MAX_RECORD_SIZE') {
    return new ImportExtractError(
      'line_too_long',
      `${locator} tiene una línea de más de ${formatImportCount(IMPORT_LIMITS.maxCsvLineChars / 1024)} KB. Revisa que el separador sea el correcto o que no falte cerrar unas comillas.`,
    );
  }
  return new ImportExtractError(
    'unreadable',
    `No pudimos leer ${locator}: revisa que sea un texto separado por comas, punto y coma o tabulaciones.`,
  );
}

const CSV_EXTENSIONS = ['csv', 'tsv'];
const CSV_MIMES = ['text/csv', 'application/csv', 'text/tab-separated-values'];

/** Mime of a workbook (xlsx, xlsm, ods, xls). */
export const isWorkbookMime = (mime: string): boolean =>
  mime.includes('spreadsheet') || mime === 'application/vnd.ms-excel';

/** Extractor `csv-stream` (§3.1 etapa 2): CSV / TSV / delimited `.txt`. */
export class CsvStreamExtractor implements TabularExtractor {
  readonly key = 'csv-stream';

  constructor(private readonly deps: TabularExtractorDeps = {}) {}

  /**
   * The detected type decides, the extension only breaks ties: a workbook
   * saved as `.csv` (mime of a spreadsheet) goes to the xlsx extractor.
   */
  canHandle(src: ImportSourceMeta): boolean {
    if (src.format !== 'sheet') return false;
    if (CSV_MIMES.includes(src.mime)) return true;
    if (isWorkbookMime(src.mime)) return false;
    return CSV_EXTENSIONS.includes(fileExtension(src.file_name));
  }

  async *extract(
    input: ExtractorInput,
    ctx: TabularExtractorContext,
  ): AsyncGenerator<TabularChunk> {
    const delimiter =
      fileExtension(input.file_name) === 'tsv' ||
      input.mime === 'text/tab-separated-values'
        ? ('\t' as const)
        : undefined;
    yield* extractDelimitedText(
      decodeTextStream(openByteSource(input, this.deps, ctx.signal)),
      { table_key: 's1', locator: input.file_name || 'CSV', delimiter },
      ctx,
    );
  }
}
