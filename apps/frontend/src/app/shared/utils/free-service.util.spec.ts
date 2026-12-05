import { isFreeService } from './free-service.util';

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
