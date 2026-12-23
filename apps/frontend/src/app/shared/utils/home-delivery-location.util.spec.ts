import {
  homeDeliveryRequiresLocation,
  posMethodsRequireLocation,
} from './home-delivery-location.util';

/**
 * Hotfix pos-cliente — el POS usa la misma regla que la tienda en línea: el
 * domicilio pide ubicación solo si algún método de entrega cobra por distancia.
 */
describe('home-delivery-location.util', () => {
  it('tienda en línea: solo tarifa fija no pide ubicación; mixta o dato ausente sí', () => {
    expect(homeDeliveryRequiresLocation([
      { delivery_type: 'home_delivery', requires_location: false },
      { delivery_type: 'pickup', requires_location: false },
    ])).toBeFalse();
    expect(homeDeliveryRequiresLocation([
      { delivery_type: 'home_delivery', requires_location: false },
      { delivery_type: 'home_delivery', requires_location: true },
    ])).toBeTrue();
    expect(homeDeliveryRequiresLocation([{ delivery_type: 'home_delivery' }])).toBeTrue();
    expect(homeDeliveryRequiresLocation([])).toBeTrue();
  });

  it('POS: métodos sin cobro por distancia no piden ubicación; uno por distancia sí', () => {
    const fixed = { type: 'own_fleet', distance_pricing_enabled: false };
    const pickup = { type: 'pickup' };
    expect(posMethodsRequireLocation([fixed, pickup])).toBeFalse();
    expect(posMethodsRequireLocation([fixed, { type: 'carrier', distance_pricing_enabled: true }])).toBeTrue();
    expect(posMethodsRequireLocation([{ type: 'own_fleet' }])).toBeTrue();
    expect(posMethodsRequireLocation([pickup])).toBeTrue();
  });
});
