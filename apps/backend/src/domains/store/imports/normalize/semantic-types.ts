/**
 * Semantic type of each column (§3.1 etapa 3 → §3.4 rule 3). The header gives
 * a candidate by synonyms; the sampled values confirm it, correct it
 * («Contacto» with e-mails is `email`) or decide alone when the header says
 * nothing. In doubt between personal and not, the personal reading wins
 * (§3.4 rule 8: masking too much only lowers the classifier's precision).
 */
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type {
  ImportDateOrder,
  ImportDocumentKind,
  ImportSemanticType,
  NormalizeDeclaredColumn,
  NormalizeTextRendering,
} from './normalize.types';
import { IMPORT_PERSONAL_SEMANTIC_TYPES } from './normalize.types';
import {
  currencyOf,
  hasCurrencySymbol,
  hasTwoDigitYear,
  headerUnit,
  inferDateOrder,
  isCompanyText,
  isDateText,
  isDocumentText,
  isEmailText,
  isExcelSerialText,
  isNationalPhone,
  isNitWithDv,
  isNumericText,
  isPersonNameText,
  parseBooleanCell,
  parseNumberCell,
  parsePhoneCell,
  parseQuantityCell,
  parseRenderedNumber,
  separatorUse,
  unitOf,
  zeroLedSeparator,
} from './value-parsers';

/**
 * Header synonyms by semantic type, in priority order (the first type with a
 * whole-word match wins): «código de barras» is `barcode` before `sku`,
 * «nombre del producto» is `product_name` before a person.
 */
const HEADER_SYNONYMS: readonly [ImportSemanticType, readonly string[]][] = [
  // The type of a document («CC», «NIT»), not its number: not personal.
  [
    'text',
    [
      'tipo documento',
      'tipo de documento',
      'tipo doc',
      'tipo identificacion',
      'tipo de identificacion',
    ],
  ],
  ['email', ['email', 'e mail', 'correo', 'correo electronico', 'mail']],
  [
    'barcode',
    ['codigo de barras', 'cod barras', 'ean', 'upc', 'gtin', 'barcode'],
  ],
  [
    'account_code',
    ['cuenta', 'codigo cuenta', 'cuenta contable', 'puc', 'cod cuenta'],
  ],
  [
    'document',
    [
      'nit',
      'cc',
      'cedula',
      'documento',
      'identificacion',
      'num documento',
      'numero de documento',
      'numero documento',
      'no documento',
      'id tercero',
      'numero de identificacion',
      'doc',
      'rut',
      'ce',
      'pasaporte',
      'nit cc',
    ],
  ],
  [
    'phone',
    [
      'telefono',
      'tel',
      'celular',
      'movil',
      'whatsapp',
      'telefonos',
      'cel',
      'fijo',
    ],
  ],
  ['address', ['direccion', 'domicilio', 'dir']],
  [
    'person_name',
    ['nombres y apellidos', 'nombre y apellido', 'apellidos y nombres'],
  ],
  ['first_name', ['primer nombre', 'segundo nombre', 'nombres']],
  [
    'last_name',
    ['apellido', 'apellidos', 'primer apellido', 'segundo apellido'],
  ],
  [
    'product_name',
    [
      'producto',
      'nombre del producto',
      'nombre producto',
      'articulo',
      'descripcion',
      'servicio',
      'plato',
      'item',
      'insumo',
    ],
  ],
  ['company_name', ['razon social', 'empresa', 'proveedor', 'compania']],
  [
    'person_name',
    [
      'nombre completo',
      'nombre cliente',
      'nombre del cliente',
      'cliente',
      'contacto',
      'empleado',
      'vendedor',
      'tercero',
      'nombre del tercero',
      'nombre tercero',
      'responsable',
      'beneficiario',
      'titular',
      'socio',
      'asesor',
      'cajero',
    ],
  ],
  ['city', ['ciudad', 'municipio', 'localidad']],
  [
    'date',
    [
      'fecha',
      'vence',
      'vencimiento',
      'nacimiento',
      'fecha de nacimiento',
      'periodo',
    ],
  ],
  [
    'percent',
    ['porcentaje', 'iva', 'tarifa', 'descuento', 'impuesto', 'margen'],
  ],
  [
    'money',
    [
      'precio',
      'costo',
      'valor',
      'total',
      'subtotal',
      'saldo',
      'debito',
      'credito',
      'monto',
      'importe',
      'debe',
      'haber',
      'precio venta',
      'precio de venta',
      'valor unitario',
      'pago',
      'abono',
      'cartera',
      'neto',
      'bruto',
    ],
  ],
  ['unit', ['unidad de medida', 'unidad', 'um', 'medida', 'presentacion']],
  [
    'quantity',
    [
      'cantidad',
      'stock',
      'existencia',
      'existencias',
      'inventario',
      'unidades',
      'qty',
      'peso',
      'volumen',
      'cant',
    ],
  ],
  [
    'sku',
    [
      'sku',
      'codigo',
      'referencia',
      'ref',
      'cod',
      'codigo producto',
      'codigo interno',
      'plu',
    ],
  ],
  [
    'category',
    ['categoria', 'subcategoria', 'linea', 'grupo', 'familia', 'departamento'],
  ],
  ['brand', ['marca', 'fabricante']],
  ['color', ['color', 'colores']],
  ['size', ['talla', 'tallas', 'size', 'tamano']],
];

/**
 * Semantic candidate of a header, or `null` when it says nothing. Among the
 * whole-word synonym matches, the one that starts first wins («Código
 * proveedor» is a code, «Teléfono contacto» a phone), then the longer one
 * («código de barras» over «código»), then the list order.
 */
export function headerSemantic(header: string): ImportSemanticType | null {
  const key = headerKey(header);
  if (!key) return null;
  if (/%/.test(header)) return 'percent';
  const padded = ` ${key} `;
  let best: {
    semantic: ImportSemanticType;
    synonym: string;
    at: number;
  } | null = null;
  let document = false;
  for (const [semantic, synonyms] of HEADER_SYNONYMS) {
    for (const synonym of synonyms) {
      const at = padded.indexOf(` ${synonym} `);
      if (at === -1) continue;
      if (semantic === 'document') document = true;
      if (
        !best ||
        at < best.at ||
        (at === best.at && synonym.length > best.synonym.length)
      ) {
        best = { semantic, synonym, at };
      }
    }
  }
  // «Cliente NIT», «Proveedor CC»: the entity word only says whose document.
  if (best && document && ENTITY_WORDS.has(best.synonym)) return 'document';
  return best?.semantic ?? null;
}

/**
 * Bare entity words of the person/company synonyms: next to a document word
 * they name the owner of that document, not a name column.
 */
const ENTITY_WORDS: ReadonlySet<string> = new Set([
  'cliente',
  'contacto',
  'empleado',
  'vendedor',
  'tercero',
  'responsable',
  'beneficiario',
  'titular',
  'socio',
  'asesor',
  'cajero',
  'proveedor',
  'empresa',
  'compania',
]);

/** «Código cliente», «Cód. tercero»: a code that names a third party. */
function namesThirdParty(header: string): boolean {
  const words = headerKey(header).split(' ');
  return words.some((w) => ENTITY_WORDS.has(w));
}

/** Identity number without a prefix: 6-11 digits, dots allowed, or NIT + DV. */
function isBareIdentityText(text: string): boolean {
  return /^\d{6,11}$/.test(text.replace(/\./g, '')) || isNitWithDv(text);
}

/** Document kind a header names. */
function headerDocumentKind(header: string): ImportDocumentKind | null {
  const key = ` ${headerKey(header)} `;
  const nit = key.includes(' nit ');
  const cc = / (cc|cedula|ti) /.test(key) && !key.includes(' extranjeria ');
  if (nit && cc) return 'mixed';
  if (nit) return 'nit';
  if (key.includes(' extranjeria ') || key.includes(' ce ')) return 'ce';
  if (key.includes(' pasaporte ')) return 'passport';
  if (cc) return 'cc';
  return null;
}

export interface ColumnSemantics {
  semantic: ImportSemanticType;
  personal: boolean;
  confidence: number;
  document_kind?: ImportDocumentKind;
  date_order?: ImportDateOrder;
  date_ambiguous?: boolean;
  decimal_ambiguous?: boolean;
  decimal_contradicts?: true;
  percent_scale_mixed?: boolean;
  decimal_separator?: '.' | ',';
  currency?: string;
  unit?: string;
  embedded_unit?: true;
  compound_separator?: string;
}

export interface ColumnSemanticsOptions {
  /** How the extractor rendered the text (`sheetjs`: en-US figures and dates). */
  textRendering?: NormalizeTextRendering;
  /** Type declared by a source-system profile: no inference (D19). */
  declared?: NormalizeDeclaredColumn;
  /** Values that were text in the source: only they can be written two ways. Default: `written`. */
  typed?: readonly string[];
}

const NUMERIC_TYPES = new Set<ImportSemanticType>([
  'money',
  'percent',
  'quantity',
  'number',
  'integer',
]);
/** Text columns that can carry a unit or two fields in one cell. */
const TEXT_FORMAT_TYPES = new Set<ImportSemanticType>([
  'product_name',
  'category',
  'brand',
  'text',
]);
/** Literal `split` separators of the closed domain (§7.6) worth flagging. */
const COMPOUND_SEPARATORS = [';', '|', ' talla ', ' color ', ' - ', ' / '];
const FORMAT_CHECK_MAX_CHARS = 120;

/** «Arroz Diana 500 g», «Aceite 900 ml»: text ending in a figure and unit. */
function hasEmbeddedUnit(text: string): boolean {
  if (text.length > FORMAT_CHECK_MAX_CHARS) return false;
  const match = /\s(\d+(?:[.,]\d+)?)\s?([a-zA-Z.]{1,12})$/.exec(text);
  return (
    !!match &&
    /[a-zA-ZñÑáéíóúÁÉÍÓÚ]{2}/.test(text.slice(0, match.index)) &&
    unitOf(match[2]) !== null
  );
}

/** The separator most cells use to join two fields, if any (≥ 60 %). */
function compoundSeparator(values: readonly string[]): string | null {
  if (!values.length) return null;
  for (const separator of COMPOUND_SEPARATORS) {
    const joined = ratio(values, (v) => {
      if (v.length > FORMAT_CHECK_MAX_CHARS) return false;
      const at = v.toLowerCase().indexOf(separator);
      return at > 0 && at + separator.length < v.length;
    });
    if (joined >= 0.6) return separator;
  }
  return null;
}

/** Voucher reference («FV-1», «NC 003», «RC-12»): letters, separator, number. */
function isVoucherText(text: string): boolean {
  return /^[a-z]{1,4}\s*[-\s]\s*\d{1,10}$/i.test(text);
}

function ratio(
  values: readonly string[],
  test: (v: string) => boolean,
): number {
  if (!values.length) return 0;
  let n = 0;
  for (const v of values) if (test(v)) n++;
  return n / values.length;
}

function round(value: number): number {
  return Math.round(value * 100) / 100;
}

function dominant<T>(items: readonly (T | null)[]): T | null {
  const counts = new Map<T, number>();
  for (const item of items)
    if (item !== null) counts.set(item, (counts.get(item) ?? 0) + 1);
  let best: T | null = null;
  let max = 0;
  for (const [item, n] of counts) if (n > max) [best, max] = [item, n];
  return best;
}

/**
 * Semantic type of a column from its header and sampled non-empty values.
 * `written` are the values that came as text (not native numbers): only
 * they can make the decimal separator ambiguous. Default: all `values`.
 * A `sheetjs` source writes dates and figures in en-US: an undecidable
 * `d/d/y` column with two-digit years (SheetJS default `m/d/yy`) reads `mdy`
 * (still `date_ambiguous`); four-digit years come from a format of the file
 * («dd/mm/yyyy») and read in the store order. A numeric column whose figures
 * all have the en-US form gets `decimal_separator: '.'`. Text columns get the
 * `embedded_unit` and `compound_separator` marks for the K `format` question.
 */
export function inferColumnSemantics(
  header: string,
  values: readonly string[],
  locale: string,
  written: readonly string[] = values,
  options: ColumnSemanticsOptions = {},
): ColumnSemantics {
  const rendered = options.textRendering === 'sheetjs';
  const dateLocale =
    rendered && values.some(hasTwoDigitYear) ? 'en-US' : locale;
  const declared = options.declared;
  const semantics = declared
    ? declaredSemantics(declared, header, values, locale, dateLocale, dateLocale !== locale)
    : inferBaseSemantics(header, values, locale, dateLocale);
  if (TEXT_FORMAT_TYPES.has(semantics.semantic)) {
    if (ratio(values, hasEmbeddedUnit) >= 0.5) semantics.embedded_unit = true;
    const separator = compoundSeparator(values);
    if (separator) semantics.compound_separator = separator;
    return semantics;
  }
  if (!NUMERIC_TYPES.has(semantics.semantic)) return semantics;
  const typed = options.typed ?? written;
  const enUs = rendered && isRenderedEnUs(typed);
  const uses = new Set(typed.flatMap(separatorUsesOf));
  const reading = decimalReading(uses);
  const contradicts = !!declared?.decimal_separator && !enUs && contradictsSeparator(uses, declared.decimal_separator);
  if (contradicts) semantics.decimal_contradicts = true;
  if (declared?.decimal_separator && !contradicts) {
    // The system's separator is known: the cell reader applies it (`,` as
    // decimal, `.` as thousands, or the strict en-US form), so the column is
    // not ambiguous and not asked. What SheetJS rendered is en-US anyway.
    // Figures that say the opposite are read as if nobody had declared it.
    semantics.decimal_separator = enUs ? '.' : declared.decimal_separator;
  } else if (reading === 'ask') {
    semantics.decimal_ambiguous = true;
  } else if (enUs) {
    semantics.decimal_separator = '.';
  } else if (reading) {
    semantics.decimal_separator = reading;
  }
  if (semantics.semantic === 'percent' && isPercentScaleMixed(written))
    semantics.percent_scale_mixed = true;
  return semantics;
}

/**
 * A column whose type a source-system profile declares (D19): the declared
 * type, kind and date order replace the inference (confidence 1); the extras
 * the values give (currency, unit) are still read. What SheetJS rendered in
 * en-US (date cells, numeric figures) keeps its rendered reading.
 */
function declaredSemantics(
  declared: NormalizeDeclaredColumn,
  header: string,
  values: readonly string[],
  locale: string,
  dateLocale: string,
  renderedDates: boolean,
): ColumnSemantics {
  const semantic = declared.semantic;
  const semantics: ColumnSemantics = {
    semantic,
    personal: IMPORT_PERSONAL_SEMANTIC_TYPES.includes(semantic),
    confidence: 1,
    ...extrasFor(semantic, header, values, locale, dateLocale),
  };
  if (semantic === 'document' && declared.document_kind)
    semantics.document_kind = declared.document_kind;
  // Dates SheetJS rendered from date cells («3/15/24») are en-US whatever
  // the system writes: the inferred order stays.
  if (semantic === 'date' && declared.date_order && !renderedDates) {
    semantics.date_order = declared.date_order;
    delete semantics.date_ambiguous;
  }
  return semantics;
}

/**
 * Whether every written figure of a `sheetjs` column has the en-US form SheetJS
 * renders («1,234.56», «0.125», «1.5») and at least one has a separator: read
 * with `.` as the decimal one. «d.ddd» alone («5.000») does not say it.
 */
function isRenderedEnUs(written: readonly string[]): boolean {
  let enUs = false;
  for (const value of written) {
    if (!isNumericText(value)) continue;
    if (parseRenderedNumber(value) === null) return false;
    const core = value
      .replace(/(us\$|cop|usd|eur|€|\$)/gi, '')
      .replace(/[\s%()+-]/g, '');
    if (/[.,]/.test(core) && !/^[1-9]\d{0,2}\.\d{3}$/.test(core)) enUs = true;
  }
  return enUs;
}

/** «1,234.56», «1.234.567,89»: thousands groups, then the decimal part. */
const BOTH_SEPARATORS = /^\d{1,3}(?:([.,])\d{3})+([.,])\d+$/;
/** «1.234.567»: the same separator twice can only be thousands. */
const THOUSANDS_GROUPS = /^\d{1,3}(?:(?:\.\d{3}){2,}|(?:,\d{3}){2,})$/;

/**
 * What a figure says of a separator, read on its own:
 * - `three`: exactly three digits after it («5.000», «12,000»): thousands or
 *   decimals, nobody knows. `unit` when a unit follows («5.000 kg»): only an
 *   answer reads it, the separator of the column does not reach it.
 * - `groups` («1.234.567») and `thousands` («1.234,56»): thousands.
 * - `decimal` («1,5», «1.234,56»), and `zero` when it has three digits after a
 *   zero («0,500»): the figures like it are decimals too.
 */
export type SeparatorUse = `${'.' | ','}${'three' | 'unit' | 'groups' | 'thousands' | 'decimal' | 'zero'}`;

export function separatorUsesOf(value: string): SeparatorUse[] {
  const figure = /^[^\d]*[\d.,]+/.exec(value)?.[0] ?? '';
  const digits = figure.replace(/[^\d.,]/g, '');
  if (digits.length <= 40) {
    const both = BOTH_SEPARATORS.exec(digits);
    if (both && both[1] !== both[2])
      return [`${both[1]}thousands`, `${both[2]}decimal`] as SeparatorUse[];
    if (THOUSANDS_GROUPS.test(digits))
      return [digits.includes('.') ? '.groups' : ',groups'];
  }
  const use = separatorUse(figure);
  if (!use) return [];
  if (use.use === 'thousands')
    return isNumericText(value)
      ? [`${use.separator}three`]
      : [`${use.separator}three`, `${use.separator}unit`];
  return zeroLedSeparator(figure) && /[.,]\d{3}$/.test(digits)
    ? [`${use.separator}decimal`, `${use.separator}zero`]
    : [`${use.separator}decimal`];
}

/**
 * How a column reads its «d.ddd» figures, by everything its cells say:
 * - `ask`: no other figure tells («12,000» alone), or others say the opposite
 *   («2,500» next to «1,5»). Never decided in silence.
 * - a separator: a figure that starts with zero («0,500») says it is the
 *   decimal one and nothing contradicts it.
 * - `null`: nothing to decide («1.234,56» next to «5.000», integers only).
 */
export function decimalReading(
  seen: ReadonlySet<SeparatorUse>,
): 'ask' | '.' | ',' | null {
  let zero: '.' | ',' | null = null;
  for (const [mark, other] of [['.', ','], [',', '.']] as const) {
    if (seen.has(`${mark}thousands`) && seen.has(`${mark}decimal`)) return 'ask';
    const thousands =
      seen.has(`${mark}groups`) || seen.has(`${mark}thousands`) || seen.has(`${other}decimal`);
    const decimal =
      seen.has(`${mark}decimal`) || seen.has(`${other}thousands`) || seen.has(`${other}groups`);
    const settled = seen.has(`${mark}zero`) && !thousands && !seen.has(`${mark}unit`);
    if (seen.has(`${mark}three`) && !settled && (decimal || !thousands)) return 'ask';
    if (settled) zero = mark;
  }
  return zero;
}

/**
 * Whether the figures of a column say the opposite of the decimal separator its
 * system declares: «$1,250,000» or «85.50» where it is `,`, or only groups of
 * three («$25,000»), that are thousands in most files. «5.000» agrees with it.
 */
export function contradictsSeparator(seen: ReadonlySet<SeparatorUse>, declared: '.' | ','): boolean {
  const other = declared === ',' ? '.' : ',';
  if (seen.has(`${declared}groups`) || seen.has(`${declared}thousands`) || seen.has(`${other}decimal`)) return true;
  const agrees = seen.has(`${declared}decimal`) || (['three', 'groups', 'thousands'] as const).some((use) => seen.has(`${other}${use}`));
  return seen.has(`${declared}three`) && !agrees;
}

/** Whether a figure that comes after the sample can change how its column reads. */
export function readsFigure(text: string, column: Pick<ColumnSemantics, 'semantic'>): boolean {
  return (
    /[.,]/.test(text) &&
    (NUMERIC_TYPES.has(column.semantic) || (column.semantic === 'empty' && isNumericText(text)))
  );
}

/** «19%» next to «0,19»: two scales in one percent column. */
function isPercentScaleMixed(written: readonly string[]): boolean {
  let withSign = false;
  let fraction = false;
  for (const value of written) {
    if (/%\s*$/.test(value)) withSign = true;
    else {
      const n = parseNumberCell(value);
      if (n !== null && n !== 0 && Math.abs(n) < 1) fraction = true;
    }
  }
  return withSign && fraction;
}

function inferBaseSemantics(
  header: string,
  values: readonly string[],
  locale: string,
  dateLocale: string,
): ColumnSemantics {
  const fromHeader = headerSemantic(header);
  const build = (
    semantic: ImportSemanticType,
    confidence: number,
    extra: Partial<ColumnSemantics> = {},
  ): ColumnSemantics => ({
    semantic,
    personal: IMPORT_PERSONAL_SEMANTIC_TYPES.includes(semantic),
    confidence: round(confidence),
    ...extra,
  });

  if (!values.length) {
    // A personal header with no sample is still personal (§3.4 rule 8).
    return fromHeader
      ? build(
          fromHeader,
          0,
          extrasFor(fromHeader, header, values, locale, dateLocale),
        )
      : build('empty', 1);
  }

  const email = ratio(values, isEmailText);
  if (email >= 0.6) return build('email', email);

  const names = ratio(values, isPersonNameText);
  const companies = ratio(values, isCompanyText);
  const numeric = ratio(values, isNumericText);

  if (fromHeader) {
    switch (fromHeader) {
      case 'email':
        return build('email', Math.max(email, 0.5));
      case 'document': {
        const doc = ratio(values, isDocumentText);
        if (doc >= 0.6)
          return build('document', doc, documentExtras(header, values));
        // «Documento» of an accounting export holds vouchers (FV-1, NC-3):
        // not an identity, let the values decide.
        if (ratio(values, isVoucherText) >= 0.6) break;
        // Values the readers do not know (passports, CE without prefix):
        // the header still says document, so it stays personal (rule 8).
        return build('document', doc, {
          document_kind: headerDocumentKind(header) ?? 'mixed',
        });
      }
      case 'phone': {
        const phone = ratio(values, (v) => parsePhoneCell(v) !== null);
        // «Celular» of a phone shop holding models («Samsung A54»): no value
        // is a phone or has a phone's digits, so the values decide.
        if (phone === 0 && values.every((v) => v.replace(/\D/g, '').length < 7))
          break;
        return build('phone', Math.max(phone, 0.5));
      }
      case 'date': {
        const dates = ratio(values, isDateText);
        if (dates >= 0.6)
          return build('date', dates, dateExtras(values, dateLocale));
        // Excel serials («45000») of a date cell left in General format.
        const serials = ratio(values, isExcelSerialText);
        if (serials >= 0.8)
          return build('date', serials, dateExtras(values, dateLocale));
        break;
      }
      case 'money':
      case 'percent': {
        // «IVA», «Impuesto» with amounts (19.000) is money, not a rate.
        if (
          fromHeader === 'percent' &&
          numeric >= 0.8 &&
          !/%/.test(header) &&
          values.some((v) => Math.abs(parseNumberCell(v) ?? 0) > 100)
        )
          return build(
            'money',
            numeric,
            extrasFor('money', header, values, locale, dateLocale),
          );
        if (numeric >= 0.8)
          return build(
            fromHeader,
            numeric,
            extrasFor(fromHeader, header, values, locale, dateLocale),
          );
        break;
      }
      case 'quantity': {
        const qty = ratio(values, (v) => parseQuantityCell(v) !== null);
        if (qty >= 0.8)
          return build(
            'quantity',
            qty,
            extrasFor('quantity', header, values, locale, dateLocale),
          );
        break;
      }
      case 'account_code': {
        const codes = ratio(values, (v) =>
          /^\d{1,10}$/.test(v.replace(/[.\s]/g, '')),
        );
        if (codes >= 0.8) return build('account_code', codes);
        break;
      }
      case 'person_name':
      case 'first_name':
      case 'last_name': {
        // «Contacto» with phone numbers: phones (still personal), canonized.
        const phones = ratio(values, isNationalPhone);
        if (phones >= 0.8 && names < 0.3) return build('phone', phones);
        if (companies >= 0.5 && names < 0.3)
          return build('company_name', companies);
        return build(fromHeader, Math.max(names, 0.5));
      }
      case 'company_name':
        if (names >= 0.3 && companies < 0.5) return build('person_name', names);
        return build('company_name', Math.max(companies, 0.5));
      case 'sku': {
        // «Código cliente», «Cód. tercero» holding cédulas or NITs (Siigo):
        // an identity, personal (rule 8), not a product code.
        if (namesThirdParty(header)) {
          const ids = ratio(values, isBareIdentityText);
          if (ids >= 0.8)
            return build('document', ids, documentExtras(header, values));
        }
        return build('sku', 1);
      }
      case 'barcode': {
        const digits = ratio(values, (v) => /^\d{8,14}$/.test(v));
        return build('barcode', Math.max(digits, 0.5));
      }
      default:
        // «Item» holding consecutives (1, 2, 3) is a number, not a product.
        if (fromHeader === 'product_name' && numeric >= 0.9) break;
        return build(
          fromHeader,
          1,
          extrasFor(fromHeader, header, values, locale, dateLocale),
        );
    }
  }

  // The header said nothing usable (or the values contradicted it).
  // Without a header, «10023-1» is a reference: a NIT has ≥ 6 digits.
  const nitDv = ratio(
    values,
    (v) =>
      isNitWithDv(v) && v.replace(/-\s*\d$/, '').replace(/\D/g, '').length >= 6,
  );
  if (nitDv >= 0.6)
    return build('document', nitDv, documentExtras(header, values));

  const phones = ratio(values, isNationalPhone);
  if (phones >= 0.8) return build('phone', phones);

  const dates = ratio(values, isDateText);
  if (dates >= 0.8) return build('date', dates, dateExtras(values, dateLocale));

  const booleans = ratio(values, (v) => parseBooleanCell(v) !== null);
  if (booleans >= 0.9 && values.some((v) => !/^[01]$/.test(v)))
    return build('boolean', booleans);

  const withUnit = ratio(values, (v) => parseQuantityCell(v)?.unit != null);
  if (withUnit >= 0.6)
    return build(
      'quantity',
      withUnit,
      extrasFor('quantity', header, values, locale, dateLocale),
    );

  const currency = ratio(values, hasCurrencySymbol);
  if (currency >= 0.3 && numeric >= 0.8)
    return build(
      'money',
      numeric,
      extrasFor('money', header, values, locale, dateLocale),
    );

  const percent = ratio(values, (v) => /^[-+]?[\d.,]+\s*%$/.test(v));
  if (percent >= 0.6) return build('percent', percent);

  if (numeric >= 0.9) {
    const integers = values.every((v) => /^[-+]?\d+$/.test(v));
    return build(integers ? 'integer' : 'number', numeric);
  }

  const units = ratio(values, (v) => unitOf(v) !== null);
  if (units >= 0.8) return build('unit', units);

  // Product, category, brand… headers never get here (they return above).
  if (names >= 0.3) return build('person_name', names);
  if (companies >= 0.5) return build('company_name', companies);
  return build('text', 1);
}

function extrasFor(
  semantic: ImportSemanticType,
  header: string,
  values: readonly string[],
  locale: string,
  dateLocale: string = locale,
): Partial<ColumnSemantics> {
  if (semantic === 'money') {
    const currency =
      currencyOf(header, locale) ??
      dominant(values.map((v) => currencyOf(v, locale)));
    return currency ? { currency } : {};
  }
  if (semantic === 'quantity') {
    const unit =
      headerUnit(header) ??
      dominant(values.map((v) => parseQuantityCell(v)?.unit ?? null));
    return unit ? { unit } : {};
  }
  if (semantic === 'document') return documentExtras(header, values);
  if (semantic === 'date') return dateExtras(values, dateLocale);
  return {};
}

function documentExtras(
  header: string,
  values: readonly string[],
): Partial<ColumnSemantics> {
  const kind = headerDocumentKind(header);
  if (kind) return { document_kind: kind };
  // Only a column of NITs written with their DV is a NIT column; otherwise
  // each cell says what it is (a hyphenated DV is still validated).
  return { document_kind: ratio(values, isNitWithDv) >= 0.9 ? 'nit' : 'mixed' };
}

function dateExtras(
  values: readonly string[],
  locale: string,
): Partial<ColumnSemantics> {
  const { order, ambiguous } = inferDateOrder(values, locale);
  return ambiguous
    ? { date_order: order, date_ambiguous: true }
    : { date_order: order };
}
