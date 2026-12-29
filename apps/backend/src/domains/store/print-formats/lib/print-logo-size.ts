/**
 * QUI-1200 D1/D2 — tamaño del logo de impresión, compartido por el compositor
 * HTML y los PDF pdfkit (factura, nota crédito y remisión).
 *
 * `size_mm` sin `sizing` (todo lo guardado antes de QUI-1200 y las plantillas
 * de fábrica) se dibuja en el modo anterior; con `sizing: 'exact'` es el ancho
 * impreso real en mm, acotado al ancho disponible; con `sizing: 'fit'`
 * (QUI-1442) es el lado más largo.
 */

import type { PrintFormatDefinition } from '../interfaces/print-format.interface';
import { resolvePrintGeometry, type PrintGeometryPaperInput } from './print-geometry';

/** Defecto del logo en hoja: el mismo en el editor, el lienzo y la impresión. */
export const PRINT_LOGO_DEFAULT_SIZE_MM = 14;

/** Rango que ofrece el control de tamaño del editor (el esquema acepta 5..100). */
export const PRINT_LOGO_MIN_SIZE_MM = 5;
export const PRINT_LOGO_MAX_SIZE_MM = 80;

/** QUI-1442 — defecto del logo en un ticket de 80 mm. */
export const PRINT_TICKET_LOGO_DEFAULT_SIZE_MM = 28;

/** La comanda de cocina no sigue el tamaño de los tickets: tiene su propio diseño. */
const TICKETS_WITHOUT_LOGO_SIZE: ReadonlySet<string> = new Set(['kitchen_ticket']);

export type TicketLogoPreset = 'small' | 'medium' | 'large';

export interface PrintLogoSizeInput {
  size_mm?: number;
  sizing?: 'exact' | 'fit';
  position?: 'left' | 'center' | 'right' | 'full';
}

/** ¿Este formato, en este papel, es un ticket cuyo logo sigue el tamaño de los tickets? */
export function isTicketLogo(
  formatType: string | null | undefined,
  paper: PrintGeometryPaperInput | null | undefined,
): boolean {
  return !TICKETS_WITHOUT_LOGO_SIZE.has(formatType ?? '') && resolvePrintGeometry(paper).is_roll;
}

/**
 * QUI-1442 — Pequeño, Mediano (el defecto) y Grande en mm, proporcionales al
 * rollo: 14/28/42 en 80 mm y 10/20/30 en 58 mm.
 */
export function ticketLogoPresets(
  paper: PrintGeometryPaperInput | null | undefined,
): Record<TicketLogoPreset, number> {
  const scale = Math.min(1, resolvePrintGeometry(paper).paper_width_mm / 80);
  const mm = (value: number) => Math.round(value * scale);
  return {
    small: mm(PRINT_TICKET_LOGO_DEFAULT_SIZE_MM / 2),
    medium: mm(PRINT_TICKET_LOGO_DEFAULT_SIZE_MM),
    large: mm(PRINT_TICKET_LOGO_DEFAULT_SIZE_MM * 1.5),
  };
}

/** ¿La tienda ya eligió un tamaño (en mm o «Ancho»)? Entonces el suyo se conserva. */
export function hasChosenLogoSize(logo: PrintLogoSizeInput | null | undefined): boolean {
  return typeof logo?.size_mm === 'number' || logo?.position === 'full';
}

/**
 * QUI-1442 — la definición como se imprime: un ticket sin tamaño elegido usa
 * el Mediano. Se resuelve al imprimir (nada guardado cambia) y solo con un
 * logo propio: el de Vendix, que sale cuando la tienda no tiene uno, no crece.
 */
export function withTicketLogoDefault(
  definition: PrintFormatDefinition,
  formatType: string,
  storeLogoUrl: string | null | undefined,
): PrintFormatDefinition {
  if (hasChosenLogoSize(definition.logo) || !(definition.logo?.url || storeLogoUrl)) return definition;
  if (!isTicketLogo(formatType, definition.paper)) return definition;
  return {
    ...definition,
    logo: { ...definition.logo, size_mm: ticketLogoPresets(definition.paper).medium, sizing: 'fit' },
  };
}

/**
 * Alto máximo del logo en mm con `sizing: 'fit'`: `size_mm` es el lado más
 * largo, así un logo vertical no deja un espacio enorme. `null` = sin tope.
 */
export function resolveLogoMaxHeightMm(
  logo: PrintLogoSizeInput | null | undefined,
  maxWidthMm: number,
): number | null {
  if (logo?.sizing !== 'fit' || logo.position === 'full') return null;
  return resolveExactLogoWidthMm(logo, maxWidthMm);
}

/**
 * Ancho del logo en mm cuando la definición usa `sizing: 'exact'` o `'fit'`;
 * `null` en el modo anterior (o sin bloque `logo`), para que cada motor
 * conserve su dibujo de siempre. `full` ocupa todo `maxWidthMm`.
 */
export function resolveExactLogoWidthMm(
  logo: PrintLogoSizeInput | null | undefined,
  maxWidthMm: number,
): number | null {
  if (!logo || (logo.sizing !== 'exact' && logo.sizing !== 'fit')) return null;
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
