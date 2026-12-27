import { isPromotionCodeOrder, orderDiscountRows } from './order-discount-rows.util';

const total = (rows: ReturnType<typeof orderDiscountRows>) =>
  [...rows.promotions, ...rows.coupons, rows.other].reduce((a, b) => a + b, 0);

describe('orderDiscountRows — un solo descuento que cuadra con el total (V16)', () => {
  // 200.000 + IVA 19 %, cupón del 10 %: la orden guarda 20.000 y el cupón 23.800.
  const order = { subtotal: 200000, discount: 20000, tax: 34200 };

  it('solo cupón: toma el descuento guardado, sin otra fila', () => {
    expect(orderDiscountRows(order, [], [23800])).toEqual({ promotions: [], coupons: [20000], other: 0 });
  });

  it('sin subtotal ni impuesto a la vista: se muestra con impuesto', () => {
    expect(orderDiscountRows(order, [], [23800], true)).toEqual({ promotions: [], coupons: [23800], other: 0 });
  });

  it('promoción y cupón: cada uno con su valor y entre los dos suman el descuento', () => {
    // Promoción de 11.900 (base 10.000) y luego 10 % sobre 226.100 = 22.610 (base 19.000).
    const both = { subtotal: 200000, discount: 29000, tax: 32490 };
    expect(orderDiscountRows(both, [11900], [22610])).toEqual({
      promotions: [10000], coupons: [19000], other: 0,
    });
  });

  it('cupón y otro descuento real: cada uno con su valor', () => {
    const extra = { subtotal: 200000, discount: 25000, tax: 33250 };
    const rows = orderDiscountRows(extra, [], [23800]);
    expect(rows).toEqual({ promotions: [], coupons: [20000], other: 5000 });
    expect(orderDiscountRows(extra, [], [23800], true)).toEqual({ promotions: [], coupons: [23800], other: 5950 });
  });

  it('varias promociones: los centavos del reparto no se pierden', () => {
    const rows = orderDiscountRows({ subtotal: 100000, discount: 10000, tax: 17100 }, [3966.67, 3966.67, 3966.66], []);
    expect(total(rows)).toBeCloseTo(10000, 2);
    expect(rows.other).toBe(0);
  });

  it('sin impuesto, orden antigua o cupón del 100 %', () => {
    expect(orderDiscountRows({ subtotal: 50000, discount: 5000, tax: 0 }, [], [5000]).coupons).toEqual([5000]);
    expect(orderDiscountRows({ subtotal: 200000, discount: 23800, tax: 34200 }, [], [23800]).coupons).toEqual([23800]);
    expect(orderDiscountRows({ subtotal: 100000, discount: 100000, tax: 0 }, [], [119000])).toEqual({
      promotions: [], coupons: [100000], other: 0,
    });
  });

  it('sin promociones ni cupones el descuento sigue en su fila', () => {
    expect(orderDiscountRows(order, [], [])).toEqual({ promotions: [], coupons: [], other: 20000 });
    expect(orderDiscountRows({ ...order, discount: 0 }, [], []).other).toBe(0);
  });
});

describe('isPromotionCodeOrder — el código de una promoción no es un cupón (QUI-1435)', () => {
  const order = { coupon_id: null, coupon_code: 'MARTES10', coupon_uses: [], order_promotions: [{ promotions: { code: 'martes10 ' } }] };

  it('es de promoción solo si una promoción de la orden tiene ese código y no hay cupón', () => {
    expect(isPromotionCodeOrder(order)).toBeTrue();
    expect(isPromotionCodeOrder({ ...order, coupon_id: 9 })).toBeFalse();
    expect(isPromotionCodeOrder({ ...order, coupon_uses: [{}] })).toBeFalse();
    expect(isPromotionCodeOrder({ ...order, order_promotions: [{ promotions: { code: null } }] })).toBeFalse();
    expect(isPromotionCodeOrder({ ...order, coupon_code: null })).toBeFalse();
    expect(isPromotionCodeOrder({ coupon_code: 'DIEZ' })).toBeFalse();
  });
});
