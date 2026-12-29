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
import { headerKey } from '@common/ai-ingest/sheets/column-mapper';
import type { ImportDecisionOption } from '../contracts/imports-contract';
import { headerUnit, parseQuantityCell, separatorUse, unitOf } from '../normalize/value-parsers';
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
  /** «12,375» also reads as twelve and a bit: what it is with decimals, when the row states a measure. */
  decimal?: number;
}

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

const UNIT_HEADERS = /^(?:unidad(?:es)?|u m|um|umd|und|medida|unidad (?:de )?(?:medida|venta|inventario|stock)|und medida|tipo (?:de )?unidad)$/;
const MAX_STOCK = 2_147_483_647;

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const number = new Intl.NumberFormat('es-CO', { maximumFractionDigits: 6 });
export const measureNumber = (value: number): string => number.format(value);

/** «Cantidad (kg)», «Precio por kg», «Kilos»: one letter alone («Talla L») is no unit. */
function unitOfHeader(header: unknown): string | null {
  const text = String(header ?? '');
  const own = headerUnit(text);
  if (own) return own;
  const words = text.split(/[\s/_.:-]+/).filter(Boolean);
  for (const [i, word] of words.entries()) {
    const unit = unitOf(word);
    if (unit && CATALOG_CODE[unit] && (word.length > 1 || /^(?:por|en|x)$/i.test(words[i - 1] ?? '') || text.includes(`/${word}`))) return unit;
  }
  return null;
}

/** Number of a cell of quantities, with or without its unit. */
function figureOf(value: unknown): number | null {
  const text = String(value ?? '').trim();
  return text ? (parseQuantityCell(text)?.value ?? null) : null;
}

const hasFraction = (value: number | null): boolean => value !== null && !Number.isInteger(value);

export interface MeasureColumn {
  field: string | null;
  header?: string | null;
  /** Text of the cell as the file or the person wrote it. */
  text: string;
  /** The person already said how its decimals are written. */
  answered?: boolean;
}

/** `data` of a row with the units its cells and its headers say, when there is any. */
export function withStatedUnits(data: Record<string, unknown>, columns: readonly MeasureColumn[]): Record<string, unknown> {
  const of = (field: string) => columns.find((c) => c.field === field);
  const quantity = of('stock_quantity');
  if (!quantity) return data;
  const cell = parseQuantityCell(quantity.text);
  const column = columns.find((c) => !c.field && UNIT_HEADERS.test(headerKey(String(c.header ?? ''))) && unitOf(c.text));
  const said = cell?.unit ?? (column ? unitOf(column.text) : null) ?? unitOfHeader(quantity.header);
  const price = unitOfHeader(of('base_price')?.header);
  const cost = unitOfHeader(of('cost_price')?.header);
  const unit = said ?? price ?? cost;
  if (!unit) return data;
  const stated: StatedUnits = { quantity: unit, ...(price ? { price } : {}), ...(cost ? { cost } : {}) };
  if (CATALOG_CODE[unit] && !quantity.answered && !hasFraction(figureOf(data.stock_quantity))) {
    const figure = quantity.text.replace(/[^\d.,]+$/, '').trim();
    if (separatorUse(figure)?.use === 'thousands') stated.decimal = Number(figure.replace(',', '.'));
  }
  return { ...data, [STATED_KEY]: stated };
}

export const statedUnits = (data: Record<string, unknown>): StatedUnits => (isRecord(data[STATED_KEY]) ? (data[STATED_KEY] as StatedUnits) : {});
export const measureOf = (data: Record<string, unknown>): RowMeasure | null =>
  isRecord(data[MEASURE_KEY]) ? (data[MEASURE_KEY] as unknown as RowMeasure) : null;

/** The quantity has decimals, or may have them: the table asks how it is sold. */
export const asksMeasure = (data: Record<string, unknown>): boolean =>
  statedUnits(data).decimal !== undefined || hasFraction(figureOf(data.stock_quantity));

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

/** `measure:<units of the file>/<unit of the rows that say none>`, with `/thousands` when «12.375» is twelve thousand. */
interface MeasureAnswer {
  units: ReadonlySet<string>;
  fallback: string | null;
  thousands: boolean;
}

const answerValue = (units: readonly string[], fallback: string | null, thousands = false): string =>
  `measure:${[...units].sort().join('+')}/${fallback ?? ''}${thousands ? '/thousands' : ''}`;

export function readMeasureAnswer(value: string | null | undefined): MeasureAnswer | null {
  const match = /^measure:([a-z+]*)\/([a-z]*)(\/thousands)?$/.exec(value ?? '');
  return match ? { units: new Set(match[1].split('+').filter(Boolean)), fallback: match[2] || null, thousands: !!match[3] } : null;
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
  if (!answer) return { kind: 'none' };
  const stated = statedUnits(data);
  const quantity = stated.decimal !== undefined && !answer.thousands ? stated.decimal : figureOf(data.stock_quantity);
  if (quantity !== null && quantity < 0) return { kind: 'none' };
  const said = stated.quantity ? (answer.units.has(stated.quantity) ? stated.quantity : null) : hasFraction(quantity) ? answer.fallback : null;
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
  };
}

/** The cost kept with two decimals is not the one of the file: what the inventory is worth with each one. */
export function inexactCost(result: Extract<MeasureResult, { kind: 'measure' }>): { stored: number; value: number; file_value: number } | null {
  const { measure, cost } = result;
  if (!cost || measure.cost === null || Math.abs(measure.cost - cost.exact) < 1e-9) return null;
  const quantity = measure.quantity ?? 0;
  return { stored: measure.cost, value: roundUomMoney(quantity * measure.cost), file_value: roundUomMoney(quantity * cost.exact) };
}

/** What the row says once the answer is given. */
export function measureNotices(result: Extract<MeasureResult, { kind: 'measure' }>): { code: string; field: string; message: string }[] {
  const { measure, said } = result;
  const enters = measure.quantity === null || said.quantity === null ? '' : `: ${measureNumber(said.quantity)} ${said.unit} entran como ${measureNumber(measure.quantity)} ${measure.stock_unit}`;
  const out = [{ code: 'sold_by_measure', field: 'stock_quantity', message: `Se vende por ${measure.unit}${enters}.` }];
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
  details: { message: string; rows: number; examples: MeasureExample[] };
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

/** The question of a table; `null` when no row can be sold by measure. `chosen`: the answer it has. */
export function measureCard(candidates: readonly MeasureCandidate[], chosen: string | null, catalog: ReadonlyMap<string, UomRef>): MeasureCard | null {
  const asked = candidates.filter(({ data }) => {
    const { quantity } = statedUnits(data);
    return asksMeasure(data) && (!quantity || catalog.has(CATALOG_CODE[quantity] ?? ''));
  });
  if (asked.length === 0) return null;
  const units = [...new Set(asked.flatMap(({ data }) => statedUnits(data).quantity ?? []))];
  const without = asked.find(({ data }) => !statedUnits(data).quantity);
  const thousands = asked.find(({ data }) => statedUnits(data).decimal !== undefined);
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
  const told = (candidate: MeasureCandidate, value: string): string | undefined => {
    const [example] = exampleOf(candidate, value);
    return example && `${example.name}: ${measureNumber(example.quantity)} ${example.unit} entran como ${measureNumber(example.stock_quantity)} ${example.stock_unit}.`;
  };
  const option = (value: string, label: string, candidate: MeasureCandidate): ImportDecisionOption => {
    const description = told(candidate, value);
    return { value, label, ...(description ? { description } : {}) };
  };

  const options: ImportDecisionOption[] = without
    ? ASKED_UNITS.filter(([unit]) => catalog.has(CATALOG_CODE[unit])).map(([unit, label]) => option(answerValue(units, unit), label, without))
    : [
        option(answerValue(units, null), `Sí, se venden ${how}`, thousands ?? asked[0]),
        ...(thousands ? [option(answerValue(units, null, true), `Sí, ${how}, y ese punto o coma separa los miles`, thousands)] : []),
      ];
  options.push({
    value: SOLD_BY_UNIT,
    label: 'No, se venden por unidad',
    description: 'Las cantidades con decimales quedan con error hasta que las corrijas.',
  });

  const shown = options.some((o) => o.value === chosen) && chosen !== SOLD_BY_UNIT ? (chosen as string) : without ? null : options[0].value;
  return {
    options,
    details: {
      message: asked.length === 1 ? `1 producto trae una cantidad con decimales. ¿Se vende ${how}?` : `${measureNumber(asked.length)} productos traen cantidades con decimales. ¿Se venden ${how}?`,
      rows: asked.length,
      examples: shown === null ? [] : asked.slice(0, EXAMPLES).flatMap((candidate) => exampleOf(candidate, shown)),
    },
  };
}
