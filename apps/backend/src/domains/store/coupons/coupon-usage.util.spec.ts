import { isUnpaidAddiOrder, releaseOrderCouponUse, retakeOrderCouponUse } from './coupon-usage.util';
import { CouponsService } from './coupons.service';

/** QUI-1406 · Un crédito que Addi no aprueba no le gasta el cupón al cliente. */
describe('coupon-usage.util', () => {
  const order = { id: 40, store_id: 3, customer_id: 9 };
  const day = 86_400_000;
  let coupon: any;
  let uses: any[];
  let tx: any;

  beforeEach(() => {
    coupon = {
      id: 5, store_id: 3, code: 'UNO', name: 'Uno', is_active: true, current_uses: 1, max_uses: 1,
      max_uses_per_customer: 1, valid_from: new Date(Date.now() - day), valid_until: new Date(Date.now() + day),
      discount_type: 'FIXED_AMOUNT', discount_value: 10, applies_to: 'ALL_PRODUCTS',
      min_purchase_amount: null, max_discount_amount: null, coupon_products: [], coupon_categories: [],
    };
    uses = [{ coupon_id: 5, order_id: 40, customer_id: 9, discount_applied: 10 }];
    tx = {
      coupon_uses: {
        findMany: jest.fn(async ({ where }: any) => uses.filter((use) => use.order_id === where.order_id)),
        count: jest.fn(async ({ where }: any) => uses.filter((use) => use.customer_id === where.customer_id).length),
        updateMany: jest.fn(async ({ where, data }: any) =>
          uses.filter((use) => use.order_id === where.order_id).forEach((use) => Object.assign(use, data)),
        ),
      },
      coupons: {
        findFirst: jest.fn(async () => coupon),
        updateMany: jest.fn(async ({ data }: any) => {
          coupon.current_uses += data.current_uses.increment ?? -data.current_uses.decrement;
        }),
      },
    };
  });

  const validate = () =>
    new CouponsService(tx).validate({ code: 'UNO', cart_subtotal: 100, customer_id: 9, items: [] } as any);

  it('un cupón de un solo uso se puede usar otra vez, y el pedido conserva su historial', async () => {
    await expect(validate()).rejects.toMatchObject({ errorCode: 'CPN_LIMIT_001' });
    await releaseOrderCouponUse(tx, order);
    await expect(validate()).resolves.toMatchObject({ valid: true });
    expect(uses).toEqual([expect.objectContaining({ order_id: 40, coupon_id: 5, discount_applied: 10 })]);
  });

  it('si la tienda reactiva ese pedido, el cupón vuelve a quedar gastado', async () => {
    await releaseOrderCouponUse(tx, order);
    await retakeOrderCouponUse(tx, order);
    expect(coupon.current_uses).toBe(1);
    expect(uses[0].customer_id).toBe(9);
    await expect(validate()).rejects.toMatchObject({ errorCode: 'CPN_LIMIT_001' });
  });

  it('un pedido sin cupón no toca contadores', async () => {
    uses = [];
    await releaseOrderCouponUse(tx, order);
    await retakeOrderCouponUse(tx, order);
    expect(tx.coupons.updateMany).not.toHaveBeenCalled();
  });

  it('solo cuenta como sin pagar un pedido de Addi que nunca recibió dinero', () => {
    const paid = (type: string, state: string, paid_at: Date | null = null) => ({
      state, paid_at, store_payment_method: { system_payment_method: { type } },
    });
    for (const state of ['pending', 'failed', 'cancelled']) {
      expect(isUnpaidAddiOrder([paid('addi', state)])).toBe(true);
    }
    expect(isUnpaidAddiOrder([paid('addi', 'succeeded', new Date())])).toBe(false);
    expect(isUnpaidAddiOrder([paid('addi', 'cancelled', new Date())])).toBe(false);
    // Aprobada tarde: tiene fecha, pero solo paga el pedido si Addi la pagó.
    const late = (status: string) => [
      { ...paid('addi', 'cancelled', new Date()), gateway_response: { late_return: { status } } },
    ];
    expect(isUnpaidAddiOrder(late('rejected'))).toBe(true);
    expect(isUnpaidAddiOrder(late('returned'))).toBe(true);
    expect(isUnpaidAddiOrder(late('kept'))).toBe(false);
    expect(isUnpaidAddiOrder([paid('addi', 'cancelled'), paid('cash', 'succeeded', new Date())])).toBe(false);
    expect(isUnpaidAddiOrder([paid('wompi', 'failed')])).toBe(false);
    expect(isUnpaidAddiOrder([])).toBe(false);
  });
});
