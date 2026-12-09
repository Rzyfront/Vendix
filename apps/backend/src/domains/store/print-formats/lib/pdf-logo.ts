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
 * `null` si no hay ancho pedido o si pdfkit no puede abrir la imagen (el
 * builder cae entonces a su dibujo anterior, que ya tolera buffers corruptos).
 */
export function measureExactPdfLogo(
  doc: PDFKit.PDFDocument,
  buffer: Buffer,
  width_mm: number | undefined,
  max_width_pt: number,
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
    return { width, height: (width * image.height) / image.width };
  } catch {
    return null;
  }
}
