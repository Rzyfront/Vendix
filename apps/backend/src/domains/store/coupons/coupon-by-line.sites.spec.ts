import { Logger } from '@nestjs/common';
import { CheckoutService } from '../../ecommerce/checkout/checkout.service';
import { OrdersService } from '../orders/orders.service';
import { PaymentsService } from '../payments/payments.service';
import { OpenOrderPromotionService } from '../promotions/open-order-promotion.service';
import {
  PRODUCT_COUPON_CASES,
  burger,
  productCouponValidation,
  type CouponProduct,
} from '../../../testing/product-coupon.fixture';
import { couponDiscountByLine } from './coupon-line-discount.util';

/**
 * QUI-1492 — como cliente, quiero que el premio cubra su producto y no toque lo
 * demás, para pagar lo mismo en la caja, la mesa y la tienda en línea.
 *
 * El cambio de productos, el editor y el cupón sobre una orden guardada prueban
 * los mismos ejemplos en sus propios specs.
 */
type Case = (typeof PRODUCT_COUPON_CASES)[number];
type Result = { coupon: number; paid: number; tax: number; lineTaxes: number[] };

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const baseOf = (lines: CouponProduct[]) => lines.reduce((s, l) => s + l.base, 0);
const saved = (line: CouponProduct, i: number) => ({
  id: 70 + i, product_id: line.product_id, product_variant_id: null, quantity: 1, unit_price: line.base,
  final_unit_price: line.gross, total_price: line.base, tax_amount_item: line.tax.tax_amount, discount_amount: 0,
  order_item_taxes: [{ id: 700 + i, ...line.tax }],
});
const dtoItem = (line: CouponProduct) => ({
  product_id: line.product_id, product_name: 'Producto', quantity: 1, final_unit_price: line.gross, unit_price: line.base,
});
const validateMock = () => jest.fn(productCouponValidation(burger.product_id, burger.gross));
const couponOf = async (validate: jest.Mock) =>
  (await validate.mock.results.at(-1)!.value).discount_amount as number;

const payments = (test: Case) => {
  const svc: any = Object.create(PaymentsService.prototype);
  svc.logger = new Logger('spec');
  svc.couponsService = { validate: validateMock() };
  svc.promotionEngine = { resolveDiscountCode: jest.fn().mockResolvedValue({ kind: 'none' }) };
  jest.spyOn(svc, 'calculatePosPromotionQuote').mockResolvedValue(test.quote);
  jest.spyOn(svc, 'orderHasSerializedItems').mockResolvedValue(false);
  jest.spyOn(svc, 'generateOrderNumber').mockResolvedValue('POS-41');
  svc.taxes_service = { loadProductTaxAssignments: jest.fn().mockResolvedValue(new Map()) };
  svc.prisma = { orders: { findFirst: jest.fn().mockResolvedValue({ coupon_id: 9 }) } };
  return svc;
};

/** Cobra en la caja: una venta nueva, o la orden guardada si llega `orderId`. */
const chargePos = async (test: Case, orderId?: number): Promise<Result> => {
  const svc = payments(test);
  const rows = test.lines.map((line) => ({
    ...saved(line, 0), id: undefined, order_item_taxes: { create: [{ ...line.tax }] },
  }));
  let next = 0;
  jest.spyOn(svc, 'buildPosOrderItem').mockImplementation(async () => rows[next++]);
  const order = { id: 41, order_number: 'POS-41', state: 'draft', subtotal_amount: baseOf(test.lines), tax_amount: 0 };
  const stored = test.lines.map(saved);
  const write = ({ data }: any) =>
    Promise.resolve({ ...order, ...data, id: 41, store_id: 1, order_items: [], stores: { id: 1 } });
  const tx: any = {
    $queryRaw: jest.fn().mockResolvedValue([{ id: 41, state: 'draft' }]),
    table_sessions: { findFirst: jest.fn().mockResolvedValue(null) },
    orders: {
      findFirst: jest.fn().mockResolvedValue(orderId ? order : null),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn(write),
      create: jest.fn(write),
    },
    payments: { findFirst: jest.fn().mockResolvedValue(null) },
    refunds: { findFirst: jest.fn().mockResolvedValue(null) },
    bookings: { updateMany: jest.fn() },
    // En otro orden que `dto.items`: cada descuento tiene que hallar su línea.
    order_items: {
      findMany: jest.fn().mockResolvedValue([...stored].reverse()),
      update: jest.fn(),
      createManyAndReturn: jest.fn(async ({ data }: any) => data.map((_: unknown, i: number) => ({ id: 70 + i }))),
    },
    order_item_options: { count: jest.fn().mockResolvedValue(0) },
    order_item_taxes: {
      createMany: jest.fn(),
      update: jest.fn(async ({ where, data }: any) => {
        stored.flatMap((l) => l.order_item_taxes).find((t) => t.id === where.id)!.tax_amount = data.tax_amount;
      }),
    },
    stores: { findUnique: jest.fn().mockResolvedValue({ industries: ['retail'] }) },
    products: { findMany: jest.fn().mockResolvedValue([]) },
    order_promotions: { findMany: jest.fn().mockResolvedValue([]), upsert: jest.fn(), deleteMany: jest.fn() },
    promotions: { updateMany: jest.fn(), update: jest.fn() },
  };
  await svc.createOrUpdateOrderFromPos(
    tx,
    {
      store_id: 1, order_id: orderId, currency: 'COP', delivery_type: 'direct_delivery', coupon_code: 'PREMIO',
      is_draft: !orderId, requires_payment: !!orderId, items: test.lines.map(dtoItem),
    },
    { id: 1, roles: ['super_admin'] },
  );
  const { data } = (orderId ? tx.orders.update : tx.orders.create).mock.calls[0][0];
  return {
    coupon: await couponOf(svc.couponsService.validate),
    paid: Number(data.grand_total),
    tax: Number(data.tax_amount),
    lineTaxes: orderId
      ? stored.map((l) => l.order_item_taxes[0].tax_amount)
      : rows.map((r) => r.order_item_taxes.create[0].tax_amount),
  };
};

/** Cuenta abierta de la mesa, que conserva su cupón al recotizar. */
const openTable = async (test: Case): Promise<Result> => {
  const lines = test.lines.map(saved);
  const tx: any = {
    orders: { findFirst: jest.fn().mockResolvedValue({ customer_id: null }) },
    order_items: { findMany: jest.fn().mockResolvedValue(lines), update: jest.fn() },
    order_item_taxes: {
      update: jest.fn(async ({ where, data }: any) => {
        lines.flatMap((l) => l.order_item_taxes).find((t) => t.id === where.id)!.tax_amount = data.tax_amount;
      }),
    },
    order_promotions: { findMany: jest.fn().mockResolvedValue([]) },
    product_categories: { findMany: jest.fn().mockResolvedValue([]) },
  };
  const result = await new OpenOrderPromotionService(
    { quoteDiscounts: jest.fn().mockResolvedValue(test.quote) } as any,
    { validate: validateMock() } as any,
  ).repriceInTx(tx, 41, { keepCoupon: { id: 9, code: 'PREMIO', state: 'draft' } });
  return {
    coupon: result.coupon!.discount,
    paid: result.items_total,
    tax: result.tax_amount,
    lineTaxes: lines.map((l) => l.order_item_taxes[0].tax_amount),
  };
};

/** Tienda en línea: el cupón recibe la línea ya rebajada por la promoción. */
const onlineStore = async (test: Case): Promise<Result> => {
  const svc: any = Object.create(CheckoutService.prototype);
  svc.store_prisma = { product_categories: { findMany: jest.fn().mockResolvedValue([]) } };
  svc.couponsService = { validate: validateMock() };
  svc.promotionEngine = {
    resolveDiscountCode: jest.fn().mockResolvedValue({ kind: 'none' }),
    quoteDiscounts: jest.fn().mockResolvedValue({
      ...test.quote,
      promotional_subtotal: test.lines.reduce((s, l) => s + l.gross, 0) - test.quote.total_discount,
      items: test.quote.items.map((item, i) => ({
        ...item,
        product_id: test.lines[i].product_id,
        final_line_total: test.lines[i].gross - item.promotion_discount,
      })),
    }),
  };
  const discounts = await svc.resolveCheckoutDiscounts({
    items: test.lines.map((l) => ({ product_id: l.product_id, product_variant_id: null, quantity: 1, net_price: l.gross })),
    customerId: null,
    couponCode: 'PREMIO',
  });
  const result = svc.resolveCheckoutLineDiscounts(
    test.lines.map((l) => ({
      quantity: 1, total_net: l.base, total_tax: l.tax.tax_amount,
      item_taxes: [{ rate: l.tax.tax_rate, amount: l.tax.tax_amount, tax_type: l.tax.tax_type }],
    })),
    discounts,
  );
  return {
    coupon: discounts.coupon_discount,
    paid: round2(baseOf(test.lines) + result.total_tax - result.total_base_discount),
    tax: result.total_tax,
    lineTaxes: result.lines.map((l: any) => l.tax_amounts[0]),
  };
};

describe('cupón que va a su producto (QUI-1492)', () => {
  const sites: Array<[string, (test: Case) => Promise<Result>]> = [
    ['caja, venta nueva', (test) => chargePos(test)],
    ['caja, orden guardada', (test) => chargePos(test, 41)],
    ['mesa abierta', openTable],
    ['tienda en línea', onlineStore],
  ];
  describe.each(PRODUCT_COUPON_CASES)('$name', (test) => {
    it.each(sites)('%s', async (_site, run) => {
      const { coupon, paid, tax, lineTaxes } = test;
      expect(await run(test)).toEqual({ coupon, paid, tax, lineTaxes });
    });
  });

  it('cierre de mesa: el cupón va a la línea nueva aunque la cuenta ya tenga otras', async () => {
    const svc = payments(PRODUCT_COUPON_CASES[0]);
    const info = await svc.calculatePosCouponDiscount(
      { coupon_code: 'PREMIO', items: [{ product_name: 'Bolsa', quantity: 1, unit_price: 100 }, dtoItem(burger)] },
      30100, 4400, null, [100, 22000], [0, 4400],
    );
    // El ítem libre no viaja al cupón, pero cuenta para ubicar la línea.
    expect(info).toMatchObject({ discount_amount: 17600, discount_by_item: [0, 17600] });
  });

  it('sin desglose, la respuesta y el reparto quedan como hoy', async () => {
    const svc = payments(PRODUCT_COUPON_CASES[0]);
    svc.couponsService.validate = jest.fn().mockResolvedValue({ coupon_id: 9, code: 'DIEZ', discount_amount: 3000 });
    const info = await svc.calculatePosCouponDiscount(
      { coupon_code: 'DIEZ', items: [dtoItem(burger)] }, 30000, 0, null, [22000], [0],
    );
    expect(info).toEqual({ coupon_id: 9, coupon_code: 'DIEZ', discount_amount: 3000 });
  });
});

describe('couponDiscountByLine', () => {
  it('lleva cada ítem a su línea; sin desglose o sin ubicar un descuento, null', () => {
    expect(couponDiscountByLine([0, 500], 3, (i) => i + 1)).toEqual([0, 0, 500]);
    expect(couponDiscountByLine(undefined, 2, (i) => i)).toBeNull();
    expect(couponDiscountByLine([0, 0], 2, (i) => i)).toBeNull();
    expect(couponDiscountByLine([500], 2, () => null)).toBeNull();
    expect(couponDiscountByLine([0, 500], 2, (i) => (i === 0 ? null : 1))).toEqual([0, 500]);
  });
});

/** El editor, el cambio de productos y el cupón sobre una orden usan este mismo plan de líneas. */
describe('plan de líneas de la orden', () => {
  it.each(PRODUCT_COUPON_CASES)('$name', (test) => {
    const orders: any = Object.create(OrdersService.prototype);
    const result = orders.applyGrossDiscountToPlannedLines(
      test.lines.map((l) => ({
        unit_price: l.base, final_unit_price: l.gross, total_price: l.base, tax_rate: l.tax.tax_rate,
        tax_amount_item: l.tax.tax_amount, line_tax_total: l.tax.tax_amount, taxes: [{ ...l.tax }], source: 'catalog',
      })),
      test.quote.total_discount + test.coupon,
      {
        promotionTotal: test.quote.total_discount,
        promotionByLine: test.quote.applied_promotions[0]?.scope === 'product'
          ? test.quote.items.map((i) => i.promotion_discount)
          : null,
        couponTotal: test.coupon,
        couponByLine: [test.coupon, 0],
      },
    );
    expect(result.tax).toBe(test.tax);
    expect(round2(baseOf(test.lines) + result.tax - result.baseDiscount)).toBe(test.paid);
  });
});
