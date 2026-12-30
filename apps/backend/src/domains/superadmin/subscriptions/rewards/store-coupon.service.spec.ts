import { StoreCouponService } from './store-coupon.service';

describe('StoreCouponService (QUI-1531)', () => {
  const setup = (result: object) => {
    const promotional = {
      validateCoupon: jest.fn(async () => result),
      applyCoupon: jest.fn(async () => undefined),
    };
    return { promotional, service: new StoreCouponService(promotional as any) };
  };

  it('agrega el cupón sin acortar lo ya pagado', async () => {
    const t = setup({
      valid: true,
      plan: { name: 'Bienvenida', description: null },
      duration_days: 30,
      expires_at: null,
    });
    expect(await t.service.apply(5, 'HOLA', 3)).toMatchObject({
      name: 'Bienvenida',
      duration_days: 30,
    });
    expect(t.promotional.applyCoupon).toHaveBeenCalledWith(5, 'HOLA', 3, {
      keepPaidPeriod: true,
    });
  });

  it('explica por qué no se puede usar y no aplica nada', async () => {
    const t = setup({ valid: false, reason: 'expired' });
    await expect(t.service.apply(5, 'HOLA', 3)).rejects.toMatchObject({
      errorCode: 'PROMO_001',
      message: expect.stringContaining('venció'),
    });
    expect(t.promotional.applyCoupon).not.toHaveBeenCalled();
  });
});
