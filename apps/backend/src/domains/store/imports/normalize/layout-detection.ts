/**
 * Layout of a raw sheet: which row is the header, whether a header band sits
 * above it (merged group titles), which rows are totals and which non-blank
 * row after a gap starts another table.
 */
import { normalizeLabel } from '@common/ai-ingest/sheets/sheet-parser.service';
import {
  isDateText,
  isDocumentText,
  isEmailText,
  isNumericText,
} from './value-parsers';

/** One source row as text cells, with its 1-based number. */
export interface SourceLine {
  row_number: number;
  cells: string[];
  /** Cells as the extractor gave them (native numbers of JSON sources). */
  values?: unknown[];
}

/** Rows scanned to find the header (same window as the sheet parser). */
export const HEADER_SCAN_ROWS = 20;
/** Non-blank rows read after a gap to decide whether another table starts. */
export const GAP_LOOKAHEAD_ROWS = 3;
const HEADER_MAX_CHARS = 80;

export function nonEmptyCount(cells: readonly string[]): number {
  let n = 0;
  for (const c of cells) if (c !== '') n++;
  return n;
}

export function isBlankLine(cells: readonly string[]): boolean {
  return nonEmptyCount(cells) === 0;
}

/** A value (figure, date, e-mail, document) as opposed to a label. */
export function isValueText(text: string): boolean {
  return (
    isNumericText(text) ||
    isDateText(text) ||
    isEmailText(text) ||
    isDocumentText(text)
  );
}

/** A label: short, not a value, and not a «Key: value» pair of a title block. */
function isLabelText(text: string): boolean {
  return (
    text !== '' &&
    text.length <= HEADER_MAX_CHARS &&
    !/:\s*\S/.test(text) &&
    !isValueText(text)
  );
}

/** A row of labels: at least `minCells` cells, ≥ 70 % of them labels. */
export function isHeaderLike(
  cells: readonly string[],
  minCells: number,
): boolean {
  const filled = cells.filter((c) => c !== '');
  if (filled.length < Math.max(1, minCells)) return false;
  const labels = filled.filter(isLabelText).length;
  return labels / filled.length >= 0.7;
}

/** Comparable key of a row (to spot a repeated header). */
export function lineKey(cells: readonly string[]): string {
  const keys = cells.map((c) => normalizeLabel(c));
  while (keys.length && keys[keys.length - 1] === '') keys.pop();
  return keys.join('|');
}

/**
 * Index of the header inside the first non-blank rows: the first row of
 * labels covering at least half of the widest row (two cells minimum when
 * the table is wider than one column). Rows above it are titles. `null` when
 * no row qualifies: the table is read by position.
 */
export function findHeaderIndex(window: readonly SourceLine[]): number | null {
  const width = Math.max(0, ...window.map((l) => nonEmptyCount(l.cells)));
  if (width === 0) return null;
  const minCells = width <= 1 ? 1 : Math.max(2, Math.ceil(width * 0.5));
  for (let i = 0; i < window.length; i++) {
    if (!isHeaderLike(window[i].cells, minCells)) continue;
    // A one-column «header» with nothing under it is just a title.
    if (width <= 1 && i === window.length - 1) return null;
    // A band of group titles right above the real header is not the header.
    const next = window[i + 1];
    if (
      next &&
      isHeaderLike(next.cells, minCells) &&
      isHeaderBand(window[i], next)
    )
      return i + 1;
    return i;
  }
  return null;
}

/**
 * The row right above the header is a band of group titles («Datos del
 * cliente» over «Nombre | NIT | Ciudad») when it is adjacent, has at least
 * two labels, each one over a filled header cell, and at most
 * half as many cells as the header.
 */
export function isHeaderBand(band: SourceLine, header: SourceLine): boolean {
  if (band.row_number !== header.row_number - 1) return false;
  const filled = band.cells
    .map((text, index) => ({ text, index }))
    .filter((c) => c.text !== '');
  if (filled.length < 2) return false;
  if (filled.length * 2 > nonEmptyCount(header.cells)) return false;
  return filled.every(
    (c) => isLabelText(c.text) && (header.cells[c.index] ?? '') !== '',
  );
}

function columnLetter(index: number): string {
  let out = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    out = String.fromCharCode(65 + ((n - 1) % 26)) + out;
  }
  return out;
}

export function positionalHeader(index: number): string {
  return `Columna ${columnLetter(index)}`;
}

/**
 * Header names over `width` source columns: the band label (filled to the
 * right until the next band cell, as a merged range would) joined with `·`,
 * «Columna C» for an unnamed column, and «(2)» for a repeated name.
 */
export function buildHeaderNames(
  headerCells: readonly string[] | null,
  width: number,
  band: readonly string[] | null = null,
): string[] {
  const names: string[] = [];
  let groupLabel = '';
  for (let i = 0; i < width; i++) {
    const base = headerCells?.[i] ?? '';
    if (band) {
      if ((band[i] ?? '') !== '') groupLabel = band[i];
      else if (base === '') groupLabel = '';
    }
    let name =
      groupLabel && base ? `${groupLabel} · ${base}` : base || groupLabel;
    if (!name) name = positionalHeader(i);
    names.push(name);
  }
  const seen = new Map<string, number>();
  return names.map((name) => {
    const key = normalizeLabel(name);
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return n === 1 ? name : `${name} (${n})`;
  });
}

const TOTAL_LABEL =
  /^((gran|sub) ?)?totale?s?( generale?s?| a pagar| del? .+| (por|para) .+)?$|^sumas?( iguales)?$/;

/**
 * A totals row: one label cell («Total», «Subtotal», «Gran total», «Total
 * general», «Sumas iguales», «Total de la bodega»…) and every other filled
 * cell a figure, at least one.
 */
export function isTotalLine(cells: readonly string[]): boolean {
  let label = false;
  let figures = 0;
  for (const cell of cells) {
    if (cell === '') continue;
    if (isNumericText(cell)) {
      figures++;
      continue;
    }
    if (label || !TOTAL_LABEL.test(normalizeLabel(cell))) return false;
    label = true;
  }
  return label && figures > 0;
}

/**
 * After a gap inside the data, does a new table start at `lines[k]`? Only at
 * `k = 0`, or at `k = 1` under a one-cell title. The candidate must be a row
 * of labels different from the current header, followed by a row with a
 * value (figure, date, e-mail, document) under one of its labels. Rows of
 * text only after a gap stay in the current table (the user can still split
 * it in the layout adjustment of the preview).
 */
export function newTableStartIndex(
  lines: readonly SourceLine[],
  currentHeaderKey: string | null,
): number | null {
  for (let k = 0; k <= 1 && k < lines.length; k++) {
    if (k === 1 && nonEmptyCount(lines[0].cells) !== 1) break;
    const candidate = lines[k];
    const next = lines[k + 1];
    if (!next) break;
    if (!isHeaderLike(candidate.cells, 2)) continue;
    if (
      currentHeaderKey !== null &&
      lineKey(candidate.cells) === currentHeaderKey
    )
      continue;
    const valueUnderLabel = candidate.cells.some(
      (c, i) => c !== '' && isValueText(next.cells[i] ?? ''),
    );
    if (valueUnderLabel) return k;
  }
  return null;
}
