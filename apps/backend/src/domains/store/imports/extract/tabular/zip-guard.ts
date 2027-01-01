// `import * as` no sirve aquí: la imagen de Docker compila con swc, que lo vuelve
// un objeto y `new AdmZip()` falla (todo .xlsx saldría «dañado»).
import AdmZip = require('adm-zip');
import { promisify } from 'util';
import { constants, inflateRaw, inflateRawSync } from 'zlib';

import { IMPORT_ARCHIVE_MAX_UNCOMPRESSED_BYTES, IMPORT_LIMITS } from '../../contracts/import-decisions';
import {
  IMPORT_ZIP_MAX_ENTRIES,
  ImportExtractError,
  tooManySheetsError,
  tooManyZipEntriesError,
  uncompressedTooLargeError,
} from './tabular-limits';

/**
 * ZIP checks made BEFORE anything is inflated (§3.2, B3 of the Vexi
 * extractor): the central directory says how big every entry claims to be,
 * so a bomb is refused in milliseconds. Entries are later inflated with an
 * output cap equal to their declared size, so a lying header cannot expand
 * past it either.
 */
export interface ZipDirectoryEntry {
  name: string;
  /** Uncompressed size the directory declares. */
  declared: number;
  compressed: number;
  isDirectory: boolean;
  entry: AdmZip.IZipEntry;
}

const BOMB_MESSAGE =
  'Este archivo comprimido declara un contenido mucho mayor del que realmente trae (posible archivo malicioso). No lo podemos abrir.';

export function zipBombError(): ImportExtractError {
  return new ImportExtractError('zip_bomb', BOMB_MESSAGE);
}

const DAMAGED_MESSAGE =
  'No pudimos abrir el archivo: su contenido comprimido está dañado. Vuelve a guardarlo e inténtalo otra vez.';

/**
 * Reads the central directory, but only after its entry count passed
 * `IMPORT_ZIP_MAX_ENTRIES` (§11.2). `new AdmZip(buffer)` reads only the end
 * of central directory record (ZIP64 included; `readEntries` is off by
 * default), so `getEntryCount()` is the very count AdmZip would then walk —
 * a bomb of many empty entries is refused before any entry is built.
 */
export function readZipDirectory(buffer: Buffer): ZipDirectoryEntry[] {
  let zip: AdmZip;
  let count: number;
  try {
    zip = new AdmZip(buffer, { readEntries: false });
    count = Number(zip.getEntryCount());
  } catch {
    throw new ImportExtractError('unreadable', DAMAGED_MESSAGE);
  }
  if (!Number.isFinite(count) || count > IMPORT_ZIP_MAX_ENTRIES) {
    throw tooManyZipEntriesError(count);
  }
  let entries: AdmZip.IZipEntry[];
  try {
    entries = zip.getEntries();
  } catch {
    throw new ImportExtractError('unreadable', DAMAGED_MESSAGE);
  }
  return entries.map((entry) => ({
    name: entry.entryName,
    declared: Math.max(0, Number(entry.header.size) || 0),
    compressed: Math.max(0, Number(entry.header.compressedSize) || 0),
    isDirectory: entry.isDirectory,
    entry,
  }));
}

/**
 * Sum of declared sizes; throws past `xlsxMaxUncompressedBytes` (with
 * `tooLarge`'s message) or on a lying 0-byte deflate header.
 */
export function assertZipDeclaredFits(
  entries: ZipDirectoryEntry[],
  tooLarge: (declared: number) => ImportExtractError = uncompressedTooLargeError,
  maxBytes: number = IMPORT_LIMITS.xlsxMaxUncompressedBytes,
): number {
  for (const e of entries) {
    if (
      !e.isDirectory &&
      Number(e.entry.header.method) === 8 &&
      e.declared === 0 &&
      e.compressed > 2
    ) {
      throw zipBombError();
    }
  }
  const declared = entries.reduce((sum, e) => sum + e.declared, 0);
  if (declared > maxBytes) {
    throw tooLarge(declared);
  }
  return declared;
}

/**
 * Pre-check of a workbook in a ZIP container (xlsx, ods): declared
 * uncompressed size ≤ `IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES` and at most
 * `maxSheetsPerWorkbook` sheets. Read `whole` it has any number of sheets and
 * the size of the archive: an xlsx is read by parts, and the thread refuses
 * one that is not when it goes past the cap above. Nothing is inflated.
 */
export function assertWorkbookFits(buffer: Buffer, whole = false): void {
  const entries = readZipDirectory(buffer);
  const byParts = whole && entries.some((e) => /^xl\/workbook\.xml$/i.test(e.name));
  assertZipDeclaredFits(entries, uncompressedTooLargeError, byParts ? IMPORT_ARCHIVE_MAX_UNCOMPRESSED_BYTES : undefined);
  if (whole) return;
  const sheets = entries.filter((e) =>
    /^xl\/worksheets\/[^/]+\.xml$/i.test(e.name),
  ).length;
  if (sheets > IMPORT_LIMITS.maxSheetsPerWorkbook) {
    throw tooManySheetsError(sheets);
  }
}

/** What {@link zipEntryHead} opens, compressed and inflated: a bomb gives `null`. */
const HEAD_COMPRESSED_BYTES = 8 * 1024;
const HEAD_MAX_BYTES = 256 * 1024;

/**
 * The first bytes of an entry, to tell what it is without opening it whole.
 * `null` when it is encrypted, damaged, inflates far more than a text does or
 * uses another compression.
 */
export function zipEntryHead({ entry }: ZipDirectoryEntry): Buffer | null {
  const method = Number(entry.header.method);
  if ((Number(entry.header.flags) & 1) === 1 || (method !== 0 && method !== 8)) return null;
  try {
    const raw = entry.getCompressedData().subarray(0, HEAD_COMPRESSED_BYTES);
    return method === 0 ? raw : inflateRawSync(raw, { finishFlush: constants.Z_SYNC_FLUSH, maxOutputLength: HEAD_MAX_BYTES });
  } catch {
    return null;
  }
}

const inflateRawAsync = promisify(inflateRaw);

/**
 * Inflates one entry with an output cap of its declared size (and of
 * `maxBytes`): an entry that inflates past what it declared is a bomb.
 * zlib runs on the libuv pool, never on the job's event loop.
 */
export async function inflateZipEntry(
  item: ZipDirectoryEntry,
  maxBytes: number,
): Promise<Buffer> {
  if (item.declared > maxBytes) throw uncompressedTooLargeError(item.declared);
  const method = Number(item.entry.header.method);
  // General-purpose flag bit 0 (and AES, method 99): encrypted entry.
  if ((Number(item.entry.header.flags) & 1) === 1 || method === 99) {
    throw new ImportExtractError(
      'unsupported',
      `«${item.name}» está protegido con contraseña. Quítale la contraseña y súbelo otra vez.`,
    );
  }
  const raw = item.entry.getCompressedData();
  let data: Buffer;
  if (method === 0) {
    data = raw;
  } else if (method === 8) {
    try {
      data = await inflateRawAsync(raw, {
        maxOutputLength: Math.max(1, item.declared),
      });
    } catch (error) {
      if ((error as { code?: string })?.code === 'ERR_BUFFER_TOO_LARGE') {
        throw zipBombError();
      }
      throw new ImportExtractError(
        'unreadable',
        `No pudimos descomprimir «${item.name}»: está dañado.`,
      );
    }
  } else {
    throw new ImportExtractError(
      'unsupported',
      `«${item.name}» usa una compresión que no soportamos. Vuelve a comprimirlo con la opción normal (ZIP).`,
    );
  }
  if (data.length !== item.declared) throw zipBombError();
  return data;
}
