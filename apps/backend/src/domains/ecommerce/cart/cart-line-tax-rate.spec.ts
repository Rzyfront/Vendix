import { CartService } from './cart.service';
import { StorefrontPriceService } from '../shared/services/storefront-price.service';

/**
 * QUI-1227 · S3: cada línea del carrito trae la tasa total de impuesto del
 * producto, para que el detalle del carrito pueda mostrar «Impuestos
 * incluidos» cuando la tienda lo activa.
 */
describe('CartService — tax_rate por línea (QUI-1227)', () => {
  function build() {
    const service = new CartService(
      {} as never,
      { signUrl: jest.fn().mockResolvedValue(null), signThumbnailUrl: jest.fn().mockResolvedValue(null) } as never,
      {} as never,
      {} as never,
      new StorefrontPriceService({} as never),
      {} as never,
      {} as never,
      {} as never,
    );
    jest.spyOn(service as any, 'listSaleUnitsForProducts').mockResolvedValue(new Map());
    jest.spyOn(service as any, 'pickSaleUnitForLine').mockReturnValue(null);
    return service;
  }

  const line = (taxRates: number[]) => ({
    id: 1,
    product_id: 10,
    product_variant_id: null,
    quantity: 2,
    unit_price: 11900,
    product: {
      name: 'Café',
      slug: 'cafe',
      sku: 'C1',
      product_images: [],
      product_tax_assignments: taxRates.length
        ? [{ tax_categories: { tax_rates: taxRates.map((rate) => ({ rate })) } }]
        : [],
    },
    product_variant: null,
  });

  it('suma las tasas del producto en `tax_rate` (0.19 = 19 %)', async () => {
    const res = await (build() as any).mapCartToResponse({
      id: 5,
      currency: 'COP',
      subtotal: 23800,
      cart_items: [line([0.19])],
    });
    expect(res.items[0].tax_rate).toBeCloseTo(0.19);
  });

  it('producto sin impuestos: `tax_rate` 0', async () => {
    const res = await (build() as any).mapCartToResponse({
      id: 5,
      currency: 'COP',
      subtotal: 23800,
      cart_items: [line([])],
    });
    expect(res.items[0].tax_rate).toBe(0);
  });
});
