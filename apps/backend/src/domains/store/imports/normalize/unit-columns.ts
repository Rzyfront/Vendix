import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { unitOf } from './value-parsers';

/**
 * Columns of a list of products that say the unit of each row («Unidad de
 * medida: kg»), and not a size («Medida: 40x60») nor a kind of product (u5-55).
 */

/** Titles whose cells are read as the unit of the quantity. */
const UNIT_TITLE = /^(?:unidad(?:es)?|unid|um|umd|und|medida|(?:unidad|unid|und|u) (?:de )?(?:medida|venta|inventario|stock|base)(?: um)?|tipo (?:de )?unidad(?: (?:de )?medida)?)$/;
/** Titles that name a unit whatever their cells say; «Medida» alone may be a size. */
const NAMES_UNIT = /\b(?:unidad(?:es)?|unid|und|u) (?:de )?medida\b|\btipo (?:de )?unidad\b/;
const SIZE = 'medida';
/** Its cells may say the unit («Kg») or how the product comes («Caja x 12», «M»). */
const PRESENTATION = 'presentacion';
/** Fields a title with those words would take by its synonyms. */
const TAKEN_BY_MISTAKE: ReadonlySet<string> = new Set(['variant_size', 'product_type']);

export const isUnitTitle = (header: unknown): boolean => UNIT_TITLE.test(headerKey(String(header ?? '')));

/** Unit of a cell of those columns: «kg», «Kilogramo (kg)», «KG - Kilogramo». Its parts must say the same one: «Rollo (m)» is a roll. */
export function writtenUnit(cell: string): string | null {
  const whole = unitOf(cell);
  if (whole) return whole;
  const units = new Set(cell.split(/[()[\]]|\s*[-–]\s*/).filter((part) => part.trim()).map(unitOf));
  return units.size === 1 ? [...units][0] : null;
}

/** «Presentación: Kg» says the unit of the row; «Caja x 12», «Rollo» or «M» say nothing of it. */
export const isPresentationUnit = (header: unknown, cell: string): boolean =>
  headerKey(String(header ?? '')) === PRESENTATION && cell.trim().length > 1 && writtenUnit(cell) !== null;

/** «Medida: m», taken as a size: the unit it may be. */
export const sizeAsUnit = (header: unknown, cell: string): string | null => (headerKey(String(header ?? '')) === SIZE ? unitOf(cell) : null);

/** «kg», «und», «Rollo». A letter alone may be a size (M, L, G), and «40x60» is one. */
function sayUnits(cells: readonly string[]): boolean {
  const said = cells.map((cell) => cell.trim()).filter(Boolean);
  return said.some((cell) => cell.length > 1 && writtenUnit(cell) !== null) && said.every((cell) => writtenUnit(cell) !== null || /^\p{L}[\p{L}. ]+$/u.test(cell));
}

/** The column says the unit of its rows. `cells`: the ones of its rows. */
export function isUnitColumn(header: string, cells: readonly string[]): boolean {
  if (!isUnitTitle(header)) return false;
  if (headerKey(header) === SIZE) return sayUnits(cells);
  // «Unidades: 24» is a quantity.
  return cells.some((cell) => cell.trim()) && !cells.some((cell) => /\d/.test(cell));
}

/** A column of units never becomes the size or the kind of the product. */
export const isUnitNotField = (header: string, field: string, cells: readonly string[]): boolean =>
  TAKEN_BY_MISTAKE.has(field) && (NAMES_UNIT.test(headerKey(header)) || isUnitColumn(header, cells));
