/**
 * QUI-1200 (S3, S4, D3, D7) — images of the print formats.
 *
 * Print images live in the store gallery (`store_app_media`, D3). A print
 * definition never stores a URL: an `image` section points at the gallery row
 * by `media_id` and the URL is signed when the document is rendered (D4).
 */

/** Section type of the «Imagen» block. */
export const PRINT_IMAGE_SECTION_TYPE = 'image';

/** Formats accepted for print (D7): no SVG (XSS) and no AVIF (uneven printer support). */
export const PRINT_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export type PrintImageMime = (typeof PRINT_IMAGE_MIMES)[number];

/** Per-file limit of the print library (D7). */
export const PRINT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** Longest side kept after normalizing (D7); smaller images are never enlarged. */
export const PRINT_IMAGE_MAX_SIDE_PX = 2000;

/** Decoded-pixel ceiling against decompression bombs (40 MP). */
export const PRINT_IMAGE_MAX_INPUT_PIXELS = 40_000_000;

/** Longest alternative text accepted for a print image. */
export const PRINT_IMAGE_ALT_MAX_LENGTH = 120;

/** Gallery reference of an `image` section, when it has one. */
function mediaIdOf(section: unknown): number | null {
  if (!section || typeof section !== 'object') return null;
  const { type, image } = section as { type?: unknown; image?: unknown };
  if (type !== PRINT_IMAGE_SECTION_TYPE || !image || typeof image !== 'object') return null;
  const { source, media_id } = image as { source?: unknown; media_id?: unknown };
  if (source !== 'media') return null;
  return typeof media_id === 'number' && Number.isInteger(media_id) && media_id > 0
    ? media_id
    : null;
}

/**
 * Gallery ids referenced by the `image` sections of a definition (or of a
 * store override, which has the same `sections` shape). Unknown shapes yield
 * nothing: the caller treats a definition it cannot read as image-free.
 */
export function collectPrintImageMediaIds(definition: unknown): number[] {
  if (!definition || typeof definition !== 'object') return [];
  const sections = (definition as { sections?: unknown }).sections;
  if (!Array.isArray(sections)) return [];
  const ids = new Set<number>();
  for (const section of sections) {
    const id = mediaIdOf(section);
    if (id !== null) ids.add(id);
  }
  return [...ids];
}
