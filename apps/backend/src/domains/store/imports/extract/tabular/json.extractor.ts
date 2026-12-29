import { IMPORT_LIMITS, IMPORT_MAX_ROWS } from '../../contracts/import-decisions';
import type {
  ExtractorInput,
  ImportSourceMeta,
} from '../../contracts/import-target-handler.types';
import { decodeTextStream, openByteSource, throwIfAborted } from './byte-source';
import { isBlankRow } from './csv-stream.extractor';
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

/** NDJSON: the first line is a whole object and the next one starts another. */
function looksLikeNdjson(sample: string): boolean {
  const lines = sample.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length < 2 || !lines[1].startsWith('{')) return false;
  try {
    const first: unknown = JSON.parse(lines[0]);
    return first !== null && typeof first === 'object' && !Array.isArray(first);
  } catch {
    return false;
  }
}

/**
 * Splits a JSON text stream into its records without parsing the whole
 * document: the records are the elements of the root array, of the first
 * array value of a root object (`{"data": [...]}`), or the lines of NDJSON.
 * Only the current record is buffered (capped at `maxCsvLineChars`, the same
 * per-record cap as a CSV line). A root object without any array is a single
 * record.
 */
export async function* jsonRecords(
  text: AsyncIterable<string>,
  signal?: AbortSignal,
): AsyncGenerator<unknown> {
  const maxRecord = IMPORT_LIMITS.maxCsvLineChars;
  let mode: 'start' | 'root_object' | 'root_peek' | 'records' | 'ndjson' | 'after' =
    'start';
  let depth = 0;
  let inString = false;
  let escaped = false;
  let record = '';
  let sampled = false;
  /** The records array is a value of the root object (`{"data": [...]}`). */
  let arrayInRoot = false;
  let recordsInArray = 0;
  /** An empty array of the root object was skipped: its text is no record. */
  let skippedEmptyArray = false;

  const parse = (raw: string): unknown => {
    try {
      return JSON.parse(raw);
    } catch {
      throw new ImportExtractError(
        'unreadable',
        'No pudimos leer el JSON: tiene un error de formato. Revisa que esté completo.',
      );
    }
  };
  const tooLarge = () =>
    new ImportExtractError(
      'record_too_large',
      `El JSON tiene un registro de más de ${formatImportCount(maxRecord / 1024)} KB. Exporta los datos como una lista de registros más simples.`,
    );
  /** Tracks strings and nesting of `ch`; returns false inside a string. */
  const track = (ch: string): boolean => {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      return false;
    }
    if (ch === '"') inString = true;
    return true;
  };

  for await (const piece of text) {
    throwIfAborted(signal);
    if (!sampled) {
      sampled = true;
      if (looksLikeNdjson(piece)) mode = 'ndjson';
    }
    const out: unknown[] = [];
    for (let i = 0; i < piece.length; i++) {
      const ch = piece[i];
      if (mode === 'ndjson') {
        if (ch === '\n') {
          if (record.trim()) out.push(parse(record));
          record = '';
          continue;
        }
        record += ch;
        if (record.length > maxRecord) throw tooLarge();
        continue;
      }
      if (mode === 'after') continue;
      if (mode === 'start') {
        if (/\s/.test(ch)) continue;
        if (ch === '[') {
          mode = 'records';
          continue;
        }
        if (ch === '{') {
          mode = 'root_object';
          depth = 1;
          record = '{';
          continue;
        }
        throw new ImportExtractError(
          'unreadable',
          'No pudimos leer el JSON: debe empezar con una lista ([) o un objeto ({).',
        );
      }
      if (mode === 'root_object') {
        // Looks for the first non-empty array value of the root object
        // (`{"warnings": [], "data": [...]}` reads `data`); meanwhile the
        // object text is kept in case it holds no array (single record).
        const structural = track(ch);
        if (structural && ch === '[' && depth === 1) {
          // Its first element decides: objects or arrays are records,
          // scalars (`"tags": ["x", "y"]`) are a field of a single record.
          mode = 'root_peek';
          record += ch;
          depth = 2;
          continue;
        }
        record += ch;
        if (record.length > maxRecord) throw tooLarge();
        if (!structural) continue;
        if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') {
          depth--;
          if (depth === 0) {
            if (!skippedEmptyArray) out.push(parse(record));
            record = '';
            mode = 'after';
          }
        }
        continue;
      }
      if (mode === 'root_peek') {
        if (/\s/.test(ch)) {
          record += ch;
          if (record.length > maxRecord) throw tooLarge();
          continue;
        }
        if (ch === '{' || ch === '[') {
          mode = 'records';
          depth = 0;
          record = '';
          arrayInRoot = true;
          recordsInArray = 0;
          i--; // the element starts here: read it as a record
          continue;
        }
        if (ch === ']') {
          // Empty array of the root object: keep looking in the object.
          mode = 'root_object';
          depth = 1;
          record += ch;
          skippedEmptyArray = true;
          continue;
        }
        mode = 'root_object'; // a scalar: the array is a plain field
        i--;
        continue;
      }
      // mode 'records': elements of the array, split at depth 0.
      const structural = track(ch);
      if (structural && depth === 0) {
        if (/\s/.test(ch) || ch === ',') {
          if (record.trim()) {
            out.push(parse(record));
            recordsInArray++;
          }
          record = '';
          continue;
        }
        if (ch === ']') {
          if (record.trim()) {
            out.push(parse(record));
            recordsInArray++;
          }
          record = '';
          if (arrayInRoot && recordsInArray === 0) {
            // Empty array of the root object: keep looking in the object.
            mode = 'root_object';
            depth = 1;
            skippedEmptyArray = true;
            continue;
          }
          mode = 'after';
          continue;
        }
      }
      record += ch;
      if (record.length > maxRecord) throw tooLarge();
      if (!structural) continue;
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) {
          out.push(parse(record));
          recordsInArray++;
          record = '';
        }
      }
    }
    for (const item of out) yield item;
  }
  if (mode === 'ndjson') {
    if (record.trim()) yield parse(record);
    return;
  }
  if (mode === 'records' || mode === 'root_object' || mode === 'root_peek') {
    throw new ImportExtractError(
      'unreadable',
      'No pudimos leer el JSON: está incompleto (falta cerrar la lista o el objeto).',
    );
  }
}

/** A first record that names columns: a non-empty array of distinct, non-blank strings. */
function isHeaderArray(record: unknown): record is string[] {
  if (!Array.isArray(record) || record.length === 0) return false;
  if (!record.every((cell) => typeof cell === 'string' && cell.trim() !== '')) {
    return false;
  }
  return new Set(record.map((cell: string) => cell.trim())).size === record.length;
}

/** A row array under the header array; extra cells get `columna N`. */
function positional(row: unknown[], headers: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  row.forEach((value, i) => {
    const key = i < headers.length ? headers[i].trim() : `columna ${i + 1}`;
    out[key] =
      value !== null && typeof value === 'object' ? JSON.stringify(value) : value;
  });
  return out;
}

/** One record → `{column: value}`, nested objects flattened one level. */
function flatten(record: unknown): Record<string, unknown> {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    return { valor: Array.isArray(record) ? JSON.stringify(record) : record };
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record as Record<string, unknown>)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [sub, inner] of Object.entries(value as Record<string, unknown>)) {
        out[`${key}.${sub}`] =
          inner !== null && typeof inner === 'object' ? JSON.stringify(inner) : inner;
      }
    } else {
      out[key] = Array.isArray(value) ? JSON.stringify(value) : value;
    }
  }
  return out;
}

/**
 * Extractor `json` (§3.1 etapa 2, §12.2 «streaming»): records → one table
 * (`table_key = j1`). Columns are the keys in first-seen order; every chunk
 * carries the `headers` known so far and its rows are positional to them (a
 * later chunk may only APPEND columns, so earlier rows stay valid).
 */
export class JsonExtractor implements TabularExtractor {
  readonly key = 'json';

  constructor(private readonly deps: TabularExtractorDeps = {}) {}

  canHandle(src: ImportSourceMeta): boolean {
    return src.format === 'json';
  }

  async *extract(
    input: ExtractorInput,
    ctx: TabularExtractorContext,
  ): AsyncGenerator<TabularChunk> {
    yield* jsonTable(
      jsonRecords(decodeTextStream(openByteSource(input, this.deps, ctx.signal)), ctx.signal),
      input.file_name || 'JSON',
      ctx,
    );
  }
}

export async function* jsonTable(
  records: AsyncIterable<unknown>,
  locator: string,
  ctx: TabularExtractorContext,
): AsyncGenerator<TabularChunk> {
  const maxRows = ctx.whole ? Number.POSITIVE_INFINITY : (ctx.maxRows ?? IMPORT_MAX_ROWS);
  const maxColumns = ctx.whole ? Number.POSITIVE_INFINITY : IMPORT_LIMITS.maxColumnsPerTable;
  const headers: string[] = [];
  const index = new Map<string, number>();
  let rows: unknown[][] = [];
  let firstRow = 1;
  let total = 0;
  let withValue = 0;
  let warned = false;
  /** `[["sku", "precio"], ["A", 1]]`: the first array names the columns. */
  let arrayHeaders: string[] | null = null;
  let first = true;
  for await (const record of records) {
    if (first) {
      first = false;
      if (isHeaderArray(record)) {
        arrayHeaders = record;
        continue;
      }
    }
    total++;
    if (total > maxRows) continue; // only the count goes on
    const flat =
      arrayHeaders && Array.isArray(record)
        ? positional(record, arrayHeaders)
        : flatten(record);
    const row: unknown[] = [];
    for (const [key, value] of Object.entries(flat)) {
      let at = index.get(key);
      if (at === undefined) {
        if (headers.length >= maxColumns) {
          if (!warned) {
            warned = true;
            ctx.onWarning?.({
              code: 'columns_truncated',
              locator,
              message: `${locator} tiene más de ${maxColumns} campos; se leyeron los primeros ${maxColumns}.`,
            });
          }
          continue;
        }
        at = headers.length;
        index.set(key, at);
        headers.push(key);
      }
      while (row.length < at) row.push('');
      row[at] = value ?? '';
    }
    if (!isBlankRow(row)) withValue++;
    rows.push(row);
    if (rows.length === IMPORT_EXTRACT_CHUNK_ROWS) {
      yield { table_key: 'j1', locator, headers: [...headers], rows, first_row_number: firstRow, done: false };
      firstRow += rows.length;
      rows = [];
    }
  }
  if (total > maxRows) throw new ImportRowLimitError(total, maxRows);
  yield { table_key: 'j1', locator, headers: [...headers], rows, first_row_number: firstRow, done: true, value_rows: withValue };
}

/** Cheap count of a JSON source: records, nothing kept. */
export async function countJsonRecords(
  text: AsyncIterable<string>,
  signal?: AbortSignal,
): Promise<number> {
  let n = 0;
  let first = true;
  for await (const record of jsonRecords(text, signal)) {
    // Same rule as `jsonTable`: a leading header array is no row.
    if (first && isHeaderArray(record)) {
      first = false;
      continue;
    }
    first = false;
    n++;
  }
  return n;
}
