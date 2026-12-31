import type { Readable } from 'node:stream';
import {
  IMPORT_DETECT_SAMPLE_BYTES,
  detectImportFile,
  fileExtension,
  type DetectedImportFile,
} from '@common/ai-ingest/ingest-file.detector';
import type { ExtractorInput } from '../../contracts/import-target-handler.types';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import { throwIfAborted } from './byte-source';
import { ImportExtractError, assertImportSourceSize, assertImportWholeSize, importWholeMaxBytes } from './tabular-limits';

/** What a big file is read with: never `downloadFile`, which brings it whole. */
export interface LargeSourceStorage {
  downloadStream(key: string): Promise<{ body: Readable; size: number | null }>;
  downloadHead(key: string, length: number): Promise<{ body: Buffer; size: number }>;
}

export interface LargeSource {
  detected: DetectedImportFile;
  size_bytes: number;
  /** A text goes by as it arrives; a workbook is held once, compressed, for its thread. */
  input: Pick<ExtractorInput, 'buffer' | 's3_key'>;
}

const TEXT_EXTENSIONS: readonly string[] = ['csv', 'tsv', 'txt'];
const CUT_MESSAGE = 'El archivo guardado llegó incompleto. Intenta de nuevo.';

/** Files the analysis cannot hold in memory: they are only read by parts. */
export const isLargeImportFile = (sizeBytes: number): boolean => sizeBytes > IMPORT_LIMITS.maxBytesByFormat.sheet;

/**
 * Of those, the ones {@link openLargeSource} opens: texts and workbooks. A ZIP
 * or a PDF has its own cap, over that one, and is read as always.
 */
export const isReadByParts = (fileName: string, sizeBytes: number): boolean =>
  isLargeImportFile(sizeBytes) && importWholeMaxBytes(fileName) > IMPORT_LIMITS.maxBytesByFormat.sheet;

/**
 * Opens a stored file to read it whole, without the staging and without the
 * caps of the analysis (§18.2, u6-12). `null`: nobody reads that format.
 *
 * Its class is read from its first bytes when it is a text. A workbook is a
 * ZIP, whose directory is at its end: it is brought once, into the memory its
 * thread reads too, and never copied.
 */
export async function openLargeSource(
  s3: LargeSourceStorage,
  key: string,
  file: { file_name: string; mime?: string | null },
  signal?: AbortSignal,
): Promise<LargeSource | null> {
  const head = await s3.downloadHead(key, IMPORT_DETECT_SAMPLE_BYTES);
  throwIfAborted(signal);
  assertImportWholeSize(file.file_name, head.size);
  const detect = (buffer: Buffer) =>
    detectImportFile({ buffer, originalName: file.file_name, mimeType: file.mime ?? undefined });
  if (TEXT_EXTENSIONS.includes(fileExtension(file.file_name))) {
    const detected = detect(head.body);
    if (detected?.sheetFormat === 'csv') return { detected, size_bytes: head.size, input: { s3_key: key } };
  }
  const buffer = await downloadShared(s3, key, head.size, signal);
  const detected = detect(buffer);
  if (!detected) return null;
  // A text renamed as a workbook, or the other way round: each class keeps its own cap.
  if (detected.sheetFormat === 'xlsx') assertImportWholeSize('.xlsx', buffer.length);
  else assertImportSourceSize(detected.detected_class, buffer.length);
  return { detected, size_bytes: buffer.length, input: { buffer } };
}

/** The bytes of a file straight into the memory its thread reads (`sharedBytes` would hold them twice). */
async function downloadShared(s3: LargeSourceStorage, key: string, size: number, signal?: AbortSignal): Promise<Buffer> {
  const shared = Buffer.from(new SharedArrayBuffer(size));
  const { body } = await s3.downloadStream(key);
  let at = 0;
  try {
    for await (const piece of body) {
      throwIfAborted(signal);
      const bytes = piece as Buffer;
      if (at + bytes.length > size) throw new Error(CUT_MESSAGE);
      shared.set(bytes, at);
      at += bytes.length;
    }
  } finally {
    body.destroy();
  }
  if (at !== size) throw new Error(CUT_MESSAGE);
  return shared;
}

/** A file over the cap of what is kept, by rows. */
export function assertWholeRows(rows: number, max: number): void {
  if (rows <= max) return;
  throw new ImportExtractError(
    'file_too_large',
    `El archivo tiene más de ${String(max).replace(/\B(?=(\d{3})+(?!\d))/g, '.')} filas, el máximo para guardarlo. Divídelo en archivos más pequeños.`,
  );
}
