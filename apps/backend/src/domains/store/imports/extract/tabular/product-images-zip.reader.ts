import { inflateRawSync } from 'zlib';
import { decodeText, detectDelimiter } from './byte-source';
import { readZipDirectory, zipEntryHead, type ZipDirectoryEntry } from './zip-guard';

/**
 * ZIP of product images: one folder per SKU (u3-17). Reads the ZIP directory
 * (and the first bytes of a `.txt` next to the photos), opens no image and
 * does not use AI: the extractor lists what it finds here as a table and the
 * load looks the images up again by path.
 *
 * Same rules as today's bulk load (`ProductsBulkImageService`): formats, the
 * OS noise and the single wrapper folder («Fotos/SKU/01.jpg»).
 */

/** Formats today's bulk load accepts. */
export const PRODUCT_IMAGE_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tiff', 'tif', 'heic', 'heif', 'avif', 'svg'] as const;

const IMAGE_NAME = new RegExp(`\\.(${PRODUCT_IMAGE_EXTENSIONS.join('|')})$`, 'i');
/** Data another reader of the importer takes: a ZIP with any of them is not of images. */
const DATA_NAME = /\.(csv|tsv|txt|xlsx|xlsm|xls|ods|json|xml|docx|zip|rar|7z|gz|tgz|tar)$/i;
/** The template's own README and the notes people leave next to the folders. */
const NOTES_NAME = /(^|\/)(readme|leeme|léeme|instrucciones?)[^/]*\.(txt|docx)$/i;
/** What a file with data is called, even next to the photos or with the name of a note. */
const DATA_WORDS = /client|proveed|product|invent|precio|lista|catalog|catálog|emplead|factur|venta|compra|saldo|pedido|contact|socio|miembro|respaldo|backup|export/i;
/** A `.docx` past this size is not a note about a photo. */
const NOTE_MAX_BYTES = 512 * 1024;
/** Free text: it may be a note about the photos of a SKU ({@link isPhotoNote}) or data to import. */
const FREE_TEXT_NAME = /\.(txt|docx)$/i;
const NOISE = /(^|\/)(__MACOSX\/|\.|Thumbs\.db$|desktop\.ini$)/i;

/** Column of the SKU folder. Its key and label never match a column of a sheet. */
export const PRODUCT_IMAGES_ZIP_HEADERS = ['Carpeta (SKU)', 'Ruta en el ZIP'] as const;

export interface ProductImageEntry {
  /** Name of the folder: the SKU. */
  folder: string;
  /** Path in the ZIP as the table shows it ({@link imagePathKey}). */
  path: string;
  entry: ZipDirectoryEntry;
}

export interface ProductImagesZip {
  images: ProductImageEntry[];
  /** Files that are not images of a folder: they are not loaded. */
  skipped: string[];
}

/** A path as a cell of the table keeps it: no outer nor repeated spaces. */
export const imagePathKey = (path: string): string => path.normalize('NFC').replace(/\s+/g, ' ').trim();

/** Lower-case extension without the dot. */
export const imageExtension = (path: string): string => IMAGE_NAME.exec(path)?.[1].toLowerCase() ?? '';

/** Lines of a text with columns, as its extractor would read them. Prose with one comma per line is not. */
function hasColumns(entry: ZipDirectoryEntry): boolean {
  const head = zipEntryHead(entry);
  if (!head) return true;
  const text = decodeText(head);
  const delimiter = detectDelimiter(text);
  return delimiter !== null && (delimiter !== ',' || (text.trim().split(/[\r\n]/)[0].split(',').length > 2));
}

/** Two or more lines, most of them with a number like a document or a phone: a list, even without columns. */
function isListOfNumbers(text: string): boolean {
  const lines = text.split(/[\r\n]+/).filter((line) => line.trim() !== '');
  return lines.length > 1 && lines.filter((line) => /\d(?:[\s.-]?\d){5,}/.test(line)).length * 2 > lines.length;
}

/** A small entry inflated whole, never past what it declares; throws with any other. */
function wholeEntry({ entry, declared, compressed }: ZipDirectoryEntry): Buffer {
  const method = Number(entry.header.method);
  const encrypted = (Number(entry.header.flags) & 1) === 1;
  if (encrypted || (method !== 0 && method !== 8) || Math.max(declared, compressed) > NOTE_MAX_BYTES) throw new Error('not a note');
  const raw = entry.getCompressedData();
  return method === 0 ? raw : inflateRawSync(raw, { maxOutputLength: Math.max(1, declared) });
}

/**
 * Text of a short `.docx` with a line per paragraph, or `null` when it has a
 * table or tabs, or cannot be told: too long to open here, damaged, or not a
 * document.
 */
function docxProse(entry: ZipDirectoryEntry): string | null {
  try {
    const document = readZipDirectory(wholeEntry(entry)).find((inner) => inner.name === 'word/document.xml');
    const xml = document && wholeEntry(document).toString('utf8');
    if (!xml || !xml.includes('</w:document>') || /<w:(tbl|tab)[ />]/.test(xml)) return null;
    return xml.replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, '');
  } catch {
    return null;
  }
}

/** The text says something about a photo and brings no records. */
function isProse(file: ZipDirectoryEntry): boolean {
  if (/\.docx$/i.test(file.name)) {
    const text = docxProse(file);
    return text !== null && !isListOfNumbers(text);
  }
  const head = zipEntryHead(file);
  return head !== null && !hasColumns(file) && !isListOfNumbers(decodeText(head));
}

const baseName = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** A note by its name, wherever it is: «LEEME-clientes.docx» is not one. */
const isNoteByName = (name: string): boolean => NOTES_NAME.test(name) && !DATA_WORDS.test(baseName(name));

/**
 * A free text that is a note about the photos of a SKU. When in doubt it is
 * data, which must never be left out: beside or above the folders of the
 * photos, with the name of a list, with columns, a table or a number per
 * line, one that cannot be opened, or in the only folder with photos (a
 * backup with its logo looks exactly like that).
 */
const isPhotoNote = (file: ZipDirectoryEntry, photoFolders: ReadonlySet<string>): boolean =>
  FREE_TEXT_NAME.test(file.name) &&
  photoFolders.size > 1 &&
  [...photoFolders].some((folder) => file.name.startsWith(folder)) &&
  !DATA_WORDS.test(baseName(file.name)) &&
  isProse(file);

/** The images of the ZIP by folder and name, or `null` when it is a ZIP of something else. */
export function readProductImagesZip(buffer: Buffer): ProductImagesZip | null {
  const files = readZipDirectory(buffer).filter((e) => !e.isDirectory && !NOISE.test(e.name));
  const inFolder = files.filter((e) => IMAGE_NAME.test(e.name) && e.name.split('/')[0] !== '' && e.name.includes('/'));
  const parts = inFolder.map((e) => e.name.split('/'));
  const wrapped = new Set(parts.map((p) => p[0])).size === 1 && parts.every((p) => p.length >= 3);
  const depth = wrapped ? 2 : 1;
  const photoFolders = new Set(parts.map((p) => `${p.slice(0, depth).join('/')}/`));
  if (files.some((e) => DATA_NAME.test(e.name) && !isNoteByName(e.name) && !isPhotoNote(e, photoFolders))) return null;

  const images: ProductImageEntry[] = [];
  const taken = new Set<ZipDirectoryEntry>();
  const paths = new Set<string>();
  inFolder.forEach((entry, i) => {
    const folder = imagePathKey(parts[i][depth - 1]);
    const path = imagePathKey(entry.name);
    if (!folder || paths.has(path)) return;
    paths.add(path);
    taken.add(entry);
    images.push({ folder, path, entry });
  });
  if (images.length === 0) return null;
  images.sort((a, b) => a.folder.localeCompare(b.folder) || a.path.localeCompare(b.path));
  return {
    images,
    skipped: files.filter((e) => !taken.has(e) && !isNoteByName(e.name)).map((e) => e.name),
  };
}
