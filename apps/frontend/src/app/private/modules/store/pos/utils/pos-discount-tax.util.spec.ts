import type { CartDiscount, CartItem, PromotionLineScope } from '../models/cart.model';
import { discountedCartTotals, promotionLineScope } from './pos-discount-tax.util';

/**
 * Como cajero, quiero que el descuento y el IVA que veo sean los que quedan en
 * la orden. Los montos esperados salen del código del servidor (motor de
 * promociones + `resolveGrossDiscountByLine` + `applyGrossDiscountRetax`).
 */
const line = (
  id: number,
  finalPrice: number,
  unitPrice: number,
  rates: number[],
  units = 1,
  extra: Record<string, unknown> = {},
): CartItem =>
  ({
    id: `l${id}`,
    product: {
      id: String(id),
      category_ids: [id % 2 ? 1 : 2],
      tax_assignments: rates.map((rate) => ({ tax_categories: { tax_rates: [{ rate: String(rate) }] } })),
    },
    quantity: units,
    finalPrice,
    unitPrice,
    totalPrice: Math.round(finalPrice * units * 100) / 100,
    taxAmount: 0,
    ...extra,
  }) as unknown as CartItem;

const soap = () => line(1, 11900, 10000, [0.19], 3);
const cookie = () => line(2, 5000, 5000, []);
const bread = () => line(3, 10800, 10000, [0.08], 2);

const promo = (amount: number, line_scope?: PromotionLineScope) =>
  ({ id: 'p', type: 'fixed', value: amount, amount, promotion_id: 5, line_scope }) as unknown as CartDiscount;
const coupon = (amount: number) =>
  ({ id: 'c', type: 'fixed', value: amount, amount, coupon_id: 9 }) as unknown as CartDiscount;
const manual = (amount: number) =>
  ({ id: 'm', type: 'fixed', value: amount, amount }) as unknown as CartDiscount;

describe('discountedCartTotals (igual que la orden guardada)', () => {
  const cases: Array<[string, CartItem[], CartDiscount[], [number, number, number]]> = [
    ['promoción de un producto sin IVA: el IVA de los demás no baja',
      [soap(), cookie()], [promo(1000, { product_ids: [2] })], [35000, 1000, 5700]],
    ['promoción de un producto con IVA incluido',
      [soap(), cookie(), bread()], [promo(3333, { product_ids: [1] })], [55000, 2800.84, 6767.84]],
    ['promoción de una categoría',
      [soap(), cookie(), bread()], [promo(2500, { category_ids: [1] })], [55000, 2186.43, 6986.44]],
    ['promoción de toda la orden',
      [soap(), cookie(), bread()], [promo(5000)], [55000, 4414.13, 6714.13]],
    ['cupón', [soap(), cookie(), bread()], [coupon(5000)], [55000, 4414.13, 6714.13]],
    ['descuento manual', [soap(), cookie(), bread()], [manual(5000)], [55000, 4414.13, 6714.13]],
    ['promoción de un producto y cupón juntos',
      [soap(), cookie(), bread()], [promo(1000, { product_ids: [2] }), coupon(5000)], [55000, 5404.56, 6704.56]],
    ['producto por peso',
      [line(4, 20000, 19047.62, [0.05], 1.235, { quantity: 1, weight: 1.235, is_weight_product: true }), soap()],
      [promo(1500, { product_ids: [4] })], [53523.81, 1428.57, 6804.76]],
    ['por metro, con adiciones y con precio editado',
      [
        line(5, 5950, 5000, [0.19], 2.5, { quantity: 2500, price_unit_quantity: 1000 }),
        line(6, 14280, 12000, [0.19], 1, { option_delta: 2000 }),
        line(7, 9999.99, 8403.36, [0.19], 2, { isPriceOverridden: true }),
      ],
      [promo(4001, { product_ids: [5, 6] })], [41306.72, 3362.19, 7209.45]],
    ['escala por cantidad en porcentaje',
      [bread(), soap(), cookie()], [promo(3500, { product_ids: [1, 3], tier_percentage: 7 })],
      [55000, 3061.01, 6861.01]],
    ['producto que queda gratis', [cookie(), soap()], [promo(5000, { product_ids: [2] })], [35000, 5000, 5700]],
  ];

  for (const [name, items, discounts, [subtotal, discountAmount, taxAmount]] of cases) {
    it(name, () => {
      expect(discountedCartTotals(items, discounts)).toEqual({ subtotal, discountAmount, taxAmount });
      // Cuadra con lo que se cobra (bruto − descuento). El servidor también deja
      // suelto un centavo cuando ninguna base de la línea mayor lo cierra.
      const charged = items.reduce((s, i) => s + i.totalPrice, 0) - discounts.reduce((s, d) => s + d.amount, 0);
      expect(Math.abs(subtotal - discountAmount + taxAmount - charged)).toBeLessThan(0.011);
    });
  }

  it('dos variantes del mismo producto comparten la promoción', () => {
    const items = [
      line(1, 11900, 10000, [0.19], 1, { variant_id: 10 }),
      line(1, 23800, 20000, [0.19], 1, { variant_id: 11 }),
      cookie(),
    ];
    expect(discountedCartTotals(items, [promo(3570, { product_ids: [1] })])).toEqual({
      subtotal: 35000,
      discountAmount: 3000,
      taxAmount: 5130,
    });
  });

  it('la promoción de un código reemplaza a la automática y va a sus productos', () => {
    const code = { ...promo(1000, { product_ids: [2] }), promotion_id: undefined, code_promotion_id: 8 };
    expect(discountedCartTotals([soap(), cookie()], [code]).taxAmount).toBe(5700);
  });
});

describe('promotionLineScope', () => {
  it('limita a productos o categorías, y nada si es de toda la orden', () => {
    expect(promotionLineScope({ scope: 'product', promotion_products: [{ product_id: '2' }] })).toEqual({ product_ids: [2] });
    expect(promotionLineScope({ scope: 'category', promotion_categories: [{ category_id: 4 }] })).toEqual({ category_ids: [4] });
    expect(promotionLineScope({ scope: 'order' })).toBeUndefined();
  });
});
