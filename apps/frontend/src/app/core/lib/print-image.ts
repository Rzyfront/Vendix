/**
 * QUI-1200 (S3, S4, S5, D5-D7, D10) — «Imagen» block of the print editor.
 *
 * Mirror of `apps/backend/src/domains/store/print-formats/lib/print-image.ts`
 * and `print-fiscal-images.ts`: the editor offers exactly the ranges the
 * backend accepts on save and prints with, so a value chosen here never
 * changes on paper.
 */
import type { PrintFormatType } from '../models/print-formats.model';

/** Section type of the «Imagen» block. */
export const PRINT_IMAGE_SECTION_TYPE = 'image';

export const PRINT_IMAGE_MIN_WIDTH_MM = 5;
export const PRINT_IMAGE_MAX_WIDTH_MM = 200;
export const PRINT_IMAGE_DEFAULT_WIDTH_MM = 40;
export const PRINT_IMAGE_MIN_OPACITY = 5;
export const PRINT_IMAGE_MAX_OPACITY = 100;
export const PRINT_WATERMARK_MAX_OPACITY = 30;
export const PRINT_WATERMARK_DEFAULT_OPACITY = 10;
export const PRINT_IMAGE_MAX_PER_FORMAT = 8;
export const PRINT_IMAGE_ALT_MAX_LENGTH = 120;

/** Fiscal formats (`FISCAL_FORMATS` of the backend): watermark at most 15 %. */
export const PRINT_FISCAL_FORMAT_TYPES: ReadonlySet<string> = new Set<PrintFormatType>([
  'fiscal_electronic_invoice',
  'fiscal_credit_note',
  'pos_electronic_invoice',
]);
export const PRINT_FISCAL_WATERMARK_MAX_OPACITY = 15;

/** Files accepted by the print gallery (D7): no SVG nor AVIF. */
export const PRINT_IMAGE_MIMES: readonly string[] = ['image/png', 'image/jpeg', 'image/webp'];
export const PRINT_IMAGE_ACCEPT = PRINT_IMAGE_MIMES.join(',');
export const PRINT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const PRINT_IMAGE_FILE_RULE_MESSAGE = 'Solo PNG, JPG o WebP de hasta 5 MB.';

export function isFiscalPrintFormat(formatType: string | null | undefined): boolean {
  return !!formatType && PRINT_FISCAL_FORMAT_TYPES.has(formatType);
}

/**
 * Checks a file before uploading it: `null` when it can go, the message to
 * show otherwise. The backend checks the same rules (and the magic bytes)
 * again; this only spares a useless upload.
 */
export function printImageFileProblem(file: Pick<File, 'type' | 'size'>): string | null {
  if (!PRINT_IMAGE_MIMES.includes(file.type)) return PRINT_IMAGE_FILE_RULE_MESSAGE;
  if (file.size <= 0 || file.size > PRINT_IMAGE_MAX_BYTES) return PRINT_IMAGE_FILE_RULE_MESSAGE;
  return null;
}

/**
 * `order` 1..n following the list, so the print follows what the editor
 * shows. Moving a block and deleting one renumber the same way.
 */
export function renumberPrintSections<T extends { order?: number }>(sections: readonly T[]): T[] {
  return sections.map((section, index) => ({ ...section, order: index + 1 }));
}
