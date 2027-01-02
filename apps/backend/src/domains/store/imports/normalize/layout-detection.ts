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

/** What a report writes under its table, never the title of the next one. */
const FOOTER_TEXT =
  /^((reporte |informe |documento |archivo )?(generado|impreso|exportado|elaborado) (por|el|en|desde)|fecha (y hora )?de (impresion|generacion)|pagina \d+|fin del? (reporte|informe|listado))\b/;

/** One source row as text cells, with its 1-based number. */
export interface SourceLine {
  row_number: number;
  cells: string[];
  /** Cells as the extractor gave them (native numbers of JSON sources). */
  values?: unknown[];
  /** Columns of a count merged over several rows: it stays in the first one, and nobody knows how much is of each. */
  merged?: number[];
  /** What the cells whose formula failed say («#N/A»), by column: blank in `cells`. */
  errors?: ReadonlyMap<number, string>;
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

/** Not a value, and not a «Key: value» pair of a title block. */
function readsAsName(text: string): boolean {
  return text !== '' && !/:\s*\S/.test(text) && !isValueText(text);
}

/** A label: a name, and short. */
function isLabelText(text: string): boolean {
  return text.length <= HEADER_MAX_CHARS && readsAsName(text);
}

/** Titles kept of one table, the nearest to its header. */
const MAX_TITLES = 10;
/** A title longer than {@link HEADER_MAX_CHARS} is read too: it may say whose list it is. */
const TITLE_MAX_CHARS = 400;
const isTitleText = (text: string): boolean => text.length <= TITLE_MAX_CHARS && readsAsName(text);
/** So long that it is a sentence: it only leaves in doubt, never decides. */
export const isLongTitle = (title: string): boolean => title.length > HEADER_MAX_CHARS;
/** «NIT: 900…», «Empresa: Ferretería Prueba»: whose the report is or how it was made, not what it lists. */
const REPORT_DATA =
  /^(nit|rut|empresa|razon social|negocio|compania|direccion|telefonos?|celular|correo|e ?mail|ciudad|sede|sucursal|bodega|fecha.*|hora|periodo|desde|hasta|ano|mes|usuario|vendedora?|asesora?|responsable|elaboro|elaborado.*|generado.*|impreso.*|pagina|version|moneda)$/;
const ONE_PERSON = /^(cliente|proveedora?|tercero|cajer[oa]|meser[oa]|emplead[oa]|trabajadora?|conductora?|socio|contacto)$/;
/** «LISTADO: EMPLEADOS»: what it lists comes after. */
const NAMES_WHAT_FOLLOWS = /^(lista|listado|relacion|reporte|informe|tabla|hoja|titulo|modulo|nombre|archivo)( de(l)?)?$/;

/** What one text above a table names, or `null`: a figure, a date, «NIT: 900…». */
function namedBy(text: string): string | null {
  const [, key, value] = /^([^:]*):\s*(\S.*)$/.exec(text) ?? [];
  if (key === undefined) return isTitleText(text) ? text.replace(/:\s*$/, '') : null;
  const label = normalizeLabel(key);
  if (REPORT_DATA.test(label)) return null;
  const said = NAMES_WHAT_FOLLOWS.test(label) || !isTitleText(key) ? value : isTitleText(value) ? `${key} ${value}` : key;
  return isTitleText(said) ? said : null;
}

/**
 * What is written above a table, top down: every text that reads as a name,
 * since the one that says what the table is may have the name of the business
 * or the month under it. Rows of one to three cells; not «Generado el…».
 */
export function tableTitles(above: readonly SourceLine[]): string[] {
  const titles = above.flatMap((line) => {
    const texts = line.cells.filter((c) => c !== '');
    if (texts.length > 3 || isFooterLine(line.cells)) return [];
    // «NIT | 900…», «Empresa | Ferretería Prueba»: a pair in two cells.
    if (texts.length > 1 && REPORT_DATA.test(normalizeLabel(texts[0]))) return [];
    // «Cliente | Distribuidora ABC»: one person of the report, not whose list it is.
    if (texts.length > 1 && ONE_PERSON.test(normalizeLabel(texts[0])) && texts.slice(1).some(isTitleText)) return [texts.join(' ')].filter(isTitleText);
    return texts.flatMap((text) => namedBy(text) ?? []);
  });
  return [...new Set(titles)].slice(-MAX_TITLES);
}

/** A year written alone («2024»): a column label of pivot and comparative reports. */
function isYearText(text: string): boolean {
  if (!/^\d{4}$/.test(text)) return false;
  const year = Number(text);
  return year >= 1900 && year <= 2100;
}

/**
 * A row of labels: at least `minCells` cells, ≥ 70 % of them labels. Years
 * («Producto | 2024 | 2025») count as labels when the row has a real label
 * and every other cell is a different year.
 */
export function isHeaderLike(
  cells: readonly string[],
  minCells: number,
): boolean {
  const filled = cells.filter((c) => c !== '');
  if (filled.length < Math.max(1, minCells)) return false;
  const labels = filled.filter(isLabelText).length;
  if (labels / filled.length >= 0.7) return true;
  const rest = filled.filter((c) => !isLabelText(c));
  return (
    labels > 0 && rest.every(isYearText) && new Set(rest).size === rest.length
  );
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
    if (
      valueOverValue(window[i], window[i + 1]) ||
      (i > 0 && valueOverValue(window[i - 1], window[i]))
    )
      continue;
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
 * A header candidate with a value cell (not a year) over another value cell
 * is the first data row of a table without header («Juan Pérez | Bogotá |
 * 3001234567» over «Ana Gómez | Cali | 3109876543»): headers are labels.
 * Checked against the row below and, for the last candidates, the row above.
 */
function valueOverValue(candidate: SourceLine, next?: SourceLine): boolean {
  if (!next) return false;
  return candidate.cells.some(
    (c, i) =>
      c !== '' &&
      !isYearText(c) &&
      isValueText(c) &&
      isValueText(next.cells[i] ?? ''),
  );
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
  /^((gran|sub) ?)?totale?s?( generale?s?| a pagar)?$|^sumas?( iguales)?$/;
/** «TOTAL CARTERA», «Saldo total», «Total por cobrar»: the whole table, with one figure (u6-13). */
const WHOLE_TOTAL_LABEL =
  /^(gran )?total (de )?(la |las |los )?(cartera|saldos?|deudas?|cuentas por (cobrar|pagar)|por (cobrar|pagar))$|^saldo total( (de )?(la )?cartera)?$/;
/** «Total de la bodega», «Total por cliente»: a total only with ≥ 2 figures. */
const QUALIFIED_TOTAL_LABEL = /^((gran|sub) ?)?totale?s? (del?|por|para) .+$/;
/** «2 registros», «15 ítems»: a count next to a total label. */
const COUNT_TEXT =
  /^\d[\d.,]*\s+(registros?|items?|ítems?|filas?|productos?|documentos?|facturas?|terceros?|lineas?|líneas?)$/i;
/** A currency code next to a total label («TOTAL | COP | 3.000»). */
const CURRENCY_CODE_TEXT = /^(cop|usd|eur|us\$|\$|€)$/i;
/**
 * «Total registros: 5», «Total: $ 1.234.000» alone in its row. No two
 * repeated classes overlap (linear on any input), and a label longer than
 * `TOTAL_LABEL_MAX_CHARS` is never a total: cell text has no length cap.
 */
const TOTAL_WITH_VALUE =
  /^((gran|sub) ?)?totale?s?\b[^:]{0,40}:[-+$\s]*\d[\d.,\s]*$/i;
const TOTAL_LABEL_MAX_CHARS = 120;

/**
 * A totals row: one label cell («Total», «Subtotal», «Gran total», «Total
 * general», «Sumas iguales»…) and every other filled cell a figure, at least
 * one. A qualified label («Total de la bodega») needs two figures, so a
 * product named «Total de limpieza» with its price stays a data row. A lone
 * «Total registros: 5» cell is a total too, and a count cell next to the
 * label («TOTAL | 2 registros | 3.500») or a currency code («TOTAL | COP |
 * 3.000») does not stop it.
 */
export function isTotalLine(cells: readonly string[]): boolean {
  let label: string | null = null;
  let figures = 0;
  for (const cell of cells) {
    if (cell === '') continue;
    if (isNumericText(cell)) {
      figures++;
      continue;
    }
    // «TOTAL | 2 registros | 3.500»: the count is part of the total.
    if (COUNT_TEXT.test(cell) || CURRENCY_CODE_TEXT.test(cell)) continue;
    if (label !== null) return false;
    label = cell;
  }
  if (label === null || label.length > TOTAL_LABEL_MAX_CHARS) return false;
  if (figures === 0) return TOTAL_WITH_VALUE.test(label);
  const key = normalizeLabel(label);
  if (TOTAL_LABEL.test(key) || WHOLE_TOTAL_LABEL.test(key)) return true;
  return figures >= 2 && QUALIFIED_TOTAL_LABEL.test(key);
}

/**
 * How much a totals row says of the whole table (u6-13): 2 «Gran total»,
 * «Total general»; 1 «Total», «Sumas iguales»; 0 a subtotal or a total of
 * something («Total de la bodega»), which is only a part of it.
 */
export function wholeTotalRank(cells: readonly string[]): 0 | 1 | 2 {
  const label = cells.find((cell) => cell !== '' && !isNumericText(cell) && !COUNT_TEXT.test(cell) && !CURRENCY_CODE_TEXT.test(cell));
  const key = normalizeLabel(label ?? '');
  if (WHOLE_TOTAL_LABEL.test(key)) return 1;
  if (!TOTAL_LABEL.test(key) || /^sub/.test(key)) return 0;
  return /^gran|generale?s?$/.test(key) ? 2 : 1;
}

/** «Generado por…», «Página 1 de 3»: a one-cell row that closes a report. */
export function isFooterLine(cells: readonly string[]): boolean {
  return (
    nonEmptyCount(cells) === 1 &&
    FOOTER_TEXT.test(normalizeLabel(cells.find((c) => c !== '') ?? ''))
  );
}

/**
 * After a gap inside the data, does a new table start at `lines[k]`? Only at
 * `k = 0`, or at `k = 1` under a one-cell title. The candidate must be a row
 * of labels different from the current header and that does not read as a
 * data row of the current table (`isDataRow`), followed by a row with a
 * value (figure, date, e-mail, document) under one of its labels. Rows of
 * text only after a gap stay in the current table (the user can still split
 * it in the layout adjustment of the preview).
 */
export function newTableStartIndex(
  lines: readonly SourceLine[],
  currentHeaderKey: string | null,
  isDataRow: (cells: readonly string[]) => boolean = () => false,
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
    // A data row of the current table with a lot of text is not a header.
    if (isDataRow(candidate.cells)) continue;
    const valueUnderLabel = candidate.cells.some(
      (c, i) => c !== '' && isValueText(next.cells[i] ?? ''),
    );
    if (valueUnderLabel) return k;
  }
  return null;
}
