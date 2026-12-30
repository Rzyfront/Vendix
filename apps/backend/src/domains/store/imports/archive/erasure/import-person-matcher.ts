import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { computeNitDv } from '@common/utils/nit.util';
import { headerSemantic } from '../../normalize';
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

/** «5.2123456E+07», as a CSV saved by Excel has a long figure; with a comma when that Excel is in Spanish. */
const unscientific = (text: string): string => {
  if (!/^\s*\d([.,]\d+)?e\+?\d{1,2}\s*$/i.test(text)) return text;
  const value = Number(text.replace(',', '.'));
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
    return !/^\d+$/.test(this.canonical) || /\\u|\d[.,]?\d*e\+?\d/i.test(json) || this.pattern.test(apart(plain(json)));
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
  const others = rest.map((group) => `\\k<mark>${group}`).join('');
  // «1'018.456.789»: some write the millions with an apostrophe.
  const millions = groups.slice(0, -2).map((_, at) => `|0*${groups.map((group, one) => `${group}${one === groups.length - 1 ? '' : one === at ? "'" : '\\.'}`).join('')}`).join('');
  const grouped = second ? `(?:0*${first}(?<mark>[.,\\s'_-])${second}${others}${millions})` : null;
  const digit = stuckCheckDigit(document);
  const end = (decimals: string): string => `${digit === null ? '' : `${digit}?`}(?!\\d)(?![.,]${decimals}\\d{3}(?!\\d))`;
  // «52123456.000» has decimals; «52.123.456.000» is another figure.
  return new RegExp(`(?<!\\d)(?<!\\d[.,])(?:0*${document}${end('(?!000(?!\\d))')}${grouped ? `|${grouped}${end('')}` : ''})`);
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
/** Only a figure, and as long as a cédula. */
const LIKE_A_DOCUMENT = /^\s*\d[\d.,\s-]{5,}$/;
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
  /^(cedula|ciudadania|extranjeria|nit|cc|ce|ti|rut|ruc|documentos?|doc|document|identificacion|identification|identidad|identity|tributari[ao]|fiscal|pasaporte|passport|dni|rfc|curp|cuit|cuil|cpf|cnpj|nuip|tax|id|codigo|cod|code|numero|num|nro|no|number|tipo|dv|digito|verificacion|sin|con|nombres?|name|apellidos?|completo|razon|social|telefonos?|tel|celular|movil|correo|email|mail|direccion|ciudad|municipio|departamento|barrio|pais|cargo|firma|que|quien|y|o|u|e|de|del|la|el|los|las|\d+)$/;
/** Names of the document of a person the index does not know. */
const OTHER_DOCUMENT = / (ruc|cuit|cuil|cpf|cnpj|nuip|tax id|taxid|identification|passport|(document|identity|id) (number|num|no)) /;
/** With one of these it may be a list of vouchers, even when it has telephones. */
const OF_A_VOUCHER = / (total|doctotal|subtotal|neto|valor|monto|importe|saldo|iva|fecha|docdate|tipo) /;
/** Only of people. */
const OF_WORK = / (cargo|sueldo|salario|nacimiento|cumpleanos|eps|contrato) /;
/** «Tipo documento: CC». */
const KIND_OF_DOCUMENT = /^\s*(c\.?\s?c|c\.?\s?e|t\.?\s?i|n\.?i\.?t|p\.?p\.?t|p\.?e\.?p|rut|pasaporte|cedula( de (ciudadania|extranjeria))?|tarjeta de identidad)\.?\s*$/i;
/** «Producto» next to «Nombre»: that name is of somebody. */
const PRODUCT = / (productos?|articulos?|servicios?) /;
/** Lines of products: «Descripción» says what was sold. */
const LINES = / (cantidad|cant|unidades|precio|unitario|sku) /;
/** What stands next to a document and is nobody: «Zona Norte», «Plan Oro». */
const NOT_SOMEBODY = / (sucursal|sede|zona|canal|plan|estado|categoria|segmento|clase|forma|medio|bodega|ruta|regimen|actividad|profesion|ocupacion|banco|turno|tienda|caja|color|talla|origen|destino|moneda|punto|area|seccion|dependencia|vehiculo|mascota|equipo|genero|sexo|edad|parentesco|vence|periodo|plazo|cuotas?|mesa|motivo|programa|curso|grado|grupo|entidad|eps|url|enlace) /;
/** What sets apart two invoices with the same number: «A 1032» and «B 1032». */
const SERIES_OF_A_VOUCHER = / (prefijo|prefix|serie|sede|sucursal|caja|punto de venta|resolucion) /;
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
  /** Nothing says whose that document is: the row, or the name in it, may be of the person too. */
  unsure?: true;
}

/** `aside`: somebody of the row who is never whose it is, also with a trade nobody knows («Cédula estilista»). */
type Tier = 'customer' | 'other' | 'supplier' | 'worker' | 'aside' | 'company';
/** Whose names to ask about in a row in doubt. */
export interface PersonAsked {
  /** Confirmed that it is the person, the whole row is theirs. */
  whole: string | null;
  /** Whoever served it, next to the document: confirmed, only what is of them goes ({@link ImportPersonRows.ofTheSame}). */
  near: { at: number; name: string }[];
}

/** «titular» and «titulares», «beneficiario» and «beneficiaria». */
const stem = (word: string): string => (word.length > 4 ? word.replace(/(es|as|os|[aoes])$/, '') : word);
const whoOf = (header: string): string => headerKey(header).split(' ').filter((word) => word !== '' && !OF_THE_DATA.test(word)).map(stem).join(' ');
const lettersOf = (text: string): string[] => importNameWords(text).filter((word) => /^\p{L}{2,}$/u.test(word));
const readsAsName = (text: string): boolean => !/\d/.test(text) && lettersOf(text).length >= 2;

/**
 * Reads whose each row of a table is. Every column is of a role: the customer,
 * «titular», «vendedor», a trade nobody knows, or nobody in particular
 * (`''`, «Cédula», «Nombre»). A row is of the person only when the role their
 * document is in may own a row and nobody else is in it. A document whose
 * header names somebody is of that somebody: there is no list of trades to
 * keep. In doubt the row stays, and it is said.
 */
export class ImportPersonRows {
  /** Who each column is about; `''`: it does not say. */
  private readonly roles: string[];
  private readonly tiers: (Tier | null)[];
  /** Roles that may own a row. */
  private readonly owners: ReadonlySet<string>;
  /** Columns with the document of whoever may own the row. */
  private readonly documents: readonly number[];
  /** Any other column with the document of somebody. */
  private readonly documentsOfOthers: ReadonlySet<number>;
  /** «Documento» that may be the number of an invoice. */
  private readonly ambiguous: ReadonlySet<number>;
  /** Documents without a role of their own that may be of the third party or of whoever served them, and which columns those are, the nearest first. */
  private readonly unsure: ReadonlyMap<number, readonly number[]>;
  /** Columns that may name whoever a document in {@link unsure} is of, in a table that names no third party. */
  private readonly nearby: readonly number[];
  /** Columns with the name of whoever may own the row. */
  private readonly names: readonly number[];
  private readonly own: ReadonlySet<number>;
  /** «Nombre» next to «Producto», or to a document that the index does not know («RUC»). */
  private readonly bareName: number | null;
  /** «Nombre» of a table that says no document and no thing («Código · Nombre · Saldo»): only to ask. */
  private readonly looseName: number | null;
  private readonly people: boolean;
  /** «ID» in a list of workers: their document, or a consecutive. */
  private readonly workerCodes: readonly number[];
  /** A list of people, not of sales nor of things. */
  private readonly isList: boolean;
  private readonly isOfVouchers: boolean;
  private readonly untitled: boolean;
  private readonly party: ImportArchiveParty;

  constructor(
    private readonly columns: readonly string[],
    private readonly document: ImportPersonDocument,
  ) {
    this.party = new ImportArchiveParty(columns);
    const all = columns.map((_, at) => at);
    const is = (at: number, pattern: RegExp): boolean => at in columns && has(columns[at], pattern);
    const any = (pattern: RegExp): boolean => columns.some((header) => has(header, pattern));
    this.untitled = columns.every((header) => header.trim() === '');
    // Without a header, the first row of the data takes its place.
    const untitled = all.filter((at) => /^\d{7,}$/.test(canonicalImportDocument(columns[at]) ?? ''));

    const tierOf = (at: number): Tier | null => {
      if (is(at, INSTITUTION)) return 'company';
      return archiveOtherPerson(columns[at]) || is(at, WORKED_ON_IT) ? 'aside' : archivePersonKind(columns[at]);
    };
    const tiers = all.map(tierOf);
    const roles = all.map((at) => {
      if (untitled.includes(at) || is(at, NOTES)) return '';
      const tier = tiers[at];
      if (tier === 'customer' || tier === 'supplier' || tier === 'worker') return tier;
      return (tier === 'aside' && stem(archiveOtherPerson(columns[at]) ?? '')) || whoOf(columns[at]) || (tier ?? '');
    });

    const byHeader = archiveDocumentColumns(columns);
    const named = [...new Set([...byHeader.party, ...byHeader.others, ...untitled, ...all.filter((at) => is(at, OTHER_DOCUMENT))])].filter((at) => !/^ tipo /.test(words(columns[at])));
    const isSure = (at: number): boolean => is(at, SURE_DOCUMENT) || (is(at, OTHER_DOCUMENT) && !is(at, / (document|id) (number|num|no) /)) || untitled.includes(at);
    const saysTheRole = (at: number): boolean => all.some((one) => !named.includes(one) && roles[one] === roles[at]);
    const ambiguous = new Set<number>();
    for (const at of named) {
      if (tiers[at] !== null || roles[at] === '') continue;
      // «Cédula estilista» is of somebody; «Documento soporte», of nobody.
      if (isSure(at) || (saysTheRole(at) && ![VOUCHER, THINGS, NOT_A_DOCUMENT].some((pattern) => is(at, pattern)))) tiers[at] = 'aside';
      else ambiguous.add(at);
    }
    const documents = named.filter((at) => !ambiguous.has(at));
    const isBare = (at: number): boolean => tiers[at] === null && roles[at] === '';

    const isThird = (at: number): boolean => at in columns && (tiers[at] === 'customer' || tiers[at] === 'other' || (tiers[at] === null && this.party.mayName(at)));
    const isNamedApart = all.some((at) => isThird(at) && !documents.includes(at));
    const bare = documents.filter(isBare);
    // With a document of their own («Cédula vendedor»), the one that says nothing is not theirs.
    const hasDocument = (at: number): boolean => documents.some((one) => roles[one] === roles[at]);
    const isAside = (at: number): boolean => at in columns && (tiers[at] === 'aside' || tiers[at] === 'supplier' || tiers[at] === 'worker') && !hasDocument(at);
    // «Comisionista»: a header that nobody knows and may be of somebody. What the cells say does not matter: «Laura», «LG» and nothing are the same column.
    const isUnknown = (at: number): boolean =>
      at in columns && tiers[at] === null && roles[at] !== '' && !named.includes(at) && !hasDocument(at) && !this.party.mayName(at) && headerSemantic(columns[at]) === null &&
      ![NOT_A_DOCUMENT, NOTES, VOUCHER, CODE, THINGS, NOT_SOMEBODY].some((pattern) => is(at, pattern));
    const isData = (at: number): boolean => isBare(at) && !named.includes(at) && !this.party.mayName(at);
    /** Whoever is named between the third party and a document that says nothing: «Vendedor · Cédula», «Estilista · Total · Cédula». None: it can only be of the third party. */
    const besideOf = (at: number): number[] => {
      const before = all.slice(0, at).reverse();
      const third = before.findIndex(isThird);
      const mayBe = (one: number): boolean => one === at - 1 || !isThird(at + 1);
      const served = (third < 0 ? before : before.slice(0, third)).filter((one) => (isAside(one) || isUnknown(one)) && mayBe(one));
      if (served.length > 0) return served;
      const last = before.find((one) => !isData(one));
      if (last !== undefined && isThird(last)) return [];
      return isAside(at + 1) || (isUnknown(at + 1) && isNamedApart) ? [at + 1] : [];
    };
    const isSale = any(VOUCHER) || any(SALE);
    this.isList = any(CONTACT) && !isSale && !any(THINGS);
    this.isOfVouchers = isSale;
    const unsure = new Map<number, readonly number[]>();
    const isThirdIdentified = documents.some((at) => tiers[at] === 'customer' || tiers[at] === 'other');
    const isNit = (at: number): boolean => is(at, / nit /);
    for (const at of bare.filter((one) => !isNit(one))) {
      const beside = besideOf(at);
      if (beside.length === 0) continue;
      const [next, ...more] = beside;
      const mayOwn = tiers[next] === 'supplier' || (tiers[next] === 'worker' && !any(SALE));
      if (more.length > 0 ? isNamedApart || isSale : !isThirdIdentified && (isNamedApart || (isSale && !mayOwn))) unsure.set(at, beside);
      else [roles[at], tiers[at]] = [roles[next], tiers[next] ?? 'aside'];
    }
    // A NIT is of the customer; without one, of the supplier, unless it is next to somebody else («Proveedor · Comprador · NIT»).
    const supplier = all.find((at) => tiers[at] === 'supplier' && !documents.includes(at));
    if (supplier !== undefined && !tiers.includes('customer') && !documents.some((at) => tiers[at] === 'supplier')) {
      for (const at of bare.filter(isNit)) {
        const near = [...all.slice(0, at).reverse(), ...all.slice(at + 1)].find((one) => isThird(one) || tiers[one] === 'supplier');
        const isTheirs = !isNamedApart || isThirdIdentified || any(THINGS) || (tiers[near!] === 'supplier' && tiers.includes('other'));
        if (isTheirs) [roles[at], tiers[at]] = [roles[supplier], 'supplier'];
        else if (tiers[near!] !== null) unsure.set(at, [supplier]);
      }
    }

    // Whose the row may be. The customer goes first; without one, whoever else is named.
    const names = all.filter((at) => isBare(at) && !documents.includes(at) && this.party.mayName(at));
    const some = (tier: Tier): boolean => tiers.includes(tier);
    const loose = bare.filter((at) => isBare(at));
    const give = (columnsOf: readonly number[], role: string, tier: Tier): void => columnsOf.forEach((at) => ([roles[at], tiers[at]] = [role, tier]));
    let owners: string[] = [];
    if (some('customer')) {
      const explicit = documents.some((at) => tiers[at] === 'customer');
      if (!explicit) give(loose, 'customer', 'customer');
      give(names, 'customer', 'customer');
      owners = ['customer'];
    } else if (some('other')) {
      const others = [...new Set(all.filter((at) => tiers[at] === 'other').map((at) => roles[at]))];
      const hasOne = (role: string, document: boolean): boolean => all.some((at) => roles[at] === role && documents.includes(at) === document);
      for (const at of loose) {
        const near = [...all.slice(0, at).reverse(), ...all.slice(at + 1)].find(isThird);
        if (near !== undefined && tiers[near] === 'other' && !hasOne(roles[near], true)) give([at], roles[near], 'other');
      }
      if (others.length === 1 && !hasOne(others[0], false)) give(names, others[0], 'other');
      owners = [...others, ''];
    } else if (loose.length > 0 || (this.party.kind === null && names.length > 0)) owners = [''];
    else if (some('supplier')) owners = any(THINGS) && !any(VOUCHER) ? [] : ['supplier'];
    else if (some('worker')) owners = any(SALE) ? [] : ['worker'];
    // «Usuario · Cédula · Teléfono», «Mascota · Dueño · Cédula dueño»: a list of whoever has the only document in it.
    const only = [...new Set(documents.filter((at) => tiers[at] === 'aside').map((at) => roles[at]))];
    const isOfPeople = any(CONTACT) || any(OF_WORK) || !any(OF_A_VOUCHER);
    if (owners.length === 0 && only.length === 1 && isOfPeople && !isSale && !any(THINGS) && !some('company')) owners = only;
    // A list of people: «Código» is the document of the one who owns the row, unless it is next to somebody else.
    this.people = named.length === 0 && any(CONTACT) && any(A_NAME) && !any(THINGS) && !any(VOUCHER);
    const isSomebody = (at: number): boolean => isThird(at) || isAside(at);
    if (this.people && owners.length === 1) {
      for (const at of all.filter((one) => is(one, PERSON_CODE))) {
        const near = [...all.slice(at + 1), ...all.slice(0, at).reverse()].find(isSomebody);
        if (near !== undefined && roles[near] !== owners[0]) unsure.set(at, [near]);
        else if (near !== undefined && tiers[near] !== null) give([at], owners[0], tiers[near]);
      }
    }
    this.owners = new Set(owners);
    this.roles = roles;
    this.tiers = tiers;

    // «Documento» only when there is nothing better, and not when it may be of an invoice.
    const mine = documents.filter((at) => this.owners.has(roles[at]));
    const isOfWork = any(OF_WORK);
    const isPeople = isOfWork || (any(CONTACT) && !any(OF_A_VOUCHER));
    for (const at of new Set([...mine, ...bare])) {
      if (isSure(at) || (tiers[at] !== null && archivePersonKind(columns[at]) !== null)) continue;
      const better = documents.some((one) => one !== at && roles[one] === roles[at] && isSure(one));
      const hasNumber = all.some((one) => one !== at && is(one, VOUCHER));
      if (better || (!hasNumber && (!isPeople || any(THINGS)))) ambiguous.add(at);
    }
    for (const at of ambiguous) unsure.delete(at);
    this.ambiguous = ambiguous;
    this.unsure = unsure;
    this.documents = mine.filter((at) => !ambiguous.has(at));
    const isOfWorkers = (isOfWork || any(/ apellidos? /)) && any(A_NAME) && !any(THINGS) && !any(VOUCHER);
    this.workerCodes = isOfWorkers ? all.filter((at) => is(at, PERSON_CODE)) : [];
    this.own = new Set([
      ...all.filter((at) => this.owners.has(roles[at]) && !named.includes(at) && (tiers[at] !== null || names.includes(at))),
      ...this.documents,
      ...(this.people ? all.filter((at) => is(at, PERSON_CODE) && !unsure.has(at)) : []),
    ]);
    this.documentsOfOthers = new Set(documents.filter((at) => !this.own.has(at) && !ambiguous.has(at)));
    this.names = all.filter((at) => !named.includes(at) && this.party.mayName(at) && (this.owners.has(roles[at]) || tiers[at] === 'supplier'));
    const nombres = all.filter((at) => /^ nombres? $/.test(words(columns[at])));
    this.bareName = nombres.length === 1 && (any(PRODUCT) || (this.documents.length > 0 && !any(THINGS) && !all.some((at) => at !== nombres[0] && this.names.includes(at)))) ? nombres[0] : null;
    this.looseName = nombres.length === 1 && !any(THINGS) && !any(LINES) ? nombres[0] : null;
    this.nearby = this.names.length === 0 && this.documents.every((at) => unsure.has(at)) ? [...new Set([...unsure.values()].flat())] : [];
  }

  nameOf(cells: readonly string[]): string | null {
    const name = this.party.nameOf(cells);
    if (name !== null) return name;
    const said = this.bareName === null ? '' : (cells[this.bareName] ?? '');
    if (lettersOf(said).length > 0 && !/\d/.test(said)) return said.trim();
    // «Usuario», «Dueño»: when the list is of them.
    const [role, ...others] = [...this.owners];
    return role && others.length === 0 ? this.nameOfRole(role, cells) : null;
  }

  /** The name to ask about in a row in doubt, also when no header says which one it is. */
  guessName(cells: readonly string[]): string | null {
    if (!this.untitled) return this.nameOf(cells);
    const names = cells.filter(readsAsName);
    return names.length === 1 ? names[0].trim() : null;
  }

  /** `raw`: the figures whose format shows them cut (`r` of the row). */
  find(cells: readonly string[], raw: Readonly<Record<string, unknown>> = {}): PersonInRow | null {
    const found = this.where(cells, raw).filter((at) => this.isAt(at, cells, raw[at]));
    if (found.length === 0) return null;
    const mine = found.filter((at) => (this.own.has(at) || (this.ambiguous.has(at) && this.owners.has(this.roles[at]))) && !this.unsure.has(at));
    if (mine.length > 0 && !this.hasAnotherDocument(cells) && !mine.every((at) => this.hasRival(this.roles[at], cells))) return { role: 'party', cells: [] };
    if (this.saysItsName(found, cells)) return { role: 'party', cells: [] };
    const isOfAnother = this.namesAnother(cells);
    // «Cédula vendedor»: their name is in the other columns of the seller. When the third party has another document, the one next to the seller is of the seller.
    const theirs = found.flatMap((at) => {
      if (!this.unsure.has(at)) return this.columnsOf(at, cells);
      const served = this.servedAt(at, cells);
      return isOfAnother && served.length <= 1 ? this.ofTheSame(served[0] ?? this.unsure.get(at)![0]) : [];
    });
    const isLoose = found.some((at) => this.saysNobody(at)) && (this.guessName(cells) !== null || this.asideAt(cells, found).length > 0);
    // Two people served the customer of another document, or nobody else has one in the row.
    const unsure = isOfAnother ? found.some((at) => this.servedAt(at, cells).length > 1) : isLoose || found.some((at) => this.isUnsure(at)) || this.hasLooseContact(cells);
    return { role: 'mention', cells: [...new Set([...found, ...theirs])].sort((a, b) => a - b), ...(unsure ? { unsure: true as const } : {}) };
  }

  /** The names to ask about in a row in doubt; `found`: what {@link find} said of it. */
  askedOf(cells: readonly string[], found: PersonInRow | null): PersonAsked {
    const at = found?.unsure ? found.cells : [];
    const named = (one: number): { at: number; name: string } => ({ at: one, name: cells[one].trim() });
    const near = at.flatMap((one) => (this.unsure.get(one) ?? []).flatMap((next) => this.ofTheSame(next)));
    const aside = at.some((one) => this.saysNobody(one)) ? this.asideAt(cells, at) : [];
    const whole = found?.unsure && this.namesAnother(cells) ? null : (this.guessName(cells) ?? this.onlyNamed(cells, found) ?? this.looseNameOf(cells));
    return { whole, near: [...new Set([...near, ...aside])].filter((one) => isWritten(cells[one])).map(named) };
  }

  /** Whoever served the third party and is named next to that document, one column of each. */
  private servedAt(at: number, cells: readonly string[]): number[] {
    const written = (this.unsure.get(at) ?? []).filter((one) => isWritten(cells[one]));
    return written.filter((one, i) => written.findIndex((other) => this.roles[other] === this.roles[one]) === i);
  }

  /** «Observaciones», «Correo», a column without a title: what is there may be of anybody of the row. */
  private saysNobody(at: number): boolean {
    return (this.tiers[at] ?? null) === null && !this.documentsOfOthers.has(at) && !this.unsure.has(at);
  }

  /** Names of whoever served or sold, without the cells of `found`. */
  private asideAt(cells: readonly string[], found: readonly number[]): number[] {
    const isAside = (at: number): boolean => ['aside', 'supplier', 'worker'].includes(this.tiers[at] ?? '') && !this.documents.includes(at) && !this.documentsOfOthers.has(at);
    return places(this.roles).filter((at) => isAside(at) && !found.includes(at) && !has(this.columns[at], CONTACT) && isWritten(cells[at]));
  }

  private looseNameOf(cells: readonly string[]): string | null {
    const name = this.looseName === null ? '' : (cells[this.looseName] ?? '');
    return isWritten(name) ? name.trim() : null;
  }

  /** Columns of the same person as that one: «Vendedor», «Código vendedor». */
  ofTheSame(at: number): number[] {
    return places(this.roles).filter((one) => this.roles[one] === this.roles[at]);
  }

  /** In a list that does not say whose the row is («Empresa · Usuario · Cédula»), the name of whoever has that document. */
  private onlyNamed(cells: readonly string[], found: PersonInRow | null): string | null {
    const isAnother = (at: number): boolean => (cells[at] ?? '').trim() !== '' && !this.says(cells[at]);
    if (this.isOfVouchers || this.names.length > 0 || !found?.unsure || [...this.documentsOfOthers].some(isAnother)) return null;
    const roles = new Set(found.cells.filter((at) => this.documentsOfOthers.has(at)).map((at) => this.roles[at]));
    const [role] = roles;
    return roles.size === 1 && role !== '' ? this.nameOfRole(role, cells) : null;
  }

  private nameOfRole(role: string, cells: readonly string[]): string | null {
    const isName = (at: number): boolean => this.roles[at] === role && !this.documents.includes(at) && !has(this.columns[at], CONTACT) && !has(this.columns[at], NOTES) && isWritten(cells[at]);
    return places(this.roles).filter(isName).map((at) => cells[at].trim()).join(' ') || null;
  }

  /** What tells apart two invoices with the same number, one part per column. */
  seriesOf(cells: readonly string[]): string {
    const isOfThings = this.columns.some((header) => has(header, THINGS));
    const parts = this.columns.flatMap((header, at) => (has(header, SERIES_OF_A_VOUCHER) && !has(header, NOT_A_DOCUMENT) && !(isOfThings && has(header, / serie /)) ? [(cells[at] ?? '').trim().toUpperCase()] : []));
    return parts.join('|');
  }

  /** The figure is there, but as the code of something or the number of a voucher: nobody can tell. */
  isSameFigure(cells: readonly string[], raw: Readonly<Record<string, unknown>> = {}): boolean {
    if (this.namesAnother(cells)) return false;
    return this.where(cells, raw).some((at) => !this.isAt(at, cells, raw[at]) && (this.ambiguous.has(at) || !has(this.columns[at] ?? '', NOT_A_DOCUMENT)));
  }

  /** Of those, the ones where it is in a «Documento», or in the «ID» of a list of workers: it may be of the person of the row. */
  isInDoubt(cells: readonly string[], raw: Readonly<Record<string, unknown>> = {}): boolean {
    return this.isSameFigure(cells, raw) && this.where(cells, raw).some((at) => this.ambiguous.has(at) || this.workerCodes.includes(at));
  }

  /**
   * A row that does not say whose it is, or says the name or the code of the
   * person: the other lines of an invoice, a payment without a document.
   * `said`: what the names and the notes of their own rows say.
   */
  isOfNobodyElse(cells: readonly string[], names: ReadonlySet<string>, codes: ReadonlySet<string> = new Set(), said: ReadonlySet<string> = new Set()): boolean {
    if (this.namesAnother(cells) || this.codesOf(cells).some((code) => !codes.has(code))) return false;
    const name = importNameKey(this.nameOf(cells));
    return (name === '' || names.has(name)) && !this.mayNameAnother(cells, names, said);
  }

  /** The row does not say the document of anybody else, but some name or note in it may be of somebody else. */
  mayNameAnother(cells: readonly string[], names: ReadonlySet<string>, said: ReadonlySet<string> = new Set()): boolean {
    const hers = [...names].map((name) => name.split(' '));
    return this.writtenAt(cells).some(([at, text]) => {
      const key = importNameKey(text);
      const letters = lettersOf(text);
      if (said.has(key) || names.has(key) || hers.some((name) => name.every((word) => letters.includes(word)))) return false;
      return letters.length >= (has(this.columns[at], NOTES) ? 2 : 1);
    });
  }

  /** «Código» of a table that says no document: a figure as long as one, and not that person's, may be of somebody else with the same name. */
  hasAnotherCode(cells: readonly string[]): boolean {
    return this.documents.length === 0 && this.columns.some((header, at) => has(header, PERSON_CODE) && LIKE_A_DOCUMENT.test(cells[at] ?? '') && !this.says(cells[at]));
  }

  /** Some cell has one of those names, whole. */
  saysAny(cells: readonly string[], names: ReadonlySet<string>): boolean {
    const wanted = [...names].map((name) => name.split(' '));
    return cells.some((cell) => {
      const said = new Set(importNameWords(cell ?? ''));
      return wanted.some((name) => name.every((word) => said.has(word)));
    });
  }

  /** Rows of products: a code there is of a thing. */
  get isOfThings(): boolean {
    return this.columns.some((header) => has(header, THINGS) || has(header, LINES));
  }

  /** What the names and the notes of a row say, as {@link importNameKey}. */
  saidIn(cells: readonly string[]): string[] {
    return this.writtenAt(cells).map(([, text]) => importNameKey(text));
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

  /** The codes that person may have in other tables, also from the «Código» of a list of customers. */
  knownAs(cells: readonly string[]): string[] {
    const isList = this.columns.some((header) => has(header, CONTACT)) && !this.columns.some((header) => has(header, THINGS) || has(header, VOUCHER));
    const codes = isList ? this.columns.flatMap((header, at) => (has(header, PERSON_CODE) ? [(cells[at] ?? '').trim().toUpperCase()] : [])) : [];
    return [...new Set([...this.codesOf(cells), ...codes.filter((cell) => cell !== '' && !this.document.isIn(cell))])];
  }

  /** Cells that name somebody or say something of anybody, without the ones with that document. */
  private writtenAt(cells: readonly string[]): [number, string][] {
    const isLines = this.columns.some((header) => has(header, LINES));
    return this.columns.flatMap((header, at): [number, string][] => {
      const text = (cells[at] ?? '').trim();
      if (text === '' || this.says(text) || lettersOf(text).length === 0) return [];
      const isName = this.names.includes(at) || this.nearby.includes(at) || /^ nombres? $/.test(words(header));
      const isNote = has(header, NOTES) && !has(header, / direccion /) && !(isLines && has(header, / (descripcion|detalles?) /));
      return isName || isNote ? [[at, text]] : [];
    });
  }

  private hasAnotherDocument(cells: readonly string[]): boolean {
    const isAnother = (at: number): boolean => (canonicalImportDocument(cells[at] ?? '')?.length ?? 0) >= MIN_DOCUMENT && !this.says(cells[at] ?? '');
    // Next to a customer, or a buyer: also the one of the «Beneficiario», or of the supplier.
    const others = [...this.documentsOfOthers].filter((at) => this.tiers[at] === 'other' || (this.tiers[at] === 'supplier' && this.owners.size > 1));
    // A «Documento» in doubt counts when it is only a figure as long as a cédula.
    const doubtful = this.documents.length > 0 ? [] : [...this.ambiguous].filter((at) => LIKE_A_DOCUMENT.test(cells[at] ?? ''));
    return [...this.documents, ...others, ...doubtful].some(isAnother);
  }

  /** Somebody else is named in the row and may own it as well. */
  private hasRival(role: string, cells: readonly string[]): boolean {
    if (role === 'customer') return false;
    const own = new Set(this.names.filter((at) => this.roles[at] === role).map((at) => importNameKey(cells[at] ?? '')));
    return this.names.some((at) => this.roles[at] !== role && lettersOf(cells[at] ?? '').length > 0 && !own.has(importNameKey(cells[at] ?? '')));
  }

  /** What else of the row is of whoever that document is of. */
  private columnsOf(at: number, cells: readonly string[]): number[] {
    const role = this.roles[at] ?? '';
    const isDocument = this.documents.includes(at) || this.documentsOfOthers.has(at);
    if (this.unsure.has(at) || this.ambiguous.has(at) || (role === '' && !this.own.has(at))) return [];
    const same = this.roles.flatMap((one, other) => (one === role && (role !== '' || this.own.has(other)) ? [other] : []));
    // Two documents of the same role: nobody knows whose the name is.
    if (same.some((other) => other !== at && (this.documents.includes(other) || this.documentsOfOthers.has(other)) && (cells[other] ?? '') !== '' && !this.says(cells[other] ?? ''))) return [];
    if (!isDocument || role === '') return same;
    // «Doctor» and «Cédula doctor tratante».
    const said = role.split(' ');
    const alike = this.roles.flatMap((one, other) => (this.tiers[other] !== 'customer' && !this.names.includes(other) && one.split(' ').some((word) => word.length > 3 && said.includes(word)) && lettersOf(cells[other] ?? '').length > 0 ? [other] : []));
    return [...same, ...alike];
  }

  /** The document says whose it is and no column says their name, or it does not say whose it is. */
  private isUnsure(at: number): boolean {
    if (this.untitled || this.unsure.has(at)) return true;
    if (!this.documentsOfOthers.has(at) || this.roles[at] === '') return false;
    const isNamed = this.roles.some((role, other) => other !== at && role === this.roles[at] && !this.documentsOfOthers.has(other));
    if (isNamed || this.names.length === 0) return false;
    // «Nombre · Cédula vendedor · Teléfono»: in a list, that name may be of the seller.
    if (this.isList) return true;
    // «Cédula atleta» next to a «Nombre»; «Cédula estilista» next to a «Cliente» is of the stylist.
    const isKnown = !!archiveOtherPerson(this.columns[at]) || has(this.columns[at], WORKED_ON_IT);
    return this.tiers[at] === 'other' || (this.tiers[at] === 'aside' && !isKnown && !this.names.some((name) => archivePersonKind(this.columns[name]) !== null));
  }

  /** «Teléfono», «Correo»: filled in a row that says nobody else, they may be of the person. */
  private hasLooseContact(cells: readonly string[]): boolean {
    const isFilled = (at: number): boolean => (cells[at] ?? '').trim() !== '';
    if (this.names.some(isFilled) || this.codesOf(cells).length > 0) return false;
    return places(this.roles).some((at) => this.tiers[at] === null && this.roles[at] === '' && has(this.columns[at], CONTACT) && isFilled(at));
  }

  private says(text: string): boolean {
    return this.document.isIn(text) || this.document.written().includes(canonicalImportDocument(plain(text)) ?? '');
  }

  /** Cells with that figure, whatever it is there. */
  private where(cells: readonly string[], raw: Readonly<Record<string, unknown>>): number[] {
    const width = Math.max(cells.length, ...Object.keys(raw).map((at) => Number(at) + 1));
    return Array.from({ length: width }, (_, at) => at).filter((at) => textsOf(cells[at] ?? '', raw[at]).some((text) => this.says(text)));
  }

  private isAt(at: number, cells: readonly string[], raw: unknown): boolean {
    if (this.documents.includes(at) || this.documentsOfOthers.has(at) || this.unsure.has(at)) return true;
    const header = this.columns[at] ?? '';
    const isNumber = (text: string): boolean => ONLY_A_NUMBER.test(text) && !LABELLED.test(text);
    return textsOf(cells[at] ?? '', raw).some((text) => {
      if (!this.says(text)) return false;
      if (this.ambiguous.has(at)) return !isNumber(text) || cells.some((one) => KIND_OF_DOCUMENT.test(one));
      if ((ONLY_A_FIGURE.test(text) && has(header, NOT_A_DOCUMENT)) || (isNumber(text) && has(header, VOUCHER))) return false;
      return this.own.has(at) || this.tiers[at] === 'worker' || this.tiers[at] === 'supplier' || !(isNumber(text) && has(header, CODE) && this.tiers[at] === null);
    });
  }

  /** A note with the document and the whole name of the third party of the row: it is the same person. */
  private saysItsName(found: readonly number[], cells: readonly string[]): boolean {
    const name = importNameWords(this.nameOf(cells) ?? '');
    if (name.length < 2 || this.namesAnother(cells)) return false;
    return found.some((at) => has(this.columns[at] ?? '', NOTES) && name.every((word) => importNameWords(cells[at] ?? '').includes(word)));
  }
}

const places = (list: readonly unknown[]): number[] => list.map((_, at) => at);
/** «Laura», «LG»: letters and no figure nor email. */
const isWritten = (cell: string | undefined): cell is string => !!cell && lettersOf(cell).length > 0 && !/[\d@]/.test(cell);
const textsOf = (cell: string, raw: unknown): string[] => [cell, raw === undefined || raw === null ? '' : String(raw)].filter((text) => text !== '');
