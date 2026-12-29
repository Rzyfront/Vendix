import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import { NORMALIZER_DEFAULT_LOCALE, inferColumnSemantics } from '../../normalize';
import { parseNumberCell, parseRenderedNumber } from '../../normalize/value-parsers';
import { ImportArchiveParty } from '../import-archive-index';

/**
 * Which columns of a kept table say the number of a sale and its lines
 * (§18.3, u6-06). A sale comes in two shapes: one sheet with a row per product
 * sold, or a sheet of sales and another one with their products, related by
 * the number. Nothing is written with this: it is read when somebody asks.
 */

/** A column that is the number of the sale, whatever else its header says. */
const NUMBER = / (factura|facturas|comprobante|recibo|pedido|orden|remision|consecutivo|tiquete|ticket|invoice|folio|docnum|documento equivalente) /;
/** «Fecha factura», «Total factura», «Factura de compra»: about it, or another one. */
const NOT_NUMBER =
  / (fecha|date|valor|vr|total|subtotal|neto|monto|importe|saldo|estado|tipo|clase|cliente|proveedor|compra|nombre|descripcion|observacion|observaciones|concepto|iva|impuesto|vence|vencimiento|dias|cantidad|forma|medio|prefijo|linea|item|producto|cufe|cude) /;
/** Only when no other column is the number: the index does not take them for one. */
const BARE_NUMBER = /^ (n|no|nro|num|numero|number)( (de )?(la )?(documento|doc|venta))? $|^ (documento|doc|venta|id venta) $/;
const PREFIX = /^ (prefijo|serie)( (de )?(la )?(factura|documento))? $/;

/** From the surest to the least. */
const SKU = [/^ sku $/, /^ (codigo|cod|referencia|ref) (de |del )?(producto|articulo|item|servicio) $/, /^ (item code|itemcode|plu) $/, /^ (referencia|ref) $/, /^ (codigo|cod) $/, /^ (codigo de barras|codigo barras|ean|barcode) $/];
const NAME = [/^ (nombre|descripcion|detalle) (de |del )?(producto|articulo|item|servicio) $/, /^ (producto|productos|articulo|articulos|product) $/, /^ (producto|articulo) (servicio|o servicio) $/, /^ (descripcion|detalle|servicio|item|item name|itemname) $/];
const QUANTITY = [/^ (cantidad|cant|qty|quantity|unidades|und|uds)( (vendida|vendidas|facturada|de producto))? $/];
const UNIT_PRICE = [/^ (precio|valor|vr|vlr|p) (unitario|unit|und|unidad|por unidad) /, /^ (precio|p) (de )?venta /, /^ (unit price|precio|pvp) $/];
const LINE_TOTAL = [/^ (total|valor|importe|vr total|valor total) (de )?(la )?(linea|item|producto|articulo|renglon) $/, /^ (total|valor total|vr total|vlr total|line total) $/, /^ (importe|valor|monto) $/];
const SALE_TOTAL = [/^ (valor |vr )?total (de )?(la )?(factura|venta|documento|pedido|comprobante) $/, /^ (gran total|total general|total a pagar|neto a pagar|doctotal|valor (de )?(la )?factura|neto factura) $/];

const words = (header: string): string => ` ${headerKey(header)} `;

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
  private readonly party: ImportArchiveParty;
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
    const named = headers.findIndex((header) => NUMBER.test(header) && !NOT_NUMBER.test(header));
    this.number = named >= 0 ? named : first([BARE_NUMBER]);
    this.prefix = first([PREFIX]);
    this.sku = first(SKU);
    this.name = first(NAME);
    this.quantity = first(QUANTITY);
    this.unit_price = first(UNIT_PRICE);
    this.sale_total = first(SALE_TOTAL);
    this.total = first(LINE_TOTAL);
    this.party = new ImportArchiveParty(columns);
    this.rendered = new Set(
      [this.quantity, this.unit_price, this.total, this.sale_total].filter((at): at is number => {
        if (at === null) return false;
        const values = sample.map((cells) => (cells[at] ?? '').trim()).filter((value) => value !== '');
        return inferColumnSemantics(columns[at], values, NORMALIZER_DEFAULT_LOCALE, undefined, workbook ? { textRendering: 'sheetjs' } : {}).decimal_separator === '.';
      }),
    );
  }

  get hasNumber(): boolean {
    return this.number !== null;
  }

  /** One row per product sold, not one per sale. */
  get hasLines(): boolean {
    return (this.sku !== null || this.name !== null) && (this.quantity !== null || this.unit_price !== null);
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
    };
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

/**
 * The total of a sale from its lines. «Total» may be the one of each line or
 * the one of the sale, repeated in every row or written only in the first:
 * `by_line` says which. `null` when the file does not tell: it is never guessed.
 */
export function saleTotalOf(lines: readonly SaleLineCells[]): { total: number | null; by_line: boolean } {
  const whole = lines.find((line) => line.sale_total !== null);
  const said = lines.filter((line) => line.total !== null);
  /** The total of the row is what was sold in it; `null`: it cannot be known. */
  const matches = said.map((line) => (line.quantity === null || line.unit_price === null ? null : near(line.total!, line.quantity * line.unit_price)));
  const repeated = said.length > 1 && said.every((line) => line.total === said[0].total);
  const onlyFirst = lines.length > 1 && said.length === 1 && lines[0].total !== null;
  const ofSale = (repeated || onlyFirst) && !matches.every((match) => match === true);
  if (whole) return { total: whole.sale_total, by_line: !ofSale };
  if (said.length === 0) return { total: null, by_line: true };
  if (ofSale) return repeated && matches.every((match) => match === null) ? { total: null, by_line: false } : { total: said[0].total, by_line: false };
  // Without the total of one of them, their sum is not the one of the sale.
  if (said.length < lines.length) return { total: null, by_line: true };
  return { total: Math.round(said.reduce((sum, line) => sum + line.total!, 0) * 10_000) / 10_000, by_line: true };
}
