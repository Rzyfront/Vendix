jest.mock('../../../email/services/email-branding.service', () => ({ EmailBrandingService: class {} }));

import { TemplateTokenResolver } from './template-token-resolver.service';

// QUI-1131 · `{{promotion.*}}` is filled with a real coupon of the store.
describe('TemplateTokenResolver · coupon (QUI-1131)', () => {
  function build(coupon: Record<string, unknown> | null) {
    const prisma = {
      stores: {
        findFirst: jest.fn().mockResolvedValue({
          name: 'Tienda Sol',
          logo_url: null,
          organizations: { email: 'hola@sol.co', phone: '300', website: null },
          addresses: [],
          store_settings: { settings: { general: { currency: 'COP' } } },
        }),
      },
      coupons: { findFirst: jest.fn().mockResolvedValue(coupon) },
    };
    const branding = { getStoreEcommerceUrl: jest.fn().mockResolvedValue('https://sol.vendix.com') };
    const assets = { urlFor: jest.fn((key: string) => `https://x/${key}`) };
    return {
      resolver: new TemplateTokenResolver(prisma as never, branding as never, assets as never),
      prisma,
    };
  }

  it('fills code, discount, validity and the store link from the coupon of the same store', async () => {
    const { resolver, prisma } = build({
      code: 'NAVIDAD20',
      name: 'Navidad',
      discount_type: 'PERCENTAGE',
      discount_value: '20.00',
      valid_until: new Date('2026-12-31T15:00:00Z'),
    });
    const data = await resolver.resolve(3, { coupon_id: 77 });
    expect(prisma.coupons.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 77, store_id: 3 } }),
    );
    expect(data.promotion).toEqual({
      name: 'Navidad',
      code: 'NAVIDAD20',
      discount: '20 %',
      valid_until: '31 de diciembre de 2026',
      url: 'https://sol.vendix.com',
    });
  });

  it('a fixed-amount coupon shows money; a coupon of another store fills nothing', async () => {
    const fixed = build({
      code: 'MENOS10',
      name: 'Diez mil',
      discount_type: 'FIXED_AMOUNT',
      discount_value: '10000',
      valid_until: new Date('2026-12-31T15:00:00Z'),
    });
    const data = await fixed.resolver.resolve(3, { coupon_id: 78 });
    expect((data.promotion as Record<string, string>).discount).toMatch(/10\.000/);

    const foreign = build(null);
    await expect(foreign.resolver.resolve(3, { coupon_id: 99 })).resolves.toMatchObject({ promotion: {} });
  });

  it('without a coupon, promotion stays empty (readable defaults)', async () => {
    const { resolver, prisma } = build(null);
    await expect(resolver.resolve(3, {})).resolves.toMatchObject({ promotion: {} });
    expect(prisma.coupons.findFirst).not.toHaveBeenCalled();
  });
});
