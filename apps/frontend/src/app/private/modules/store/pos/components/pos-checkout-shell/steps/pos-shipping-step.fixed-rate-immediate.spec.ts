import { NO_ERRORS_SCHEMA, Pipe, PipeTransform, signal } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { of, Subject } from 'rxjs';
import { PosShippingStepComponent } from './pos-shipping-step.component';
import { AddressScope, PosShippingService } from '../../../services/pos-shipping.service';
import { PosPaymentService } from '../../../services/pos-payment.service';
import { CustomersService } from '../../../../customers/services/customers.service';
import { CartState } from '../../../models/cart.model';
import { PosShippingMethod, PosShippingOption } from '../../../models/shipping.model';
import { PosCustomer } from '../../../models/customer.model';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { CountryService } from '../../../../../../../core/services/country.service';
import {
  AddressFormFieldsComponent,
  AddressPayload,
} from '../../../../../../../shared/components/address-form-fields/address-form-fields.component';
import { DianMunicipalityLookupService } from '../../../../../../../shared/services/dian-municipality-lookup.service';
import { GeocodingService } from '../../../../../ecommerce/services/geocoding.service';

@Pipe({ name: 'currency', standalone: true })
class CurrencyStubPipe implements PipeTransform {
  transform(value: unknown): string { return String(value ?? ''); }
}

/**
 * Hotfix pos-cliente (Rafael, 2026-12-20) — «si la tienda tiene tarifa fija,
 * que no la calcule: que de una vez me diga el valor. Solo calcula la tarifa
 * si tiene cálculo por distancia».
 *
 * Como cajero en el POS, al elegir domicilio en una tienda sin cobro por
 * distancia veo el valor del envío de inmediato (sin «Calculando…»); en una
 * tienda que cobra por distancia se sigue calculando con la ubicación.
 */
describe('PosShippingStepComponent — tarifa fija inmediata (hotfix pos-cliente)', () => {
  let fixture: ComponentFixture<PosShippingStepComponent>;
  let component: PosShippingStepComponent;
  let methods: Subject<PosShippingMethod[]>;
  let quotes: Array<{ address: Record<string, unknown>; response: Subject<PosShippingOption[]> }>;
  let calculate: jasmine.Spy;
  let scope: AddressScope | null;

  const fixedMethod: PosShippingMethod = {
    id: 1, name: 'Domicilio', type: 'own_fleet', is_active: true, distance_pricing_enabled: false,
  };
  const distanceMethod: PosShippingMethod = {
    id: 2, name: 'Domicilio por km', type: 'own_fleet', is_active: true, distance_pricing_enabled: true,
  };
  const pickup: PosShippingMethod = { id: 3, name: 'Recoger', type: 'pickup', is_active: true };
  const singleCity: AddressScope = {
    single_municipality: { country_code: 'CO', state_province: 'Valle del Cauca', city: 'Cali' },
    postal_code_relevant: false,
  };
  const option = (methodId: number, cost: number): PosShippingOption => ({
    id: 50 + methodId, rate_id: 50 + methodId, method_id: methodId, method_name: 'Domicilio',
    method_type: 'own_fleet', cost, currency: 'COP',
  });
  const customer = (extra: Partial<PosCustomer> = {}): PosCustomer => ({
    id: 99, first_name: 'Ana', phone: '3001234567', addresses: [], ...extra,
  } as unknown as PosCustomer);
  const cart = (c: PosCustomer | null = customer()): CartState => ({
    items: [{ product: { id: '7' }, itemType: 'product', quantity: 1, totalPrice: 20000 }],
    customer: c,
    summary: { total: 20000 },
  } as unknown as CartState);
  const typed: AddressPayload = {
    address_line1: 'Calle 5 # 10-20', address_line2: null, city: 'Cali',
    state_province: 'Valle del Cauca', country_code: 'CO', postal_code: null,
    phone_number: '3001234567', latitude: null, longitude: null, municipality_code: '76001',
  };

  const mount = (state: CartState, available: PosShippingMethod[]) => {
    fixture.componentRef.setInput('cartState', state);
    fixture.componentRef.setInput('detailsInCliente', true);
    fixture.componentRef.setInput('embedded', true);
    fixture.detectChanges();
    methods.next(available);
    fixture.detectChanges();
  };

  beforeEach(async () => {
    methods = new Subject();
    quotes = [];
    scope = singleCity;
    calculate = jasmine.createSpy('calculateShipping').and.callFake(
      (_items: unknown, address: Record<string, unknown>) => {
        const response = new Subject<PosShippingOption[]>();
        quotes.push({ address, response });
        return response.asObservable();
      },
    );
    TestBed.configureTestingModule({
      imports: [PosShippingStepComponent],
      providers: [
        { provide: Router, useValue: { navigate: () => {} } },
        { provide: PosPaymentService, useValue: {} },
        {
          provide: PosShippingService,
          useValue: {
            getShippingMethods: () => methods,
            calculateShipping: calculate,
            quotePickupShipping: () => of([]),
            quoteManualShipping: () => of(null),
            getAddressScope: () => of(scope),
          },
        },
        { provide: CustomersService, useValue: jasmine.createSpyObj('CustomersService', ['createCustomerAddress', 'updateCustomerAddress']) },
        { provide: ToastService, useValue: { show: () => {}, error: () => {}, warning: () => {} } },
        {
          provide: CurrencyFormatService,
          useValue: { currencySymbol: signal('$'), currencyDecimals: signal(2), loadCurrency: () => {}, format: (v: number) => `$${v}` },
        },
        { provide: CountryService, useValue: { getCountries: () => of([{ code: 'CO', name: 'Colombia' }]), getDefaultCountry: () => ({ code: 'CO' }) } },
        {
          provide: DianMunicipalityLookupService,
          useValue: {
            listDepartments: () => of([]), listByDepartment: () => of([]),
            resolveByCode: () => of(null), resolveByName: () => of(null), setBaseUrl: () => {},
          },
        },
        { provide: GeocodingService, useValue: { forward: () => of(null), reverse: () => of(null), municipalityCenter: () => of(null) } },
      ],
    });
    TestBed.overrideComponent(PosShippingStepComponent, {
      set: { imports: [FormsModule, ReactiveFormsModule, AddressFormFieldsComponent, CurrencyStubPipe], schemas: [NO_ERRORS_SCHEMA] },
    });
    TestBed.overrideComponent(AddressFormFieldsComponent, { set: { template: '', imports: [] } });
    await TestBed.compileComponents();
    fixture = TestBed.createComponent(PosShippingStepComponent);
    component = fixture.componentInstance;
  });

  it('precarga la tarifa fija de la ciudad de cobertura y la muestra al elegir domicilio, sin «Calculando»', () => {
    mount(cart(), [fixedMethod, pickup]);
    // La precarga sale sola con la ciudad de cobertura de la tienda.
    expect(component.storeFixedRateOnly()).toBeTrue();
    expect(quotes.length).toBe(1);
    expect(quotes[0].address['city']).toBe('Cali');
    quotes[0].response.next([option(1, 6000)]);
    quotes[0].response.complete();
    fixture.detectChanges();

    component.selectShippingMethod(fixedMethod, { advance: false });
    expect(component.isCalculatingShipping()).toBeFalse();
    fixture.detectChanges();

    expect(component.isCalculatingShipping()).toBeFalse();
    expect(component.shippingCost()).toBe(6000);
    expect(component.shippingRateId()).toBe(51);
    // No se pidió otra cotización: el valor salió de la precarga.
    expect(calculate).toHaveBeenCalledTimes(1);
  });

  it('al escribir la dirección en la misma ciudad el valor sigue sin recalcular ni geocodificar', () => {
    mount(cart(), [fixedMethod]);
    quotes[0].response.next([option(1, 6000)]);
    quotes[0].response.complete();
    component.selectShippingMethod(fixedMethod, { advance: false });
    fixture.detectChanges();

    component.onAddressChange(typed, true);
    expect(component.isCalculatingShipping()).toBeFalse();
    fixture.detectChanges();

    expect(component.isCalculatingShipping()).toBeFalse();
    expect(component.shippingCost()).toBe(6000);
    expect(component.requiresMapPoint()).toBeFalse();
    expect(calculate).toHaveBeenCalledTimes(1);
  });

  /**
   * QUI-1373 — Como cajero, si el cobro se rechaza porque la tarifa cambió,
   * quiero que la caja traiga la vigente en vez de repetir la misma.
   */
  it('cobro rechazado por el envío: olvida la tarifa guardada y vuelve a cotizar', () => {
    mount(cart(), [fixedMethod]);
    quotes[0].response.next([option(1, 6000)]);
    quotes[0].response.complete();
    component.selectShippingMethod(fixedMethod, { advance: false });
    component.onAddressChange(typed, true);
    fixture.detectChanges();
    expect(calculate).toHaveBeenCalledTimes(1);

    // Un rechazo por otra cosa no recotiza.
    component.requoteRejectedShipping({ details: { field: 'pago' } });
    expect(calculate).toHaveBeenCalledTimes(1);

    component.requoteRejectedShipping({ details: { shipping_rate_id: 51, client_shipping_cost: 6000 } });
    expect(calculate).toHaveBeenCalledTimes(2);
    quotes[1].response.next([]);
    quotes[1].response.complete();
    expect(component.shippingRateId()).toBeNull();
    expect(component.quoteError()).toContain('No hay una tarifa disponible');
  });

  it('cobro rechazado con la segunda tarifa fija elegida: sigue elegida, con su costo e impuesto nuevos', () => {
    const rate = (id: number, cost: number, tax: number): PosShippingOption => ({
      ...option(1, cost), id, rate_id: id,
      base: cost - tax, shipping_tax_amount: tax, tax_is_inclusive: true,
    });
    mount(cart(), [fixedMethod]);
    quotes[0].response.next([rate(51, 6000, 0), rate(52, 11900, 1900)]);
    quotes[0].response.complete();
    component.selectShippingMethod(fixedMethod, { advance: false });
    component.onAddressChange(typed, true);
    fixture.detectChanges();
    component.onRateSelected(52);
    expect(component.totalWithShipping()).toBe(31900);

    component.requoteRejectedShipping({ details: { shipping_rate_id: 52, client_shipping_cost: 11900 } });
    fixture.detectChanges();
    quotes[1].response.next([rate(51, 7000, 0), rate(52, 14280, 2280)]);
    quotes[1].response.complete();
    fixture.detectChanges();

    expect(calculate).toHaveBeenCalledTimes(2);
    expect(component.shippingRateId()).toBe(52);
    expect(component.shippingCost()).toBe(14280);
    expect(component.shippingTaxBreakdown()).toEqual({ base: 12000, tax: 2280, taxIsInclusive: true });
    expect(component.totalWithShipping()).toBe(34280);
  });

  /**
   * Como cajero, si el borrador a domicilio se rechaza cuando todavía no hay
   * dirección, quiero ver la tarifa que elegí con su valor nuevo, no $0.
   */
  describe('borrador rechazado sin dirección', () => {
    const rate = (id: number, cost: number): PosShippingOption => ({ ...option(1, cost), id, rate_id: id });
    const answer = (index: number, options: PosShippingOption[]) => {
      quotes[index].response.next(options);
      quotes[index].response.complete();
      fixture.detectChanges();
    };
    const reject = () => {
      component.requoteRejectedShipping({ details: { client_shipping_cost: 9500 } });
      fixture.detectChanges();
    };
    beforeEach(() => {
      mount(cart(), [fixedMethod]);
      answer(0, [rate(51, 7000), rate(52, 9500)]);
      component.selectShippingMethod(fixedMethod, { advance: false });
      fixture.detectChanges();
      component.onRateSelected(52);
      reject();
    });

    it('vuelve a cotizar y sigue la segunda tarifa con su valor nuevo', () => {
      expect(calculate).toHaveBeenCalledTimes(2);
      expect(quotes[1].address['city']).toBe('Cali');
      answer(1, [rate(51, 7000), rate(52, 9900)]);
      expect(component.isCalculatingShipping()).toBeFalse();
      expect(component.buildShippingContext()).toEqual(
        jasmine.objectContaining({ shippingRateId: 52, shippingCost: 9900 }),
      );
      expect(component.totalWithShipping()).toBe(29900);
    });

    it('si la recotización falla, «Reintentar» conserva la elegida', () => {
      quotes[1].response.error({ status: 503 });
      fixture.detectChanges();
      component.retryQuote();
      expect(calculate).toHaveBeenCalledTimes(3);
      answer(2, [rate(51, 7000), rate(52, 9900)]);
      expect(component.shippingRateId()).toBe(52);
      expect(component.shippingCost()).toBe(9900);
    });

    it('si el carrito cambia mientras llega la recotización, no pasa a la primera', () => {
      const changed = cart();
      changed.items[0].quantity = 2;
      fixture.componentRef.setInput('cartState', changed);
      fixture.detectChanges();
      expect(calculate).toHaveBeenCalledTimes(3);
      answer(2, [rate(51, 7000), rate(52, 9900)]);
      expect(component.shippingRateId()).toBe(52);
      expect(component.shippingCost()).toBe(9900);
    });

    it('si la elegida ya no viene, queda la primera', () => {
      answer(1, [rate(51, 7200)]);
      expect(component.shippingRateId()).toBe(51);
      expect(component.shippingCost()).toBe(7200);
    });
  });

  it('si la precarga aún no llega, el valor aparece en cuanto responde (sin dirección)', () => {
    mount(cart(), [fixedMethod]);
    component.selectShippingMethod(fixedMethod, { advance: false });
    fixture.detectChanges();
    expect(component.shippingCost()).toBe(0);

    quotes[0].response.next([option(1, 7000)]);
    quotes[0].response.complete();
    fixture.detectChanges();

    expect(component.shippingCost()).toBe(7000);
    expect(component.isCalculatingShipping()).toBeFalse();
    expect(calculate).toHaveBeenCalledTimes(1);
  });

  it('tienda con cobro por distancia: no hay precarga y se sigue calculando con la ubicación', () => {
    mount(cart(), [fixedMethod, distanceMethod]);
    expect(component.storeFixedRateOnly()).toBeFalse();
    expect(quotes.length).toBe(0);

    component.selectShippingMethod(distanceMethod, { advance: false });
    fixture.detectChanges();
    expect(component.requiresMapPoint()).toBeTrue();
    // Sin dirección ni punto: nada que cotizar todavía.
    expect(calculate).not.toHaveBeenCalled();

    component.onAddressChange({ ...typed, latitude: 3.45, longitude: -76.53 }, true);
    expect(component.isCalculatingShipping()).toBeTrue();
    fixture.detectChanges();
    expect(calculate).toHaveBeenCalledTimes(1);
    expect(quotes[0].address['latitude']).toBe(3.45);
    expect(component.isCalculatingShipping()).toBeTrue();
    quotes[0].response.next([option(2, 9800)]);
    fixture.detectChanges();
    expect(component.shippingCost()).toBe(9800);
  });

  it('sin cobertura de un solo municipio, la tarifa fija se cotiza con la dirección escrita', () => {
    // La cobertura se lee al construir: aquí la tienda cubre varios municipios.
    component.addressScope.set(null);
    mount(cart(), [fixedMethod]);
    expect(quotes.length).toBe(0);
    component.selectShippingMethod(fixedMethod, { advance: false });
    fixture.detectChanges();
    expect(calculate).not.toHaveBeenCalled();

    component.onAddressChange(typed, true);
    fixture.detectChanges();
    expect(calculate).toHaveBeenCalledTimes(1);
    quotes[0].response.next([option(1, 5000)]);
    fixture.detectChanges();
    expect(component.shippingCost()).toBe(5000);
  });

  it('el cliente que llega sin direcciones conserva la dirección ya escrita sin cliente (alias)', () => {
    mount(cart(null), [fixedMethod]);
    component.selectShippingMethod(fixedMethod, { advance: false });
    fixture.detectChanges();
    component.onAddressChange(typed, true);
    fixture.detectChanges();

    fixture.componentRef.setInput('cartState', cart(customer({ id: 120 })));
    fixture.detectChanges();

    expect(component.address()?.address_line1).toBe('Calle 5 # 10-20');
    expect(component.addressId()).toBeNull();
    expect(component.deliveryDetailsComplete()).toBeTrue();
  });

  it('el cliente nuevo creado con su dirección la trae elegida y el domicilio queda completo', () => {
    mount(cart(null), [fixedMethod]);
    quotes[0].response.next([option(1, 6000)]);
    quotes[0].response.complete();
    component.selectShippingMethod(fixedMethod, { advance: false });
    fixture.detectChanges();

    fixture.componentRef.setInput('cartState', cart(customer({
      id: 121,
      preferred_address_id: 555,
      addresses: [{
        id: 555, address_line1: 'Calle 5 # 10-20', city: 'Cali', state_province: 'Valle del Cauca',
        country_code: 'CO', phone_number: '3001234567', type: 'shipping', is_primary: true,
      }],
    })));
    fixture.detectChanges();

    expect(component.addressId()).toBe(555);
    expect(component.deliveryDetailsComplete()).toBeTrue();
    expect(component.isCalculatingShipping()).toBeFalse();
    expect(component.shippingCost()).toBe(6000);
  });
});
