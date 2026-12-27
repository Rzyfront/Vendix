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
