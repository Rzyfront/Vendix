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

// ---------------------------------------------------------------------------
// «Imagen» block of the composer (S3, D2, D5, D6)
// ---------------------------------------------------------------------------

export type PrintImageSource = 'media' | 'store_logo';
export type PrintImageAlign = 'left' | 'center' | 'right' | 'full';
export type PrintImageMode = 'inline' | 'watermark';
export type PrintWatermarkPosition =
  | 'center'
  | 'top'
  | 'bottom'
  | 'top_left'
  | 'top_right'
  | 'bottom_left'
  | 'bottom_right'
  | 'custom';

/** `sections[].image` of a section with `type: "image"`. */
export interface PrintImageBlock {
  /** Absent while the person has not picked an image yet (nothing prints). */
  source?: PrintImageSource;
  /** Store gallery row (`store_app_media.id`), required with `source: media`. */
  media_id?: number;
  /** Printed width in mm, keeping the proportion (D2). */
  width_mm?: number;
  align?: PrintImageAlign;
  /** 5..100 (watermark 5..30, D6). */
  opacity?: number;
  mode?: PrintImageMode;
  watermark_position?: PrintWatermarkPosition;
  watermark_x_pct?: number;
  watermark_y_pct?: number;
  alt?: string;
}

/** Limits of the block (D5, D6), shared by the schema checks and the composer. */
export const PRINT_IMAGE_MIN_WIDTH_MM = 5;
export const PRINT_IMAGE_MAX_WIDTH_MM = 200;
export const PRINT_IMAGE_DEFAULT_WIDTH_MM = 40;
export const PRINT_IMAGE_MIN_OPACITY = 5;
export const PRINT_IMAGE_MAX_OPACITY = 100;
export const PRINT_WATERMARK_MAX_OPACITY = 30;
export const PRINT_WATERMARK_DEFAULT_OPACITY = 10;
export const PRINT_IMAGE_MAX_PER_FORMAT = 8;
export const PRINT_WATERMARK_MAX_PER_FORMAT = 1;

/** A gallery image ready to print: URL signed for this render (D4). */
export interface ResolvedPrintImage {
  url: string;
  width: number | null;
  height: number | null;
}

/**
 * What the gateway resolved for a render: gallery images by id (only the
 * printing store's, D4) and whether the editor preview asked for it (a missing
 * image is then drawn as a placeholder the person can select).
 */
export interface PrintImageRenderContext {
  media: ReadonlyMap<number, ResolvedPrintImage>;
  preview?: boolean;
  /**
   * The format is fiscal (`FISCAL_FORMATS`, S5/D10): inline images between the
   * mandatory sections are not drawn, inline images are capped in height, the
   * watermark is capped at 15 % and the CUFE/QR/taxes/header go above it on
   * an opaque background.
   */
  fiscal?: boolean;
}

/** `image` sections of a definition (enabled or not), in definition order. */
export function imageSectionsOf(definition: unknown): Array<{ id?: unknown; enabled?: unknown; image?: PrintImageBlock }> {
  if (!definition || typeof definition !== 'object') return [];
  const sections = (definition as { sections?: unknown }).sections;
  if (!Array.isArray(sections)) return [];
  return sections.filter(
    (section): section is { id?: unknown; enabled?: unknown; image?: PrintImageBlock } =>
      !!section && typeof section === 'object' && (section as { type?: unknown }).type === PRINT_IMAGE_SECTION_TYPE,
  );
}

/** Watermark mode of a block (anything else is inline). */
export function isWatermarkImage(block: PrintImageBlock | null | undefined): boolean {
  return block?.mode === 'watermark';
}

/**
 * Opacity in [0, 1] the block prints with: inline 5..100 (default 100),
 * watermark 5..30 (default 10, D6). Out-of-range values are clamped at
 * render, never rejected, so an old or merged definition still prints.
 */
export function resolvePrintImageOpacity(block: PrintImageBlock): number {
  const watermark = isWatermarkImage(block);
  const max = watermark ? PRINT_WATERMARK_MAX_OPACITY : PRINT_IMAGE_MAX_OPACITY;
  const fallback = watermark ? PRINT_WATERMARK_DEFAULT_OPACITY : PRINT_IMAGE_MAX_OPACITY;
  const raw = typeof block.opacity === 'number' && Number.isFinite(block.opacity) ? block.opacity : fallback;
  const pct = Math.max(PRINT_IMAGE_MIN_OPACITY, Math.min(max, raw));
  return Math.round(pct) / 100;
}

/**
 * Printed width in mm (D2): the requested width (default 40 mm) clamped to
 * [5, content width]; `null` for `align: full` (the whole content width).
 * A watermark has no alignment (it is placed by `watermark_position`), so a
 * leftover `align: full` never overrides its width.
 */
export function resolvePrintImageWidthMm(block: PrintImageBlock, contentWidthMm: number): number | null {
  if (block.align === 'full' && !isWatermarkImage(block)) return null;
  const raw =
    typeof block.width_mm === 'number' && Number.isFinite(block.width_mm) ? block.width_mm : PRINT_IMAGE_DEFAULT_WIDTH_MM;
  const width = Math.max(PRINT_IMAGE_MIN_WIDTH_MM, Math.min(raw, contentWidthMm));
  return Math.round(width * 100) / 100;
}
