import { PriceResolverService } from '../../../store/products/services/price-resolver.service';
import { StorefrontPriceService } from './storefront-price.service';

/** QUI-1090 (B8): la vitrina, el carrito y el checkout cobran por hora vía el resolver. */
describe('StorefrontPriceService — tipo de cobro del servicio (QUI-1090)', () => {
  const storefront = new StorefrontPriceService(new PriceResolverService());
  const product = (service_pricing_type: string) => ({
    base_price: '50000.00',
    is_on_sale: false,
    sale_price: null,
    track_inventory: false,
    product_type: 'service',
    service_pricing_type,
    service_duration_minutes: 180,
  });

  it('un servicio por hora de 3 h cobra 150.000', () => {
    const line = storefront.resolveLine({ product: product('per_hour'), quantity: 1 } as any);
    expect(line.gross_unit_price).toBe(150000);
  });

  it('un servicio por sesión cobra el precio base', () => {
    const line = storefront.resolveLine({ product: product('per_session'), quantity: 1 } as any);
    expect(line.gross_unit_price).toBe(50000);
  });
});
