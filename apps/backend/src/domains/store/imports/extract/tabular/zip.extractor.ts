import { detectImportFile } from '@common/ai-ingest/ingest-file.detector';
import { IMPORT_LIMITS, IMPORT_MAX_ROWS } from '../../contracts/import-decisions';
import type {
  ExtractorInput,
  ImportSourceMeta,
} from '../../contracts/import-target-handler.types';
import type { RawTableChunk } from '../../contracts/imports-contract';
import { readWholeSource, throwIfAborted } from './byte-source';
import { isBlankRow } from './csv-stream.extractor';
import {
  IMPORT_FREE_TEXT_HEADER,
  ImportExtractError,
  ImportRowLimitError,
  importMaxBytesFor,
} from './tabular-limits';
import type {
  TabularExtractor,
  TabularExtractorContext,
  TabularExtractorDeps,
} from './tabular-extract.types';
import {
  assertZipDeclaredFits,
  inflateZipEntry,
  readZipDirectory,
} from './zip-guard';

/** Classes a ZIP entry may hold here; images and PDF belong to u3-17 / u4. */
const TABULAR_ENTRY_CLASSES = new Set(['sheet', 'json', 'text', 'docx', 'xml']);

const TABULAR_ENTRY_NAME = /\.(csv|tsv|txt|xlsx|xlsm|xls|ods|json|xml|docx)$/i;
const NESTED_ARCHIVE_NAME = /\.(zip|rar|7z|gz|tgz|tar)$/i;

function nestedArchive(name: string): ImportExtractError {
  return new ImportExtractError(
    'nested_archive',
    `El ZIP trae otro archivo comprimido («${name}»). Descomprímelo y sube los archivos directamente.`,
  );
}

function tooManyFiles(): ImportExtractError {
  return new ImportExtractError(
    'too_many_files',
    `El ZIP trae más de ${IMPORT_LIMITS.maxFilesPerRun} tablas. Sube como máximo ${IMPORT_LIMITS.maxFilesPerRun} archivos por importación.`,
  );
}

/** Finder / OS noise that is never data. */
const isNoise = (name: string): boolean =>
  name.startsWith('__MACOSX/') ||
  name.split('/').some((part) => part.startsWith('.')) ||
  /(^|\/)(Thumbs\.db|desktop\.ini)$/i.test(name);

export type ExtractorResolver = (meta: ImportSourceMeta) => TabularExtractor | null;

/**
 * Extractor `zip` (§3.1 etapa 2): a ZIP of tabular files (CSV, Excel, JSON,
 * Word, XML exported together by another system, D19). Before inflating
 * anything the central directory is checked: declared total ≤
 * `IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES` and at most `maxFilesPerRun` tabular
 * entries. Each entry is inflated with an output cap equal to its declared
 * size (a lying header is a bomb) and handed to the extractor of its detected
 * class; nested archives are refused. Tables are renamed `z<n>-<key>` (valid
 * opaque `table_key` for `importSheetRowRef`) with locator `<entry> · <table>`,
 * and the row cap is shared by all entries.
 * Images and PDF inside a ZIP are skipped with a warning (serials and images
 * by SKU are u3-17).
 */
export class ZipExtractor implements TabularExtractor {
  readonly key = 'zip';

  constructor(
    private readonly resolve: ExtractorResolver,
    private readonly deps: TabularExtractorDeps = {},
  ) {}

  canHandle(src: ImportSourceMeta): boolean {
    return src.format === 'zip';
  }

  async *extract(
    input: ExtractorInput,
    ctx: TabularExtractorContext,
  ): AsyncGenerator<RawTableChunk> {
    const buffer = await readWholeSource(
      input,
      this.deps,
      IMPORT_LIMITS.maxBytesByFormat.zip,
      ctx.signal,
    );
    const entries = readZipDirectory(buffer).filter(
      (e) => !e.isDirectory && !isNoise(e.name),
    );
    assertZipDeclaredFits(entries);

    // File count by name first: nothing is inflated for a ZIP with too many.
    const tabularByName = entries.filter((e) => TABULAR_ENTRY_NAME.test(e.name));
    if (tabularByName.length > IMPORT_LIMITS.maxFilesPerRun) {
      throw tooManyFiles();
    }

    const maxRows = ctx.maxRows ?? IMPORT_MAX_ROWS;
    let dataRows = 0;
    let tables = 0;
    let index = 0;
    // One entry inflated at a time: memory holds a single entry.
    for (const item of entries) {
      throwIfAborted(ctx.signal);
      if (NESTED_ARCHIVE_NAME.test(item.name)) throw nestedArchive(item.name);
      const data = inflateZipEntry(item, IMPORT_LIMITS.xlsxMaxUncompressedBytes);
      const detected = detectImportFile({ buffer: data, originalName: item.name });
      if (detected?.detected_class === 'zip') throw nestedArchive(item.name);
      if (!detected || !TABULAR_ENTRY_CLASSES.has(detected.detected_class)) {
        ctx.onWarning?.({
          code: 'zip_entry_skipped',
          locator: item.name,
          message: `«${item.name}» no es una tabla y no se importa desde el ZIP. Súbelo aparte si lo necesitas.`,
        });
        continue;
      }
      if (++tables > IMPORT_LIMITS.maxFilesPerRun) throw tooManyFiles();
      if (data.length > importMaxBytesFor(detected.detected_class)) {
        throw new ImportExtractError(
          'file_too_large',
          `«${item.name}» es más grande de lo permitido para su tipo. Súbelo aparte o divídelo.`,
        );
      }
      const meta: ImportSourceMeta = {
        source_id: input.source_id,
        file_name: item.name,
        mime: detected.mime,
        format: detected.format,
        size_bytes: data.length,
      };
      const extractor = this.resolve(meta);
      if (!extractor) continue;
      index++;
      const withRows = new Set<string>();
      const before = dataRows;
      try {
        for await (const chunk of extractor.extract(
          { ...meta, buffer: data },
          { ...ctx, maxRows: Math.max(0, maxRows - dataRows) },
        )) {
          const isFreeText = chunk.headers?.[0] === IMPORT_FREE_TEXT_HEADER;
          const isStructural = Array.isArray(chunk.headers) && !isFreeText;
          if (!isFreeText) {
            for (const row of chunk.rows) {
              if (isBlankRow(row)) continue;
              // Structural tables (JSON, XML, UBL) carry headers separately: every
              // non-blank row is data. Otherwise the first non-blank row is header.
              if (isStructural || withRows.has(chunk.table_key)) dataRows++;
              else withRows.add(chunk.table_key);
            }
          }
          yield {
            ...chunk,
            table_key: `z${index}-${chunk.table_key}`,
            locator: `${item.name} · ${chunk.locator}`,
          };
        }
      } catch (error) {
        if (error instanceof ImportRowLimitError) {
          throw new ImportRowLimitError(before + error.rows, maxRows);
        }
        throw error;
      }
    }
  }
}
