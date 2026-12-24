import type {
  PositionedText,
  SheetCell,
} from '../../../vexi/attachment-text-extractor';
import { ParsedTransaction } from './interfaces/parsed-transaction.interface';
import {
  calendarDate,
  dateInPeriod,
  monthPeriod,
  parseStatementDate,
  splitShortDate,
  splitStatementDate,
  StatementDateFormat,
  StatementPeriod,
} from './statement-date.util';

/**
 * QUI-1330 — tabla de movimientos de un extracto en PDF o Excel. No conoce el
 * formato de ningún banco: ubica los títulos de las columnas por su nombre y
 * lee debajo. Lo que no entiende lo dice; la prueba de saldos decide si lo
 * leído está completo. Sin Nest ni Prisma: se prueba solo.
 */

export interface TextCell {
  text: string;
  x: number;
  width: number;
  /** Número de Excel: vale por sí mismo, sin separadores que interpretar. */
  value?: number;
  /** Celda de una hoja: su columna es exacta, no se busca la más cercana. */
  fixed?: true;
}

export interface TextLine {
  page: number;
  y: number;
  cells: TextCell[];
}

type ColumnRole =
  | 'date'
  | 'description'
  | 'reference'
  | 'debit'
  | 'credit'
  | 'amount'
  | 'balance'
  | 'nature'
  | 'other';

interface Column {
  role: ColumnRole;
  from: number;
  to: number;
}

type RowCells = Partial<Record<ColumnRole, TextCell>> & {
  /** «+» o «-» impreso aparte, después del valor. */
  sign?: { text: string; near: boolean };
};

export interface TableRow {
  line: TextLine;
  cells: RowCells;
}

export interface StatementTable {
  rows: TableRow[];
  /** Encabezado, resumen y pies: todo lo que no es un movimiento. */
  loose: TextLine[];
  /** Cuántas líneas sueltas van antes de la tabla. */
  heading: number;
}

export interface TableReading {
  transactions: ParsedTransaction[];
  errors: string[];
  opening_balance?: number;
  closing_balance?: number;
  account_number?: string;
  account_candidates: string[];
  period?: StatementPeriod;
  /** Primer día en que el saldo impreso no sigue al anterior. */
  break_at?: Date;
}

export const normalizeText = (value: string): string =>
  value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

// ─── Líneas ──────────────────────────────────────────────────────────

const SAME_LINE = 3;
const WORD_GAP = 4;

const joinable = (left: TextCell, right: PositionedText): boolean =>
  right.x - (left.x + left.width) <= WORD_GAP &&
  !splitStatementDate(left.text) &&
  (/^[-+$(]+$/.test(left.text) ||
    (!isMoney(right.text) && !isMoney(left.text)));

const LONE_SIGN = /^[-+−–]$/;

const gapBetween = (
  left: { x: number; width: number },
  right: { x: number },
): number => right.x - (left.x + left.width);

/** Un signo suelto más cerca del valor anterior que del texto que sigue. */
const closesValue = (cells: TextCell[], next: PositionedText): boolean => {
  const [value, sign] = cells.slice(-2);
  return (
    !!sign &&
    LONE_SIGN.test(sign.text) &&
    isMoney(value.text) &&
    gapBetween(value, sign) <= gapBetween(sign, next)
  );
};

export function linesFromPdf(pages: PositionedText[][]): TextLine[] {
  return pages.flatMap((items, page) => {
    const lines: TextLine[] = [];
    for (const item of [...items].sort((a, b) => a.y - b.y)) {
      const last = lines[lines.length - 1];
      if (last && item.y - last.y <= SAME_LINE) last.cells.push({ ...item });
      else lines.push({ page, y: item.y, cells: [{ ...item }] });
    }
    for (const line of lines) {
      const cells: TextCell[] = [];
      for (const item of line.cells.sort((a, b) => a.x - b.x)) {
        const last = cells[cells.length - 1];
        const next = { ...item, y: line.y };
        if (last && joinable(last, next) && !closesValue(cells, next)) {
          const glue = /[-+$(]$/.test(last.text) ? '' : ' ';
          last.text = `${last.text}${glue}${item.text}`;
          last.width = item.x + item.width - last.x;
        } else {
          cells.push({ text: item.text, x: item.x, width: item.width });
        }
      }
      line.cells = cells;
    }
    return lines;
  });
}

const CELL_STEP = 100;
const CELL_WIDTH = 90;

export function linesFromCells(rows: SheetCell[][], page = 0): TextLine[] {
  return rows.flatMap((row, y) => {
    const cells = row.flatMap((value, column): TextCell[] => {
      const text = value === null ? '' : String(value).trim();
      if (!text) return [];
      return [
        {
          text,
          x: column * CELL_STEP,
          width: CELL_WIDTH,
          fixed: true,
          ...(typeof value === 'number' && { value }),
        },
      ];
    });
    return cells.length > 0 ? [{ page, y: y * CELL_STEP, cells }] : [];
  });
}

// ─── Valores ─────────────────────────────────────────────────────────

const MONEY =
  /^[-+−–(]?\s*(?:cop|usd)?\s*\$?\s*[-+−–]?\s*(\d[\d.,']*|[.,]\d+)\s*\)?\s*[-+−–]?$/i;

/** Tiene forma de valor: signo, pesos o separadores; «123456» no basta. */
export const isMoney = (text: string): boolean =>
  MONEY.test(text) && /[$.,]/.test(text) && !splitStatementDate(text);

const looksLikeDate = (text: string): boolean =>
  splitStatementDate(text) !== null ||
  /^\d{1,2}\s+\d{1,2}$/.test(text) ||
  /^\d{1,4}\s*[/\-.]\s*\d{1,2}(\s*[/\-.]\s*\d{0,4})?$/.test(text) ||
  /^\d{1,2}[\s/-]*(de\s+)?(ene|feb|mar|abr|may|jun|jul|ago|sep|oct|nov|dic|jan|apr|aug|dec)[a-z]*\.?$/i.test(
    text,
  );

/**
 * Separador decimal de todo el documento, no de cada valor: «1.500» solo se
 * entiende mirando los demás. `null` si unos valores contradicen a otros.
 */
export function decimalSeparator(texts: string[]): ',' | '.' | null {
  const votes = new Set<',' | '.'>();
  const other = (mark: string): ',' | '.' => (mark === ',' ? '.' : ',');
  for (const text of texts) {
    const marks = text.match(/[.,]/g) ?? [];
    if (marks.length === 0) continue;
    const last = marks[marks.length - 1] as ',' | '.';
    const decimals = /[.,](\d*)\D*$/.exec(text)?.[1].length ?? 0;
    if (new Set(marks).size === 2) votes.add(last);
    else if (marks.length > 1 || decimals === 3) votes.add(other(last));
    else votes.add(last);
  }
  if (votes.size > 1) return null;
  return [...votes][0] ?? '.';
}

/** Centavos con su signo, o null si no es un valor. */
export function moneyCents(cell: TextCell, decimal: ',' | '.'): number | null {
  if (cell.value !== undefined) return Math.round(cell.value * 100);
  if (!MONEY.test(cell.text)) return null;
  const digits = cell.text
    .replace(/[^\d.,]/g, '')
    .replace(decimal === ',' ? /\./g : /,/g, '')
    .replace(',', '.');
  const cents = Math.round(Number(digits) * 100);
  if (!Number.isFinite(cents)) return null;
  return /[-−–(]/.test(cell.text) ? -cents : cents;
}

// ─── Columnas ────────────────────────────────────────────────────────

/** El orden importa: «Saldo» y «Valor débito» van antes que «Valor». */
function roleOf(title: string): ColumnRole | null {
  const text = normalizeText(title).replace(/[.:*]+$/, '');
  if (!text || text.length > 45) return null;
  const has = (pattern: RegExp) => pattern.test(text);
  const debit = has(/\b(debitos?|cargos?|retiros?|egresos?|salidas?|debit)\b/);
  const credit = has(
    /\b(creditos?|abonos?|depositos?|consignaciones|ingresos?|entradas?|credit)\b/,
  );
  if (has(/^(fecha|f\.|date\b|dia$)/)) {
    return has(/\b(valor|efectiva)\b/) ? 'other' : 'date';
  }
  if (has(/\b(saldo|balance)\b/)) return 'balance';
  if (debit && credit) return 'nature';
  if (debit) return 'debit';
  if (credit) return 'credit';
  if (has(/^(naturaleza|signo|d\s*\/\s*c|tipo)$/)) return 'nature';
  if (has(/\b(valor|monto|importe|amount)\b/)) return 'amount';
  if (has(/\b(descripcion|concepto|detalle|transaccion|movimiento|description)\b/)) {
    return 'description';
  }
  if (has(/\b(referencia|ref|documento|doc|comprobante|cheque|numero|no|nro)\b/)) {
    return 'reference';
  }
  return has(/^(oficina|sucursal|canal|ciudad|hora|cuenta|codigo|moneda)\b/)
    ? 'other'
    : null;
}

function headerColumns(line: TextLine): Column[] | null {
  const columns = line.cells.map(
    (cell): Column => ({
      role: (cell.value === undefined && roleOf(cell.text)) || 'other',
      from: cell.x,
      to: cell.x + cell.width,
    }),
  );
  const has = (role: ColumnRole) => columns.some((item) => item.role === role);
  const complete =
    has('date') &&
    has('description') &&
    (has('amount') || (has('debit') && has('credit')));
  // Una frase del encabezado puede nombrar tres columnas; un título, no trae
  // valores al lado.
  return complete && !line.cells.some((cell) => isMoney(cell.text))
    ? columns
    : null;
}

const NUMERIC: ColumnRole[] = ['debit', 'credit', 'amount', 'balance'];
const TEXTUAL: ColumnRole[] = ['description', 'reference', 'nature', 'other'];

function nearest(
  cell: TextCell,
  columns: Column[],
  roles: ColumnRole[] | null,
): Column | null {
  const from = cell.x;
  const to = cell.x + cell.width;
  const score = (column: Column) => {
    const overlap = Math.min(to, column.to) - Math.max(from, column.from);
    return overlap > 0
      ? overlap / Math.min(to - from || 1, column.to - column.from || 1)
      : overlap;
  };
  return columns
    .filter((column) => !roles || roles.includes(column.role))
    .reduce<Column | null>(
      (best, column) =>
        !best || score(column) > score(best) ? column : best,
      null,
    );
}

/** Hasta dónde un «-» suelto es el signo del valor y no una casilla vacía. */
const SIGN_GAP = 12;

const joined = (items: TextCell[]): TextCell => {
  if (items.length === 1) return items[0];
  const last = items[items.length - 1];
  return {
    text: items.map((item) => item.text).join(' '),
    x: items[0].x,
    width: last.x + last.width - items[0].x,
  };
};

function rowOf(line: TextLine, columns: Column[]): RowCells | null {
  const cells: RowCells = {};
  const references: TextCell[] = [];
  const has_nature = columns.some((column) => column.role === 'nature');
  for (const [index, cell] of line.cells.entries()) {
    const before = line.cells[index - 1];
    if (
      !cell.fixed &&
      !has_nature &&
      LONE_SIGN.test(cell.text) &&
      before &&
      before === cells.amount
    ) {
      const next = line.cells[index + 1];
      const gap = gapBetween(before, cell);
      cells.sign = {
        text: cell.text,
        near: gap <= SIGN_GAP && (!next || gap <= gapBetween(cell, next)),
      };
      continue;
    }
    // El «$» impreso aparte no es la referencia.
    if (!cell.fixed && cell.text === '$') continue;
    // «500.00» parece día y mes: lo dice la columna en que cae.
    const is_value =
      isMoney(cell.text) &&
      NUMERIC.includes(nearest(cell, columns, null)?.role ?? 'other');
    const kind = !is_value && looksLikeDate(cell.text)
      ? (['date', 'other', 'description', 'reference'] as ColumnRole[])
      : cell.value === undefined && isMoney(cell.text)
        ? NUMERIC
        : /\d/.test(cell.text) && MONEY.test(cell.text)
          ? null
          : TEXTUAL;
    const role = cell.fixed
      ? columns.find((column) => column.from === cell.x)?.role
      : nearest(cell, columns, kind)?.role;
    if (!role || role === 'other') continue;
    if (role === 'reference') references.push(cell);
    const current = cells[role];
    cells[role] = current ? joined([current, cell]) : cell;
  }
  // Bajo un título centrado, una descripción corta queda más cerca de la
  // columna anterior: el orden de las columnas dice cuál es cuál.
  if (!line.cells[0].fixed && !cells.description && references.length > 0) {
    const order = columns.map((column) => column.role);
    const skip = references.length > 1 ? 1 : 0;
    const description = references.slice(skip);
    if (
      order[order.indexOf('description') - 1] === 'reference' &&
      /[a-záéíóúñ]/i.test(description[0].text)
    ) {
      cells.description = joined(description);
      cells.reference = skip ? references[0] : undefined;
    }
  }
  const has_value = cells.amount || cells.debit || cells.credit;
  // «TOTAL» en la columna de la fecha no es un movimiento.
  return cells.date && /\d/.test(cells.date.text) && has_value ? cells : null;
}

/** Alto máximo, en veces la separación normal, de una segunda línea de texto. */
const CONTINUATION = 1.6;

export function findStatementTable(lines: TextLine[]): StatementTable | null {
  const rows: TableRow[] = [];
  const loose: TextLine[] = [];
  let heading = 0;
  let columns: Column[] | null = null;
  let last: TableRow | null = null;
  let last_y = 0;
  let step = Infinity;

  for (const line of lines) {
    const header = headerColumns(line);
    if (header) {
      if (!columns) heading = loose.length;
      columns = header;
      last = null;
      continue;
    }
    const cells = columns && rowOf(line, columns);
    if (cells) {
      if (last && last.line.page === line.page) {
        step = Math.min(step, line.y - last.line.y);
      }
      last = { line, cells };
      last_y = line.y;
      rows.push(last);
      continue;
    }
    // La descripción que sigue en el renglón de abajo, en su misma columna.
    const [only] = line.cells;
    const description = last?.cells.description;
    if (
      last &&
      description &&
      line.cells.length === 1 &&
      line.page === last.line.page &&
      line.y - last_y <= CONTINUATION * Math.min(step, 24) &&
      Math.abs(only.x - description.x) <= 5 &&
      !isMoney(only.text)
    ) {
      last.cells.description = {
        ...description,
        text: `${description.text} ${only.text}`,
      };
      last_y = line.y;
      continue;
    }
    loose.push(line);
  }
  return columns ? { rows, loose, heading } : null;
}

// ─── Datos fuera de la tabla ─────────────────────────────────────────

const OPENING = /^(saldo (anterior|inicial|al inicio|del (mes|periodo) anterior))/;
const CLOSING =
  /^((nuevo saldo|saldo (actual|final|al corte|al cierre|a la fecha)))/;

/** El valor que acompaña a «Saldo anterior», «Saldo actual»… */
function labeledMoney(
  loose: TextLine[],
  label: RegExp,
): TextCell | undefined {
  const is_value = (cell?: TextCell) =>
    !!cell && (cell.value !== undefined || isMoney(cell.text));
  for (const [index, line] of loose.entries()) {
    for (const [position, cell] of line.cells.entries()) {
      const text = normalizeText(cell.text);
      if (!label.test(text)) continue;
      const inline = /(-?\s*\$?\s*-?[\d.,]*\d)\s*$/.exec(cell.text)?.[1].trim();
      if (inline && isMoney(inline)) {
        return { ...cell, text: inline };
      }
      const beside = line.cells[position + 1];
      if (is_value(beside)) return beside;
      // Título arriba y valor abajo.
      const below = loose[index + 1];
      const under =
        below?.page === line.page
          ? below.cells.find(
              (item) =>
                item.x < cell.x + cell.width && item.x + item.width > cell.x,
            )
          : undefined;
      if (is_value(under)) return under;
    }
  }
  return undefined;
}

const textOf = (lines: TextLine[]): string[] =>
  lines.map((line) => line.cells.map((cell) => cell.text).join(' '));

const YEAR = String.raw`(?:19|20)\d{2}`;
/** Fechas y meses con su año: después de «cuenta» no son su número. */
const DATES = new RegExp(
  [
    String.raw`(?<!\d)${YEAR}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])(?!\d)`,
    String.raw`(?<!\d)${YEAR}[/\-. ](?:0?[1-9]|1[0-2])[/\-. ](?:[12]\d|3[01]|0?[1-9])(?!\d)`,
    String.raw`(?<!\d)(?:[12]\d|3[01]|0?[1-9])[/\-. ](?:0?[1-9]|1[0-2])[/\-. ]${YEAR}(?!\d)`,
    String.raw`\b(?:ene|feb|mar|abr|may|jun|jul|ago|sep|set|oct|nov|dic)[a-z]{0,7}\.?\s*(?:del?\s+)?[/\-]?\s*${YEAR}(?!\d)`,
  ].join('|'),
  'g',
);
/** Entre «cuenta» y un número claro solo caben estas palabras. */
const ACCOUNT_WORDS =
  /^(?:[\s:.#°º|()-]|\b(?:de|del|la|su|en|ahorros?|corriente|bancaria|deposito|digital|no|nro|num|numero|n|terminad[ao]|nequi|bancolombia|davivienda|daviplata|bbva|banco|bogota)\b)*$/;

/**
 * Números que pueden ser la cuenta; vienen tapados a veces («****1234»).
 * `clear`: no cabe duda de que es la cuenta. Un año, una cédula o un código no
 * bastan para decir que el extracto es de otra.
 */
export function findAccountNumbers(
  texts: string[],
): Array<{ number: string; clear: boolean }> {
  return texts.flatMap((raw) => {
    const text = normalizeText(raw).replace(DATES, '~');
    const found = text.matchAll(
      /\b(?:cuenta|cta)\b((?:(?!\b(?:cuenta|cta)\b)[^\d*•]){0,45}?)((?:[\d*x•][\s-]?){0,30}\d{4})(?![\d/])/g,
    );
    return [...found].flatMap(([, between, printed]) => {
      const number = printed.replace(/[\s-]/g, '');
      if (new RegExp(`^${YEAR}$`).test(number)) return [];
      const clear =
        ACCOUNT_WORDS.test(between) &&
        (/[*x•]/.test(number) ||
          number.length >= 7 ||
          /terminad[ao]/.test(between));
      // «1234567890 900123456»: dos números seguidos, no uno solo.
      const parts = printed.split(/\s+/).filter((part) => /\d{7}$/.test(part));
      return [number, ...(parts.length > 1 ? parts : [])].map((value) => ({
        number: value,
        clear,
      }));
    });
  });
}

const FULL_DATE = String.raw`(\d{4}[/\-.]\d{1,2}[/\-.]\d{1,2}|\d{1,2}[/\-.]\d{1,2}[/\-.]\d{4}|\d{1,2}\s+(?:de\s+)?[a-zé]{3,10}\.?\s+(?:del?\s+)?\d{4})`;
const PERIOD = new RegExp(
  `${FULL_DATE}\\s*(?:-|a|al|hasta(?:\\s+el)?|–)\\s*:?\\s*${FULL_DATE}`,
  'i',
);

/** `exact`: el rango está impreso con sus días; si no, solo dice el mes. */
export function findPeriod(
  texts: string[],
): (StatementPeriod & { exact: boolean }) | undefined {
  for (const text of texts) {
    const match = PERIOD.exec(text);
    if (!match) continue;
    const read = (raw: string) =>
      parseStatementDate(raw, /^\d{4}/.test(raw) ? 'YMD' : 'DMY');
    try {
      const start = read(match[1]);
      const end = read(match[2]);
      if (start <= end) return { start, end, exact: true };
    } catch {
      // Dos números que parecían fechas.
    }
  }
  for (const text of texts) {
    const month = monthPeriod(normalizeText(text));
    if (month) return { ...month, exact: false };
  }
  return undefined;
}

/**
 * Día/mes o mes/día, según lo que cabe en el calendario y en el periodo
 * impreso. Si las dos caben, día/mes: así escriben los bancos de aquí.
 */
function dateOrder(
  rows: TableRow[],
  printed?: ReturnType<typeof findPeriod>,
): StatementDateFormat {
  // El mes de un título puede no ser el de los movimientos: no elige el orden
  // de una fecha completa.
  const period = printed?.exact ? printed : undefined;
  const fits = (order: StatementDateFormat) =>
    rows.filter(({ cells }) => {
      const text = cells.date?.text ?? '';
      const short = printed && splitShortDate(text);
      if (short) return dateInPeriod(short, order, printed) !== null;
      const split = splitStatementDate(text);
      if (!split || split.month) return true;
      const [a, b, c] = split.parts.map(Number);
      const date =
        split.parts[0].length === 4
          ? calendarDate(a, b, c)
          : order === 'DMY'
            ? calendarDate(c, b, a)
            : calendarDate(c, a, b);
      return (
        date !== null && (!period || (date >= period.start && date <= period.end))
      );
    }).length;
  return fits('MDY') > fits('DMY') ? 'MDY' : 'DMY';
}

// ─── Lectura ─────────────────────────────────────────────────────────

interface Movement {
  tx: ParsedTransaction;
  cents: number;
  signed: boolean;
  balance: number | null;
}

/** Del más nuevo al más viejo o al revés, según las fechas; si no, los dos. */
function possibleOrders(items: Movement[]): boolean[] {
  const span =
    items.length > 1
      ? items[items.length - 1].tx.date.getTime() - items[0].tx.date.getTime()
      : 0;
  return span === 0 ? [false, true] : [span < 0];
}

/** ¿Cada saldo sale del anterior más el movimiento? Índices donde no. */
function chainBreaks(items: Movement[], descending: boolean): number[] {
  const breaks: number[] = [];
  for (let i = 1; i < items.length; i++) {
    const [before, current] = descending
      ? [items[i], items[i - 1]]
      : [items[i - 1], items[i]];
    if (before.balance === null || current.balance === null) continue;
    if (before.balance + current.cents !== current.balance) breaks.push(i);
  }
  return breaks;
}

/** Sin signos ni columnas de entrada y salida, lo dice el saldo impreso. */
function signFromBalance(items: Movement[], opening?: number): boolean {
  const attempt = (descending: boolean) => {
    const ordered = descending ? [...items].reverse() : [...items];
    let previous = opening ?? null;
    const signs: number[] = [];
    for (const item of ordered) {
      if (item.balance === null) return null;
      if (previous === null) {
        // El primero no tiene con qué compararse.
        return null;
      }
      const delta = item.balance - previous;
      if (Math.abs(delta) !== Math.abs(item.cents)) return null;
      signs.push(delta);
      previous = item.balance;
    }
    return ordered.map((item, index) => ({ item, cents: signs[index] }));
  };
  const found = possibleOrders(items)
    .map(attempt)
    .find((result) => result !== null);
  found?.forEach(({ item, cents }) => (item.cents = cents));
  return !!found;
}

/** `context`: renglones del original que no están en la tabla (lectura con IA). */
export function readStatementTable(
  table: StatementTable,
  context: string[] = [],
): TableReading {
  const errors: string[] = [];
  const texts = [...context, ...textOf(table.loose)];
  const opening_cell = labeledMoney(table.loose, OPENING);
  const closing_cell = labeledMoney(table.loose, CLOSING);
  // Solo valores de la tabla y saldos: una cédula con puntos no decide.
  const money_texts = [
    ...table.rows.flatMap(({ cells }) =>
      [cells.amount, cells.debit, cells.credit, cells.balance].flatMap(
        (cell) => (cell && cell.value === undefined ? [cell.text] : []),
      ),
    ),
    ...[opening_cell, closing_cell].flatMap((cell) =>
      cell && cell.value === undefined ? [cell.text] : [],
    ),
  ];
  const decimal = decimalSeparator(money_texts);
  if (!decimal) {
    throw new Error(
      'Unos valores usan punto para los decimales y otros usan coma.',
    );
  }
  const balance = (cell?: TextCell) =>
    (cell && moneyCents(cell, decimal)) ?? undefined;
  let opening = balance(opening_cell);
  let closing = balance(closing_cell);
  const printed = findPeriod(texts);
  const order = dateOrder(table.rows, printed);
  // Un «+» suelto prueba que esa columna trae signos; un «-» lejos del valor
  // puede ser una casilla vacía.
  const sign_column = table.rows.some(({ cells }) => cells.sign?.text === '+');

  const items: Movement[] = [];
  table.rows.forEach(({ cells }, index) => {
    try {
      items.push(readRow(cells, order, decimal, sign_column, printed));
    } catch (error) {
      errors.push(`Movimiento ${index + 1}: ${(error as Error).message}`);
    }
  });

  const unsigned =
    items.length > 0 &&
    items.every((item) => !item.signed) &&
    items.every((item) => item.cents >= 0);
  let proven = true;
  if (unsigned) {
    // Todo entradas solo se cree si los saldos lo confirman.
    const total = items.reduce((sum, item) => sum + item.cents, 0);
    const all_credits =
      opening !== undefined &&
      closing !== undefined &&
      opening + total === closing;
    proven = all_credits || signFromBalance(items, opening);
    const confirmed =
      proven ||
      (items.length > 1 &&
        items.every((item) => item.balance !== null) &&
        possibleOrders(items).some(
          (way) => chainBreaks(items, way).length === 0,
        ));
    // Un saldo que baja justo lo que «entró» prueba que faltan los signos. En
    // los demás casos decide la prueba de saldos.
    const went_down = [false, true].some((way) =>
      items.some((item, i) => {
        const other = items[way ? i + 1 : i - 1];
        return (
          item.balance !== null &&
          other != null &&
          other.balance !== null &&
          item.cents > 0 &&
          other.balance - item.cents === item.balance
        );
      }),
    );
    if (!confirmed && went_down) {
      throw new Error('El extracto no dice cuáles movimientos salieron.');
    }
  }

  const ascending = chainBreaks(items, false);
  const descending = chainBreaks(items, true);
  const reversed = descending.length < ascending.length;
  const breaks = reversed ? descending : ascending;
  // Sin signos ni saldo inicial impreso, el movimiento más viejo pudo entrar o
  // salir: los saldos los escribe la persona, no salen de esa suposición.
  if (items.length > 0 && errors.length === 0 && proven) {
    const first = reversed ? items[items.length - 1] : items[0];
    const last = reversed ? items[0] : items[items.length - 1];
    if (first.balance !== null) opening ??= first.balance - first.cents;
    if (last.balance !== null) closing ??= last.balance;
  }

  const accounts = findAccountNumbers(textOf(table.loose.slice(0, table.heading)));
  if (!accounts.some((item) => item.clear)) {
    accounts.push(...findAccountNumbers(texts));
  }
  const period =
    printed &&
    (printed.exact ||
      items.every(
        ({ tx }) => tx.date >= printed.start && tx.date <= printed.end,
      ))
      ? { start: printed.start, end: printed.end }
      : undefined;

  return {
    transactions: items.map(({ tx, cents }) => ({
      ...tx,
      amount: Math.abs(cents) / 100,
      type: cents < 0 ? ('debit' as const) : ('credit' as const),
    })),
    errors,
    ...(opening !== undefined && { opening_balance: opening / 100 }),
    ...(closing !== undefined && { closing_balance: closing / 100 }),
    account_number: accounts.find((item) => item.clear)?.number,
    account_candidates: accounts.map((item) => item.number),
    period,
    ...(breaks.length > 0 && { break_at: items[breaks[0]].tx.date }),
  };
}

function readDate(
  raw: string,
  order: StatementDateFormat,
  period?: StatementPeriod,
): Date {
  const short = period && splitShortDate(raw);
  if (short) {
    const date = dateInPeriod(short, order, period);
    if (!date) {
      throw new Error(`La fecha "${raw}" no cae en el periodo del extracto.`);
    }
    return date;
  }
  const year_first = splitStatementDate(raw)?.parts[0].length === 4;
  return parseStatementDate(raw, year_first ? 'YMD' : order);
}

function readRow(
  cells: RowCells,
  order: StatementDateFormat,
  decimal: ',' | '.',
  sign_column: boolean,
  period?: StatementPeriod,
): Movement {
  const date = readDate(cells.date?.text ?? '', order, period);
  const description = cells.description?.text.slice(0, 500);
  if (!description) throw new Error('no trae descripción.');

  const cents = (cell?: TextCell) => {
    if (!cell || /^[-–—\s]*$/.test(cell.text)) return 0;
    const value = moneyCents(cell, decimal);
    if (value === null) throw new Error(`no se pudo leer el valor.`);
    return value;
  };
  let total: number;
  let signed = true;
  const debit = cents(cells.debit);
  const credit = cents(cells.credit);
  if (cells.amount) {
    total = cents(cells.amount);
    const nature = normalizeText(cells.nature?.text ?? '');
    if (/^(d|db|debito|debit|cargo|retiro|egreso|salida|-)\b|^-$/.test(nature)) {
      total = -Math.abs(total);
    } else if (/^(c|cr|credito|credit|abono|ingreso|entrada)\b|^\+$/.test(nature)) {
      total = Math.abs(total);
    } else if (cells.sign && (sign_column || cells.sign.near)) {
      total = cells.sign.text === '+' ? Math.abs(total) : -Math.abs(total);
    } else {
      signed = cells.amount.text.includes('+');
    }
  } else if (debit !== 0 && credit !== 0) {
    throw new Error('trae débito y crédito a la vez.');
  } else {
    total = debit !== 0 ? -Math.abs(debit) : credit;
  }
  return {
    tx: {
      date,
      description,
      amount: 0,
      type: 'credit',
      reference: cells.reference?.text.slice(0, 255),
    },
    cents: total,
    signed,
    balance: cells.balance ? moneyCents(cells.balance, decimal) : null,
  };
}
