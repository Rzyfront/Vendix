import { isFreeService, isFreeServiceOnlyOrder } from './free-service.util';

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
