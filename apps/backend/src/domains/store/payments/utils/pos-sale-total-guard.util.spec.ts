import { assertSaleTotalShown } from './pos-sale-total-guard.util';

describe('assertSaleTotalShown (QUI-1435)', () => {
  const amounts = { subtotal: 20000, tax: 0, discount: 4700 };
  const promotion = (id: number, scope: string, discount_amount: number, is_auto_apply = true) => ({
    promotion_id: id, name: `P${id}`, code: null, type: 'percentage', scope, value: 10,
    is_auto_apply, discount_amount, applicable_item_ids: [],
  });
  const quote: any = {
    applied_promotions: [
      promotion(1, 'product', 1000),
      promotion(2, 'order', 2000),
      promotion(3, 'product', 500, false),
    ],
    items: [
      { product_id: 7, promotion_ids: [1, 2] },
      { product_id: 7, promotion_ids: [1, 2] },
      { product_id: 8, promotion_ids: [2, 3] },
    ],
  };
  const check = (dto: object, lines: object[] = [{ quantity: 2 }]) => () =>
    assertSaleTotalShown(dto, lines, amounts, quote);

  it('rechaza $17.100 cuando la venta vale $15.300 y dice qué promociones automáticas aplicó', () => {
    let error: any;
    try {
      check({ expected_total: 17100 })();
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ errorCode: 'POS_SALE_TOTAL_CHANGED_001' });
    const { sale } = error.getResponse().details;
    expect(sale.total).toBe(15300);
    expect(sale.promotions.map((p: any) => [p.promotion_id, p.product_ids])).toEqual([[1, [7]], [2, []]]);
    expect(sale.applied_promotion_ids).toEqual([1, 2, 3]);
  });

  it('también rechaza si la pantalla mostraba menos', () => {
    expect(check({ expected_total: 14000 })).toThrow();
  });

  it('deja pasar el total correcto, un borrador y a quien no dice qué mostraba', () => {
    expect(check({ expected_total: 15300 })).not.toThrow();
    expect(check({ expected_total: 17100, is_draft: true })).not.toThrow();
    expect(check({})).not.toThrow();
  });

  it('tolera un centavo por unidad de precio, no por milímetro', () => {
    expect(check({ expected_total: 15300.03 })).not.toThrow();
    expect(check({ expected_total: 15305 }, [{ quantity: 3000, price_unit_quantity: 1000 }])).toThrow();
  });
});
