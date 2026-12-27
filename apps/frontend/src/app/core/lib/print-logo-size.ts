/**
 * QUI-1200 D1/D2, QUI-1442 — tamaño del logo de impresión en el editor.
 *
 * Espejo de `apps/backend/src/domains/store/print-formats/lib/print-logo-size.ts`:
 * el defecto que muestra el editor es el mismo con el que imprime el
 * compositor, y el rango es el del control de tamaño.
 */
import type { PrintLogoBlock } from '../models/print-formats.model';
import { resolvePrintGeometry, type PrintGeometryPaperInput } from './print-geometry';

/** Defecto del logo en hoja (y en la comanda de cocina). */
export const PRINT_LOGO_DEFAULT_SIZE_MM = 14;
/** Defecto del logo en un ticket de 80 mm. */
export const PRINT_TICKET_LOGO_DEFAULT_SIZE_MM = 28;
export const PRINT_LOGO_MIN_SIZE_MM = 5;
export const PRINT_LOGO_MAX_SIZE_MM = 80;
/** Ancho máximo (≈ 64 px) con el que imprime un logo en el modo anterior. */
export const PRINT_LOGO_LEGACY_MAX_MM = 17;

const TICKETS_WITHOUT_LOGO_SIZE: ReadonlySet<string> = new Set(['kitchen_ticket']);

export type TicketLogoPreset = 'small' | 'medium' | 'large';

/** Lo que se aplica a todos los tickets: un tamaño con nombre o una medida. */
export type TicketLogoSizeChoice = { preset: TicketLogoPreset } | { size_mm: number };

/** ¿Este formato, en este papel, es un ticket cuyo logo sigue el tamaño de los tickets? */
export function isTicketLogo(
  formatType: string | null | undefined,
  paper: PrintGeometryPaperInput | null | undefined,
): boolean {
  return !TICKETS_WITHOUT_LOGO_SIZE.has(formatType ?? '') && resolvePrintGeometry(paper).is_roll;
}

/** Pequeño, Mediano (el defecto) y Grande en mm: 14/28/42 en 80 mm, 10/20/30 en 58 mm. */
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

/** ¿La tienda ya eligió un tamaño (en mm o «Ancho»)? */
export function hasChosenLogoSize(logo: PrintLogoBlock | null | undefined): boolean {
  return typeof logo?.size_mm === 'number' || logo?.position === 'full';
}

/** Medida con la que imprime un logo sin tamaño elegido. */
export function defaultLogoSizeMm(
  formatType: string | null | undefined,
  paper: PrintGeometryPaperInput | null | undefined,
): number {
  return isTicketLogo(formatType, paper) ? ticketLogoPresets(paper).medium : PRINT_LOGO_DEFAULT_SIZE_MM;
}
