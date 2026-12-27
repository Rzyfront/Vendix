import { CouponsService } from './coupons.service';

const future = new Date(Date.now() + 86_400_000);
const past = new Date(Date.now() - 86_400_000);

const build = (coupon: Record<string, any>, uses: { total: number; own: number; ownCustomer?: number }) => {
  const prisma: any = {
    coupons: {
      findFirst: jest.fn().mockResolvedValue({
        id: 1, code: 'C1', name: 'C', is_active: true, valid_from: past, valid_until: future,
        discount_type: 'FIXED_AMOUNT', discount_value: 10, applies_to: 'ALL_PRODUCTS',
        min_purchase_amount: null, max_discount_amount: null, max_uses: null,
        max_uses_per_customer: null, current_uses: 0, coupon_products: [], coupon_categories: [],
        ...coupon,
      }),
    },
    coupon_uses: {
      count: jest.fn().mockImplementation(async ({ where }: any) => {
        if (where.order_id != null) return where.customer_id != null ? (uses.ownCustomer ?? uses.own) : uses.own;
        return uses.total;
      }),
    },
  };
  return new CouponsService(prisma);
};
const dto: any = { code: 'C1', cart_subtotal: 100, customer_id: 7, items: [] };

describe('CouponsService.validate — excludeOrderId (QUI-650)', () => {
  it('por defecto cuenta todos los usos (comportamiento intacto)', async () => {
    const svc = build({ max_uses: 1, current_uses: 1 }, { total: 0, own: 1 });
    await expect(svc.validate(dto)).rejects.toMatchObject({ errorCode: 'CPN_LIMIT_001' });
    const per = build({ max_uses_per_customer: 1 }, { total: 1, own: 1 });
    await expect(per.validate(dto)).rejects.toMatchObject({ errorCode: 'CPN_LIMIT_002' });
  });

  it('con excludeOrderId descuenta los usos de esa orden en el límite global y por cliente', async () => {
    const svc = build({ max_uses: 1, current_uses: 1 }, { total: 0, own: 1 });
    await expect(svc.validate(dto, { excludeOrderId: 55 })).resolves.toMatchObject({ valid: true });
    const per = build({ max_uses_per_customer: 1 }, { total: 1, own: 1 });
    await expect(per.validate(dto, { excludeOrderId: 55 })).resolves.toMatchObject({ valid: true });
    // un uso AJENO sí sigue contando
    const other = build({ max_uses: 1, current_uses: 2 }, { total: 0, own: 1 });
    await expect(other.validate(dto, { excludeOrderId: 55 })).rejects.toMatchObject({ errorCode: 'CPN_LIMIT_001' });
  });

  it('asOf: un cupón vencido hoy pero vigente a la fecha de la orden se conserva', async () => {
    const svc = build({ valid_from: new Date('2026-01-01'), valid_until: new Date('2026-02-01') }, { total: 0, own: 0 });
    await expect(svc.validate(dto)).rejects.toMatchObject({ errorCode: 'CPN_EXPIRED_001' });
    await expect(svc.validate(dto, { asOf: new Date('2026-01-15') })).resolves.toMatchObject({ valid: true });
  });

  it('L1: sin fila coupon_uses pero con el cupón en una orden no-draft, el uso del editor se descuenta de current_uses', async () => {
    const svc = build({ id: 1, max_uses: 1, current_uses: 1 }, { total: 0, own: 0 });
    await expect(svc.validate(dto, { excludeOrderId: 55 })).rejects.toMatchObject({ errorCode: 'CPN_LIMIT_001' });
    await expect(svc.validate(dto, { excludeOrderId: 55, orderCouponId: 1, orderState: 'created' })).resolves.toMatchObject({ valid: true });
    // draft: el editor no sube el contador
    await expect(svc.validate(dto, { excludeOrderId: 55, orderCouponId: 1, orderState: 'draft' })).rejects.toMatchObject({ errorCode: 'CPN_LIMIT_001' });
  });
});

describe('CouponsService.validate — cupón desactivado que la orden ya usa (QUI-650)', () => {
  const inactive = {
    id: 9, code: 'DIEZ', name: 'Diez', is_active: false, valid_from: past, valid_until: past,
    discount_type: 'PERCENTAGE', discount_value: 10, applies_to: 'ALL_PRODUCTS',
    min_purchase_amount: 1_000_000, max_discount_amount: null, max_uses: 1,
    max_uses_per_customer: 1, current_uses: 5, coupon_products: [], coupon_categories: [],
  };
  const buildInactive = (ownRows: number) => {
    const prisma: any = {
      coupons: {
        findFirst: jest.fn().mockImplementation(async ({ where }: any) =>
          where.is_active === false && where.code === inactive.code ? inactive : null,
        ),
      },
      coupon_uses: { count: jest.fn().mockResolvedValue(ownRows) },
    };
    return new CouponsService(prisma);
  };
  const keep = { excludeOrderId: 55, keepInactiveUsedByOrder: true };
  const d: any = { code: 'DIEZ', cart_subtotal: 300, customer_id: 7, items: [] };

  it('regla 1: la orden POS sin cobrar (solo orders.coupon_id, sin fila coupon_uses) lo conserva aunque esté desactivado', async () => {
    const svc = buildInactive(0);
    await expect(svc.validate(d)).rejects.toMatchObject({ errorCode: 'CPN_FIND_001' });
    await expect(svc.validate(d, { ...keep, orderCouponId: 9 })).resolves.toMatchObject({
      coupon_id: 9, kept_inactive: true, discount_amount: 30,
    });
  });

  it('regla 1: la orden con fila coupon_uses (ya cobrada) también lo conserva', async () => {
    await expect(buildInactive(1).validate(d, { ...keep, orderCouponId: null })).resolves.toMatchObject({
      coupon_id: 9, kept_inactive: true,
    });
  });

  it('regla 2: un porcentual desactivado se recalcula sobre el nuevo subtotal, no se congela en pesos', async () => {
    const svc = buildInactive(0);
    await expect(svc.validate({ ...d, cart_subtotal: 500 }, { ...keep, orderCouponId: 9 })).resolves.toMatchObject({
      discount_type: 'PERCENTAGE', discount_value: 10, discount_amount: 50,
    });
  });

  it('regla 4: un cupón desactivado que la orden NO usó sigue bloqueando', async () => {
    const svc = buildInactive(0);
    await expect(svc.validate(d, { ...keep, orderCouponId: 3 })).rejects.toMatchObject({ errorCode: 'CPN_FIND_001' });
    await expect(svc.validate(d, { keepInactiveUsedByOrder: true, orderCouponId: 9 })).rejects.toMatchObject({ errorCode: 'CPN_FIND_001' });
  });

  it('un cupón activo no expone kept_inactive (respuesta intacta)', async () => {
    const res = await build({}, { total: 0, own: 0 }).validate(dto, keep);
    expect(res).not.toHaveProperty('kept_inactive');
  });
});

describe('CouponsService.create — código compartido con promociones', () => {
  it('rechaza el código de una promoción existente (la casilla es la misma)', async () => {
    const prisma: any = {
      coupons: { findFirst: jest.fn().mockResolvedValue(null) },
      promotions: { findFirst: jest.fn().mockResolvedValue({ id: 4 }) },
      $transaction: jest.fn(),
    };
    jest
      .spyOn(require('@common/context/request-context.service').RequestContextService, 'getContext')
      .mockReturnValue({ store_id: 1 } as any);
    const svc = new CouponsService(prisma);
    await expect(
      svc.create({
        code: 'MARTES20',
        name: 'Martes',
        discount_type: 'PERCENTAGE',
        discount_value: 20,
        valid_from: past.toISOString(),
        valid_until: future.toISOString(),
      } as any),
    ).rejects.toMatchObject({
      response: { error_code: 'CPN_DUP_001', message: 'Ya existe una promoción con ese código' },
    });
    expect(prisma.promotions.findFirst.mock.calls[0][0].where).toEqual({
      code: { equals: 'MARTES20', mode: 'insensitive' },
    });
    expect(prisma.$transaction).not.toHaveBeenCalled();
  });
});

/** QUI-1435: el POS vuelve a pedir el cupón cada vez que cambia la venta. */
describe('CouponsService — recalcular el cupón en el POS (QUI-1435)', () => {
  const withOrder = (svc: CouponsService, order: any) => {
    const prisma = (svc as any).prisma;
    prisma.orders = { findFirst: jest.fn().mockResolvedValue(order) };
    return prisma;
  };

  it('al editar una orden guardada, su propio uso no agota el cupón ni se consume otro', async () => {
    const svc = build({ max_uses: 1, current_uses: 1 }, { total: 0, own: 1 });
    const prisma = withOrder(svc, { id: 55, coupon_id: 1, state: 'created' });
    await expect(svc.validateForOrder(dto, 55)).resolves.toMatchObject({ discount_amount: 10 });
    expect(prisma.coupon_uses.create).toBeUndefined();
  });

  it('una orden que no es de la tienda no exime de los límites', async () => {
    const svc = build({ max_uses: 1, current_uses: 1 }, { total: 0, own: 1 });
    withOrder(svc, null);
    await expect(svc.validateForOrder(dto, 999)).rejects.toMatchObject({ errorCode: 'CPN_LIMIT_001' });
  });

  it('cupón de categoría: completa las categorías de las líneas que llegan sin ellas', async () => {
    const svc = build(
      {
        discount_type: 'PERCENTAGE', discount_value: 10, applies_to: 'SPECIFIC_CATEGORIES',
        coupon_categories: [{ category_id: 9 }],
      },
      { total: 0, own: 0 },
    );
    (svc as any).prisma.product_categories = {
      findMany: jest.fn().mockResolvedValue([{ product_id: 1, category_id: 9 }]),
    };
    await expect(
      svc.validate({
        code: 'C1', cart_subtotal: 17900,
        items: [
          { product_id: 1, line_total: 6000 },
          { product_id: 2, category_ids: [4], line_total: 11900 },
        ],
      } as any),
    ).resolves.toMatchObject({ discount_amount: 600 });
  });

  it('sigue el monto de la venta: 10 % de $6.000 y luego de $17.900', async () => {
    const svc = build({ discount_type: 'PERCENTAGE', discount_value: 10 }, { total: 0, own: 0 });
    await expect(svc.validate({ ...dto, cart_subtotal: 6000 })).resolves.toMatchObject({ discount_amount: 600 });
    await expect(svc.validate({ ...dto, cart_subtotal: 17900 })).resolves.toMatchObject({ discount_amount: 1790 });
  });
});
