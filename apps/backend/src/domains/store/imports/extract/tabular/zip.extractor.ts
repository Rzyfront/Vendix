import {
  DetectedImportFile,
  detectImportFile,
} from '@common/ai-ingest/ingest-file.detector';
import { IMPORT_LIMITS, IMPORT_MAX_ROWS } from '../../contracts/import-decisions';
import type {
  ExtractorInput,
  ImportSourceMeta,
} from '../../contracts/import-target-handler.types';
import {
  PRODUCT_IMAGES_ZIP_HEADERS,
  readProductImagesZip,
} from './product-images-zip.reader';
import { readWholeSource, throwIfAborted } from './byte-source';
import { isBlankRow } from './csv-stream.extractor';
import {
  IMPORT_FREE_TEXT_HEADER,
  ImportExtractError,
  ImportRowLimitError,
  importMaxBytesFor,
  zipUncompressedTooLargeError,
} from './tabular-limits';
import type {
  TabularChunk,
  TabularExtractor,
  TabularExtractorContext,
  TabularExtractorDeps,
} from './tabular-extract.types';
import { importBackupMessage, isImportBackupName } from '../../common/import-scope';
import {
  assertZipDeclaredFits,
  inflateZipEntry,
  readZipDirectory,
} from './zip-guard';

/** Classes a ZIP entry may hold here; a ZIP of images by SKU is `productImagesTable`. */
const TABULAR_ENTRY_CLASSES = new Set(['sheet', 'json', 'text', 'docx', 'xml']);

const TABULAR_ENTRY_NAME = /\.(csv|tsv|txt|xlsx|xlsm|xls|ods|json|xml|docx)$/i;
const NESTED_ARCHIVE_NAME = /\.(zip|rar|7z|gz|tgz|tar)$/i;
/**
 * Attachments an export carries next to its tables (images, PDF, media):
 * skipped by name, never inflated and outside the uncompressed budget.
 */
const MEDIA_ENTRY_NAME =
  /\.(pdf|png|jpe?g|gif|webp|heic|heif|tiff?|bmp|svg|ico|mp3|mp4|m4a|wav|mov|avi)$/i;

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
  name.split('/').some((part) => part !== '.' && part.startsWith('.')) ||
  /(^|\/)(Thumbs\.db|desktop\.ini)$/i.test(name);

export type ExtractorResolver = (meta: ImportSourceMeta) => TabularExtractor | null;

/** Largest size a tabular entry may have (largest tabular class cap). */
const MAX_TABULAR_ENTRY_BYTES = Math.max(
  ...[...TABULAR_ENTRY_CLASSES].map((c) => importMaxBytesFor(c)),
);

function entryTooLarge(name: string): ImportExtractError {
  return new ImportExtractError(
    'file_too_large',
    `«${name}» es más grande de lo permitido para su tipo. Súbelo aparte o divídelo.`,
  );
}

/** One tabular entry of a ZIP, already inflated, checked and detected. */
export interface ZipTabularEntry {
  name: string;
  data: Buffer;
  detected: DetectedImportFile;
}

/**
 * The tabular entries of a ZIP, one inflated at a time, after every guard:
 * the central directory is checked before inflating anything (at most
 * `IMPORT_ZIP_MAX_ENTRIES` entries, declared total of what may be inflated
 * ≤ `IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES`, at most `maxFilesPerRun` tabular
 * entries by name), an entry declaring more than the largest tabular class
 * cap is refused (or skipped, when its name is not tabular) WITHOUT inflating
 * it, each entry inflates with an output cap equal to its declared size (a
 * lying header is a bomb) and nested archives are refused. Shared by the
 * extractor and the cheap count of `uploaded`.
 */
export async function* zipTabularEntries(
  buffer: Buffer,
  onWarning: TabularExtractorContext['onWarning'],
  signal?: AbortSignal,
): AsyncGenerator<ZipTabularEntry> {
  const entries = readZipDirectory(buffer).filter(
    (e) => !e.isDirectory && !isNoise(e.name),
  );
  // Before anything is inflated, however big the backup is.
  const backup = entries.find((e) => isImportBackupName(e.name));
  if (backup) throw new ImportExtractError('unsupported', importBackupMessage(backup.name));
  // Only what may be inflated counts against the uncompressed cap: media
  // attachments are skipped by name below.
  assertZipDeclaredFits(
    entries.filter((e) => !MEDIA_ENTRY_NAME.test(e.name)),
    zipUncompressedTooLargeError,
  );

  // File count by name first: nothing is inflated for a ZIP with too many.
  const tabularByName = entries.filter((e) => TABULAR_ENTRY_NAME.test(e.name));
  if (tabularByName.length > IMPORT_LIMITS.maxFilesPerRun) {
    throw tooManyFiles();
  }

  const skipped = (name: string) =>
    onWarning?.({
      code: 'zip_entry_skipped',
      locator: name,
      message: `«${name}» no es una tabla y no se importa desde el ZIP. Súbelo aparte si lo necesitas.`,
    });

  let tables = 0;
  for (const item of entries) {
    // Inflating runs on the libuv pool; still yield to the event loop between
    // entries, tabular or not, so a ZIP of many small files never blocks it.
    await new Promise<void>((resolve) => setImmediate(resolve));
    throwIfAborted(signal);
    if (NESTED_ARCHIVE_NAME.test(item.name)) throw nestedArchive(item.name);
    if (MEDIA_ENTRY_NAME.test(item.name)) {
      skipped(item.name);
      continue;
    }
    if (item.declared > MAX_TABULAR_ENTRY_BYTES) {
      // Over every tabular cap: never inflated (it could not be read anyway).
      if (TABULAR_ENTRY_NAME.test(item.name)) throw entryTooLarge(item.name);
      skipped(item.name);
      continue;
    }
    const data = await inflateZipEntry(item, MAX_TABULAR_ENTRY_BYTES);
    const detected = detectImportFile({ buffer: data, originalName: item.name });
    if (detected?.detected_class === 'zip') throw nestedArchive(item.name);
    if (!detected || !TABULAR_ENTRY_CLASSES.has(detected.detected_class)) {
      skipped(item.name);
      continue;
    }
    if (++tables > IMPORT_LIMITS.maxFilesPerRun) throw tooManyFiles();
    if (data.length > importMaxBytesFor(detected.detected_class)) {
      throw entryTooLarge(item.name);
    }
    yield { name: item.name, data, detected };
  }
}

/**
 * The table of a ZIP of product images, one folder per SKU (u3-17): a row per
 * image, read from the ZIP directory without inflating anything. `null` for
 * any other ZIP, which keeps its reading.
 */
export function productImagesTable(
  buffer: Buffer,
  onWarning?: TabularExtractorContext['onWarning'],
): (TabularChunk & { headers: string[] }) | null {
  const zip = readProductImagesZip(buffer);
  if (!zip) return null;
  for (const name of zip.skipped) {
    onWarning?.({
      code: 'zip_entry_skipped',
      locator: name,
      message: `«${name}» no es una imagen dentro de una carpeta con el SKU y no se importa.`,
    });
  }
  return {
    table_key: 'images',
    locator: 'Imágenes por SKU',
    headers: [...PRODUCT_IMAGES_ZIP_HEADERS],
    rows: zip.images.map((image) => [image.folder, image.path]),
    first_row_number: 1,
    done: true,
    value_rows: zip.images.length,
  };
}

/**
 * Extractor `zip` (§3.1 etapa 2): a ZIP of tabular files (CSV, Excel, JSON,
 * Word, XML exported together by another system, D19). Entries come from
 * `zipTabularEntries` (every guard before and while inflating) and each one
 * goes to the extractor of its detected class. Tables are renamed `z<n>-<key>` (valid
 * opaque `table_key` for `importSheetRowRef`) with locator `<entry> · <table>`,
 * and the row cap is shared by all entries.
 * Images and PDF next to tables are skipped with a warning; a ZIP with only
 * images in folders is the table of `productImagesTable`.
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
  ): AsyncGenerator<TabularChunk> {
    const buffer = await readWholeSource(
      input,
      this.deps,
      IMPORT_LIMITS.maxBytesByFormat.zip,
      ctx.signal,
    );
    const maxRows = ctx.whole ? Number.POSITIVE_INFINITY : (ctx.maxRows ?? IMPORT_MAX_ROWS);
    const images = productImagesTable(buffer, ctx.onWarning);
    if (images) {
      if (images.rows.length > maxRows) {
        throw new ImportRowLimitError(images.rows.length, maxRows);
      }
      yield images;
      return;
    }
    let dataRows = 0;
    let index = 0;
    // One entry inflated at a time: memory holds a single entry.
    for await (const { name, data, detected } of zipTabularEntries(
      buffer,
      ctx.onWarning,
      ctx.signal,
    )) {
      const meta: ImportSourceMeta = {
        source_id: input.source_id,
        file_name: name,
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
          // A hidden sheet is out of the cap (u6-21a).
          if (!isFreeText && !chunk.hidden) {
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
            locator: `${name} · ${chunk.locator}`,
          };
        }
      } catch (error) {
        if (error instanceof ImportRowLimitError) {
          throw new ImportRowLimitError(before + error.rows, maxRows, error.atLeast);
        }
        throw error;
      }
    }
  }
}
