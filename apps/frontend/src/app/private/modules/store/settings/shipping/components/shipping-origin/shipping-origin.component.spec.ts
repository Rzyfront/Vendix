import { Component, input, output, provideZonelessChangeDetection } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { of, throwError } from 'rxjs';

import { ToastService } from '../../../../../../../shared/components/index';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency/currency.pipe';
import { AddressMapPickerComponent } from '../../../../../ecommerce/components/address-map-picker/address-map-picker.component';
import { GeocodingService } from '../../../../../ecommerce/services/geocoding.service';
import { AuthFacade } from '../../../../../../../core/store/auth/auth.facade';
import { StoreSettingsService } from '../../../general/services/store-settings.service';
import { StoreShippingMethod } from '../../interfaces/shipping-methods.interface';
import { ShippingMethodsService } from '../../services/shipping-methods.service';
import { OriginPoint, ShippingOriginComponent } from './shipping-origin.component';

@Component({ selector: 'app-address-map-picker', template: '' })
class MapStubComponent {
  readonly center = input<OriginPoint | null>(null);
  readonly hintPosition = input('bottom');
  readonly located = output<OriginPoint>();
}

/** QUI-1373 — el punto de salida se guarda sin activar el cobro por distancia. */
describe('ShippingOriginComponent', () => {
  const method = { id: 16, name: 'Domicilio', distance_pricing_enabled: false } as StoreShippingMethod;
  let shipping: jasmine.SpyObj<ShippingMethodsService>;
  let geocoding: jasmine.SpyObj<GeocodingService>;
  let local_address: Record<string, string> | undefined;
  let settings_forbidden: boolean;
  let session_settings: unknown;
  let fixture: ComponentFixture<ShippingOriginComponent>;

  async function render(inputs: Record<string, unknown> = {}): Promise<ShippingOriginComponent> {
    TestBed.configureTestingModule({
      imports: [ShippingOriginComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: ShippingMethodsService, useValue: shipping },
        { provide: GeocodingService, useValue: geocoding },
        { provide: StoreSettingsService, useValue: {
          getSettings: () => settings_forbidden
            ? throwError(() => new Error('403'))
            : of({ data: { services: { local_address } } }),
        } },
        { provide: AuthFacade, useValue: { storeSettings: () => session_settings } },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['show']) },
        // Lo pide `app-input`, que también sirve para dinero.
        { provide: CurrencyFormatService, useValue: { currencyFormatStyle: () => 'comma_dot', currencyDecimals: () => 0 } },
      ],
    }).overrideComponent(ShippingOriginComponent, {
      remove: { imports: [AddressMapPickerComponent] },
      add: { imports: [MapStubComponent] },
    });
    fixture = TestBed.createComponent(ShippingOriginComponent);
    for (const [key, value] of Object.entries({ method, ...inputs })) fixture.componentRef.setInput(key, value);
    await fixture.whenStable();
    return fixture.componentInstance;
  }

  beforeEach(() => {
    settings_forbidden = false;
    session_settings = null;
    local_address = { address_line1: 'Calle 10 # 5-20', city: 'Medellín', state_province: 'Antioquia' };
    shipping = jasmine.createSpyObj<ShippingMethodsService>('ShippingMethodsService', ['updateStoreShippingMethod']);
    shipping.updateStoreShippingMethod.and.returnValue(of(method));
    geocoding = jasmine.createSpyObj<GeocodingService>('GeocodingService', ['forward']);
    geocoding.forward.and.returnValue(of({ lat: 6.25, lng: -75.56, precision: 'exact' }));
  });

  it('marcar el mapa y guardar no toca el cobro por distancia', async () => {
    const c = await render();
    expect(c.can_save()).toBeFalse();
    c.pick({ lat: 6.2, lng: -75.5 });
    c.save();
    expect(shipping.updateStoreShippingMethod).toHaveBeenCalledOnceWith(16, {
      origin_latitude: 6.2,
      origin_longitude: -75.5,
    });
  });

  it('al pedirlo para activar la distancia guarda las dos cosas a la vez', async () => {
    const c = await render({ activate_distance: true });
    c.pick({ lat: 6.2, lng: -75.5 });
    c.save();
    expect(shipping.updateStoreShippingMethod.calls.mostRecent().args[1]).toEqual({
      origin_latitude: 6.2,
      origin_longitude: -75.5,
      distance_pricing_enabled: true,
    });
  });

  it('usa la dirección de la tienda', async () => {
    const c = await render();
    await c.useStoreAddress();
    expect(geocoding.forward).toHaveBeenCalledOnceWith('Calle 10 # 5-20', { city: 'Medellín', state: 'Antioquia' });
    expect(c.point()).toEqual({ lat: 6.25, lng: -75.56 });
  });

  it('quien no puede leer la configuración usa la dirección de su sesión', async () => {
    settings_forbidden = true;
    const c = await render();
    await c.useStoreAddress();
    expect(c.notice()).toContain('No pudimos leer');

    session_settings = { services: { local_address } };
    await c.useStoreAddress();
    expect(geocoding.forward).toHaveBeenCalledOnceWith('Calle 10 # 5-20', { city: 'Medellín', state: 'Antioquia' });
    expect(c.point()).toEqual({ lat: 6.25, lng: -75.56 });
  });

  it('sin dirección o sin resultado lo dice y deja marcar el mapa', async () => {
    local_address = undefined;
    const c = await render();
    await c.useStoreAddress();
    expect(c.notice()).toContain('no tiene dirección guardada');

    geocoding.forward.and.returnValue(of({ lat: null, lng: null }));
    c.query.set('calle inventada');
    await c.search();
    expect(c.notice()).toContain('No encontramos');
    expect(c.point()).toBeNull();
  });

  it('lee el punto guardado aunque llegue como texto', async () => {
    const c = await render({ method: { ...method, origin_latitude: '6.25', origin_longitude: '-75.56' } });
    expect(c.point()).toEqual({ lat: 6.25, lng: -75.56 });
    expect(c.can_save()).toBeFalse();
  });
});
