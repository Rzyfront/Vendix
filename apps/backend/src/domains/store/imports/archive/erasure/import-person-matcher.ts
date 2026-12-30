import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { computeNitDv } from '@common/utils/nit.util';
import { ImportArchiveParty, archiveDocumentColumns, archiveOtherPerson, canonicalImportDocument, importNameWords } from '../import-archive-index';

/** Shorter than this it would be found in any figure of the store. */
const MIN_DOCUMENT = 5;
/** A NIT of a company: nine figures that start with 8 or 9. */
const COMPANY_NIT = /^[89]\d{8}$/;

/** What takes the place of a cell that only named the person in somebody else's row. */
export const IMPORT_ERASED_TEXT = 'Dato eliminado a solicitud';

/** The dashes, dots and apostrophes a spreadsheet writes by itself, as the keyboard has them. */
const plain = (text: string): string =>
  text
    .normalize('NFKC')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/[\u00b7\u2022\u2219\u22c5]/g, '.')
    .replace(/[\u2018\u2019\u00b4`]/g, "'");

/** «5.2123456E+07», as a CSV saved by Excel has a long figure. */
const unscientific = (text: string): string => {
  if (!/^\s*\d(\.\d+)?e\+?\d{1,2}\s*$/i.test(text)) return text;
  const value = Number(text);
  return Number.isSafeInteger(value) ? String(value) : text;
};

/**
 * Finds the document of one person in any text, however it is written:
 * «52123456», «52.123.456», «C900123456», «NIT 900.123.456-7» or
 * «9001234567» with its check digit stuck. Always the whole figure: 52123456 is
 * not in 152123456 nor in 521234567.
 */
export class ImportPersonDocument {
  private constructor(
    readonly canonical: string,
    private readonly pattern: RegExp,
  ) {}

  /** `null`: what was written is not a whole document. */
  static of(written: string): ImportPersonDocument | null {
    let canonical = canonicalImportDocument(plain(written));
    if (!canonical || canonical.length < MIN_DOCUMENT) return null;
    // «9001234567» is 900123456 with its check digit.
    if (/^[89]\d{9}$/.test(canonical) && computeNitDv(canonical.slice(0, 9)) === canonical[9]) canonical = canonical.slice(0, 9);
    return new ImportPersonDocument(canonical, /^\d+$/.test(canonical) ? figures(canonical) : letters(canonical));
  }

  isIn(text: string | null | undefined): boolean {
    return !!text && this.pattern.test(plain(unscientific(text)));
  }

  /** `false`: none of the cells of that JSON has it, so there is no need to read them one by one. */
  maybeIn(json: string): boolean {
    // Letters may be stuck to an escape (`\n`), and a figure may be in powers of ten.
    return !/^\d+$/.test(this.canonical) || /\\u|\d\.?\d*e\+?\d/i.test(json) || this.pattern.test(plain(json));
  }

  /** The same document as the index of the archive may have it. */
  written(): string[] {
    return COMPANY_NIT.test(this.canonical) ? [this.canonical, `${this.canonical}${computeNitDv(this.canonical)}`] : [this.canonical];
  }
}

function figures(document: string): RegExp {
  const groups = document.match(/^\d{1,3}(?=(?:\d{3})*$)|\d{3}/g) ?? [document];
  const [first, second, ...rest] = groups;
  // By name: «\\1» next to the figures of a group would be another number. The same separator between every group: «52.123.456», «52 123 456», «52-123-456».
  const grouped = second ? `|0*${first}(?<mark>[.,\\s'_-])${second}${rest.map((group) => `\\k<mark>${group}`).join('')}` : '';
  const digit = stuckCheckDigit(document);
  return new RegExp(`(?<!\\d)(?<!\\d[.,])(?:0*${document}${grouped})${digit === null ? '' : `${digit}?`}(?!\\d)(?![.,]\\d{3}(?!\\d))`);
}

/** Only when the figure with it is of nobody else: 7 figures and one more are another cédula. */
function stuckCheckDigit(document: string): string | null {
  const alone = COMPANY_NIT.test(document) || (document.length === 8 && !/^[89]/.test(document)) || document.length === 10;
  return alone ? computeNitDv(document) : null;
}

const letters = (document: string): RegExp => new RegExp(`(?<![A-Z0-9])${[...document].join('[\\s.-]?')}(?![A-Z0-9])`, 'i');

/** The words of a name, always in the same order: «GÓMEZ, Laura» and «Laura Gómez» are one. */
export const importNameKey = (name: string | null): string => importNameWords(name ?? '').sort().join(' ');
/** One word alone («Laura») is too many people. */
export const isWholeName = (key: string): boolean => key.includes(' ');

const has = (header: string, pattern: RegExp): boolean => pattern.test(` ${headerKey(header)} `);
/** Columns of money, dates and things: a figure alone there is not a document, even if it is the same. */
const NOT_A_DOCUMENT =
  / (total|subtotal|neto|valor|monto|importe|saldo|precio|costo|iva|impuestos?|descuentos?|retencion(es)?|abonos?|cantidad|unidades|existencias?|stock|sku|barras|ean|fecha|hora|telefonos?|tel|celular|movil|whatsapp) /;
/** Columns where somebody writes about anybody. */
const NOTES = / (observacion(es)?|notas?|comentarios?|descripcion|detalles?|concepto|direccion|mensaje|asunto) /;
const ONLY_A_FIGURE = /^[\s$]*-?\d[\d\s.,']*$/;
/** Columns with the number of a voucher: «FV-10482» of somebody else is not the cédula 10482. */
const VOUCHER = / (factura|comprobante|consecutivo|recibo|pedido|orden|remision|cheque) /;
const ONLY_A_NUMBER = /^\s*[a-z]{0,6}[\s#-]*\d[\d\s.,]*$/i;

export interface PersonInRow {
  /**
   * `party`: the row is of that person, so all of it goes. `mention`: it is of
   * somebody else and only names them («Vendedor», a note).
   */
  role: 'party' | 'mention';
  /** Cells to erase in a `mention`. */
  cells: number[];
}

/** Reads whose each row of a table is. */
export class ImportPersonRows {
  private readonly documents: number[];
  private readonly others: (string | null)[];
  private readonly party: ImportArchiveParty;

  constructor(
    private readonly columns: readonly string[],
    private readonly document: ImportPersonDocument,
  ) {
    this.documents = archiveDocumentColumns(columns).party;
    this.others = columns.map(archiveOtherPerson);
    this.party = new ImportArchiveParty(columns);
  }

  nameOf(cells: readonly string[]): string | null {
    return this.party.nameOf(cells);
  }

  /** `raw`: the figures whose format shows them cut (`r` of the row). */
  find(cells: readonly string[], raw: Readonly<Record<string, unknown>> = {}): PersonInRow | null {
    const width = Math.max(cells.length, ...Object.keys(raw).map((at) => Number(at) + 1));
    const another = this.namesAnother(cells);
    const found = Array.from({ length: width }, (_, at) => at).filter((at) => this.isAt(at, cells[at] ?? '', raw[at], another));
    if (found.length === 0) return null;
    const mine = found.filter((at) => !this.others[at]);
    if (mine.some((at) => this.documents.includes(at)) || (mine.length > 0 && this.isWholeRow(mine, cells))) return { role: 'party', cells: [] };
    // «Cédula vendedor»: their name is in the other columns of the seller.
    const roles = new Set(found.map((at) => this.others[at]).filter((role) => role !== null));
    const theirs = this.others.flatMap((role, at) => (role !== null && roles.has(role) ? [at] : []));
    return { role: 'mention', cells: [...new Set([...found, ...theirs])].sort((a, b) => a - b) };
  }

  /**
   * A row that does not say whose it is, or says the name of the person: the
   * other lines of an invoice, a payment without a document.
   */
  isOfNobodyElse(cells: readonly string[], names: ReadonlySet<string>): boolean {
    if (this.namesAnother(cells)) return false;
    const name = importNameKey(this.nameOf(cells));
    return name === '' || names.has(name);
  }

  /** The row says the document of somebody who is not that person. */
  namesAnother(cells: readonly string[]): boolean {
    return this.documents.some((at) => {
      const text = cells[at] ?? '';
      return (canonicalImportDocument(text)?.length ?? 0) >= MIN_DOCUMENT && !this.document.isIn(text);
    });
  }

  private isAt(at: number, cell: string, raw: unknown, another: boolean): boolean {
    const texts = [cell, raw === undefined || raw === null ? '' : String(raw)].filter((text) => this.document.isIn(text));
    if (texts.length === 0 || this.documents.includes(at)) return texts.length > 0;
    const header = this.columns[at] ?? '';
    return texts.some((text) => !(ONLY_A_FIGURE.test(text) && has(header, NOT_A_DOCUMENT)) && !(another && ONLY_A_NUMBER.test(text) && has(header, VOUCHER)));
  }

  /** Found where no column says it is a document: «CardCode», «Recibí de», a note. */
  private isWholeRow(found: readonly number[], cells: readonly string[]): boolean {
    const name = importNameWords(this.nameOf(cells) ?? '');
    // The cell also says the name of the row: it is the same person.
    const said = found.some((at) => name.length > 1 && name.every((word) => importNameWords(cells[at] ?? '').includes(word)));
    if (said) return true;
    if (this.namesAnother(cells)) return false;
    return name.length === 0 || found.some((at) => !has(this.columns[at] ?? '', NOTES));
  }
}
