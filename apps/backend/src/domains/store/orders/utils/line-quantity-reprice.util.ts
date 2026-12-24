import {
  resolveLineUnits,
  resolveOrderLineTaxTotal,
  roundMoney2,
} from '../../taxes/utils/final-price.util';

/**
 * Re-precio de una línea persistida cuando cambia su cantidad. Es la fórmula
 * del editor de productos (`OrderItemChangesService`, `update`), compartida
 * con la cancelación parcial de unidades (QUI-1333) para que bajar 4→2 por
 * «Cancelar» o por «Modificar orden» deje exactamente los mismos importes.
 *
 * Módulo puro (sin Prisma).
 */

type Decimalish = { toString(): string } | number | string | null | undefined;

const num = (value: Decimalish): number => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) ? n : 0;
};

export interface RepriceTaxRowInput {
  id: number;
  tax_amount: Decimalish;
  tax_rate?: Decimalish;
}

export interface RepriceLineInput {
  unit_price?: Decimalish;
  total_price: Decimalish;
  discount_amount?: Decimalish;
  tax_rate?: Decimalish;
  tax_amount_item?: Decimalish;
  weight?: Decimalish;
  price_unit_quantity?: number | null;
  quantity?: number;
  order_item_taxes?: ReadonlyArray<RepriceTaxRowInput> | null;
}

export interface RepricedLine {
  /** Base PRE-descuento (`total_price`). */
  newBase: number;
  /** null = la línea no tenía descuento propio (no se escribe). */
  newDiscount: number | null;
  newTaxRows: Array<{ id: number; tax_amount: number }>;
  /** Impuesto exacto de la línea sobre la base neta. */
  rawTaxTotal: number;
  /** `tax_amount_item` re-tasado; null = la línea no lo usa. */
  newTaxItem: number | null;
  /** Impuesto que leerá el recalc de totales sobre lo persistido. */
  newTaxTotal: number;
}

/** Tarifa (fracción) de una fila de impuesto: `tax_rate`, o impuesto / base. */
export function rateOfTaxRow(t: RepriceTaxRowInput, base: number): number {
  const rate = num(t.tax_rate);
  if (rate > 0) return rate;
  return base > 0 ? num(t.tax_amount) / base : 0;
}

/**
 * Tasa (fracción) de una línea SIN filas `order_item_taxes` (custom del POS):
 * `tax_rate` si existe; si no, impuesto / (total_price − discount_amount),
 * porque el impuesto persistido ya está sobre la base descontada.
 */
export function impliedRateOfRowlessLine(l: RepriceLineInput): number {
  // Línea legacy (sin filas y `tax_amount_item` NULL): nadie calculó un
  // impuesto y el recalc tampoco lo persiste; no se inventa uno.
  if (l.tax_amount_item == null) return 0;
  const rate = num(l.tax_rate);
  if (rate > 0) return rate;
  const net = num(l.total_price) - num(l.discount_amount);
  return net > 0 ? resolveOrderLineTaxTotal(l as never) / net : 0;
}

/**
 * `tax_amount_item` re-tasado (impuesto de UNA unidad de precio):
 * `impuesto_de_línea / (base / unit_price)`. `null` = la línea no lo usa.
 */
export function retaxedTaxAmountItem(
  l: RepriceLineInput,
  base: number,
  taxTotal: number,
): number | null {
  if (l.tax_amount_item == null) return null;
  const unit = num(l.unit_price);
  const multiplier = unit > 0 ? base / unit : 0;
  return multiplier <= 0 ? num(l.tax_amount_item) : roundMoney2(taxTotal / multiplier);
}

/**
 * Impuesto de línea tal como lo leerá el recalc (`resolveOrderLineTaxTotal`
 * sobre lo persistido): sin filas es `tax_amount_item` REDONDEADO × unidades.
 */
export function persistedLineTax(
  l: RepriceLineInput,
  quantity: number,
  taxAmountItem: number | null,
  rowCount: number,
  exact: number,
): number {
  if (rowCount > 0) return exact;
  if (taxAmountItem == null) return 0;
  return resolveOrderLineTaxTotal({
    tax_amount_item: taxAmountItem,
    quantity,
    weight: l.weight,
    price_unit_quantity: l.price_unit_quantity,
    order_item_taxes: [],
  } as never);
}

/**
 * Importes de la línea con `newQuantity` unidades:
 *  - base = `unit_price × unidades` (nunca `total × ratio`: sin deriva);
 *  - descuento propio = MONTO ABSOLUTO con tope la nueva base (un cupón fijo
 *    de $10 sigue siendo $10);
 *  - cada fila = `round2(base_neta × tarifa)`; sin filas, la tasa implícita;
 *  - `tax_amount_item` re-tasado.
 * `fallbackRatio` solo se usa si la línea no tiene `unit_price`.
 */
export function repriceLineForQuantity(
  l: RepriceLineInput,
  newQuantity: number,
  fallbackRatio: number,
): RepricedLine {
  const unitPrice = num(l.unit_price);
  const oldTotal = num(l.total_price);
  const newBase =
    unitPrice > 0
      ? roundMoney2(
          unitPrice *
            resolveLineUnits({
              quantity: newQuantity,
              weight: l.weight,
              price_unit_quantity: l.price_unit_quantity,
            }),
        )
      : roundMoney2(oldTotal * fallbackRatio);
  const newDiscount =
    l.discount_amount != null ? roundMoney2(Math.min(num(l.discount_amount), newBase)) : null;
  const netBase = newBase - (newDiscount ?? 0);
  const newTaxRows = (l.order_item_taxes ?? []).map((t) => ({
    id: t.id,
    tax_amount: roundMoney2(netBase * rateOfTaxRow(t, oldTotal)),
  }));
  const rawTaxTotal =
    newTaxRows.length > 0
      ? roundMoney2(newTaxRows.reduce((sum, t) => sum + t.tax_amount, 0))
      : roundMoney2(netBase * impliedRateOfRowlessLine(l));
  const newTaxItem = retaxedTaxAmountItem(l, newBase, rawTaxTotal);
  const newTaxTotal = persistedLineTax(
    l,
    newQuantity,
    newTaxItem,
    newTaxRows.length,
    rawTaxTotal,
  );
  return { newBase, newDiscount, newTaxRows, rawTaxTotal, newTaxItem, newTaxTotal };
}
