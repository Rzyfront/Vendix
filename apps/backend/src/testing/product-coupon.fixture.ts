/**
 * QUI-1492 — cupón que regala un producto, como lo responderá
 * `CouponsService.validate` cuando existan los premios de fidelidad: descuenta
 * hasta `price` en la línea del producto, nunca más que lo que le dejó la
 * promoción, y dice cuánto en cada ítem recibido. Hoy ningún cupón real lo hace.
 */
export function productCouponValidation(productId: number, price: number) {
  return async (dto: {
    code: string;
    items: Array<{ product_id: number; line_total: number; promotion_discount?: number }>;
  }) => {
    const index = dto.items.findIndex((item) => Number(item.product_id) === productId);
    const discount_by_line = dto.items.map((item, i) =>
      i === index
        ? Math.min(
            price,
            Math.round((item.line_total - (item.promotion_discount ?? 0)) * 100) / 100,
          )
        : 0,
    );
    return {
      valid: true as const,
      coupon_id: 9,
      code: dto.code,
      name: 'Premio',
      discount_type: 'FIXED_AMOUNT',
      discount_value: price,
      discount_amount: discount_by_line.reduce((a, b) => a + b, 0),
      min_purchase_amount: null,
      max_discount_amount: null,
      discount_by_line,
    };
  };
}

const row = (rate: number, tax_amount: number, tax_type: string) => ({
  tax_rate: rate, tax_amount, tax_type, tax_rate_id: 1, tax_name: tax_type, is_inclusive: true, is_compound: false,
});

/** Productos del ejemplo aprobado, con el impuesto incluido en el precio. */
export const COUPON_PRODUCTS = {
  burger: { product_id: 1, gross: 22000, base: 20370.37, tax: row(0.08, 1629.63, 'inc') },
  lemonade: { product_id: 2, gross: 8000, base: 7407.41, tax: row(0.08, 592.59, 'inc') },
  soda: { product_id: 3, gross: 8000, base: 6722.69, tax: row(0.19, 1277.31, 'iva') },
};
export type CouponProduct = (typeof COUPON_PRODUCTS)[keyof typeof COUPON_PRODUCTS];

/** Cotización del motor con lo que descuenta en cada línea. */
export const couponPromotionQuote = (byLine: number[], scope: 'product' | 'order' = 'product') => {
  const total = byLine.reduce((a, b) => a + b, 0);
  return {
    total_discount: total,
    applied_promotions: total ? [{ promotion_id: 5, scope, discount_amount: total }] : [],
    items: byLine.map((promotion_discount, line_id) => ({ line_id, promotion_discount })),
    order_promotions_snapshot: total ? [{ promotion_id: 5, discount_amount: total }] : [],
  };
};

export const { burger, lemonade, soda } = COUPON_PRODUCTS;

/**
 * Ejemplos aprobados: hamburguesa de $22.000 de regalo. `paid` es lo que paga el
 * cliente; `tax`, el impuesto que declara la orden.
 */
export const PRODUCT_COUPON_CASES: Array<{
  name: string;
  lines: CouponProduct[];
  quote: ReturnType<typeof couponPromotionQuote>;
  /** Lo que descuenta el cupón, ya limitado. */
  coupon: number;
  paid: number;
  tax: number;
  lineTaxes: number[];
}> = [
  {
    name: 'gaseosa con IVA 19 %: INC 0 e IVA $1.277,31',
    lines: [burger, soda], quote: couponPromotionQuote([0, 0]),
    coupon: 22000, paid: 8000, tax: 1277.31, lineTaxes: [0, 1277.31],
  },
  {
    name: '20 % en la hamburguesa y limonada: premio $17.600 y paga $8.000',
    lines: [burger, lemonade], quote: couponPromotionQuote([4400, 0]),
    coupon: 17600, paid: 8000, tax: 592.59, lineTaxes: [0, 592.59],
  },
  {
    name: '10 % de toda la orden y limonada: premio $19.800 y paga $7.200',
    lines: [burger, lemonade], quote: couponPromotionQuote([2200, 800], 'order'),
    coupon: 19800, paid: 7200, tax: 533.33, lineTaxes: [0, 533.33],
  },
];
