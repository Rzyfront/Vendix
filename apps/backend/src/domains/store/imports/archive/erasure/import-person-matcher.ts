import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { computeNitDv } from '@common/utils/nit.util';
import { ImportArchiveParty, archiveDocumentColumns, archiveOtherPerson, archivePersonKind, canonicalImportDocument, importNameWords } from '../import-archive-index';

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

/** «79555666,52123456»: two documents, not one figure with decimals. */
const apart = (text: string): string => text.replace(/((?<!\d)\d{5,}|(?<![\d.])\d{1,3}(?:\.\d{3}){2,}),(?=\d{5,}|\d{1,3}(?:\.\d{3}){2})/g, '$1, ');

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
    return !!text && this.pattern.test(apart(plain(unscientific(text))));
  }

  /** `false`: none of the cells of that JSON has it, so there is no need to read them one by one. */
  maybeIn(json: string): boolean {
    // Letters may be stuck to an escape (`\n`), and a figure may be in powers of ten.
    return !/^\d+$/.test(this.canonical) || /\\u|\d\.?\d*e\+?\d/i.test(json) || this.pattern.test(apart(plain(json)));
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

const words = (header: string): string => ` ${headerKey(header)} `;
const has = (header: string, pattern: RegExp): boolean => pattern.test(words(header));
/** Columns of money, dates and things: a figure alone there is not a document, even if it is the same. */
const NOT_A_DOCUMENT =
  / (total|doctotal|subtotal|neto|valor|monto|importe|saldo|precio|costo|iva|impuestos?|descuentos?|retencion(es)?|abonos?|sueldo|salario|cantidad|unidades|existencias?|stock|fecha|docdate|hora|telefonos?|tel|celular|movil|whatsapp) /;
/** Columns where somebody writes about anybody. */
const NOTES = / (observacion(es)?|notas?|comentarios?|descripcion|detalles?|concepto|direccion|mensaje|asunto) /;
const ONLY_A_FIGURE = /^[\s$]*-?\d[\d\s.,']*$/;
/** The number of a voucher: «FV-10482» of somebody else is not the cédula 10482. */
const VOUCHER = / (facturas?|fact|comprobante|consecutivo|recibo|pedido|orden|remision|cheque|cotizacion|tiquete|ticket|folio|poliza|guia|docnum|docentry|invoice) /;
/** The code of anything: neither is there a figure alone the document of somebody. */
const CODE =
  / (codigos?|cod|referencias?|ref|numeros?|num|nro|no|id|item|articulo|producto|sku|plu|barras|ean|serial(es)?|serie|lote|placa|cuenta|transaccion|autorizacion|registro|documentos?|doc) /;
const ONLY_A_NUMBER = /^\s*[a-z]{0,6}[\s#-]*\d[\d\s.,]*$/i;
/** «CC 52123456» says by itself that it is a document. */
const LABELLED = /^\s*(c\.?\s?c|c\.?\s?e|t\.?\s?i|n\.?i\.?t|p\.?p\.?t|p\.?e\.?p|pas(aporte)?|rut|ced(ula)?)(?![a-z])/i;

/** The document of a person for sure; «Documento» may be the one of an invoice. */
const SURE_DOCUMENT = / (nit|cc|ce|cedula|identificacion|rut|pasaporte|dni|rfc|curp|identidad) /;
/** Whoever carried, received, signed or wrote it: never whose the row is. */
const WORKED_ON_IT =
  / (mensajer[oa]|repartidor[a]?|domiciliari[oa]|tecnic[oa]|operari[oa]|auxiliar|chofer|supervisor[a]?|gerente|coordinador[a]?|cobrador[a]?|recaudador[a]?|digitador[a]?|funcionari[oa]|colaborador[a]?|medic[oa]|profesional|instructor[a]?|profesor[a]?|(recibid|entregad|atendid|aprobad|elaborad|cread|autorizad|revisad|registrad|firmad|despachad|realizad|facturad|modificad)[oa] por|entregad[oa] a|autoriza|recibe|entrega|aprueba|elabora|atiende) /;
/** The company that writes the document and its branch: nobody. */
const INSTITUTION = / (empresa|compania|emisor|empleador|sucursal) /;
/** With one of these, an employee in the row only served the sale. */
const SALE = / (facturas?|fact|venta|pedido|orden|remision|cotizacion|tiquete|ticket|docnum|invoice|mesa) /;
/** With one of these and no voucher, a supplier is only where the thing comes from. */
const THINGS = / (productos?|articulos?|servicios?|sku|barras|stock|existencias?|inventario|precio|marca|categoria) /;
/** A list of people: there, «Código» is often their document. */
const CONTACT = / (telefonos?|tel|celular|movil|correo|email|mail|direccion) /;
const A_NAME = / (nombres?|apellidos?|razon social|clientes?|terceros?|proveedor|empleado) /;
const PERSON_CODE = /^ (codigo|cod|id) $/;
/** What a header says of the data and not of whose it is: «Cédula mensajero» and «Mensajero» are of the same one. */
const OF_THE_DATA =
  /^(cedula|nit|cc|ce|rut|documentos?|doc|identificacion|identidad|pasaporte|id|codigo|cod|numero|num|nro|no|tipo|nombres?|apellidos?|completo|razon|social|telefono|tel|celular|movil|correo|email|direccion|ciudad|cargo|firma|de|del|la|el|los|las)$/;
/** «C79555666», «CLI-1045», «79.555.666»: the code of somebody, not a name. */
const PERSON_CODE_CELL = /^\s*[a-z]{0,4}[\s.:#_-]*\d[\d\s.,-]*$/i;

export interface PersonInRow {
  /**
   * `party`: the person is the third party of the row, so all of it goes.
   * `mention`: the row is of somebody else, or nobody knows, and only what it
   * says of the person goes («Vendedor», «Mensajero», a note).
   */
  role: 'party' | 'mention';
  /** Cells to erase in a `mention`. */
  cells: number[];
}

/**
 * Reads whose each row of a table is: of its customer; of its supplier or its
 * employee only when it has no customer. Whoever sold, carried or signed it is
 * named in the row of somebody else, and in doubt the row stays.
 */
export class ImportPersonRows {
  /** Columns that say who the third party of the row is. */
  private readonly own: ReadonlySet<number>;
  /** The ones of `own` with their document. */
  private readonly documents: readonly number[];
  /** Any other column with the document of somebody. */
  private readonly documentsOfOthers: ReadonlySet<number>;
  /** Who each of the other columns is about; `null`: it does not say. */
  private readonly roles: (string | null)[];
  private readonly party: ImportArchiveParty;

  constructor(
    private readonly columns: readonly string[],
    private readonly document: ImportPersonDocument,
  ) {
    this.party = new ImportArchiveParty(columns);
    const all = columns.map((_, at) => at);
    const is = (at: number, pattern: RegExp): boolean => at in columns && has(columns[at], pattern);
    const kinds = columns.map((header) => (archiveOtherPerson(header) || has(header, WORKED_ON_IT) ? null : archivePersonKind(header)));
    const byHeader = archiveDocumentColumns(columns);
    // Without a header, the first row of the data takes its place.
    const untitled = all.filter((at) => /^\d{7,}$/.test(canonicalImportDocument(columns[at]) ?? ''));
    const documents = [...new Set([...byHeader.party, ...untitled])].filter((at) => !is(at, WORKED_ON_IT));
    const somebody = (at: number): boolean => at in columns && ((!!archiveOtherPerson(columns[at]) && !is(at, INSTITUTION)) || is(at, WORKED_ON_IT) || kinds[at] === 'supplier' || kinds[at] === 'worker');

    // «Empleado · Cargo · Cédula»: that document is of the last one named before it. A NIT is of the third party.
    const isThird = (at: number): boolean => at in columns && !somebody(at) && (kinds[at] !== null || this.party.mayName(at));
    const nextTo = new Map<number, number>();
    for (const at of documents) {
      if (kinds[at] !== null || is(at, / nit /)) continue;
      const before = all.slice(0, at).reverse().find((one) => somebody(one) || isThird(one));
      if (before !== undefined && somebody(before) && (before === at - 1 || !isThird(at + 1))) nextTo.set(at, before);
      else if (!isThird(at - 1) && somebody(at + 1)) nextTo.set(at, at + 1);
    }
    const loose = documents.filter((at) => kinds[at] === null && !nextTo.has(at));
    const names = all.filter((at) => kinds[at] === null && !somebody(at) && this.party.mayName(at));
    const some = (kind: (typeof kinds)[number]): boolean => kinds.includes(kind);
    const any = (pattern: RegExp): boolean => columns.some((header) => has(header, pattern));
    const of = (kind: (typeof kinds)[number]): number[] => all.filter((at) => kinds[at] === kind || (nextTo.has(at) && kinds[nextTo.get(at)!] === kind));

    let own: number[] = [];
    if (some('customer')) own = [...of('customer'), ...loose, ...names];
    else if (some('other')) own = [...of('other'), ...loose, ...names];
    else if (loose.length > 0 || (this.party.kind === null && names.length > 0)) own = [...loose, ...names];
    else if (some('supplier')) own = any(THINGS) && !any(VOUCHER) ? [] : of('supplier');
    else if (some('worker')) own = any(SALE) ? [] : of('worker');
    // The one that says it is of the customer, then a «NIT», and «Documento» only when there is nothing better.
    const mine = documents.filter((at) => own.includes(at));
    const explicit = mine.filter((at) => kinds[at] !== null);
    const sure = mine.filter((at) => is(at, SURE_DOCUMENT));
    this.documents = explicit.length > 0 ? explicit : sure.length > 0 ? sure : mine;
    const people = [...documents, ...byHeader.others].length === 0 && any(CONTACT) && any(A_NAME) && !any(THINGS) && !any(VOUCHER);
    this.own = new Set([...own.filter((at) => !mine.includes(at) || this.documents.includes(at)), ...(people ? all.filter((at) => is(at, PERSON_CODE)) : [])]);
    this.documentsOfOthers = new Set([...documents.filter((at) => !this.own.has(at) && (kinds[at] !== null || nextTo.has(at) || is(at, SURE_DOCUMENT))), ...byHeader.others]);

    const roleOf = (at: number): string | null => {
      if (this.own.has(at)) return null;
      if (nextTo.has(at)) return roleOf(nextTo.get(at)!);
      const other = archiveOtherPerson(columns[at]);
      if (other) return other;
      if (kinds[at] === 'worker' || kinds[at] === 'supplier') return kinds[at];
      if (kinds[at] === 'customer' || is(at, NOTES)) return null;
      return headerKey(columns[at]).split(' ').filter((word) => !OF_THE_DATA.test(word)).join(' ') || null;
    };
    this.roles = all.map(roleOf);
  }

  nameOf(cells: readonly string[]): string | null {
    return this.party.nameOf(cells);
  }

  /** `raw`: the figures whose format shows them cut (`r` of the row). */
  find(cells: readonly string[], raw: Readonly<Record<string, unknown>> = {}): PersonInRow | null {
    const found = this.where(cells, raw).filter((at) => this.isAt(at, cells[at] ?? '', raw[at]));
    if (found.length === 0) return null;
    const isOwn = found.some((at) => this.own.has(at)) && !this.hasAnotherDocument(cells);
    if (isOwn || this.saysItsName(found, cells)) return { role: 'party', cells: [] };
    // «Cédula vendedor»: their name is in the other columns of the seller.
    const roles = new Set(found.map((at) => this.roles[at]).filter((role) => role));
    const theirs = this.roles.flatMap((role, at) => (role && roles.has(role) ? [at] : []));
    return { role: 'mention', cells: [...new Set([...found, ...theirs])].sort((a, b) => a - b) };
  }

  /** The figure is there, but as the code of something or the number of a voucher: nobody can tell. */
  isSameFigure(cells: readonly string[], raw: Readonly<Record<string, unknown>> = {}): boolean {
    if (this.namesAnother(cells)) return false;
    return this.where(cells, raw).some((at) => !this.isAt(at, cells[at] ?? '', raw[at]) && !has(this.columns[at] ?? '', NOT_A_DOCUMENT));
  }

  /**
   * A row that does not say whose it is, or says the name or the code of the
   * person: the other lines of an invoice, a payment without a document.
   */
  isOfNobodyElse(cells: readonly string[], names: ReadonlySet<string>, codes: ReadonlySet<string> = new Set()): boolean {
    if (this.namesAnother(cells) || this.codesOf(cells).some((code) => !codes.has(code))) return false;
    const name = importNameKey(this.nameOf(cells));
    return name === '' || names.has(name);
  }

  /** The row says the document of a third party who is not that person, also in «CardCode». */
  namesAnother(cells: readonly string[]): boolean {
    return this.hasAnotherDocument(cells) || this.codesOf(cells).some((code) => /(?<!\d)[1-9]\d{5,}$/.test(code.replace(/[\s.,-]/g, '')));
  }

  /** What the other system calls the third party of the row: «CLI-1045». */
  codesOf(cells: readonly string[]): string[] {
    return [...this.own]
      .filter((at) => !this.documents.includes(at) && ![CONTACT, NOT_A_DOCUMENT, VOUCHER, NOTES].some((pattern) => has(this.columns[at], pattern)))
      .map((at) => (cells[at] ?? '').trim().toUpperCase())
      .filter((cell) => PERSON_CODE_CELL.test(cell) && !this.document.isIn(cell));
  }

  private hasAnotherDocument(cells: readonly string[]): boolean {
    return this.documents.some((at) => {
      const text = cells[at] ?? '';
      return (canonicalImportDocument(text)?.length ?? 0) >= MIN_DOCUMENT && !this.says(text);
    });
  }

  private says(text: string): boolean {
    return this.document.isIn(text) || this.document.written().includes(canonicalImportDocument(plain(text)) ?? '');
  }

  /** Cells with that figure, whatever it is there. */
  private where(cells: readonly string[], raw: Readonly<Record<string, unknown>>): number[] {
    const width = Math.max(cells.length, ...Object.keys(raw).map((at) => Number(at) + 1));
    return Array.from({ length: width }, (_, at) => at).filter((at) => textsOf(cells[at] ?? '', raw[at]).some((text) => this.says(text)));
  }

  private isAt(at: number, cell: string, raw: unknown): boolean {
    if (this.documents.includes(at) || this.documentsOfOthers.has(at)) return true;
    const header = this.columns[at] ?? '';
    const isNumber = (text: string): boolean => ONLY_A_NUMBER.test(text) && !LABELLED.test(text);
    return textsOf(cell, raw).some((text) => {
      if (!this.says(text) || (ONLY_A_FIGURE.test(text) && has(header, NOT_A_DOCUMENT)) || (isNumber(text) && has(header, VOUCHER))) return false;
      return this.own.has(at) || ['worker', 'supplier'].includes(this.roles[at] ?? '') || !(isNumber(text) && has(header, CODE) && !archiveOtherPerson(header) && !has(header, WORKED_ON_IT));
    });
  }

  /** A note with the document and the whole name of the third party of the row: it is the same person. */
  private saysItsName(found: readonly number[], cells: readonly string[]): boolean {
    const name = importNameWords(this.nameOf(cells) ?? '');
    if (name.length < 2 || this.namesAnother(cells)) return false;
    return found.some((at) => has(this.columns[at] ?? '', NOTES) && name.every((word) => importNameWords(cells[at] ?? '').includes(word)));
  }
}

const textsOf = (cell: string, raw: unknown): string[] => [cell, raw === undefined || raw === null ? '' : String(raw)].filter((text) => text !== '');
