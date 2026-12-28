import { createHmac } from 'node:crypto';
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { NORMALIZER_DEFAULT_LOCALE, headerSemantic, inferColumnSemantics } from '../normalize';
import { parseDateCell, parseNumberCell, parseRenderedNumber } from '../normalize/value-parsers';

/**
 * What Postgres knows of an archived row (§18.2, u6-02): its date, its
 * commercial document number, its total and the HMAC of the document of its
 * third party. The row itself only lives in S3.
 *
 * Como dueño de una tienda, quiero buscar en mis importaciones por fecha,
 * número de factura o documento de un tercero, sin que ese documento quede
 * escrito en la base de datos.
 */

// ─── Document of the third party ────────────────────────────────────────────

/**
 * Secret of the HMAC, its own: rotating another one would silently break the
 * search by document of every store.
 */
export const IMPORT_ARCHIVE_SECRET_ENV = 'IMPORT_ARCHIVE_SECRET';
/** Dev / test-only secret. Any other environment needs the variable above. */
const DEV_SECRET = 'vendix-dev-import-archive-do-not-use-in-prod';
const DEV_ENVIRONMENTS = new Set(['development', 'test']);

/** `null` outside development without the variable: nothing is archived until it is set. */
export function importArchiveSecret(env: NodeJS.ProcessEnv = process.env): string | null {
  const own = env[IMPORT_ARCHIVE_SECRET_ENV]?.trim();
  if (own) return own;
  return DEV_ENVIRONMENTS.has(env.NODE_ENV ?? '') ? DEV_SECRET : null;
}

/**
 * The same document however it is written: «900.123.456-7», «900123456-7»,
 * «NIT 900 123 456» and «0900123456» are one. `null` when it is not one.
 */
export function canonicalImportDocument(value: string): string | null {
  const text = value
    .normalize('NFKD')
    .toUpperCase()
    .replace(/^\s*(N\.?I\.?T\.?|C\.?C\.?|C\.?E\.?|T\.?I\.?|RUT|PAS(APORTE)?)[\s.:#-]*(?=[A-Z]*\d)/, '')
    .trim();
  const withoutCheckDigit = /^\d[\d.,\s]{4,}\s*-\s*\d$/.test(text) ? text.replace(/\s*-\s*\d$/, '') : text;
  // A numeric cell may come as «900123456.0».
  const key = withoutCheckDigit.replace(/^(\d+)[.,]0+$/, '$1').replace(/[^A-Z0-9]/g, '');
  const canonical = /^\d+$/.test(key) ? key.replace(/^0+/, '') : key;
  return /\d/.test(canonical) && canonical.length >= 3 && canonical.length <= 32 ? canonical : null;
}

/** `import_archive_entries.document_hmac` of a document in one store (hex, 64). Another store gives another one. */
export function importDocumentHmac(secret: string, storeId: number, value: string): string | null {
  const document = canonicalImportDocument(value);
  if (document === null) return null;
  const store = createHmac('sha256', secret).update(`import-archive:v1:store:${storeId}`).digest();
  return createHmac('sha256', store).update(document).digest('hex');
}

/**
 * Sheet and column names go to Postgres: a sheet called like a NIT, or a file
 * without a header whose first row took its place, would leave it in clear.
 */
export function maskArchiveLabel(text: string): string {
  return text.replace(/\d[\d.,\s-]*\d/g, (run) => {
    const digits = run.replace(/\D/g, '');
    if (digits.length < 6 || isDateLike(run.trim(), digits)) return run;
    return '••••';
  });
}

const between = (n: number, from: number, to: number): boolean => n >= from && n <= to;
/** «2024-01-31», «31/01/2024», «20240131», «202401», «2023-2024». */
function isDateLike(run: string, digits: string): boolean {
  if (/^(19|20)\d{2}\s*-\s*(19|20)\d{2}$/.test(run)) return true;
  const year = (at: number) => between(Number(digits.slice(at, at + 4)), 1990, 2099);
  const month = (at: number) => between(Number(digits.slice(at, at + 2)), 1, 12);
  const day = (at: number) => between(Number(digits.slice(at, at + 2)), 1, 31);
  if (digits.length === 6) return year(0) && month(4);
  if (digits.length !== 8) return false;
  return (year(0) && month(4) && day(6)) || (year(4) && day(0) && month(2));
}

// ─── Columns ────────────────────────────────────────────────────────────────

const words = (header: string): string => ` ${headerKey(header)} `;
const has = (header: string, pattern: RegExp): boolean => pattern.test(words(header));

/** Words that name the third party without a doubt; «documento» alone may be the one of an invoice. */
const IDENTITY = / (nit|cc|ce|cedula|identificacion|rut|pasaporte|id tercero|documento (del? )?(cliente|tercero|proveedor|empleado|identidad)|(cliente|tercero|proveedor|empleado) documento) /;
const COMMERCIAL =
  / (factura|facturas|fact|comprobante|recibo|pedido|orden|remision|consecutivo|cotizacion|tiquete|ticket|poliza|cheque|docnum|invoice|folio|nota (credito|debito)|documento (soporte|equivalente|interno|externo|contable|referencia)) /;
/** A column about the document, not its number. */
const NOT_A_NUMBER = / (fecha|date|valor|total|subtotal|monto|importe|saldo|estado|tipo|clase|cliente|proveedor|nombre|descripcion|observacion|observaciones|concepto|iva|impuesto|vence|vencimiento|dias|cantidad|forma|medio) /;
const DATE = / (fecha|date|fec) /;
const OTHER_DATE = / (vence|vencimiento|vto|due|nacimiento|cumpleanos|ingreso|retiro|corte|creacion|actualizacion|modificacion|ultima|ultimo|caducidad|pago) /;
const TOTAL = / (total|neto) /;
const PART_OF_TOTAL = / (sub|subtotal|iva|impuesto|impuestos|descuento|descuentos|retencion|retenciones|unidades|cantidad|items|costo unitario|dias) /;
const AMOUNT = / (valor|monto|importe|saldo|precio total|amount) /;
const NOT_AN_AMOUNT = / (unitario|unidad|iva|impuesto|descuento|fecha|minimo|maximo) /;

/** Rows looked at to know how a column writes its dates and figures. */
const SAMPLE_ROWS = 200;

export interface ArchiveRowIndex {
  /** `YYYY-MM-DD`. */
  entry_date: string | null;
  document_number: string | null;
  document_hmac: string | null;
  total: string | null;
}

/** Reads the four figures of the index in the rows of one table. */
export class ImportArchiveIndexer {
  private readonly date: { at: number; order: 'dmy' | 'mdy' | 'ymd' } | null;
  private readonly total: { at: number; rendered: boolean } | null;
  private readonly documents: number[];
  private readonly number: number | null;

  constructor(
    headers: readonly string[],
    sample: readonly (readonly string[])[],
    /** Written by the spreadsheet reader, whose figures and dates are always in en-US. */
    rendered: boolean,
    private readonly owner: { secret: string; store_id: number },
  ) {
    const valuesOf = (at: number): string[] =>
      sample.slice(0, SAMPLE_ROWS).map((cells) => (cells[at] ?? '').trim()).filter((v) => v !== '');
    const semantics = (at: number) =>
      inferColumnSemantics(headers[at], valuesOf(at), NORMALIZER_DEFAULT_LOCALE, undefined, rendered ? { textRendering: 'sheetjs' } : {});
    const first = (...tests: ((h: string) => boolean)[]): number | null => {
      for (const test of tests) {
        const at = headers.findIndex((h) => test(h));
        if (at >= 0) return at;
      }
      return null;
    };

    const date = first(
      (h) => has(h, DATE) && !has(h, OTHER_DATE),
      (h) => has(h, DATE) && !has(h, / (nacimiento|cumpleanos) /),
    );
    this.date = date === null ? null : { at: date, order: semantics(date).date_order ?? 'dmy' };

    const total = first(
      (h) => has(h, TOTAL) && !has(h, PART_OF_TOTAL) && !has(h, DATE),
      (h) => has(h, AMOUNT) && !has(h, NOT_AN_AMOUNT),
    );
    this.total = total === null ? null : { at: total, rendered: semantics(total).decimal_separator === '.' };

    const all = headers.map((_, at) => at);
    const named = all.filter((at) => headerSemantic(headers[at]) === 'document');
    const sure = named.filter((at) => has(headers[at], IDENTITY));
    const commercial = all.filter((at) => has(headers[at], COMMERCIAL) && !has(headers[at], NOT_A_NUMBER) && !sure.includes(at));
    // «Documento» next to a NIT is the number of the invoice; on its own it is the person's.
    const ambiguous = named.filter((at) => !sure.includes(at) && !commercial.includes(at));
    this.documents = sure.length ? sure : ambiguous;
    this.number = commercial[0] ?? (sure.length ? (ambiguous[0] ?? null) : null);
  }

  read(cells: readonly string[]): ArchiveRowIndex {
    const cell = (at: number): string => (cells[at] ?? '').trim();
    const document = this.documents.map(cell).find((value) => canonicalImportDocument(value) !== null) ?? null;
    let number = this.number === null ? null : cell(this.number) || null;
    // The same figure in both columns is the one of the person: only its HMAC.
    if (number !== null && this.isDocument(number, cells)) number = null;
    return {
      entry_date: this.date ? dateOf(cell(this.date.at), this.date.order) : null,
      document_number: number === null || number.length > 64 ? null : number,
      document_hmac: document === null ? null : importDocumentHmac(this.owner.secret, this.owner.store_id, document),
      total: this.total ? totalOf(cell(this.total.at), this.total.rendered) : null,
    };
  }

  private isDocument(number: string, cells: readonly string[]): boolean {
    const key = canonicalImportDocument(number);
    if (key === null) return false;
    return this.documents.some((at) => {
      const other = canonicalImportDocument((cells[at] ?? '').trim());
      return other !== null && other.length >= 5 && key.includes(other);
    });
  }
}

function dateOf(text: string, order: 'dmy' | 'mdy' | 'ymd'): string | null {
  // «2024-01-31 10:35», «31/01/2024 10:35 a. m.»
  const day = text.replace(/[ T]\d{1,2}:\d{2}.*$/, '');
  const iso = parseDateCell(day, order, true);
  return iso !== null && iso >= '1900-01-01' && iso < '2200-01-01' ? iso : null;
}

function totalOf(text: string, rendered: boolean): string | null {
  const value = (rendered ? parseRenderedNumber(text) : null) ?? parseNumberCell(text);
  // DECIMAL(20,4)
  return value !== null && Number.isFinite(value) && Math.abs(value) < 1e15 ? value.toFixed(4) : null;
}
