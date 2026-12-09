/**
 * QUI-1200 D1/D2 — tamaño del logo de impresión, compartido por el compositor
 * HTML y los PDF pdfkit (factura, nota crédito y remisión).
 *
 * `size_mm` sin `sizing` (todo lo guardado antes de QUI-1200 y las plantillas
 * de fábrica) se dibuja en el modo anterior; con `sizing: 'exact'` es el ancho
 * impreso real en mm, acotado al ancho disponible.
 */

/** Defecto del logo: el mismo en el editor, el lienzo y la impresión. */
export const PRINT_LOGO_DEFAULT_SIZE_MM = 14;

/** Rango que ofrece el control de tamaño del editor (el esquema acepta 5..100). */
export const PRINT_LOGO_MIN_SIZE_MM = 5;
export const PRINT_LOGO_MAX_SIZE_MM = 80;

export interface PrintLogoSizeInput {
  size_mm?: number;
  sizing?: 'exact';
  position?: 'left' | 'center' | 'right' | 'full';
}

/**
 * Ancho exacto del logo en mm cuando la definición usa `sizing: 'exact'`;
 * `null` en el modo anterior (o sin bloque `logo`), para que cada motor
 * conserve su dibujo de siempre. `full` ocupa todo `maxWidthMm`.
 */
export function resolveExactLogoWidthMm(
  logo: PrintLogoSizeInput | null | undefined,
  maxWidthMm: number,
): number | null {
  if (!logo || logo.sizing !== 'exact') return null;
  if (logo.position === 'full') return roundMm(maxWidthMm);
  const requested =
    typeof logo.size_mm === 'number' && Number.isFinite(logo.size_mm)
      ? logo.size_mm
      : PRINT_LOGO_DEFAULT_SIZE_MM;
  // r2 N5 — exact sizing prints the editor's range (5..80 mm) even when a
  // template or Vex stored up to the schema's legacy 100 mm, so what the
  // control shows is what prints.
  const ranged = Math.max(PRINT_LOGO_MIN_SIZE_MM, Math.min(PRINT_LOGO_MAX_SIZE_MM, requested));
  return roundMm(Math.max(1, Math.min(ranged, maxWidthMm)));
}

function roundMm(value: number): number {
  return Math.round(value * 100) / 100;
}
