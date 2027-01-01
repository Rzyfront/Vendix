import { createHash } from 'node:crypto';
import { detectImportFile } from '@common/ai-ingest/ingest-file.detector';
import { importBackupMessage, isImportBackupName } from '../../common/import-scope';
import { IMPORT_LIMITS } from '../../contracts/import-decisions';
import { ImportExtractError } from '../../extract/tabular/tabular-limits';
import { assertZipDeclaredFits, inflateZipEntry, readZipDirectory, type ZipDirectoryEntry } from '../../extract/tabular/zip-guard';

export type AttachmentSkipReason = 'not_pdf_or_image' | 'too_large' | 'empty';

export interface AttachmentFile {
  file_name: string;
  mime: string;
  size: number;
  sha256: string;
  /** Inflates it again: the ZIP was looked at whole before anything is kept. */
  read: () => Promise<Buffer>;
}

export interface AttachmentsZip {
  files: AttachmentFile[];
  skipped: { file_name: string; reason: AttachmentSkipReason }[];
}

const NESTED = /\.(zip|rar|7z|gz|tgz|tar)$/i;
/** The first bytes say what a file is; nothing else of it is looked at. */
const SIGNATURE_BYTES = 4 * 1024;
const MAX_ENTRY_BYTES = Math.max(IMPORT_LIMITS.maxBytesByFormat.pdf, IMPORT_LIMITS.maxBytesByFormat.image);
const MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/heic']);

const isNoise = (name: string): boolean =>
  name.startsWith('__MACOSX/') ||
  name.split('/').some((part) => part.startsWith('.') && !/^\.+$/.test(part)) ||
  /(^|\/)(Thumbs\.db|desktop\.ini)$/i.test(name);

/** A path that leaves its folder: no program that makes a ZIP writes one. */
const leavesItsFolder = (name: string): boolean =>
  // eslint-disable-next-line no-control-regex
  /[\u0000-\u001f]/.test(name) || /^([\\/]|[a-z]:)/i.test(name) || name.split(/[\\/]/).some((part) => /^\.{2,}$/.test(part));

/** As the ZIP has it: the library may have already cleaned the other one. */
const rawName = ({ entry, name }: ZipDirectoryEntry): string => entry.rawEntryName?.toString('utf8') ?? name;

/** Name for the person and for Postgres. */
const baseName = (name: string): string =>
  (name.split(/[\\/]/).pop() ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\ud800-\udfff]/g, '')
    .trim()
    .slice(-255) || 'documento';

/**
 * Every rule of a ZIP of attachments (§11.6, §18.2), before one byte of it is
 * kept: one entry that is not acceptable refuses the whole ZIP. Entries are
 * inflated one at a time and never past the size they declared.
 */
export async function readAttachmentsZip(buffer: Buffer): Promise<AttachmentsZip> {
  const all = readZipDirectory(buffer);
  if (all.some((e) => leavesItsFolder(rawName(e)) || leavesItsFolder(e.name))) {
    throw new ImportExtractError('unsupported', 'El ZIP trae archivos con rutas que no son seguras. Vuelve a comprimir la carpeta y súbelo otra vez.');
  }
  const entries = all.filter((e) => !e.isDirectory && !isNoise(e.name));
  const backup = entries.find((e) => isImportBackupName(e.name));
  if (backup) throw new ImportExtractError('unsupported', importBackupMessage(baseName(backup.name)));
  const nested = entries.find((e) => NESTED.test(e.name));
  if (nested) throw nestedError(nested.name);
  assertZipDeclaredFits(entries, tooBig);

  const files: AttachmentFile[] = [];
  const skipped: AttachmentsZip['skipped'] = [];
  for (const item of entries) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    const file_name = baseName(item.name);
    if (item.declared > MAX_ENTRY_BYTES) {
      skipped.push({ file_name, reason: 'too_large' });
      continue;
    }
    const data = await inflateZipEntry(item, MAX_ENTRY_BYTES);
    if (data.length === 0) {
      skipped.push({ file_name, reason: 'empty' });
      continue;
    }
    const detected = detectImportFile({ buffer: data.subarray(0, SIGNATURE_BYTES) });
    // Whatever its name says: a renamed ZIP is still one.
    if (detected?.detected_class === 'zip') throw nestedError(item.name);
    const mime = detected?.mime ?? '';
    const max = mime === 'application/pdf' ? IMPORT_LIMITS.maxBytesByFormat.pdf : IMPORT_LIMITS.maxBytesByFormat.image;
    if (!MIMES.has(mime)) skipped.push({ file_name, reason: 'not_pdf_or_image' });
    else if (data.length > max) skipped.push({ file_name, reason: 'too_large' });
    else {
      files.push({
        file_name,
        mime,
        size: data.length,
        sha256: createHash('sha256').update(data).digest('hex'),
        read: () => inflateZipEntry(item, MAX_ENTRY_BYTES),
      });
    }
  }
  return { files, skipped };
}

const tooBig = (): ImportExtractError =>
  new ImportExtractError('uncompressed_too_large', `Los documentos del ZIP ocupan más de ${IMPORT_LIMITS.xlsxMaxUncompressedBytes / 1024 / 1024} MB al abrirlo. Repártelos en varios ZIP.`);

const nestedError = (name: string): ImportExtractError =>
  new ImportExtractError('nested_archive', `El ZIP trae otro archivo comprimido («${baseName(name)}»). Descomprímelo y vuelve a comprimir los documentos en un solo ZIP.`);
