/**
 * QUI-1200 P8 (S5.4, D11) — the print design of a format, as the pdfkit
 * builders (fiscal invoice, credit note, dispatch note) draw it: exact logo
 * width, gallery images before and after the document body, and the
 * watermark behind the content of every page.
 *
 * The pdfkit builders keep their own legal layout (decision E.11), so the
 * definition cannot be followed section by section. The design is reduced to
 * what pdfkit can honour with the same geometry as the HTML composer:
 * - `logo.sizing: 'exact'` -> the logo is drawn `size_mm` wide.
 * - Inline `image` blocks ordered before the document body are drawn right
 *   after the header; the ones ordered after it are drawn after the last
 *   legal block (QR / signatures). In fiscal formats an image between two
 *   mandatory sections is not drawn, exactly like the composer (D10).
 * - One watermark, drawn first on every page so all content goes over it,
 *   5..30 % opacity (15 % at most in fiscal formats).
 *
 * `planPdfPrintDesign` returns `null` when the definition has none of that,
 * and the builders then issue exactly the same drawing calls as before
 * (`invoice-pdf-logo-parity.spec.ts`).
 */
import type { print_format_type_enum } from '@prisma/client';
import type { PrintFormatDefinition } from '../interfaces/print-format.interface';
import { PDF_PT_PER_MM, type PdfLogoPosition } from './pdf-logo';
import {
  FISCAL_MANDATORY_SECTION_TYPES,
  PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM,
  PRINT_FISCAL_WATERMARK_MAX_OPACITY,
} from './print-fiscal-images';
import {
  PRINT_IMAGE_DEFAULT_WIDTH_MM,
  PRINT_IMAGE_MAX_WIDTH_MM,
  PRINT_IMAGE_MIN_WIDTH_MM,
  PRINT_IMAGE_SECTION_TYPE,
  isWatermarkImage,
  resolvePrintImageOpacity,
  type PrintImageAlign,
  type PrintImageBlock,
  type PrintImageSource,
  type PrintWatermarkPosition,
} from './print-image';
import { resolveExactLogoWidthMm, resolveLogoMaxHeightMm } from './print-logo-size';
import { isRntTurnedOff } from './print-rnt';

const sharp: typeof import('sharp').default = require('sharp'); // eslint-disable-line @typescript-eslint/no-require-imports -- sharp types are ESM-only, CJS runtime exports the function

/** Space left under an inline image, in points (same air as a section gap). */
const PDF_IMAGE_GAP_PT = 6;

/** An inline image, as planned from the definition (no bytes yet). */
export interface PdfPrintImagePlan {
  section_id: string;
  source: PrintImageSource;
  media_id?: number;
  /** Requested printed width in mm; `null` = the whole content width (`full`). */
  width_mm: number | null;
  align: PrintImageAlign;
  /** 0..1. */
  opacity: number;
  /** Height cap in mm (fiscal formats, D10); absent = only the page limits it. */
  max_height_mm?: { sheet: number; roll: number };
}

/** The watermark, as planned from the definition (no bytes yet). */
export interface PdfPrintWatermarkPlan {
  section_id: string;
  source: PrintImageSource;
  media_id?: number;
  width_mm: number | null;
  /** 0..1, already capped for fiscal formats. */
  opacity: number;
  position: PrintWatermarkPosition;
  x_pct: number;
  y_pct: number;
}

export interface PdfPrintDesignPlan {
  /** Exact logo width in mm (`logo.sizing: 'exact'`); absent = legacy logo box. */
  logo_width_mm?: number;
  /** Height cap in mm of a `sizing: 'fit'` logo (QUI-1442). */
  logo_max_height_mm?: number;
  /** `logo.position` of an exact logo (r2 H4); absent = the paper's default. */
  logo_position?: PdfLogoPosition;
  before: PdfPrintImagePlan[];
  after: PdfPrintImagePlan[];
  watermark?: PdfPrintWatermarkPlan;
  /** QUI-1441 — the template turned the RNT line off. */
  hide_rnt?: true;
}

/** A planned image with its bytes; `buffer` absent = the store logo. */
export type PdfPrintImage = PdfPrintImagePlan & { buffer?: Buffer };
export type PdfPrintWatermark = PdfPrintWatermarkPlan & { buffer?: Buffer };

/** What a pdfkit builder receives (`InvoicePdfData.print_design`, `DispatchNotePdfData.print_design`). */
export interface PdfPrintDesign {
  logo_width_mm?: number;
  /** Height cap in mm of a `sizing: 'fit'` logo (QUI-1442). */
  logo_max_height_mm?: number;
  logo_position?: PdfLogoPosition;
  images_before: PdfPrintImage[];
  images_after: PdfPrintImage[];
  watermark?: PdfPrintWatermark;
  /** QUI-1441 — the template turned the RNT line off. */
  hide_rnt?: true;
}

interface PlannableSection {
  id?: unknown;
  type?: unknown;
  enabled?: unknown;
  order?: unknown;
  image?: PrintImageBlock;
}

/**
 * Reduces a definition to what pdfkit draws (see the file header). `null`
 * when there is nothing to draw differently from today: no exact logo and no
 * printable image block. `custom_template` definitions only keep the logo.
 */
export function planPdfPrintDesign(
  definition: PrintFormatDefinition | null | undefined,
  options: { fiscal: boolean },
): PdfPrintDesignPlan | null {
  if (!definition) return null;
  const logo_width_mm = resolveExactLogoWidthMm(definition.logo, PRINT_IMAGE_MAX_WIDTH_MM) ?? undefined;
  const plan: PdfPrintDesignPlan = { before: [], after: [] };
  if (isRntTurnedOff(definition)) plan.hide_rnt = true;
  if (logo_width_mm !== undefined) {
    plan.logo_width_mm = logo_width_mm;
    const max_height = resolveLogoMaxHeightMm(definition.logo, PRINT_IMAGE_MAX_WIDTH_MM);
    if (max_height !== null) plan.logo_max_height_mm = max_height;
    const position = definition.logo?.position;
    if (position === 'left' || position === 'center' || position === 'right' || position === 'full') {
      plan.logo_position = position;
    }
  }

  const custom = typeof definition.custom_template === 'string' && definition.custom_template.trim().length > 0;
  const sections = custom || !Array.isArray(definition.sections) ? [] : (definition.sections as PlannableSection[]);
  // Same order as the composer: enabled sections, stable sort by `order`.
  const ordered = sections
    .filter((section) => !!section && typeof section === 'object' && section.enabled)
    .map((section, index) => ({ section, index }))
    .sort((a, b) => ((a.section.order as number) || 0) - ((b.section.order as number) || 0) || a.index - b.index)
    .map(({ section }) => section);

  const isImage = (section: PlannableSection) => section.type === PRINT_IMAGE_SECTION_TYPE && !!section.image?.source;
  // The document body: the mandatory fiscal sections, or every non-image section.
  const isBody = (section: PlannableSection) =>
    options.fiscal
      ? FISCAL_MANDATORY_SECTION_TYPES.has(section.type as string)
      : section.type !== PRINT_IMAGE_SECTION_TYPE;
  const anchors = ordered.flatMap((section, index) => (isBody(section) ? [index] : []));
  const first = anchors.length > 0 ? anchors[0] : Number.POSITIVE_INFINITY;
  const last = anchors.length > 0 ? anchors[anchors.length - 1] : Number.NEGATIVE_INFINITY;

  ordered.forEach((section, index) => {
    if (!isImage(section)) return;
    const block = section.image as PrintImageBlock;
    if (block.source === 'media' && !(typeof block.media_id === 'number' && block.media_id > 0)) return;
    const section_id = typeof section.id === 'string' && section.id ? section.id : `image_${index + 1}`;
    const media = block.source === 'media' ? { media_id: block.media_id } : {};

    if (isWatermarkImage(block)) {
      if (plan.watermark) return; // one watermark per format (D5): the first wins.
      const opacity = resolvePrintImageOpacity(block);
      plan.watermark = {
        section_id,
        source: block.source as PrintImageSource,
        ...media,
        width_mm: requestedWidthMm(block),
        opacity: options.fiscal ? Math.min(opacity, PRINT_FISCAL_WATERMARK_MAX_OPACITY / 100) : opacity,
        position: block.watermark_position ?? 'center',
        x_pct: clampPct(block.watermark_x_pct),
        y_pct: clampPct(block.watermark_y_pct),
      };
      return;
    }

    const image: PdfPrintImagePlan = {
      section_id,
      source: block.source as PrintImageSource,
      ...media,
      width_mm: requestedWidthMm(block),
      align: block.align ?? 'center',
      opacity: resolvePrintImageOpacity(block),
      ...(options.fiscal ? { max_height_mm: { ...PRINT_FISCAL_IMAGE_MAX_HEIGHT_MM } } : {}),
    };
    if (index < first) plan.before.push(image);
    else if (index > last) plan.after.push(image);
    // Fiscal: between two mandatory sections -> not drawn (never moves the CUFE).
    // Non fiscal: in the middle of the body -> after it (pdfkit has no slot there).
    else if (!options.fiscal) plan.after.push(image);
  });

  if (
    plan.logo_width_mm === undefined &&
    plan.before.length === 0 &&
    plan.after.length === 0 &&
    !plan.watermark &&
    !plan.hide_rnt
  ) {
    return null;
  }
  return plan;
}

/**
 * Injection token of the effective-design lookup for a document's PDF
 * (`PrintGatewayService` provides it). `InvoicePdfService` lives in modules
 * that do not import `PrintFormatsModule`, so it looks this token up lazily
 * and prints the PDF as before when it is not there.
 */
export abstract class PdfPrintDesignResolver {
  /** Design of the format that prints this document; `undefined` = nothing to change. */
  abstract resolveDocumentPdfPrintDesign(
    storeId: number,
    formatType: print_format_type_enum,
    documentId: number,
  ): Promise<PdfPrintDesign | undefined>;
}

/** Gallery ids the plan needs bytes for. */
export function pdfPrintDesignMediaIds(plan: PdfPrintDesignPlan): number[] {
  const ids = [...plan.before, ...plan.after, ...(plan.watermark ? [plan.watermark] : [])]
    .map((image) => (image.source === 'media' ? image.media_id : undefined))
    .filter((id): id is number => typeof id === 'number');
  return Array.from(new Set(ids));
}

/**
 * Attaches the downloaded bytes. A gallery image whose bytes are missing
 * (another store's id, deleted object, failed download) is dropped: nothing
 * prints for it, like the composer. `store_logo` images keep no buffer; the
 * builder draws its own logo bytes.
 */
export function attachPdfPrintDesignMedia(
  plan: PdfPrintDesignPlan,
  media: ReadonlyMap<number, Buffer>,
): PdfPrintDesign {
  const withBytes = <T extends { source: PrintImageSource; media_id?: number }>(image: T): (T & { buffer?: Buffer }) | null => {
    if (image.source !== 'media') return { ...image };
    const buffer = image.media_id !== undefined ? media.get(image.media_id) : undefined;
    return buffer ? { ...image, buffer } : null;
  };
  const design: PdfPrintDesign = {
    images_before: plan.before.map(withBytes).filter((image): image is PdfPrintImage => !!image),
    images_after: plan.after.map(withBytes).filter((image): image is PdfPrintImage => !!image),
  };
  if (plan.logo_width_mm !== undefined) design.logo_width_mm = plan.logo_width_mm;
  if (plan.logo_max_height_mm !== undefined) design.logo_max_height_mm = plan.logo_max_height_mm;
  if (plan.logo_position !== undefined) design.logo_position = plan.logo_position;
  if (plan.hide_rnt) design.hide_rnt = true;
  const watermark = plan.watermark ? withBytes(plan.watermark) : null;
  if (watermark) design.watermark = watermark;
  return design;
}

/** PNG or JPEG signature: the only raster formats pdfkit opens. */
function isPdfkitImage(buffer: Buffer): boolean {
  const png = buffer.length >= 8 && buffer.readUInt32BE(0) === 0x89504e47 && buffer.readUInt32BE(4) === 0x0d0a1a0a;
  const jpeg = buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  return png || jpeg;
}

/**
 * Bytes pdfkit can draw: PNG and JPEG pass untouched on sheet paper; any other
 * format sharp reads (WebP: the store logo and every Apps gallery image are
 * stored that way) becomes a PNG keeping its alpha. On roll paper the result
 * is a grayscale PNG, like the `filter: grayscale(1)` of the HTML. `null` =
 * unreadable bytes: nothing can be drawn for them.
 */
export async function toPdfImageBytes(buffer: Buffer, grayscale: boolean): Promise<Buffer | null> {
  if (!grayscale && isPdfkitImage(buffer)) return buffer;
  try {
    const image = sharp(buffer, { failOn: 'error' });
    return await (grayscale ? image.grayscale() : image).png().toBuffer();
  } catch {
    return null;
  }
}

/**
 * Makes every gallery buffer of the design drawable by pdfkit (see
 * `toPdfImageBytes`; grayscale on roll paper). A gallery image whose bytes
 * cannot be read is dropped, so the builders never reserve room for it nor
 * paint the white boxes of a watermark that would not be drawn. `store_logo`
 * images (no buffer) are kept: `withPdfPrintDesign` checks the logo bytes.
 */
export async function preparePdfPrintDesignForPaper(
  design: PdfPrintDesign | undefined,
  roll: boolean,
): Promise<PdfPrintDesign | undefined> {
  if (!design) return design;
  const prepare = async <T extends { buffer?: Buffer }>(image: T): Promise<T | null> => {
    if (!image.buffer) return image;
    const buffer = await toPdfImageBytes(image.buffer, roll);
    return buffer ? { ...image, buffer } : null;
  };
  const drawable = async (images: PdfPrintImage[]): Promise<PdfPrintImage[]> =>
    (await Promise.all(images.map((image) => prepare(image)))).filter((image): image is PdfPrintImage => image !== null);
  const prepared: PdfPrintDesign = {
    ...design,
    images_before: await drawable(design.images_before),
    images_after: await drawable(design.images_after),
  };
  const watermark = design.watermark ? await prepare(design.watermark) : null;
  if (watermark) prepared.watermark = watermark;
  else delete prepared.watermark;
  return prepared;
}

/** The design draws the store logo bytes: exact logo, or a `store_logo` image or watermark. */
function designUsesStoreLogo(design: PdfPrintDesign): boolean {
  const images = [...design.images_before, ...design.images_after, ...(design.watermark ? [design.watermark] : [])];
  return design.logo_width_mm !== undefined || images.some((image) => !image.buffer);
}

/**
 * Puts the design on a builder's data (`company_logo_width_mm` and
 * `print_design`) with every buffer pdfkit can draw (gallery bytes in
 * grayscale on roll paper; a WebP store logo as PNG when the design draws it).
 * `store_logo` images and watermarks are dropped when there is no readable
 * logo. Without a design the same object comes back untouched, so the builder
 * draws exactly what it drew before.
 */
export async function withPdfPrintDesign<
  T extends {
    company_logo_buffer?: Buffer;
    company_logo_width_mm?: number;
    company_logo_max_height_mm?: number;
    company_logo_position?: PdfLogoPosition;
    company_rnt?: string;
    print_design?: PdfPrintDesign;
  },
>(data: T, design: PdfPrintDesign | undefined, roll: boolean): Promise<T> {
  if (!design) return data;
  const prepared = (await preparePdfPrintDesignForPaper(design, roll)) as PdfPrintDesign;
  const logo =
    data.company_logo_buffer && designUsesStoreLogo(prepared)
      ? await toPdfImageBytes(data.company_logo_buffer, false)
      : (data.company_logo_buffer ?? null);
  const withLogo = (image: { buffer?: Buffer }) => !!image.buffer || !!logo;
  const print_design: PdfPrintDesign = {
    ...prepared,
    images_before: prepared.images_before.filter(withLogo),
    images_after: prepared.images_after.filter(withLogo),
  };
  if (prepared.watermark && !withLogo(prepared.watermark)) delete print_design.watermark;
  return {
    ...data,
    ...(logo && logo !== data.company_logo_buffer ? { company_logo_buffer: logo } : {}),
    ...(prepared.logo_width_mm !== undefined ? { company_logo_width_mm: prepared.logo_width_mm } : {}),
    ...(prepared.logo_max_height_mm !== undefined ? { company_logo_max_height_mm: prepared.logo_max_height_mm } : {}),
    ...(prepared.logo_position !== undefined ? { company_logo_position: prepared.logo_position } : {}),
    ...(prepared.hide_rnt ? { company_rnt: undefined } : {}),
    print_design,
  };
}

/** The drawable area of a page, in points. */
export interface PdfDrawArea {
  left: number;
  top: number;
  width: number;
  /** Last usable `y` for the content flow. */
  bottom: number;
}

interface PdfImageOpener {
  openImage(src: Buffer): { width: number; height: number };
}

function openImageSize(doc: PDFKit.PDFDocument, buffer: Buffer): { width: number; height: number } | null {
  try {
    const image = (doc as unknown as PdfImageOpener).openImage(buffer);
    return image?.width && image?.height ? { width: image.width, height: image.height } : null;
  } catch {
    return null;
  }
}

/**
 * Draws an inline image at the cursor (D2: printed width in mm, proportional
 * height, clamped to the content width; the fiscal height cap and the page
 * height shrink it keeping the proportion). On sheet paper an image that does
 * not fit in what is left of the page starts a new one (`break-inside: avoid`).
 * The cursor ends under the image. Unreadable bytes draw nothing.
 */
export function drawPdfInlineImage(
  doc: PDFKit.PDFDocument,
  image: PdfPrintImage,
  buffer: Buffer,
  area: PdfDrawArea,
  options: { roll: boolean },
): void {
  const size = openImageSize(doc, buffer);
  if (!size) return;
  let width = image.width_mm === null ? area.width : Math.min(image.width_mm * PDF_PT_PER_MM, area.width);
  let height = (width * size.height) / size.width;
  const caps = [area.bottom - area.top];
  if (image.max_height_mm) caps.push((options.roll ? image.max_height_mm.roll : image.max_height_mm.sheet) * PDF_PT_PER_MM);
  const cap = Math.min(...caps);
  if (height > cap) {
    width = (width * cap) / height;
    height = cap;
  }
  if (!options.roll && doc.y + height > area.bottom) doc.addPage();
  const x =
    image.align === 'left' || image.width_mm === null
      ? area.left
      : image.align === 'right'
        ? area.left + area.width - width
        : area.left + (area.width - width) / 2;
  const y = doc.y;
  try {
    doc.save();
    doc.opacity(image.opacity);
    doc.image(buffer, x, y, { width, height });
    doc.restore();
  } catch {
    doc.restore();
    return;
  }
  doc.x = area.left;
  doc.y = y + height + PDF_IMAGE_GAP_PT;
}

/**
 * Draws the watermark inside `area` (the printable area of the page) with the
 * same placement as the HTML layer: center, top, bottom, the four corners, or
 * the image center at `x_pct`/`y_pct` of the area. The cursor is left where
 * it was, so the content flow is unaffected.
 */
export function drawPdfWatermark(
  doc: PDFKit.PDFDocument,
  watermark: PdfPrintWatermark,
  buffer: Buffer,
  area: { left: number; top: number; width: number; height: number },
): void {
  const size = openImageSize(doc, buffer);
  if (!size) return;
  let width = watermark.width_mm === null ? area.width : Math.min(watermark.width_mm * PDF_PT_PER_MM, area.width);
  let height = (width * size.height) / size.width;
  if (height > area.height) {
    width = (width * area.height) / height;
    height = area.height;
  }
  const { x, y } = watermarkOrigin(watermark, area, width, height);
  const cursor = { x: doc.x, y: doc.y };
  try {
    doc.save();
    doc.opacity(watermark.opacity);
    doc.image(buffer, x, y, { width, height });
    doc.restore();
  } catch {
    doc.restore();
  }
  doc.x = cursor.x;
  doc.y = cursor.y;
}

/** Top-left corner of the watermark for its position (mirror of `watermarkPositionCss`). */
export function watermarkOrigin(
  watermark: Pick<PdfPrintWatermark, 'position' | 'x_pct' | 'y_pct'>,
  area: { left: number; top: number; width: number; height: number },
  width: number,
  height: number,
): { x: number; y: number } {
  const centerX = area.left + (area.width - width) / 2;
  const centerY = area.top + (area.height - height) / 2;
  const right = area.left + area.width - width;
  const bottom = area.top + area.height - height;
  switch (watermark.position) {
    case 'top':
      return { x: centerX, y: area.top };
    case 'bottom':
      return { x: centerX, y: bottom };
    case 'top_left':
      return { x: area.left, y: area.top };
    case 'top_right':
      return { x: right, y: area.top };
    case 'bottom_left':
      return { x: area.left, y: bottom };
    case 'bottom_right':
      return { x: right, y: bottom };
    case 'custom':
      return {
        x: area.left + (area.width * watermark.x_pct) / 100 - width / 2,
        y: area.top + (area.height * watermark.y_pct) / 100 - height / 2,
      };
    case 'center':
    default:
      return { x: centerX, y: centerY };
  }
}

/**
 * Requested width: `null` for `full` (inline images only: a watermark has no
 * alignment), else the block width (default 40 mm) clamped to [5, 200].
 */
function requestedWidthMm(block: PrintImageBlock): number | null {
  if (block.align === 'full' && !isWatermarkImage(block)) return null;
  const raw =
    typeof block.width_mm === 'number' && Number.isFinite(block.width_mm) ? block.width_mm : PRINT_IMAGE_DEFAULT_WIDTH_MM;
  return Math.max(PRINT_IMAGE_MIN_WIDTH_MM, Math.min(raw, PRINT_IMAGE_MAX_WIDTH_MM));
}

function clampPct(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : 50;
}
