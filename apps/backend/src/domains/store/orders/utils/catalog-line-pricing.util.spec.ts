import { resolveCatalogUnitPrice } from './catalog-line-pricing.util';

/**
 * QUI-1090 (r3 P1-A): estaciones, cargos a reserva, mesas, folios, presupuestos
 * y edición de líneas cobran con esta escalera. Un servicio `per_hour` guarda la
 * tarifa POR HORA (tras la migración) y la línea vale tarifa × horas.
 */
describe('resolveCatalogUnitPrice', () => {
  const hourly = {
    base_price: 50000,
    is_on_sale: false,
    sale_price: null,
    product_type: 'service',
    service_pricing_type: 'per_hour',
    service_duration_minutes: 180,
  };

  it('servicio por hora de 3 h a $50.000/h ⇒ $150.000', () => {
    expect(resolveCatalogUnitPrice(hourly)).toBe(150000);
  });

  it('la variante con duración propia usa sus horas sobre su override', () => {
    expect(
      resolveCatalogUnitPrice(hourly, {
        price_override: 40000,
        is_on_sale: false,
        sale_price: null,
        service_duration_minutes: 120,
      }),
    ).toBe(80000);
  });

  it('la oferta del producto también se multiplica', () => {
    expect(
      resolveCatalogUnitPrice({ ...hourly, is_on_sale: true, sale_price: 45000 }),
    ).toBe(135000);
  });

  it('un servicio de precio fijo no cambia', () => {
    expect(
      resolveCatalogUnitPrice({ ...hourly, service_pricing_type: 'fixed' }),
    ).toBe(50000);
  });

  it('un producto normal conserva la escalera de hoy (factor 1)', () => {
    const product = { base_price: 20000, is_on_sale: true, sale_price: 18000 };
    expect(resolveCatalogUnitPrice(product)).toBe(18000);
    expect(
      resolveCatalogUnitPrice(product, { price_override: 25000, is_on_sale: false, sale_price: null }),
    ).toBe(25000);
    expect(
      resolveCatalogUnitPrice(product, { price_override: 25000, is_on_sale: true, sale_price: 22000 }),
    ).toBe(22000);
    expect(resolveCatalogUnitPrice({ base_price: 20000 })).toBe(20000);
  });
});
