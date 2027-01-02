/**
 * Cell readers of the normalizer (§3.1 etapa 3). Numbers are read ONLY with
 * `parseMoneyCell`, the same parser the writers use, so the preview and the
 * load can never disagree. NIT DVs are derived with `nit.util` (DIAN
 * modulo-11), never trusted from the file.
 */
import { parseMoneyCell } from '@common/money-kernel/parse-money-cell';
import { computeNitDv, onlyDigits } from '@common/utils/nit.util';
import type {
  ImportDateOrder,
  ImportDocumentKind,
  NormalizedDocument,
} from './normalize.types';
import {
  CATALOG_NAME_WORDS,
  isDictionaryName,
  nameWords,
} from './person-names.data';

/** Text of a raw cell: strings trimmed and single-spaced, numbers as written. */
export function cellText(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string') return raw.replace(/\s+/g, ' ').trim();
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : '';
  if (typeof raw === 'boolean') return raw ? 'true' : 'false';
  if (raw instanceof Date) {
    return Number.isNaN(raw.getTime()) ? '' : raw.toISOString().slice(0, 10);
  }
  return String(raw).replace(/\s+/g, ' ').trim();
}

/**
 * What Excel, Google Sheets and LibreOffice write in a cell whose formula
 * failed, in English and in Spanish («#N/A», «#¡DIV/0!», «Err:502»).
 */
const SHEET_ERROR =
  /(?:^|\s)(#(?:N\/[AD]|[¡¿]?(?:DIV\/0|REF|VALUE|VALOR|NUM|NULL|NULO|ERROR|SPILL|DESBORDAMIENTO|CALC|CALCULO|FIELD|CAMPO|BLOCKED|CONNECT|UNKNOWN|BUSY)!|[¡¿]?(?:NAME|NOMBRE)\?|GETTING_DATA)|Err:\d{3})(?=\s|$)/i;

/** The error a formula left in a cell, or `null`: it is no value of the field. */
export function sheetErrorIn(text: string): string | null {
  return SHEET_ERROR.exec(text)?.[1] ?? null;
}

// ─── Numbers, money, percent ────────────────────────────────────────────────

const CURRENCY_TOKEN = /(us\$|cop|usd|eur|€|\$)/i;

/**
 * The decimal separator of a figure that starts with zero («0,500», «0.125»,
 * «.500»): three digits after it are never thousands. `null` for any other text.
 */
export function zeroLedSeparator(text: string): '.' | ',' | null {
  const core = text
    .replace(/\u2212/g, '-')
    .replace(/(us\$|cop|usd|eur|€|\$)/gi, '')
    .replace(/[\s%()+-]/g, '');
  return (/^0*([.,])\d+$/.exec(core)?.[1] as '.' | ',' | undefined) ?? null;
}

/** `parseMoneyCell` for the importer: it reads «0,500» as thousands, here it is a half. */
function parseFigure(text: string): number | null {
  // Only three digits read as thousands: a fourth one keeps the value and says decimals.
  return parseMoneyCell(zeroLedSeparator(text) ? text.replace(/[.,]\d{3}(?!\d)/, '$&0') : text);
}

/**
 * A cell that is a figure: digits with `.`/`,` separators, an optional sign
 * or accounting parentheses, currency symbol or code and trailing `%`.
 */
export function isNumericText(text: string): boolean {
  const core = text
    .replace(/\u2212/g, '-')
    .replace(/(us\$|cop|usd|eur|€|\$)/gi, '')
    .replace(/[\s%]/g, '');
  return /^[-+]?\(?[-+]?\d[\d.,]*-?\)?$/.test(core) && !(core.startsWith('-') && core.endsWith('-'));
}

/** «$-», «$ -», «-»: how the accounting formats of a spreadsheet show a zero. */
export const isDashZero = (text: string): boolean => /^(us\$|cop|usd|eur|€|\$)?\s*[-\u2212\u2013\u2014]\s*(us\$|cop|usd|eur|€|\$)?$/i.test(text.trim());

/**
 * `parseMoneyCell` on a numeric cell; `null` for anything else.
 */
export function parseNumberCell(text: string): number | null {
  if (!isNumericText(text)) return null;
  return parseFigure(text.replace(/%/g, ''));
}

/**
 * A figure as SheetJS renders a numeric cell with `raw: false` (always
 * en-US: «1,234.56», «-$1,234.00», «(1,234)», «0.125», «19%»): its number,
 * or `null` when the text is not in that strict form («1.234,56», «1,5», «0,500»).
 */
export function parseRenderedNumber(text: string): number | null {
  if (zeroLedSeparator(text) === ',') return null;
  const core = text.replace(/(us\$|cop|usd|eur|€|\$)/gi, '').replace(/\s/g, '');
  const match =
    /^([-+]?)(\(?)([-+]?)(\d{1,3}(?:,\d{3})+|\d+)(\.\d+)?(\)?)%?$/.exec(core);
  if (!match) return null;
  if ((match[2] === '(') !== (match[6] === ')')) return null;
  const n = Number(`${match[4].replace(/,/g, '')}${match[5] ?? ''}`);
  if (!Number.isFinite(n)) return null;
  const negative = match[1] === '-' || match[3] === '-' || match[2] === '(';
  return negative && n !== 0 ? -n : n;
}

/**
 * A figure written with `,` as the decimal separator and `.` as the
 * thousands one, the convention a source-system profile declares (D19):
 * «4.500,50» → 4500.5, «320,125» → 320.125, «0,125» → 0.125, «5.000» → 5000.
 * `null` when the text is not in that strict form («1,234.56», «1.5», «0.125»), so the
 * caller falls back to its own reading instead of guessing.
 */
export function parseCommaDecimalNumber(text: string): number | null {
  if (zeroLedSeparator(text) === '.') return null;
  const core = text.replace(/(us\$|cop|usd|eur|€|\$)/gi, '').replace(/\s/g, '');
  const match =
    /^([-+]?)(\(?)([-+]?)(\d{1,3}(?:\.\d{3})+|\d+)(,\d+)?(\)?)%?$/.exec(core);
  if (!match) return null;
  if ((match[2] === '(') !== (match[6] === ')')) return null;
  const decimals = match[5] ? `.${match[5].slice(1)}` : '';
  const n = Number(`${match[4].replace(/\./g, '')}${decimals}`);
  if (!Number.isFinite(n)) return null;
  const negative = match[1] === '-' || match[3] === '-' || match[2] === '(';
  return negative && n !== 0 ? -n : n;
}

/**
 * How a written figure uses its only separator: `thousands` when it is
 * followed by exactly 3 digits («2,500», «5.000», «4000.000»), `decimal` otherwise
 * («1,5», «4201.68», «0,500»). `null` with no separator or with both kinds (those
 * read one way only: «1.234,56»).
 */
export function separatorUse(
  text: string,
): { separator: '.' | ','; use: 'thousands' | 'decimal' } | null {
  const core = text
    .replace(/(us\$|cop|usd|eur|€|\$)/gi, '')
    .replace(/[\s%()+-]/g, '');
  const match = /^\d+([.,])(\d+)$/.exec(core);
  if (!match) return null;
  const separator = match[1] as '.' | ',';
  if (match[2].length === 3 && !zeroLedSeparator(core)) {
    return { separator, use: 'thousands' };
  }
  return { separator, use: 'decimal' };
}

/** ISO currency written in a value or header, if any (`$` is the locale's). */
export function currencyOf(text: string, locale: string): string | null {
  const match = CURRENCY_TOKEN.exec(text);
  if (!match) return null;
  const token = match[1].toLowerCase();
  if (token === 'us$' || token === 'usd') return 'USD';
  if (token === 'eur' || token === '€') return 'EUR';
  if (token === 'cop') return 'COP';
  return locale.toLowerCase().endsWith('-co') ? 'COP' : null;
}

/** Currency of a figure that is not in the one of the store («US$ 25.50» where it sells in pesos), or `null`. A bare `$` is the one of the store. */
export function foreignCurrencyOf(text: string, store: string): string | null {
  if (!/\d/.test(text)) return null;
  const written = /us\$|usd|d[oó]lar/i.test(text) ? 'USD' : /€|eur/i.test(text) ? 'EUR' : null;
  return written === store ? null : written;
}

export function hasCurrencySymbol(text: string): boolean {
  return CURRENCY_TOKEN.test(text) && isNumericText(text);
}

// ─── Quantities and units ───────────────────────────────────────────────────

/** What people write, and the codes of the DIAN for the same units (KGM, LTR…). */
const UNIT_ALIASES: Record<string, string> = {
  kg: 'kg',
  kgs: 'kg',
  kilo: 'kg',
  kilos: 'kg',
  kilogramo: 'kg',
  kilogramos: 'kg',
  kgm: 'kg',
  g: 'g',
  gr: 'g',
  grs: 'g',
  gramo: 'g',
  gramos: 'g',
  grm: 'g',
  mg: 'mg',
  lb: 'lb',
  lbs: 'lb',
  libra: 'lb',
  libras: 'lb',
  l: 'l',
  lt: 'l',
  lts: 'l',
  litro: 'l',
  litros: 'l',
  ltr: 'l',
  ml: 'ml',
  mlt: 'ml',
  cc: 'ml',
  mililitro: 'ml',
  mililitros: 'ml',
  m: 'm',
  mt: 'm',
  mts: 'm',
  metro: 'm',
  metros: 'm',
  mtr: 'm',
  cm: 'cm',
  mm: 'mm',
  und: 'und',
  unds: 'und',
  un: 'und',
  u: 'und',
  ud: 'und',
  uds: 'und',
  unid: 'und',
  unidad: 'und',
  unidades: 'und',
  par: 'par',
  pares: 'par',
  docena: 'docena',
  docenas: 'docena',
  dz: 'docena',
  caja: 'caja',
  cajas: 'caja',
  cj: 'caja',
  paquete: 'paquete',
  paquetes: 'paquete',
  paq: 'paquete',
  pq: 'paquete',
  gal: 'gal',
  galon: 'gal',
  galones: 'gal',
  oz: 'oz',
  onza: 'oz',
  onzas: 'oz',
};

/** Canonical unit of a written unit («Kgs» → `kg`), or `null`. */
export function unitOf(text: string): string | null {
  const key = text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\./g, '')
    .trim();
  return UNIT_ALIASES[key] ?? null;
}

/** Unit inside a header: «Peso (kg)», «Cantidad [und]». */
export function headerUnit(header: string): string | null {
  const match = /[([]\s*([a-zA-Z.]{1,12})\s*[)\]]/.exec(header);
  return match ? unitOf(match[1]) : null;
}

/**
 * Number then unit. The unit starts with a letter, so it never overlaps the
 * number (linear on any input); dots inside it are kept («u.n.d.»).
 */
const QUANTITY =
  /^([-+]?[.,]?\d[\d.,]*)\s*([a-zA-ZáéíóúÁÉÍÓÚ]+(?:\.[a-zA-ZáéíóúÁÉÍÓÚ]*)*)?$/;
const QUANTITY_MAX_CHARS = 64;

/** The figure of a quantity as it is written («12,375 Kg.» → «12,375»), or `null` when the cell is not one. */
export function quantityFigure(text: string): string | null {
  return text.length > QUANTITY_MAX_CHARS ? null : (QUANTITY.exec(text)?.[1] ?? null);
}

/** «2,5 kg» → `{ value: 2.5, unit: 'kg' }`; a bare number has `unit: null`. */
export function parseQuantityCell(
  text: string,
): { value: number; unit: string | null } | null {
  if (text.length > QUANTITY_MAX_CHARS) return null;
  const match = QUANTITY.exec(text);
  if (!match) return null;
  const value = parseFigure(match[1]);
  if (value === null) return null;
  if (!match[2]) return { value, unit: null };
  const unit = unitOf(match[2]);
  return unit ? { value, unit } : null;
}

// ─── Dates ──────────────────────────────────────────────────────────────────

const MONTHS: Record<string, number> = {
  ene: 1,
  enero: 1,
  jan: 1,
  january: 1,
  feb: 2,
  febrero: 2,
  february: 2,
  mar: 3,
  marzo: 3,
  march: 3,
  abr: 4,
  abril: 4,
  apr: 4,
  april: 4,
  may: 5,
  mayo: 5,
  jun: 6,
  junio: 6,
  june: 6,
  jul: 7,
  julio: 7,
  july: 7,
  ago: 8,
  agosto: 8,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  set: 9,
  septiembre: 9,
  setiembre: 9,
  september: 9,
  oct: 10,
  octubre: 10,
  october: 10,
  nov: 11,
  noviembre: 11,
  november: 11,
  dic: 12,
  diciembre: 12,
  dec: 12,
  december: 12,
};

const ISO_DATE =
  /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const NUMERIC_DATE =
  /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})(?:\s+\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]\.?\s*m\.?)?)?$/i;
const NAMED_DATE =
  /^(\d{1,2})(?:\s+de\s+|[-/\s.]+)([a-zA-Záéíóú]+)\.?(?:\s+de\s+|[-/\s.]+)(\d{2}|\d{4})$/i;
/** Excel day 1 is 1900-01-01 with the 1900 leap-year bug: epoch 1899-12-30. */
const EXCEL_EPOCH_MS = Date.UTC(1899, 11, 30);

/**
 * Century of a two-digit year, with Excel's window (00–29 → 20xx, 30–99 →
 * 19xx): the dates SheetJS renders as «m/d/yy» come from Excel, so «3/4/65»
 * is 1965, not 2065.
 */
function fullYear(year: string): number {
  const n = Number(year);
  if (year.length === 4) return n;
  return n < 30 ? 2000 + n : 1900 + n;
}

/** The cell writes its year with two digits («15/03/28», «3 mar 28»). */
export function hasTwoDigitYear(text: string): boolean {
  const numeric = NUMERIC_DATE.exec(text);
  if (numeric) return numeric[3].length === 2;
  const named = NAMED_DATE.exec(text);
  return !!named && named[3].length === 2;
}

/**
 * A past-only date (birth) read from a two-digit year that fell in the
 * future («1/1/28» → 2028): the same day a century earlier. `today` is the
 * ISO date to compare with.
 */
export function pastCenturyDate(iso: string, today: string): string {
  if (iso <= today) return iso;
  return `${String(Number(iso.slice(0, 4)) - 100).padStart(4, '0')}${iso.slice(4)}`;
}

function isoOf(year: number, month: number, day: number): string | null {
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day)
    return null;
  return date.toISOString().slice(0, 10);
}

/** A 5-digit Excel date serial (20000 = 1954-10-03 … 80000 = 2119-01-10). */
export function isExcelSerialText(text: string): boolean {
  if (!/^\d{5}(\.\d+)?$/.test(text)) return false;
  const serial = Math.floor(Number(text));
  return serial >= 20_000 && serial <= 80_000;
}

/** Order the store locale writes dates in (`en-US` is the only `mdy`). */
export function localeDateOrder(locale: string): ImportDateOrder {
  return locale.toLowerCase() === 'en-us' ? 'mdy' : 'dmy';
}

/** Something that reads as a date in some order (used to type columns). */
export function isDateText(text: string): boolean {
  if (ISO_DATE.test(text)) return true;
  const numeric = NUMERIC_DATE.exec(text);
  if (numeric) {
    const a = Number(numeric[1]);
    const b = Number(numeric[2]);
    return a >= 1 && b >= 1 && a <= 31 && b <= 31 && (a <= 12 || b <= 12);
  }
  const named = NAMED_DATE.exec(text);
  return !!named && MONTHS[named[2].toLowerCase()] !== undefined;
}

/**
 * Order of the `d/d/y` dates of a column: a first part > 12 says `dmy`, a
 * second part > 12 says `mdy`. With no telling value (or votes both ways)
 * the locale's order is used and the column is `ambiguous` (D19: the K
 * `format` question can settle it).
 */
export function inferDateOrder(
  values: readonly string[],
  locale: string,
): { order: ImportDateOrder; ambiguous: boolean } {
  let dmy = 0;
  let mdy = 0;
  let numeric = 0;
  let iso = 0;
  for (const value of values) {
    if (ISO_DATE.test(value)) {
      iso++;
      continue;
    }
    const match = NUMERIC_DATE.exec(value);
    if (!match) continue;
    numeric++;
    const a = Number(match[1]);
    const b = Number(match[2]);
    if (a > 12 && b <= 12) dmy++;
    else if (b > 12 && a <= 12) mdy++;
  }
  if (numeric === 0) {
    return {
      order: iso > 0 ? 'ymd' : localeDateOrder(locale),
      ambiguous: false,
    };
  }
  if (dmy > 0 && mdy === 0) return { order: 'dmy', ambiguous: false };
  if (mdy > 0 && dmy === 0) return { order: 'mdy', ambiguous: false };
  if (dmy > 0 && mdy > 0) {
    return { order: dmy >= mdy ? 'dmy' : 'mdy', ambiguous: true };
  }
  return { order: localeDateOrder(locale), ambiguous: true };
}

/**
 * A date cell → ISO `YYYY-MM-DD` (time of day dropped). `order` applies to
 * `d/d/y` values; ISO and month-name values read the same in any order. A
 * 5-digit Excel serial is accepted only when `allowSerial` (date column).
 */
export function parseDateCell(
  text: string,
  order: ImportDateOrder,
  allowSerial = false,
): string | null {
  const iso = ISO_DATE.exec(text);
  if (iso) return isoOf(Number(iso[1]), Number(iso[2]), Number(iso[3]));

  const numeric = NUMERIC_DATE.exec(text);
  if (numeric) {
    const a = Number(numeric[1]);
    const b = Number(numeric[2]);
    const year = fullYear(numeric[3]);
    return order === 'mdy' ? isoOf(year, a, b) : isoOf(year, b, a);
  }

  const named = NAMED_DATE.exec(text);
  if (named) {
    const month = MONTHS[named[2].toLowerCase()];
    return month ? isoOf(fullYear(named[3]), month, Number(named[1])) : null;
  }

  if (allowSerial && isExcelSerialText(text)) {
    const serial = Math.floor(Number(text));
    return new Date(EXCEL_EPOCH_MS + serial * 86_400_000)
      .toISOString()
      .slice(0, 10);
  }
  return null;
}

// ─── E-mail, phone, boolean ─────────────────────────────────────────────────

/**
 * Domain labels split by single dots: no repeated class overlaps the dot, so
 * the test is linear on any input. Longer than RFC 5321 allows: not an e-mail.
 */
const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)*\.[^\s@.]{2,}$/;
const EMAIL_MAX_CHARS = 254;

export function isEmailText(text: string): boolean {
  return text.length <= EMAIL_MAX_CHARS && EMAIL.test(text);
}

/**
 * Colombian phone → canonical form: mobiles (10 digits starting with 3) and
 * the national fixed numbers (10 digits starting with 60) as `+57…`; a
 * 7-digit local number as its digits; `+` followed by 8–15 digits as
 * international. `null` when it is not a phone. Extensions are dropped.
 */
export function parsePhoneCell(text: string): string | null {
  const main = text.split(/\s*(?:ext\.?|extensi[oó]n|x)\s*\d+\s*$/i)[0];
  if (!/^[+\d\s().\-/]+$/.test(main)) return null;
  let digits = onlyDigits(main);
  if (digits.startsWith('0057')) digits = digits.slice(4);
  else if (digits.length === 12 && digits.startsWith('57'))
    digits = digits.slice(2);
  if (
    digits.length === 10 &&
    (digits.startsWith('3') || digits.startsWith('60'))
  ) {
    return `+57${digits}`;
  }
  if (digits.length === 7 && !main.trim().startsWith('+')) return digits;
  if (
    main.trim().startsWith('+') &&
    digits.length >= 8 &&
    digits.length <= 15
  ) {
    return `+${digits}`;
  }
  return null;
}

/** A mobile or national fixed phone (used to type a column without header). */
export function isNationalPhone(text: string): boolean {
  const phone = parsePhoneCell(text);
  return phone !== null && phone.startsWith('+57');
}

const TRUE_TOKENS = new Set([
  'si',
  'sí',
  's',
  'yes',
  'y',
  'true',
  'verdadero',
  'x',
  '1',
]);
const FALSE_TOKENS = new Set(['no', 'n', 'false', 'falso', '0']);

export function parseBooleanCell(text: string): boolean | null {
  const key = text.toLowerCase();
  if (TRUE_TOKENS.has(key)) return true;
  if (FALSE_TOKENS.has(key)) return false;
  return null;
}

// ─── Identity documents ─────────────────────────────────────────────────────

/** «900.123.456-7», «NIT 900123456 - 7»: number and DV written apart. */
const NIT_WITH_DV =
  /^(?:nit\.?:?\s*)?(\d{1,3}(?:[.,\s]?\d{3}){1,4}|\d{5,15})\s*-\s*(\d)$/i;
// A prefix is never the start of a word («Pasto», «Nitro», «Cecilia»).
const DOC_PREFIX =
  /^(nit|c\.?\s?c|c\.?\s?e|t\.?\s?i|pp|pasaporte|pas)(?![a-zñ])\.?:?\s*(.+)$/i;
/**
 * «900123456 8»: a company NIT (9 digits, 8xx/9xx) and its DV apart by a
 * space. Only in NIT and mixed columns.
 */
const NIT_WITH_SPACED_DV = /^([89]\d{8}|[89]\d{2}\.\d{3}\.\d{3})\s+(\d)$/;
/** Fewest digits of a NIT before its DV («1234-5» is a reference, not a NIT). */
const NIT_MIN_DIGITS = 5;

function matchNitWithDv(text: string): RegExpExecArray | null {
  const match = NIT_WITH_DV.exec(text);
  return match && onlyDigits(match[1]).length >= NIT_MIN_DIGITS ? match : null;
}

export function isNitWithDv(text: string): boolean {
  return matchNitWithDv(text) !== null;
}

/** Digits-only (with separators) code of 5 to 15 digits, or a prefixed one. */
export function isDocumentText(text: string): boolean {
  if (isNitWithDv(text)) return true;
  const prefixed = DOC_PREFIX.exec(text);
  const body = prefixed ? prefixed[2] : text;
  if (
    prefixed &&
    /^(pp|pasaporte|pas)$/i.test(prefixed[1].replace(/\W/g, ''))
  ) {
    return /^[a-z0-9]{5,15}$/i.test(body.replace(/[\s.\-]/g, ''));
  }
  if (!/^[\d.,\s\-]+$/.test(body)) return false;
  const digits = onlyDigits(body).length;
  return digits >= 5 && digits <= 15;
}

function prefixKind(prefix: string): NormalizedDocument['kind'] {
  const key = prefix.toLowerCase().replace(/[^a-z]/g, '');
  if (key === 'nit') return 'nit';
  if (key === 'cc' || key === 'ti') return 'cc';
  if (key === 'ce') return 'ce';
  return 'passport';
}

/**
 * Identity document of a cell. In a NIT column (or when the cell writes the
 * DV after a hyphen, or says `NIT`) the DV is derived and checked against
 * the written one: `dv_mismatch` → the caller flags `nit_dv_mismatch`. A
 * cédula column keeps «12345678-9» a cédula (no DV derived). In a mixed
 * column, an alphanumeric code (passport or CE without prefix) is kept as
 * `unknown` instead of being rejected: in doubt it stays a document.
 */
export function parseDocumentCell(
  text: string,
  columnKind: ImportDocumentKind,
): { document: NormalizedDocument; dv_mismatch: boolean } | null {
  let kind: NormalizedDocument['kind'] | null =
    columnKind === 'mixed' ? null : columnKind;
  let body = text;
  const prefixed = DOC_PREFIX.exec(text);
  if (prefixed) {
    kind = prefixKind(prefixed[1]);
    body = prefixed[2].trim();
  }

  const nit =
    matchNitWithDv(body) ??
    matchNitWithDv(text) ??
    (kind === null || kind === 'nit' ? NIT_WITH_SPACED_DV.exec(body) : null);
  // A cédula (column or «CC» prefix) keeps «12345678-9» a cédula.
  if (nit && kind === 'cc') {
    return {
      document: { kind: 'cc', number: onlyDigits(nit[1]) },
      dv_mismatch: false,
    };
  }
  if (nit && (kind === null || kind === 'nit')) {
    const number = onlyDigits(nit[1]);
    const dv = computeNitDv(number);
    return {
      document: { kind: 'nit', number, dv, provided_dv: nit[2] },
      dv_mismatch: nit[2] !== dv,
    };
  }

  if (kind === 'passport' || kind === 'ce') {
    const number = body.replace(/[\s.\-]/g, '').toUpperCase();
    if (!/^[A-Z0-9]{5,15}$/.test(number)) return null;
    return { document: { kind, number }, dv_mismatch: false };
  }

  if (!/^[\d.,\s\-]+$/.test(body)) {
    if (kind !== null) return null;
    // One alphanumeric code (no separators, ≥ 4 digits): a passport or CE.
    // «FV-123» (a voucher) is not.
    return /^[a-z0-9]{5,15}$/i.test(body) && onlyDigits(body).length >= 4
      ? {
          document: { kind: 'unknown', number: body.toUpperCase() },
          dv_mismatch: false,
        }
      : null;
  }
  const number = onlyDigits(body);
  if (number.length < 5 || number.length > 15) return null;
  // «8002345670» in a NIT column: a company NIT (9 digits, 8xx/9xx) with its
  // DV glued; no 10-digit NIT starts with 8 or 9. Split and check the DV.
  if (kind === 'nit' && /^[89]\d{9}$/.test(number)) {
    const base = number.slice(0, 9);
    const dv = computeNitDv(base);
    return {
      document: { kind: 'nit', number: base, dv, provided_dv: number[9] },
      dv_mismatch: number[9] !== dv,
    };
  }
  if (kind === 'nit') {
    return {
      document: {
        kind: 'nit',
        number,
        dv: computeNitDv(number),
        provided_dv: null,
      },
      dv_mismatch: false,
    };
  }
  return { document: { kind: kind ?? 'unknown', number }, dv_mismatch: false };
}

// ─── Person names and companies ─────────────────────────────────────────────

const COMPANY_MARKER =
  /\b(s\.?\s?a\.?\s?s\.?|sas|ltda\.?|s\.?\s?a\.?|e\.?\s?u\.?|s\.?\s?en\s?c\.?|cia\.?|compa[nñ]ia|corporaci[oó]n|fundaci[oó]n|asociaci[oó]n|cooperativa|inversiones|distribuidora|comercializadora|grupo|industrias|servicios|droguer[ií]a|ferreter[ií]a|almac[eé]n|tienda|restaurante|supermercado)(?=$|[\s,.])/i;

export function isCompanyText(text: string): boolean {
  return COMPANY_MARKER.test(text);
}

/**
 * §3.4 name rule: 2–4 words (particles «de», «del», «la»… not counted)
 * with at least one in the dictionary, or one dictionary word (the masker spares single words in product, category,
 * brand, color and size columns; here it only types columns). Compared after
 * folding case and accents; never a company, an e-mail or a cell with digits.
 */
const NAME_PARTICLES: ReadonlySet<string> = new Set([
  'de',
  'del',
  'la',
  'las',
  'los',
  'y',
]);

export function isPersonNameText(text: string): boolean {
  if (/[\d@]/.test(text) || isCompanyText(text)) return false;
  // «María del Pilar Gómez Pérez»: the particles do not count as words.
  const words = nameWords(text).filter((w) => !NAME_PARTICLES.has(w));
  if (words.length < 1 || words.length > 4) return false;
  const found = words.filter(isDictionaryName);
  if (!found.length) return false;
  // «Rosa» alone may be a name; «Camiseta Blanca» or «Jugo de Mora» only
  // carry a catalog word that is also a name: they need a second name word
  // or one that is never a common noun.
  return (
    words.length === 1 ||
    found.length >= 2 ||
    found.some((w) => !CATALOG_NAME_WORDS.has(w))
  );
}
