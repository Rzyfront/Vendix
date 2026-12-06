import {
  isFreeService,
  isFreeServiceOnlyOrder,
  showsFreeServiceLabel,
} from './free-service.util';

describe('isFreeService (QUI-1160)', () => {
  it('un servicio de precio 0 es «Sin costo»', () => {
    expect(isFreeService({ product_type: 'service', price: 0 })).toBe(true);
    expect(isFreeService({ product_type: 'service', price: '0.00' })).toBe(
      true,
    );
  });

  it('un producto de precio 0 NO es «Sin costo» (precio sin configurar)', () => {
    expect(isFreeService({ product_type: 'physical', price: 0 })).toBe(false);
    expect(isFreeService({ product_type: 'prepared', price: 0 })).toBe(false);
  });

  it('un servicio con precio, negativo o sin precio cargado no es «Sin costo»', () => {
    expect(isFreeService({ product_type: 'service', price: 35000 })).toBe(
      false,
    );
    expect(isFreeService({ product_type: 'service', price: -1 })).toBe(false);
    expect(isFreeService({ product_type: 'service', price: null })).toBe(false);
    expect(isFreeService({ product_type: 'service' })).toBe(false);
    expect(isFreeService(null)).toBe(false);
  });
});

describe('isFreeServiceOnlyOrder (QUI-1160, PR #1683 P2-4)', () => {
  const service = { product: { product_type: 'service' } };
  const physical = { product: { product_type: 'physical' } };

  it('un pedido de $0 solo de servicios salta la pasarela', () => {
    expect(isFreeServiceOnlyOrder(0, [service])).toBe(true);
    expect(isFreeServiceOnlyOrder('0.00', [service, service])).toBe(true);
  });

  it('un pedido de $0 con un producto (cupón del 100 %) sigue el flujo de antes', () => {
    expect(isFreeServiceOnlyOrder(0, [physical])).toBe(false);
    expect(isFreeServiceOnlyOrder(0, [service, physical])).toBe(false);
    expect(isFreeServiceOnlyOrder(0, [{ product: null }])).toBe(false);
  });

  it('un pedido con valor, sin total o sin líneas no salta la pasarela', () => {
    expect(isFreeServiceOnlyOrder(35000, [service])).toBe(false);
    expect(isFreeServiceOnlyOrder(null, [service])).toBe(false);
    expect(isFreeServiceOnlyOrder(undefined, [service])).toBe(false);
    expect(isFreeServiceOnlyOrder(0, [])).toBe(false);
    expect(isFreeServiceOnlyOrder(0, null)).toBe(false);
  });
});

describe('showsFreeServiceLabel (QUI-1160 pulido, r3 P2-A)', () => {
  const freeService = { product_type: 'service', price: 0 };
  const plan = {
    ...freeService,
    service_pricing_type: 'package',
    requires_booking: true,
  };

  it('un servicio simple de $0 sigue rotulado «Sin costo» (no regresión)', () => {
    expect(showsFreeServiceLabel(freeService)).toBe(true);
    expect(
      showsFreeServiceLabel({ ...freeService, has_variants: false, variant_count: 0, is_plan: false }),
    ).toBe(true);
    expect(
      showsFreeServiceLabel({ ...freeService, requires_station: true, rental_pricing_mode: 'fixed_price' }),
    ).toBe(true);
    expect(
      showsFreeServiceLabel({ ...freeService, service_pricing_type: 'package', requires_booking: false }),
    ).toBe(true);
  });

  it('un plan/tour de base $0 (precio por evento) no es «Sin costo»', () => {
    expect(showsFreeServiceLabel(plan)).toBe(false);
    expect(showsFreeServiceLabel({ ...freeService, is_plan: true })).toBe(false);
  });

  it('un servicio con variantes de base $0 no es «Sin costo»', () => {
    expect(showsFreeServiceLabel({ ...freeService, has_variants: true })).toBe(false);
    expect(showsFreeServiceLabel({ ...freeService, variant_count: 2 })).toBe(false);
  });

  it('una estación con tarifa propia (station_rate) no es «Sin costo»', () => {
    expect(
      showsFreeServiceLabel({ ...freeService, requires_station: true, rental_pricing_mode: 'station_rate' }),
    ).toBe(false);
    expect(
      showsFreeServiceLabel({ ...plan, requires_station: true, rental_pricing_mode: 'station_rate' }),
    ).toBe(false);
  });

  it('un producto o un servicio con precio no es «Sin costo»', () => {
    expect(showsFreeServiceLabel({ product_type: 'physical', price: 0 })).toBe(false);
    expect(showsFreeServiceLabel({ product_type: 'service', price: 35000 })).toBe(false);
    expect(showsFreeServiceLabel(null)).toBe(false);
  });

  it('la compuerta de venta isFreeService no cambia para planes, variantes ni estaciones', () => {
    expect(isFreeService(plan)).toBe(true);
    const withVariants = { ...freeService, has_variants: true };
    expect(isFreeService(withVariants)).toBe(true);
  });
});
