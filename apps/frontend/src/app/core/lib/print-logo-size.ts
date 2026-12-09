/**
 * QUI-1200 D1/D2 — tamaño del logo de impresión en el editor.
 *
 * Espejo de `apps/backend/src/domains/store/print-formats/lib/print-logo-size.ts`:
 * el defecto que muestra el editor es el mismo con el que imprime el
 * compositor, y el rango es el del control de tamaño.
 */
export const PRINT_LOGO_DEFAULT_SIZE_MM = 14;
export const PRINT_LOGO_MIN_SIZE_MM = 5;
export const PRINT_LOGO_MAX_SIZE_MM = 80;
/** Ancho máximo (≈ 64 px) con el que imprime un logo en el modo anterior. */
export const PRINT_LOGO_LEGACY_MAX_MM = 17;
