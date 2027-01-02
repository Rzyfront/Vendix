import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { NORMALIZER_DEFAULT_LOCALE, inferColumnSemantics } from '../../normalize';
import { parseNumberCell, parseRenderedNumber } from '../../normalize/value-parsers';
import { ImportArchiveParty, archiveDocumentColumns, byTotalTitle, canonicalImportDocument, voucherSeries } from '../import-archive-index';

/**
 * Which columns of a kept table say the number of a sale and its lines
 * (§18.3, u6-06). A sale comes in two shapes: one sheet with a row per product
 * sold, or a sheet of sales and another one with their products, related by
 * the number. Nothing is written with this: it is read when somebody asks.
 */

/** A column that is the number of the sale, whatever else its header says. */
const NUMBER = / (factura|facturas|comprobante|recibo|pedido|orden|remision|consecutivo|tiquete|ticket|invoice|folio|docnum|documento equivalente) /;
/** The order of a sale is not its invoice: it is the number only when no other column is. */
const INVOICE = / (factura|facturas|invoice|documento equivalente) /;
const ORDER = / (pedido|orden|remision) /;
/** «Fecha factura», «Total factura», «Factura de compra»: about it, or another one. */
const NOT_NUMBER =
  / (fecha|date|valor|vr|total|subtotal|neto|monto|importe|saldo|estado|tipo|clase|cliente|proveedor|compra|nombre|descripcion|observacion|observaciones|concepto|iva|impuesto|vence|vencimiento|dias|cantidad|forma|medio|prefijo|linea|item|producto|cufe|cude) /;
/** Only when no other column is the number: the index does not take them for one. */
const BARE_NUMBER = /^ (n|no|nro|num|numero|number)( (de )?(la )?(documento|doc|venta))? $|^ (documento|doc|venta|id venta) $/;
/** It counts anything, not only sales: «No.», «Orden», «Consecutivo»; not «No. factura». */
const GENERIC_NUMBER = /^ ((n|no|nro|num|numero|number|id|de|la|el|orden|consecutivo|documento|doc|pedido|folio) )+$/;
const PREFIX = /^ (prefijo|serie)( (de )?(la )?(factura|documento))? $/;

/** From the surest to the least. */
const SKU = [/^ sku $/, /^ (codigo|cod|referencia|ref) (de |del )?(producto|articulo|item|servicio) $/, /^ (item code|itemcode|plu) $/, /^ (referencia|ref) $/, /^ (codigo|cod) $/, /^ (codigo de barras|codigo barras|ean|barcode) $/];
const NAME = [/^ (nombre|descripcion|detalle) (de |del )?(producto|articulo|item|servicio) $/, /^ (producto|productos|articulo|articulos|product) $/, /^ (producto|articulo) (servicio|o servicio) $/, /^ (descripcion|detalle|servicio|item|item name|itemname) $/];
const QUANTITY = [/^ (cantidad|cant|qty|quantity|unidades|und|uds)( (vendida|vendidas|facturada|de producto))? $/];
const UNIT_PRICE = [/^ (precio|valor|vr|vlr|p) (unitario|unit|und|unidad|por unidad) /, /^ (precio|p) (de )?venta /, /^ (unit price|precio|pvp) $/];
const LINE_TOTAL = [/^ (total|valor|importe|vr total|valor total) (de )?(la )?(linea|item|producto|articulo|renglon) $/, /^ (total|valor total|vr total|vlr total|precio total|importe total|total neto|total con iva|line total) $/, /^ (importe|valor|monto) $/];
const SALE_TOTAL = [/^ (valor |vr )?total (de )?(la )?(factura|venta|documento|pedido|comprobante) $/, /^ (gran total|total general|total a pagar|neto a pagar|doctotal|valor (de )?(la )?factura|neto factura) $/];

const SUBTOTAL = [/^ (subtotal|sub total|valor bruto|base gravable|base)( (linea|item|producto))? $/];
const TAX = [/^ ((valor|vr|vlr|monto|total|porcentaje|tarifa) )?(del? )?(iva|impuesto|impuestos|inc|impoconsumo)( \d+)?( (linea|item|producto))? $/];
const DISCOUNT = [/^ ((valor|vr|vlr|monto|total|porcentaje) )?(del? )?(descuento|descuentos|dcto|dto)( (linea|item|producto))? $/];

/**
 * The total of a sale in a sheet with a row per sale, from the surest to the
 * least. Next to it may come its cost, its gross, its tax, its tip or how it
 * was paid, and all of them say «total».
 */
const HEAD_TOTAL = [
  /^ ((valor |vr |vlr )?total (de )?(la )?(factura|comprobante|documento)( con iva)?|valor (de )?(la )?factura|neto factura|doctotal|gran total|total general|total facturado) $/,
  /^ ((valor |vr |vlr )?total (de )?(la )?venta( con iva)?|total vendido|total a pagar|neto a pagar) $/,
  /^ (valor |vr |vlr )?total (del? )?(la )?(pedido|orden) $/,
  /^ (total|total (con iva|iva incluido)|valor total|vr total|vlr total|precio total|importe total) $/,
  /^ (total neto|valor neto|neto) $/,
];
const TOTAL_LIKE = / (total|totales|neto|doctotal) /;
/** It is not what was sold for, even when no other column says «total». */
const NOT_OF_THE_SALE =
  / (costos?|utilidad|ganancia|margen|pagad[oa]|pagos?|abonad[oa]|abonos?|recibido|cambio|saldo|propinas?|efectivo|tarjetas?|transferencias?|credito|iva|inc|impuestos?|retencion(es)?|descuentos?|dcto|gravad[oa]|exent[oa]|excluid[oa]|unidades|cantidad|items|productos|articulos|lineas) /;
const AMOUNT = /^ (importe|valor|monto) $/;

const RETURNS = 'devolucion(es)?|devuelt[oa]s?|reembolsos?|notas? (de )?credito';
const RETURNS_NAME = new RegExp(` (${RETURNS}|garantias?|cambios?) `);
/** «Cambio» alone is what the cash register gave back, and «Tipo de cambio» the one of a currency. */
const RETURNS_HEADER = new RegExp(` (${RETURNS}|garantias?|(motivo|causa|fecha|numero|no|nro|cantidad) (del? )?cambio) `);
/** «Cambios de aceite» is what is sold; «Cambios de producto», what came back. */
const CHANGE_OF = / cambios? de (?!(productos?|articulos?|mercancia|prendas?|tallas?) )/g;
/** What was sold is there too, wherever the name says it… */
const SELLS = / (ventas?|facturas?|facturacion) /;
/** …unless it says that it came back: «Devoluciones de ventas», «Facturas devueltas». */
const OF_WHAT_WAS_SOLD = new RegExp(` (${RETURNS}|garantias?|cambios?)( (de|del|en|sobre|por|a|la|las|clientes?))* (ventas?|facturas?|facturacion) | (ventas?|facturas?) (devueltas?|reembolsadas?) `);
/** What a row says when it is a return. «Valor devuelto» is not here: it is what the cash register gave back. */
const OF_A_RETURN = /^ ((motivo|causa) (del? )?(la )?(devolucion|cambio|garantia)|(numero|no|nro|n) (de )?(la )?devolucion|(total|valor) (de )?(la )?devolucion) $/;
/** Next to another date it is when something rented came back. */
const RETURN_DATE = /^ fecha (de )?(la )?devolucion $/;
/** Next to «Cantidad» it is a sale that says how many of them came back. */
const RETURNED = /^ (cantidad|cant|unidades) (devuelt[oa]s?|(de )?(la )?devolucion) $/;
/** A cell that says there was none. */
const NOTHING = /^([-–—.,\s0$/:]*|n\/?a|no|ningun[oa]?|no aplica|sin devoluci[oó]n)$/i;
/** Some row of a sheet of returns may not say why. */
const MOST = 0.9;

const words = (header: string): string => ` ${headerKey(header)} `;
/** «ventas.xlsx · Devoluciones» is «Devoluciones». */
const sheetOf = (name: string): string => words(name.replace(/^.*\.(?:xlsx|xlsm|xls|ods) · /i, '').replace(/[/&+|]/g, ' y '));

/** The name of a sheet or one of its columns speaks of returns, warranties, exchanges or credit notes: it is not taken by itself for what was sold. */
export function mentionsReturns(name: string, columns: readonly string[]): boolean {
  return RETURNS_NAME.test(sheetOf(name)) || columns.some((header) => RETURNS_HEADER.test(words(header)));
}

/** Where a row says that it is a return. */
function returnColumns(columns: readonly string[]): number[] {
  const headers = columns.map(words);
  const at = (pattern: RegExp): number[] => headers.flatMap((header, i) => (pattern.test(header) ? [i] : []));
  return [
    ...at(OF_A_RETURN),
    ...(headers.some((header) => / fecha /.test(header) && !RETURN_DATE.test(header)) ? [] : at(RETURN_DATE)),
    ...(headers.some((header) => QUANTITY[0].test(header)) ? [] : at(RETURNED)),
  ];
}

/** What the name of a sheet says: `true`, its rows are returns; `false`, what was sold is there; `null`, only its rows tell ({@link isOfReturns}). */
export function saysReturns(name: string, columns: readonly string[]): boolean | null {
  const sheet = sheetOf(name);
  if (SELLS.test(sheet)) return OF_WHAT_WAS_SOLD.test(sheet);
  if (!/^ (tipos? de )?cambio /.test(sheet) && RETURNS_NAME.test(sheet.replace(CHANGE_OF, ' '))) return true;
  return returnColumns(columns).length ? null : false;
}

/**
 * Its rows are returns, not sales, also when it was kept as past sales: they
 * have the number of a sale, and are not another one. A sheet of sales may
 * have a column for what came back, blank or in 0 when nothing did: without a
 * name that says it, almost all of `rows` have to be returns.
 */
export function isOfReturns(name: string, columns: readonly string[], rows: readonly (readonly string[])[]): boolean {
  const said = saysReturns(name, columns);
  if (said !== null) return said;
  const read = new SalesHistoryColumns(columns);
  // Not the total at the bottom, nor the rest of a row.
  const own = read.hasNumber ? rows.filter((cells) => read.numberOf(cells) !== null) : rows;
  return own.length > 0 && own.filter((cells) => read.isReturn(cells)).length >= own.length * MOST;
}

/** «FV-0120», «fv 120» and «FV120» are the same sale; «FV-1-20» is another one. */
export function saleKey(number: string): string {
  const parts = number.normalize('NFKD').toUpperCase().replace(/^(\d+)[.,]0+$/, '$1').match(/[A-Z]+|\d+/g) ?? [];
  return parts.map((part) => part.replace(/^0+(?=\d)/, '')).join('-');
}

/** The number of a sale as its file writes it. */
export interface SaleNumber {
  /** With its prefix, when it comes in a column of its own. */
  text: string;
  key: string;
  /** Without that prefix. */
  bare: string;
}

export interface SaleLineCells {
  sku: string | null;
  name: string | null;
  quantity: number | null;
  unit_price: number | null;
  /** What the row says as its total: of the line, or of the whole sale ({@link saleTotalOf}). */
  total: number | null;
  sale_total: number | null;
  /** The next three may also be of the line or of the sale, and the last two an amount or a percentage. */
  subtotal: number | null;
  tax: number | null;
  discount: number | null;
}

export class SalesHistoryColumns {
  private readonly number: number | null;
  private readonly prefix: number | null;
  private readonly sku: number | null;
  private readonly name: number | null;
  private readonly quantity: number | null;
  private readonly unit_price: number | null;
  private readonly total: number | null;
  private readonly sale_total: number | null;
  private readonly subtotal: number | null;
  private readonly tax: number | null;
  private readonly discount: number | null;
  private readonly returns: readonly number[];
  private readonly documents: readonly number[];
  private readonly party: ImportArchiveParty;
  /** Columns of the total of a sale with one row; several of them have to say the same. */
  private readonly head_totals: readonly number[];
  private readonly head_total: 'column' | 'index' | 'unclear' | 'none';
  /** The total the index has is the one of the sale. */
  readonly indexedTotal: boolean;
  /** The index of the archive looks for a sale by this same column; if not, by the one of its order. */
  readonly indexed: boolean;
  /** «Número», «No.»: it may be the one of the sale or the one of the row, and the index has none. */
  readonly genericNumber: boolean;
  /** The index has the number of every row that says one. */
  readonly inIndex: boolean;
  /** «Cédula vendedor»: a row found by a document may be of whoever sold, not of whoever bought. */
  readonly mayBeOfSomebodyElse: boolean;
  /** Columns whose figures are written «1,234.50». */
  private readonly rendered: ReadonlySet<number>;

  /** `sample`, some rows, and `workbook` say how the figures are written; without them only the shape is known. */
  constructor(columns: readonly string[], sample: readonly (readonly string[])[] = [], workbook = false) {
    const headers = columns.map(words);
    const first = (patterns: readonly RegExp[]): number | null => {
      for (const pattern of patterns) {
        const at = headers.findIndex((header) => pattern.test(header));
        if (at >= 0) return at;
      }
      return null;
    };
    // Two that say the same of it: by what they say, never the one that comes first.
    const total = (patterns: readonly RegExp[]): number | null =>
      patterns.map((pattern) => headers.flatMap((header, at) => (pattern.test(header) ? [at] : [])).sort((a, b) => byTotalTitle(columns[a], columns[b]) || a - b)[0]).find((at) => at !== undefined) ?? null;
    const numbers = headers.flatMap((header, at) => (NUMBER.test(header) && !NOT_NUMBER.test(header) ? [at] : []));
    const found = numbers.find((at) => INVOICE.test(headers[at])) ?? numbers.find((at) => !ORDER.test(headers[at])) ?? numbers[0] ?? first([BARE_NUMBER]);
    // «Comprobante» = «FV-1» and «Consecutivo» = «2034», as the index reads them.
    const pair = voucherSeries(columns, sample);
    const prefix = first([PREFIX]);
    const series = pair !== null && prefix === null && (found === pair.series || found === pair.number) ? pair : null;
    this.number = series?.number ?? found;
    this.indexed = series !== null || numbers.length === 0 || this.number === numbers[0];
    this.genericNumber = series === null && this.number !== null && GENERIC_NUMBER.test(headers[this.number]);
    this.inIndex = numbers.length > 0 && this.indexed;
    this.prefix = series?.series ?? prefix;
    this.sku = first(SKU);
    this.name = first(NAME);
    this.quantity = first(QUANTITY);
    this.unit_price = first(UNIT_PRICE);
    this.sale_total = total(SALE_TOTAL);
    this.total = total(LINE_TOTAL);
    this.subtotal = first(SUBTOTAL);
    this.tax = first(TAX);
    this.discount = first(DISCOUNT);
    this.returns = returnColumns(columns);
    const documents = archiveDocumentColumns(columns);
    this.documents = documents.party;
    this.mayBeOfSomebodyElse = documents.others.length > 0;
    this.party = new ImportArchiveParty(columns);
    const at = (pattern: RegExp): number[] => headers.flatMap((header, i) => (pattern.test(header) ? [i] : []));
    const like = at(TOTAL_LIKE).filter((i) => !/ sub total /.test(headers[i]));
    const clear = HEAD_TOTAL.map(at).find((found) => found.length > 0);
    const other = like.length === 1 && NOT_OF_THE_SALE.test(headers[like[0]]);
    this.head_totals = clear ?? (other ? at(AMOUNT) : []);
    this.head_total = this.head_totals.length ? 'column' : like.length > 1 ? 'unclear' : other ? 'none' : 'index';
    this.indexedTotal = this.head_total === 'index' || (this.head_totals.length === 1 && like.every((i) => i === this.head_totals[0]));
    this.rendered = new Set(
      [this.quantity, this.unit_price, this.total, this.sale_total, this.subtotal, this.tax, this.discount, ...this.head_totals].filter((at): at is number => {
        if (at === null) return false;
        const values = sample.map((cells) => (cells[at] ?? '').trim()).filter((value) => value !== '');
        return inferColumnSemantics(columns[at], values, NORMALIZER_DEFAULT_LOCALE, undefined, workbook ? { textRendering: 'sheetjs' } : {}).decimal_separator === '.';
      }),
    );
  }

  get hasNumber(): boolean {
    return this.number !== null;
  }

  /** Its prefix comes apart: the index only has the rest. */
  get hasPrefix(): boolean {
    return this.prefix !== null;
  }

  /** One row per product sold, not one per sale. */
  get hasLines(): boolean {
    return (this.sku !== null || this.name !== null) && (this.quantity !== null || this.unit_price !== null);
  }

  /**
   * It names a product and says neither how many nor at what price: one row per
   * product, or a sale with what it was about. Only its rows tell.
   */
  get mayHaveLines(): boolean {
    return this.number !== null && !this.hasLines && (this.sku !== null || this.name !== null);
  }

  numberOf(cells: readonly string[]): SaleNumber | null {
    const bare = this.text(cells, this.number);
    if (bare === null || saleKey(bare) === '') return null;
    const prefix = this.text(cells, this.prefix);
    const text = prefix && !saleKey(bare).startsWith(saleKey(prefix)) ? `${prefix}-${bare}` : bare;
    return { text, key: saleKey(text), bare };
  }

  /** `null`: the row names no product. «Total» under the products is their sum, not one more. */
  lineOf(cells: readonly string[]): SaleLineCells | null {
    const sku = this.text(cells, this.sku);
    const name = this.text(cells, this.name);
    if ((sku === null && name === null) || /^ (sub ?|gran )?total(es)?( .*)?$/.test(words(name ?? sku ?? ''))) return null;
    return {
      sku,
      name,
      quantity: this.figure(cells, this.quantity),
      unit_price: this.figure(cells, this.unit_price),
      total: this.figure(cells, this.total),
      sale_total: this.figure(cells, this.sale_total),
      subtotal: this.figure(cells, this.subtotal),
      tax: this.figure(cells, this.tax),
      discount: this.figure(cells, this.discount),
    };
  }

  /** Whether one of those documents (canonical) is the one of who bought; `null`: the row does not say who did. */
  isOf(cells: readonly string[], documents: ReadonlySet<string>): boolean | null {
    const said = this.documents.map((at) => canonicalImportDocument(cells[at] ?? '')).filter((document) => document !== null);
    return said.length === 0 ? null : said.some((document) => documents.has(document));
  }

  /** Who bought, as the row names them; `null`: it does not say. */
  customerOf(cells: readonly string[]): string | null {
    return this.party.kind === 'supplier' || this.party.kind === 'worker' ? null : this.party.nameOf(cells);
  }

  /**
   * The total of a sale that is one row. The index has the first column that
   * says «total», which may be its cost or its gross: it is only used when no
   * other one says it better. `unclear`: there are several and none is sure.
   */
  headTotalOf(cells: readonly string[], indexed: string | null): { total: string | null; unclear: boolean } {
    if (this.head_total !== 'column') return { total: this.head_total === 'index' ? indexed : null, unclear: this.head_total === 'unclear' };
    const said = this.head_totals.flatMap((at) => {
      const value = this.figure(cells, at);
      if (value === null) return [];
      // The same figure, as the index read it: it looked at more rows to know how they are written.
      const text = this.text(cells, at)!;
      return indexed !== null && [value, parseRenderedNumber(text), parseNumberCell(text)].includes(Number(indexed)) ? [indexed] : [value.toFixed(4)];
    });
    return new Set(said).size > 1 ? { total: null, unclear: true } : { total: said[0] ?? null, unclear: false };
  }

  /** The row says something came back: why, when or how many. */
  isReturn(cells: readonly string[]): boolean {
    return this.returns.some((at) => !NOTHING.test((cells[at] ?? '').trim()));
  }

  stateOf(cells: readonly string[]): string | null {
    return this.party.stateOf(cells);
  }

  private text(cells: readonly string[], at: number | null): string | null {
    return at === null ? null : (cells[at] ?? '').trim() || null;
  }

  private figure(cells: readonly string[], at: number | null): number | null {
    const text = this.text(cells, at);
    if (at === null || text === null) return null;
    const value = (this.rendered.has(at) ? parseRenderedNumber(text) : null) ?? parseNumberCell(text);
    return value !== null && Number.isFinite(value) && Math.abs(value) < 1e15 ? value : null;
  }
}

const near = (a: number, b: number): boolean => Math.abs(a - b) <= Math.max(1, Math.abs(b) * 0.005);
const sum = (figures: readonly number[]): number => Math.round(figures.reduce((all, figure) => all + figure, 0) * 10_000) / 10_000;

/**
 * What a total may be of what was sold for `gross`: with its tax, less its
 * discount, both or none. «19» may be an amount or a percentage. The keys are
 * the same for every line, to ask all of them for the same reading.
 */
function expected(gross: number, taxes: readonly (number | null)[], discounts: readonly (number | null)[]): number[] {
  const amounts = (figures: readonly (number | null)[], base: number) =>
    [0, ...figures.flatMap((figure) => [figure ?? NaN, figure !== null && Math.abs(figure) <= 100 ? (base * figure) / (Math.abs(figure) < 1 ? 1 : 100) : NaN])];
  return amounts(discounts, gross).flatMap((discount) => amounts(taxes, gross - discount).map((tax) => gross - discount + tax));
}

/** Without its tax and its discount to check it, a total goes from 40 % less than what was sold to a tax of 20 % more. */
const MIN_FACTOR = 0.6;
const MAX_FACTOR = 1.2;

/**
 * Whether «Total», the same in every row or only in the first one, is of each
 * line or of the sale: it is compared with quantity × price of each line and
 * with the sum of all. `null`: both fit, or none does.
 */
function readingOf(lines: readonly SaleLineCells[], total: number): 'line' | 'sale' | null {
  const subtotals = new Set(lines.map((line) => line.subtotal));
  // Without prices, a subtotal tells only if it is not the same one again.
  const gross = lines.map((line) => (line.quantity !== null && line.unit_price !== null ? line.quantity * line.unit_price : subtotals.size > 1 ? line.subtotal : null));
  const known = gross.filter((value) => value !== null);
  if (known.length === 0) return null;
  const all = sum(known);
  const whole = known.length === lines.length;

  const byLine = lines.map((line, i) => (gross[i] === null ? null : expected(gross[i], [line.tax], [line.discount])));
  const exactLine = whole && byLine[0]!.some((_, way) => byLine.every((ways) => near(total, ways![way])));
  const figures = (key: 'tax' | 'discount') => {
    const said = lines.map((line) => line[key]);
    // Of the sale, the same in every row, or of each line.
    return said.every((value) => value !== null) ? [sum(said), ...(new Set(said).size === 1 ? [said[0]] : [])] : [said.find((value) => value !== null) ?? null];
  };
  const exactSale = whole && expected(all, figures('tax'), figures('discount')).some((value) => near(total, value));
  if (exactLine !== exactSale) return exactLine ? 'line' : 'sale';
  if (exactLine) return null;

  const fits = (value: number, from: number) => value !== 0 && total / value >= from && total / value <= MAX_FACTOR;
  // The same total for lines of another price is not of each one of them.
  const line = known.every((value) => fits(value, MIN_FACTOR) && near(value, known[0]));
  const sale = whole ? fits(all, MIN_FACTOR) : all !== 0 && total / all >= MIN_FACTOR;
  return line === sale ? null : line ? 'line' : 'sale';
}

/** «Total factura» is the one of the sale only when every row says the same. */
const varies = (lines: readonly SaleLineCells[]): boolean => new Set(lines.flatMap((line) => line.sale_total ?? [])).size > 1;

/**
 * The lines with their total where it is: some systems call «Total venta» the
 * one of each line. It is of each line when it changes from one to another, or
 * when it is what each of them costs. Next to a «Total» that adds up to the
 * same it says nothing new; if it does not, {@link saleTotalOf} has no total.
 */
export function settledLines<T extends SaleLineCells>(lines: readonly T[]): T[] {
  const said = lines.flatMap((line) => line.sale_total ?? []);
  if (said.length === 0) return [...lines];
  if (lines.every((line) => line.total === null)) {
    if (!varies(lines) && !(said.length > 1 && said.length === lines.length && readingOf(lines, said[0]) === 'line')) return [...lines];
    return lines.map((line) => ({ ...line, total: line.sale_total, sale_total: null }));
  }
  if (!varies(lines) || !near(sum(said), sum(lines.flatMap((line) => line.total ?? [])))) return [...lines];
  return lines.map((line) => ({ ...line, sale_total: null }));
}

/** What a tax is of what it is charged on, in Colombia. */
const TAX_RATES = [0.19, 0.16, 0.08, 0.05];

/**
 * The tax that the total of each line leaves out: «Valor total» 1000 next to
 * «IVA» 190. It is an amount that is exactly a rate of that total, and not the
 * part of it that a total with its tax would have (160 of 1000); 0 if any line
 * does not say so.
 */
function taxApart(lines: readonly SaleLineCells[]): number {
  const taxed = lines.filter((line) => line.tax !== null && line.tax !== 0);
  const isApart = ({ tax, total }: SaleLineCells): boolean => {
    const is = (part: number): boolean => Math.abs(Math.abs(tax!) - Math.abs(total!) * part) <= 1;
    return total !== null && tax! * total > 0 && TAX_RATES.some(is) && !TAX_RATES.some((rate) => is(rate / (1 + rate)));
  };
  return taxed.every(isApart) ? sum(taxed.map((line) => line.tax!)) : 0;
}

/**
 * The total of a sale from its lines. «Total» may be the one of each line or
 * the one of the sale, repeated in every row or written only in the first:
 * `by_line` says which, and is `null` with no total when the file does not
 * tell: it is never guessed. `known`: what its sheet of sales says it is.
 */
export function saleTotalOf(all: readonly SaleLineCells[], known: number | null = null): { total: number | null; by_line: boolean | null } {
  const lines = settledLines(all);
  if (known === null && varies(lines)) return { total: null, by_line: null };
  const whole = known ?? lines.find((line) => line.sale_total !== null)?.sale_total ?? null;
  const said = lines.flatMap((line) => (line.total === null ? [] : [line.total]));
  const repeated = said.length > 1 && said.every((total) => total === said[0]);
  const onlyFirst = lines.length > 1 && said.length === 1 && lines[0].total !== null;
  const added = said.length > 0 && said.length === lines.length ? sum(said) : null;

  let reading: ReturnType<typeof readingOf> = 'line';
  if (repeated || onlyFirst) {
    if (whole !== null && near(said[0], whole) !== (added !== null && near(added, whole))) reading = near(said[0], whole) ? 'sale' : 'line';
    else reading = readingOf(lines, said[0]);
    // Nobody writes the total of a line only in the first one: without prices, it is the one of the sale.
    if (reading === null && onlyFirst && lines.every((line) => line.quantity === null || line.unit_price === null)) reading = 'sale';
  }
  if (whole !== null) return { total: whole, by_line: reading === null ? null : reading === 'line' };
  if (reading === null) return { total: null, by_line: null };
  // Without the total of one of them, their sum is not the one of the sale.
  return reading === 'sale' ? { total: said[0], by_line: false } : { total: added === null ? null : sum([added, taxApart(lines)]), by_line: true };
}
