import * as AdmZip from 'adm-zip';
import { inflateRawSync } from 'zlib';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import {
  ImportExtractError,
  tooManySheetsError,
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

export function readZipDirectory(buffer: Buffer): ZipDirectoryEntry[] {
  let entries: AdmZip.IZipEntry[];
  try {
    entries = new AdmZip(buffer).getEntries();
  } catch {
    throw new ImportExtractError(
      'unreadable',
      'No pudimos abrir el archivo: su contenido comprimido está dañado. Vuelve a guardarlo e inténtalo otra vez.',
    );
  }
  return entries.map((entry) => ({
    name: entry.entryName,
    declared: Math.max(0, Number(entry.header.size) || 0),
    compressed: Math.max(0, Number(entry.header.compressedSize) || 0),
    isDirectory: entry.isDirectory,
    entry,
  }));
}

/** Sum of declared sizes; throws past `xlsxMaxUncompressedBytes` or on a lying 0-byte deflate header. */
export function assertZipDeclaredFits(entries: ZipDirectoryEntry[]): number {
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
  if (declared > IMPORT_LIMITS.xlsxMaxUncompressedBytes) {
    throw uncompressedTooLargeError(declared);
  }
  return declared;
}

/**
 * Pre-check of a workbook in a ZIP container (xlsx, ods): declared
 * uncompressed size ≤ `IMPORT_XLSX_MAX_UNCOMPRESSED_BYTES` and at most
 * `maxSheetsPerWorkbook` sheets. Nothing is inflated.
 */
export function assertWorkbookFits(buffer: Buffer): void {
  const entries = readZipDirectory(buffer);
  assertZipDeclaredFits(entries);
  const sheets = entries.filter((e) =>
    /^xl\/worksheets\/[^/]+\.xml$/i.test(e.name),
  ).length;
  if (sheets > IMPORT_LIMITS.maxSheetsPerWorkbook) {
    throw tooManySheetsError(sheets);
  }
}

/**
 * Inflates one entry with an output cap of its declared size (and of
 * `maxBytes`): an entry that inflates past what it declared is a bomb.
 */
export function inflateZipEntry(item: ZipDirectoryEntry, maxBytes: number): Buffer {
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
      data = inflateRawSync(raw, { maxOutputLength: Math.max(1, item.declared) });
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
