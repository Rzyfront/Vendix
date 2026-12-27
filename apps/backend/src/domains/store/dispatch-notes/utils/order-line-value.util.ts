import { resolvePriceUnitScale } from '../../products/services/price-unit.util';
import { roundMoney2 } from '../../taxes/utils/final-price.util';

/**
 * Valor de una línea de la orden dentro de sus remisiones.
 *
 * La cantidad de la línea va en la unidad base (gramos, piezas) y `unit_price`
 * en la de venta (kilo, docena), así que `unit_price × cantidad` solo vale en
 * los productos por unidad. En los demás manda `order_items.total_price`, que ya
 * salió con la escala o el peso: la remisión lleva su parte, igual que la
 * factura (`keepUnrefundedOrderUnits`).
 */
export interface OrderLineValueSource {
  quantity?: unknown;
  unit_price?: unknown;
  total_price?: unknown;
  weight?: unknown;
  /** Escala guardada al vender; `null` = por unidad, o línea anterior a guardarla. */
  price_unit_quantity?: number | null;
  products?: { price_unit_quantity?: unknown } | null;
}

/** `unit_price × cantidad`, la cuenta de los productos por unidad. */
const plainBase = (line: OrderLineValueSource): number =>
  Number(line.unit_price ?? 0) * Number(line.quantity ?? 0);

/**
 * Una línea vieja no guardó la escala: vale la del producto, pero solo si el
 * total guardado de verdad es menor que la cuenta directa.
 */
export function withPriceScale<T extends OrderLineValueSource>(line: T): T {
  const scale = resolvePriceUnitScale(line.products?.price_unit_quantity);
  if (
    line.price_unit_quantity != null ||
    Number(line.weight ?? 0) > 0 ||
    scale === 1 ||
    line.total_price == null ||
    Number(line.total_price) > plainBase(line) / 2 + 0.01
  ) {
    return line;
  }
  return { ...line, price_unit_quantity: scale };
}

/**
 * Base de la línea completa cuando se vende por peso, volumen o docena; `null`
 * si vale `unit_price × cantidad`, como siempre.
 */
export function scaledOrderLineBase(line: OrderLineValueSource): number | null {
  const by_measure =
    Number(line.weight ?? 0) > 0 ||
    resolvePriceUnitScale(line.price_unit_quantity) > 1;
  const plain = plainBase(line);
  if (!by_measure || line.total_price == null || !(plain > 0)) return null;
  const total = Number(line.total_price);
  return Math.abs(total - plain) < 0.01 ? null : total;
}

/** Lo que las demás remisiones vigentes ya llevan de la línea. */
export interface SentLineValue {
  units: number;
  notes: number;
  base: number;
  discount: number;
  tax: number;
}

export const NOTHING_SENT: SentLineValue = {
  units: 0,
  notes: 0,
  base: 0,
  discount: 0,
  tax: 0,
};

/**
 * Parte de un valor de la línea que le toca a `units`. La remisión que completa
 * la línea toma el resto, así juntas suman exactamente la orden. Solo centavos
 * de redondeo: una remisión anterior con otro valor (hecha sin descuento,
 * inflada o editada) no se compensa en la última.
 */
export function shareOfOrderLine(
  line_total: number,
  already: number,
  args: { units: number; ordered: number; sent: SentLineValue },
): number {
  const { units, ordered, sent } = args;
  const prorated = roundMoney2((line_total * units) / ordered);
  const rest = roundMoney2(line_total - already);
  const drift = Math.abs(Math.round((rest - prorated) * 100));
  const closes_line = sent.notes > 0 && sent.units + units === ordered;
  return closes_line && rest >= 0 && drift <= sent.notes + 1 ? rest : prorated;
}
