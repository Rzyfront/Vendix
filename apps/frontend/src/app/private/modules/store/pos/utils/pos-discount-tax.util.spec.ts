import { resolveLineTotals } from '@money-kernel/tax-inclusive-math';
import {
  applyGrossDiscountRetax,
  resolveGrossDiscountByLine,
  resolveGrossPromotionByLine,
} from '../../../../../../../../backend/src/domains/store/taxes/utils/order-discount-tax.util';
import type { CartDiscount, CartItem, PromotionLineScope } from '../models/cart.model';
import { cartDiscountDisplay, cartLineGross, cartPromotionByLine, discountedCartTotals, promotionLineScope } from './pos-discount-tax.util';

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
      [soap(), cookie(), bread()], [promo(2500, { category_ids: [1] })], [55000, 2181.5, 6981.5]],
    ['promoción de toda la orden',
      [soap(), cookie(), bread()], [promo(5000)], [55000, 4414.13, 6714.13]],
    ['cupón', [soap(), cookie(), bread()], [coupon(5000)], [55000, 4414.13, 6714.13]],
    ['descuento manual', [soap(), cookie(), bread()], [manual(5000)], [55000, 4414.13, 6714.13]],
    ['promoción de un producto y cupón juntos',
      [soap(), cookie(), bread()], [promo(1000, { product_ids: [2] }), coupon(5000)], [55000, 5404.56, 6704.56]],
    ['producto por peso',
      [line(4, 20000, 19047.62, [0.05], 1.235, { quantity: 1, weight: 1.235, is_weight_product: true }), soap()],
      [promo(1500, { product_ids: [4] })], [53523.81, 1428.57, 6804.76]],
    ['medio kilo y un producto con IVA: cada uno baja su 10 %',
      [line(4, 20000, 20000, [], 0.5, { quantity: 1, weight: 0.5, is_weight_product: true }), line(1, 11900, 10000, [0.19])],
      [promo(2190, { product_ids: [1, 4] })], [20000, 2000, 1710]],
    ['por metro, con adiciones y con precio editado',
      [
        line(5, 5950, 5000, [0.19], 2.5, { quantity: 2500, price_unit_quantity: 1000 }),
        line(6, 14280, 12000, [0.19], 1, { option_delta: 2000 }),
        line(7, 9999.99, 8403.36, [0.19], 2, { isPriceOverridden: true }),
      ],
      [promo(4001, { product_ids: [5, 6] })], [41306.72, 3362.19, 7209.45]],
    ['escala por cantidad en porcentaje',
      [bread(), soap(), cookie()], [promo(3500, { product_ids: [1, 3], tier_percentage: 7 })],
      [55000, 3054.1, 6854.1]],
    ['IVA incluido, $1.000 con 15 %: $850 exactos',
      [line(8, 1000, 840.34, [0.19])], [promo(150, { product_ids: [8] })], [840.34, 126.05, 135.71]],
    ['producto que queda gratis', [cookie(), soap()], [promo(5000, { product_ids: [2] })], [35000, 5000, 5700]],
  ];

  for (const [name, items, discounts, [subtotal, discountAmount, taxAmount]] of cases) {
    it(name, () => {
      expect(discountedCartTotals(items, discounts)).toEqual(
        jasmine.objectContaining({ subtotal, discountAmount, taxAmount }),
      );
      // Cuadra al centavo con lo que se cobra (bruto − descuento).
      const charged = items.reduce((s, i) => s + i.totalPrice, 0) - discounts.reduce((s, d) => s + d.amount, 0);
      expect(Math.round((subtotal - discountAmount + taxAmount) * 100)).toBe(Math.round(charged * 100));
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
      grossBeforeDiscount: 40700,
    });
  });

  it('la promoción de un código reemplaza a la automática y va a sus productos', () => {
    const code = { ...promo(1000, { product_ids: [2] }), promotion_id: undefined, code_promotion_id: 8 };
    expect(discountedCartTotals([soap(), cookie()], [code]).taxAmount).toBe(5700);
  });
});

describe('contra las funciones del servidor', () => {
  it('QUI-1404: con el producto mayor gratis y cupón, cierra igual que el servidor', () => {
    const items = [[41400, 2], [3500, 4], [2700, 5]].map(([price, units], i) =>
      line(i + 1, price, resolveLineTotals(price, [{ rate: 0.19, is_inclusive: true }]).base, [0.19], units),
    );
    const totals = discountedCartTotals(items, [promo(82800, { product_ids: [1] }), coupon(2750)]);
    expect(Math.round((totals.subtotal - totals.discountAmount + totals.taxAmount) * 100)).toBe(2475000);
  });

  it('reparte y recalcula igual en 400 carritos variados, también con un cupón que va a su producto', () => {
    let seed = 2211;
    const next = (max: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % max;
    };
    const round2 = (value: number) => Math.round((value + Number.EPSILON) * 100) / 100;
    const RATES = [[], [0.19], [0.05], [0.08], [0.19, 0.08]];

    for (let n = 0; n < 400; n++) {
      const items: CartItem[] = [];
      const server = Array.from({ length: 1 + next(5) }, (_, i) => {
        const rates = RATES[next(RATES.length)];
        const finalPrice = (100 + next(5_000_000)) / 100;
        const units = 1 + next(4);
        const unit = resolveLineTotals(finalPrice, rates.map((rate) => ({ rate, is_inclusive: true })));
        items.push(line(i + 1, finalPrice, unit.base, rates, units));
        const base = round2(unit.base * units);
        const tax = unit.taxes.reduce((total, row) => total + round2(row.amount * units), 0);
        return { base, grossOriginal: round2(base + tax), taxRows: rates.map((rate) => ({ rate })) };
      });
      const gross = server.map((row) => row.grossOriginal);
      const target = next(items.length);
      const scoped = next(2) === 1;
      const promotionTotal = round2((gross[target] * next(101)) / 100);
      const couponTotal = round2(((gross.reduce((a, b) => a + b, 0) - promotionTotal) * next(101)) / 100);
      const expected = applyGrossDiscountRetax(
        server,
        resolveGrossDiscountByLine(gross, {
          promotionTotal,
          promotionByLine: scoped ? gross.map((_, i) => (i === target ? promotionTotal : 0)) : null,
          couponTotal,
        }),
      );
      const promotion = promo(promotionTotal, scoped ? { product_ids: [target + 1] } : undefined);
      const actual = discountedCartTotals(items, [promotion, coupon(couponTotal)]);
      expect([actual.discountAmount, actual.taxAmount])
        .withContext(`carrito ${n}`)
        .toEqual([expected.totalBaseDiscount, expected.totalTax]);

      // QUI-1492: el mismo carrito con un cupón que descuenta en una sola línea.
      const promotionByLine = scoped ? gross.map((_, i) => (i === target ? promotionTotal : 0)) : null;
      const taken = resolveGrossPromotionByLine(gross, { promotionTotal, promotionByLine });
      expect(cartPromotionByLine(items, [promotion])).withContext(`promoción ${n}`).toEqual(taken);
      const gift = next(items.length);
      const wanted = round2((gross[gift] * (1 + next(130))) / 100);
      const giftTotal = round2(Math.max(0, Math.min(wanted, gross[gift] - taken[gift])));
      const own = applyGrossDiscountRetax(
        server,
        resolveGrossDiscountByLine(gross, {
          promotionTotal,
          promotionByLine,
          couponTotal: giftTotal,
          couponByLine: gross.map((_, i) => (i === gift ? wanted : 0)),
        }),
        { keepUntouchedTax: true },
      );
      const shown = discountedCartTotals(items, [
        promotion,
        { ...coupon(giftTotal), coupon_by_line: { [items[gift].id]: wanted } },
      ]);
      expect([shown.discountAmount, shown.taxAmount])
        .withContext(`cupón de un producto ${n}`)
        .toEqual([own.totalBaseDiscount, own.totalTax]);
    }
  });
});

/** QUI-1492 — Como cajero, quiero que el premio cubra su producto y no toque el resto de la cuenta. */
describe('cupón que va a su producto', () => {
  const burger = () => line(1, 22000, 20370.37, [0.08]);
  const soda = () => line(2, 8000, 6722.69, [0.19]);
  const lemonade = () => line(2, 8000, 7407.41, [0.08]);
  const reward = (amount: number) => ({ ...coupon(amount), coupon_by_line: { l1: 22000 } }) as CartDiscount;
  const twenty = promo(4400, { product_ids: [1] });
  /** Como lo valida el servidor: hasta el precio, sin pasar de lo que la promoción le dejó a la línea. */
  const covered = (items: CartItem[], promotions: CartDiscount[]) =>
    round2(Math.min(22000, cartLineGross(items[0]) - cartPromotionByLine(items, promotions)[0]));
  // Con INC incluido la caja despeja $22.000 en 20.370,37 + 1.629,62: la línea vale $21.999,99.
  const cases: Array<[string, CartItem[], CartDiscount[], number, number, number]> = [
    ['hamburguesa de regalo y gaseosa: INC 0 e IVA $1.277,31', [burger(), soda()], [], 21999.99, 1277.31, 8000],
    ['20 % en la hamburguesa: el premio descuenta $17.600', [burger(), lemonade()], [twenty], 17599.99, 592.59, 8000],
    ['10 % de toda la orden: el premio descuenta $19.800', [burger(), lemonade()], [promo(3000)], 19799.99, 533.33, 7200],
  ];
  for (const [name, items, promotions, gift, tax, paid] of cases) {
    it(name, () => {
      expect(covered(items, promotions)).toBe(gift);
      const discounts = [...promotions, reward(gift)];
      const totals = discountedCartTotals(items, discounts);
      expect(totals.taxAmount).toBe(tax);
      expect(Math.round((totals.subtotal - totals.discountAmount + tax) * 100)).toBe(paid * 100);
      // Lo que se ve por línea y por descuento suma lo mismo que el resumen.
      const shown = cartDiscountDisplay(items, discounts, totals);
      expect(shown.lineTax).toEqual({ l1: 0, l2: tax });
      const amounts = Object.values(shown.amounts).reduce((a, b) => a + b, 0);
      expect(Math.round(amounts * 100)).toBe(Math.round(totals.discountAmount * 100));
    });
  }

  it('si su producto ya no está en la venta, se reparte como cualquier cupón', () => {
    const items = [soda(), lemonade()].map((item, i) => ({ ...item, id: `x${i}` }));
    expect(discountedCartTotals(items, [reward(5000)])).toEqual(discountedCartTotals(items, [coupon(5000)]));
  });
});

describe('tienda que acumula promociones', () => {
  const auto = (amount: number, line_scope?: PromotionLineScope, extra: Partial<CartDiscount> = {}) =>
    ({ ...promo(amount, line_scope), is_auto_applied: true, ...extra }) as CartDiscount;
  // `full`: lo que descuenta el código por sí solo; `amount`: lo que agrega.
  const code = (amount: number, line_scope?: PromotionLineScope, full = amount) =>
    ({ ...promo(amount, line_scope), id: 'k', promotion_id: undefined, code_promotion_id: 8, full_amount: full }) as CartDiscount;
  const scope = (ids: number[], priority = 0) => ({ product_ids: ids, priority });
  const all = () => [soap(), cookie(), bread()];
  // Con precio editado, la caja y el motor pesan la línea por el mismo precio.
  const edited = (items: CartItem[]) => items.map((item) => ({ ...item, isPriceOverridden: true }));
  const stacking = { stacking: true };

  // [descuento, IVA] de la orden que guarda el servidor para el mismo carrito.
  const cases: Array<[string, CartItem[], CartDiscount[], object, [number, number]]> = [
    ['cada promoción baja solo el IVA de sus productos',
      [soap(), cookie()], [auto(3570, scope([1])), code(1000, scope([2]))], stacking, [4000, 5130]],
    ['con «Solo la mejor» el código reemplaza a la automática',
      [soap(), cookie()], [auto(3570, scope([1])), code(1000, scope([2]))], {}, [4570, 5700]],
    ['el código gana por prioridad la línea que comparten',
      edited(all()), [auto(4000, scope([1, 2], 5)), code(4508.6, scope([2, 3], 1), 5000)], stacking, [7647.65, 6439.05]],
    ['la automática conserva por prioridad la línea que comparten',
      edited(all()), [auto(4000, scope([1, 2], 1)), code(4060.15, scope([2, 3], 5), 5000)], stacking, [7199.2, 6439.05]],
    ['con la misma prioridad gana la que más descuenta',
      edited([soap(), cookie()]), [auto(1000, scope([2])), code(11000, scope([1, 2]), 12000)], stacking, [10319.41, 4019.41]],
    ['automática de toda la orden y código de un producto',
      edited([soap(), cookie()]), [auto(4070, undefined, { type: 'percentage', value: 10 }), code(900, scope([2]), 1000)],
      stacking, [4400, 5130]],
    ['con tope de descuento combinado (50 %) bajan las dos en proporción',
      edited([line(1, 11900, 10000, [0.19]), cookie()]),
      [auto(4500, scope([2])), code(3950, scope([1]), 9000)], stacking, [7550.56, 1000.56]],
    ['sin sumar la de toda la orden, el código de un producto la reemplaza',
      [soap(), cookie()], [auto(1000), code(2000, scope([2]))],
      { stacking: true, allowOrderStacking: false }, [3000, 5700]],
  ];
  for (const [name, items, discounts, rules, [discountAmount, taxAmount]] of cases) {
    it(name, () => {
      expect(discountedCartTotals(items, discounts, rules)).toEqual(
        jasmine.objectContaining({ discountAmount, taxAmount }),
      );
    });
  }

  it('una sola promoción da lo mismo acumulando o no', () => {
    for (const discounts of [[auto(3333, scope([1]))], [auto(5000)], [code(1000, scope([2])), coupon(500)]]) {
      expect(discountedCartTotals(all(), discounts, stacking)).toEqual(discountedCartTotals(all(), discounts));
    }
  });

  it('deja fuera las líneas con precio mayorista si la tienda las excluye', () => {
    const items = [soap(), line(1, 11900, 10000, [0.19], 1, { variant_id: 3, applied_price_tier_id: 7 }), cookie()];
    const discounts = [auto(1000, { product_ids: [1, 2] })];
    const excluded = discountedCartTotals(items, discounts, { excludeTierPricedLines: true });
    const same = discountedCartTotals([soap(), cookie()], discounts);
    expect(excluded.taxAmount).toBeCloseTo(same.taxAmount + 1900, 2);
    expect(excluded.discountAmount).toBeCloseTo(same.discountAmount, 2);
  });
});

describe('promotionLineScope', () => {
  it('limita a productos o categorías, y nada si es de toda la orden', () => {
    expect(promotionLineScope({ scope: 'product', promotion_products: [{ product_id: '2' }] })).toEqual({ product_ids: [2], priority: 0 });
    expect(promotionLineScope({ scope: 'category', priority: 3, promotion_categories: [{ category_id: 4 }] })).toEqual({ category_ids: [4], priority: 3 });
    expect(promotionLineScope({ scope: 'order' })).toBeUndefined();
  });
});

/** QUI-1472 — Como cajero, quiero ver una sola cifra del descuento, para explicarle la cuenta al cliente. */
describe('cartDiscountDisplay (lo que se ve en el carrito)', () => {
  const named = (id: string, discount: CartDiscount): CartDiscount => ({ ...discount, id });
  const show = (items: CartItem[], discounts: CartDiscount[], rules = {}) => {
    const totals = discountedCartTotals(items, discounts, rules);
    return { totals, shown: cartDiscountDisplay(items, discounts, totals, rules) };
  };
  const cents = (values: Record<string, number>) =>
    Object.values(values).reduce((total, value) => total + Math.round(value * 100), 0);

  it('5 × $10.000 con IVA 19 % y 10 %: $50.000 − $5.000 + $8.550 = $53.550', () => {
    const { totals, shown } = show([line(1, 11900, 10000, [0.19], 5)], [named('a', promo(5950))]);
    expect(totals).toEqual(jasmine.objectContaining({ subtotal: 50000, discountAmount: 5000, taxAmount: 8550 }));
    expect(shown).toEqual({ lineTax: { l1: 8550 }, amounts: { a: 5000 } });
  });

  it('dos promociones con tarifas distintas: cada una sin su propio IVA', () => {
    const { shown } = show(
      [soap(), cookie(), bread()],
      [named('a', promo(3570, { product_ids: [1] })), named('b', promo(1000, { product_ids: [2] }))],
      { stacking: true },
    );
    expect(shown).toEqual({ lineTax: { l1: 5130, l2: 0, l3: 1600 }, amounts: { a: 3000, b: 1000 } });
  });

  it('promoción y cupón: el cupón se reparte sobre lo que dejó la promoción', () => {
    const { shown } = show([soap()], [named('a', promo(3570, { product_ids: [1] })), named('c', coupon(3213))]);
    expect(shown).toEqual({ lineTax: { l1: 4617 }, amounts: { a: 3000, c: 2700 } });
  });

  it('producto por peso', () => {
    const cheese = line(4, 21000, 20000, [0.05], 0.5, { quantity: 1, weight: 0.5, is_weight_product: true });
    const { shown } = show([cheese], [named('a', promo(1050))]);
    expect(shown).toEqual({ lineTax: { l4: 450 }, amounts: { a: 1000 } });
  });

  it('sin descuento, la línea muestra su IVA de siempre', () => {
    const item = { ...soap(), taxAmount: 5700 } as CartItem;
    expect(cartDiscountDisplay([item], [], { discountAmount: 0, taxAmount: 5700 }).lineTax).toEqual({ l1: 5700 });
  });

  it('con los montos que respondió el servidor, las cifras suman los del servidor', () => {
    const shown = cartDiscountDisplay(
      [soap(), bread()],
      [named('a', promo(3000)), named('c', coupon(2000))],
      { discountAmount: 4400.01, taxAmount: 6500.03 },
    );
    expect([cents(shown.amounts), cents(shown.lineTax)]).toEqual([440001, 650003]);
  });

  it('siempre suman al centavo el descuento y el IVA del resumen', () => {
    const lists = [
      [promo(3333.33)],
      [promo(1111.11, { product_ids: [1] }), promo(777.77, { product_ids: [3] })],
      [promo(1111.11, { product_ids: [1] }), promo(777.77), coupon(999.99), manual(123.45)],
      [promo(17000, { product_ids: [1, 3] }), coupon(45300)],
    ];
    for (const rules of [{}, { stacking: true }]) {
      for (const list of lists) {
        const { totals, shown } = show([soap(), cookie(), bread()], list.map((d, i) => named(`d${i}`, d)), rules);
        expect(cents(shown.amounts)).toBe(Math.round(totals.discountAmount * 100));
        expect(cents(shown.lineTax)).toBe(Math.round(totals.taxAmount * 100));
        expect(Object.values(shown.amounts).every((value) => value >= 0)).toBeTrue();
      }
    }
  });
});
