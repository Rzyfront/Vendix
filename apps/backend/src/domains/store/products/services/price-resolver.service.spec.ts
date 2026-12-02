import {
  PriceResolverService,
  resolveServicePriceFactor,
} from './price-resolver.service';

/**
 * QUI-1090 (B8): el tipo de cobro de un servicio decide el precio real.
 * `per_hour` multiplica el precio neto por las horas de la duración;
 * `per_session`, `package` y `subscription` cobran el precio tal cual.
 */
describe('PriceResolverService — service pricing type (QUI-1090)', () => {
  const resolver = new PriceResolverService();

  const service = (overrides: Record<string, unknown> = {}) => ({
    base_price: 50000,
    is_on_sale: false,
    sale_price: null,
    track_inventory: false,
    product_type: 'service',
    service_pricing_type: 'per_hour',
    service_duration_minutes: 180,
    ...overrides,
  });

  it('per_hour: 50.000 × 3 h = 150.000', () => {
    const result = resolver.resolvePrice({ product: service() });
    expect(result.unitPrice).toBe(150000);
    expect(result.unitBasePrice).toBe(150000);
    expect(result.unitPriceWithTax).toBe(150000);
    expect(result.compareAtPrice).toBeNull();
  });

  it('per_session: cobra el precio base', () => {
    const result = resolver.resolvePrice({
      product: service({ service_pricing_type: 'per_session' }),
    });
    expect(result.unitPrice).toBe(50000);
  });

  it('per_hour sin duración (0 o null) no multiplica', () => {
    expect(
      resolver.resolvePrice({ product: service({ service_duration_minutes: 0 }) })
        .unitPrice,
    ).toBe(50000);
    expect(
      resolver.resolvePrice({
        product: service({ service_duration_minutes: null }),
      }).unitPrice,
    ).toBe(50000);
  });

  it('el impuesto se calcula sobre el precio ya multiplicado', () => {
    const result = resolver.resolvePrice({ product: service() }, 0.19);
    expect(result.unitPrice).toBe(150000);
    expect(result.unitPriceWithTax).toBeCloseTo(178500, 6);
  });

  it('package y subscription no cambian', () => {
    for (const type of ['package', 'subscription']) {
      expect(
        resolver.resolvePrice({
          product: service({ service_pricing_type: type }),
        }).unitPrice,
      ).toBe(50000);
    }
  });

  it('un producto físico nunca se multiplica', () => {
    expect(
      resolver.resolvePrice({ product: service({ product_type: 'physical' }) })
        .unitPrice,
    ).toBe(50000);
  });

  it('caller sin campos de servicio conserva el precio de hoy', () => {
    const result = resolver.resolvePrice({
      product: {
        base_price: 50000,
        is_on_sale: false,
        sale_price: null,
        track_inventory: false,
      },
    });
    expect(result.unitPrice).toBe(50000);
  });

  it('oferta por hora: neto y compareAt se multiplican coherentes', () => {
    const result = resolver.resolvePrice({
      product: service({ is_on_sale: true, sale_price: 40000 }),
    });
    expect(result.unitPrice).toBe(120000);
    expect(result.compareAtPrice).toBe(150000);
    expect(result.unitBasePrice).toBe(150000);
  });

  it('la variante con su propio tipo y duración gana sobre el producto', () => {
    const result = resolver.resolvePrice({
      product: service({ service_pricing_type: 'per_session' }),
      variant: {
        price_override: 30000,
        is_on_sale: false,
        sale_price: null,
        track_inventory_override: null,
        service_pricing_type: 'per_hour',
        service_duration_minutes: 90,
      },
    });
    expect(result.unitPrice).toBe(45000);
  });

  it('redondea a 2 decimales', () => {
    expect(
      resolver.resolvePrice({
        product: service({ base_price: 10000, service_duration_minutes: 50 }),
      }).unitPrice,
    ).toBe(8333.33);
  });

  it('resolveServicePriceFactor: horas para per_hour, 1 en el resto', () => {
    expect(resolveServicePriceFactor(service())).toBe(3);
    expect(
      resolveServicePriceFactor(service({ service_pricing_type: 'per_session' })),
    ).toBe(1);
    expect(resolveServicePriceFactor(null)).toBe(1);
  });
});
