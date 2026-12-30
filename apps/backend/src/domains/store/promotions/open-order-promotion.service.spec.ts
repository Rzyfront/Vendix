import { persistedLineToPromotionQuoteItem, retaxOpenOrderLines } from './open-order-promotion.util';
import { OpenOrderPromotionService } from './open-order-promotion.service';
import { CouponsService } from '../coupons/coupons.service';

describe('OpenOrderPromotionService.registerAppliedInTx — traza de la promo al dividir', () => {
  const line = {
    id: 1,
    product_id: 501,
    product_variant_id: null,
    quantity: 2,
    total_price: 55555.56,
    final_unit_price: 30000,
    order_item_taxes: [],
  };

  function setup(discountAmount: number, snapshot: any[], quoteError?: Error) {
    const engine = {
      quoteDiscounts: jest.fn(async () => {
        if (quoteError) throw quoteError;
        return {
          total_discount: snapshot.reduce((s, p) => s + p.discount_amount, 0),
          order_promotions_snapshot: snapshot,
        };
      }),
      applyPromotion: jest.fn(async () => undefined),
    };
    const tx = {
      orders: {
        findFirst: jest.fn(async () => ({ customer_id: 8, discount_amount: discountAmount })),
      },
      order_items: { findMany: jest.fn(async () => [line]) },
      order_promotions: { findMany: jest.fn(async () => []) },
      product_categories: { findMany: jest.fn(async () => []) },
    };
    const service = new OpenOrderPromotionService(engine as any);
    return { service, engine, tx };
  }

  it('registra cada promo aplicada con su monto y el cliente, dentro de la misma transacción', async () => {
    const { service, engine, tx } = setup(16666.67, [
      { promotion_id: 9, discount_amount: 18000 },
      { promotion_id: 10, discount_amount: 0 },
    ]);
    await expect(service.registerAppliedInTx(tx, 22748)).resolves.toBe(1);
    expect(engine.applyPromotion).toHaveBeenCalledTimes(1);
    expect(engine.applyPromotion).toHaveBeenCalledWith(22748, 9, 18000, 8, tx);
    expect(engine.quoteDiscounts).toHaveBeenCalledWith(
      expect.objectContaining({ exclude_order_id: 22748, customer_id: 8 }),
    );
  });

  it('sin descuento persistido no cotiza ni registra nada', async () => {
    const { service, engine, tx } = setup(0, [{ promotion_id: 9, discount_amount: 18000 }]);
    await expect(service.registerAppliedInTx(tx, 22748)).resolves.toBe(0);
    expect(engine.quoteDiscounts).not.toHaveBeenCalled();
    expect(engine.applyPromotion).not.toHaveBeenCalled();
  });

  it('si el motor falla no rompe la división (degrada a sin registro)', async () => {
    const { service, engine, tx } = setup(16666.67, [], new Error('motor caído'));
    await expect(service.registerAppliedInTx(tx, 22748)).resolves.toBe(0);
    expect(engine.applyPromotion).not.toHaveBeenCalled();
  });
});

describe('persistedLineToPromotionQuoteItem — línea de balanza (QUI-1435)', () => {
  const weighed = { product_id: 5, quantity: 1, weight: '0.500', total_price: '10000', stock_units_consumed: 500 };

  it('lleva el peso y el precio del kilo, y no cuenta los gramos como paquetes', () => {
    expect(persistedLineToPromotionQuoteItem({ ...weighed, final_unit_price: '20000' }, 0)).toMatchObject({
      unit_price: 20000, quantity: 1, weight: 0.5, stock_units_consumed: null,
    });
  });

  it('una caja lleva sus unidades; una lista de cliente no lleva ninguna', () => {
    const saved = { product_id: 5, applied_price_tier_id: 6, final_unit_price: '4500' };
    expect(persistedLineToPromotionQuoteItem({ ...saved, quantity: 2, stock_units_consumed: 24 }, 0))
      .toMatchObject({ stock_units_consumed: 24 });
    expect(persistedLineToPromotionQuoteItem(
      { ...saved, quantity: 2000, price_unit_quantity: 1000, total_price: '9000', stock_units_consumed: null }, 0,
    )).toMatchObject({ stock_units_consumed: null });
  });

  it('sin precio final guardado, el del kilo sale del total entre el peso', () => {
    expect(persistedLineToPromotionQuoteItem(weighed, 0)).toMatchObject({ unit_price: 20000, weight: 0.5 });
  });
});

describe('retaxOpenOrderLines — solo escribe lo que cambia (QUI-1396)', () => {
  const line = (id: number, over: Record<string, unknown> = {}) => ({
    id,
    quantity: 1,
    total_price: '1000',
    tax_amount_item: '190',
    discount_amount: '0',
    order_item_taxes: [{ id: id * 10, tax_rate: '0.19', tax_amount: '190' }],
    ...over,
  });
  const client = () => ({
    order_items: { update: jest.fn().mockResolvedValue({}) },
    order_item_taxes: { update: jest.fn().mockResolvedValue({}) },
  });

  it('sin descuento: no toca las líneas en 0 y deja 0 explícito en la que tiene NULL', async () => {
    const tx = client();
    const res = await retaxOpenOrderLines(tx, [line(1), line(2, { discount_amount: null })], [], 0);
    expect(tx.order_items.update).toHaveBeenCalledTimes(1);
    expect(tx.order_items.update).toHaveBeenCalledWith({
      where: { id: 2 },
      data: { discount_amount: 0 },
    });
    expect(res).toEqual({ tax_amount: 380, discount_amount_base: 0 });
  });

  it('promo que deja de aplicar: restituye el impuesto y borra el descuento', async () => {
    const tx = client();
    await retaxOpenOrderLines(
      tx,
      [line(1, { discount_amount: '100', tax_amount_item: '171', order_item_taxes: [{ id: 10, tax_rate: '0.19', tax_amount: '171' }] })],
      [],
      0,
    );
    expect(tx.order_item_taxes.update).toHaveBeenCalledWith({ where: { id: 10 }, data: { tax_amount: 190 } });
    expect(tx.order_items.update).toHaveBeenCalledWith({
      where: { id: 1 },
      data: { discount_amount: 0, tax_amount_item: 190 },
    });
  });

  it('con descuento: la primera vez escribe y la segunda, igual, no escribe nada', async () => {
    const split = { promotionTotal: 119, couponTotal: 0, promotionByLine: [119, 0] };
    const lines: any[] = [line(1), line(2)];
    const first = client();
    first.order_items.update.mockImplementation(({ where, data }: any) =>
      Promise.resolve(Object.assign(lines.find((l) => l.id === where.id), data)),
    );
    first.order_item_taxes.update.mockImplementation(({ where, data }: any) =>
      Promise.resolve(Object.assign(lines.flatMap((l) => l.order_item_taxes).find((t: any) => t.id === where.id), data)),
    );
    const a = await retaxOpenOrderLines(first, lines, [], 119, split);
    expect(first.order_items.update).toHaveBeenCalledTimes(1);
    expect(first.order_item_taxes.update).toHaveBeenCalledTimes(1);
    const second = client();
    const b = await retaxOpenOrderLines(second, lines, [], 119, split);
    expect(second.order_items.update).not.toHaveBeenCalled();
    expect(second.order_item_taxes.update).not.toHaveBeenCalled();
    expect(b).toEqual(a);
  });

  // Cuenta de mesa u orden reabierta: 3 × $1.000 con IVA incluido.
  const inclusive = (over: Record<string, unknown> = {}) =>
    line(1, {
      quantity: 3, unit_price: '840.34', final_unit_price: '1000', total_price: '2521.02',
      tax_amount_item: '159.66', order_item_taxes: [{ id: 10, tax_rate: '0.19', tax_amount: '478.98' }],
      ...over,
    });

  it('QUI-1404: 3 × $1.000 con IVA incluido y 10 % queda en $2.700, no en $2.700,01', async () => {
    const res = await retaxOpenOrderLines(client(), [inclusive()], [], 300);
    expect(Math.round((2521.02 - res.discount_amount_base + res.tax_amount) * 100)).toBe(270000);
  });

  it('QUI-1404: al quitar la promoción vuelve a $3.000, no a $3.000,01', async () => {
    const tx = client();
    const discounted = inclusive({
      discount_amount: '252.1', order_item_taxes: [{ id: 10, tax_rate: '0.19', tax_amount: '431.08' }],
    });
    const res = await retaxOpenOrderLines(tx, [discounted], [], 0);
    expect(res).toEqual({ tax_amount: 478.98, discount_amount_base: 0 });
    expect(tx.order_item_taxes.update).toHaveBeenCalledWith({ where: { id: 10 }, data: { tax_amount: 478.98 } });
  });
});

describe('cupón de la mesa al cancelar un producto entregado (QUI-1440)', () => {
  const ORDER = 100;
  const coupon = (over: object = {}) => ({
    id: 3, code: 'DIEZ', name: 'Diez', discount_type: 'PERCENTAGE', discount_value: 10, is_active: true,
    min_purchase_amount: null, max_discount_amount: null, max_uses: null, max_uses_per_customer: null,
    current_uses: 0, valid_from: new Date(0), valid_until: new Date(Date.now() + 86_400_000),
    applies_to: 'ALL_PRODUCTS', coupon_products: [], coupon_categories: [], ...over,
  });
  /** Quedan 20.000 y 40.000 con IVA incluido; el cupón ya estaba repartido. */
  const setup = (row: any, promotion = 0) => {
    const line = (id: number, gross: number) => {
      const base = Math.round((gross / 1.19) * 100) / 100;
      return {
        id, product_id: 500 + id, quantity: 1, total_price: base, final_unit_price: gross, discount_amount: base / 10,
        tax_amount_item: 0, order_item_taxes: [{ id: id * 10, tax_rate: 0.19, tax_amount: (gross - base) * 0.9 }],
      };
    };
    const lines: any[] = [line(1, 20000), line(2, 40000)];
    const order: any = {
      customer_id: null, state: 'draft', coupon_id: 3, coupon_code: 'DIEZ',
      discount_amount: lines[0].discount_amount + lines[1].discount_amount,
    };
    const tx = {
      orders: { findFirst: jest.fn(async () => order) },
      // El cupón de la orden no es un premio de fidelidad.
      coupons: { findFirst: jest.fn(async () => null) },
      order_items: {
        findMany: jest.fn(async () => lines.map((l) => ({ ...l, order_item_taxes: l.order_item_taxes.map((r: any) => ({ ...r })) }))),
        update: jest.fn(async ({ where, data }: any) => { Object.assign(lines.find((l) => l.id === where.id), data); }),
      },
      order_item_taxes: { update: jest.fn(async () => undefined) },
      order_promotions: { findMany: jest.fn(async () => []) },
      product_categories: { findMany: jest.fn(async () => []) },
    };
    const engine = {
      quoteDiscounts: jest.fn(async () => ({
        total_discount: promotion, items: [], applied_promotions: [], order_promotions_snapshot: [],
      })),
    };
    const coupons = new CouponsService({
      coupons: { findFirst: jest.fn(async () => row) }, coupon_uses: { count: jest.fn(async () => 0) },
    } as any);
    return { tx, order, service: new OpenOrderPromotionService(engine as any, coupons) };
  };
  const keep = async (h: ReturnType<typeof setup>) => {
    const keepCoupon = await h.service.readAppliedCouponInTx(h.tx, ORDER);
    expect(h.tx.order_items.update).not.toHaveBeenCalled();
    return h.service.repriceInTx(h.tx, ORDER, { keepCoupon });
  };

  it('porcentaje: los demás conservan su 10 %', async () => {
    const result = await keep(setup(coupon()));
    expect(result.coupon).toEqual({ code: 'DIEZ', discount: 6000, lost: null });
    expect(result.items_total).toBeCloseTo(54000, 1);
  });

  it('valor fijo: se reparte completo entre lo que queda', async () => {
    const result = await keep(setup(coupon({ discount_type: 'FIXED_AMOUNT', discount_value: 5000 })));
    expect(result.coupon?.discount).toBe(5000);
    expect(result.items_total).toBeCloseTo(55000, 1);
  });

  it.each([
    ['no llega a la compra mínima', { min_purchase_amount: 70000 }, 'CPN_MIN_001'],
    ['ya venció', { valid_until: new Date(1) }, 'CPN_EXPIRED_001'],
    ['lo que queda no es del cupón', { applies_to: 'SPECIFIC_PRODUCTS', coupon_products: [{ product_id: 9 }] }, 'CPN_APPLY_001'],
  ])('%s: dice que se pierde', async (_label, over, error_code) => {
    const result = await keep(setup(coupon(over)));
    expect(result.coupon).toMatchObject({ discount: 0, lost: { error_code } });
    expect(result.items_total).toBeCloseTo(60000, 1);
  });

  it('sin pedirlo, recotizar sigue como siempre: sin cupón', async () => {
    const h = setup(coupon());
    const result = await h.service.repriceInTx(h.tx, ORDER);
    expect(result).not.toHaveProperty('coupon');
    expect(result.discount_amount).toBe(0);
  });

  it('QUI-1492: una cuenta sin cupón no consulta los cupones', async () => {
    const h = setup(coupon());
    h.order.coupon_id = null;
    h.order.coupon_code = null;
    await h.service.repriceInTx(h.tx, ORDER);
    expect(h.tx.coupons.findFirst).not.toHaveBeenCalled();
  });

  it('el código quedó en la orden pero su descuento ya no: no se revive', async () => {
    const h = setup(coupon(), 6000);
    const { discount_amount } = await h.service.repriceInTx(h.tx, ORDER);
    h.order.discount_amount = discount_amount;
    await expect(h.service.readAppliedCouponInTx(h.tx, ORDER)).resolves.toBeNull();
  });
});
