/**
 * QUI-1435 — tabla de casos de "cuántas unidades vale una línea" en una
 * promoción. SOLO pruebas: la usan los specs del motor de promociones, del
 * cobro y de la caja (frontend), para que los tres respondan por los mismos
 * números. No se exporta en el índice.
 *
 * Todos los precios van sin impuesto y el descuento siempre es del 10 %.
 */
export interface PromotionLineCase {
  name: string;
  /** `products.price_unit_quantity`: 1000 = precio por metro, stock en mm. */
  scale: number;
  unit_price: number;
  quantity: number;
  /** Kilos de una línea de balanza. */
  weight: number | null;
  /** Lista de precios de la línea; `pack` es su empaque (null = lista de cliente). */
  tier_id: number | null;
  pack: number | null;
  /** Lo que vale la línea sin descuento y con el 10 %. */
  line_total: number;
  discounted_total: number;
  /** Unidades con las que cuenta para una promoción por tramos. */
  tier_quantity: number;
}

const CUSTOMER_LIST = 6;
const BOX = 5;
const PIECE = { scale: 1, weight: null };
const MEASURE = { scale: 1000, weight: null };
const WEIGHED = { scale: 1, quantity: 1, tier_quantity: 1 };
const NO_LIST = { tier_id: null, pack: null };
const WITH_LIST = { tier_id: CUSTOMER_LIST, pack: null };

export const PROMOTION_LINE_CASES: readonly PromotionLineCase[] = [
  { ...PIECE, ...NO_LIST, name: 'pieza sin lista', unit_price: 10000, quantity: 2, line_total: 20000, discounted_total: 18000, tier_quantity: 2 },
  { ...PIECE, ...WITH_LIST, name: 'pieza con lista de cliente', unit_price: 9000, quantity: 2, line_total: 18000, discounted_total: 16200, tier_quantity: 2 },
  { ...PIECE, tier_id: BOX, pack: 12, name: '2 cajas de 12 piezas', unit_price: 100000, quantity: 2, line_total: 200000, discounted_total: 180000, tier_quantity: 24 },
  { ...MEASURE, ...NO_LIST, name: '2 m de cable sin lista', unit_price: 5000, quantity: 2000, line_total: 10000, discounted_total: 9000, tier_quantity: 2 },
  { ...MEASURE, ...WITH_LIST, name: '2 m de cable a $4.500 con lista de cliente', unit_price: 4500, quantity: 2000, line_total: 9000, discounted_total: 8100, tier_quantity: 2 },
  { ...MEASURE, tier_id: BOX, pack: 20000, name: '2 rollos de 20 m de cable', unit_price: 80000, quantity: 2, line_total: 160000, discounted_total: 144000, tier_quantity: 40000 },
  { ...WEIGHED, ...NO_LIST, name: '0,5 kg sin lista', unit_price: 20000, weight: 0.5, line_total: 10000, discounted_total: 9000 },
  { ...WEIGHED, ...WITH_LIST, name: '2 kg con lista de cliente', unit_price: 18000, weight: 2, line_total: 36000, discounted_total: 32400 },
  // El peso manda: una pesada nunca es una caja, aunque su lista traiga empaque.
  { ...WEIGHED, tier_id: BOX, pack: 12, name: '0,5 kg con una lista de caja', unit_price: 18000, weight: 0.5, line_total: 9000, discounted_total: 8100 },
];
