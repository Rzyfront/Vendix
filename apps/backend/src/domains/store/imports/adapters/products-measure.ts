import {
  baseUnitCodeFor,
  convertAmount,
  integerRatio,
  pricingTypeFor,
  roundUomMoney,
  toStockUnits,
  uomRatio,
  type UomRef,
} from '@common/money-kernel/uom-conversion';
import type { ImportDecisionOption } from '../contracts/imports-contract';
import { isPresentationUnit, isUnitTitle, sizeAsUnit, writtenUnit } from '../normalize/unit-columns';
import { headerUnit, parseQuantityCell, quantityFigure, separatorUse, unitOf } from '../normalize/value-parsers';
import { canonicalNumberText } from '../staging/staging-layout';
import { MEASURE_CARD } from '../staging/staging.types';

/**
 * Products of a file that are sold by weight, volume or length (u5-55): the
 * file says «12,375 kg» and the inventory is kept in whole units of the small
 * one (12.375 g). Same rule as the product editor: the unit of the file is the
 * one of the price, the inventory goes in the base of its dimension and the
 * cost is kept per unit of inventory with two decimals. Pure.
 */

/** Key of its answer among the ones of the table (`importDecisionKey`). */
export const MEASURE_DECISION = `format:${MEASURE_CARD}`;
/** «No, se venden por unidad». */
export const SOLD_BY_UNIT = 'unit';

/** What the file says of the units of a row; written when the row is projected. */
const STATED_KEY = '__stated_units';
/** How the row is loaded; written when it is validated. */
const MEASURE_KEY = '__measure';

/** Units as `unitOf` names them. */
export interface StatedUnits {
  quantity?: string;
  price?: string;
  cost?: string;
  /** «12,375» also reads as twelve and a bit: what it is with decimals, while the column does not tell. */
  decimal?: number;
  /** The one of that figure. */
  separator?: Separator;
  /** Why the column does not tell: both separators and no proof, or a proof of each one. */
  column?: 'mixed' | 'both';
  /** «Medida: m» was taken as the size of the product, and may be its unit. */
  size?: string;
}

type Separator = ',' | '.';
/**
 * Which one separates the decimals of a column. `both`: some cells prove one
 * and some the other. `mixed`: nothing proves it and there are figures like
 * «12,375» and like «1.500». `lone`: its only figure with a separator is one like
 * «12,375», and nothing proves it. `null`: nothing proves it.
 */
export type ColumnDecimal = Separator | 'both' | 'mixed' | 'lone' | null;

export interface RowMeasure {
  /** Catalogue codes: the unit of the price and the one of the inventory. */
  unit: string;
  stock_unit: string;
  /** Units of inventory in one of the price. */
  scale: number;
  pricing_type: 'unit' | 'weight';
  quantity: number | null;
  /** Cost per unit of inventory. */
  cost: number | null;
}

/** `unitOf` → code of `units_of_measure`. The ones without a whole ratio to their base (galón) cannot be sold by. */
const CATALOG_CODE: Readonly<Record<string, string>> = { kg: 'kg', g: 'g', lb: 'lb', l: 'L', ml: 'ml', m: 'm', cm: 'cm', mm: 'mm' };
export const MEASURE_CODES: readonly string[] = Object.values(CATALOG_CODE);

const MAX_STOCK = 2_147_483_647;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const number = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 6 });
export const measureNumber = (value: number): string => number.format(value);

/** A unit the importer does not know («Rollo», «Bulto»): the row says one, and it is not of a measure. */
const unknownUnit = (text: string): string | null => (/\p{L}/u.test(text) ? `?${text.trim().toLowerCase()}` : null);
/** Said in the file but not in the catalogue: «12,375 gal» may still be twelve and a bit. */
const OTHER_MEASURES: ReadonlySet<string> = new Set(['gal', 'oz', 'mg']);

/**
 * «Cantidad (kg)», «Precio por kg», «Kilos»: one letter alone («Talla L») is no
 * unit, and neither is the one of a figure («Precio x 500 gr» is not per gram).
 */
function unitOfHeader(header: unknown): string | null {
  const text = String(header ?? '');
  const own = headerUnit(text);
  if (own) return own;
  const words = text.split(/[\s/_.:-]+/).filter(Boolean);
  for (const [i, word] of words.entries()) {
    const unit = unitOf(word);
    if (/\d$/.test(words[i - 1] ?? '') && words[i - 1] !== '1') continue;
    if (unit && CATALOG_CODE[unit] && (word.length > 1 || /^(?:por|en|x)$/i.test(words[i - 1] ?? '') || text.includes(`/${word}`))) return unit;
  }
  return null;
}

/** Number of a cell of quantities, with or without its unit. */
function figureOf(value: unknown): number | null {
  const text = String(value ?? '').trim();
  return text ? (parseQuantityCell(text)?.value ?? null) : null;
}

/** The figure of a cell, without its unit: the same one {@link figureOf} reads, whatever the unit has («Kg.»). */
const figureIn = (text: string): string => quantityFigure(text.trim()) ?? text.trim();
/** «0,125», «7,5», «1234,567»: no thousands are written so. */
const provesDecimal = (figure: string): Separator | null => {
  const use = separatorUse(figure);
  return use && (use.use === 'decimal' || /^\D*0[.,]/.test(figure)) ? use.separator : null;
};

/** What the cells of a column of quantities say of its decimals: `text`, as the file wrote it; `value`, as it was read. */
export function columnDecimal(cells: Iterable<{ text: string; value: string }>): ColumnDecimal {
  const proven = new Set<Separator>();
  const doubtful = new Set<Separator>();
  const figures = new Set<string>();
  for (const { text, value } of cells) {
    if (figureOf(text) === null) continue;
    const figure = figureIn(text);
    const separators = figure.replace(/[^.,]/g, '');
    if (!separators) continue;
    const last = separators[separators.length - 1] as Separator;
    const other = last === ',' ? '.' : ',';
    if (separators.length > 1) {
      // «2.250,5» · «1.234.567»: what is repeated separates thousands.
      proven.add(separators.includes(other) ? last : other);
    } else if (provesDecimal(figure) || hasFraction(figureOf(value))) proven.add(last);
    else {
      doubtful.add(last);
      figures.add(figure);
    }
  }
  if (proven.size > 0) return proven.size === 2 ? 'both' : [...proven][0];
  if (doubtful.size === 2) return 'mixed';
  return figures.size === 1 && doubtful.has(',') ? 'lone' : null;
}

const hasFraction = (value: number | null): boolean => value !== null && !Number.isInteger(value);

export interface MeasureColumn {
  field: string | null;
  header?: string | null;
  /** Text of the cell as the file or the person wrote it. */
  text: string;
  /** The person already said how the decimals of the file are written. */
  decimal?: Separator;
  /** The person wrote this cell. */
  typed?: boolean;
  /** A number of the workbook: «1,500» is only how Excel shows it, and it has one reading. */
  native?: boolean;
}

/**
 * `data` of a row with the units its cells and its headers say, when there is
 * any, and its quantity as its column writes decimals. `use`: what the whole
 * column proves; a figure it does not settle keeps its two readings.
 */
export function withStatedUnits(data: Record<string, unknown>, columns: readonly MeasureColumn[], use: ColumnDecimal = null): Record<string, unknown> {
  const of = (field: string) => columns.find((c) => c.field === field);
  const quantity = of('stock_quantity');
  if (!quantity) return data;
  const cell = parseQuantityCell(quantity.text);
  const free = columns.filter((c) => !c.field);
  const units = free.filter((c) => isUnitTitle(c.header)).map((c) => c.text);
  const presented = free.find((c) => isPresentationUnit(c.header, c.text));
  const inColumn = units.map(writtenUnit).find((unit) => unit) ?? units.map(unknownUnit).find((unit) => unit) ?? (presented && writtenUnit(presented.text));
  const said = cell?.unit ?? inColumn ?? unitOfHeader(quantity.header);
  const price = unitOfHeader(of('base_price')?.header);
  const cost = unitOfHeader(of('cost_price')?.header);
  const unit = said ?? price ?? cost;
  const stated: StatedUnits = unit ? { quantity: unit, ...(price ? { price } : {}), ...(cost ? { cost } : {}) } : {};
  const size = of('variant_size');
  const sized = size && !said ? sizeAsUnit(size.header, size.text) : null;
  if (sized && CATALOG_CODE[sized]) stated.size = sized;
  let read = data;
  const figure = figureIn(quantity.text);
  const separator = separatorUse(figure)?.separator;
  const decimal = Number(figure.replace(',', '.'));
  // What the file wrote is already read with the answer of the person.
  if (separator && !quantity.native && Number.isFinite(decimal) && (!quantity.decimal || quantity.typed) && !hasFraction(figureOf(data.stock_quantity))) {
    // One alone and without a unit is said («12,375» may be twelve and a bit); many are how Excel shows thousands.
    const lone = use === 'lone' && !quantity.decimal && separator === ',' && !unit;
    const known = quantity.decimal ?? (use === 'lone' ? null : use);
    if (known === separator || provesDecimal(figure)) {
      if (decimal !== figureOf(data.stock_quantity)) read = { ...data, stock_quantity: canonicalNumberText(decimal) };
    } else if (known === 'both' || known === 'mixed' || lone || (known === null && unit && (CATALOG_CODE[unit] || OTHER_MEASURES.has(unit)))) {
      Object.assign(stated, { decimal, separator, ...(known ? { column: known } : {}) });
    }
  }
  return Object.keys(stated).length > 0 ? { ...read, [STATED_KEY]: stated } : read;
}

/** The cell is a figure like «12,375» or «1.500»: only its column can tell what it is. */
export const needsColumn = (text: string): boolean => {
  const figure = figureIn(text);
  return separatorUse(figure)?.use === 'thousands' && !provesDecimal(figure);
};

export const statedUnits = (data: Record<string, unknown>): StatedUnits => (isRecord(data[STATED_KEY]) ? (data[STATED_KEY] as StatedUnits) : {});
export const measureOf = (data: Record<string, unknown>): RowMeasure | null =>
  isRecord(data[MEASURE_KEY]) ? (data[MEASURE_KEY] as unknown as RowMeasure) : null;

/** The quantity has decimals, or is of a measure and may have them: the table asks how it is sold. */
export const asksMeasure = (data: Record<string, unknown>): boolean => {
  const { decimal, column, quantity } = statedUnits(data);
  return hasFraction(figureOf(data.stock_quantity)) || (decimal !== undefined && column !== 'both' && !!quantity && !!CATALOG_CODE[quantity]);
};

/** {@link asksMeasure}, and in a unit a product can be sold by: the rows the card asks about, and the only ones that wait for it. */
export const canAskMeasure = (data: Record<string, unknown>, catalog: ReadonlyMap<string, UomRef>): boolean => {
  const { quantity } = statedUnits(data);
  return asksMeasure(data) && (!quantity || catalog.has(CATALOG_CODE[quantity] ?? ''));
};

/** The two readings of a quantity its column does not settle: «12,375» → 12,375 and 12.375. */
export function doubtfulQuantity(data: Record<string, unknown>): { decimal: number; thousands: number; contradicted: boolean } | null {
  const { decimal, column } = statedUnits(data);
  const thousands = figureOf(data.stock_quantity);
  return decimal === undefined || thousands === null ? null : { decimal, thousands, contradicted: column === 'both' };
}

const SEPARATOR_OF: Partial<Record<AnswerReading, Separator>> = { comma: ',', dot: '.' };

/** The answer says how to read the quantity of the row, when it has two readings. */
export function settlesDoubt(data: Record<string, unknown>, { reading }: MeasureAnswer): boolean {
  const { decimal, column } = statedUnits(data);
  if (decimal === undefined) return true;
  if (column === 'both' || !reading) return false;
  return (column === 'mixed') === (SEPARATOR_OF[reading] !== undefined);
}

/** With that answer, the quantity of the row is the one with decimals. */
export function readsDecimal(data: Record<string, unknown>, answer: MeasureAnswer): boolean {
  const { decimal, separator, column } = statedUnits(data);
  if (decimal === undefined || !settlesDoubt(data, answer)) return false;
  return column === 'mixed' ? SEPARATOR_OF[answer.reading as AnswerReading] === separator : answer.reading === 'decimal';
}

/** The person answered for that unit: the file said it, or they chose it for the rows that say none. */
const answersFor = (answer: MeasureAnswer, unit: string): boolean => answer.units.has(unit) || answer.fallback === unit;
/** The units the person answered for, as the catalogue names them. */
export const answeredUnits = ({ units, fallback }: MeasureAnswer): string[] =>
  [...units, ...(units.size === 0 && fallback ? [fallback] : [])].map((code) => CATALOG_CODE[code] ?? code);

/** The row says a unit the person already answered it is sold by. */
export const saysAnswered = (data: Record<string, unknown>, answer: MeasureAnswer): boolean => {
  const { quantity } = statedUnits(data);
  return !!quantity && answersFor(answer, quantity);
};

/** The row says a unit a product can be sold by, and it is not one the person answered for: it is loaded by unit. */
export function unusedMeasure(data: Record<string, unknown>, answer: MeasureAnswer): { quantity: number; unit: string; answered: string[] } | null {
  const { quantity: unit } = statedUnits(data);
  const quantity = figureOf(data.stock_quantity);
  if (!unit || !quantity || !CATALOG_CODE[unit] || answersFor(answer, unit)) return null;
  return { quantity, unit: CATALOG_CODE[unit], answered: answeredUnits(answer) };
}

/** Measures people write that the inventory cannot be kept in. */
const NOT_CONVERTED: Readonly<Record<string, string>> = {
  ...{ gal: 'galones', oz: 'onzas', mg: 'miligramos' },
  ...{ '?arroba': 'arrobas', '?arrobas': 'arrobas', '?tonelada': 'toneladas', '?toneladas': 'toneladas', '?ton': 'toneladas' },
};
/** The measure of a quantity with decimals nobody can be asked about, in words. */
export const notConverted = (data: Record<string, unknown>): string | null =>
  hasFraction(figureOf(data.stock_quantity)) ? (NOT_CONVERTED[statedUnits(data).quantity ?? ''] ?? null) : null;

/** The unit of a quantity with decimals that was taken as the size of the product: a size is not sold by halves. */
export const unitAsSize = (data: Record<string, unknown>): string | null => (hasFraction(figureOf(data.stock_quantity)) ? (statedUnits(data).size ?? null) : null);

/** A quantity without decimals and without a unit: it is loaded by unit, whatever the answer is. */
export const countsWithoutUnit = (data: Record<string, unknown>): boolean => !statedUnits(data).quantity && !asksMeasure(data) && !!figureOf(data.stock_quantity);

/** `data` without what an earlier validation decided of its measure. */
export function withoutMeasure(data: Record<string, unknown>): Record<string, unknown> {
  if (!(MEASURE_KEY in data)) return data;
  const { [MEASURE_KEY]: _measure, ...rest } = data;
  return rest;
}

export const withMeasure = (data: Record<string, unknown>, measure: RowMeasure): Record<string, unknown> => ({ ...data, [MEASURE_KEY]: measure });

/** The cells as the load writes them: quantity and cost in the unit of the inventory. */
export function measuredData(data: Record<string, unknown>): Record<string, unknown> {
  const measure = measureOf(data);
  if (!measure) return data;
  const { stock_quantity: _quantity, cost_price: _cost, ...rest } = withoutMeasure(data);
  return {
    ...rest,
    ...(measure.quantity !== null ? { stock_quantity: String(measure.quantity) } : {}),
    ...(measure.cost !== null ? { cost_price: String(measure.cost) } : {}),
  };
}

// ─── The answer ─────────────────────────────────────────────────────────────

/**
 * `measure:<units of the file>/<unit of the rows that say none>`, and how it
 * reads the figures its column does not settle, when there is any: `/decimal`
 * («12.375» is twelve and a bit) or `/thousands`; with figures of each
 * separator, the one of the decimals (`/comma`, `/dot`). Without it the answer
 * says nothing of such a figure, so it can never come to mean something else.
 */
export interface MeasureAnswer {
  units: ReadonlySet<string>;
  fallback: string | null;
  reading: AnswerReading | null;
}

type AnswerReading = 'decimal' | 'thousands' | 'comma' | 'dot';
const answerValue = (units: readonly string[], fallback: string | null, reading: AnswerReading | null = null): string =>
  `measure:${[...units].sort().join('+')}/${fallback ?? ''}${reading ? `/${reading}` : ''}`;

export function readMeasureAnswer(value: string | null | undefined): MeasureAnswer | null {
  const match = /^measure:([a-z+]*)\/([a-z]*)(?:\/(decimal|thousands|comma|dot))?$/.exec(value ?? '');
  return match
    ? {
        units: new Set(match[1].split('+').filter(Boolean)),
        fallback: match[2] || null,
        reading: (match[3] as AnswerReading | undefined) ?? null,
      }
    : null;
}

// ─── The conversion ─────────────────────────────────────────────────────────

export type MeasureResult =
  | { kind: 'none' }
  | { kind: 'error'; code: string; field: string; message: string }
  | {
      kind: 'measure';
      measure: RowMeasure;
      /** Quantity as the file says it, and its unit. */
      said: { quantity: number | null; unit: string };
      /** Cost of one unit of the price, as the file says it, and per unit of inventory without rounding. */
      cost: { said: number; exact: number } | null;
      /** The file does not say of which unit the cost is, and the price is of another one than the quantity: it is taken as the price. */
      cost_as_price?: true;
    };

/**
 * How a row loads with that answer. `none`: by unit, as always. `catalog`: by
 * code. `cost`: the one of the file, already read.
 */
export function measureRow(
  data: Record<string, unknown>,
  answer: MeasureAnswer | null,
  catalog: ReadonlyMap<string, UomRef>,
  cost: number | null,
): MeasureResult {
  if (!answer || !settlesDoubt(data, answer)) return { kind: 'none' };
  const stated = statedUnits(data);
  const quantity = readsDecimal(data, answer) ? (stated.decimal as number) : figureOf(data.stock_quantity);
  if (quantity !== null && quantity < 0) return { kind: 'none' };
  const said = stated.quantity ? (answersFor(answer, stated.quantity) ? stated.quantity : null) : hasFraction(quantity) ? answer.fallback : null;
  const unitFor = (alias: string | undefined): UomRef | undefined => (alias ? catalog.get(CATALOG_CODE[alias] ?? '') : undefined);
  const unit = unitFor(said ?? undefined);
  const stock = unit ? catalog.get(baseUnitCodeFor(unit.dimension) ?? '') : undefined;
  if (!unit || !stock) return { kind: 'none' };
  const principal = stated.price && CATALOG_CODE[stated.price] ? unitFor(stated.price) : unit;
  const costUnit = stated.cost && CATALOG_CODE[stated.cost] ? unitFor(stated.cost) : principal;
  const scale = principal ? integerRatio(principal, stock) : null;
  const costScale = costUnit ? uomRatio(costUnit, stock) : null;
  if (!principal || scale === null || costScale === null) {
    return {
      kind: 'error',
      code: 'measure_units_differ',
      field: scale === null ? 'base_price' : 'cost_price',
      message: `La cantidad está en ${unit.code} y ${scale === null ? 'el precio' : 'el costo'} en otra medida que no se puede convertir. Deja las dos en la misma.`,
    };
  }
  let stocked: number | null = null;
  if (quantity !== null) {
    const exact = convertAmount(quantity, unit, stock);
    stocked = toStockUnits(quantity, unit, stock);
    if (exact === null || stocked === null || Math.abs(exact - stocked) > 1e-6 || stocked > MAX_STOCK) {
      return {
        kind: 'error',
        code: 'measure_not_exact',
        field: 'stock_quantity',
        message:
          stocked !== null && stocked > MAX_STOCK
            ? `${measureNumber(quantity)} ${unit.code} es más de lo que cabe en el inventario.`
            : `${measureNumber(quantity)} ${unit.code} no da un número entero de ${stock.code}, que es como se guarda el inventario. Escribe la cantidad con menos decimales.`,
      };
    }
  }
  const exactCost = cost === null || cost < 0 ? null : cost / costScale;
  return {
    kind: 'measure',
    measure: {
      unit: principal.code,
      stock_unit: stock.code,
      scale,
      pricing_type: pricingTypeFor(principal),
      quantity: stocked,
      cost: exactCost === null ? null : roundUomMoney(exactCost),
    },
    said: { quantity, unit: unit.code },
    cost: exactCost === null ? null : { said: exactCost * scale, exact: exactCost },
    ...(exactCost && !stated.cost && principal !== unit ? { cost_as_price: true as const } : {}),
  };
}

/** The cost kept with two decimals is not the one of the file: what the inventory is worth with each one. */
export function inexactCost(result: Extract<MeasureResult, { kind: 'measure' }>): { stored: number; value: number; file_value: number } | null {
  const { measure, cost } = result;
  if (!cost || measure.cost === null || Math.abs(measure.cost - cost.exact) < 1e-9) return null;
  const quantity = measure.quantity ?? 0;
  return { stored: measure.cost, value: roundUomMoney(quantity * measure.cost), file_value: roundUomMoney(quantity * cost.exact) };
}

const costAsPrice = (unit: string): string => `El archivo no dice de qué medida es el costo: se toma por ${unit}, como el precio.`;

/** What the row says once the answer is given. */
export function measureNotices(result: Extract<MeasureResult, { kind: 'measure' }>): { code: string; field: string; message: string }[] {
  const { measure, said } = result;
  const enters = measure.quantity === null || said.quantity === null ? '' : `: ${measureNumber(said.quantity)} ${said.unit} entran como ${measureNumber(measure.quantity)} ${measure.stock_unit}`;
  const out = [{ code: 'sold_by_measure', field: 'stock_quantity', message: `Se vende por ${measure.unit}${enters}.` }];
  if (result.cost_as_price) {
    out.push({ code: 'measure_cost_as_price', field: 'cost_price', message: `${costAsPrice(measure.unit)} Si es por ${said.unit}, corrígelo.` });
  }
  const inexact = inexactCost(result);
  if (inexact) {
    out.push({
      code: 'measure_cost_rounded',
      field: 'cost_price',
      message:
        `El costo por ${measure.unit} no da exacto por ${measure.stock_unit}: se guarda ${measureNumber(inexact.stored)}.` +
        (inexact.value !== inexact.file_value
          ? ` Este inventario queda en ${measureNumber(inexact.value)} y con el costo del archivo sería ${measureNumber(inexact.file_value)}.`
          : ''),
    });
  }
  return out;
}

// ─── The card ───────────────────────────────────────────────────────────────

export interface MeasureCandidate {
  name: string;
  data: Record<string, unknown>;
  price: number | null;
  cost: number | null;
}

/** One line of the card: what the file says and what is loaded. */
export interface MeasureExample {
  name: string;
  quantity: number;
  unit: string;
  stock_quantity: number;
  stock_unit: string;
  price: number | null;
  price_unit: string;
  cost: number | null;
  stock_cost: number | null;
  stock_value: number | null;
  /** The cost kept is the one of the file, to the last cent. */
  exact: boolean;
}

export interface MeasureCard {
  options: ImportDecisionOption[];
  /**
   * `examples_by_option`: when there are several ways to sell them, what each one
   * loads, to see it before saving. `kept`: no quantity has decimals anymore,
   * and the answer still says how these rows are loaded.
   */
  details: { message: string; rows: number; examples: MeasureExample[]; examples_by_option?: Record<string, MeasureExample[]>; kept?: true };
}

const EXAMPLES = 3;
const BY_DIMENSION: Readonly<Record<string, string>> = { mass: 'por peso', volume: 'por volumen', length: 'por medida' };
/** Offered when no row says its unit: the ones people write with decimals. */
const ASKED_UNITS: readonly [string, string][] = [
  ['kg', 'Sí, en kilos'],
  ['lb', 'Sí, en libras'],
  ['l', 'Sí, en litros'],
  ['m', 'Sí, en metros'],
];

/**
 * The question of a table; `null` when no row can be sold by measure. `chosen`:
 * the answer it has, which stays while a row says one of its units, also when
 * none has decimals anymore. `unitless`: the table has whole quantities that
 * say no unit.
 */
export function measureCard(
  candidates: readonly MeasureCandidate[],
  chosen: string | null,
  catalog: ReadonlyMap<string, UomRef>,
  unitless = false,
): MeasureCard | null {
  const answer = readMeasureAnswer(chosen);
  const withDecimals = candidates.filter(({ data }) => canAskMeasure(data, catalog));
  const kept = withDecimals.length === 0;
  const asked = kept ? candidates.filter(({ data }) => !!answer && saysAnswered(data, answer) && !asksMeasure(data)) : withDecimals;
  if (asked.length === 0) return null;
  const units = [...new Set(asked.flatMap(({ data }) => statedUnits(data).quantity ?? []))];
  const without = asked.find(({ data }) => !statedUnits(data).quantity);
  // What the answer changes is seen first, with one figure of each separator when there are both.
  const doubtful = ([',', '.'] as const).flatMap((separator) => asked.find(({ data }) => statedUnits(data).separator === separator) ?? []);
  const sorted = [...new Set([...doubtful, ...asked.filter(({ data }) => statedUnits(data).decimal !== undefined), ...asked])];
  const dimensions = new Set(units.map((unit) => catalog.get(CATALOG_CODE[unit])?.dimension ?? ''));
  const how = without || dimensions.size !== 1 ? 'por peso o medida' : (BY_DIMENSION[[...dimensions][0]] ?? 'por medida');

  const exampleOf = (candidate: MeasureCandidate, value: string): MeasureExample[] => {
    const result = measureRow(candidate.data, readMeasureAnswer(value), catalog, candidate.cost);
    if (result.kind !== 'measure' || result.measure.quantity === null || result.said.quantity === null) return [];
    const { measure, said, cost } = result;
    return [
      {
        name: candidate.name,
        quantity: said.quantity as number,
        unit: said.unit,
        stock_quantity: measure.quantity as number,
        stock_unit: measure.stock_unit,
        price: candidate.price,
        price_unit: measure.unit,
        cost: cost ? roundUomMoney(cost.said) : null,
        stock_cost: measure.cost,
        stock_value: measure.cost === null ? null : roundUomMoney((measure.quantity as number) * measure.cost),
        exact: !inexactCost(result),
      },
    ];
  };
  /** The first ones that convert: one with an error («250,5 g») shows nothing. */
  const examplesOf = (of: readonly MeasureCandidate[], value: string, max: number): MeasureExample[] => {
    const out: MeasureExample[] = [];
    for (const candidate of of) {
      if (out.length === max) break;
      out.push(...exampleOf(candidate, value));
    }
    return out;
  };
  // What each option explains: one figure of each separator, or one row, first of the ones without a unit.
  const explained: readonly (readonly MeasureCandidate[])[] =
    doubtful.length > 0
      ? ([',', '.'] as const).map((separator) => asked.filter(({ data }) => statedUnits(data).separator === separator))
      : [without ? [...asked.filter(({ data }) => !statedUnits(data).quantity), ...asked] : asked];
  const told = (value: string): string =>
    explained
      .flatMap((of) => examplesOf(of, value, 1))
      .map((e) => `${e.name}: ${measureNumber(e.quantity)} ${e.unit} entran como ${measureNumber(e.stock_quantity)} ${e.stock_unit}.`)
      .join(' ');
  // The same answer, in the same words, while it says all these rows need: it is not asked again.
  const same = answer && units.every((unit) => answersFor(answer, unit)) ? answer : null;
  const mixed = doubtful.length > 0 && statedUnits(doubtful[0].data).column === 'mixed';
  const readings: readonly [AnswerReading | null, string][] = mixed
    ? [
        ['comma', ', y la coma separa los decimales'],
        ['dot', ', y el punto separa los decimales'],
      ]
    : doubtful.length > 0
      ? [
          ['decimal', ''],
          ['thousands', ', y ese punto o coma separa los miles'],
        ]
      : [[same?.reading ?? null, '']];
  const bases: readonly [string | null, string][] = without
    ? ASKED_UNITS.filter(([unit]) => catalog.has(CATALOG_CODE[unit]))
    : [[same?.fallback ?? null, readings.length > 1 ? `Sí, ${how}` : `Sí, se venden ${how}`]];
  const options = bases.flatMap(([unit, label]) =>
    readings.map(([reading, ending]): ImportDecisionOption => {
      const value = answerValue(same ? [...same.units] : units, unit, reading);
      const description = told(value);
      return { value, label: `${label}${ending}`, ...(description ? { description } : {}) };
    }),
  );
  options.push({
    value: SOLD_BY_UNIT,
    label: 'No, se venden por unidad',
    description: 'Las cantidades con decimales quedan con error hasta que las corrijas.',
  });

  const shown = options.some((o) => o.value === chosen) && chosen !== SOLD_BY_UNIT ? (chosen as string) : without ? null : options[0].value;
  const ways = options.filter((o) => o.value !== SOLD_BY_UNIT).map((o) => o.value);
  const costUnit = asked.flatMap((candidate) => {
    const result = measureRow(candidate.data, readMeasureAnswer(shown), catalog, candidate.cost);
    return result.kind === 'measure' && result.cost_as_price ? [result.measure.unit] : [];
  })[0];
  return {
    options,
    details: {
      message:
        (kept
          ? asked.length === 1
            ? `1 producto se carga ${how}, como respondiste.`
            : `${measureNumber(asked.length)} productos se cargan ${how}, como respondiste.`
          : asked.length === 1
            ? `1 producto trae una cantidad con decimales. ¿Se vende ${how}?`
            : `${measureNumber(asked.length)} productos traen cantidades con decimales. ¿Se venden ${how}?`) +
        (costUnit ? ` ${costAsPrice(costUnit)}` : '') +
        (without || unitless ? ' Las cantidades enteras que no dicen su unidad se cargan por unidad.' : ''),
      rows: asked.length,
      examples: shown === null ? [] : examplesOf(sorted, shown, EXAMPLES),
      ...(ways.length > 1 ? { examples_by_option: Object.fromEntries(ways.map((value) => [value, examplesOf(sorted, value, EXAMPLES)])) } : {}),
      ...(kept ? { kept } : {}),
    },
  };
}
