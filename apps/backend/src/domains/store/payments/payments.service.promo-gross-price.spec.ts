import { Logger } from '@nestjs/common';
import { PaymentsService } from './payments.service';
import { PromotionEngineService } from '../promotions/promotion-engine/promotion-engine.service';
import { persistedLineToPromotionQuoteItem } from '../promotions/open-order-promotion.util';

/**
 * QUI-1404 — como cajero, quiero cobrar el mismo total que veo en pantalla.
 *
 * 3 jabones de $10.000 + IVA 19 % con 10 % de descuento y una galleta de
 * $5.000: la pantalla muestra $37.130. La caja manda el precio SIN IVA, y el
 * motor calculaba el porcentaje sobre ese precio ($37.700). Aquí corre el motor
 * real con las líneas que arma el servidor.
 */
describe('PaymentsService — promoción sobre el precio con IVA (QUI-1404)', () => {
  const promotion = (overrides: Record<string, unknown> = {}) => ({
    id: 1,
    name: 'Jabón 10 %',
    code: null,
    type: 'percentage',
    value: 10,
    rule_type: 'flat',
    scope: 'product',
    min_purchase_amount: null,
    max_discount_amount: null,
    usage_limit: null,
    usage_count: 0,
    per_customer_limit: null,
    is_auto_apply: true,
    priority: 0,
    active_weekdays: [],
    promotion_products: [{ product_id: 1 }],
    promotion_categories: [],
    promotion_quantity_tiers: [],
    ...overrides,
  });

  /** Línea recién armada por el servidor (`buildPosOrderItem`). */
  const soap = (isInclusive: boolean): any => ({
    quantity: 3,
    final_unit_price: 11900,
    total_price: 30000,
    tax_amount_item: 1900,
    order_item_taxes: {
      create: [
        {
          tax_rate: 0.19,
          tax_amount: 5700,
          tax_type: 'iva',
          tax_rate_id: 1,
          tax_name: 'IVA 19%',
          is_inclusive: isInclusive,
        },
      ],
    },
  });
  const cookie = (): any => ({
    quantity: 1,
    final_unit_price: 5000,
    total_price: 5000,
    tax_amount_item: 0,
    order_item_taxes: { create: [] as any[] },
  });
  /** Lo que manda la caja: sin `final_unit_price`, porque nadie editó el precio. */
  const dtoItems = (soapPrice: number) => [
    { product_id: 1, product_name: 'Jabón', quantity: 3, unit_price: soapPrice },
    { product_id: 2, product_name: 'Galleta', quantity: 1, unit_price: 5000 },
  ];

  const service = (promotions: unknown[], settings: Record<string, unknown> = {}): any => {
    const svc = Object.create(PaymentsService.prototype);
    svc.logger = new Logger('spec');
    svc.promotionEngine = new PromotionEngineService({
      promotions: { findMany: jest.fn().mockResolvedValue(promotions) },
      order_promotions: {
        findMany: jest.fn().mockResolvedValue([]),
        groupBy: jest.fn().mockResolvedValue([]),
      },
      products: { findMany: jest.fn().mockResolvedValue([]) },
      store_settings: {
        findFirst: jest.fn().mockResolvedValue({ settings: { promotions: settings } }),
      },
    } as any);
    return svc;
  };

  /** Venta nueva: cotiza, reparte y devuelve lo que queda en la orden. */
  const charge = async (svc: any, items: any[], lines: any[], coupon = 0) => {
    const quote = await svc.calculatePosPromotionQuote({ items }, null, undefined, lines);
    const split = svc.buildPosDiscountSplit(quote, coupon, lines.length, (i: number) => i);
    const { tax_amount, discount_amount_base } = svc.retaxPosOrderItemsAfterDiscount(
      lines,
      quote.total_discount + coupon,
      split,
    );
    const subtotal = lines.reduce((sum, line) => sum + line.total_price, 0);
    return {
      promotion: quote.total_discount,
      discount: discount_amount_base,
      tax: tax_amount,
      total: subtotal + tax_amount - discount_amount_base,
    };
  };

  const expected = { promotion: 3570, discount: 3000, tax: 5130, total: 37130 };

  it('IVA sumado al precio: cobra los $37.130 de la pantalla', async () => {
    await expect(
      charge(service([promotion()]), dtoItems(10000), [soap(false), cookie()]),
    ).resolves.toEqual(expected);
  });

  it('IVA incluido en el precio: sigue en $37.130', async () => {
    await expect(
      charge(service([promotion()]), dtoItems(11900), [soap(true), cookie()]),
    ).resolves.toEqual(expected);
  });

  it('IVA incluido, $1.000 con 15 %: la orden queda en $850 y no en $850,01', async () => {
    const line = {
      quantity: 1,
      final_unit_price: 1000,
      total_price: 840.34,
      tax_amount_item: 159.66,
      order_item_taxes: { create: [{ tax_rate: 0.19, tax_amount: 159.66, tax_type: 'iva', is_inclusive: true }] },
    };
    const result = await charge(
      service([promotion({ value: 15 })]),
      [{ product_id: 1, product_name: 'Jabón', quantity: 1, unit_price: 1000 }],
      [line],
    );
    expect(Math.round(result.total * 100)).toBe(85000);
    // La línea suma lo mismo que la cabecera: de ahí lee la factura.
    expect(line).toMatchObject({ discount_amount: 126.05, tax_amount_item: 135.71 });
    expect(line.order_item_taxes.create[0].tax_amount).toBe(135.71);
  });

  it('orden adoptada: cobra el precio y el peso de la línea guardada', async () => {
    const svc = service([promotion()]);
    const quote = jest.spyOn(svc.promotionEngine, 'quoteDiscounts');
    svc.promotionEngine.resolveDiscountCode = jest.fn().mockResolvedValue({ kind: 'none' });
    jest.spyOn(svc, 'orderHasSerializedItems').mockResolvedValue(false);
    jest.spyOn(svc, 'buildPosOrderItem').mockResolvedValue({
      quantity: 1, final_unit_price: 9999, total_price: 9999, order_item_taxes: { create: [] },
    });
    jest.spyOn(svc, 'calculatePosCouponDiscount').mockResolvedValue({
      coupon_id: null, coupon_code: null, discount_amount: 0,
    });
    // 2,5 kg de queso a $20.000 + IVA el kilo.
    const saved = {
      id: 70, product_id: 1, product_variant_id: null, quantity: 1, weight: 2.5,
      final_unit_price: 23800, total_price: 50000, tax_amount_item: 9500, discount_amount: 0,
      order_item_taxes: [{ id: 700, tax_rate: 0.19, tax_amount: 9500, tax_type: 'iva' }],
    };
    const order = { id: 41, order_number: 'POS-41', state: 'draft', subtotal_amount: 50000, tax_amount: 9500 };
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 41, state: 'draft' }]),
      table_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn().mockResolvedValue(order),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockImplementation(({ data }: any) =>
          Promise.resolve({ ...order, ...data, id: 41, store_id: 1, order_items: [], stores: { id: 1 } }),
        ),
      },
      payments: { findFirst: jest.fn().mockResolvedValue(null) },
      refunds: { findFirst: jest.fn().mockResolvedValue(null) },
      bookings: { updateMany: jest.fn() },
      order_items: { findMany: jest.fn().mockResolvedValue([saved]), update: jest.fn() },
      order_item_options: { count: jest.fn().mockResolvedValue(0) },
      order_item_taxes: { update: jest.fn() },
      stores: { findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
      products: { findMany: jest.fn().mockResolvedValue([]) },
      order_promotions: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn(), deleteMany: jest.fn() },
      promotions: { updateMany: jest.fn(), update: jest.fn() },
    };
    await svc.createOrUpdateOrderFromPos(
      tx,
      {
        store_id: 1, order_id: 41, currency: 'COP', requires_payment: true, delivery_type: 'direct_delivery',
        // Lo que muestra la pantalla: si no fuera lo que se registra, no se cobraría.
        expected_total: 53550,
        items: [{ product_id: 1, product_name: 'Queso', quantity: 1, weight: 2.5, unit_price: 20000 }],
      },
      { id: 1, roles: ['super_admin'] },
    );

    expect((quote.mock.calls[0][0] as any).items[0]).toMatchObject({ unit_price: 23800, weight: 2.5 });
    // 10 % de $59.500.
    expect(tx.orders.update.mock.calls[0][0].data).toMatchObject({
      discount_amount: 5000, tax_amount: 8550, grand_total: 53550,
    });
  });

  /**
   * QUI-1501 — como cajero, quiero cobrar a crédito o con envío una orden de
   * $50.000 con $20.000 cancelados y que me cobre los $30.000 vigentes.
   */
  it.each([
    ['a crédito', { requires_payment: false, delivery_type: 'direct_delivery' }, 0],
    ['con envío', { requires_payment: true, delivery_type: 'home_delivery', shipping_cost: 8000 }, 8000],
  ])('orden guardada con un producto cancelado, %s: el IVA cancelado no se cobra', async (_name, sale, shipping) => {
    const svc = service([]);
    svc.promotionEngine.resolveDiscountCode = jest.fn().mockResolvedValue({ kind: 'none' });
    const serialized = jest.spyOn(svc, 'orderHasSerializedItems').mockResolvedValue(false);
    jest.spyOn(svc, 'buildPosOrderItem').mockResolvedValue({
      quantity: 1, final_unit_price: 30000, total_price: 25210.08, order_item_taxes: { create: [] },
    });
    jest.spyOn(svc, 'calculatePosCouponDiscount').mockResolvedValue({
      coupon_id: null, coupon_code: null, discount_amount: 0,
    });
    // La tarifa y su impuesto tienen sus propias pruebas (shipping-tax).
    jest.spyOn(svc, 'posPersistedShippingGuard').mockResolvedValue({});
    jest.spyOn(svc, 'resolvePosShippingTax').mockResolvedValue({
      gross_cost: shipping, snapshot: {}, is_inclusive: null, rate_id: null, manual_audit: null,
    });
    const row = (id: number, gross: number, base: number, cancelled_at: Date | null) => ({
      id, product_id: 1, product_variant_id: null, quantity: 1, cancelled_at,
      final_unit_price: gross, total_price: base, tax_amount_item: gross - base, discount_amount: 0,
      order_item_taxes: [{ id: id * 10, tax_rate: 0.19, tax_amount: gross - base, tax_type: 'iva', is_inclusive: true }],
    });
    const rows = [row(70, 20000, 16806.72, new Date('2026-12-29')), row(71, 30000, 25210.08, null)];
    // Se comporta como la base: solo aparta lo cancelado si la consulta lo pide.
    const read = (where: any) => rows.filter((r) => where?.cancelled_at !== null || !r.cancelled_at);
    const order = { id: 41, order_number: 'POS-41', state: 'draft', subtotal_amount: 25210.08, tax_amount: 4789.92 };
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 41, state: 'draft' }]),
      table_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
      orders: {
        findFirst: jest.fn().mockResolvedValue(order),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockImplementation(({ data, include }: any) =>
          Promise.resolve({
            ...order, ...data, id: 41, store_id: 1, order_items: read(include?.order_items?.where), stores: { id: 1 },
          }),
        ),
      },
      payments: { findFirst: jest.fn().mockResolvedValue(null) },
      refunds: { findFirst: jest.fn().mockResolvedValue(null) },
      bookings: { updateMany: jest.fn() },
      order_items: { findMany: jest.fn().mockImplementation(({ where }: any) => Promise.resolve(read(where))), update: jest.fn() },
      order_item_options: { count: jest.fn().mockResolvedValue(0) },
      order_item_taxes: { update: jest.fn() },
      stores: { findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
      products: { findMany: jest.fn().mockResolvedValue([]) },
      order_promotions: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn(), deleteMany: jest.fn() },
      promotions: { updateMany: jest.fn(), update: jest.fn() },
    };
    const result = await svc.createOrUpdateOrderFromPos(
      tx,
      {
        store_id: 1, order_id: 41, currency: 'COP', expected_total: 30000, ...sale,
        items: [{ product_id: 1, product_name: 'Jabón', quantity: 1, unit_price: 25210.08 }],
      },
      { id: 1, roles: ['super_admin'] },
    );

    expect(tx.orders.update.mock.calls[0][0].data).toMatchObject({
      tax_amount: 4789.92, grand_total: 30000 + shipping,
    });
    // Seriales, inventario y reservas de estación leen estas líneas.
    expect(result.order.order_items.map((line: any) => line.id)).toEqual([71]);
    expect(serialized).toHaveBeenCalledWith(tx, [{ product_id: 1 }]);
  });

  /** QUI-1533 — como dueño, quiero que la orden diga por qué canal entró. */
  it.each([
    ['en la caja', {}, 'pos'],
    ['desde un chat de la Bandeja', { chat_origin: { conversation_id: 31 } }, 'whatsapp'],
  ])('orden nueva %s: queda con su canal', async (_name, origin, channel) => {
    const svc = service([]);
    svc.promotionEngine.resolveDiscountCode = jest.fn().mockResolvedValue({ kind: 'none' });
    jest.spyOn(svc, 'orderHasSerializedItems').mockResolvedValue(false);
    jest.spyOn(svc, 'generateOrderNumber').mockResolvedValue('ORD-1');
    jest.spyOn(svc, 'buildPosOrderItem').mockResolvedValue({
      quantity: 1, final_unit_price: 5000, total_price: 5000, tax_amount_item: 0, order_item_taxes: { create: [] },
    });
    jest.spyOn(svc, 'calculatePosCouponDiscount').mockResolvedValue({
      coupon_id: null, coupon_code: null, discount_amount: 0,
    });
    const created: any[] = [];
    const tx: any = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      orders: {
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockImplementation(({ data }: any) => {
          created.push(data);
          return Promise.reject(new Error('basta con ver lo que se guarda'));
        }),
      },
      stores: { findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
      products: { findMany: jest.fn().mockResolvedValue([]) },
      product_variants: { findMany: jest.fn().mockResolvedValue([]) },
    };
    await expect(
      svc.createOrUpdateOrderFromPos(
        tx,
        {
          store_id: 1, currency: 'COP', requires_payment: false, delivery_type: 'direct_delivery', ...origin,
          items: [{ product_id: 2, product_name: 'Galleta', quantity: 1, unit_price: 5000 }],
        },
        { id: 1, roles: ['super_admin'] },
      ),
    ).rejects.toThrow('basta con ver lo que se guarda');
    expect(created[0]).toMatchObject({ channel, created_by_user_id: 1 });
  });

  it('tienda que acumula, dos automáticas: $36.130', async () => {
    const cookiePromo = promotion({
      id: 2,
      type: 'fixed_amount',
      value: 1000,
      promotion_products: [{ product_id: 2 }],
    });
    await expect(
      charge(
        service([promotion(), cookiePromo], { evaluation_strategy: 'stacking_groups' }),
        dtoItems(10000),
        [soap(false), cookie()],
      ),
    ).resolves.toEqual({ promotion: 4570, discount: 4000, tax: 5130, total: 36130 });
  });

  it('toda la orden: 10 % de $40.700', async () => {
    const result = await charge(
      service([promotion({ scope: 'order' })]),
      dtoItems(10000),
      [soap(false), cookie()],
    );
    expect(result).toEqual({ promotion: 4070, discount: 3500, tax: 5130, total: 36630 });
  });

  it('con cupón del 10 % sobre lo que queda: $33.417', async () => {
    const result = await charge(
      service([promotion()]),
      dtoItems(10000),
      [soap(false), cookie()],
      3713,
    );
    expect(result.total).toBeCloseTo(33417, 2);
  });

  it('producto por peso: el porcentaje va sobre todo el peso, no sobre un kilo', async () => {
    const quote = await service([promotion()]).calculatePosPromotionQuote(
      { items: [{ product_id: 1, product_name: 'Queso', quantity: 1, weight: 2.5, unit_price: 20000 }] },
      null,
      undefined,
      [{ quantity: 1, weight: 2.5, final_unit_price: 23800, total_price: 50000 }],
    );
    expect(quote.total_discount).toBe(5950);
  });

  it('cuenta de mesa: la línea guardada y la que se agrega al cobrar valen lo mismo', async () => {
    const saved = {
      ...soap(false),
      id: 9,
      product_id: 1,
      order_item_taxes: soap(false).order_item_taxes.create,
    };
    const quote = await service([promotion()]).calculatePosPromotionQuote(
      { items: dtoItems(10000).slice(0, 1) },
      null,
      { items: [persistedLineToPromotionQuoteItem(saved, 0)!], lineOffset: 1 },
      [soap(false)],
    );
    expect(quote.items.map((item: any) => item.promotion_discount)).toEqual([3570, 3570]);
  });
});
