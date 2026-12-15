import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import type {
  ExtractorInput,
  ImportSourceMeta,
} from '../../contracts/import-target-handler.types';
import type { RawTableChunk } from '../../contracts/imports-contract';
import {
  SNIFF_BYTES,
  decodeTextStream,
  detectDelimiter,
  openByteSource,
  throwIfAborted,
} from './byte-source';
import { extractDelimitedText } from './csv-stream.extractor';
import {
  IMPORT_EXTRACT_CHUNK_ROWS,
  IMPORT_FREE_TEXT_HEADER,
  freeTextTooLongError,
  splitImportFreeText,
} from './tabular-limits';
import type {
  TabularExtractor,
  TabularExtractorContext,
  TabularExtractorDeps,
} from './tabular-extract.types';

/** Table key of a free-text source (read by L, §7.2). */
export const FREE_TEXT_TABLE_KEY = 'text1';

/**
 * Free text → one table of batches for L: a single column
 * (`IMPORT_FREE_TEXT_HEADER`), one batch per row, cut on line breaks at
 * `IMPORT_LIMITS.freeTextBatchChars`. Above `freeTextMaxChars` the source
 * fails with «Conviértelo a tabla o divídelo» (§12.1).
 */
export function* freeTextChunks(text: string, locator: string): Generator<RawTableChunk> {
  const batches = splitImportFreeText(text);
  let at = 0;
  do {
    const rows = batches.slice(at, at + IMPORT_EXTRACT_CHUNK_ROWS).map((b) => [b]);
    yield {
      table_key: FREE_TEXT_TABLE_KEY,
      locator,
      headers: [IMPORT_FREE_TEXT_HEADER],
      rows,
      first_row_number: at + 1,
      done: at + IMPORT_EXTRACT_CHUNK_ROWS >= batches.length,
    };
    at += IMPORT_EXTRACT_CHUNK_ROWS;
  } while (at < batches.length);
}

/**
 * Reads a text stream up to the free-text cap. Stops reading (and fails) as
 * soon as the cap is passed, so a 25 MB `.txt` is never held in memory.
 */
async function readBoundedText(
  stream: AsyncIterable<string>,
  signal?: AbortSignal,
): Promise<string> {
  let text = '';
  for await (const piece of stream) {
    throwIfAborted(signal);
    text += piece;
    if (text.length > IMPORT_LIMITS.freeTextMaxChars) {
      throw freeTextTooLongError(text.length);
    }
  }
  return text;
}

/**
 * Extractor `text` (§3.1 etapa 2): pasted text and `.txt`. A text whose
 * first lines share a delimiter (`,` `;` tab `|`) is a table and goes through
 * the same streaming CSV parser (D19: «txt delimitado» exported by other
 * systems needs no extra step); otherwise it is free text for L.
 */
export class TextExtractor implements TabularExtractor {
  readonly key = 'text';

  constructor(private readonly deps: TabularExtractorDeps = {}) {}

  canHandle(src: ImportSourceMeta): boolean {
    return src.format === 'text';
  }

  async *extract(
    input: ExtractorInput,
    ctx: TabularExtractorContext,
  ): AsyncGenerator<RawTableChunk> {
    const locator = input.file_name || 'Texto';
    const iterator = decodeTextStream(openByteSource(input, this.deps, ctx.signal))[
      Symbol.asyncIterator
    ]();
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
    async function* rest(): AsyncGenerator<string> {
      if (sample) yield sample;
      if (finished) return;
      while (true) {
        const next = await iterator.next();
        if (next.done) return;
        yield next.value;
      }
    }
    const delimiter = detectDelimiter(sample);
    if (delimiter) {
      yield* extractDelimitedText(rest(), { table_key: 's1', locator, delimiter }, ctx);
      return;
    }
    yield* freeTextChunks(await readBoundedText(rest(), ctx.signal), locator);
  }
}
