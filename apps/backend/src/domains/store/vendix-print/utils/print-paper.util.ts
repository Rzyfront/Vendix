/** Papel de una impresora o de un documento. */
export type PaperKind = 'roll' | 'sheet';

/** El rollo más ancho. Un papel mayor es de hojas: 216 mm es el que ofrece la pantalla. */
const MAX_ROLL_MM = 120;

export const paperKindOf = (paperWidthMm: number): PaperKind =>
  paperWidthMm > MAX_ROLL_MM ? 'sheet' : 'roll';
export const isSheetPaper = (paperWidthMm: number): boolean =>
  paperKindOf(paperWidthMm) === 'sheet';

/** Tamaño ya orientado y márgenes con los que se armó una hoja. */
export interface SheetPage {
  width_mm: number;
  height_mm: number;
  margins: { top: number; right: number; bottom: number; left: number };
}

const NAMED_SIZES: Record<string, readonly [number, number]> = {
  letter: [215.9, 279.4],
  legal: [215.9, 355.6],
  a4: [210, 297],
  a5: [148, 210],
};
const MM = /^(\d+(?:\.\d+)?)(?:mm)?$/i;

const lengths = (value: string): number[] | null => {
  const parts = value.trim().split(/\s+/).map((part) => MM.exec(part)?.[1]);
  return parts.every((part) => part !== undefined) ? parts.map(Number) : null;
};

function sizeOf(value: string): readonly [number, number] | null {
  const words = value.trim().toLowerCase().split(/\s+/);
  const named = NAMED_SIZES[words.find((w) => w in NAMED_SIZES) ?? ''];
  if (named) return words.includes('landscape') ? [named[1], named[0]] : named;
  const size = lengths(value);
  return size?.length === 2 ? [size[0], size[1]] : null;
}

/**
 * La página que la hoja le pide al navegador en su `@page`: es la misma que se ve
 * en la vista previa, así que es la que tiene que salir. `null` = no es una hoja
 * (un rollo pide `80mm auto`) o no se entiende.
 */
export function sheetPageOf(html: string): SheetPage | null {
  let size: readonly [number, number] | null = null;
  let margin: number[] | null = null;
  // Como en el navegador, manda la última regla.
  for (const [, body] of html.matchAll(/@page\s*\{([^}]*)\}/gi)) {
    for (const declaration of body.split(';')) {
      const [name, value] = declaration.replace(/!important/i, '').split(':');
      if (value === undefined) continue;
      if (name.trim().toLowerCase() === 'size') size = sizeOf(value);
      if (name.trim().toLowerCase() === 'margin') margin = lengths(value);
    }
  }
  if (!size || !margin?.length || margin.length > 4) return null;
  const [width_mm, height_mm] = size;
  const [top, right = top, bottom = top, left = right] = margin;
  const fits =
    Math.min(width_mm, height_mm) >= 90 &&
    Math.max(width_mm, height_mm) <= 450 &&
    left + right < width_mm - 20 &&
    top + bottom < height_mm - 20;
  return fits ? { width_mm, height_mm, margins: { top, right, bottom, left } } : null;
}

/** Vendix Print imprime hojas desde la 1.1. */
export function supportsSheets(appVersion: string | null): boolean {
  const [major, minor] = (appVersion ?? '').split('.').map((part) => parseInt(part, 10) || 0);
  return major > 1 || (major === 1 && minor >= 1);
}
