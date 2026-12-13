/**
 * QUI-1200 (S5, D10) — images in fiscal documents (electronic invoice, credit
 * note, POS electronic invoice) never cover nor move the CUFE, the QR or the
 * mandatory DIAN data:
 *
 * 1. No moving: an inline `image` block prints only before the first mandatory
 *    fiscal section or after the last one (by the composer's own order). A
 *    block in between is rejected on save and not drawn on render.
 * 2. No covering: the watermark of a fiscal format is at most 15 % opaque and
 *    the CUFE box, the QR, the tax table and the fiscal header get an opaque
 *    white background above it.
 * 3. An inline image of a fiscal format is at most 60 mm tall on a sheet and
 *    40 mm on a roll, so the fiscal block never jumps to another page.
 */
import { imageSectionsOf, isWatermarkImage, PRINT_IMAGE_SECTION_TYPE, type PrintImageBlock } from './print-image';

/** Section types that hold the mandatory DIAN data (`PrintFiscalValidatorService`). */
export const FISCAL_MANDATORY_SECTION_TYPES: ReadonlySet<string> = new Set([
  'fiscal_header',
  'header',
  'fiscal_cufe_box',
  'document_info',
  'fiscal_qr_section',
  'items_table',
  'totals_summary',
]);

/** Highest watermark opacity (%) of a fiscal format (D6, D10). */
export const PRINT_FISCAL_WATERMARK_MAX_OPACITY = 15;

/** Highest printed height (mm) of an inline image in a fiscal format (D10). */
export const PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM = { sheet: 60, roll: 40 } as const;

/** Message shown when an inline image sits between the mandatory fiscal sections. */
export const FISCAL_IMAGE_BETWEEN_MESSAGE =
  'En documentos fiscales las imágenes van antes de los datos fiscales o después de ellos, nunca en medio.';

/** Message shown when the watermark of a fiscal format is too opaque. */
export const FISCAL_WATERMARK_OPACITY_MESSAGE = `En documentos fiscales la contramarca va con una opacidad máxima de ${PRINT_FISCAL_WATERMARK_MAX_OPACITY} %, para que el CUFE, el QR y los datos obligatorios se lean.`;

interface OrderedSection {
  id?: unknown;
  type?: unknown;
  enabled?: unknown;
  order?: unknown;
  image?: unknown;
}

/**
 * Enabled inline `image` sections that would print between the first and the
 * last enabled mandatory fiscal section. Uses the composer's order (enabled
 * sections, stable sort by `order`), so what is rejected on save is exactly
 * what would move the fiscal data on paper. A custom template has no
 * sections, so nothing is misplaced. Returns the section objects themselves
 * (the composer skips them by identity).
 */
export function fiscalMisplacedImageSections<T extends object>(definition: unknown): T[] {
  if (!definition || typeof definition !== 'object') return [];
  const { custom_template, sections } = definition as { custom_template?: unknown; sections?: unknown };
  if (typeof custom_template === 'string' && custom_template.trim().length > 0) return [];
  if (!Array.isArray(sections)) return [];
  const ordered = (sections as OrderedSection[])
    .filter((section) => !!section && typeof section === 'object' && section.enabled)
    .sort((a, b) => ((a.order as number) || 0) - ((b.order as number) || 0));
  const mandatory = ordered
    .map((section, index) => (FISCAL_MANDATORY_SECTION_TYPES.has(section.type as string) ? index : -1))
    .filter((index) => index >= 0);
  if (mandatory.length < 2) return [];
  const first = mandatory[0];
  const last = mandatory[mandatory.length - 1];
  return ordered.filter(
    (section, index) =>
      index > first &&
      index < last &&
      section.type === PRINT_IMAGE_SECTION_TYPE &&
      !isWatermarkImage(section.image as PrintImageBlock | undefined),
  ) as unknown as T[];
}

/** Ids of `fiscalMisplacedImageSections` (for the save error and its rule ids). */
export function fiscalMisplacedImageSectionIds(definition: unknown): string[] {
  return fiscalMisplacedImageSections<OrderedSection>(definition).map((section, index) =>
    typeof section.id === 'string' && section.id ? section.id : `image_${index + 1}`,
  );
}

/** True when an enabled watermark of the definition asks for more than 15 % opacity. */
export function fiscalWatermarkTooOpaque(definition: unknown): boolean {
  return imageSectionsOf(definition).some(
    (section) =>
      section.enabled &&
      isWatermarkImage(section.image) &&
      typeof section.image?.opacity === 'number' &&
      section.image.opacity > PRINT_FISCAL_WATERMARK_MAX_OPACITY,
  );
}
