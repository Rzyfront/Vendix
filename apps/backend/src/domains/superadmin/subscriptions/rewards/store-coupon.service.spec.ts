import { StoreCouponService } from './store-coupon.service';

describe('StoreCouponService (QUI-1531)', () => {
  const dates = {
    period_end: new Date('2027-01-29T15:00:00Z'),
    next_billing_at: null,
    cancels_at: new Date('2027-01-29T15:00:00Z'),
  };
  const setup = (result: object, current: object | null = null) => {
    const promotional = {
      validateCoupon: jest.fn(async () => result),
      couponInTheWay: jest.fn(async (..._args: unknown[]) => current),
      datesWithCoupon: jest.fn(async (..._args: unknown[]) => dates),
      applyCoupon: jest.fn(async () => undefined),
    };
    return { promotional, service: new StoreCouponService(promotional as any) };
  };

  it('agrega el cupón sin acortar lo ya pagado ni tocar la renovación o la cancelación', async () => {
    const t = setup({
      valid: true,
      plan: { id: 99, name: 'Bienvenida', description: null, promo_priority: 0 },
      duration_days: 30,
      expires_at: null,
    });
    expect(await t.service.apply(5, 'HOLA', 3)).toMatchObject({
      name: 'Bienvenida',
      duration_days: 30,
      ...dates,
    });
    expect(t.promotional.datesWithCoupon).toHaveBeenCalledWith(5, 99);
    expect(t.promotional.applyCoupon).toHaveBeenCalledWith(5, 'HOLA', 3, {
      keepPaidPeriod: true,
      keepRenewalChoice: true,
      rejectOpenInvoice: true,
      rejectCouponInTheWay: true,
    });
  });

  it.each([
    [new Date('2027-01-29T15:00:00Z'), 'vigente hasta el 29 de enero de 2027'],
    [null, 'ya tiene el cupón «Amigos»'],
  ])('no dice «agregado» si la tienda se queda con el cupón que tenía', async (until, text) => {
    const t = setup(
      { valid: true, plan: { name: 'Bienvenida', description: null, promo_priority: 0 } },
      { name: 'Amigos', until },
    );
    for (const run of [
      () => t.service.check(5, 'HOLA'),
      () => t.service.apply(5, 'HOLA', 3),
    ]) {
      await expect(run()).rejects.toMatchObject({
        errorCode: 'PROMO_001',
        message: expect.stringContaining(text),
      });
    }
    expect(t.promotional.couponInTheWay).toHaveBeenCalledWith(5, 0);
    expect(t.promotional.applyCoupon).not.toHaveBeenCalled();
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
