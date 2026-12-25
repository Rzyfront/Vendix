import { readZipDirectory, type ZipDirectoryEntry } from './zip-guard';

/**
 * ZIP of product images: one folder per SKU (u3-17). Reads only the ZIP
 * directory, inflates nothing and does not use AI: the extractor lists what
 * it finds here as a table and the load looks the images up again by path.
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
/** Free text: next to the photos of a folder it is a note about them, not data to import. */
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

/** The images of the ZIP by folder and name, or `null` when it is a ZIP of something else. */
export function readProductImagesZip(buffer: Buffer): ProductImagesZip | null {
  const files = readZipDirectory(buffer).filter((e) => !e.isDirectory && !NOISE.test(e.name));
  const inFolder = files.filter((e) => IMAGE_NAME.test(e.name) && e.name.split('/')[0] !== '' && e.name.includes('/'));
  const withPhotos = (name: string): boolean => {
    const folder = name.slice(0, name.lastIndexOf('/') + 1);
    return folder !== '' && inFolder.some((e) => e.name.startsWith(folder));
  };
  const isNote = (name: string): boolean => NOTES_NAME.test(name) || (FREE_TEXT_NAME.test(name) && withPhotos(name));
  if (files.some((e) => DATA_NAME.test(e.name) && !isNote(e.name))) return null;

  const parts = inFolder.map((e) => e.name.split('/'));
  const wrapped = new Set(parts.map((p) => p[0])).size === 1 && parts.every((p) => p.length >= 3);

  const images: ProductImageEntry[] = [];
  const taken = new Set<ZipDirectoryEntry>();
  const paths = new Set<string>();
  inFolder.forEach((entry, i) => {
    const folder = imagePathKey(parts[i][wrapped ? 1 : 0]);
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
    skipped: files.filter((e) => !taken.has(e) && !NOTES_NAME.test(e.name)).map((e) => e.name),
  };
}
