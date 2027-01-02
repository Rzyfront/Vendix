import { createHmac } from 'node:crypto';
import { headerKey, titleKey } from '@common/ai-ingest/sheets/column-mapper';
import { NORMALIZER_DEFAULT_LOCALE, headerSemantic, inferColumnSemantics } from '../normalize';
import { positionalHeader } from '../normalize/layout-detection';
import type { ImportDateOrder } from '../normalize/normalize.types';
import { inferDateOrder, isDateText, isExcelSerialText, parseDateCell, parseNumberCell, parseRenderedNumber } from '../normalize/value-parsers';
import { computeNitDv } from '@common/utils/nit.util';
import { importArchivePayrollPermissions } from './import-archive-payroll';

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
 * What goes before the document of a person, without accents and in capitals:
 * the only list of them, for whoever searches, deletes or keeps a row. «PPT»
 * and «PEP» are not here: their number is another one.
 */
const DOCUMENT_WORDS = [
  'N\\.?I\\.?T\\.?',
  'C\\.?C\\.?',
  'C\\.?E\\.?',
  'T\\.?I\\.?',
  'RUT',
  'NUIP',
  'DNI',
  'PAS(?:APORTE)?',
  'CEDULA(?:\\s+(?:DE\\s+)?(?:CIUDADANIA|EXTRANJERIA))?',
  'TARJETA\\s+(?:DE\\s+)?(?:IDENTIDAD|EXTRANJERIA)',
  '(?:DOCUMENTO|NUMERO)(?:\\s+DE)?(?:\\s+(?:IDENTIDAD|IDENTIFICACION))?(?:\\s+TRIBUTARIA)?',
  'IDENTIFICACION(?:\\s+TRIBUTARIA)?',
];
const SAID_BEFORE = new RegExp(`^\\s*(?:(?:${DOCUMENT_WORDS.join('|')})[\\s.:#-]*)?(?:N[O°]?[\\s.:#]+|NRO[\\s.:#]*|#\\s*)?(?=[A-Z]*\\d)`);

/**
 * The same document however it is written: «900.123.456-7», «900123456-7»,
 * «NIT 900 123 456», «Cédula No. 52123456», «0900123456» and «9001234567», with its check digit
 * stuck, are one. `null` when it is not one.
 */
export function canonicalImportDocument(value: string): string | null {
  const text = value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toUpperCase()
    .replace(SAID_BEFORE, '')
    .trim();
  const withoutCheckDigit = /^\d[\d.,\s]{4,}\s*-\s*\d$/.test(text) ? text.replace(/\s*-\s*\d$/, '') : text;
  // A numeric cell may come as «900123456.0», or «1,012,345,678.00».
  const key = withoutCheckDigit.replace(/^(\d{1,3}(?:,\d{3})+)\.0+$|^(\d{1,3}(?:\.\d{3})+),0+$/, '$1$2').replace(/^(\d+)[.,]0+$/, '$1').replace(/[^A-Z0-9]/g, '');
  const figures = /^\d+$/.test(key) ? key.replace(/^0+/, '') : key;
  // Only the NIT of a company: no cédula has nine figures after an 8 or a 9 and its check digit.
  const canonical = /^[89]\d{9}$/.test(figures) && computeNitDv(figures.slice(0, 9)) === figures.slice(9) ? figures.slice(0, 9) : figures;
  return /\d/.test(canonical) && canonical.length >= 3 && canonical.length <= 32 ? canonical : null;
}

const storeKey = (secret: string, storeId: number): Buffer => createHmac('sha256', secret).update(`import-archive:v1:store:${storeId}`).digest();

/** `import_archive_entries.document_hmac` of a document in one store (hex, 64). Another store gives another one. */
export function importDocumentHmac(secret: string, storeId: number, value: string): string | null {
  const document = canonicalImportDocument(value);
  return document === null ? null : createHmac('sha256', storeKey(secret, storeId)).update(document).digest('hex');
}

/**
 * `import_archive_entries.document_hmac` of a number that may be the cédula of
 * somebody and so is not written in clear: «10234» under «Número», with nobody's
 * document in the row. It is marked, so it never is the one of a document: who
 * has that cédula did not buy it. `null`: it has no figure.
 */
export function importNumberHmac(secret: string, storeId: number, value: string): string | null {
  const key = numberKey(value);
  return key === null ? null : `n${createHmac('sha256', storeKey(secret, storeId)).update(`number:${key}`).digest('hex').slice(1)}`;
}

/** From here on a number may be a document, with its check digit or without it: whoever writes one is also looking for that person. */
export const MAY_BE_A_DOCUMENT = /^#?\s*\d[\d.,\s]{3,}\d(\s*-\s*\d)?$/;

/** «FV-0120», «fv 120» and «FV120» are one, and «10.234», «No. 10234» and «10234.0»; «FV-1-20» is not «FV-120». */
function numberKey(value: string): string | null {
  const written = withoutSigns(plainText(value).trim()).replace(/^(\d{1,3}(?:,\d{3})+|\d+)\.0+$|^(\d{1,3}(?:\.\d{3})+|\d+),0+$/, '$1$2');
  const text = /^\d{1,3}([.,\s]\d{3})+$/.test(written) ? written.replace(/\D/g, '') : written;
  return /\d/.test(text) ? (text.match(/\p{L}+|\d+/gu) ?? []).map((part) => part.replace(/^0+(?=\d)/, '')).join('-') : null;
}

// ─── Name of the third party ────────────────────────────────────────────────

/** Words of a name that are looked at: past them there is no name, but a text. */
const NAME_WORDS = 32;
/** Half of the HMAC (128 bits): in 300.000 rows it saves 40 MB and two words never meet. */
const NAME_HMAC_CHARS = 32;

/** «S.A.S.», «S. A.», «E.S.P.»: the letters of a kind of company are one word, however they are written. */
const COMPANY_LETTERS = ['sas', 'esp', 'eps', 'ips', 'ese', 'srl', 'sca', 'sa', 'eu', 'sc', 'sl'];
const COMPANY = new RegExp(`(?<![\\p{L}\\d])(${COMPANY_LETTERS.map((letters) => [...letters].join('[.\\s]*')).join('|')})(?![\\p{L}\\d])`, 'gu');
/** «52.123.456», «52 123 456»: a document split in thousands, not three words of a name. */
const DOCUMENT_IN_THOUSANDS = /(?<![\p{L}\d])\d{1,3}(([.,\s'_-]\d{3}){2,}|\.\d{3})(?!\d)/gu;

/**
 * The words of a name, without accents nor capitals nor order: «GÓMEZ, Laura»
 * is `gomez` and `laura`, «S.A.S.» is `sas`. A letter alone says nobody's
 * name (only «A & B» has nothing else), and a figure as long as a document is
 * not part of it. `ignored`: something of what was written is not looked at.
 */
export function readImportName(name: string): { words: string[]; ignored: boolean } {
  const text = plainText(name);
  const all = text
    .replace(DOCUMENT_IN_THOUSANDS, ' 00000 ')
    .replace(COMPANY, (letters) => ` ${letters.replace(/[.\s]/g, '')} `)
    .split(/[^\p{L}\d]+/u)
    .filter((word) => word !== '' && word !== 'y');
  const found = [...new Set(all.filter((word) => word.length > 1 && !/^\d{5,}$/.test(word)))];
  const letters = [...new Set(all.filter((word) => /^\p{L}$/u.test(word)))];
  const onlyLetters = letters.length > 1 && !/\d/.test(text) && found.every((word) => COMPANY_LETTERS.includes(word));
  const whole = onlyLetters ? [...letters, ...found] : found;
  const words = whole.slice(0, NAME_WORDS);
  return { words, ignored: words.length < new Set(all).size };
}

export const importNameWords = (name: string): string[] => readImportName(name).words;

/**
 * `import_archive_entries.name_hmacs`: one per word, with the key of the store
 * and a prefix no canonical document has, so a word never reads as a document.
 */
export function importNameHmacs(secret: string, storeId: number, words: readonly string[]): string[] {
  const key = storeKey(secret, storeId);
  return words.map((word) => createHmac('sha256', key).update(`name:${word}`).digest('hex').slice(0, NAME_HMAC_CHARS));
}

/**
 * The same number as {@link importNumberHmac}, in `name_hmacs`: for the rows
 * whose `document_hmac` already is the one of their third party («Documento»
 * 120 next to a «NIT»). The words of a name are hexadecimal, so none starts
 * with its mark.
 */
export const importNumberToken = (number_hmac: string): string => number_hmac.slice(0, NAME_HMAC_CHARS);
export const isImportNumberToken = (hmac: string): boolean => hmac.startsWith('n');

/**
 * A text as Postgres takes it: it refuses the null character in any column and
 * half an emoji in a `jsonb`. In S3 the cell stays as it came.
 */
export function archiveText(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\u0000|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '');
}

/**
 * Sheet and column names go to Postgres: a sheet called like a NIT, or a file
 * without a header whose first row took its place, would leave it in clear.
 * In doubt it is masked («12051998» may be a day or a cédula): the name as it
 * came is in S3, in the first object of the table.
 */
export function maskArchiveLabel(text: string): string {
  return archiveText(text)
    .replace(/(?<![\p{L}\d])\p{L}{1,3}[\s_\-\u2010-\u2015\u2212]?\d{5,}(?!\d)/gu, (run) => (/[\s_]/.test(run) && isDateLike(run.replace(/^\D+/, '')) ? run : MASK))
    .replace(/\d[\d.,/\s_\-\u2010-\u2015\u2212\u00b7\u2022\u2219\u22c5'\u2018\u2019\u00b4`]*\d/g, (run) => (run.replace(/\D/g, '').length < 6 || isDateLike(run.trim()) ? run : MASK));
}
const MASK = '••••';

/**
 * Names of the columns, for Postgres. When the first row of the data took the
 * place of the header ({@link isDataRow}) nothing of it is written, only
 * «Columna 1…N». A cell that is nothing but a document is no header either,
 * and what is next to it may be a name: only known headers stay.
 *
 * What decides who may open the archive is never masked: without «Salario»
 * next to «NIT 900123456» nobody would ask for the payroll permission.
 */
export function maskArchiveColumns(names: readonly string[], below: readonly (readonly string[])[] = []): string[] {
  const needed = needsPermission(names);
  if (isDataRow(names, below)) return needed ? onlyWhatIsNeeded(names, needed) : names.map(columnAt);
  const labels = names.map(maskArchiveLabel);
  if (!names.some((name, at) => labels[at] !== name && LIKE_A_PERSON.test(plainText(name).trim()))) return labels;
  return labels.reduce<string[]>((kept, label, at) => {
    if (!/\p{L}/u.test(label) || headerSemantic(label) !== null) return kept;
    const masked = kept.map((name, i) => (i === at ? MASK : name));
    return needsPermission(masked) === needed ? masked : kept;
  }, labels);
}
const columnAt = (_: unknown, at: number): string => `Columna ${at + 1}`;

/**
 * Whether these «headers» are the first row of the data. A known word alone
 * proves nothing: «Factura», «CC» or «Recibo de caja» are also what a row has
 * in its column of kinds. So a voucher is always data; an amount, or a word
 * that comes again right below, unless every word is a known header; and a
 * date, by what its column has below («31/01/2024» may head a column of sales).
 * An e-mail or an address is data too, and so is a code numbered like the ones
 * below it («C001» over «C002»), a kind over kinds («Contado» over «Crédito»),
 * or a name over names when no word of the row is of a header. In doubt it is data: the names as they came are in S3.
 */
function isDataRow(names: readonly string[], below: readonly (readonly string[])[]): boolean {
  const written = names
    .map((name, at) => ({ name: name.trim(), at, kind: valueKind(name) }))
    .filter(({ name, at }) => name !== '' && name !== positionalHeader(at));
  const all = written.filter(({ name }) => !/\d/.test(name));
  const known = all.filter(({ name }) => isKnownHeader(name));
  const everyKnown = all.length > 0 && known.length === all.length;
  const mostKnown = known.length > 0 && known.length * 2 >= all.length;
  const under = (at: number): string[] => below.map((row) => (row[at] ?? '').trim()).filter((value) => value !== '');
  // «Factura» over «Recibo» is a kind, not the name of the column of the numbers.
  const kinds = all.filter(({ name, at }) => isKind(name) && under(at).length > 0 && !under(at).some((value) => /\d/.test(value)));
  if (kinds.some(({ at }) => under(at).some(isKind))) return true;
  if (known.every((cell) => kinds.includes(cell)) && !all.some(({ name }) => startsAHeader(name)) && written.some(({ name, at }) => isNameOverNames(name, under(at)))) return true;
  return written.some(({ name, at, kind }) => {
    if (kind === 'voucher' || kind === 'contact') return true;
    if (kind === 'street') return !mostKnown;
    if (kind === 'amount') return !everyKnown;
    const values = under(at);
    if (kind === null) {
      if (!/\p{L}/u.test(name)) return false;
      return values.includes(name) ? !everyKnown : isCodeOfTheRows(name, values, mostKnown, known.length === 0);
    }
    const sameBelow = values.length > 0 && values.every((value) => valueKind(value) === kind);
    if (kind === 'month') return sameBelow && !everyKnown;
    return sameBelow || !(values.length ? mostKnown : everyKnown);
  });
}
const isKnownHeader = (name: string): boolean => headerSemantic(name) !== null || needsPermission([name]) !== '' || HEADER_WORDS.some((words) => has(name, words));

/** Words a column starts with that {@link isKnownHeader} does not know: with one of them the row is not taken for names. */
const HEADER_START =
  /^ (codigo|cod|nombre|referencia|ref|marca|categoria|subcategoria|grupo|subgrupo|linea|sublinea|familia|unidad|bodega|centro|detalle|concepto|observacion(es)?|tipo|clase|estado|forma|medio|metodo|numero|num|no|nro|id|lista|precio|costo|cantidad|existencias?|stock|modelo|serie|serial|lote|color|talla|pais|departamento|usuario|plan|canal|motivo|origen|destino) /;
/** The place alone names a column; «Zona Norte» and «Barrio Norte» are in a row. */
const PLACE_ALONE = /^ (zona|barrio|sector|region|sede|sucursal|vereda|corregimiento|ruta) $/;
const startsAHeader = (name: string): boolean => has(name, HEADER_START) || has(name, PLACE_ALONE);
/** «Laura Gómez», «Ana de la Cruz», «LAURA GÓMEZ», «laura gómez»: words written the way a name is. */
const WRITTEN_LIKE_NAMES = [/^\p{Ll}[\p{Ll}']+(\s+[\p{Ll}']+\.?){1,6}$/u, /^\p{Lu}[\p{Ll}']+(\s+(de|del|la|las|los|y))*(\s+\p{Lu}[\p{Ll}']+\.?){1,5}$/u, /^\p{Lu}{2,}(\s+\p{Lu}[\p{Lu}']*\.?){1,6}$/u];
function isNameOverNames(name: string, values: readonly string[]): boolean {
  const written = (like: RegExp, text: string): boolean => like.test(text.normalize('NFC'));
  // Half of them is enough: «Juan» or «CONSUMIDOR final» come among the others.
  return values.length > 0 && WRITTEN_LIKE_NAMES.some((like) => written(like, name) && values.filter((value) => written(like, value)).length * 2 >= values.length);
}
/** What a row has in its column of kinds: how it was paid, which document it is. */
const KIND =
  /^ (efectivo|(de )?contado|(a )?credito|tarjeta( (de )?(credito|debito))?|debito|transferencia( bancaria)?|consignacion|cheque|datafono|nequi|daviplata|pse|factura( de venta)?|recibo( de caja)?|nota (credito|debito)|remision|cotizacion|cuenta de cobro|cc|nit|ce|ti|pasaporte) $/;
const isKind = (name: string): boolean => has(name, KIND);

/** «C001», «CL-1», «12A»: letters and figures in one short word. */
const isCode = (text: string): boolean => /^[a-z\d]+([-_./#][a-z\d]+)*$/.test(text) && /[a-z]/.test(text) && /\d/.test(text) && text.replace(/[^a-z]/g, '').length <= 6;
/**
 * A code and not the name of a column: its letters come again below with other
 * figures («C001» over «C002», «Socio 12» over «Socio 13»), or the column has
 * codes. With nothing below, or zeros in front, only when no word of the row is
 * a known header: «Q1» may be one.
 */
function isCodeOfTheRows(name: string, values: readonly string[], mostKnown: boolean, noneKnown: boolean): boolean {
  const text = plainText(name).trim();
  if (!/\d/.test(text)) return false;
  const below = values.map((value) => plainText(value).trim());
  const lettersOf = (written: string) => written.replace(/[^a-z]+/g, ' ').trim();
  const sameLetters = below.some((value) => value !== text && /\d/.test(value) && lettersOf(value) === lettersOf(text));
  if (!isCode(text)) return sameLetters && !mostKnown;
  return sameLetters || (!mostKnown && below.some(isCode)) || (noneKnown && (!below.length || /^[a-z]+[-_./#]?0\d+$/.test(text)));
}

/** Out of a row of data, the words without which nobody would ask for the payroll permission. */
function onlyWhatIsNeeded(names: readonly string[], needed: string): string[] {
  const kept = [...names];
  const drop = (at: number, text: string): boolean => {
    const before = kept[at];
    kept[at] = text;
    if (needsPermission(kept) === needed) return true;
    kept[at] = before;
    return false;
  };
  names.forEach((name, at) => {
    if (drop(at, columnAt(name, at))) return;
    for (const word of name.split(/\s+/)) drop(at, kept[at].split(/\s+/).filter((other) => other !== word).join(' '));
  });
  return kept.map(maskArchiveLabel);
}
/** The permissions these headers ask for, as one text. */
const needsPermission = (headers: readonly string[]): string =>
  importArchivePayrollPermissions([{ target_key: null, deferred_kind: null, unsupported_kind: null, column_map: headers.map((header) => ({ header })) }])
    .sort()
    .join();
const EMAIL_OR_SITE = /[^\s@]@[^\s@]+\.[a-z]{2,}|^(https?:\/\/|www\.)\S/;
const STREET = '(calle|cll?|carrera|cra|kra|cr|kr|avenida|avda?|av|transversal|transv|tv|diagonal|diag|dg|circular|circunvalar|autopista|manzana|mz|kilometro|km)';
/** «Calle 10 # 5-20», «Cra 5 No. 12-30», «Av. 3N 25-10»: a street and the number of the door. */
const ADDRESS = new RegExp(`(^|[^a-z])${STREET}[.\\s]*\\d+\\s*[a-z]{0,4}(\\s+(bis|sur|norte|este|oeste))*[\\s,.]*(#|n[°o]?\\.?|num(ero)?|nro\\.?|-|casa|lote|lt)?[\\s.]*\\d+`);
/** «(601) 2345678», «+57 (300) 123-4567». */
const PHONE_WITH_AREA = /^(\+?\d{1,3}\s*)?\(\+?\d{1,4}\)\s*\d[\d\s.-]{4,}\d$/;
/** «Calle 5»: also what a column of streets could be called. */
const STREET_ALONE = new RegExp(`^${STREET}[.\\s]*\\d+\\s*[a-z]{0,2}(?![a-z])`);
/**
 * What a row has and a column is not called: the number of a voucher, an
 * amount or a figure, a date, how to reach somebody. «2024-02» and «2024» may
 * head a column.
 */
function valueKind(name: string): 'voucher' | 'contact' | 'street' | 'amount' | 'date' | 'month' | null {
  const text = plainText(name).trim();
  if (EMAIL_OR_SITE.test(text) || ADDRESS.test(text) || PHONE_WITH_AREA.test(text)) return 'contact';
  if (STREET_ALONE.test(text)) return 'street';
  if (VOUCHER.test(text) || VOUCHER_IN_PARTS.test(text)) return 'voucher';
  if (/^(19|20)\d{2}(\D?\d{2})?$/.test(text)) return 'month';
  if (isDateLike(text)) return 'date';
  return /^[^a-z\d]*\d[\d.,\s'%-]*([^a-z\d]*|cop|usd)$/.test(text) ? 'amount' : null;
}

/** The dashes, dots and apostrophes a spreadsheet writes by itself, as the keyboard has them. */
const plainMarks = (text: string): string =>
  text.replace(/[\u2010-\u2015\u2212]/g, '-').replace(/[\u00b7\u2022\u2219\u22c5]/g, '.').replace(/[\u2018\u2019\u00b4`]/g, "'");

const between = (n: number, from: number, to: number): boolean => n >= from && n <= to;
/** Written like a date: «2024-01-31», «31/01/2024», «202401», «2024-01», «2023-2024». Eight digits together may be a cédula. */
function isDateLike(written: string): boolean {
  const run = plainMarks(written);
  if (/^(19|20)\d{2}\s*[-_]\s*(19|20)\d{2}$/.test(run)) return true;
  const year = (text: string) => between(Number(text), 1990, 2099);
  const month = (text: string) => between(Number(text), 1, 12);
  const day = (text: string) => between(Number(text), 1, 31);
  const short = /^(\d{4})[-./ _]?(\d{2})$/.exec(run);
  if (short) return year(short[1]) && month(short[2]);
  const parts = /^(\d{1,4})([-./ _])(\d{1,2})\2(\d{1,4})$/.exec(run);
  if (!parts) return false;
  const [, a, , b, c] = parts;
  return month(b) && ((a.length === 4 && year(a) && day(c)) || (c.length === 4 && year(c) && day(a)));
}

// ─── Columns ────────────────────────────────────────────────────────────────

/** «Encab: Documento Número» (World Office): what is before the colon only says which part of the document it is. */
const ownHeader = (header: string): string => header.replace(/^\s*encab(ezado)?\s*[:.]\s*/i, '');
const words = (header: string): string => ` ${headerKey(ownHeader(header))} `;
const has = (header: string, pattern: RegExp): boolean => pattern.test(words(header));

/** Words that name the third party without a doubt; «documento» alone may be the one of an invoice. */
const IDENTITY =
  / (nit|cc|ce|cedula|identificacion|rut|pasaporte|dni|rfc|curp|lictradnum|id tercero|tarjeta (de )?identidad|numero (de )?identidad|documento (del? )?(cliente|tercero|proveedor|empleado|identidad)|(cliente|tercero|proveedor|empleado) documento|(nit|rut|cc|cedula|identificacion|doc|documento)(cliente|tercero|proveedor|empleado|cli|clte)) /;
/** `IDENTITY` words {@link headerSemantic} does not know. */
const OTHER_IDENTITY = / (dni|rfc|curp|lictradnum|tarjeta (de )?identidad|numero (de )?identidad|(nit|rut|cc|cedula|identificacion|doc|documento)(cliente|tercero|proveedor|empleado|cli|clte)) /;
/** «Id Cliente»: the document of the third party, or the number another system gives them. */
const PERSON_ID = / (id (del? )?(cliente|tercero|proveedor|empleado)|(cliente|tercero|proveedor|empleado) id|id(cliente|tercero|proveedor|empleado)) /;
const OTHER_PERSON = 'vendedor|asesor|cajero|mesero|conductor|responsable|usuario|representante|acudiente|contacto|codeudor|fiador|conyuge|autorizado';
/** The company that writes the document, and its branch: nobody's name. */
const INSTITUTION = 'empresa|compania|emisor|empleador|sucursal';
/** Somebody of the row that is not its third party: the seller, the company that writes it, who answers for a minor… */
const SOMEBODY_ELSE = new RegExp(` (${INSTITUTION}|${OTHER_PERSON}) `);
const SELLER = new RegExp(` (${OTHER_PERSON}) `);
const COMPANY_OF_THE_BOOKS = new RegExp(` (${INSTITUTION.replace('|sucursal', '')}) `);
/** The branch by its name, not «Responsable sucursal». */
const BRANCH = /^ ((nombre )?(de )?(la )?)?(sucursal|sede|punto de venta|tienda|almacen) $/;
/** «Sucursal», «Ciudad cliente», «Tipo de cliente»: where or of what kind, not who. «BOG» in «BOG-1000» says nobody's name. */
const NOT_WHO = / (sucursal|sede|ciudad|municipio|departamento|pais|zona|barrio|canal|tipo|clase|categoria|segmento|estado) /;
/** A header that names a person never holds the number of an invoice. */
const PERSON =
  / (clientes?|proveedor(es)?|terceros?|empleados?|titular(es)?|beneficiarios?|propietarios?|pagador(es)?|pacientes?|estudiantes?|alumnos?|huesped(es)?|socios?|personas?|comprador(es)?|deudor(es)?|acreedor(es)?|adquir(i)?entes?|receptor(es)?|inquilin[oa]s?|arrendatari[oa]s?|afiliad[oa]s?|suscriptor(es)?|trabajador(es)?|destinatari[oa]s?|senor(a|es|as)?|customers?|clients?) /;
/** «Cód. Cli», «Sr.»: only in a header. In a value it may be the prefix of an invoice. */
const PERSON_ABBREVIATED = / ((cli|clte)s?|srs?|sra|sres) /;
/** «Facturar a», «Bill to»: the customer, said without naming them. */
const BILLED_TO = /^ (facturar a|facturado a|vendido a|(bill|sold) to( name)?|billing name) $/;
/** «Recibido de», «Pagado a»: whoever paid or was paid. */
const PAID_BY = /^ (recibi de|recibido de|pagado a|pagar a) $/;
/** «CodCliente», «CardCode» (SAP Business One): the same in one word. */
const PERSON_IN_ONE_WORD = / ((id|cod|codigo|num|numero|doc|documento|nit|rut|cc|cedula|identificacion|nom|nombre)(cliente|proveedor|tercero|empleado|cli|clte)|(customer|client)(id|code|no|name)|cardcode|cardname) /;
/** A column that only says who somebody is. */
const NAME = /^ (nombres?|apellidos?|nombres? (y )?apellidos?|apellidos? (y )?nombres?|nombre completo|nombre fiscal|razon social) $/;
const COMMERCIAL =
  / (factura|facturas|fact|comprobante|recibo|pedido|orden|remision|consecutivo|cotizacion|tiquete|ticket|poliza|cheque|docnum|invoice|folio|nota (credito|debito)|documento (de )?(soporte|equivalente|interno|externo|contable|referencia)) /;
/** «Customer Invoice Number»: it names a person, and is the number of the invoice. */
const INVOICE_NUMBER = / (customer|client)s? invoice( (number|num|no|nro))? $/;
/** «Factura proveedor», «No. factura del proveedor»: it names the supplier, and is the number of the invoice they gave. */
const SUPPLIER_INVOICE = /^ ((numero|num|nro|no|n) (de )?(la )?)?factura (de |del )?proveedor( (numero|num|nro|no))? $/;
/** The number of a sale or a purchase, before the one of its order. */
const INVOICE_FIRST = / (factura|facturas|fact|invoice|docnum|tiquete|ticket|documento equivalente) /;
/** «Nota crédito», «No. nota»: the number of the note, before the invoice it is about. */
const NOTE = / nota (credito|debito) |^ ((numero|num|nro|no|n) (de )?(la )?)?nota $/;
/** A column about the document, not its number. */
const NOT_A_NUMBER = / (fecha|date|valor|total|subtotal|monto|importe|saldo|estado|tipo|clase|cliente|proveedor|nombre|descripcion|observacion|observaciones|concepto|iva|impuesto|vence|vencimiento|dias|cantidad|forma|medio) /;
/** «Documento externo»: whoever fills it in may put the invoice or the document of a person. */
const COMMERCIAL_DOCUMENT = / documento (de )?(externo|interno|referencia) /;
/** What already happened in the previous system: in these sheets a bare «Número» is the one of the document. */
const HISTORY_KINDS: ReadonlySet<string> = new Set(['historical_sales', 'purchases_history', 'payments_history', 'quotes', 'credit_notes']);
const NUMBER_ABBREVIATED = '(numero|num|nro|no|n)';
const MOVEMENT = '(venta|compra|pago|abono|transaccion|operacion|movimiento)';
/** «Número de venta», «No. venta», «Id compra», «Venta No.». */
const MOVEMENT_NUMBER = new RegExp(`^ ((${NUMBER_ABBREVIATED}|id|codigo|cod) (de |del |de la )?${MOVEMENT}|${MOVEMENT} (${NUMBER_ABBREVIATED}|id)) $`);
/** «Venta»: its number, when another column has what it was worth. */
const MOVEMENT_ALONE = /^ (venta|compra) $/;
/** «Número», «No.», «Nro», «#». */
const NUMBER_ALONE = new RegExp(`^ ${NUMBER_ABBREVIATED} $`);
/** «No. documento», of an invoice as much as of a person: only the document of its third party in another column tells them apart. */
const DOCUMENT_WORD = '(documento|document|doc|docto|dcto)';
const DOCUMENT_NUMBER = new RegExp(`^ (${NUMBER_ABBREVIATED} (de |del )?${DOCUMENT_WORD}|${DOCUMENT_WORD} (${NUMBER_ABBREVIATED}|number)) $`);
/** «Documento» too: its values tell whether it is the one of the sale or the one of who bought. */
const DOCUMENT_TITLE = new RegExp(`^ ((${NUMBER_ABBREVIATED} (de |del )?)?${DOCUMENT_WORD}|${DOCUMENT_WORD} (${NUMBER_ABBREVIATED}|number)) $`);
/**
 * Other titles of the number of a document in what another system sold,
 * bought or was paid, from the surest to the least. «Name» is the one of an
 * order of Shopify («#1001»). Only when the values are written like numbers.
 */
const OTHER_NUMBER_TITLES = [
  /^ name $/,
  new RegExp(`^ (order|receipt|transaction|sale|payment) (number|name|${NUMBER_ABBREVIATED}) $`),
  /^ (order|receipt|transaction|transaccion) $/,
  /^ ((order|receipt|transaction|sale|payment) (id|ref|reference)|id) $/,
];
/** The ones that, next to a product or a quantity, are of the product. */
const OTHER_CODE_TITLES = [/^ (referencia|ref|reference) $/, /^ (codigo|cod|code) $/];
const OF_A_PRODUCT = / (cantidad|cant|unidades|qty|quantity|items?|product) /;
/** «Tipo documento»: of the invoice («FV») or of the person («CC»); only its values tell. */
const DOCUMENT_KIND = / tipo (de )?(documento|identificacion|id) /;
/** «FV», «Factura de venta», «FV - Factura electrónica». «CE» and «RC» are also documents of a person: they prove nothing. */
const KIND_OF_VOUCHER = /^(fv|fe|fve|fev|fc|fac|fact|facturas?|nc|nd|pos|tiquete|ticket|remision|rm|notas?|ventas?|compras?|documento (soporte|equivalente))(?![a-z])/;
const KIND_OF_PERSON = /^(cc|c\.\s?c\.?|nit|n\.i\.t\.?|ti|t\.\s?i\.?|cedula|tarjeta|pasaporte|pa|pas|pep|ppt|rut|nuip|dni|registro civil|documento de identi|identificacion)(?![a-z])/;
/** «Prefijo» next to the number: «FV» and «120» are «FV-120». */
const PREFIX_COLUMN = / prefijos? |^ serie( (de )?(la )?(factura|venta|compra|documento|comprobante))? $|^ factura serie $/;
/** «Prefijo y número»: both in one column, the number whole. */
const PREFIX_AND_NUMBER_TITLE = / (numero|num|nro|no|n|consecutivo) /;
const isPrefixColumn = (header: string): boolean => has(header, PREFIX_COLUMN) && !has(header, PREFIX_AND_NUMBER_TITLE);
const PREFIX_VALUE = /^[a-z]{1,6}\d{0,3}$/i;
/** «Comprobante» next to «Consecutivo»: «FV-1» and «2034». */
const VOUCHER_COLUMN = /^ comprobante $/;
const CONSECUTIVE_COLUMN = /^ ((numero|num|nro|no|n) (de )?)?consecutivo( (de )?(la |el |del )?(factura|venta|compra|comprobante|documento))? $|^ (numero|num|nro|no|n) (de |del )?comprobante $/;
const SERIES_VALUE = /^[a-z]{1,6}-?\d{0,3}$/i;

/**
 * Where «Comprobante» only says the series and «Consecutivo» has the number.
 * `null`: there are not both columns, or each voucher is whole by itself
 * («FV-120», «FV-121» next to the count of the rows). One voucher that ends
 * in its own consecutive («FV-1» and «1») says nothing: most of them do.
 */
export function voucherSeries(headers: readonly string[], rows: readonly (readonly string[])[]): { series: number; number: number } | null {
  const series = headers.findIndex((h) => has(h, VOUCHER_COLUMN));
  const number = headers.findIndex((h) => has(h, CONSECUTIVE_COLUMN));
  if (series < 0 || number < 0) return null;
  const pairs = rows.map((cells) => [(cells[series] ?? '').trim(), (cells[number] ?? '').trim()]).filter(([a, b]) => a !== '' && b !== '');
  if (!pairs.length || pairs.some(([voucher, consecutive]) => !SERIES_VALUE.test(voucher) || !/^\d+$/.test(consecutive))) return null;
  const same = pairs.filter(([voucher, consecutive]) => (/\d+$/.exec(voucher)?.[0] ?? '') === consecutive).length;
  const counted = new Set(pairs.map(([voucher]) => voucher)).size > 1 && pairs.every(([, n], i) => Number(n) === Number(pairs[0][1]) + i);
  if (same * 2 > pairs.length || (same > 0 && counted)) return null;
  const different = new Set(pairs.map(([voucher]) => voucher.toUpperCase())).size;
  return pairs.length > 1 && different === pairs.length && pairs.every(([voucher]) => /\d/.test(voucher)) ? null : { series, number };
}

/**
 * Which date and which total of a table are the ones of the document, from the
 * surest to the least: the closed lists of {@link ImportArchiveIndexer}. Of two
 * columns that may be it, the first of its list is, in any order of the file;
 * one that is in no list is only taken when there is no other.
 */
const DATE_TITLES = [
  '',
  ...['emision', 'expedicion', 'elaboracion', 'facturacion', 'factura', 'venta', 'compra', 'documento', 'comprobante', 'nota', 'cotizacion', 'pago', 'abono', 'recaudo', 'consignacion', 'recibo', 'emitida', 'emitido', 'expedida', 'expedido', 'elaborada', 'elaborado', 'registro', 'generacion', 'movimiento', 'transaccion', 'operacion'],
].map((what) => new RegExp(`^(${what === '' ? '(fecha|date|fec|docdate|dia)( hora)?' : `((fecha|date|fec|fch|f|dia) )?(hora )?${what}( hora)?( (factura|venta|compra|documento|comprobante|recibo|nota))?`})$`));
const MONEY_WORD = '(valor|vr|vlr|monto|importe)';
const OF_A_DOCUMENT = '(factura|venta|compra|documento|comprobante|recibo|nota|cotizacion)';
const WITH_TAX = '((con|mas) (iva|impuestos?)|(iva|impuestos?) incluidos?)';
const TOTAL_TITLES = [
  // «Total COP» next to a «Total» in another currency.
  new RegExp(`^(${MONEY_WORD} )?total( ${OF_A_DOCUMENT})?( en)? (cop|pesos)$`),
  new RegExp(`^(${MONEY_WORD} )?(gran )?total( ${OF_A_DOCUMENT})? ${WITH_TAX}$`),
  new RegExp(`^(${MONEY_WORD} )?(gran )?total ${OF_A_DOCUMENT}$`),
  new RegExp(`^(${MONEY_WORD} )?(gran total|total (general|final|facturado)|doctotal)$`),
  new RegExp(`^(${MONEY_WORD} )?total$`),
  new RegExp(`^(${MONEY_WORD}|total|neto) (a )?pagar$`),
  new RegExp(`^(total neto|neto total|neto|${MONEY_WORD} neto|neto ${OF_A_DOCUMENT})$`),
  new RegExp(`^${MONEY_WORD} factura$`),
  new RegExp(`^${MONEY_WORD} ${OF_A_DOCUMENT}$`),
  /^(precio|importe) total$/,
  ...['valor', 'vr', 'vlr', 'importe', 'monto'].map((word) => new RegExp(`^${word}( en)?( (cop|pesos))?$`)),
];
/** What a payment was worth, in the same way. */
const PAID_TITLES = [
  new RegExp(`^(${MONEY_WORD}|total) (pagado|pago|recibido|recibo|recaudado|recaudo|abonado|abono|cobrado|consignado)( (cop|pesos))?$`),
  /^(pagado|recibido|recaudado|recaudo|abonado|abono|cobrado|consignado|pagos?|abonos)( (cop|pesos))?$/,
];
/** Of the two columns, the one whose title is first in the list; outside it, the shortest one. Never the one that comes first. */
const byTitle = (list: readonly RegExp[]) => (a: string, b: string): number => {
  const [x, y] = [titleKey(ownHeader(a)), titleKey(ownHeader(b))];
  const rank = (title: string): number => (list.findIndex((one) => one.test(title)) + list.length + 1) % (list.length + 1);
  return rank(x) - rank(y) || x.split(' ').length - y.split(' ').length || (x < y ? -1 : x > y ? 1 : 0);
};
/** Of two totals, the one that says better what the document is worth goes first. */
export const byTotalTitle = byTitle(TOTAL_TITLES);
const isListed = (list: readonly RegExp[], header: string): boolean => list.some((one) => one.test(titleKey(ownHeader(header))));

const DATE = / (fecha|date|fec|docdate) /;
const OTHER_DATE = / (vence|vencimiento|vto|due|nacimiento|cumpleanos|ingreso|retiro|corte|creacion|actualizacion|modificacion|ultima|ultimo|caducidad|pago) /;
/** «Emisión», «Elaboración», «F. factura»: the date of the document without the word. Only when its values are dates. */
const DATE_BY_ITS_NAME =
  /^ ((dia|f|fch) (de )?(la )?)?(emision|elaboracion|expedicion|facturacion|emitid[oa]|elaborad[oa]|expedid[oa]|registro|generacion)( (de )?(la |el |del )?(factura|venta|compra|documento|comprobante|recibo|nota))? $|^ (f|fch) (de )?(la )?(factura|venta|compra|documento|comprobante|recibo|nota) $|^ dia $/;
/** «Creación», «Fecha de creación»: the date of the document when no other column says it. */
const CREATED = / (creacion|cread[oa]) /;
const CREATED_BY_ITS_NAME = /^ (creacion|cread[oa]( (en|el))?|created( (at|on))?) $/;
/** «Fecha factura», before «Fecha entrega» wherever they come. */
const DATE_OF_DOCUMENT = / (emision|elaboracion|expedicion|facturacion|factura|venta|compra|documento|comprobante|recibo|cotizacion) /;
const DATE_ALONE = /^ (fecha|date|fec|docdate) $/;
const DATE_OF_NOTE = / (nota|devolucion) /;
const DATE_OF_PAYMENT = / (pago|abono|recaudo|recibo|consignacion) /;
/** When it has to be paid, never when it was. */
const DUE = / (vence|vencimiento|vto|due|limite|proxim[oa]|caducidad) /;
const CHANGED = / (actualizacion|modificacion|ultima|ultimo) /;
const TOTAL = / (total|neto|doctotal) /;
/** «Saldo», «Total pendiente»: what is owed, never what the document was worth. */
const OWED = / (saldos?|pendientes?|adeudad[oa]|deuda|cartera) /;
/** «Abono», «Valor pagado»: what was paid of it. */
const PAID = / (abonos?|abonad[oa]s?|pagos?|pagad[oa]s?|recaudos?|recaudad[oa]s?|recibid[oa]s?|cobrad[oa]s?|consignad[oa]s?) /;
/** «Abono», «Valor pagado», «Monto del abono», «Valor recibo»: what a payment was worth. */
const PAID_AMOUNT =
  /^ ((abono|abonado|pagado|recaudado|recaudo|recibido|cobrado|consignado)|(valor|vr|vlr|monto|importe) (del? )?(abono|abonado|pago|pagado|recaudo|recaudado|recibo|recibido|cobrado|consignado)|abono a (la )?(capital|cuenta|cartera|deuda|factura))( (cop|pesos))? $/;
const PAID_TOTAL = /^ total (del? )?(abono|abonos|abonado|pago|pagos|pagado|recaudo|recaudado|recibo|recibido|cobrado|consignado)( (cop|pesos))? $/;
/** «Pago»: next to a «Valor» it may be the number of the payment. */
const PAID_ALONE = /^ (pagos?|abonos) $/;
const AMOUNT_ALONE = /^ (valor|vr|vlr|monto|importe|neto|total)( (neto|total))?( (cop|pesos))? $/;
/** «Valor factura», «Total venta» in a list of payments: of the invoice, not of what was paid. */
const OF_THE_INVOICE = / (facturas?|facturado|ventas?|compras?) /;
const PART_OF_TOTAL = / (tax|sub|subtotal|iva|impuesto|impuestos|descuento|descuentos|retencion|retenciones|unidades|cantidad|items|costo unitario|dias) /;
/** What the document is worth, said whole: «Total», «Total venta», «Valor total factura», «Total con IVA». */
const DOCUMENT_TOTAL =
  /^ (((valor|vr|vlr|monto|importe) )?(gran )?total( (general|final))?( (de )?(la )?(venta|compra|factura|documento|comprobante|recibo|nota|cotizacion))?( (con|mas) (iva|impuestos?)| (iva|impuestos?) incluidos?)?( (cop|pesos))?|doctotal|total facturado|(valor|vr|vlr|neto) (de )?(la )?(factura|venta|compra)) $/;
/** «Costo total», «Total bruto», «Utilidad total»: they say «total», and are not what the document is worth. */
const NOT_THE_TOTAL = / (costos?|coste|bruto|bruta|base|utilidad|ganancia|margen) /;
const AMOUNT = / (valor|monto|importe|saldo|precio total|amount) /;
/** What the index itself takes for a header ({@link maskArchiveColumns}). */
const HEADER_WORDS = [COMMERCIAL, DATE, DATE_BY_ITS_NAME, TOTAL, AMOUNT, IDENTITY];
const NOT_AN_AMOUNT = / (unitario|unidad|iva|impuesto|descuento|fecha|minimo|maximo) /;

const VOUCHER_PREFIX = 'fv|fe|fve|fev|fc|fac|fact|factura|nc|nce|ncv|ncvs|nd|nde|ndv|ndvs|rm|rem|oc|op|ov|nv|ped|cot|tk|tq|pos|ds|dse|setp|sett';
/**
 * «FV-120», «OC 45»: under «Documento», only a known voucher prefix set apart
 * from its number proves that it is not a person. «AB 123456» may be a
 * passport, «RC 1012345678» a registro civil and «FV123456» a passport too.
 */
const VOUCHER = new RegExp(`^(${VOUCHER_PREFIX})(\\d{1,3}[-\\s]|\\s*[-\\s#/.]\\s*)\\d{1,10}$`, 'i');
/** «FEV1-123456», «F001-12345678»: a prefix with figures of its own is one prefix, not a second figure. «RC1 1012345678» is a document. */
const PREFIX_WITH_FIGURES = /(?<![a-z\d-])(?!(rc|te|id|doc|no)\d)[a-z]{1,4}\d{1,3}(?=[-\s]\d{1,10}$)/;
/** «FV-1-100234»: prefix, kind and number with nothing but a dash between them. */
const VOUCHER_IN_PARTS = new RegExp(`^(${VOUCHER_PREFIX})(-\\d+)+$`);
/** Between the name of a document and its figures: «No.», «N°», «Nro», «número», «#». */
const NUMBER_WORD = '[^a-z\\d]*((n\\.?o|nro|num|numero|n(?=[^a-z]))[^a-z\\d]*)?';
/**
 * The name of a document ends where its letters do, or in a «No.» stuck to it:
 * «CC52123456», «CCNo. 52123456», «CCN° 52123456». «CEN-000123», «TIQ-123456»
 * and «PAGO 100234» are the prefixes of an invoice.
 */
const LABEL_END = `((?![a-z])${NUMBER_WORD}|(n\\.?o|nro|num(ero)?|n[°.])(?![a-z])[^a-z\\d]*)`;
/** Letters of a passport or of a foreign document. */
const SERIES = '([a-z]{1,3}[^a-z\\d]*)?';
/** The figure of a document: together, or split in thousands. Not a year and a consecutive («RC-2024-000123») nor zeros in front («TE-000123»). */
const documentFigure = (digits: number, thousands: string): string => `(0*[1-9]\\d{${digits - 1},}|${thousands})(?!\\d)`;
/** «FV-1 NIT 900123456», «PPT No. 5212345», «900.123.456-7»: the number of a voucher with a document inside. */
const DOCUMENT_INSIDE = new RegExp(
  [
    `(^|[^a-z])(pasap[a-z]*${NUMBER_WORD}|((cc|ce|ti)?nit|rut|dni|rfc|nuip|ced(u[a-z]*)?|identificacion|n\\.i\\.t\\.?)${LABEL_END})${SERIES}\\d`,
    `(^|[^a-z])(c[.\\s]*c|c[.\\s]*e|t[.\\s]*i|p[.\\s]*p[.\\s]*ts?|p[.\\s]*e[.\\s]*p|p[.\\s]*a)${LABEL_END}${SERIES}\\d(\\D?\\d){5,}`,
    // «PAAB123456», «PAB123456», «PASAB123456»: a passport stuck to its name. «PAGO100234» is a payment.
    '(^|[^a-z])pa(?!go?s?\\d)([a-z]{1,3}|s[a-z]{3})\\d{6,}',
    '(^|[^a-z])pas[^a-z\\d]+[a-z]{1,3}\\d{6,}',
    // «PAS-000123» is the number of a voucher; seven figures, a passport.
    `(^|[^a-z])(pas|tin)${LABEL_END}${documentFigure(7, '\\d{1,3}([.,\\s_\'-]\\d{3}){2,3}')}`,
    // «CCo 52123456», «CEX 123456». «CCO-000123» and «CEX-000123» are the number of a voucher.
    `(^|[^a-z])(cco|cex)${LABEL_END}${documentFigure(6, '\\d{1,3}([.,\\s_\'-]\\d{3}){2,3}')}`,
    // «CCN 52123456»: the «No.» of a cédula cut short.
    '(^|[^a-z])ccn\\s*[1-9]\\d{6,}',
    `(^|[^a-z])(t[.\\s]*e|i[.\\s]*ds?|doc(umento)?s?([.\\s]*ids?)?)${LABEL_END}${documentFigure(6, '\\d{1,3}([.,\\s_\'-]\\d{3}){2,3}')}`,
    // Up to 7 figures it is a receipt; longer, a registro civil.
    `(^|[^a-z])r[.\\s]*c${LABEL_END}${documentFigure(8, '\\d{2,3}([.,\\s_\'-]\\d{3}){2}|\\d{1,3}([.,\\s_\'-]\\d{3}){3}')}`,
    // «52123456 C.C.»
    '\\d(\\D?\\d){5,}[^a-z\\d]*(c\\.?c|t\\.?i|p\\.?p\\.?t|p\\.?e\\.?p)(?![a-z])',
    '\\d{1,3}(\\.\\d{3}){2,3}',
    '\\d{9}\\s*-\\s*\\d(?!\\d)',
  ].join('|'),
);
/** Words that say, in the value itself, that its figures are of somebody: «Cliente 52123456», «Cédula de ciudadanía 52123456». */
const SOMEBODY = [PERSON, new RegExp(` (${OTHER_PERSON}|cedula|ciudadania|extranjeria|identidad|identificacion|pasaporte|nit|nuip) `)];
/** Nothing but figures, or like a passport; a letter alone after them says nothing. */
const LIKE_A_PERSON = /^[a-z]{0,3}[\s.:#_-]*\d[\d\s.,_-]*(\s[a-z])?$/;
/** «N° (52123456);» is 52123456. */
const withoutSigns = (text: string): string => text.replace(new RegExp(`^${NUMBER_WORD}`), '').replace(/[^a-z\d]+$/, '');
/** Words a voucher may carry next to its number. */
const VOUCHER_WORD =
  /^(facturas?|fact|ventas?|compras?|electronic[ao]|orden|pedido|remision|recibo|comprobante|nota|credito|debito|contado|documento|soporte|equivalente|externo|interno|referencia|cotizacion|tiquete|ticket|pos|punto|caja|egreso|ingreso|servicios?|devolucion|serie|prefijo|consecutivo|folio|anulad[ao]|no|nro|num|numero|del?|la|el|en)\.?$/;
/** The other ones, apart from the figures: in «52123456 Ana Pérez», a name. */
const otherWords = (text: string): number =>
  text.split(/[\s,;:()]+/).filter((word) => /^[a-z]{2,}\.?$/.test(word) && !VOUCHER_WORD.test(word)).length;
/** Words of a movement, that are nobody's name either. «Mesa» is a surname: «Laura Mesa 12». */
const AROUND_A_NAME = 'pagar|cobrar|cuentas|por|entre|bodegas|maquina|registradora|computador|mercancia|nacional|amortizacion|diferidos|terraza|remesa';
const MOVEMENT_WORD = new RegExp(`^(cuenta|cobro|consignacion|bancari[ao]|asiento|contable|letra|cambio|giro|cheque|pagare|planilla|parcial|web|gastos?|bancarios|seguridad|social|cierre|anual|mensual|apertura|provision|depreciacion|impuestos?|parafiscales|prestaciones|sociales|intereses|comision(es)?|arriendo|causacion|anticipos?|sales|order|invoice|credit|debit|memo|receipt|payment|shop|pagos?|abonos?|cuotas?|cartera|nomina|menor|mayor|inicial|entrada|salida|traslado|ajuste|transferencia|manual|domicilio|mostrador|sede|sucursal|bodega|local|${AROUND_A_NAME})$`);
/** The ones that go before a name as much as before a number: with a word nobody knows next to them, it is one («Cuenta por pagar Laura 12»). */
const MAY_BRING_A_NAME = new RegExp(`(?<![a-z])(${AROUND_A_NAME})(?![a-z])`);
/** Of two letters, and no name: «Cuenta por pagar al 12». «Li», «Jo» and «Wu» are. */
const JOINS_WORDS = /^(al|su|un|se|si)$/;
/** A table of the restaurant, not a surname. */
const TABLE_OUTSIDE = /^mesa(?= terraza(?![a-z]))/;
const PREFIX = new RegExp(`^(${VOUCHER_PREFIX})$`);
/**
 * «FV-120 - Laura Gómez», «Laura-Gómez-12»: two words that are not of a
 * voucher read as a name; also short ones after the number («FV-120-Ana-Ruiz»)
 * or written like a name («Ana.Ruiz.12»), one with an initial («Laura G. 12»)
 * the one next to a figure as long as a cédula ({@link mayBeTheirDocument})
 * and the one next to {@link MAY_BRING_A_NAME}, there also of two letters («Remesa Li 12»).
 * «BOG-MED-100» does not. `places`: the words of the branch or the company of
 * the row, nobody's name either («CALI-NORTE-1000»).
 */
function readsAsAName(number: string, places: ReadonlySet<string>): boolean {
  const text = plainText(number).trim().replace(TABLE_OUTSIDE, '');
  const strange = (word: string, from: number) =>
    word.length >= from && !VOUCHER_WORD.test(word) && !MOVEMENT_WORD.test(word) && !PREFIX.test(word) && !places.has(word);
  const count = (separator: RegExp, from: number) => text.split(separator).filter((part) => /^[a-z]+\.?$/.test(part) && strange(part.replace('.', ''), from)).length;
  if (count(/[\s,;:()"']+/, 2) > 1 || count(/[^a-z]+/, 4) > 1) return true;
  const loose = (from: number) => text.split(/[^a-z]+/).filter((word) => strange(word, from));
  if (MAY_BRING_A_NAME.test(text) && loose(2).some((word) => !JOINS_WORDS.test(word))) return true;
  const likeAName = new Set((number.normalize('NFC').match(/(?<!\p{L})\p{Lu}\p{Ll}{2,}(?!\p{L})/gu) ?? []).map(plainText));
  // Of two letters, only by itself: in «FA01-10000234» they are of the prefix.
  const short = (number.normalize('NFC').match(/(?<![\p{L}\d])\p{L}{2}(?![\p{L}\d])/gu) ?? []).filter((word) => strange(plainText(word), 2) && !JOINS_WORDS.test(plainText(word)));
  if (figuresOf(text).some((figure) => short.some((word) => mayBeOfAShortName(word, figure)))) return true;
  if (figuresOf(text).some((figure) => loose(3).some((word) => mayBeTheirDocument(word, figure, likeAName.has(word))))) return true;
  const some = (words: Iterable<string>) => [...words].filter((word) => strange(plainText(word), 3)).length;
  if (some(text.replace(/^\D*\d+/, '').match(/(?<![a-z\d])[a-z]+(?![a-z\d])/g) ?? []) > 1) return true;
  if (some(number.normalize('NFC').match(/(?<!\p{L})\p{Lu}\p{Ll}{2,}(?!\p{L})/gu) ?? []) > 1) return true;
  return some([/(?<![a-z\d])([a-z]{4,}) [a-z]\.(?![a-z])/.exec(text)?.[1], /^\d{7,}\W+([a-z]+)/.exec(text)?.[1]].filter((word): word is string => word !== undefined)) > 0;
}
/**
 * A word next to a figure as long as a cédula: «Laura 521234», «Ana 5212345»,
 * «ANA-52123456». «PEPA-123456», «CCF-1234567» and «TIQ-0001234» are a prefix
 * and its consecutive: short, impossible to say or with zeros in front.
 * `likeAName`: «Ana 521234», which no prefix is written like.
 */
function mayBeTheirDocument(word: string, figure: string, likeAName: boolean): boolean {
  if (!/^\d{6,10}$/.test(figure)) return false;
  if (figure.length > 7) return true;
  if (figure.length === 7 && word.length > 3) return true;
  return !figure.startsWith('0') && (figure.length === 7 ? /[aeiouy]/.test(word) : likeAName || word.length > 4);
}
/** «Li 52123456», «JO-5212345», «Li 521234». «AB 52123456» can be said by nobody, and zeros in front are of a consecutive. */
const mayBeOfAShortName = (word: string, figure: string): boolean =>
  /[aeiouy]/.test(plainText(word)) && /^[1-9]\d{5,9}$/.test(figure) && (figure.length > 6 || /^\p{Lu}\p{Ll}$/u.test(word));
/** «SOL-120», «EPM 123456»: one prefix and its number, which a company may take from its own name. */
const PREFIX_AND_NUMBER = /^[a-z]+[\d\s./#_-]*\d$/;
/** «Vendedor: Web», «Usuario: admin»: a channel or a job, nobody's name. */
const CHANNEL_WORD = /^(web|admin|administrador[a]?|caja|cajer[oa]|pos|online|virtual|ecommerce|tienda|sistemas?|vendedor[a]?)$/;
/** The letters of a kind of company, that no person has. */
const SURE_COMPANY = /^(sas|srl|ltda|limitada|cia)$/;
/** «S.A.», «E.S.P.» at the end and written like that: «Carlos Sa» may be a person. */
const COMPANY_AT_THE_END = /[\p{L}\d][^\p{L}\d]+(S\.?\s?A|E\.?\s?U|S\.?\s?C|S\.?\s?L|S\.?\s?C\.?\s?A|E\.?\s?S\.?\s?P|E\.?\s?S\.?\s?E|E\.?\s?P\.?\s?S|I\.?\s?P\.?\s?S|LLC|Inc|INC)[.\s]*$/u;
const isCompany = (name: string): boolean => importNameWords(name).some((word) => SURE_COMPANY.test(word)) || COMPANY_AT_THE_END.test(name);
/** The NIT of a company has nine figures and starts with 8 or 9 (ten, with its check digit); no cédula does. */
const COMPANY_NIT = /^[89]\d{8,9}$/;
/** The words of these names that are in the number: «FV-1 Gómez», «LAURA12». */
function sharesAWord(text: string, names: readonly string[], nobody?: RegExp): boolean {
  const runs: string[] = text.match(/[a-z]+/g) ?? [];
  return names
    .flatMap(importNameWords)
    .filter((word) => /^[a-z]{2,}$/.test(word) && !VOUCHER_WORD.test(word) && !PREFIX.test(word) && !nobody?.test(word))
    .some((word) => runs.some((run) => run === word || (word.length >= 4 && run.includes(word))));
}
/** With a first and a last name, as short as a cédula may be. */
const NAMED_FIGURE_LENGTH = 7;
/**
 * A second figure in the number of a voucher this long may be a document
 * («FV-1 - 52123456»). In «FV-1-100234» it is its consecutive: there, one more.
 */
const SECOND_FIGURE_LENGTH = 6;
/** Shorter than this it may be a code («CC» of a cost centre). */
const DOCUMENT_LENGTH = 5;
/** «52123456 - Laura Gómez», «NIT 900.123.456-7 Ferretería Sol»; «Laura Gómez (52123456)». Six figures or more: «12 - Laura» is a code. */
const DOCUMENT_BEFORE_NAME = /^((?:c\.?c|c\.?e|t\.?i|nit)?[\s.:]*\d(?:[.,]?\d){5,}(?:\s?-\s?\d(?!\d))?)[\s\-–—:|/,]+\p{L}{2}/iu;
const DOCUMENT_AFTER_NAME = /\p{L}{2}[.\s]*[\-–—:|/,(]+\s*((?:c\.?c|c\.?e|t\.?i|nit)?[\s.:]*\d(?:[.,]?\d){5,}(?:\s?-\s?\d)?)\)?$/iu;
/** The document written in the same cell as the name of the third party. */
const documentInName = (name: string): string | null => {
  const text = plainMarks(name).trim();
  return (DOCUMENT_BEFORE_NAME.exec(text) ?? DOCUMENT_AFTER_NAME.exec(text))?.[1].trim() ?? null;
};

/**
 * Which columns of a table hold a document: of its third party, or of somebody
 * else of the row («Cédula vendedor»), who is only in the index of the rows
 * that say nothing of the first one ({@link ImportArchiveIndexer}).
 */
export function archiveDocumentColumns(columns: readonly string[]): { party: number[]; others: number[] } {
  const documents = columns.flatMap((header, at) => (headerSemantic(header) === 'document' || has(header, OTHER_IDENTITY) || (has(header, PERSON_ID) && !has(header, COMMERCIAL)) ? [at] : []));
  return { party: documents.filter((at) => !has(columns[at], SOMEBODY_ELSE)), others: documents.filter((at) => has(columns[at], SOMEBODY_ELSE)) };
}

/** «Documento», «No. documento»: a long number there is only in the index as the one of a person, and is found all the same. */
export const mayHoldNumberAsDocument = (columns: readonly string[]): boolean =>
  columns.some((header) => DOCUMENT_TITLE.test(` ${headerKey(ownHeader(header).replace(/#/g, ' numero '))} `));

/**
 * The word that says a column is of somebody of the row who is not its third
 * party («Cédula vendedor», «Vendedor» → `vendedor`); `null` for the rest.
 */
export const archiveOtherPerson = (header: string): string | null => SOMEBODY_ELSE.exec(words(header))?.[1] ?? null;

/** Values looked at to know how a column writes its dates and figures. */
const SAMPLE_ROWS = 200;

export interface ArchiveRowIndex {
  /** `YYYY-MM-DD`. */
  entry_date: string | null;
  /** As its column has it: «120» when «FV» comes in another one. */
  document_number: string | null;
  /** «Prefijo», when it comes apart from the number. */
  document_prefix: string | null;
  /** Of the document of the third party or, without one, of the number that is not in clear ({@link importNumberHmac}). */
  document_hmac: string | null;
  /** One HMAC per word of the name of the third party, and the numbers of the row that are nowhere else ({@link importNumberToken}); `null` = neither. */
  name_hmacs: string[] | null;
  total: string | null;
}

/** Reads the four figures of the index in the rows of one table. */
export class ImportArchiveIndexer {
  private readonly date: { at: number; orders: DateOrders } | null;
  private readonly total: { at: number; rendered: boolean } | null;
  /** Columns that may hold a document, the ones of the third party first. */
  private readonly documents: number[];
  /** «Factura», «Comprobante»… */
  private readonly number: number | null;
  /** Its header says «documento»: figures alone do not prove that it is of an invoice. */
  private readonly doubtful: boolean;
  /** With the number under «No. documento», the columns that say who the third party is: without them in the row, it may be of that person. */
  private readonly identified: number[];
  /** «No. documento» of a sheet whose kinds or prefixes are of invoices: never the document of a person. */
  private readonly isInvoice: boolean;
  /** «Prefijo», apart from the number. */
  private readonly prefix: number | null;
  /** The prefix is in «Comprobante» ({@link voucherSeries}). */
  private readonly series: boolean;
  /** Columns that name somebody («Código cliente»): their figures are of that person. */
  private readonly people: number[];
  /** The ones of `people` that say who it is. «Empresa» and «Sucursal» do not. */
  private readonly named: number[];
  /** «Vendedor», «Usuario»: somebody, or a channel («Web»). */
  private readonly sellers: number[];
  /** Columns with the document of the third party and of nobody else. */
  private readonly documentsOfParty: number[];
  /** What already happened in the previous system ({@link HISTORY_KINDS}). */
  private readonly history: boolean;
  /** «Documento» with nobody's name: of an invoice only when its value says so. */
  private readonly ambiguous: number[];
  private readonly party: ImportArchiveParty;
  /** «Sucursal» and the company of the books: where the document is from. */
  private readonly places: number[];
  private readonly branch: number | null;

  constructor(
    columns: readonly string[],
    sample: readonly (readonly string[])[],
    /** Written by the spreadsheet reader, whose figures and dates are always in en-US. */
    rendered: boolean,
    private readonly owner: { secret: string; store_id: number },
    /** Type of data of the sheet (`import_archives.kind`). */
    kind?: string,
  ) {
    const headers = columns.map(archiveText);
    this.party = new ImportArchiveParty(headers);
    const valuesOf = (at: number): string[] =>
      sample.map((cells) => (cells[at] ?? '').trim()).filter((v) => v !== '').slice(0, SAMPLE_ROWS);
    const semantics = (at: number) =>
      inferColumnSemantics(headers[at], valuesOf(at), NORMALIZER_DEFAULT_LOCALE, undefined, rendered ? { textRendering: 'sheetjs' } : {});
    // A column is of one thing: the one already taken is not looked at again, and the surest ones go first.
    const taken = new Set<number>();
    const best = (order: (a: string, b: string) => number, ...tests: ((h: string, at: number) => boolean)[]): number | null => {
      for (const test of tests) {
        const found = headers.flatMap((h, i) => (!taken.has(i) && test(h, i) ? [i] : []));
        if (found.length) return found.sort((a, b) => order(headers[a], headers[b]) || a - b)[0];
      }
      return null;
    };
    const first = (...tests: ((h: string, at: number) => boolean)[]): number | null => best(() => 0, ...tests);
    const take = (at: number | null): number | null => {
      if (at !== null) taken.add(at);
      return at;
    };

    const prefixes = headers.flatMap((h, at) => (isPrefixColumn(h) ? [at] : []));
    prefixes.forEach(take);

    const ofPayment = kind === 'payments_history';
    const isOwnDate = (h: string) => has(h, DATE) && !has(h, OTHER_DATE);
    const isSomeDate = (h: string) => has(h, DATE) && !has(h, / (nacimiento|cumpleanos) /);
    const date = take(
      best(
        byTitle(DATE_TITLES),
        (h) => ofPayment && isSomeDate(h) && has(h, DATE_OF_PAYMENT) && !has(h, DUE) && !has(h, CHANGED),
        (h) => kind === 'credit_notes' && isOwnDate(h) && has(h, DATE_OF_NOTE),
        (h) => DATE_ALONE.test(words(h)),
        (h) => isOwnDate(h) && isListed(DATE_TITLES, h) && has(h, DATE_OF_DOCUMENT) && !(ofPayment && has(h, OF_THE_INVOICE)),
        (h) => isOwnDate(h) && has(h, DATE_OF_DOCUMENT) && !(ofPayment && has(h, OF_THE_INVOICE)),
        isOwnDate,
        (h, at) => has(h, DATE_BY_ITS_NAME) && mostlyDates(valuesOf(at)),
        (h, at) => (isSomeDate(h) && has(h, CREATED) && !has(h, DUE)) || (has(h, CREATED_BY_ITS_NAME) && mostlyDates(valuesOf(at))),
        (h) => isSomeDate(h) && !has(h, DUE) && !has(h, CHANGED),
        (h) => isSomeDate(h) && !has(h, DUE),
        isSomeDate,
      ),
    );
    this.date = date === null ? null : { at: date, orders: dateOrders(valuesOf(date), rendered) };

    const isWorth = (h: string) => !has(h, OWED) && !has(h, NOT_THE_TOTAL) && !(ofPayment && has(h, OF_THE_INVOICE));
    const isTotal = (h: string) => has(h, TOTAL) && !has(h, PART_OF_TOTAL) && !has(h, DATE) && isWorth(h);
    const isAmount = (h: string) => has(h, AMOUNT) && !has(h, NOT_AN_AMOUNT) && isWorth(h);
    const total = take(best(
      byTitle(ofPayment ? [...PAID_TITLES, ...TOTAL_TITLES] : TOTAL_TITLES),
      (h) => ofPayment && PAID_AMOUNT.test(words(h)),
      (h) => ofPayment && PAID_TOTAL.test(words(h)),
      (h) => ofPayment && AMOUNT_ALONE.test(words(h)),
      (h, at) => ofPayment && PAID_ALONE.test(words(h)) && mostlyAmounts(valuesOf(at)),
      (h) => DOCUMENT_TOTAL.test(words(h)) && isWorth(h),
      (h) => isListed(TOTAL_TITLES, h) && (isTotal(h) || isAmount(h)) && !has(h, PAID),
      (h) => isTotal(h) && !has(h, PAID),
      (h) => AMOUNT_ALONE.test(words(h)),
      (h) => isAmount(h) && !has(h, PAID),
      (h) => isTotal(h) || isAmount(h),
      // What a purchase cost is what it was worth.
      (h) => kind === 'purchases_history' && / (costo|coste) /.test(words(h)) && has(h, TOTAL) && !has(h, PART_OF_TOTAL),
    ));
    this.total = total === null ? null : { at: total, rendered: semantics(total).decimal_separator === '.' };

    const all = headers.map((_, at) => at);
    const named = all.filter((at) => headerSemantic(headers[at]) === 'document' || has(headers[at], OTHER_IDENTITY));
    const sure = named.filter((at) => has(headers[at], IDENTITY));
    const somebody = (at: number) => has(headers[at], SOMEBODY_ELSE);
    const isNumber = (h: string) => has(h, COMMERCIAL) && (has(h, INVOICE_NUMBER) || SUPPLIER_INVOICE.test(words(h)) || ![NOT_A_NUMBER, IDENTITY, PERSON, PERSON_ABBREVIATED, SOMEBODY_ELSE].some((words) => has(h, words)));
    // «No. documento» next to the NIT of the customer is the one of the invoice; alone, or with its «Tipo documento», of a person.
    const identified = sure.filter((at) => !somebody(at));
    const kindsOfDocument = all.filter((at) => has(headers[at], DOCUMENT_KIND));
    const saidKinds = kindsOfDocument.flatMap(valuesOf).map((value) => plainText(value).trim());
    const ofPerson = saidKinds.some((value) => KIND_OF_PERSON.test(value));
    // «Tipo documento» says «FV», or there is a «Prefijo»: no document of a person has any of them.
    const saysVoucher = !ofPerson && saidKinds.some((value) => KIND_OF_VOUCHER.test(value));
    const saysInvoice = saysVoucher || (!ofPerson && prefixes.some((at) => valuesOf(at).some((value) => PREFIX_VALUE.test(value))));
    const mayBeInvoice = saysInvoice || (identified.length > 0 && kindsOfDocument.length === 0);
    const numberOf = (h: string) => headerKey(ownHeader(h).replace(/#/g, ' numero '));
    const history = HISTORY_KINDS.has(kind ?? '');
    this.history = history;
    const isBare = (h: string) => NUMBER_ALONE.test(` ${numberOf(h)} `) || (has(h, PREFIX_COLUMN) && !isPrefixColumn(h));
    const series = voucherSeries(headers, sample);
    const commercial =
      kind === 'credit_notes'
        ? first((h) => NOTE.test(words(h)) && ![NOT_A_NUMBER, PERSON].some((other) => has(h, other)), (h) => isNumber(h) && !has(h, INVOICE_FIRST)) ?? (headers.some(isBare) ? null : first(isNumber))
        : kind === 'historical_sales' || kind === 'purchases_history'
          ? first((h) => isNumber(h) && has(h, INVOICE_FIRST), isNumber)
          : // «Recibo» is the payment; «Factura», what it pays.
            first((h) => ofPayment && isNumber(h) && has(h, / (recibos?|comprobante|egreso) /), isNumber);
    const ofMovement = commercial === null && history
      ? first((h) => MOVEMENT_NUMBER.test(` ${numberOf(h)} `), (h) => total !== null && MOVEMENT_ALONE.test(words(h)))
      : null;
    const bare = commercial === null && ofMovement === null && history ? first(isBare, (h) => mayBeInvoice && DOCUMENT_NUMBER.test(` ${numberOf(h)} `)) : null;
    // No title says it for sure: what the columns have does. Each row still decides what is shown.
    const isDocument = (h: string, at: number) => DOCUMENT_TITLE.test(` ${numberOf(h)} `) && !somebody(at);
    const mostly = (at: number, is: (value: string) => boolean): boolean => {
      const values = valuesOf(at);
      return values.length > 0 && values.filter(is).length * 2 >= values.length;
    };
    const ofProduct = (at: number) => headers.some((h, i) => i !== at && (has(h, THINGS) || has(h, OF_A_PRODUCT)));
    const guessed =
      history && commercial === null && ofMovement === null && bare === null
        ? first(
            (h, at) => isDocument(h, at) && !ofPerson && (identified.length > 0 || mostly(at, (value) => !mayBeOfSomebody(value))),
            ...OTHER_NUMBER_TITLES.map((title) => (h: string, at: number) => title.test(` ${numberOf(h)} `) && mostly(at, isLikeANumber)),
            ...OTHER_CODE_TITLES.map((title) => (h: string, at: number) => title.test(words(h)) && !ofProduct(at) && mostly(at, isLikeANumber)),
            isDocument,
          )
        : null;
    const found = commercial ?? ofMovement ?? bare ?? guessed;
    // «Comprobante» and «Consecutivo»: one is the number and the other its series, whichever comes first.
    const vouchers = [headers.findIndex((h) => has(h, VOUCHER_COLUMN)), headers.findIndex((h) => has(h, CONSECUTIVE_COLUMN))];
    const ofVoucher = found !== null && !vouchers.includes(-1) && vouchers.includes(found);
    this.series = ofVoucher && series !== null && prefixes.length === 0;
    this.number = ofVoucher ? (series?.number ?? vouchers[0]) : found;
    take(this.number);
    this.isInvoice = this.number !== null && this.number === bare && saysInvoice && DOCUMENT_NUMBER.test(` ${numberOf(headers[this.number])} `);
    this.identified = this.number !== null && named.includes(this.number) && !sure.includes(this.number) ? identified : [];
    this.prefix = !history || this.number === null ? null : this.series ? series!.series : prefixOf(headers, prefixes, headers[this.number]);
    // «Documento» may be of a person or of an invoice, also next to a NIT: each value decides.
    const maybe = named.filter((at) => !sure.includes(at) && !isNumber(headers[at]));
    this.ambiguous = maybe.filter((at) => !somebody(at) && !has(headers[at], PERSON));
    // An «Id Cliente» may be a code of the other system: any other document goes first.
    const ids = all.filter((at) => has(headers[at], PERSON_ID) && !named.includes(at) && !has(headers[at], COMMERCIAL));
    // «NIT proveedor» next to «NIT cliente»: the one of who the sheet is about, whichever comes first.
    const about = this.party.kind ?? (kind === 'purchases_history' ? 'supplier' : kind === 'historical_sales' || kind === 'credit_notes' ? 'customer' : null);
    const isAbout = (at: number): boolean => about !== null && kindOfPerson(headers[at]) === about;
    const documents = [...sure.filter(isAbout), ...sure.filter((at) => !isAbout(at)), ...maybe, ...ids];
    this.documents = [...documents.filter((at) => !somebody(at)), ...documents.filter(somebody)];
    // A bare «Número» may be the one of a cédula, unless another column has the document of the third party.
    this.doubtful = this.number !== null && (has(headers[this.number], COMMERCIAL_DOCUMENT) || this.number === guessed || (bare !== null && !(this.isInvoice && saysVoucher) && !sure.some((at) => !somebody(at))));
    this.people = all.filter(
      (at) =>
        at !== this.number &&
        ([PERSON, PERSON_ABBREVIATED, SOMEBODY_ELSE, PERSON_IN_ONE_WORD].some((words) => has(headers[at], words)) || NAME.test(words(headers[at])) || this.party.mayName(at)) &&
        ![DATE, TOTAL, AMOUNT].some((words) => has(headers[at], words)),
    );
    const ofAPerson = (at: number) => [PERSON, PERSON_ABBREVIATED, PERSON_IN_ONE_WORD].some((words) => has(headers[at], words));
    const who = this.people.filter((at) => !has(headers[at], NOT_WHO) && (ofAPerson(at) || !has(headers[at], COMPANY_OF_THE_BOOKS) || has(headers[at], SELLER)));
    this.sellers = who.filter((at) => has(headers[at], SELLER) && !ofAPerson(at));
    this.named = who.filter((at) => !this.sellers.includes(at));
    const nobody = (at: number) => !ofAPerson(at) && !has(headers[at], SELLER) && !named.includes(at);
    this.branch = all.find((at) => nobody(at) && BRANCH.test(words(headers[at]))) ?? null;
    this.places = all.filter((at) => at === this.branch || (nobody(at) && has(headers[at], COMPANY_OF_THE_BOOKS)));
    const kinds = new Set(headers.map(kindOfPerson).filter((kind) => kind !== null));
    const alone = kinds.size <= 1 && !headers.some((h) => has(h, COMPANY_OF_THE_BOOKS));
    this.documentsOfParty = documents.filter((at) => {
      if (somebody(at)) return false;
      const kind = kindOfPerson(headers[at]);
      return kind !== null && this.party.kind !== null ? kind === this.party.kind : alone;
    });
  }

  read(cells: readonly string[]): ArchiveRowIndex {
    const cell = (at: number): string => archiveText(cells[at] ?? '').trim();
    const ofInvoice = this.isInvoice || this.identified.some((at) => canonicalImportDocument(cell(at)) !== null);
    const documents = this.documents
      .filter((at) => !(ofInvoice && at === this.number))
      .map(cell)
      .filter((value) => !VOUCHER.test(value))
      .map((value) => ({ value, key: canonicalImportDocument(value) }))
      .filter((d): d is { value: string; key: string } => d.key !== null);
    const document = documents.find((d) => d.key.length >= DOCUMENT_LENGTH) ?? documents[0];
    const alone = this.number === null ? '' : cell(this.number);
    const prefix = this.prefix === null ? '' : cell(this.prefix);
    const prefixed = /^\d+$/.test(alone) && (this.series ? SERIES_VALUE : PREFIX_VALUE).test(prefix);
    const own = prefixed ? `${prefix}-${alone}` : alone;
    const number = [own, ...this.ambiguous.map(cell).filter((value) => VOUCHER.test(value))].find(
      (value) => value !== '',
    );
    const name = this.party.nameOf(cells);
    const nameWords = importNameWords(name ?? '');
    const people = this.people.map(cell);
    const isShown = number !== undefined && isCommercialNumber(number, documents, people, this.doubtful && !prefixed && number === own) && !this.namesSomebody(number, cells, name);
    const isApart = isShown && prefixed && number === own;
    // A number that stays out of the clear is found by itself, and the cell of the name only says the document of the rest.
    const documentOfParty = document?.value ?? (number !== undefined && !isShown ? null : documentInName(name ?? ''));
    const document_hmac = documentOfParty ? importDocumentHmac(this.owner.secret, this.owner.store_id, documentOfParty) : null;
    // A figure as long as a document is already found by the one of its person.
    const isFound = (value: string) => document_hmac !== null && value === documentOfParty && MAY_BE_A_DOCUMENT.test(value);
    const apart = [...(number !== undefined && !isShown ? [number] : []), ...(this.history ? this.ambiguous.map(cell).filter((value) => value !== number && value !== alone) : [])]
      .filter((value) => value.length <= 64 && !isFound(value))
      .flatMap((value) => importNumberHmac(this.owner.secret, this.owner.store_id, value) ?? []);
    const hidden = number !== undefined && !isShown && document_hmac === null ? (apart.shift() ?? null) : null;
    const hmacs = [...importNameHmacs(this.owner.secret, this.owner.store_id, nameWords), ...new Set(apart.map(importNumberToken))];
    return {
      entry_date: this.date ? dateOf(cell(this.date.at), this.date.orders) : null,
      // Apart, as the file has them: another sheet may say only «120», and FV-120 and POS-120 are two sales.
      document_number: isApart ? alone : isShown ? number : null,
      document_prefix: isApart ? prefix : null,
      // Nor lost: a number that stays out because it may be of a person is still found by who writes it whole.
      document_hmac: document_hmac ?? hidden,
      name_hmacs: hmacs.length ? hmacs : null,
      total: this.total ? totalOf(cell(this.total.at), this.total.rendered) : null,
    };
  }

  /** The words of the branch of the row and of the company that writes it, when it is one: a store may be called like its owner. */
  private placesOf(cell: (at: number) => string): ReadonlySet<string> {
    const said = this.places.map(cell).filter((name, i) => isCompany(name) || this.places[i] === this.branch);
    return new Set(said.flatMap(importNameWords));
  }

  /** Without a figure it is no number, and no name is written in clear in Postgres. */
  private namesSomebody(number: string, cells: readonly string[], party: string | null): boolean {
    const cell = (at: number): string => archiveText(cells[at] ?? '').trim();
    const text = plainText(number);
    if (!/\d/.test(text) || readsAsAName(number, this.placesOf(cell))) return true;
    if (sharesAWord(text, this.sellers.map(cell).filter((seller) => !isCompany(seller)), CHANNEL_WORD)) return true;
    const own = new Set(importNameWords(party ?? ''));
    const partyIsCompany = party !== null && (isCompany(party) || this.documentsOfParty.some((at) => COMPANY_NIT.test(canonicalImportDocument(cell(at)) ?? '')));
    // «SOL-120» of «Ferretería Sol», with the NIT of a company: its prefix, not the name of a person.
    const gavePrefix = (name: string) => isCompany(name) || (partyIsCompany && importNameWords(name).every((word) => own.has(word)));
    const names = [party ?? '', ...this.named.map(cell)];
    return sharesAWord(text, PREFIX_AND_NUMBER.test(text) ? names.filter((name) => !gavePrefix(name)) : names);
  }
}

/** Words of a header that say it is a name, or join the others. */
const NAME_WORD = /^(nombres?|apellidos?|completos?|completo|razon|social|primer|segundo|name|full|del?|la|el|los|las|y|e|o|u|s|as|es)$/;
/** «Nombre comercial cliente», «Nombre cliente 1», «Cliente final»: only next to the word of the person. */
const NAME_WORD_OF_SOMEBODY = /^(comercial|fiscal|final|externo|1)$/;
/** Like «Nombre», it may be the one of a product. */
const TRADE_NAME = /^ nombre comercial $/;
/** «Nombre» alone is the one of a product next to any of these. */
const THINGS = / (productos?|articulos?|servicios?|sku|referencia|barras|stock|existencias?|inventario|precio|marca|categoria) /;
const ONE_WORD_NAME = / ((nom|nombre)(cliente|proveedor|tercero|empleado|cli|clte)|(customer|client)name|cardname) /;
/** «Estado», «Estado de la factura», «DocStatus»: what the other system said of the document, not of its third party. */
const SOURCE_STATE = /^ (estado|estatus|status|situacion|docstatus)( (de )?(la |el |del )?(factura|venta|compra|pago|cartera|documento|comprobante|cotizacion|pedido|orden|recibo))? $/;
/** Whose document it is, when several people are in the row; who sells or works comes last. */
const CUSTOMER = / (clientes?|terceros?|customers?|clients?|(cli|clte)s?|adquir(i)?entes?|receptor(es)?|(nom|nombre)(cliente|tercero|cli|clte)|(customer|client)name|cardname) /;
const SUPPLIER = / (proveedor(es)?|acreedor(es)?|(nom|nombre)proveedor) /;
const WORKER = / (empleados?|trabajador(es)?|(nom|nombre)empleado) /;
/** «NitCliente» as «nit cliente». */
const apart = (header: string): string => header.replace(/^\s*(id|cod|codigo|num|numero|doc|documento|nit|rut|cc|cedula|identificacion|nom|nombre)(cliente|proveedor|tercero|empleado|cli|clte)\s*$/i, '$1 $2');
/** What a header says of whose it is; `null`: nothing. */
function kindOfPerson(header: string): 'customer' | 'supplier' | 'worker' | 'other' | null {
  const text = apart(header);
  if (has(text, CUSTOMER) || has(text, BILLED_TO)) return 'customer';
  if (has(text, SUPPLIER)) return 'supplier';
  if (has(text, WORKER)) return 'worker';
  return [PERSON, PERSON_ABBREVIATED, PAID_BY].some((person) => has(text, person)) ? 'other' : null;
}
/** «CardCode», «LicTradNum», «CustomerCode»: of the customer too, said in one word. */
const CUSTOMER_IN_ONE_WORD = / (cardcode|lictradnum|(customer|client)(id|code|no)) /;
/** Whose column it is, by what its header says (u6-14); `null`: it does not say. */
export const archivePersonKind = (header: string): ReturnType<typeof kindOfPerson> => (has(header, CUSTOMER_IN_ONE_WORD) ? 'customer' : kindOfPerson(header));
/** It says «nombre», not only «Cliente», where a code may come. */
const SAYS_NAME = / (nombres?|apellidos?|razon social|name|(nom|nombre)(cliente|proveedor|tercero|empleado|cli|clte)|(customer|client)name|cardname) /;
/** «CLI-1045», «CC 52.123.456»: the code or the document of somebody, not their name. */
const CODE = new RegExp(
  `^([a-z]{1,4}[-_#/.]+\\d[\\d.\\-]*|(n\\.?i\\.?t|c\\.?c|c\\.?e|t\\.?i|r\\.?c|p\\.?p\\.?t|p\\.?e\\.?p|rut|dni|rfc|nuip|pas(aporte)?|ced(ula)?( de (ciudadania|extranjeria))?|id|doc(umento)?|cli|clte|cod(igo)?|prov|ter)(?![a-z])${NUMBER_WORD}([a-z]{1,3}[\\s-]?)?\\d[\\d.,\\s_-]*)$`,
);
/** «Apellido» of «Nombre»: they are read together. */
const NAME_PART = / (nombres?|apellidos?) /;

/**
 * Which columns of a table name its third party and say the state the other
 * system gave the document (u6-37). The index and the list read the same ones:
 * what is found by its name is the name that is shown.
 *
 * Only a header that says nothing else counts («Cliente», «Nombre del
 * tercero», «Razón social»): «Ciudad cliente», «Vendedor» or the «Nombre» of
 * a product do not, and those rows are found by number, document, date and total.
 */
export class ImportArchiveParty {
  /** Columns of each name of the same person, the surest first: the row has the first one that says something. */
  private readonly names: number[][];
  private readonly state: number | null;
  /** Columns with the name of somebody, also of who is not the third party. */
  private readonly found: ReadonlySet<number>;
  /** «Apellido cliente», next to a «Cliente» that may already have it. */
  private readonly surnames: ReadonlySet<number>;
  /** Whose name it is, when a header says so. */
  readonly kind: ReturnType<typeof kindOfPerson>;

  constructor(columns: readonly string[]) {
    const all = columns.map((_, at) => at);
    const isName = (at: number): boolean =>
      !has(columns[at], SOMEBODY_ELSE) &&
      ([ONE_WORD_NAME, BILLED_TO, PAID_BY, TRADE_NAME].some((name) => has(columns[at], name)) ||
        ([PERSON, PERSON_ABBREVIATED].some((person) => has(columns[at], person))
          ? headerKey(ownHeader(columns[at])).split(' ').every((word) => NAME_WORD.test(word) || NAME_WORD_OF_SOMEBODY.test(word) || PERSON.test(` ${word} `) || PERSON_ABBREVIATED.test(` ${word} `))
          : NAME.test(words(columns[at])) || (has(columns[at], NAME_PART) && headerKey(ownHeader(columns[at])).split(' ').every((word) => NAME_WORD.test(word)))));
    const found = all.filter(isName);
    this.found = new Set(found);
    const ofSomebody = found.filter((at) => [PERSON, PERSON_ABBREVIATED, ONE_WORD_NAME, BILLED_TO, PAID_BY].some((person) => has(columns[at], person)));
    const loose = found.filter((at) => !ofSomebody.includes(at));
    const surname = loose.some((at) => has(columns[at], / apellidos? /));
    const things = columns.some((header) => has(header, THINGS));
    const identified = columns.some((header) => (has(header, IDENTITY) || has(header, OTHER_IDENTITY) || headerSemantic(header) === 'document') && !has(header, SOMEBODY_ELSE));
    // In doubt whose name it is, it is not looked at.
    const isTradeName = (at: number) => has(columns[at], TRADE_NAME);
    const sure = loose.filter((at) => (isTradeName(at) ? identified && !things : !/^ nombres? $/.test(words(columns[at])) || surname || (identified && !things)));
    // The legal name goes before the one of the sign.
    const own = [...sure.filter((at) => !isTradeName(at)), ...sure.filter(isTradeName)];
    const is = (kind: RegExp) => (at: number): boolean => has(columns[at], kind);
    const customers = ofSomebody.filter((at) => is(CUSTOMER)(at) || is(BILLED_TO)(at));
    const rest = ofSomebody.filter((at) => !customers.includes(at));
    const suppliers = rest.filter(is(SUPPLIER));
    const workers = rest.filter((at) => !suppliers.includes(at) && is(WORKER)(at));
    const others = rest.filter((at) => !suppliers.includes(at) && !workers.includes(at));
    const groups = (of: readonly number[]): number[][] => {
      const parts = inParts(of, columns);
      const named = (group: number[]) => group.some(is(SAYS_NAME));
      return [...parts.filter(named), ...parts.filter((group) => !named(group))];
    };
    this.surnames = new Set(found.filter((at) => has(columns[at], SURNAME)));
    // «Cliente» and a «Apellido» of nobody else are one name.
    const whole = customers.length > 0 && own.length > 0 && own.every((at) => this.surnames.has(at)) && !customers.some((at) => this.surnames.has(at));
    this.kind = customers.length ? 'customer' : others.length ? 'other' : own.length ? null : suppliers.length ? 'supplier' : workers.length ? 'worker' : null;
    // Nobody takes the place of an empty «Cliente»: whoever served them is not the customer.
    this.names =
      [
        whole ? groups([...customers, ...own]) : customers.length ? [...groups(customers), ...groups(own)] : [...groups(others), ...groups(own)],
        groups(suppliers),
        groups(workers),
      ].find((names) => names.length > 0) ?? [];
    const states = all.filter((at) => SOURCE_STATE.test(words(columns[at])));
    this.state = states[0] ?? null;
  }

  /** The name as it came; `null` when the row has none. */
  nameOf(cells: readonly string[]): string | null {
    for (const columns of this.names) {
      const parts = columns
        .map((at) => ({ value: archiveText(cells[at] ?? '').trim(), surname: this.surnames.has(at) }))
        // «C-1045» and «CC 52.123.456» are the code and the document of somebody, not their name.
        .filter(({ value }) => !CODE.test(plainText(value)) && importNameWords(value).some((word) => /^\p{L}+$/u.test(word)));
      const said = new Set(parts.filter((part) => !part.surname).flatMap((part) => importNameWords(part.value)));
      const name = parts
        .filter((part) => !part.surname || importNameWords(part.value).some((word) => !said.has(word)))
        .map((part) => part.value)
        .join(' ');
      if (name) return name;
    }
    return null;
  }

  /** The column names somebody, whoever it is. */
  mayName(at: number): boolean {
    return this.found.has(at);
  }

  stateOf(cells: readonly string[]): string | null {
    return this.state === null ? null : archiveText(cells[this.state] ?? '').trim() || null;
  }
}

/** «Apellidos», not «Nombres y apellidos». */
const SURNAME = /^(?!.* nombres? ).* apellidos? /;
/** «Nombres» and «Apellidos» are one name, and so are «Cliente» and «Apellido cliente»; any other column is one by itself. */
function inParts(columns: readonly number[], headers: readonly string[]): number[][] {
  const surnames = columns.filter((at) => has(headers[at], SURNAME));
  if (surnames.length === 0) return columns.map((at) => [at]);
  const said = columns.filter((at) => has(headers[at], / nombres? /) && !has(headers[at], / (apellidos?|completo) /));
  const names = said.length ? said : columns.filter((at) => !surnames.includes(at) && !has(headers[at], SAYS_NAME)).slice(0, 1);
  const parts = [...names, ...surnames];
  return [...columns.filter((at) => !parts.includes(at)).map((at) => [at]), parts.sort((a, b) => a - b)];
}

const plainText = (text: string): string => plainMarks(text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase());

/** Goes in clear to Postgres: in doubt it does not (the row is whole in S3). */
function isCommercialNumber(number: string, documents: readonly { value: string; key: string }[], people: readonly string[], doubtful: boolean): boolean {
  if (number.length > 64) return false;
  const text = plainText(number);
  if (DOCUMENT_INSIDE.test(text)) return false;
  const own = figuresOf(text.replace(PREFIX_WITH_FIGURES, ''));
  const mayBeOfAPerson = (figure: string) => figure.length >= DOCUMENT_LENGTH;
  if (own.some(mayBeOfAPerson) && SOMEBODY.some((words) => has(text.replace(/\d+/g, ' '), words))) return false;
  const second = SECOND_FIGURE_LENGTH + (VOUCHER_IN_PARTS.test(text) ? 1 : 0);
  if (own.length > 1 && own.some((figure) => figure.length >= second)) return false;
  if (own.some((figure) => figure.length >= NAMED_FIGURE_LENGTH) && otherWords(text) > 1) return false;
  if (doubtful && !VOUCHER.test(text) && !VOUCHER_IN_PARTS.test(text)) {
    if ((LIKE_A_PERSON.test(text) || LIKE_A_PERSON.test(withoutSigns(text))) && figuresApart(text).join('').length >= DOCUMENT_LENGTH) return false;
    if (own.some(mayBeOfAPerson) && otherWords(text) > 0) return false;
  }
  if ([...people, ...documents.map((d) => d.value)].flatMap(figuresOf).some((figure) => mayBeOfAPerson(figure) && own.includes(figure))) return false;
  // The same figure as the document of the row is the one of the person.
  const key = canonicalImportDocument(number);
  return key === null || !documents.some((d) => d.key.length >= DOCUMENT_LENGTH && key.includes(d.key));
}

/** «52123456», «AB123456», «CC 52123456»: as long as the document of a person. «120» and «FV-10234» are not. */
function mayBeOfSomebody(value: string): boolean {
  const text = plainText(value).trim();
  return !VOUCHER.test(text) && !VOUCHER_IN_PARTS.test(text) && (canonicalImportDocument(value)?.length ?? 0) >= DOCUMENT_LENGTH;
}

/** «#1001», «R-45», «Orden 120»: with figures and nobody's name. */
const isLikeANumber = (value: string): boolean => /\d/.test(value) && value.length <= 64 && otherWords(plainText(value)) === 0;

/** The figures of a text without what splits their thousands nor the zeros on the left: «FV-1 - 52.123.456» has 1 and 52123456. */
function figuresApart(written: string): string[] {
  const together = plainMarks(written).replace(/(\d)[.,\s_'](?=\d{3}(?!\d))/g, '$1');
  return (together.match(/\d+/g) ?? []).map((figure) => figure.replace(/^0+(?=\d)/, ''));
}

/** And also as one the ones that dashes split in thousands: «52-123-456» is 52123456 too, «FV-2024-100» is not 2024100. */
function figuresOf(written: string): string[] {
  const inThousands = plainMarks(written).match(/(?<!\d)[1-9]\d{0,2}(\s?-\s?\d{3}){2,}(?!\d)/g) ?? [];
  return [...figuresApart(written), ...inThousands.map((figure) => figure.replace(/\D/g, ''))];
}

/** «Prefijo nota» goes with «Número nota», not with the invoice it is about; then the one that says nothing else. */
function prefixOf(headers: readonly string[], prefixes: readonly number[], number: string): number | null {
  const noun = (header: string): string | null => / (nota|factura|venta|compra|comprobante|documento) /.exec(words(header))?.[1] ?? null;
  const own = noun(number);
  const fits = (at: number) => noun(headers[at]) === null || own === null || (noun(headers[at]) === 'nota') === (own === 'nota');
  return prefixes.find((at) => own !== null && noun(headers[at]) === own) ?? prefixes.find((at) => noun(headers[at]) === null) ?? prefixes.find(fits) ?? null;
}

/**
 * How a cell writes its date. A spreadsheet mixes date cells, which its reader
 * always renders «3/5/26» (month first, without zeros), with dates somebody
 * typed («05/03/2026»): each shape has its own order, never one for the column.
 */
type DateShape = 'cell' | 'short' | 'long';
type DateOrders = Readonly<Record<DateShape, ImportDateOrder>> & { readonly rendered: boolean };
/** «Viernes, 15 de marzo de 2024  10:35» → «15 de marzo de 2024»; «marzo 15 de 2024» → «15 marzo 2024»; «20240315» → «2024-03-15». */
const dayOf = (text: string): string =>
  text
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/,?[ T]\d{1,2}:\d{2}.*$/, '')
    .replace(/^(lunes|martes|mi[eé]rcoles|jueves|viernes|s[aá]bado|domingo)\b,? /i, '')
    .replace(/^(\p{L}{3,})\.? (\d{1,2})(?:,| del?)? (\d{4})$/iu, '$2 $1 $3')
    .replace(/ del (?=\d{4}$)/i, ' de ')
    .replace(/^((?:19|20)\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/, '$1-$2-$3');
function dateShape(day: string, rendered: boolean): DateShape {
  if (!rendered || !/^\d{1,2}[-/.]\d{1,2}[-/.]\d{2}$/.test(day)) return 'long';
  return /^[1-9]\d?\/[1-9]\d?\/\d{2}$/.test(day) ? 'cell' : 'short';
}
function dateOrders(values: readonly string[], rendered: boolean): DateOrders {
  const days = values.map(dayOf);
  const of = (shape: DateShape) => days.filter((day) => dateShape(day, rendered) === shape);
  const order = (shape: DateShape) => inferDateOrder(of(shape), shape === 'long' ? NORMALIZER_DEFAULT_LOCALE : 'en-US').order;
  // One date cell with its day past the 12th tells how all of them are written.
  const cell = of('cell').some((day) => Number(day.split('/')[1]) > 12) ? 'mdy' : order('cell');
  return { cell, short: order('short'), long: order('long'), rendered };
}
/** Half of what the column says are dates. */
const mostlyDates = (values: readonly string[]): boolean =>
  values.length > 0 && values.filter((value) => isDateText(dayOf(value)) || isExcelSerialText(value)).length * 2 >= values.length;

function dateOf(text: string, orders: DateOrders): string | null {
  // «2024-01-31 10:35», «31/01/2024 10:35 a. m.»
  const day = dayOf(text);
  const order = orders[dateShape(day, orders.rendered)];
  // «20/03/2026» has no other reading, whatever the rest of the column does.
  const iso = parseDateCell(day, order, true) ?? parseDateCell(day, order === 'mdy' ? 'dmy' : 'mdy', true);
  return iso !== null && iso >= '1900-01-01' && iso < '2200-01-01' ? iso : null;
}

/** Half of what the column says are figures. */
const mostlyAmounts = (values: readonly string[]): boolean => values.filter((value) => totalOf(value, false) !== null).length * 2 >= values.length;

function totalOf(written: string, rendered: boolean): string | null {
  // «$ -5.000» and «5.000-» are «-5.000».
  const text = written.trim().replace(/^(us\$|cop|usd|eur|€|\$)\s*-\s*/i, '-').replace(/^(?![-(])(.*\d)\s*-$/, '-$1');
  const value = (rendered ? parseRenderedNumber(text) : null) ?? parseNumberCell(text);
  // DECIMAL(20,4)
  return value !== null && Number.isFinite(value) && Math.abs(value) < 1e15 ? value.toFixed(4) : null;
}
