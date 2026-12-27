/**
 * QUI-1200 D1/D2/D11 — logo de tamaño exacto en los PDF pdfkit (factura,
 * nota crédito y remisión).
 *
 * Los builders solo usan esto cuando reciben `company_logo_width_mm` (la
 * definición efectiva tiene `logo.sizing: 'exact'`); sin ese dato dibujan el
 * logo como siempre (`fit` fijo), así que un PDF de una tienda que no tocó el
 * tamaño sale con las mismas llamadas de dibujo (`invoice-pdf-logo-parity`).
 */

/** Puntos PDF por milímetro (72 pt por pulgada). */
export const PDF_PT_PER_MM = 72 / 25.4;

/**
 * En hoja el emisor va al lado del logo; un logo exacto más ancho que esta
 * fracción del ancho útil no deja espacio y el texto pasa debajo.
 */
export const PDF_LOGO_BESIDE_MAX_RATIO = 0.4;

export interface PdfLogoBox {
  /** Ancho a dibujar, en puntos. */
  width: number;
  /** Alto proporcional al archivo, en puntos. */
  height: number;
}

interface PdfImageOpener {
  openImage(src: Buffer): { width: number; height: number };
}

/**
 * Caja del logo exacto: `width_mm` convertido a puntos, acotado a
 * `max_width_pt`, y el alto proporcional a los píxeles del archivo.
 * Con `max_height_mm` (`logo.sizing: 'fit'`) el alto tampoco pasa de ahí.
 * `null` si no hay ancho pedido o si pdfkit no puede abrir la imagen (el
 * builder cae entonces a su dibujo anterior, que ya tolera buffers corruptos).
 */
export function measureExactPdfLogo(
  doc: PDFKit.PDFDocument,
  buffer: Buffer,
  width_mm: number | undefined,
  max_width_pt: number,
  max_height_mm?: number,
): PdfLogoBox | null {
  if (typeof width_mm !== 'number' || !Number.isFinite(width_mm) || width_mm <= 0) {
    return null;
  }
  try {
    // `openImage` existe en pdfkit (cachea la imagen para el `doc.image`
    // siguiente) pero no está en `@types/pdfkit`.
    const image = (doc as unknown as PdfImageOpener).openImage(buffer);
    if (!image?.width || !image?.height) return null;
    const width = Math.min(width_mm * PDF_PT_PER_MM, max_width_pt);
    const height = (width * image.height) / image.width;
    const cap = max_height_mm === undefined ? height : max_height_mm * PDF_PT_PER_MM;
    return height > cap ? { width: (width * cap) / height, height: cap } : { width, height };
  } catch {
    return null;
  }
}

/** Logo position of the definition (`logo.position`), as the HTML composer reads it. */
export type PdfLogoPosition = 'left' | 'center' | 'right' | 'full';

/**
 * QUI-1200 (r2 H4) — `x` of an exact logo, following `logo.position` like the
 * HTML composer (`text-align` of `.store-logo`): centre, right, or left
 * (`full` already spans the content width). Without a position the composer
 * centres on a roll and left-aligns on a sheet: `fallback` says which.
 */
export function exactPdfLogoX(
  position: PdfLogoPosition | undefined,
  left: number,
  content_width: number,
  logo_width: number,
  fallback: 'left' | 'center',
): number {
  const resolved = position ?? fallback;
  if (resolved === 'center') return left + (content_width - logo_width) / 2;
  if (resolved === 'right') return left + content_width - logo_width;
  return left;
}
