import { signal } from '@angular/core';
import { of } from 'rxjs';
import {
  CheckoutComponent,
  homeDeliveryRequiresLocation,
} from './checkout.component';

/**
 * Hotfix envío tarifa fija (Rafael, 2026-12-10): «si el cliente no usa
 * cálculo de precio por distancia, el sistema ahí no intente calcular nada,
 * sino que simplemente dé el precio que el cliente tiene fijado para sus
 * envíos». En la tienda en línea: sin métodos por distancia no se geocodifica,
 * no se pide el mapa y se cotiza con la dirección escrita; con distancia, la
 * conducta previa (pedir el punto) no cambia.
 */
describe('CheckoutComponent — envío con tarifa fija no pide el mapa', () => {
  const proto = CheckoutComponent.prototype as any;
  const fixedOnly = [
    { method_id: 75, method_name: 'Entrega rápida local', delivery_type: 'other' as const, requires_location: false },
  ];
  const withDistance = [
    { method_id: 1, method_name: 'Domicilio por km', delivery_type: 'home_delivery' as const, requires_location: true },
  ];

  describe('homeDeliveryRequiresLocation', () => {
    it('tienda solo con tarifa fija (y recogida) no necesita punto', () => {
      expect(homeDeliveryRequiresLocation([
        ...fixedOnly,
        { delivery_type: 'pickup', requires_location: false },
      ])).toBeFalse();
    });

    it('algún método de domicilio por distancia pide el punto (tienda mixta incluida)', () => {
      expect(homeDeliveryRequiresLocation(withDistance)).toBeTrue();
      expect(homeDeliveryRequiresLocation([...fixedOnly, ...withDistance])).toBeTrue();
    });

    it('sin el dato (respuesta vieja) o sin formas cargadas conserva la conducta previa', () => {
      expect(homeDeliveryRequiresLocation([{ delivery_type: 'home_delivery' }])).toBeTrue();
      expect(homeDeliveryRequiresLocation([])).toBeTrue();
    });
  });

  /** Host mínimo del motivo de bloqueo de «Continuar» del paso de dirección. */
  const blockHost = (opts: {
    options: Array<{ delivery_type: 'pickup' | 'home_delivery' | 'other'; requires_location?: boolean }>;
    coords: boolean;
    quoteFresh: boolean;
    shippable: number;
    failed?: boolean;
  }) => {
    const host: any = {
      cartHasOnlyServices: false,
      selected_delivery: () => 'home',
      map_failed: () => false,
      homeAddressIncomplete: () => false,
      hasResolvedCoords: () => opts.coords,
      homeRequiresLocation: () => homeDeliveryRequiresLocation(opts.options),
      currentAddressKey: () => 'k1',
      shipping_quote_key: () => (opts.quoteFresh ? 'k1' : null),
      loading_shipping: () => false,
      shipping_quote_failed: () => opts.failed === true,
      shippableOptions: () => new Array(opts.shippable).fill({}),
    };
    host.hasQuotableLocation = () => proto.isLocationQuotable.call(host);
    return host;
  };

  it('(a) tarifa fija sin coordenadas: no pide el mapa y deja continuar con la tarifa cotizada', () => {
    const host = blockHost({ options: fixedOnly, coords: false, quoteFresh: true, shippable: 1 });
    expect(proto.isLocationQuotable.call(host)).toBeTrue();
    expect(proto.computeShippingBlockedReason.call(host)).toBeNull();
  });

  it('(a) tarifa fija sin coordenadas mientras cotiza: espera la tarifa, nunca «Marca tu ubicación»', () => {
    const host = blockHost({ options: fixedOnly, coords: false, quoteFresh: false, shippable: 0 });
    expect(proto.computeShippingBlockedReason.call(host))
      .toBe('Calculando la tarifa de envío para tu ubicación…');
  });

  it('(a) la cotización falló: mensaje accionable en vez de «Calculando…» sin fin', () => {
    const host = blockHost({ options: fixedOnly, coords: false, quoteFresh: false, shippable: 0, failed: true });
    expect(proto.computeShippingBlockedReason.call(host))
      .toBe('No pudimos calcular el envío. Toca Continuar para reintentar.');
  });

  it('(b) método por distancia sin coordenadas: sigue exigiendo el punto en el mapa', () => {
    const host = blockHost({ options: withDistance, coords: false, quoteFresh: true, shippable: 1 });
    expect(proto.isLocationQuotable.call(host)).toBeFalse();
    expect(proto.computeShippingBlockedReason.call(host))
      .toBe('Marca tu ubicación en el mapa para calcular el envío.');
  });

  it('(b) método por distancia con punto: cotiza y deja continuar como antes', () => {
    const host = blockHost({ options: withDistance, coords: true, quoteFresh: true, shippable: 1 });
    expect(proto.computeShippingBlockedReason.call(host)).toBeNull();
  });

  describe('geocodificación', () => {
    const geoHost = (requiresLocation: boolean) => {
      const forward = jasmine.createSpy('forward').and.returnValue(of(null));
      const host: any = {
        homeRequiresLocation: () => requiresLocation,
        pinConfirmed: () => false,
        addressWarning: signal<string | null>('aviso previo'),
        pendingAddressWarning: true,
        savedCoordsOverride: () => ({}),
        addresses: () => [{
          id: 5, address_line1: 'CALLE 34B#25-74', city: 'Riohacha',
          state_province: 'La Guajira', country_code: 'CO', latitude: null, longitude: null,
        }],
        savedGeocodeInFlight: new Set<number>(),
        locatingRequestCount: signal(0),
        geocoding: { forward },
        destroyRef: { onDestroy: () => () => {} },
        address_form: { get: () => null },
      };
      return { host, forward };
    };

    it('(a) tarifa fija: la dirección guardada sin coordenadas no se geocodifica', () => {
      const { host, forward } = geoHost(false);
      proto.ensureSavedAddressCoords.call(host, 5);
      expect(forward).not.toHaveBeenCalled();
      expect(host.locatingRequestCount()).toBe(0);
    });

    it('(a) tarifa fija: la dirección escrita no se geocodifica ni muestra «No pudimos ubicar»', () => {
      const { host, forward } = geoHost(false);
      proto.forwardGeocodeFromForm.call(host, 'CALLE 34B#25-74');
      expect(forward).not.toHaveBeenCalled();
      expect(host.addressWarning()).toBeNull();
      expect(host.pendingAddressWarning).toBeFalse();
    });

    it('(a) tarifa fija: editar la calle sin pin descarta el punto de la dirección anterior', () => {
      const { host, forward } = geoHost(false);
      const lat = { value: 11.5 as number | null, setValue(v: number | null) { this.value = v; } };
      const lng = { value: -72.9 as number | null, setValue(v: number | null) { this.value = v; } };
      host.address_form = { get: (k: string) => (k === 'latitude' ? lat : k === 'longitude' ? lng : null) };
      host.geocodePrecision = signal<string | null>('exact');
      host.geocodeLabel = signal<string | null>('x');
      host.coords_version = signal(0);
      host.bumpCoordsVersion = () => host.coords_version.update((v: number) => v + 1);
      host.clearGeocodedCoords = () => proto.clearGeocodedCoords.call(host);

      proto.forwardGeocodeFromForm.call(host, 'Carrera 40 #12-08');

      expect(forward).not.toHaveBeenCalled();
      expect(lat.value).toBeNull();
      expect(lng.value).toBeNull();
      expect(host.coords_version()).toBe(1);
    });

    it('(b) por distancia: la dirección guardada sin coordenadas sí se intenta ubicar', () => {
      const { host, forward } = geoHost(true);
      proto.ensureSavedAddressCoords.call(host, 5);
      expect(forward).toHaveBeenCalledTimes(1);
      expect(forward.calls.mostRecent().args[1]).toEqual({ city: 'Riohacha', state: 'La Guajira' });
    });
  });
});
