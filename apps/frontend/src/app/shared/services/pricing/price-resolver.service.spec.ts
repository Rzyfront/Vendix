import { PriceResolverService } from './price-resolver.service';
import { ProductLike } from './types';

/**
 * El POS y el admin calculan el precio de tarifa con este resolver; el backend
 * lo recalcula con `applyTierAdjustment`. Si el frontend sigue leyendo solo
 * `discount_percentage`, una tarifa de precio fijo se cotiza al precio base y
 * el cobro choca con el backend. Spec: odd/tasks/price-tier-adjustments-customers.md S1, S2, S9.
 */
describe('PriceResolverService.resolveWithTier — tipos de ajuste', () => {
  const service = new PriceResolverService();
  const product: ProductLike = {
    id: '1',
    base_price: 10000,
    is_on_sale: false,
    sale_price: null,
    track_inventory: false,
    has_multiple_price_tiers: true,
  };
  const tier = (over: Record<string, unknown>) => ({
    id: 4,
    name: 'Mayorista',
    discount_percentage: 0,
    ...over,
  });

  it('la tarifa histórica sigue aplicando su porcentaje de descuento', () => {
    const r = service.resolveWithTier(product, undefined, tier({ discount_percentage: 15 }), []);
    expect(r.unitPrice).toBe(8500);
  });

  it('precio fijo: todos valen 10.000 sin importar su precio', () => {
    const r = service.resolveWithTier(
      { ...product, base_price: 4500 },
      undefined,
      tier({ adjustment_type: 'fixed_price', adjustment_value: 10000 }),
      [],
    );
    expect(r.unitPrice).toBe(10000);
  });

  it('monto adicional por paquete se suma una vez', () => {
    const r = service.resolveWithTier(
      { ...product, base_price: 1000 },
      undefined,
      tier({
        adjustment_type: 'fixed_amount_surcharge',
        adjustment_value: 100,
        amount_scope: 'per_package',
        units_per_package: 12,
      }),
      [],
    );
    expect(r.unitPrice).toBe(12100);
  });

  it('el precio propio del producto sigue ganando sobre la regla', () => {
    const r = service.resolveWithTier(
      product,
      undefined,
      tier({ adjustment_type: 'fixed_price', adjustment_value: 10000 }),
      [{ price_tier_id: 4, variant_id: null, override_price: 7000 } as any],
    );
    expect(r.unitPrice).toBe(7000);
  });
});

/**
 * QUI-1090 (P1-4): el servicio por hora multiplica el neto por las horas, igual
 * que el resolver del backend; sin campos de servicio el precio no cambia.
 */
describe('PriceResolverService — factor de servicio por hora', () => {
  const service = new PriceResolverService();
  const sala: ProductLike = {
    id: '1',
    base_price: 50000,
    is_on_sale: false,
    sale_price: null,
    track_inventory: false,
    has_multiple_price_tiers: true,
    product_type: 'service',
    service_pricing_type: 'per_hour',
    service_duration_minutes: 180,
  };

  it('resolve multiplica base, neto y oferta por las horas', () => {
    const r = service.resolve({ ...sala, is_on_sale: true, sale_price: 40000 });
    expect(r.unitBasePrice).toBe(150000);
    expect(r.unitPrice).toBe(120000);
    expect(r.compareAtPrice).toBe(150000);
  });

  it('resolve sin campos de servicio conserva el precio de hoy', () => {
    const r = service.resolve({ ...sala, product_type: null, service_pricing_type: null });
    expect(r.unitPrice).toBe(50000);
  });

  it('un servicio con duración < 60 min redondea a 2 decimales', () => {
    const r = service.resolve({ ...sala, service_duration_minutes: 45 });
    expect(r.unitPrice).toBe(37500);
  });

  it('la variante con duración propia manda sobre la del producto', () => {
    const variant = {
      id: '5',
      price_override: null,
      is_on_sale: false,
      sale_price: null,
      track_inventory_override: null,
      service_duration_minutes: 120,
    };
    expect(service.resolve(sala, variant).unitPrice).toBe(100000);
  });

  it('resolveWithTier aplica la regla sobre el neto ya multiplicado', () => {
    const tier = { id: 4, name: 'Cliente', discount_percentage: 10 };
    const r = service.resolveWithTier(sala, undefined, tier, []);
    expect(r.unitBasePrice).toBe(150000);
    expect(r.unitPrice).toBe(135000);
  });

  it('el override de tramo es el precio completo y no se multiplica', () => {
    const tier = { id: 4, name: 'Cliente', discount_percentage: 0 };
    const r = service.resolveWithTier(sala, undefined, tier, [
      { variant_id: null, override_price: 120000 },
    ]);
    expect(r.unitPrice).toBe(120000);
  });
});
