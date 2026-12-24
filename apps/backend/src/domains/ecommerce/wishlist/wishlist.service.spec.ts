import { RequestContextService } from '@common/context/request-context.service';
import { WishlistService } from './wishlist.service';

const s3 = {
  signUrl: async (key?: string) => (key ? `https://firmada/${key}` : undefined),
};

// QUI-1090 r4 (P2-A): la lista de deseos muestra el precio real de un servicio
// por hora (tarifa × horas); productos normales y servicios no por hora quedan
// exactamente igual (regla F).
describe('WishlistService — precio del servicio por hora', () => {
  const build = (product: any, product_variant: any = null) => {
    const prisma = {
      wishlists: {
        findFirst: jest.fn().mockResolvedValue({
          id: 1,
          wishlist_items: [
            {
              id: 10,
              product_id: product.id,
              product_variant_id: product_variant?.id ?? null,
              added_at: new Date('2026-12-01T00:00:00Z'),
              product: { product_images: [], ...product },
              product_variant,
            },
          ],
        }),
      },
    };
    return new WishlistService(prisma as any, s3 as any);
  };

  it('servicio per_hour de 180 min a 50.000/h muestra 150.000', async () => {
    const res = await build({
      id: 7,
      product_type: 'service',
      service_pricing_type: 'per_hour',
      service_duration_minutes: 180,
      base_price: 50000,
    }).getWishlist();

    expect(res.items[0].product.final_price).toBe(150000);
    expect(res.items[0].product.base_price).toBe(50000);
  });

  it('la variante por hora con precio propio también aplica el factor', async () => {
    const res = await build(
      {
        id: 7,
        product_type: 'service',
        service_pricing_type: 'per_hour',
        service_duration_minutes: 60,
        base_price: 50000,
      },
      { id: 3, name: 'Larga', service_duration_minutes: 120, price_override: 40000 },
    ).getWishlist();

    expect(res.items[0].variant?.final_price).toBe(80000);
  });

  it('entrega la foto con enlace firmado, no la ruta interna', async () => {
    const res = await build({
      id: 9,
      base_price: 1000,
      product_images: [{ image_url: 'org/1/products/a.webp' }],
    }).getWishlist();
    expect(res.items[0].product.image_url).toBe('https://firmada/org/1/products/a.webp');

    const without = await build({ id: 9, base_price: 1000 }).getWishlist();
    expect(without.items[0].product.image_url).toBeNull();
  });

  it('regla F: un producto normal y un servicio no por hora muestran su precio', async () => {
    const normal = await build({ id: 8, product_type: 'physical', base_price: 120000 }).getWishlist();
    expect(normal.items[0].product.final_price).toBe(120000);

    const fixed = await build({
      id: 9,
      product_type: 'service',
      service_pricing_type: 'fixed',
      service_duration_minutes: 180,
      base_price: 50000,
    }).getWishlist();
    expect(fixed.items[0].product.final_price).toBe(50000);
  });
});

describe('WishlistService — «Permitir sobreventa» (QUI-1363)', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([[true, 0, null], [true, 3, null], [false, 0, 0], [false, 3, 3]])(
    'sobreventa=%s con %s unidades publica %s',
    async (allow_negative_stock, stock_quantity, expected) => {
      jest.spyOn(RequestContextService, 'getStoreId').mockReturnValue(10);
      const prisma = {
        store_settings: { findFirst: jest.fn().mockResolvedValue({ settings: { inventory: { allow_negative_stock } } }) },
        wishlists: {
          findFirst: jest.fn().mockResolvedValue({
            id: 1,
            wishlist_items: [{ id: 1, product_id: 7, product: { id: 7, base_price: 10, stock_quantity, product_images: [] } }],
          }),
        },
      };
      const res = await new WishlistService(prisma as any, s3 as any).getWishlist();
      expect(res.items[0].product.stock_quantity).toBe(expected);
    },
  );
});
