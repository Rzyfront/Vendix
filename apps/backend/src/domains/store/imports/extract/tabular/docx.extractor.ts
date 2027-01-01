import { IMPORT_LIMITS, IMPORT_MAX_ROWS } from '../../contracts/import-decisions';
import type {
  ExtractorInput,
  ImportSourceMeta,
} from '../../contracts/import-target-handler.types';
import type { RawTableChunk } from '../../contracts/imports-contract';
import { fileExtension } from '@common/ai-ingest/ingest-file.detector';
import { readWholeSource } from './byte-source';
import type { ImportParseSemaphore } from './parse-semaphore';
import { assertImportSourceSize, freeTextTooLongError } from './tabular-limits';
import type {
  TabularExtractor,
  TabularExtractorContext,
  TabularExtractorDeps,
} from './tabular-extract.types';
import { TabularWorkerOutcome, runTabularWorker, wholeFileOptions } from './tabular-worker';
import { freeTextChunks } from './text.extractor';
import { assertZipDeclaredFits, readZipDirectory } from './zip-guard';

export const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document';

/** Declared-size check of the Word container before anything is inflated. */
export function preCheckDocx(buffer: Buffer): void {
  assertImportSourceSize('docx', buffer.length);
  assertZipDeclaredFits(readZipDirectory(buffer));
}

/**
 * Extractor `docx` (§3.1 etapa 2, D10): a Word file is parsed in the parse
 * thread (same semaphore, heap and time limits as a workbook). Each top-level
 * table (`w:tbl`) is one table (`table_key = t<n>`, «Tabla n»), its first row
 * usually the header; a document without tables is free text for L, with the
 * same cap and batches as pasted text.
 */
export class DocxExtractor implements TabularExtractor {
  readonly key = 'docx';

  constructor(
    private readonly deps: TabularExtractorDeps = {},
    private readonly options: { semaphore?: ImportParseSemaphore } = {},
  ) {}

  canHandle(src: ImportSourceMeta): boolean {
    return (
      src.format === 'text' &&
      (src.mime === DOCX_MIME ||
        (fileExtension(src.file_name) === 'docx' && !src.mime.startsWith('text/')))
    );
  }

  async *extract(
    input: ExtractorInput,
    ctx: TabularExtractorContext,
  ): AsyncGenerator<RawTableChunk> {
    const buffer = await readWholeSource(
      input,
      this.deps,
      IMPORT_LIMITS.maxBytesByFormat.text,
      ctx.signal,
    );
    preCheckDocx(buffer);
    let outcome: TabularWorkerOutcome | null = null;
    yield* runTabularWorker(
      {
        mode: 'docx',
        bytes: buffer,
        signal: ctx.signal,
        onWarning: ctx.onWarning,
        semaphore: this.options.semaphore,
        options: { emit: true, maxRows: ctx.maxRows ?? IMPORT_MAX_ROWS, ...wholeFileOptions(ctx) },
      },
      (o) => (outcome = o),
    );
    const payload = (outcome as TabularWorkerOutcome | null)?.payload;
    if (payload?.outside_text) {
      ctx.onWarning?.({
        code: 'text_outside_tables',
        locator: input.file_name,
        message: 'El Word trae texto fuera de sus tablas.',
      });
    }
    if (typeof payload?.text === 'string' && payload.text.trim()) {
      const chars = Number(payload.text_chars ?? 0);
      if (chars > IMPORT_LIMITS.freeTextMaxChars) throw freeTextTooLongError(chars);
      yield* freeTextChunks(payload.text, input.file_name || 'Word');
    }
  }
}
