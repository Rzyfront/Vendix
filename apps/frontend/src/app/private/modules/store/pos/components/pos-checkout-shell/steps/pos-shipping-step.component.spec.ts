import {
  DebugElement,
  NO_ERRORS_SCHEMA,
  Pipe,
  PipeTransform,
  ViewContainerRef,
  getDebugNode,
  signal,
} from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { FormsModule, ReactiveFormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { of, Subject } from 'rxjs';
import { PosShippingStepComponent } from './pos-shipping-step.component';
import { PosShippingService } from '../../../services/pos-shipping.service';
import { PosPaymentService } from '../../../services/pos-payment.service';
import { SaleTicketAutoPrintService } from '../../../services/sale-ticket-auto-print.service';
import { CustomersService } from '../../../../customers/services/customers.service';
import { CartState } from '../../../models/cart.model';
import {
  PosManualShippingQuote,
  PosShippingMethod,
  PosShippingOption,
  posShippingRateIdForPayload,
} from '../../../models/shipping.model';
import { CurrencyFormatService } from '../../../../../../../shared/pipes/currency';
import { ToastService } from '../../../../../../../shared/components/toast/toast.service';
import { CountryService } from '../../../../../../../core/services/country.service';
import { AddressFormFieldsComponent } from '../../../../../../../shared/components/address-form-fields/address-form-fields.component';
import { DianMunicipalityLookupService } from '../../../../../../../shared/services/dian-municipality-lookup.service';
import { GeocodingService } from '../../../../../ecommerce/services/geocoding.service';

@Pipe({ name: 'currency', standalone: true })
class CurrencyStubPipe implements PipeTransform {
  transform(value: unknown): string { return String(value ?? ''); }
}

/** Real shipping component + real address form lifecycle. Only presentational
 * children/map are isolated; no fake shipping-state mapper replaces the subject. */
describe('PosShippingStepComponent — preserve order shipping and explicit edits', () => {
  let fixture: ComponentFixture<PosShippingStepComponent>;
  let component: PosShippingStepComponent;
  let methods: Subject<PosShippingMethod[]>;
  let quotes: Subject<PosShippingOption[]>[];
  let pickupQuotes: Subject<PosShippingOption[]>[];
  let calculate: jasmine.Spy;
  let quotePickup: jasmine.Spy;
  let manualQuote: jasmine.Spy;
  let customers: jasmine.SpyObj<CustomersService>;
  // Hotfix envío tarifa fija (2026-12-10): solo los métodos con cobro por
  // distancia exigen punto en el mapa. Estos fixtures compartidos lo cobran,
  // así las pruebas previas de bloqueo por ubicación siguen cubriendo ese
  // caso; los de tarifa fija tienen su propio bloque al final.
  const originalMethod: PosShippingMethod = { id: 7, name: 'Transportadora', type: 'carrier', is_active: true, distance_pricing_enabled: true };
  const firstMethod: PosShippingMethod = { id: 1, name: 'Mensajero', type: 'own_fleet', is_active: true, distance_pricing_enabled: true };
  const originalAddress = {
    address_line1: 'Calle bodega 42', address_line2: 'Piso 2', city: 'Cali',
    state_province: 'Valle del Cauca', country_code: 'CO', postal_code: '760001',
    phone_number: '3001234567', latitude: 3.45, longitude: -76.5, municipality_code: '76001',
  };
  const dianDepartments = [
    { code: '11', name: 'Bogotá' },
    { code: '44', name: 'La Guajira' },
    { code: '76', name: 'Valle del Cauca' },
  ];
  const dianMunicipalities = [
    {
      code: '11001', name: 'Bogotá, D.c.', department_code: '11',
      department_name: 'Bogotá', postal_code: '110111',
    },
    {
      code: '44001', name: 'Riohacha', department_code: '44',
      department_name: 'La Guajira', postal_code: '440001',
    },
    {
      code: '76001', name: 'Cali', department_code: '76',
      department_name: 'Valle del Cauca', postal_code: '760001',
    },
  ];
  const municipalityLookup = {
    listDepartments: () => of(dianDepartments),
    listByDepartment: (code: string) =>
      of(dianMunicipalities.filter((municipality) => municipality.department_code === code)),
    resolveByCode: (code: string | null | undefined) =>
      of(dianMunicipalities.find((municipality) => municipality.code === code) ?? null),
    resolveByName: (city: string | null | undefined, department: string | null | undefined) => {
      const normalize = (value: string) => value
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
      const departmentText = normalize(department ?? '');
      const cityText = normalize(city ?? '');
      if (!departmentText || !cityText) return of(null);
      return of(dianMunicipalities.find((municipality) =>
        (normalize(municipality.department_name) === departmentText ||
          (municipality.department_code === '11' && departmentText === 'bogota d c')) &&
        (normalize(municipality.name) === cityText || normalize(municipality.name).startsWith(cityText)),
      ) ?? null);
    },
    setBaseUrl: () => {},
  };
  const cart = (): CartState => ({
    items: [{ product: { id: '7' }, itemType: 'product', quantity: 1, totalPrice: 1000 }],
    customer: { id: 99, first_name: 'Cliente', phone: '3001234567', addresses: [
      // Requirement 3 (coordinator, 2026-09) — a delivery method never quotes
      // without a resolved point: this saved address needs real coordinates
      // so the pre-existing method/rate/manual-cost tests below (which are
      // NOT about location-gating) keep exercising `/shipping/calculate`.
      // The location-gating itself gets its own dedicated tests further down.
      { id: 1, address_line1: 'Casa principal 1', city: 'Bogotá', state_province: 'Bogotá', country_code: 'CO', is_primary: true, latitude: 4.65, longitude: -74.05 },
      { ...originalAddress, id: 33, is_primary: false },
    ] },
    summary: { total: 1000 }, linkedOrderId: 700,
    shippingContext: { orderId: 700, customerId: 99, deliveryType: 'direct_delivery',
      shippingAddressId: 33, billingAddressId: 44, shippingMethodId: 7,
      shippingRateId: 88, shippingCost: 12500.5,
      shippingAddress: originalAddress, shippingMethod: originalMethod },
  } as unknown as CartState);
  const quote = (methodId: number, cost: number, id = 90): PosShippingOption => ({
    id, method_id: methodId, method_name: 'Método', method_type: 'carrier', cost, currency: 'COP',
  });
  const latestQuote = () => quotes[quotes.length - 1];
  const mount = (state = cart(), availableMethods = [firstMethod, originalMethod]) => {
    fixture.componentRef.setInput('cartState', state);
    fixture.detectChanges();
    methods.next(availableMethods);
    fixture.detectChanges();
  };
  const selectMunicipality = (
    form: AddressFormFieldsComponent,
    departmentCode: string,
    municipalityCode: string,
  ) => {
    form.onDepartmentChange(departmentCode);
    form.onCityChange(municipalityCode);
  };
  const renderClientDeliveryDetails = () => {
    const template = component.clientDeliveryDetails();
    expect(template).toBeTruthy();
    return fixture.componentRef.injector
      .get(ViewContainerRef)
      .createEmbeddedView(template!);
  };

  beforeEach(async () => {
    methods = new Subject();
    quotes = [];
    pickupQuotes = [];
    calculate = jasmine.createSpy('calculateShipping').and.callFake(() => {
      const response = new Subject<PosShippingOption[]>();
      quotes.push(response);
      return response.asObservable();
    });
    quotePickup = jasmine.createSpy('quotePickupShipping').and.callFake(() => {
      const response = new Subject<PosShippingOption[]>();
      pickupQuotes.push(response);
      return response.asObservable();
    });
    manualQuote = jasmine.createSpy('quoteManualShipping').and.callFake(
      (_methodId: number, rateId: number, price: number) => of({
        shipping_rate_id: rateId,
        manual_shipping_price: price,
        shipping_cost: price,
        base: price,
        shipping_tax_amount: 0,
        tax_is_inclusive: null,
      }),
    );
    customers = jasmine.createSpyObj<CustomersService>('CustomersService', ['createCustomerAddress', 'updateCustomerAddress']);
    TestBed.configureTestingModule({
      imports: [PosShippingStepComponent],
      providers: [
        { provide: Router, useValue: { navigate: () => {} } },
        { provide: PosPaymentService, useValue: {} },
        { provide: SaleTicketAutoPrintService, useValue: {
          afterCharge: jasmine.createSpy('afterCharge'),
          recoverLostCharge: jasmine.createSpy('recoverLostCharge').and.returnValue(<T>(charge$: T) => charge$),
        } },
        { provide: PosShippingService, useValue: { getShippingMethods: () => methods, calculateShipping: calculate, quotePickupShipping: quotePickup, quoteManualShipping: manualQuote, getAddressScope: () => of(null) } },
        { provide: CustomersService, useValue: customers },
        { provide: ToastService, useValue: { show: () => {} } },
        { provide: CurrencyFormatService, useValue: {
          currencySymbol: signal('$'), currencyDecimals: signal(2),
          loadCurrency: () => {}, format: (v: number) => `$${v}`,
        } },
        { provide: CountryService, useValue: { getCountries: () => of([{ code: 'CO', name: 'Colombia' }]), getDefaultCountry: () => ({ code: 'CO' }) } },
        { provide: DianMunicipalityLookupService, useValue: municipalityLookup },
        { provide: GeocodingService, useValue: { forward: () => of(null), reverse: () => of(null), municipalityCenter: () => of(null) } },
      ],
    });
    TestBed.overrideComponent(PosShippingStepComponent, { set: {
      imports: [FormsModule, ReactiveFormsModule, AddressFormFieldsComponent, CurrencyStubPipe],
      schemas: [NO_ERRORS_SCHEMA],
    } });
    // Keep the real form's effects/outputs/validators, not its map/lookup controls.
    TestBed.overrideComponent(AddressFormFieldsComponent, { set: { template: '', imports: [] } });
    await TestBed.compileComponents();
    fixture = TestBed.createComponent(PosShippingStepComponent);
    component = fixture.componentInstance;
    // Hotfix pos-direccion-cliente (P2): los tests existentes ejercitan el
    // precio a mano con el permiso; los de su ausencia lo apagan.
    fixture.componentRef.setInput('canOverridePrice', true);
  });

  it('hydrates non-first method, non-primary address, original rate/cost without quotation', () => {
    mount();
    expect(component.selectedShippingMethod()?.id).toBe(7);
    expect(component.addressId()).toBe(33);
    expect(component.initialAddress()).toEqual(originalAddress);
    expect(component.shippingRateId()).toBe(88);
    expect(component.shippingCost()).toBe(12500.5);
    expect(component.totalWithShipping()).toBe(13500.5);
    expect(component.hasShippingChanges()).toBeFalse();
    expect(calculate).not.toHaveBeenCalled();
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
  });

  it('QUI-1312: an address typed in a chat enters as a new one, never over a saved one', () => {
    const state = cart();
    mount({ ...state, linkedOrderId: null, shippingContext: null } as unknown as CartState);
    component.prefillTypedAddress({
      address_line1: 'calle 10 #5-20', city: 'Cali', state_province: 'Valle del Cauca', country_code: 'CO',
    } as never);
    fixture.detectChanges();
    expect(component.addressId()).toBeNull();
    expect(component.address()?.address_line1).toBe('calle 10 #5-20');
    expect(component.address()?.city).toBe('Cali');
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
  });

  it('QUI-1312: only what the person does marks the address as made by hand', () => {
    const state = cart();
    mount({ ...state, linkedOrderId: null, shippingContext: null } as unknown as CartState);
    const typed = {
      address_line1: 'calle 10 #5-20', city: 'Cali', state_province: 'Valle del Cauca', country_code: 'CO',
    } as never;
    const form = () => {
      const view = renderClientDeliveryDetails();
      view.detectChanges();
      const debug = view.rootNodes
        .map((node) => getDebugNode(node))
        .filter((node): node is DebugElement => node instanceof DebugElement)
        .map((node) => node.query(By.directive(AddressFormFieldsComponent)))
        .find((node) => !!node);
      return debug!.componentInstance as AddressFormFieldsComponent;
    };
    expect(component.addressByHand()).toBeFalse();
    component.onSavedAddressTap(33);
    expect(component.addressByHand()).toBeTrue();
    component.prefillTypedAddress(typed);
    const fields = form();
    fixture.detectChanges();
    expect(component.addressByHand()).toBeFalse();
    // Only the pin of the map, without typing anything.
    fields.onLocated({ lat: 3.4, lng: -76.5 });
    expect(component.address()).toEqual(
      jasmine.objectContaining({ address_line1: 'calle 10 #5-20', latitude: 3.4, longitude: -76.5, pin_confirmed: true }),
    );
    expect(component.addressByHand()).toBeTrue();
    // Placed again with its pin: it is not an edit.
    component.prefillTypedAddress(component.address()!);
    fixture.detectChanges();
    expect(component.addressByHand()).toBeFalse();
  });

  describe('QUI-1312: a saved address corrected in a chat order', () => {
    const open = (orderOnly: boolean) => {
      fixture.componentRef.setInput('addressForOrderOnly', orderOnly);
      mount({ ...cart(), linkedOrderId: null, shippingContext: null } as unknown as CartState);
      component.editSavedAddress(33);
      fixture.detectChanges();
    };
    const edited = { ...originalAddress, address_line1: 'Calle 10 #5-28' };

    it('travels whole and without the id of the old one', () => {
      open(true);
      expect(component.buildShippingContext()?.shippingAddressId).toBe(33);
      component.onAddressChange(edited, true);
      const context = component.buildShippingContext()!;
      expect(context.shippingAddressId).toBeUndefined();
      expect(context.shippingAddress).toEqual(jasmine.objectContaining({
        address_line1: 'Calle 10 #5-28', address_line2: 'Piso 2', city: 'Cali', postal_code: '760001',
        latitude: 3.45, longitude: -76.5, recipient_phone: '3001234567',
      }));
      expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
      // Written back as it was: it is the saved one again.
      component.onAddressChange({ ...originalAddress }, true);
      expect(component.buildShippingContext()?.shippingAddressId).toBe(33);
    });

    it('only its pin moved also counts', () => {
      open(true);
      component.onAddressChange({ ...originalAddress, latitude: 3.4, longitude: -76.4, pin_confirmed: true }, false);
      const context = component.buildShippingContext()!;
      expect(context.shippingAddressId).toBeUndefined();
      expect(context.shippingAddress).toEqual(jasmine.objectContaining({ latitude: 3.4, longitude: -76.4 }));
    });

    it('at the register nothing changes', () => {
      open(false);
      component.onAddressChange(edited, true);
      const context = component.buildShippingContext()!;
      expect(context.shippingAddressId).toBe(33);
      expect(context.shippingAddress.address_line2).toBeUndefined();
    });
  });

  it('navigation and the real form initial country/municipality callbacks are not edits', () => {
    mount();
    component.goToShipSubStep(1);
    component.addressEditing.set(true);
    fixture.detectChanges();
    const form = fixture.debugElement.query(By.directive(AddressFormFieldsComponent)).componentInstance as AddressFormFieldsComponent;
    expect(form.allowGeolocation()).toBeTrue();
    expect(form.form.pristine).toBeTrue();
    expect(form.form.get('address_line1')?.value).toBe(originalAddress.address_line1);
    fixture.detectChanges();
    component.goToShipSubStep(2);
    component.attemptPrevSubStep();
    expect(component.hasShippingChanges()).toBeFalse();
    expect(component.address()).toEqual(originalAddress);
    expect(component.editorValidationError()).toBeNull();
    expect(calculate).not.toHaveBeenCalled();
  });

  it('real dirty address edits cannot pretend the original ID stores the changed text', () => {
    mount();
    component.goToShipSubStep(1);
    component.addressEditing.set(true);
    fixture.detectChanges();
    const form = fixture.debugElement.query(By.directive(AddressFormFieldsComponent)).componentInstance as AddressFormFieldsComponent;
    form.form.markAsDirty();
    form.form.get('address_line1')!.setValue('Otra dirección 123');
    fixture.detectChanges();
    latestQuote().next([quote(7, 14000)]);
    fixture.detectChanges();
    expect(component.hasShippingChanges()).toBeTrue();
    expect(component.editorValidationError()).toContain('Guarda la dirección');
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
  });

  it('selecting another saved address and matching quote produces a valid changed context', () => {
    mount();
    component.selectSavedAddress(1);
    expect(component.editorValidationError()).toContain('Espera');
    fixture.detectChanges();
    latestQuote().next([quote(7, 9000, 93)]);
    fixture.detectChanges();
    expect(component.hasShippingChanges()).toBeTrue();
    expect(component.editorValidationError()).toBeNull();
    expect(component.buildShippingContext()).toEqual(jasmine.objectContaining({
      deliveryType: 'direct_delivery', shippingAddressId: 1,
      shippingMethodId: 7, shippingRateId: 93, shippingCost: 9000,
    }));
  });

  it('edits the selected saved address without replacing its seed or persisting on open', () => {
    mount();
    const seed = component.initialAddress();
    component.editSavedAddress(33);

    expect(component.addressEditing()).toBeTrue();
    expect(component.addressId()).toBe(33);
    expect(component.hasShippingChanges()).toBeFalse();
    expect(component.editorValidationError()).toBeNull();
    expect(component.initialAddress()).toEqual(seed);
    expect(component.address()).toEqual(seed);
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(customers.updateCustomerAddress).not.toHaveBeenCalled();

    const edited = { ...originalAddress, address_line1: 'Calle modificada 9' };
    component.onAddressChange(edited, true);
    component.editSavedAddress(33);
    expect(component.address()).toEqual(edited);
    expect(component.initialAddress()).toEqual(seed);
    expect(component.addressEditing()).toBeTrue();
    expect(component.addressId()).toBe(33);
    expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
  });

  it('selects and prefills another saved address before opening its editor', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    mount(state);

    component.editSavedAddress(33);

    expect(component.addressId()).toBe(33);
    expect(component.addressEditing()).toBeTrue();
    expect(component.initialAddress()).toEqual(jasmine.objectContaining({
      address_line1: originalAddress.address_line1,
      city: originalAddress.city,
      state_province: originalAddress.state_province,
    }));
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
  });

  it('opens an unlocated saved address without triggering geocoding persistence', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [
      { ...originalAddress, id: 33, is_primary: true, type: 'shipping' },
      {
        id: 41, type: 'shipping', address_line1: 'Calle sin punto 2', city: 'Neiva',
        state_province: 'Huila', country_code: 'CO', phone_number: '3001234567',
        latitude: null, longitude: null, is_primary: false,
      },
    ] };
    const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
    geocoding.forward = jasmine.createSpy('forward').and.returnValue(of(null));
    mount(state);

    component.editSavedAddress(41);

    expect(component.addressId()).toBe(41);
    expect(component.addressEditing()).toBeTrue();
    expect(component.address()?.latitude).toBeNull();
    expect(geocoding.forward).not.toHaveBeenCalled();
    expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
  });

  it('ignores edit requests for an address outside the current customer', () => {
    mount();
    const address = component.address();
    const seed = component.initialAddress();

    component.editSavedAddress(999);

    expect(component.addressId()).toBe(33);
    expect(component.address()).toBe(address);
    expect(component.initialAddress()).toBe(seed);
    expect(component.addressEditing()).toBeFalse();
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
  });

  it('persists an explicit saved-address text edit with UPDATE on the same id', () => {
    customers.updateCustomerAddress.and.returnValue(of({ id: 33 }));
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    mount(state);
    component.editSavedAddress(33);
    component.onAddressChange({ ...originalAddress, address_line1: 'Calle actualizada 15' }, true);
    const processOrder = spyOn<any>(component, 'processOrder');

    (component as any).persistAddressThenProcess(
      component.address(), (component as any).buildShippingAddress(), 'home_delivery', null,
    );

    expect(customers.updateCustomerAddress).toHaveBeenCalledWith(33,
      jasmine.objectContaining({ address_line_1: 'Calle actualizada 15' }));
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(processOrder).toHaveBeenCalled();
  });

  it('una guardada movida a otra dirección sin punto: el UPDATE borra el punto viejo de la libreta', () => {
    customers.updateCustomerAddress.and.returnValue(of({ id: 33 }));
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    mount(state);
    component.editSavedAddress(33);
    component.onAddressChange({ ...originalAddress, address_line1: 'Calle nueva 99', latitude: null, longitude: null }, true);
    spyOn<any>(component, 'processOrder');

    (component as any).persistAddressThenProcess(
      component.address(), (component as any).buildShippingAddress(), 'home_delivery', null,
    );

    expect(customers.updateCustomerAddress).toHaveBeenCalledWith(33,
      jasmine.objectContaining({ address_line_1: 'Calle nueva 99', latitude: null, longitude: null }));
  });

  it('una guardada con solo otro código postal y sin punto en el formulario: el UPDATE no toca el punto', () => {
    customers.updateCustomerAddress.and.returnValue(of({ id: 33 }));
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    mount(state);
    component.editSavedAddress(33);
    component.onAddressChange({ ...originalAddress, postal_code: '760002', latitude: null, longitude: null }, true);
    spyOn<any>(component, 'processOrder');

    (component as any).persistAddressThenProcess(
      component.address(), (component as any).buildShippingAddress(), 'home_delivery', null,
    );

    expect(customers.updateCustomerAddress).toHaveBeenCalled();
    const dto = customers.updateCustomerAddress.calls.mostRecent().args[1];
    expect('latitude' in dto).toBeFalse();
    expect('longitude' in dto).toBeFalse();
  });

  it('shows sibling accessible edit buttons for every saved address in both POS surfaces', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    fixture.componentRef.setInput('detailsInCliente', true);
    mount(state);
    const embeddedView = renderClientDeliveryDetails();
    try {
      embeddedView.detectChanges();
      const root = embeddedView.rootNodes
        .map((rootNode) => getDebugNode(rootNode) as DebugElement | null)
        .find((debugNode) => !!debugNode && debugNode.query(By.css('.saved-addresses')));
      const cards = root?.queryAll(By.css('.saved-address-card')) ?? [];
      expect(cards.length).toBe(state.customer!.addresses!.length);
      for (const card of cards) {
        const buttons = card.queryAll(By.css('button'));
        expect(buttons.length).toBe(2);
        expect(buttons[0].nativeElement.contains(buttons[1].nativeElement)).toBeFalse();
        const edit = card.query(By.css('button.saved-address-edit'));
        expect(edit.attributes['aria-label']).toContain('Editar dirección');
        expect(edit.attributes['title']).toContain('Editar dirección');
        expect(edit.query(By.css('app-icon'))).toBeTruthy();
        expect(card.query(By.css('button.saved-address-select'))).toBeTruthy();
      }
      cards[1].query(By.css('button.saved-address-edit')).triggerEventHandler('click', null);
      embeddedView.detectChanges();
      expect(component.addressId()).toBe(state.customer!.addresses![1].id);
      expect(component.addressEditing()).toBeTrue();
      expect(customers.createCustomerAddress).not.toHaveBeenCalled();
      expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
    } finally {
      embeddedView.destroy();
    }

    fixture.componentRef.setInput('detailsInCliente', false);
    fixture.detectChanges();
    component.goToShipSubStep(1);
    fixture.detectChanges();
    const inlineCards = fixture.debugElement.queryAll(By.css('.saved-address-card'));
    expect(inlineCards.length).toBe(state.customer!.addresses!.length);
    for (const card of inlineCards) {
      const buttons = card.queryAll(By.css('button'));
      expect(buttons.length).toBe(2);
      expect(buttons[0].nativeElement.contains(buttons[1].nativeElement)).toBeFalse();
      const edit = card.query(By.css('button.saved-address-edit'));
      expect(edit.attributes['aria-label'])
        .toContain('Editar dirección');
      expect(edit.attributes['title']).toContain('Editar dirección');
      expect(edit.query(By.css('app-icon'))).toBeTruthy();
    }
    inlineCards[0].query(By.css('button.saved-address-edit')).triggerEventHandler('click', null);
    fixture.detectChanges();
    expect(component.addressId()).toBe(state.customer!.addresses![0].id);
    expect(component.addressEditing()).toBeTrue();
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
  });

  it('selecting the existing method/address again does not requote or dirty', () => {
    mount();
    component.selectShippingMethod(originalMethod);
    component.selectSavedAddress(33);
    fixture.detectChanges();
    expect(calculate).not.toHaveBeenCalled();
    expect(component.hasShippingChanges()).toBeFalse();
  });

  it('ignores stale quotes after a second method selection, including before effects run', () => {
    mount();
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    const stale = latestQuote();
    component.selectShippingMethod(originalMethod);
    stale.next([quote(1, 111)]);
    expect(component.shippingCost()).toBe(12500.5);
    fixture.detectChanges();
    // Reverting to the untouched method does not need another quote.
    expect(component.hasShippingChanges()).toBeFalse();
    expect(component.buildShippingContext()?.shippingMethodId).toBe(7);
  });

  it('does not apply another method rate when the selected method has no matching quote', () => {
    mount();
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    latestQuote().next([quote(7, 200)]);
    fixture.detectChanges();
    expect(component.shippingCost()).toBe(12500.5);
    expect(component.quoteError()).toBe('No hay una tarifa disponible para "Mensajero".');
    expect(component.editorValidationError()).toContain('No hay una tarifa disponible');
    expect(component.canConfirm()).toBeFalse();
  });

  it('requires explicit choice before accepting a zero custom amount for a no-rate delivery method', () => {
    mount();
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    latestQuote().next([]);
    fixture.detectChanges();

    expect(component.canConfirm()).toBeFalse();
    expect(component.manualCostOverride()).toBeFalse();
    component.useCustomShippingRate();

    expect(component.manualCostOverride()).toBeTrue();
    expect(component.manualShippingPrice()).toBe(0);
    expect(component.shippingRateId()).toBeNull();
    expect(component.calculatedShippingCost()).toBeNull();
    expect(component.shippingCost()).toBe(0);
    expect(component.quoteError()).toBeNull();
    expect(component.canConfirm()).toBeTrue();
    expect(component.totalWithShipping()).toBe(1000);
    expect(component.buildShippingContext()).toEqual(jasmine.objectContaining({
      shippingRateId: null, shippingCost: 0, manualShippingPrice: 0,
      manualCostOverride: true,
    }));
  });

  it('includes positive custom amount without a rate in sale payload and totals', () => {
    mount();
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    latestQuote().next([]);
    fixture.detectChanges();
    component.useCustomShippingRate();
    component.onShippingCostChange(2500.5);

    expect(component.shippingCost()).toBe(2500.5);
    expect(component.totalWithShipping()).toBe(3500.5);
    expect(component.canConfirm()).toBeTrue();
    const payment = TestBed.inject(PosPaymentService) as any;
    payment.processShippingSale = jasmine.createSpy('processShippingSale').and.returnValue(
      of({ success: true, order: { id: 700 } }),
    );
    (component as any).processOrder(
      (component as any).buildShippingAddress(), 'home_delivery', null, 33,
    );

    expect(payment.processShippingSale.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      shippingRateId: null, shippingCost: 2500.5, manualShippingPrice: 2500.5,
      manualCostOverride: true,
    }));
  });

  it('keeps missing/inactive original method and address without default fallback, with warning', () => {
    const state = cart();
    state.shippingContext!.shippingAddress = null;
    state.shippingContext!.shippingMethod = { ...originalMethod, is_active: false };
    fixture.componentRef.setInput('cartState', state);
    fixture.detectChanges();
    methods.next([firstMethod]);
    fixture.detectChanges();
    expect(component.selectedShippingMethod()?.id).toBe(7);
    expect(component.address()).toBeNull();
    expect(component.addressId()).toBe(33);
    expect(component.preservationWarning()).toBeTruthy();
    expect(component.editorValidationError()).toBeNull();
    expect(component.attemptNextSubStep()).toBeTrue();
    expect(component.validateDetailsForCliente()).toBeTrue();
    expect(calculate).not.toHaveBeenCalled();
  });

  it('customer change clears the former destination and requires an explicit saved address', () => {
    const state = cart();
    mount(state);
    fixture.componentRef.setInput('cartState', { ...state, customer: {
      ...state.customer!, id: 100, addresses: [{ ...state.customer!.addresses![0], id: 1001 }],
    } });
    // The owner check is synchronous: do not trust the previous address before
    // the customer-change hydration effect has had a render turn.
    expect(component.editorValidationError()).toContain('Cambiaste el cliente');
    fixture.detectChanges();
    expect(component.address()).toBeNull();
    expect(component.addressId()).toBeNull();
    expect(component.editorValidationError()).toContain('Cambiaste el cliente');
    expect(component.validateDetailsForCliente()).toBeFalse();
    component.selectSavedAddress(33); // Former customer ID is not selectable.
    expect(component.addressId()).toBeNull();
    component.selectSavedAddress(1001);
    fixture.detectChanges();
    latestQuote().next([quote(7, 9000)]);
    fixture.detectChanges();
    expect(component.editorValidationError()).toBeNull();
    expect(component.buildShippingContext()?.shippingAddressId).toBe(1001);
  });

  // ── Hotfix pos-direccion-cliente ─────────────────────────────────────────
  // Como cajero en el POS con envío a domicilio, quiero que al cambiar, quitar
  // o crear el cliente no quede el costo ni la tarifa del cliente anterior,
  // para no cobrar un envío calculado para otra dirección.
  describe('hotfix pos-direccion-cliente', () => {
    const freshCart = (): CartState => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      return state;
    };
    const quotedFresh = () => {
      const state = freshCart();
      mount(state);
      latestQuote().next([quote(1, 7000)]);
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(7000);
      expect(component.shippingRateId()).toBe(90);
      expect(component.calculatedShippingCost()).toBe(7000);
      return state;
    };
    const expectNoQuote = () => {
      expect(component.shippingCost()).toBe(0);
      expect(component.shippingRateId()).toBeNull();
      expect(component.calculatedShippingCost()).toBeNull();
      expect(component.deliveryDetailsComplete()).toBeFalse();
    };

    it('H1: cliente con dirección → cliente sin dirección limpia costo, tarifa y cálculo', () => {
      const state = quotedFresh();
      fixture.componentRef.setInput('cartState', { ...state, customer: {
        ...state.customer!, id: 100, first_name: 'Nueva', addresses: [],
      } });
      fixture.detectChanges();
      expect(component.address()).toBeNull();
      expectNoQuote();
    });

    it('H1: quitar el cliente (null) limpia costo y tarifa', () => {
      const state = quotedFresh();
      fixture.componentRef.setInput('cartState', { ...state, customer: null });
      fixture.detectChanges();
      expect(component.address()).toBeNull();
      expectNoQuote();
    });

    it('H1: un precio puesto a mano para el cliente anterior se apaga al cambiar de cliente', () => {
      const state = quotedFresh();
      component.onShippingCostChange(3000);
      component.manualShippingReason.set('Vecino');
      expect(component.manualCostOverride()).toBeTrue();
      fixture.componentRef.setInput('cartState', { ...state, customer: {
        ...state.customer!, id: 100, addresses: [],
      } });
      fixture.detectChanges();
      expect(component.manualCostOverride()).toBeFalse();
      expect(component.manualShippingPrice()).toBe(0);
      expect(component.manualShippingReason()).toBe('');
      expectNoQuote();
    });

    it('H1: el cliente nuevo con dirección se cotiza de nuevo con la suya', () => {
      const state = quotedFresh();
      const calls = calculate.calls.count();
      fixture.componentRef.setInput('cartState', { ...state, customer: {
        ...state.customer!, id: 100, addresses: [{ ...state.customer!.addresses![0], id: 1001 }],
      } });
      fixture.detectChanges();
      expect(component.addressId()).toBe(1001);
      expect(calculate.calls.count()).toBe(calls + 1);
      latestQuote().next([quote(1, 9000, 91)]);
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(9000);
      expect(component.shippingRateId()).toBe(91);
      expect(component.deliveryDetailsComplete()).toBeTrue();
    });

    it('H2: en el mismo tick del cambio de cliente la dirección anterior no responde el domicilio', () => {
      const state = quotedFresh();
      expect(component.deliveryDetailsComplete()).toBeTrue();
      fixture.componentRef.setInput('cartState', { ...state, customer: {
        ...state.customer!, id: 100, addresses: [{ ...state.customer!.addresses![0], id: 1001 }],
      } });
      // Sin detectChanges: la hidratación todavía no corrió.
      expect(component.addressBelongsToOtherCustomer()).toBeTrue();
      expect(component.deliveryDetailsComplete()).toBeFalse();
      expect(component.missingDeliveryDetail()).toBe('address');
    });

    it('P2: sin el permiso no se ofrece «Editar costo manualmente» ni el precio a mano', () => {
      fixture.componentRef.setInput('canOverridePrice', false);
      quotedFresh();
      component.goToShipSubStep(2);
      fixture.detectChanges();
      const host = fixture.nativeElement as HTMLElement;
      expect(host.querySelector('[data-testid="pos-manual-shipping-toggle"]')).toBeNull();
      component.toggleManualCost();
      component.onShippingCostChange(3000);
      component.useCustomShippingRate();
      expect(component.manualCostOverride()).toBeFalse();
      expect(component.shippingCost()).toBe(7000);
    });

    it('P2: con el permiso se ve el toggle y el motivo opcional viaja con el precio a mano', () => {
      quotedFresh();
      component.goToShipSubStep(2);
      fixture.detectChanges();
      const host = fixture.nativeElement as HTMLElement;
      expect(host.querySelector('[data-testid="pos-manual-shipping-toggle"]')).not.toBeNull();
      component.toggleManualCost();
      fixture.detectChanges();
      expect(host.querySelector('[data-testid="pos-manual-shipping-reason"]')).not.toBeNull();
      component.onShippingCostChange(3000);
      component.manualShippingReason.set('  Cliente frecuente ');
      expect(component.buildShippingContext()).toEqual(jasmine.objectContaining({
        manualShippingPrice: 3000, manualShippingReason: 'Cliente frecuente',
      }));
      component.manualShippingReason.set('   ');
      expect(component.buildShippingContext()?.manualShippingReason).toBeUndefined();
    });
  });

  it('changing order drops dirty edits and rejects the previous order quote', () => {
    mount();
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    const stale = latestQuote();
    const other = cart();
    other.linkedOrderId = 701;
    other.shippingContext = { ...other.shippingContext!, orderId: 701, shippingCost: 22000 };
    fixture.componentRef.setInput('cartState', other);
    fixture.detectChanges();
    stale.next([quote(1, 1)]);
    expect(component.shippingCost()).toBe(22000);
    expect(component.selectedShippingMethod()?.id).toBe(7);
    expect(component.hasShippingChanges()).toBeFalse();
  });

  it('fresh cart still selects the first active method and primary customer address', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    mount(state);
    expect(component.selectedShippingMethod()?.id).toBe(1);
    expect(component.addressId()).toBe(1);
    expect(component.address()?.phone_number).toBe('3001234567');
    expect(calculate).toHaveBeenCalled();
    component.goToShipSubStep(1);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Casa principal 1');
    latestQuote().next([quote(1, 7000)]);
    fixture.detectChanges();
    expect(component.shippingCost()).toBe(7000);
  });

  it('precarga teléfono al crear dirección y permite un teléfono de destinatario distinto', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [] };
    mount(state);
    expect(component.initialAddress()?.phone_number).toBe('3001234567');
    expect(component.addressValid()).toBeFalse();
    component.address.set({ ...originalAddress, phone_number: '3117654321' });
    component.addressValid.set(true);
    expect(component.buildShippingContext()?.shippingAddress.recipient_phone).toBe('3117654321');
  });

  it('usar otra dirección crea un destino nuevo sin reutilizar el id guardado', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    mount(state);
    expect(component.addressId()).toBe(1);
    component.beginNewAddress();
    expect(component.addressId()).toBeNull();
    expect(component.initialAddress()?.phone_number).toBe('3001234567');
    expect(component.addressValid()).toBeFalse();
    component.onAddressChange({ ...originalAddress, address_line1: 'Calle nueva 10' }, true);
    component.onAddressValidChange(true);
    expect(component.buildShippingContext()?.shippingAddressId).toBeUndefined();
  });

  it('H6 — dirección guardada sin state_province muestra el formulario y al elegir ubicación DANE queda válida', () => {
    // `state_province` es nullable en Prisma; `phone_number` se rellena aparte
    // desde `customer.phone` en `toAddressPayload`. Se omite también el código
    // DANE para probar que el cajero puede completar la ubicación desde el form.
    const incompleteSaved = {
      ...originalAddress,
      id: 55,
      type: 'shipping',
      is_primary: true,
      state_province: null as any,
      municipality_code: null,
    };
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [incompleteSaved] };
    fixture.componentRef.setInput('detailsInCliente', true);
    mount(state);

    expect(component.addressId()).toBe(55);
    expect(component.addressValid()).toBeFalse();
    component.selectShippingMethod(firstMethod, { advance: false });
    fixture.detectChanges();

    // Antes de este fix, la plantilla `#clientDeliveryDetails` solo mostraba
    // resumen + "Usar otra dirección" (formulario vacío) para este caso; el
    // fix reabre el mismo formulario precargado con la dirección guardada.
    expect(component.addressEditing()).toBeTrue();
    expect(component.initialAddress()).toEqual(jasmine.objectContaining({
      address_line1: originalAddress.address_line1, city: originalAddress.city,
      state_province: null,
    }));
    expect(component.missingAddressFieldsLabel()).toBe('el departamento');

    // En producción el checkout-shell proyecta esta TemplateRef junto al paso
    // Cliente. La fixture de este spec monta el paso aislado, así que se inserta
    // la misma vista proyectada para ejercitar el editor real y sus outputs.
    const template = component.clientDeliveryDetails();
    expect(template).toBeTruthy();
    const embeddedView = fixture.componentRef.injector
      .get(ViewContainerRef)
      .createEmbeddedView(template!);
    try {
      embeddedView.detectChanges();
      const formElement = embeddedView.rootNodes
        .map((rootNode) => getDebugNode(rootNode) as DebugElement | null)
        .filter((debugNode): debugNode is DebugElement => !!debugNode)
        .map((debugNode) => debugNode.query(By.directive(AddressFormFieldsComponent)))
        .find((debugNode) => !!debugNode);
      expect(formElement).toBeTruthy();

      // El cajero completa departamento y municipio como ubicación DANE coherente.
      const form = formElement!.componentInstance as AddressFormFieldsComponent;
      expect(form.allowGeolocation()).toBeTrue();
      selectMunicipality(form, '76', '76001');
      embeddedView.detectChanges();
      fixture.detectChanges();

      expect(component.addressValid()).toBeTrue();
      expect(component.addressId()).toBe(55); // sigue siendo UPDATE sobre el mismo id, no uno nuevo
    } finally {
      embeddedView.destroy();
    }
  });

  it('en Cliente muestra solo costo en Envío y exige método y dirección antes de avanzar', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    fixture.componentRef.setInput('detailsInCliente', true);
    mount(state);
    expect(component.clientDeliveryDetails()).toBeTruthy();
    expect(fixture.debugElement.query(By.css('app-address-form-fields'))).toBeFalsy();
    expect(component.isCostSubStep()).toBeTrue();
    component.selectedShippingMethod.set(null);
    expect(component.validateDetailsForCliente()).toBeFalse();
    component.selectedShippingMethod.set(firstMethod);
    component.address.set(null);
    component.addressValid.set(false);
    expect(component.validateDetailsForCliente()).toBeFalse();
    expect(component.showAddressErrors()).toBeTrue();
  });

  it('R3 — tocar método o dirección avisa al shell; deliveryDetailsComplete refleja lo que falta', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    fixture.componentRef.setInput('detailsInCliente', true);
    mount(state);
    let taps = 0;
    component.selectionMade.subscribe(() => taps++);

    component.selectedShippingMethod.set(null);
    expect(component.deliveryDetailsComplete()).toBeFalse();

    component.onMethodTap(firstMethod);
    component.address.set(null);
    component.addressValid.set(false);
    expect(taps).toBe(1);
    expect(component.deliveryDetailsComplete()).toBeFalse();

    component.onSavedAddressTap(33);
    expect(taps).toBe(2);
    expect(component.selectedShippingMethod()?.id).toBe(firstMethod.id);
  });

  it('QUI-844 — solo los métodos activos se muestran al elegir envío a domicilio', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    fixture.componentRef.setInput('cartState', state);
    fixture.detectChanges();
    methods.next([
      firstMethod,
      { ...originalMethod, id: 9, name: 'Apagado', is_active: false },
    ]);
    fixture.detectChanges();
    expect(component.activeShippingMethods().map((m) => m.id)).toEqual([1]);
    const cards = fixture.debugElement.queryAll(By.css('.method-card'));
    expect(cards.length).toBe(1);
    expect(cards[0].nativeElement.textContent).toContain('Mensajero');
  });

  it('keeps a declared delivery address visibly invalid without a shipping method and does not charge', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    mount(state);
    component.shippingMethods.set([]);
    component.selectedShippingMethod.set(null);
    fixture.detectChanges();

    expect(component.missingShippingMethodReason()).toContain('antes de guardar o cobrar');
    expect(fixture.nativeElement.textContent).toContain('Selecciona un método de envío antes de guardar o cobrar');
    expect(component.canConfirm()).toBeFalse();
    expect(component.buildShippingContext()).toBeNull();
    component.execute({ mode: 'contado' } as any);
    expect(component.isProcessing()).toBeFalse();
  });

  it('does not require a delivery address for an explicitly selected pickup method', () => {
    mount();
    const pickup: PosShippingMethod = { id: 9, name: 'Recoger', type: 'pickup', is_active: true };
    component.shippingMethods.set([...component.shippingMethods(), pickup]);
    component.selectShippingMethod(pickup);
    component.address.set(null);
    component.addressValid.set(false);
    fixture.detectChanges();

    expect(component.missingShippingMethodReason()).toBeNull();
    expect(quotePickup).toHaveBeenCalledWith(9);
    expect(calculate).not.toHaveBeenCalled();
    expect(component.canConfirm()).toBeFalse(); // still waiting for a real configured rate
    pickupQuotes[0].next([{
      ...quote(9, 8500, 109), method_type: 'pickup', method_name: 'Recoger en tienda',
    }]);
    fixture.detectChanges();

    expect(component.shippingRateId()).toBe(109);
    expect(component.shippingCost()).toBe(8500);
    expect(component.totalWithShipping()).toBe(9500);
    expect(component.canConfirm()).toBeTrue();
    expect(component.buildShippingContext()?.deliveryType).toBe('pickup');
    expect(component.buildShippingContext()?.shippingAddress).not.toEqual(jasmine.objectContaining({ latitude: jasmine.any(Number), longitude: jasmine.any(Number) }));
  });

  it('muestra pickup activo en métodos nuevos y oculta los inactivos', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
    const inactivePickup: PosShippingMethod = { id: 10, name: 'Pickup inactivo', type: 'pickup', is_active: false };
    mount(state, [firstMethod, pickup, inactivePickup]);

    expect(component.activeShippingMethods().map((method) => method.id)).toEqual([1, 9]);
    const cards = fixture.debugElement.queryAll(By.css('.method-card'));
    expect(cards.some((card) => card.nativeElement.textContent.includes('Recoger en tienda'))).toBeTrue();
    expect(cards.some((card) => card.nativeElement.textContent.includes('Pickup inactivo'))).toBeFalse();
  });

  it('en domicilio nuevo no autoselecciona «Recoger en tienda» aunque sea el primer método', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
    mount(state, [pickup, firstMethod]);

    expect(component.selectedShippingMethod()?.id).toBe(firstMethod.id);
    expect(component.isPickupMethod()).toBeFalse();
  });

  it('acepta $0 solo cuando viene de una tarifa pickup real', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [] };
    const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
    mount(state, [firstMethod, pickup]);
    component.selectShippingMethod(pickup);
    fixture.detectChanges();
    pickupQuotes[0].next([{ ...quote(9, 0, 90), method_type: 'pickup' }]);
    fixture.detectChanges();

    expect(component.shippingCost()).toBe(0);
    expect(component.shippingRateId()).toBe(90);
    expect(component.canConfirm()).toBeTrue();
  });

  it('bloquea pickup si el backend no devuelve tarifas activas', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [] };
    const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
    mount(state, [firstMethod, pickup]);
    component.selectShippingMethod(pickup);
    fixture.detectChanges();
    pickupQuotes[0].next([]);
    fixture.detectChanges();

    expect(component.shippingRateId()).toBeNull();
    expect(component.shippingCost()).toBe(0);
    expect(component.quoteError()).toBe('No hay tarifa activa para recoger en tienda');
    expect(component.canConfirm()).toBeFalse();
  });

  it('permite pickup sin dirección con costo personalizado solo tras la acción explícita', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [] };
    const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
    mount(state, [firstMethod, pickup]);
    component.selectShippingMethod(pickup);
    fixture.detectChanges();
    pickupQuotes[0].next([]);
    fixture.detectChanges();

    expect(component.address()).toBeNull();
    expect(component.canConfirm()).toBeFalse();
    component.useCustomShippingRate();

    expect(component.manualCostOverride()).toBeTrue();
    expect(component.shippingRateId()).toBeNull();
    expect(component.manualShippingPrice()).toBe(0);
    expect(component.shippingCost()).toBe(0);
    expect(component.canConfirm()).toBeTrue();
    expect(component.buildShippingContext()).toEqual(jasmine.objectContaining({
      deliveryType: 'pickup', shippingAddressId: undefined,
      shippingRateId: null, manualShippingPrice: 0, manualCostOverride: true,
    }));
  });

  it('offers custom price for an untouched historical pickup without changing its cost before click', () => {
    const state = cart();
    const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
    state.shippingContext = {
      ...state.shippingContext!, shippingMethodId: pickup.id, shippingMethod: pickup,
      deliveryType: 'pickup', shippingAddressId: null, shippingAddress: null,
      shippingRateId: null, shippingCost: 4800,
    };
    mount(state, [pickup]);
    component.goToShipSubStep(1);
    fixture.detectChanges();

    expect(component.manualCostOverride()).toBeFalse();
    expect(component.shippingCost()).toBe(4800);
    expect(component.canConfirm()).toBeTrue();
    expect(component.shippingCostPending()).toBeFalse();
    const action = fixture.debugElement.query(By.css('.cost-card button.custom-rate-btn'));
    expect(action.nativeElement.textContent).toContain('Usar tarifa personalizada');
    action.triggerEventHandler('click', null);
    fixture.detectChanges();

    expect(component.manualCostOverride()).toBeTrue();
    expect(component.manualShippingPrice()).toBe(0);
    expect(component.shippingCost()).toBe(0);
    expect(component.shippingCostPending()).toBeFalse();
  });

  it('rejects custom price when address is invalid, amount invalid, or method inactive', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [
      { id: 501, address_line1: 'Calle sin punto 1', city: 'Neiva',
        state_province: 'Huila', country_code: 'CO', is_primary: true, type: 'shipping' },
    ] };
    mount(state);
    component.addressValid.set(false);
    component.useCustomShippingRate();
    expect(component.manualCostOverride()).toBeFalse();
    expect(component.canConfirm()).toBeFalse();

    const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
    component.selectShippingMethod(pickup);
    fixture.detectChanges();
    pickupQuotes[0].next([]);
    fixture.detectChanges();
    component.useCustomShippingRate();
    component.onShippingCostChange(-1);
    expect(component.quoteError()).toBe('Ingresa un costo de envío válido.');
    expect(component.canConfirm()).toBeFalse();

    component.onShippingCostChange(1.001);
    expect(component.quoteError()).toBe('Ingresa un costo de envío válido.');
    expect(component.canConfirm()).toBeFalse();

    component.manualCostOverride.set(false);
    component.selectedShippingMethod.set({ ...pickup, is_active: false });
    component.useCustomShippingRate();
    expect(component.manualCostOverride()).toBeFalse();
  });

  it('ignores an outstanding automatic quote after explicit custom-rate fallback', () => {
    mount();
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    const staleQuote = latestQuote();
    staleQuote.next([]);
    fixture.detectChanges();
    component.useCustomShippingRate();
    staleQuote.next([quote(1, 9999, 119)]);
    fixture.detectChanges();

    expect(component.manualCostOverride()).toBeTrue();
    expect(component.shippingRateId()).toBeNull();
    expect(component.shippingCost()).toBe(0);
  });

  it('clears the custom amount and blocks again when returning to automatic with no quote', () => {
    mount();
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    latestQuote().next([]);
    fixture.detectChanges();
    component.useCustomShippingRate();
    component.onShippingCostChange(2800);
    component.useAutomaticShippingRate();
    fixture.detectChanges();

    expect(component.manualCostOverride()).toBeFalse();
    expect(component.manualShippingPrice()).toBe(0);
    expect(component.shippingCost()).toBe(0);
    expect(component.quoteError()).toBeNull();
    latestQuote().next([]);
    fixture.detectChanges();
    expect(component.manualCostOverride()).toBeFalse();
    expect(component.shippingCost()).toBe(0);
    expect(component.quoteError()).toBe('No hay una tarifa disponible para "Mensajero".');
    expect(component.canConfirm()).toBeFalse();
  });

  it('descarta pickup quote tardía al cambiar a un método de domicilio', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
    mount(state, [firstMethod, pickup, originalMethod]);
    component.selectShippingMethod(pickup);
    fixture.detectChanges();
    const stalePickup = pickupQuotes[0];
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    stalePickup.next([{ ...quote(9, 30000, 901), method_type: 'pickup' }]);
    latestQuote().next([quote(1, 7000, 201)]);
    fixture.detectChanges();

    expect(component.selectedShippingMethod()?.id).toBe(1);
    expect(component.shippingRateId()).toBe(201);
    expect(component.shippingCost()).toBe(7000);
  });

  it('preserva snapshot pickup histórico intacto sin recotizar aunque no tenga rate id', () => {
    const state = cart();
    const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
    state.shippingContext = {
      ...state.shippingContext!, deliveryType: 'pickup', shippingMethodId: 9,
      shippingMethod: pickup, shippingAddressId: null, shippingAddress: null,
      shippingRateId: null, shippingCost: 6400,
    };
    mount(state, [firstMethod, pickup, originalMethod]);

    expect(component.selectedShippingMethod()?.id).toBe(9);
    expect(component.shippingCost()).toBe(6400);
    expect(component.shippingRateId()).toBeNull();
    expect(component.hasShippingChanges()).toBeFalse();
    expect(component.canConfirm()).toBeTrue();
    expect(quotePickup).not.toHaveBeenCalled();
    expect(calculate).not.toHaveBeenCalled();
  });

  it('rate-sourced cost: the context carries the rate and the payload keeps shipping_rate_id', () => {
    mount();
    component.selectSavedAddress(1);
    fixture.detectChanges();
    latestQuote().next([quote(7, 9000, 93)]);
    fixture.detectChanges();
    const context = component.buildShippingContext()!;
    expect(context.manualCostOverride).toBeFalse();
    expect(posShippingRateIdForPayload(context)).toBe(93);
  });

  it('manual cost override keeps its rate and typed price for server tax calculation', () => {
    mount();
    component.selectSavedAddress(1);
    fixture.detectChanges();
    latestQuote().next([quote(7, 9000, 93)]);
    fixture.detectChanges();
    component.shippingCost.set(5000);
    component.onShippingCostChange();
    const context = component.buildShippingContext()!;
    expect(context.manualCostOverride).toBeTrue();
    expect(context.shippingRateId).toBe(93);
    expect(context.manualShippingPrice).toBe(5000);
    expect(posShippingRateIdForPayload(context)).toBe(93);
    expect(manualQuote).toHaveBeenCalledWith(7, 93, 5000);
  });

  it('keeps a pending manual tax quote when a late address update invalidates the automatic quote', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = null;
    mount(state);
    component.selectedShippingMethod.set(firstMethod);
    component.shippingRateId.set(93);
    component.manualCostOverride.set(true);
    const pendingQuote = new Subject<PosManualShippingQuote>();
    manualQuote.and.returnValue(pendingQuote.asObservable());

    component.onShippingCostChange(18000);
    component.onAddressChange({
      ...originalAddress,
      city: 'Riohacha',
      state_province: 'La Guajira',
      municipality_code: '44001',
      postal_code: '440001',
    }, true);
    pendingQuote.next({
      shipping_rate_id: 93,
      manual_shipping_price: 18000,
      shipping_cost: 18000,
      base: 15126.05,
      shipping_tax_amount: 2873.95,
      tax_is_inclusive: true,
    });
    fixture.detectChanges();

    expect(manualQuote).toHaveBeenCalledWith(1, 93, 18000);
    expect(component.shippingCost()).toBe(18000);
    expect(component.manualQuotedShippingTax()).toEqual({
      base: 15126.05,
      tax: 2873.95,
      taxIsInclusive: true,
    });
  });

  it('quotes alias delivery with the same full destination fields used by a customer address', () => {
    const state = cart();
    state.customer = null;
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    fixture.componentRef.setInput('customerAlias', 'Portería torre B');
    mount(state);
    component.onAddressChange(originalAddress, true);
    fixture.detectChanges();

    expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      country_code: 'CO', city: 'Cali', state_province: 'Valle del Cauca',
      postal_code: '760001', latitude: 3.45, longitude: -76.5,
    }));
  });

  it('keeps saved customer coordinates for distance-based quotation', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [
      { ...originalAddress, id: 33, type: 'shipping', is_primary: true },
    ] };
    mount(state);
    expect(component.address()).toEqual(jasmine.objectContaining({
      latitude: 3.45, longitude: -76.5,
    }));
    expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      postal_code: '760001', latitude: 3.45, longitude: -76.5,
    }));
  });

  it('passes the reopened order id to the shipping charge', () => {
    const payment = TestBed.inject(PosPaymentService) as any;
    payment.processShippingSale = jasmine.createSpy('processShippingSale').and.returnValue(
      of({ success: true, order: { id: 700 } }),
    );
    fixture.componentRef.setInput('editingOrderId', 700);
    mount();

    (component as any).processOrder(
      component.buildShippingContext()!.shippingAddress,
      'home_delivery', null, 33,
    );

    expect(payment.processShippingSale.calls.mostRecent().args[5]).toBe(700);
  });

  for (const [name, linkedOrderId, leaves, prints] of [
    ['salir antes de la respuesta', 700, true, true],
    ['quedarse: la imprime la confirmación', 700, false, false],
    ['salir de una venta nueva', null, true, false],
  ] as const) {
    it(`envío, ${name}: ${prints ? 'sale' : 'no sale'} el ticket desde aquí`, () => {
      const response$ = new Subject<object>();
      const payment = TestBed.inject(PosPaymentService) as any;
      payment.processShippingSale = () => response$;
      mount({ ...cart(), linkedOrderId } as CartState);
      const completed = jasmine.createSpy('completed');
      component.shippingCompleted.subscribe(completed);
      (component as any).processOrder({}, 'home_delivery', null, 33);
      if (leaves) fixture.destroy();
      response$.next({ success: true, order: { id: 700 } });

      const { afterCharge, recoverLostCharge } = TestBed.inject(SaleTicketAutoPrintService) as unknown as
        Record<'afterCharge' | 'recoverLostCharge', jasmine.Spy>;
      // Si se pierde la respuesta de una orden guardada, su ticket también sale.
      expect(recoverLostCharge.calls.allArgs()).toEqual(linkedOrderId ? [[700, { invoicesNow: true }]] : []);
      expect(afterCharge.calls.allArgs()).toEqual(prints ? [[700, { invoicesNow: true }]] : []);
      expect(completed).toHaveBeenCalledTimes(leaves ? 0 : 1);
    });
  }

  it('propaga la propina calculada y su mesero al cobro de domicilio', () => {
    const payment = TestBed.inject(PosPaymentService) as any;
    payment.processShippingSale = jasmine.createSpy('processShippingSale').and.returnValue(
      of({ success: true, order: { id: 700 } }),
    );
    mount();
    component.execute({
      mode: 'contado', method: { id: '1', type: 'cash' },
      tip: 1500, tipType: 'percentage', tipValue: 1500, tipWaiterId: 7,
    } as any);
    const request = payment.processShippingSale.calls.mostRecent().args[2];
    expect(request).toEqual(jasmine.objectContaining({
      tip_amount: 1500, tip_type: 'percentage', tip_value: 1500, tip_waiter_id: 7,
    }));
  });

  it('does not save a primary address without a valid customer id', () => {
    const state = cart();
    state.customer = { ...state.customer!, id: null as any, addresses: [] };
    mount(state);
    const process = spyOn<any>(component, 'processOrder');

    (component as any).persistAddressThenProcess(originalAddress, originalAddress, 'direct_delivery', null);

    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(process).toHaveBeenCalled();
  });

  it('sends alias delivery snapshot without creating an address or sending an id', () => {
    const state = cart();
    state.customer = null;
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    fixture.componentRef.setInput('customerAlias', 'Portería torre B');
    mount(state);
    component.address.set(originalAddress);
    component.addressValid.set(true);
    component.manualCostOverride.set(true);
    component.shippingCost.set(5000);
    const payment = TestBed.inject(PosPaymentService) as any;
    payment.processShippingSale = jasmine.createSpy('processShippingSale').and.returnValue(
      of({ success: true, order: { id: 700 } }),
    );

    expect(component.canConfirm()).toBeTrue();
    component.execute({ mode: 'contado', method: { id: '1', type: 'cash' } } as any);

    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(payment.processShippingSale.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      customerAlias: 'Portería torre B', shippingAddressId: null,
      shippingAddress: jasmine.objectContaining({
        address_line1: originalAddress.address_line1, recipient_name: 'Portería torre B',
        latitude: 3.45, longitude: -76.5, municipality_code: '76001',
      }),
    }));
  });

  it('builds alias draft context with snapshot but no address id or POST', () => {
    const state = cart();
    state.customer = null;
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    fixture.componentRef.setInput('customerAlias', 'Portería torre B');
    mount(state);
    component.address.set(originalAddress);
    component.addressValid.set(true);
    const context = component.buildShippingContext()!;
    expect(context.customerAlias).toBe('Portería torre B');
    expect(context.shippingAddress).toEqual(jasmine.objectContaining({
      recipient_name: 'Portería torre B', latitude: 3.45, longitude: -76.5,
      municipality_code: '76001',
    }));
    expect(context.shippingAddressId).toBeUndefined();
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
  });

  it('retains zero map coordinates and omits absent municipality code in alias snapshot', () => {
    const state = cart();
    state.customer = null;
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    fixture.componentRef.setInput('customerAlias', 'Portería torre B');
    mount(state);
    component.address.set({ ...originalAddress, latitude: 0, longitude: 0, municipality_code: null });
    const snapshot = component.buildShippingContext()!.shippingAddress;

    expect(snapshot.latitude).toBe(0);
    expect(snapshot.longitude).toBe(0);
    expect(snapshot.municipality_code).toBeUndefined();
  });

  it('omits a registered customer address FK when switching an adopted draft to alias', () => {
    const state = cart();
    state.customer = null;
    fixture.componentRef.setInput('customerAlias', 'Portería torre B');
    mount(state);
    component.address.set(originalAddress);
    component.addressValid.set(true);
    component.addressId.set(33);
    expect(component.addressId()).toBe(33);
    expect(component.buildShippingContext()?.shippingAddressId).toBeUndefined();
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
  });

  it('charges alias delivery without calling the address API', () => {
    const state = cart();
    state.customer = null;
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    fixture.componentRef.setInput('customerAlias', 'Portería torre B');
    mount(state);
    component.address.set(originalAddress);
    component.addressValid.set(true);
    component.manualCostOverride.set(true);
    const payment = TestBed.inject(PosPaymentService) as any;
    payment.processShippingSale = jasmine.createSpy('processShippingSale').and.returnValue(
      of({ success: true, order: { id: 700 } }),
    );

    component.execute({ mode: 'contado', method: { id: '1', type: 'cash' } } as any);

    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(payment.processShippingSale).toHaveBeenCalledTimes(1);
    expect(component.isProcessing()).toBeFalse();
  });

  it('keeps registered-customer address creation and primary flag', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [] };
    mount(state);
    customers.createCustomerAddress.and.returnValue(of({ id: 321 }));
    component.beginNewAddress();
    component.address.set(originalAddress);
    component.addressValid.set(true);
    component.manualCostOverride.set(true);
    const payment = TestBed.inject(PosPaymentService) as any;
    payment.processShippingSale = jasmine.createSpy('processShippingSale').and.returnValue(
      of({ success: true, order: { id: 700 } }),
    );

    component.execute({ mode: 'contado', method: { id: '1', type: 'cash' } } as any);

    expect(customers.createCustomerAddress.calls.mostRecent().args[0]).toEqual(
      jasmine.objectContaining({ customer_id: 99, is_primary: true }),
    );
    expect(payment.processShippingSale.calls.mostRecent().args[1].shippingAddressId).toBe(321);
  });

  it('paso 15b — muestra base + impuesto en modo incluido', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    mount(state);
    latestQuote().next([{ ...quote(1, 15000), base: 13888.89, shipping_tax_amount: 1111.11, tax_is_inclusive: true }]);
    fixture.detectChanges();
    component.goToShipSubStep(2);
    fixture.detectChanges();
    expect(component.shippingTaxBreakdown()).toEqual({ base: 13888.89, tax: 1111.11, taxIsInclusive: true });
    expect(component.shippingTaxModeLabel()).toBe('Incluido');
    const text = fixture.nativeElement.textContent as string;
    expect(text).toContain('Base envío');
    expect(text).toContain('13888.89');
    expect(text).toContain('Impuesto (Incluido)');
    expect(text).toContain('1111.11');
  });

  it('modo agregado: costo manual usa base digitada, cobra bruto y conserva desglose', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    mount(state);
    const taxed = { ...quote(1, 11900), base: 10000, shipping_tax_amount: 1900, tax_is_inclusive: false };
    latestQuote().next([taxed]);
    fixture.detectChanges();
    component.goToShipSubStep(2);
    fixture.detectChanges();
    expect(component.shippingTaxBreakdown()).toEqual({ base: 10000, tax: 1900, taxIsInclusive: false });
    expect(component.shippingTaxModeLabel()).toBe('Agregado');
    expect(fixture.nativeElement.textContent).toContain('Impuesto (Agregado)');
    manualQuote.and.callFake((_methodId: number, rateId: number, price: number) => of({
      shipping_rate_id: rateId, manual_shipping_price: price,
      shipping_cost: price * 1.19, base: price,
      shipping_tax_amount: price * 0.19, tax_is_inclusive: false,
    }));
    component.toggleManualCost();
    component.onShippingCostChange(5000);
    fixture.detectChanges();
    expect(component.shippingCost()).toBe(5950);
    expect(component.shippingTaxBreakdown()).toEqual({ base: 5000, tax: 950, taxIsInclusive: false });
    expect(component.manualTaxUnavailable()).toBeFalse();
    expect(fixture.nativeElement.textContent).toContain('es la base; se añade el impuesto');
    // Volver a automático restaura el desglose sin esperar la recotización.
    component.toggleManualCost();
    expect(component.shippingTaxBreakdown()).toEqual({ base: 10000, tax: 1900, taxIsInclusive: false });
    fixture.detectChanges();
    latestQuote().next([taxed]);
    fixture.detectChanges();
    expect(component.shippingTaxBreakdown()).toEqual({ base: 10000, tax: 1900, taxIsInclusive: false });
  });

  it('paso 15b — sin bloque fiscal en la cotización no hay desglose ni aviso', () => {
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    mount(state);
    latestQuote().next([quote(1, 7000)]);
    fixture.detectChanges();
    component.goToShipSubStep(2);
    fixture.detectChanges();
    expect(component.shippingTaxBreakdown()).toBeNull();
    expect(component.manualTaxUnavailable()).toBeFalse();
    const text = fixture.nativeElement.textContent as string;
    expect(text).not.toContain('Base envío');
    expect(text).not.toContain('Impuesto (');
  });

  it('paso 15b — el snapshot histórico sin cotizar no inventa desglose', () => {
    mount();
    component.goToShipSubStep(2);
    fixture.detectChanges();
    expect(calculate).not.toHaveBeenCalled();
    expect(component.shippingTaxBreakdown()).toBeNull();
    expect(fixture.nativeElement.textContent).not.toContain('Base envío');
  });

  // B6 — backend puede devolver varias tarifas aplicables por método; antes
  // el `.find()` se quedaba con la primera y descartaba el resto. Con 2+
  // tarifas para el método activo debe aparecer el selector y cambiar de
  // tarifa debe actualizar el costo.
  it('B6 — una sola tarifa no muestra selector', () => {
    mount();
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    latestQuote().next([quote(1, 7000, 201)]);
    fixture.detectChanges();
    expect(component.rateOptions().length).toBe(1);
    expect(fixture.debugElement.query(By.css('app-selector'))).toBeFalsy();
  });

  it('B6 — dos tarifas para el método activo muestran el selector y preseleccionan la primera', () => {
    mount();
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    latestQuote().next([quote(1, 7000, 201), quote(1, 9500, 202)]);
    // El selector vive en el sub-paso terminal «Costo».
    component.goToShipSubStep(component.shipSubSteps().length - 1);
    fixture.detectChanges();
    expect(component.rateOptions().length).toBe(2);
    expect(fixture.debugElement.query(By.css('app-selector'))).toBeTruthy();
    expect(component.shippingRateId()).toBe(201);
    expect(component.shippingCost()).toBe(7000);
  });

  /**
   * Como cajero en el Punto de Venta, si el cobro o el borrador se rechaza
   * porque cambió el envío, quiero que siga elegida la tarifa que yo puse,
   * con su valor nuevo, para no cobrar otra sin darme cuenta.
   */
  describe('recotizar un envío rechazado conserva la tarifa elegida', () => {
    const rejected = { details: { client_shipping_cost: 9500 } };
    const newSale = () => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      return state;
    };
    const answer = (request: Subject<PosShippingOption[]>, options: PosShippingOption[]) => {
      request.next(options);
      fixture.detectChanges();
    };
    /** Venta nueva con dos tarifas del método 1 y la segunda (202) elegida. */
    const chooseSecond = (state = newSale()) => {
      mount(state);
      answer(latestQuote(), [quote(1, 7000, 201), quote(1, 9500, 202)]);
      component.onRateSelected(202);
      fixture.detectChanges();
      expect(component.shippingRateId()).toBe(202);
    };
    const reject = () => {
      component.requoteRejectedShipping(rejected);
      fixture.detectChanges();
    };

    it('sigue la segunda con su costo, impuesto y total nuevos', () => {
      chooseSecond();
      reject();
      answer(latestQuote(), [
        quote(1, 7500, 201),
        { ...quote(1, 11900, 202), base: 10000, shipping_tax_amount: 1900, tax_is_inclusive: false },
      ]);
      expect(component.shippingRateId()).toBe(202);
      expect(component.shippingCost()).toBe(11900);
      expect(component.shippingTaxBreakdown()).toEqual({ base: 10000, tax: 1900, taxIsInclusive: false });
      expect(component.totalWithShipping()).toBe(12900);
      expect(calculate).toHaveBeenCalledTimes(2);
    });

    it('si la recotización falla y se reintenta, la elección no se pierde', () => {
      chooseSecond();
      reject();
      latestQuote().error({ status: 503 });
      fixture.detectChanges();
      expect(component.shippingRateId()).toBeNull();
      component.retryQuote();
      answer(latestQuote(), [quote(1, 7500, 201), quote(1, 9900, 202)]);
      expect(component.shippingRateId()).toBe(202);
      expect(component.shippingCost()).toBe(9900);
    });

    it('dos rechazos seguidos y la respuesta vieja al final no cambian la elección', () => {
      chooseSecond();
      reject();
      const stale = latestQuote();
      reject();
      const fresh = latestQuote();
      expect(fresh).not.toBe(stale);
      answer(fresh, [quote(1, 7500, 201), quote(1, 9900, 202)]);
      answer(stale, [quote(1, 1000, 201), quote(1, 2000, 202)]);
      expect(component.shippingRateId()).toBe(202);
      expect(component.shippingCost()).toBe(9900);

      reject();
      answer(latestQuote(), [quote(1, 7600, 201), quote(1, 9950, 202)]);
      expect(component.shippingRateId()).toBe(202);
      expect(component.shippingCost()).toBe(9950);
    });

    it('si la elegida ya no viene, queda la primera y no revive después', () => {
      chooseSecond();
      reject();
      answer(latestQuote(), [quote(1, 7500, 201), quote(1, 8800, 203)]);
      expect(component.shippingRateId()).toBe(201);
      expect(component.shippingCost()).toBe(7500);
      component.retryQuote();
      answer(latestQuote(), [quote(1, 7500, 201), quote(1, 9900, 202)]);
      expect(component.shippingRateId()).toBe(201);
    });

    it('orden existente con otra dirección: conserva la elegida y, si ya no viene, vuelve a la original', () => {
      mount();
      component.selectSavedAddress(1);
      fixture.detectChanges();
      answer(latestQuote(), [quote(7, 7000, 87), quote(7, 8000, 88), quote(7, 9500, 89)]);
      expect(component.shippingRateId()).toBe(88);
      component.onRateSelected(89);
      fixture.detectChanges();
      reject();
      answer(latestQuote(), [quote(7, 7100, 87), quote(7, 8100, 88), quote(7, 9600, 89)]);
      expect(component.shippingRateId()).toBe(89);
      expect(component.shippingCost()).toBe(9600);
      reject();
      answer(latestQuote(), [quote(7, 7100, 87), quote(7, 8100, 88)]);
      expect(component.shippingRateId()).toBe(88);
      expect(component.shippingCost()).toBe(8100);
    });

    it('cambiar de método y volver, con la recotización en vuelo, no arrastra la elección', () => {
      chooseSecond();
      reject();
      component.selectShippingMethod(originalMethod);
      fixture.detectChanges();
      component.selectShippingMethod(firstMethod);
      fixture.detectChanges();
      answer(latestQuote(), [quote(1, 7500, 201), quote(1, 9900, 202)]);
      expect(component.shippingRateId()).toBe(201);
    });

    it('cambiar de dirección con la recotización en vuelo no arrastra la elección', () => {
      chooseSecond();
      reject();
      component.selectSavedAddress(33);
      fixture.detectChanges();
      answer(latestQuote(), [quote(1, 7500, 201), quote(1, 9900, 202)]);
      expect(component.shippingRateId()).toBe(201);
    });

    it('envío original sin tocar y precio puesto a mano: el rechazo no recotiza', () => {
      mount();
      reject();
      expect(calculate).not.toHaveBeenCalled();
      expect(component.shippingRateId()).toBe(88);
      expect(component.shippingCost()).toBe(12500.5);

      component.onShippingCostChange(4000);
      fixture.detectChanges();
      reject();
      expect(calculate).not.toHaveBeenCalled();
      expect(component.shippingRateId()).toBe(88);
      expect(component.shippingCost()).toBe(4000);
    });

    it('recogida en tienda: recotiza y queda la primera, como antes', () => {
      const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
      mount(newSale(), [firstMethod, pickup]);
      component.selectShippingMethod(pickup);
      fixture.detectChanges();
      answer(pickupQuotes[pickupQuotes.length - 1], [quote(9, 0, 301), quote(9, 2000, 302)]);
      component.onRateSelected(302);
      reject();
      answer(pickupQuotes[pickupQuotes.length - 1], [quote(9, 0, 301), quote(9, 2500, 302)]);
      expect(component.shippingRateId()).toBe(301);
      expect(component.shippingCost()).toBe(0);
    });
  });

  // Zoneless: sin zone.js/testing, `fakeAsync` no existe en este arnés (ver
  // pos-order-confirmation.component.spec.ts). Se usa `jasmine.clock()` para
  // controlar el debounce de 500ms del forward-geocode del formulario real.
  it('after selecting Riohacha and geocoding, /shipping/calculate receives coordinates and DANE code', async () => {
    const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
    geocoding.forward = jasmine.createSpy('forward').and.returnValue(
      of({ lat: 11.5444, lng: -72.907, precision: 'exact' }),
    );
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [] };
    // `debounceTime`'s internal "did we really wait long enough" check reads
    // `Date.now()` (via RxJS's `asyncScheduler`/`dateTimestampProvider`), which
    // `jasmine.clock().install()` alone does NOT mock — only the timer
    // functions (setTimeout/setInterval). Without `mockDate()`, `tick()` fires
    // the fake interval, but the operator sees real wall-clock time barely
    // advanced, decides it hasn't actually waited 500ms, and reschedules
    // instead of emitting — the callback never runs and the spy is never
    // called. `mockDate()` freezes/advances `Date` in lockstep with `tick()`
    // so the operator's own time check agrees with the fake clock.
    //
    // Installed before rendering so the form's catalog-backed geographic
    // selection and address edit share the same fake scheduler. Tick once after
    // mount to flush any harmless initialization emission before editing.
    jasmine.clock().install();
    jasmine.clock().mockDate();
    try {
      mount(state);
      component.goToShipSubStep(1);
      fixture.detectChanges();
      jasmine.clock().tick(600);

      const form = fixture.debugElement.query(By.directive(AddressFormFieldsComponent))
        .componentInstance as AddressFormFieldsComponent;
      form.form.markAsDirty();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      selectMunicipality(form, '44', '44001');
      jasmine.clock().tick(600); // flush the shared component's 500ms forward-geocode debounce
      await fixture.whenStable();
    } finally {
      jasmine.clock().uninstall();
    }
    fixture.detectChanges();

    expect(geocoding.forward).toHaveBeenCalled();
    expect(component.address()).toEqual(jasmine.objectContaining({
      city: 'Riohacha', state_province: 'La Guajira', municipality_code: '44001',
      latitude: 11.5444, longitude: -72.907,
    }));
    expect(component.addressGeocodePrecision()).toBe('exact');
    expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
      city: 'Riohacha', state_province: 'La Guajira', municipality_code: '44001',
      latitude: 11.5444, longitude: -72.907,
    }));
  });

  // BUG 2 (E2E roku-shop.vendix.com/checkout, 2026-09-27): 'area' precision is
  // a city/vereda centroid, NOT a resolved point. Before this fix, any
  // non-null forward-geocode result (including 'area') was applied to
  // latitude/longitude and unblocked the quote — a nonsense rural address
  // resolved to the city centroid and could get quoted/charged silently.
  // Mirrors the 'exact' test above but asserts the location gate STAYS shut.
  it("BUG 2 — 'area' precision does not resolve a location or unblock the quote", async () => {
    const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
    geocoding.forward = jasmine.createSpy('forward').and.returnValue(
      of({ lat: 11.5444, lng: -72.907, precision: 'area', label: 'Riohacha, La Guajira' }),
    );
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = { ...state.customer!, addresses: [] };
    jasmine.clock().install();
    jasmine.clock().mockDate();
    try {
      mount(state);
      component.goToShipSubStep(1);
      fixture.detectChanges();
      jasmine.clock().tick(600);

      const form = fixture.debugElement.query(By.directive(AddressFormFieldsComponent))
        .componentInstance as AddressFormFieldsComponent;
      form.form.markAsDirty();
      form.form.get('address_line1')!.setValue('Vereda Xyzqwerty Km 99 Via Inexistente');
      selectMunicipality(form, '44', '44001');
      jasmine.clock().tick(600);
      await fixture.whenStable();
    } finally {
      jasmine.clock().uninstall();
    }
    fixture.detectChanges();

    expect(geocoding.forward).toHaveBeenCalled();
    expect(component.address()?.latitude).toBeNull();
    expect(component.address()?.longitude).toBeNull();
    expect(component.addressGeocodePrecision()).toBeNull();
    expect(component.hasResolvedLocation()).toBeFalse();
    expect(component.canConfirm()).toBeFalse();
    expect(calculate).not.toHaveBeenCalled();
  });

  // GAP 1 (2026-09-27, `vendix-address-geocoding` / `vendix-shipping-distance-pricing`
  // parity fix) — the SAVED-address coords backfill (`ensureSavedAddressCoords`,
  // triggered by `loadDefaultAddress` for a fresh sale with no `shippingContext`)
  // must reject an 'area' (city/vereda centroid) geocode exactly like the
  // new-address form's own forward-geocode does (see "BUG 2" above): never
  // write it to latitude/longitude, never PATCH `updateCustomerAddress` (that
  // would poison the customer's saved address with a centroid forever), and
  // leave `hasResolvedLocation()` false so the cashier still has to mark the map.
  it("saved-address backfill — 'area' precision is not persisted and the location gate stays shut", () => {
    const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
    geocoding.forward = jasmine.createSpy('forward').and.returnValue(
      of({ lat: 11.5444, lng: -72.907, precision: 'area', label: 'Riohacha, La Guajira' }),
    );
    const state = cart();
    state.shippingContext = undefined;
    state.linkedOrderId = null;
    state.customer = {
      ...state.customer!,
      addresses: [
        {
          id: 501,
          address_line1: 'Vereda Xyzqwerty Km 99 Via Inexistente',
          city: 'Riohacha',
          state_province: 'La Guajira',
          country_code: 'CO',
          type: 'shipping',
          is_primary: true,
          latitude: null,
          longitude: null,
        },
      ],
    };
    mount(state);

    expect(geocoding.forward).toHaveBeenCalled();
    expect(component.addressId()).toBe(501);
    expect(component.address()?.latitude).toBeNull();
    expect(component.address()?.longitude).toBeNull();
    expect(component.hasResolvedLocation()).toBeFalse();
    expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
  });

  // Buscador de venta dividido por establecimiento: la sede elegida en la
  // línea del cliente (`preferred_address_id`) llega preseleccionada.
  describe('establecimiento elegido en el buscador', () => {
    const fresh = (preferred?: number | null): CartState => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      state.customer = { ...state.customer!, preferred_address_id: preferred };
      return state;
    };

    it('preselecciona la sede elegida en vez de la principal', () => {
      mount(fresh(33));
      expect(component.addressId()).toBe(33);
      expect(component.address()?.address_line1).toBe('Calle bodega 42');
    });

    it('sin sede elegida (o si ya no existe) sigue usando la principal', () => {
      mount(fresh(null));
      expect(component.addressId()).toBe(1);

      fixture.componentRef.setInput('cartState', fresh(999));
      fixture.detectChanges();
      expect(component.addressId()).toBe(1);
    });

    it('elegir otra sede del mismo cliente la cambia y el cajero aún puede elegir otra', () => {
      mount(fresh(33));
      fixture.componentRef.setInput('cartState', fresh(1));
      fixture.detectChanges();
      expect(component.addressId()).toBe(1);

      component.selectSavedAddress(33);
      expect(component.addressId()).toBe(33);
    });

    it('editando una orden, cambiar a otro cliente por su línea de sede la deja elegida', () => {
      const state = cart();
      mount(state);
      // Como `setCustomer`: mismo snapshot de envío, solo cambia el cliente.
      fixture.componentRef.setInput('cartState', {
        ...state,
        customer: {
          id: 120, first_name: 'Otro', phone: '3001234567', preferred_address_id: 61,
          addresses: [
            { id: 60, address_line1: 'Principal 60', city: 'Bogotá', state_province: 'Bogotá', country_code: 'CO', phone_number: '3001234567', is_primary: true, type: 'shipping', latitude: 4.6, longitude: -74 },
            { id: 61, label: 'Sede Sur', address_line1: 'Sur 61', city: 'Bogotá', state_province: 'Bogotá', country_code: 'CO', phone_number: '3001234567', is_primary: false, type: 'shipping', latitude: 4.5, longitude: -74.1 },
          ],
        },
      } as unknown as CartState);
      fixture.detectChanges();

      expect(component.customerChanged()).toBeTrue();
      expect(component.addressId()).toBe(61);
      expect(component.editorValidationError() ?? '').not.toContain('Cambiaste el cliente');
    });

    it('persona jurídica: el destinatario usa la razón social', () => {
      const state = cart();
      state.customer = { ...state.customer!, first_name: '', last_name: '', legal_name: 'ACME SAS' } as any;
      mount(state);
      expect(component.customerDisplayName).toBe('ACME SAS');
    });
  });

  it('B6 — cambiar de tarifa en el selector actualiza el costo de envío', () => {
    mount();
    component.selectShippingMethod(firstMethod);
    fixture.detectChanges();
    latestQuote().next([quote(1, 7000, 201), quote(1, 9500, 202)]);
    fixture.detectChanges();

    component.onRateSelected(202);
    fixture.detectChanges();

    expect(component.shippingRateId()).toBe(202);
    expect(component.shippingCost()).toBe(9500);
    expect(component.totalWithShipping()).toBe(10500);
  });

  // ── Requirement 3 (coordinator, 2026-09): a delivery method must never
  // quote/charge a default rate for an address with no resolved point. ──────
  describe('location-required shipping gate', () => {
    it('never calls /shipping/calculate for a delivery address with no coordinates', () => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      state.customer = { ...state.customer!, addresses: [
        { id: 5, address_line1: 'Calle sin geocodificar 1', city: 'Neiva', country_code: 'CO', is_primary: true, type: 'shipping' },
      ] };
      mount(state);

      expect(calculate).not.toHaveBeenCalled();
      expect(component.hasResolvedLocation()).toBeFalse();
      expect(component.canConfirm()).toBeFalse();
      component.flashValidation();
      expect(component.flashMessage()).toBe('Marca la ubicación en el mapa para calcular el envío');
      component.goToShipSubStep(2);
      fixture.detectChanges();
      const alert = fixture.debugElement.query(By.css('.no-methods-alert'));
      expect(alert.nativeElement.textContent).toContain('No pudimos ubicar la dirección en el mapa');
      expect(alert.nativeElement.textContent).toContain('Marca la ubicación en el mapa para calcular la tarifa automática, o usa una tarifa personalizada.');
      expect(alert.nativeElement.textContent).not.toContain('Revisa las tarifas y la cobertura');
      expect(fixture.debugElement.query(By.css('.cost-card'))).toBeNull();
    });

    it('custom rate button is enabled with a valid address and no coordinates, and activates the override', () => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      state.customer = { ...state.customer!, addresses: [
        { id: 5, address_line1: 'Calle sin geocodificar 1', city: 'Neiva', state_province: 'Huila', country_code: 'CO', is_primary: true, type: 'shipping' },
      ] };
      mount(state);
      component.addressValid.set(true);
      component.goToShipSubStep(2);
      fixture.detectChanges();

      expect(component.hasResolvedLocation()).toBeFalse();
      const btn = fixture.debugElement.query(By.css('.custom-rate-btn'));
      expect(btn).not.toBeNull();
      expect(btn.nativeElement.disabled).toBeFalse();
      btn.nativeElement.click();
      fixture.detectChanges();

      expect(component.manualCostOverride()).toBeTrue();
    });

    it('custom rate button is disabled with the reason when the address is invalid', () => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      state.customer = { ...state.customer!, addresses: [
        { id: 5, address_line1: 'Calle sin geocodificar 1', city: 'Neiva', country_code: 'CO', is_primary: true, type: 'shipping' },
      ] };
      mount(state);
      component.addressValid.set(false);
      component.goToShipSubStep(2);
      fixture.detectChanges();

      const btn = fixture.debugElement.query(By.css('.custom-rate-btn'));
      expect(btn.nativeElement.disabled).toBeTrue();
      expect(fixture.debugElement.query(By.css('.no-methods-alert')).nativeElement.textContent)
        .toContain('Completa una dirección válida');
    });

    it('a typed cost over a table rate cannot bypass the no-coordinates block', () => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      state.customer = { ...state.customer!, addresses: [
        { id: 5, address_line1: 'Calle sin geocodificar 1', city: 'Neiva', country_code: 'CO', is_primary: true, type: 'shipping' },
      ] };
      mount(state);
      component.manualCostOverride.set(true);
      component.shippingRateId.set(93);
      component.shippingCost.set(15000);
      fixture.detectChanges();

      expect(component.canConfirm()).toBeFalse();
    });

    it('resolving coordinates (e.g. a confirmed map pin) unblocks the automatic quote', () => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      state.customer = { ...state.customer!, addresses: [] };
      mount(state);
      component.onAddressChange({ ...originalAddress, pin_confirmed: true }, true);
      component.addressValid.set(true);
      fixture.detectChanges();

      expect(calculate).toHaveBeenCalled();
      // Fresh cart auto-selects the first active method (id 1), not `originalMethod` (id 7).
      latestQuote().next([quote(1, 9000, 93)]);
      fixture.detectChanges();

      expect(component.hasResolvedLocation()).toBeTrue();
      expect(component.shippingRateId()).toBe(93);
      expect(component.canConfirm()).toBeTrue();
    });

    it('a resolved location with zero matching rates blocks with the no-rate message, not the no-location one', () => {
      mount();
      component.selectShippingMethod(firstMethod);
      fixture.detectChanges();
      latestQuote().next([]); // /shipping/calculate resolved but found no rate for this method/zone.
      fixture.detectChanges();

      expect(component.hasResolvedLocation()).toBeTrue();
      expect(component.quoteError()).toBe('No hay una tarifa disponible para "Mensajero".');
      expect(component.canConfirm()).toBeFalse();
      component.goToShipSubStep(2);
      fixture.detectChanges();
      const alert = fixture.debugElement.query(By.css('.no-methods-alert'));
      expect(alert.nativeElement.textContent).toContain('No hay una tarifa disponible para "Mensajero".');
      expect(alert.nativeElement.textContent).toContain('Revisa las tarifas y la cobertura de este método');
      expect(alert.nativeElement.textContent).not.toContain('Marca la ubicación en el mapa');
      expect(fixture.debugElement.query(By.css('.cost-card'))).toBeNull();
    });
  });

  describe('pos-envio-flujo · motor embebido en «Pedido» y fallo de cotización', () => {
    const pickup: PosShippingMethod = { id: 9, name: 'Recoger en tienda', type: 'pickup', is_active: true };
    const fresh = (): CartState => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      return state;
    };
    const mountEmbedded = (methodId: number | null, state = fresh(), list = [pickup, firstMethod, originalMethod]) => {
      fixture.componentRef.setInput('embedded', true);
      fixture.componentRef.setInput('detailsInCliente', true);
      fixture.componentRef.setInput('initialMethodId', methodId);
      mount(state, list);
    };

    it('initialMethodId elige ese método, también «Recoger en tienda» explícito', () => {
      mountEmbedded(pickup.id);
      expect(component.selectedShippingMethod()?.id).toBe(pickup.id);
      expect(component.isPickupMethod()).toBeTrue();

      fixture.componentRef.setInput('initialMethodId', originalMethod.id);
      fixture.detectChanges();
      expect(component.selectedShippingMethod()?.id).toBe(originalMethod.id);
    });

    it('sin initialMethodId conserva la regla del hotfix: no autoselecciona «Recoger»', () => {
      mountEmbedded(null);
      expect(component.selectedShippingMethod()?.id).toBe(firstMethod.id);
    });

    it('embebido no pinta las tarjetas de método ni los totales propios', () => {
      mountEmbedded(firstMethod.id);
      const view = renderClientDeliveryDetails();
      view.detectChanges();
      const html = view.rootNodes.map((n: HTMLElement) => n.textContent ?? '').join(' ');
      expect(html).not.toContain('¿Cómo llega el pedido?');
      expect(html).toContain('Dirección de entrega');
      expect(fixture.nativeElement.querySelector('.totals-card')).toBeNull();
    });

    it('la sede elegida en el buscador (preferred_address_id) fija la dirección y cotiza', () => {
      const state = fresh();
      (state.customer as any).preferred_address_id = 33;
      mountEmbedded(firstMethod.id, state);
      expect(component.addressId()).toBe(33);
      expect(calculate).toHaveBeenCalled();
      latestQuote().next([quote(firstMethod.id, 8500)]);
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(8500);
      expect(component.quoteFailure()).toBeNull();
    });

    it('quoteFailure: null mientras cotiza; no_rate sin tarifa; error si falla el servidor', () => {
      mountEmbedded(firstMethod.id);
      expect(component.isCalculatingShipping()).toBeTrue();
      expect(component.quoteFailure()).toBeNull();

      latestQuote().next([]);
      fixture.detectChanges();
      expect(component.quoteFailure()).toBe('no_rate');
      expect(component.canConfirm()).toBeFalse();

      component.selectShippingMethod(originalMethod);
      fixture.detectChanges();
      latestQuote().error({ status: 500 });
      fixture.detectChanges();
      expect(component.quoteFailure()).toBe('error');
    });

    it('quoteFailure: unlocated con dirección completa sin ubicar en el mapa', () => {
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'Calle sin mapa 1', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      mountEmbedded(firstMethod.id, state);
      expect(component.addressValid()).toBeTrue();
      expect(component.quoteFailure()).toBe('unlocated');
    });

    it('Rafael 15:56 · mientras ubica la dirección (método por distancia) está calculando, no «unlocated»', () => {
      const pendingGeocode = new Subject<{ lat: number; lng: number; precision: string } | null>();
      const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.returnValue(pendingGeocode.asObservable());
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'Calle 45 # 12-34', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      mountEmbedded(firstMethod.id, state);
      expect(geocoding.forward).toHaveBeenCalled();
      expect(component.locatingAddress()).toBeTrue();
      expect(component.quoteResolving()).toBeTrue();
      expect(component.quoteFailure()).withContext('nunca un aviso intermedio').toBeNull();

      // Terminó sin poder ubicarla: ahora sí, «unlocated».
      pendingGeocode.next(null);
      pendingGeocode.complete();
      fixture.detectChanges();
      expect(component.locatingAddress()).toBeFalse();
      expect(component.quoteResolving()).toBeFalse();
      expect(component.quoteFailure()).toBe('unlocated');
    });

    it('Rafael 15:56 · geocodificación fallida: deja de calcular y queda «unlocated»', () => {
      const pendingGeocode = new Subject<null>();
      const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.returnValue(pendingGeocode.asObservable());
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'Calle 45 # 12-34', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      mountEmbedded(firstMethod.id, state);
      expect(component.quoteFailure()).toBeNull();
      pendingGeocode.error(new Error('timeout'));
      fixture.detectChanges();
      expect(component.locatingAddress()).toBeFalse();
      expect(component.quoteFailure()).toBe('unlocated');
    });

    it('geocodificación de la dirección guardada colgada: al vencer el tope sale de «calculando» a «unlocated»', () => {
      const pendingGeocode = new Subject<{ lat: number; lng: number; precision: string } | null>();
      const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.returnValue(pendingGeocode.asObservable());
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'Calle 45 # 12-34', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      jasmine.clock().install();
      jasmine.clock().mockDate();
      try {
        mountEmbedded(firstMethod.id, state);
        expect(component.locatingAddress()).toBeTrue();
        expect(component.quoteResolving()).toBeTrue();
        expect(component.quoteFailure()).toBeNull();

        jasmine.clock().tick(PosShippingStepComponent.SAVED_ADDRESS_GEOCODE_TIMEOUT_MS - 1);
        fixture.detectChanges();
        expect(component.locatingAddress()).withContext('antes del tope sigue ubicando').toBeTrue();

        jasmine.clock().tick(2);
        fixture.detectChanges();
        expect(component.locatingAddress()).toBeFalse();
        expect(component.quoteResolving()).toBeFalse();
        expect(component.quoteFailure()).toBe('unlocated');

        // Una respuesta tardía ya no aplica nada.
        pendingGeocode.next({ lat: 4.6, lng: -74.1, precision: 'street' });
        fixture.detectChanges();
        expect(component.quoteFailure()).toBe('unlocated');
      } finally {
        jasmine.clock().uninstall();
      }
    });

    it('de guardada sin ubicar a «Usar otra dirección»: la búsqueda de la guardada se cancela y no mantiene «Calculando…»', () => {
      const pendingGeocode = new Subject<{ lat: number; lng: number; precision: string } | null>();
      const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.returnValue(pendingGeocode.asObservable());
      const state = fresh();
      // Incompleta (sin teléfono): el formulario queda abierto.
      state.customer!.phone = null as unknown as string;
      state.customer!.addresses = [{ id: 5, address_line1: 'Calle 45 # 12-34', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', phone_number: null, is_primary: true } as any];
      mountEmbedded(firstMethod.id, state);
      expect(component.locatingAddress()).toBeTrue();
      expect(pendingGeocode.observed).toBeTrue();

      component.beginNewAddress();
      fixture.detectChanges();
      expect(component.locatingAddress()).toBeFalse();
      expect(pendingGeocode.observed).withContext('la búsqueda de la guardada se suelta').toBeFalse();

      // La búsqueda manual termina sin coordenadas: el aviso sale de inmediato.
      component.onAddressLocatingChange(true);
      expect(component.quoteResolving()).toBeTrue();
      component.onAddressLocatingChange(false);
      fixture.detectChanges();
      expect(component.quoteResolving()).toBeFalse();
    });

    it('editar en el sitio la calle de una guardada sin ubicar: se cancela su búsqueda y no se pisa lo escrito', () => {
      const pendingGeocode = new Subject<{ lat: number; lng: number; precision: string } | null>();
      const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.returnValue(pendingGeocode.asObservable());
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'Calle 45 # 12-34', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      mountEmbedded(firstMethod.id, state);
      expect(component.locatingAddress()).toBeTrue();
      const saved = component.address()!;

      component.onAddressChange({ ...saved, address_line1: 'Calle 45 # 12-99' }, true);
      fixture.detectChanges();
      expect(component.locatingAddress()).toBeFalse();
      expect(pendingGeocode.observed).toBeFalse();
      pendingGeocode.next({ lat: 4.6, lng: -74.1, precision: 'street' });
      fixture.detectChanges();
      expect(component.address()?.address_line1).toBe('Calle 45 # 12-99');
      expect(component.initialAddress()?.address_line1).toBe('Calle 45 # 12-34');
      expect(component.initialAddress()?.latitude ?? null).toBeNull();
    });

    it('editar en el sitio el teléfono de una guardada sin ubicar: la respuesta no rehidrata ni borra lo escrito', () => {
      const pendingGeocode = new Subject<{ lat: number; lng: number; precision: string } | null>();
      const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.returnValue(pendingGeocode.asObservable());
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'Calle 45 # 12-34', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      mountEmbedded(firstMethod.id, state);
      const saved = component.address()!;
      const initialBefore = component.initialAddress();

      component.onAddressChange({ ...saved, phone_number: '3109998877' }, true);
      fixture.detectChanges();
      expect(component.locatingAddress()).withContext('la calle no cambió: sigue ubicando').toBeTrue();

      pendingGeocode.next({ lat: 4.6, lng: -74.1, precision: 'street' });
      pendingGeocode.complete();
      fixture.detectChanges();
      expect(component.locatingAddress()).toBeFalse();
      expect(component.address()?.phone_number).toBe('3109998877');
      expect(component.initialAddress()).withContext('sin rehidratar el formulario').toBe(initialBefore);
    });

    it('cambio a tarifa fija con la geocodificación en vuelo: nunca «Calculando…» por ubicar', () => {
      const fixed: PosShippingMethod = { id: 75, name: 'Entrega rápida local', type: 'custom', is_active: true,
        distance_pricing_enabled: false };
      const pendingGeocode = new Subject<{ lat: number; lng: number; precision: string } | null>();
      const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.returnValue(pendingGeocode.asObservable());
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'Calle 45 # 12-34', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      mountEmbedded(firstMethod.id, state, [pickup, fixed, firstMethod]);
      expect(component.locatingAddress()).toBeTrue();
      expect(component.quoteResolving()).toBeTrue();

      // En «Pedido» el método lo manda el shell (`initialMethodId`).
      const quotesBefore = quotes.length;
      fixture.componentRef.setInput('initialMethodId', fixed.id);
      fixture.detectChanges();
      expect(component.selectedShippingMethod()?.id).toBe(75);
      expect(component.requiresMapPoint()).toBeFalse();
      expect(quotes.length).withContext('la tarifa fija cotiza su zona').toBeGreaterThan(quotesBefore);
      latestQuote().next([quote(75, 0, 304)]);
      fixture.detectChanges();
      expect(component.isCalculatingShipping()).withContext('cotización resuelta').toBeFalse();
      expect(component.locatingAddress()).withContext('la búsqueda se cancela al pasar a tarifa fija').toBeFalse();
      expect(pendingGeocode.observed).withContext('la petición se suelta').toBeFalse();
      expect(component.quoteResolving()).withContext('con tarifa fija no cuenta el «ubicando»').toBeFalse();
      expect(component.quoteFailure()).toBeNull();

      // La respuesta tardía no reabre «Calculando envío…» ni re-cotiza.
      const quotesAfterFixed = quotes.length;
      const costFixed = component.shippingCost();
      pendingGeocode.next({ lat: 4.6, lng: -74.08, precision: 'exact' });
      fixture.detectChanges();
      expect(component.quoteResolving()).toBeFalse();
      expect(component.isCalculatingShipping()).toBeFalse();
      expect(quotes.length).withContext('sin re-cotización espuria').toBe(quotesAfterFixed);
      expect(component.address()?.latitude ?? null).toBeNull();
      expect(component.shippingCost()).withContext('la tarifa fija resuelta no cambia').toBe(costFixed);

      // Al volver al método por distancia la guardada se vuelve a buscar.
      fixture.componentRef.setInput('initialMethodId', firstMethod.id);
      fixture.detectChanges();
      expect(geocoding.forward).toHaveBeenCalledTimes(2);
      expect(component.locatingAddress()).toBeTrue();
      expect(component.quoteResolving()).toBeTrue();
    });

    it('defensa: si el método vigente deja de cobrar por distancia sin pasar por selectShippingMethod, el geocode tardío se descarta', () => {
      const fixed: PosShippingMethod = { id: 75, name: 'Entrega rápida local', type: 'custom', is_active: true,
        distance_pricing_enabled: false };
      const pendingGeocode = new Subject<{ lat: number; lng: number; precision: string } | null>();
      const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.returnValue(pendingGeocode.asObservable());
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'Calle 45 # 12-34', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      mountEmbedded(firstMethod.id, state, [pickup, fixed, firstMethod]);
      expect(component.locatingAddress()).toBeTrue();
      // Sin `initialMethodId` el efecto de selección no reimpone el método.
      fixture.componentRef.setInput('initialMethodId', null);
      component.selectedShippingMethod.set(fixed);
      fixture.detectChanges();
      expect(component.selectedShippingMethod()?.id).toBe(75);
      latestQuote().next([quote(75, 0, 304)]);
      fixture.detectChanges();
      const quotesBefore = quotes.length;

      pendingGeocode.next({ lat: 4.6, lng: -74.08, precision: 'exact' });
      fixture.detectChanges();
      expect(component.address()?.latitude ?? null).toBeNull();
      expect(component.isCalculatingShipping()).toBeFalse();
      expect(component.quoteResolving()).toBeFalse();
      expect(quotes.length).toBe(quotesBefore);
    });

    it('ADENDA-2 · embebido con tarifa fija: dirección sin mapa cotiza, no es «unlocated» y no geocodifica', () => {
      const fixed: PosShippingMethod = { id: 75, name: 'Entrega rápida local', type: 'custom', is_active: true,
        distance_pricing_enabled: false };
      const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.returnValue(of({ lat: 11.5, lng: -72.9, precision: 'street' }));
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'CALLE 34B#25-74', city: 'Riohacha', state_province: 'La Guajira',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      mountEmbedded(fixed.id, state, [pickup, fixed, firstMethod]);
      expect(component.selectedShippingMethod()?.id).toBe(75);
      expect(component.requiresMapPoint()).toBeFalse();
      expect(geocoding.forward).not.toHaveBeenCalled();
      expect(component.isCalculatingShipping()).toBeTrue();
      expect(component.quoteFailure()).toBeNull();

      latestQuote().next([quote(75, 0, 304)]);
      fixture.detectChanges();
      expect(component.quoteFailure()).toBeNull();
      expect(component.isFreeConfiguredRate()).toBeTrue();
      expect(component.canConfirm()).toBeTrue();

    });

    it('ADENDA-2 · embebido con tarifa fija sin tarifa para la zona: «no_rate», nunca «unlocated»', () => {
      const fixed: PosShippingMethod = { id: 75, name: 'Entrega rápida local', type: 'custom', is_active: true,
        distance_pricing_enabled: false };
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'CALLE 34B#25-74', city: 'Riohacha', state_province: 'La Guajira',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      mountEmbedded(fixed.id, state, [pickup, fixed, firstMethod]);
      latestQuote().next([]);
      fixture.detectChanges();
      expect(component.quoteFailure()).toBe('no_rate');
    });

    it('dirección incompleta no es un fallo de cotización (es un dato faltante del paso)', () => {
      const state = fresh();
      state.customer!.addresses = [];
      mountEmbedded(firstMethod.id, state);
      expect(component.quoteFailure()).toBeNull();
    });

    it('precio a mano sin tarifa: quoteFailure se limpia y canConfirm queda true sin coordenadas', () => {
      const state = fresh();
      state.customer!.addresses = [{ id: 5, address_line1: 'Calle sin mapa 1', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', phone_number: '3001234567', is_primary: true } as any];
      mountEmbedded(firstMethod.id, state);
      component.useCustomShippingRate();
      component.onShippingCostChange(6000);
      fixture.detectChanges();
      expect(component.quoteFailure()).toBeNull();
      expect(component.canConfirm()).toBeTrue();
      expect(component.buildShippingContext()).toEqual(jasmine.objectContaining({
        shippingMethodId: firstMethod.id, shippingRateId: null, shippingCost: 6000, manualShippingPrice: 6000,
      }));
    });

    it('invariante #1838: el contexto lleva shippingAddressId y la dirección (snapshot) del domicilio', () => {
      mountEmbedded(firstMethod.id);
      latestQuote().next([quote(firstMethod.id, 7000)]);
      fixture.detectChanges();
      const ctx = component.buildShippingContext();
      expect(ctx?.shippingAddressId).toBe(1);
      expect(ctx?.deliveryType).toBe('home_delivery');
      expect(ctx?.shippingAddress?.address_line1).toBe('Casa principal 1');
    });
  });

  // ── Dirección escrita a mano con método por distancia: el aviso «sin
  // ubicar» no sale mientras el formulario espera o geocodifica. ──
  describe('dirección manual: «calculando» mientras se ubica', () => {
    type ForwardResult = { lat: number | null; lng: number | null; precision?: string } | null;
    let pendingGeocodes: Subject<ForwardResult>[];

    const freshNoAddresses = (): CartState => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      state.customer = { ...state.customer!, addresses: [] };
      return state;
    };

    /** Mounts the non-embedded step and returns the real address form. */
    const mountManualForm = (availableMethods?: PosShippingMethod[]) => {
      pendingGeocodes = [];
      const geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.callFake(() => {
        const subject = new Subject<ForwardResult>();
        pendingGeocodes.push(subject);
        return subject.asObservable();
      });
      mount(freshNoAddresses(), availableMethods);
      component.goToShipSubStep(1);
      fixture.detectChanges();
      jasmine.clock().tick(600);
      const form = fixture.debugElement.query(By.directive(AddressFormFieldsComponent))
        .componentInstance as AddressFormFieldsComponent;
      form.form.markAsDirty();
      form.form.get('phone_number')!.setValue('3001234567');
      selectMunicipality(form, '44', '44001');
      return { form, geocoding };
    };

    beforeEach(() => {
      jasmine.clock().install();
      jasmine.clock().mockDate();
    });
    afterEach(() => jasmine.clock().uninstall());

    it('al escribir y mientras geocodifica: calculando, sin aviso; sin resultado: recién ahí «unlocated»', () => {
      const { form, geocoding } = mountManualForm();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      fixture.detectChanges();

      // Debounce armado: todavía no se pidió la ubicación.
      expect(geocoding.forward).not.toHaveBeenCalled();
      expect(component.addressValid()).toBeTrue();
      expect(component.manualAddressLocating()).toBeTrue();
      expect(component.quoteResolving()).toBeTrue();
      expect(component.quoteFailure()).withContext('nunca durante el debounce').toBeNull();

      jasmine.clock().tick(500);
      fixture.detectChanges();
      expect(geocoding.forward).toHaveBeenCalledTimes(1);
      expect(component.quoteResolving()).toBeTrue();
      expect(component.quoteFailure()).withContext('nunca con la búsqueda en vuelo').toBeNull();

      pendingGeocodes[0].next({ lat: null, lng: null });
      pendingGeocodes[0].complete();
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeFalse();
      expect(component.quoteResolving()).toBeFalse();
      expect(component.quoteFailure()).toBe('unlocated');
      expect(calculate).not.toHaveBeenCalled();
    });

    it('geocode con coordenadas: cotiza normal y nunca pasa por «unlocated»', () => {
      const { form } = mountManualForm();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      jasmine.clock().tick(500);
      pendingGeocodes[0].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
      pendingGeocodes[0].complete();
      fixture.detectChanges();

      expect(calculate).toHaveBeenCalled();
      expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
        latitude: 11.5444, longitude: -72.907,
      }));
      expect(component.quoteResolving()).toBeTrue();
      expect(component.quoteFailure()).toBeNull();
      latestQuote().next([quote(firstMethod.id, 9000)]);
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(9000);
      expect(component.quoteFailure()).toBeNull();
    });

    it('error del geocode: termina en «unlocated»', () => {
      const { form } = mountManualForm();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      jasmine.clock().tick(500);
      expect(component.quoteFailure()).toBeNull();
      pendingGeocodes[0].error({ status: 500 });
      fixture.detectChanges();
      expect(component.quoteResolving()).toBeFalse();
      expect(component.quoteFailure()).toBe('unlocated');
    });

    it('geocode que nunca responde: el tope de 15 s (en el formulario) lo deja en «unlocated» y apaga «Ubicando…»', () => {
      const { form } = mountManualForm();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      jasmine.clock().tick(500);
      expect(form.isLocatingAddress()).toBeTrue();
      // El tope cuenta desde que sale la búsqueda.
      jasmine.clock().tick(PosShippingStepComponent.MANUAL_LOCATING_TIMEOUT_MS - 1);
      fixture.detectChanges();
      expect(component.quoteFailure()).toBeNull();
      jasmine.clock().tick(1);
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeFalse();
      expect(form.isLocatingAddress()).withContext('el chip del formulario se apaga a la vez').toBeFalse();
      expect(component.quoteFailure()).toBe('unlocated');

      // La respuesta tardía no aplica nada.
      pendingGeocodes[0].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
      fixture.detectChanges();
      expect(calculate).not.toHaveBeenCalled();
      expect(component.quoteFailure()).toBe('unlocated');
    });

    it('tras el tope, corregir una letra vuelve a «Calculando…» (sin aviso) y la nueva búsqueda cotiza', () => {
      const { form } = mountManualForm();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      jasmine.clock().tick(500 + PosShippingStepComponent.MANUAL_LOCATING_TIMEOUT_MS);
      fixture.detectChanges();
      expect(component.quoteFailure()).toBe('unlocated');

      form.form.get('address_line1')!.setValue('Carrera 7 # 32-17');
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeTrue();
      expect(component.quoteResolving()).toBeTrue();
      expect(component.quoteFailure()).withContext('nunca «sin ubicar» durante el debounce').toBeNull();

      jasmine.clock().tick(500);
      fixture.detectChanges();
      expect(component.quoteFailure()).withContext('ni con la búsqueda nueva en vuelo').toBeNull();
      pendingGeocodes[1].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
      pendingGeocodes[1].complete();
      fixture.detectChanges();
      expect(calculate).toHaveBeenCalled();
      expect(component.quoteFailure()).toBeNull();
    });

    it('reinicio del POS con el formulario ubicando: la siguiente tecla vuelve a «Calculando…»', () => {
      const { form } = mountManualForm();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeTrue();

      // Un reinicio que apaga la copia del POS sin rehidratar el formulario.
      component.manualAddressLocating.set(false);
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-17');
      fixture.detectChanges();
      expect(component.manualAddressLocating()).withContext('el formulario reemite su valor real').toBeTrue();
      expect(component.quoteFailure()).toBeNull();
    });

    it('rehidratar el envío con la búsqueda en vuelo: el formulario y el POS bajan juntos', () => {
      const { form } = mountManualForm();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      jasmine.clock().tick(500);
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeTrue();

      (component as unknown as { hydrateShipping(): void }).hydrateShipping();
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeFalse();
      pendingGeocodes[0].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
      fixture.detectChanges();
      expect(calculate).withContext('la respuesta de la dirección anterior no cotiza').not.toHaveBeenCalled();

      // Vuelve a la dirección (el reinicio regresó al primer sub-paso).
      component.goToShipSubStep(1);
      fixture.detectChanges();
      jasmine.clock().tick(600);
      const live = fixture.debugElement.query(By.directive(AddressFormFieldsComponent))
        .componentInstance as AddressFormFieldsComponent;
      live.form.markAsDirty();
      selectMunicipality(live, '44', '44001');
      live.form.get('address_line1')!.setValue('Carrera 9 # 10-11');
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeTrue();
      expect(component.quoteFailure()).toBeNull();
    });

    it('orden invertido: con la tarifa de la búsqueda vigente, la vieja más lenta no mantiene «Calculando…»', () => {
      const { form } = mountManualForm();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32');
      jasmine.clock().tick(500);
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      jasmine.clock().tick(500);
      expect(pendingGeocodes.length).toBe(2);

      pendingGeocodes[1].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
      pendingGeocodes[1].complete();
      fixture.detectChanges();
      latestQuote().next([quote(firstMethod.id, 9000)]);
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeFalse();
      expect(component.quoteResolving()).withContext('la búsqueda vieja sigue en vuelo').toBeFalse();
      expect(component.shippingCost()).toBe(9000);

      pendingGeocodes[0].next({ lat: null, lng: null });
      pendingGeocodes[0].complete();
      fixture.detectChanges();
      expect(component.quoteFailure()).toBeNull();
      expect(component.shippingCost()).toBe(9000);
    });

    it('fijar el pin con la búsqueda en vuelo: deja de «ubicar» y cotiza con el pin', () => {
      const { form } = mountManualForm();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      jasmine.clock().tick(500);
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeTrue();

      form.onLocated({ lat: 11.55, lng: -72.9 });
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeFalse();
      expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
        latitude: 11.55, longitude: -72.9,
      }));
      latestQuote().next([quote(firstMethod.id, 8000)]);
      fixture.detectChanges();
      expect(component.quoteResolving()).toBeFalse();
      expect(component.shippingCost()).toBe(8000);

      pendingGeocodes[0].next({ lat: null, lng: null });
      pendingGeocodes[0].complete();
      fixture.detectChanges();
      expect(component.quoteFailure()).toBeNull();
      expect(component.shippingCost()).toBe(8000);
    });

    it('escribir sin pausa más de 15 s no dispara el tope', () => {
      const { form } = mountManualForm();
      const base = 'Carrera 7 # 32-1';
      for (let i = 0; i < 45; i++) {
        form.form.get('address_line1')!.setValue(`${base}${i}`);
        jasmine.clock().tick(400);
        expect(component.quoteFailure()).withContext(`tecla ${i}`).toBeNull();
      }
      expect(component.manualAddressLocating()).toBeTrue();
    });

    it('sigue escribiendo: la búsqueda anterior se descarta y no hay aviso intermedio', () => {
      const { form } = mountManualForm();
      form.form.get('address_line1')!.setValue('Carrera 7 # 32');
      jasmine.clock().tick(500);
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      pendingGeocodes[0].next({ lat: null, lng: null });
      pendingGeocodes[0].complete();
      fixture.detectChanges();
      expect(component.quoteFailure()).withContext('la respuesta vieja no cuenta').toBeNull();

      jasmine.clock().tick(500);
      pendingGeocodes[1].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
      pendingGeocodes[1].complete();
      fixture.detectChanges();
      expect(calculate).toHaveBeenCalled();
      expect(component.quoteFailure()).toBeNull();
    });

    it('r3 · ida y vuelta distancia → fija → distancia con la búsqueda en vuelo: «Calculando…» y precio de la calle nueva', () => {
      const fixed: PosShippingMethod = { id: 75, name: 'Entrega rápida local', type: 'custom', is_active: true,
        distance_pricing_enabled: false };
      const { form, geocoding } = mountManualForm([firstMethod, fixed]);
      expect(component.selectedShippingMethod()?.id).toBe(firstMethod.id);

      // Dirección A ubicada y cotizada por distancia.
      form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
      jasmine.clock().tick(500);
      pendingGeocodes[0].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
      pendingGeocodes[0].complete();
      fixture.detectChanges();
      latestQuote().next([quote(firstMethod.id, 9000)]);
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(9000);

      // Se corrige la calle (B) y su búsqueda queda en vuelo.
      form.form.get('address_line1')!.setValue('Carrera 7 # 70-16');
      jasmine.clock().tick(500);
      fixture.detectChanges();
      expect(geocoding.forward).toHaveBeenCalledTimes(2);
      expect(component.quoteResolving()).toBeTrue();

      // Tarifa fija: el punto A deja de acompañar al texto B (no se guarda).
      component.selectShippingMethod(fixed);
      fixture.detectChanges();
      expect(component.requiresMapPoint()).toBeFalse();
      expect(form.form.get('latitude')!.value).toBeNull();
      expect(component.address()?.address_line1).toBe('Carrera 7 # 70-16');
      expect(component.address()?.latitude ?? null).withContext('no se persiste el punto viejo').toBeNull();
      expect(component.address()?.longitude ?? null).toBeNull();
      latestQuote().next([quote(fixed.id, 5000, 304)]);
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(5000);
      expect(component.quoteResolving()).toBeFalse();

      // La respuesta tardía de B se descarta bajo tarifa fija.
      const quotesAfterFixed = quotes.length;
      pendingGeocodes[1].next({ lat: 11.53, lng: -72.92, precision: 'exact' });
      pendingGeocodes[1].complete();
      fixture.detectChanges();
      expect(quotes.length).toBe(quotesAfterFixed);
      expect(component.shippingCost()).toBe(5000);

      // De vuelta a distancia: «Calculando…» mientras se ubica B, nunca el precio de A.
      const callsBeforeReturn = calculate.calls.count();
      component.selectShippingMethod(firstMethod);
      fixture.detectChanges();
      expect(geocoding.forward).toHaveBeenCalledTimes(3);
      expect(component.manualAddressLocating()).toBeTrue();
      expect(component.quoteResolving()).toBeTrue();
      expect(component.quoteFailure()).toBeNull();
      expect(component.canConfirm()).withContext('Cobrar deshabilitado mientras se ubica').toBeFalse();
      expect(calculate.calls.all().slice(callsBeforeReturn).some((c) => c.args[1]?.latitude === 11.5444))
        .withContext('nunca cotiza B con el punto A').toBeFalse();

      pendingGeocodes[2].next({ lat: 11.53, lng: -72.92, precision: 'exact' });
      pendingGeocodes[2].complete();
      fixture.detectChanges();
      expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
        address_line1: 'Carrera 7 # 70-16', latitude: 11.53, longitude: -72.92,
      }));
      latestQuote().next([quote(firstMethod.id, 12000)]);
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(12000);
      expect(component.quoteResolving()).toBeFalse();
      expect(component.address()?.latitude).toBe(11.53);
    });

    it('tarifa fija: «ubicando» nunca cuenta como calculando', () => {
      const fixed: PosShippingMethod = { id: 75, name: 'Entrega rápida local', type: 'custom', is_active: true,
        distance_pricing_enabled: false };
      mount(freshNoAddresses(), [fixed, firstMethod]);
      component.selectShippingMethod(fixed);
      component.onAddressLocatingChange(true);
      fixture.detectChanges();
      expect(component.requiresMapPoint()).toBeFalse();
      component.isCalculatingShipping.set(false);
      expect(component.quoteResolving()).toBeFalse();
    });

    it('de dirección manual a guardada: se olvida el «ubicando» de la manual', () => {
      mount(freshNoAddresses());
      component.onAddressLocatingChange(true);
      expect(component.quoteResolving()).toBeTrue();
      const state = freshNoAddresses();
      state.customer!.addresses = [{ id: 1, address_line1: 'Casa principal 1', city: 'Bogotá', state_province: 'Bogotá',
        country_code: 'CO', is_primary: true, latitude: 4.65, longitude: -74.05 } as any];
      fixture.componentRef.setInput('cartState', state);
      fixture.detectChanges();
      component.selectSavedAddress(1);
      fixture.detectChanges();
      expect(component.manualAddressLocating()).toBeFalse();
      latestQuote().next([quote(firstMethod.id, 7000)]);
      fixture.detectChanges();
      expect(component.quoteResolving()).toBeFalse();
      expect(component.shippingCost()).toBe(7000);
    });

    // P1-1 del release #1850: pulsar «Siguiente» con la dirección todavía
    // ubicándose destruía el formulario y dejaba «Calculando…» para siempre,
    // sin la opción de tarifa personalizada.
    describe('«Siguiente» mientras la dirección se ubica', () => {
      const typeAndAdvance = (form: AddressFormFieldsComponent, inFlight: boolean) => {
        form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
        fixture.detectChanges();
        if (inFlight) jasmine.clock().tick(500);
        expect(component.manualAddressLocating()).toBeTrue();
        expect(component.attemptNextSubStep()).toBeFalse();
        fixture.detectChanges();
        expect(component.shipSubStep()).toBe(2);
        expect(fixture.debugElement.query(By.directive(AddressFormFieldsComponent)))
          .withContext('el formulario ya no está').toBeNull();
      };
      const customRateButton = () => fixture.debugElement.query(By.css('.no-methods-alert button.custom-rate-btn'));
      /** La tarifa personalizada está a mano y, al pulsarla, el cajero pone el precio. */
      const expectCustomRateUsable = () => {
        const button = customRateButton();
        expect(button).withContext('botón «Usar tarifa personalizada»').not.toBeNull();
        expect((button.nativeElement as HTMLButtonElement).disabled).toBeFalse();
        button.triggerEventHandler('click', null);
        fixture.detectChanges();
        expect(component.manualCostOverride()).toBeTrue();
      };

      it('con el debounce armado: el POS ubica la dirección y cotiza por distancia', () => {
        const { form, geocoding } = mountManualForm();
        typeAndAdvance(form, false);

        expect(component.manualAddressLocating()).toBeFalse();
        expect(geocoding.forward).withContext('la búsqueda la retoma el POS').toHaveBeenCalledTimes(1);
        expect(component.quoteResolving()).toBeTrue();
        jasmine.clock().tick(600);
        expect(geocoding.forward).withContext('el debounce del formulario murió con él').toHaveBeenCalledTimes(1);

        pendingGeocodes[0].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
        pendingGeocodes[0].complete();
        fixture.detectChanges();
        expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
          latitude: 11.5444, longitude: -72.907,
        }));
        latestQuote().next([quote(firstMethod.id, 9000)]);
        fixture.detectChanges();
        expect(component.quoteResolving()).toBeFalse();
        expect(component.shippingCost()).toBe(9000);
        expect(customers.updateCustomerAddress).withContext('nada se guarda en la libreta').not.toHaveBeenCalled();
      });

      it('con la búsqueda en vuelo y sin resultado: «sin ubicar» con «Usar tarifa personalizada»', () => {
        const { form } = mountManualForm();
        typeAndAdvance(form, true);
        expect(pendingGeocodes.length).toBe(2);
        expect(component.quoteResolving()).toBeTrue();

        pendingGeocodes[1].next({ lat: null, lng: null });
        pendingGeocodes[1].complete();
        fixture.detectChanges();
        expect(component.quoteResolving()).toBeFalse();
        expect(component.quoteFailure()).toBe('unlocated');

        // La respuesta del formulario destruido nunca aplica.
        pendingGeocodes[0].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
        fixture.detectChanges();
        expect(calculate).not.toHaveBeenCalled();
        expectCustomRateUsable();
      });

      it('si la ubicación nunca responde: el tope la deja en «sin ubicar» con la tarifa personalizada', () => {
        const { form } = mountManualForm();
        typeAndAdvance(form, false);
        expect(component.quoteResolving()).toBeTrue();
        expect(customRateButton()).toBeNull();

        jasmine.clock().tick(PosShippingStepComponent.SAVED_ADDRESS_GEOCODE_TIMEOUT_MS);
        fixture.detectChanges();
        expect(component.quoteResolving()).toBeFalse();
        expect(component.quoteFailure()).toBe('unlocated');
        expectCustomRateUsable();
      });

      it('editar una dirección ya ubicada y avanzar en caliente: nunca cotiza con el punto viejo', () => {
        const { form, geocoding } = mountManualForm();
        form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
        fixture.detectChanges();
        jasmine.clock().tick(500);
        pendingGeocodes[0].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
        pendingGeocodes[0].complete();
        fixture.detectChanges();
        expect(component.address()?.latitude).toBe(11.5444);

        // Otra dirección: el formulario aún no responde, sus coords son las viejas.
        form.form.get('address_line1')!.setValue('Calle 15 # 9-40');
        fixture.detectChanges();
        expect(component.manualAddressLocating()).toBeTrue();
        expect(component.attemptNextSubStep()).toBeFalse();
        fixture.detectChanges();
        const callsAtAdvance = calculate.calls.count();

        expect(component.address()?.address_line1).toBe('Calle 15 # 9-40');
        expect(component.address()?.latitude).withContext('punto de la dirección anterior').toBeNull();
        expect(component.hasResolvedLocation()).toBeFalse();
        expect(component.quoteResolving()).toBeTrue();
        expect(geocoding.forward.calls.mostRecent().args[0]).toContain('Calle 15 # 9-40');

        const located = pendingGeocodes[pendingGeocodes.length - 1];
        located.next({ lat: 11.55, lng: -72.9, precision: 'exact' });
        located.complete();
        fixture.detectChanges();
        for (const call of calculate.calls.all().slice(callsAtAdvance)) {
          expect(call.args[1]?.latitude).not.toBe(11.5444);
        }
        expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
          address_line1: 'Calle 15 # 9-40', latitude: 11.55, longitude: -72.9,
        }));
        latestQuote().next([quote(firstMethod.id, 8000)]);
        fixture.detectChanges();
        expect(component.shippingCost()).toBe(8000);
        expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
      });

      it('volver al método con la ubicación pendiente: la próxima llegada a «Costo» la retoma', () => {
        const { form, geocoding } = mountManualForm();
        form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
        fixture.detectChanges();
        component.goToShipSubStep(0);
        fixture.detectChanges();
        jasmine.clock().tick(600);
        expect(geocoding.forward).not.toHaveBeenCalled();

        component.goToShipSubStep(2);
        fixture.detectChanges();
        expect(geocoding.forward).toHaveBeenCalledTimes(1);
        expect(geocoding.forward.calls.mostRecent().args[0]).toContain('Carrera 7 # 32-16');
        pendingGeocodes[0].next({ lat: null, lng: null });
        pendingGeocodes[0].complete();
        fixture.detectChanges();
        expect(component.quoteFailure()).toBe('unlocated');
        expectCustomRateUsable();
      });

      it('volver al método, entrar de nuevo a Dirección y pulsar «Siguiente»: la dirección escrita se ubica', () => {
        const { form, geocoding } = mountManualForm();
        form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
        fixture.detectChanges();
        expect(component.attemptPrevSubStep()).toBeTrue();
        fixture.detectChanges();
        jasmine.clock().tick(600);
        expect(component.shipSubStep()).toBe(0);

        expect(component.attemptNextSubStep()).toBeFalse();
        fixture.detectChanges();
        jasmine.clock().tick(600);
        fixture.detectChanges();
        expect(component.shipSubStep()).toBe(1);
        const remounted = fixture.debugElement.query(By.directive(AddressFormFieldsComponent))
          .componentInstance as AddressFormFieldsComponent;
        expect(remounted).not.toBe(form);
        expect(remounted.form.get('address_line1')!.value)
          .withContext('el formulario vuelve con lo ya escrito').toBe('Carrera 7 # 32-16');
        expect(component.attemptNextSubStep()).toBeFalse();
        fixture.detectChanges();
        expect(component.shipSubStep()).toBe(2);
        expect(component.manualAddressLocating()).toBeFalse();

        expect(geocoding.forward).toHaveBeenCalled();
        expect(geocoding.forward.calls.mostRecent().args[0]).toContain('Carrera 7 # 32-16');
        const located = pendingGeocodes[pendingGeocodes.length - 1];
        located.next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
        located.complete();
        fixture.detectChanges();
        expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
          address_line1: 'Carrera 7 # 32-16', latitude: 11.5444, longitude: -72.907,
        }));
      });

      it('pasar a tarifa fija con la búsqueda del POS en vuelo: la cancela y no reabre «Calculando…»', () => {
        const fixed: PosShippingMethod = { id: 76, name: 'Domicilio tarifa fija', type: 'custom', is_active: true,
          distance_pricing_enabled: false };
        const { form } = mountManualForm([firstMethod, fixed]);
        typeAndAdvance(form, false);
        expect(pendingGeocodes.length).toBe(1);

        component.selectShippingMethod(fixed);
        fixture.detectChanges();
        expect(component.requiresMapPoint()).toBeFalse();
        pendingGeocodes[0].next({ lat: 11.5444, lng: -72.907, precision: 'exact' });
        fixture.detectChanges();
        expect(component.address()?.latitude).withContext('la búsqueda cancelada no aplica').toBeNull();
        expect(component.manualAddressLocating()).toBeFalse();
      });

      it('volver al método con la dirección ubicándose no deja «Calculando…» ni busca nada', () => {
        const { form, geocoding } = mountManualForm();
        form.form.get('address_line1')!.setValue('Carrera 7 # 32-16');
        fixture.detectChanges();
        expect(component.manualAddressLocating()).toBeTrue();
        component.goToShipSubStep(0);
        fixture.detectChanges();
        jasmine.clock().tick(600);
        expect(component.manualAddressLocating()).toBeFalse();
        expect(geocoding.forward).not.toHaveBeenCalled();
      });
    });
  });

  // ── Hotfix envío tarifa fija (Rafael, 2026-12-10, caso POS-2026-7032):
  // «si el cliente no usa cálculo de precio por distancia, el sistema ahí no
  // intente calcular nada, sino que simplemente dé el precio que el cliente
  // tiene fijado para sus envíos». ─────────────────────────────────────────
  describe('fixed-rate method (distance_pricing_enabled = false)', () => {
    const fixedMethod: PosShippingMethod = {
      id: 75, name: 'Entrega rápida local', type: 'custom', is_active: true,
      distance_pricing_enabled: false,
    };
    const riohacha = {
      id: 5, type: 'shipping', address_line1: 'CALLE 34B#25-74', city: 'Riohacha',
      state_province: 'La Guajira', country_code: 'CO', phone_number: '3001234567',
      latitude: null, longitude: null, is_primary: true,
    };
    const freshState = (addresses: unknown[] = [riohacha]) => {
      const state = cart();
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      state.customer = { ...state.customer!, addresses } as CartState['customer'];
      return state;
    };
    let geocoding: { forward: jasmine.Spy };
    beforeEach(() => {
      geocoding = TestBed.inject(GeocodingService) as unknown as { forward: jasmine.Spy };
      geocoding.forward = jasmine.createSpy('forward').and.returnValue(
        of({ lat: 11.54, lng: -72.9, precision: 'street' }),
      );
    });

    it('(a) quotes the fixed rate for an address without coordinates, never geocodes, and lets the cashier charge', () => {
      mount(freshState(), [fixedMethod]);
      fixture.detectChanges();

      expect(component.selectedShippingMethod()?.id).toBe(75);
      expect(component.requiresMapPoint()).toBeFalse();
      expect(geocoding.forward).not.toHaveBeenCalled();
      expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
      expect(calculate).toHaveBeenCalledTimes(1);
      const sentAddress = calculate.calls.mostRecent().args[1];
      expect(sentAddress).toEqual(jasmine.objectContaining({ city: 'Riohacha', address_line1: 'CALLE 34B#25-74' }));
      expect(sentAddress.latitude).toBeUndefined();
      expect(sentAddress.longitude).toBeUndefined();

      latestQuote().next([quote(75, 8000, 301)]);
      fixture.detectChanges();

      expect(component.shippingRateId()).toBe(301);
      expect(component.shippingCost()).toBe(8000);
      expect(component.totalWithShipping()).toBe(9000);
      expect(component.canConfirm()).toBeTrue();
      component.flashValidation();
      expect(component.flashMessage()).toBe('');
      expect(component.buildShippingContext()).toEqual(jasmine.objectContaining({
        shippingMethodId: 75, shippingRateId: 301, shippingCost: 8000, shippingAddressId: 5,
      }));

      component.goToShipSubStep(2);
      fixture.detectChanges();
      const text = fixture.nativeElement.textContent as string;
      expect(text).not.toContain('No pudimos ubicar la dirección en el mapa');
      expect(text).not.toContain('Marca la ubicación');
      expect(text).not.toContain('confirma el punto en el mapa');
      expect(fixture.debugElement.query(By.css('.no-methods-alert'))).toBeNull();
      expect(fixture.debugElement.query(By.css('.cost-card'))).not.toBeNull();
    });

    it('(a) shows the saved address summary beside Cliente instead of forcing the map form', () => {
      mount(freshState(), [fixedMethod]);
      fixture.detectChanges();
      latestQuote().next([quote(75, 8000, 301)]);
      fixture.detectChanges();

      const view = renderClientDeliveryDetails();
      view.detectChanges();
      const html = view.rootNodes.map((n: Node) => n.textContent ?? '').join(' ');
      expect(html).toContain('CALLE 34B#25-74, Riohacha');
      expect(html).toContain('Usar otra dirección');
      expect(html).not.toContain('Marca la ubicación');
      view.destroy();
    });

    it('a confirmed pin on a fixed-rate method is kept and the flat cost > 0 is charged and saved', () => {
      mount(freshState([]), [fixedMethod]);
      component.onAddressChange({
        address_line1: 'CALLE 34B#25-74', address_line2: null, city: 'Riohacha',
        state_province: 'La Guajira', country_code: 'CO', postal_code: null,
        phone_number: '3001234567', latitude: 11.5444, longitude: -72.9072, pin_confirmed: true,
      }, true);
      component.addressValid.set(true);
      fixture.detectChanges();

      expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
        latitude: 11.5444, longitude: -72.9072,
      }));
      latestQuote().next([quote(75, 6500, 302)]);
      fixture.detectChanges();

      expect(component.shippingCost()).toBe(6500);
      expect(component.totalWithShipping()).toBe(7500);
      expect(component.canConfirm()).toBeTrue();
      expect(component.buildShippingContext()).toEqual(jasmine.objectContaining({
        shippingRateId: 302, shippingCost: 6500,
        shippingAddress: jasmine.objectContaining({ latitude: 11.5444, longitude: -72.9072 }),
      }));
    });

    // Hotfix pos-cliente (Rafael, 2026-12-20): «si la tienda tiene tarifa
    // fija, que no la calcule: que de una vez me diga el valor». La tarifa
    // fija depende de la zona (ciudad/departamento/código postal) y del
    // carrito, no de la calle ni del punto: editar la calle o confirmar un pin
    // en la misma ciudad conserva el valor al instante; otra ciudad recotiza.
    it('editing the street or confirming a pin keeps the fixed price instantly; another city re-quotes, never a stale or $0 cost', () => {
      mount(freshState(), [fixedMethod]);
      fixture.detectChanges();
      latestQuote().next([quote(75, 8000, 301)]);
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(8000);

      // Cashier returns to Cliente and edits the street: same zone, same price.
      component.onAddressChange({
        address_line1: 'CALLE 15#10-20', address_line2: null, city: 'Riohacha',
        state_province: 'La Guajira', country_code: 'CO', postal_code: null,
        phone_number: '3001234567', latitude: null, longitude: null,
      }, true);
      expect(component.isCalculatingShipping()).toBeFalse();
      fixture.detectChanges();
      expect(calculate).toHaveBeenCalledTimes(1);
      expect(component.shippingRateId()).toBe(301);
      expect(component.shippingCost()).toBe(8000);
      expect(component.canConfirm()).toBeTrue();

      // Then confirms a point on the map: still the configured price, no request.
      component.onAddressChange({
        address_line1: 'CALLE 15#10-20', address_line2: null, city: 'Riohacha',
        state_province: 'La Guajira', country_code: 'CO', postal_code: null,
        phone_number: '3001234567', latitude: 11.54, longitude: -72.91, pin_confirmed: true,
      }, true);
      fixture.detectChanges();
      expect(calculate).toHaveBeenCalledTimes(1);
      expect(component.shippingCost()).toBe(8000);
      expect(component.buildShippingContext()?.shippingCost).toBe(8000);

      // Another city is another zone: fresh quote, never charged with the old price.
      component.onAddressChange({
        address_line1: 'Carrera 7 # 32-16', address_line2: null, city: 'Cali',
        state_province: 'Valle del Cauca', country_code: 'CO', postal_code: null,
        phone_number: '3001234567', latitude: null, longitude: null,
      }, true);
      fixture.detectChanges();
      expect(calculate).toHaveBeenCalledTimes(2);
      expect(component.canConfirm()).toBeFalse();
      latestQuote().next([quote(75, 9000, 303)]);
      fixture.detectChanges();
      expect(component.shippingRateId()).toBe(303);
      expect(component.shippingCost()).toBe(9000);
      expect(component.totalWithShipping()).toBe(10000);
      expect(component.canConfirm()).toBeTrue();
    });

    it('a store rate that charges $0 is labelled as free shipping, not as an automatic $0', () => {
      mount(freshState(), [fixedMethod]);
      fixture.detectChanges();
      latestQuote().next([quote(75, 0, 304)]);
      fixture.detectChanges();
      component.goToShipSubStep(2);
      fixture.detectChanges();

      expect(component.isFreeConfiguredRate()).toBeTrue();
      expect(component.canConfirm()).toBeTrue();
      const label = fixture.debugElement.query(By.css('[data-testid="pos-free-shipping-label"]'));
      expect(label.nativeElement.textContent.trim()).toBe('Envío gratis (tarifa de la tienda)');
      expect(fixture.debugElement.query(By.css('.cost-card')).nativeElement.textContent)
        .not.toContain('(automático)');
    });

    it('a paid rate keeps the automatic label', () => {
      mount(freshState(), [fixedMethod]);
      fixture.detectChanges();
      latestQuote().next([quote(75, 8000, 301)]);
      fixture.detectChanges();
      component.goToShipSubStep(2);
      fixture.detectChanges();

      expect(component.isFreeConfiguredRate()).toBeFalse();
      expect(fixture.debugElement.query(By.css('[data-testid="pos-free-shipping-label"]'))).toBeNull();
      expect(fixture.debugElement.query(By.css('.cost-card')).nativeElement.textContent)
        .toContain('(automático)');
    });

    it('(b) a distance-priced method with the same address still geocodes and requires the map point', () => {
      geocoding.forward.and.returnValue(of(null));
      mount(freshState(), [firstMethod]);
      fixture.detectChanges();

      expect(component.requiresMapPoint()).toBeTrue();
      expect(geocoding.forward).toHaveBeenCalled();
      expect(calculate).not.toHaveBeenCalled();
      expect(component.canConfirm()).toBeFalse();
      component.flashValidation();
      expect(component.flashMessage()).toBe('Marca la ubicación en el mapa para calcular el envío');
      component.goToShipSubStep(2);
      fixture.detectChanges();
      expect(fixture.debugElement.query(By.css('.no-methods-alert')).nativeElement.textContent)
        .toContain('No pudimos ubicar la dirección en el mapa');
    });

    it('the address form does not geocode a typed address for a fixed-rate method, and does for a distance one', () => {
      mount(freshState([]), [fixedMethod, firstMethod]);
      component.goToShipSubStep(1);
      fixture.detectChanges();
      const form = () => fixture.debugElement.query(By.directive(AddressFormFieldsComponent))
        .componentInstance as AddressFormFieldsComponent;
      expect(component.selectedShippingMethod()?.id).toBe(75);
      expect(form().geocodeAddress()).toBeFalse();

      component.selectShippingMethod(firstMethod, { advance: false });
      fixture.detectChanges();
      expect(form().geocodeAddress()).toBeTrue();
    });

    it('an incomplete saved address (form open) is still located once a distance-priced method is auto-selected', () => {
      customers.updateCustomerAddress.and.returnValue(of({ id: 5 }));
      const incomplete = { ...riohacha, state_province: null };
      mount(freshState([incomplete]), [firstMethod]);
      fixture.detectChanges();

      expect(component.addressEditing()).toBeTrue();
      expect(component.selectedShippingMethod()?.id).toBe(1);
      expect(geocoding.forward).toHaveBeenCalledTimes(1);
      expect(component.address()?.latitude).toBe(11.54);
    });

    it('opening a saved address only to edit it never geocodes it, even when switching to a distance method', () => {
      const other = { ...riohacha, id: 6, is_primary: false, address_line1: 'CALLE 15#10-20' };
      mount(freshState([{ ...riohacha, latitude: 11.5, longitude: -72.9 }, other]), [fixedMethod, firstMethod]);
      fixture.detectChanges();
      component.editSavedAddress(6);
      component.selectShippingMethod(firstMethod, { advance: false });
      fixture.detectChanges();

      expect(geocoding.forward).not.toHaveBeenCalled();
      expect(customers.updateCustomerAddress).not.toHaveBeenCalled();
    });

    it('switching from a fixed-rate method to a distance-priced one locates the saved address as before', () => {
      customers.updateCustomerAddress.and.returnValue(of({ id: 5 }));
      mount(freshState(), [fixedMethod, firstMethod]);
      fixture.detectChanges();
      expect(geocoding.forward).not.toHaveBeenCalled();

      component.selectShippingMethod(firstMethod);
      fixture.detectChanges();

      expect(geocoding.forward).toHaveBeenCalledTimes(1);
      expect(component.address()?.latitude).toBe(11.54);
      expect(component.requiresMapPoint()).toBeTrue();
      expect(customers.updateCustomerAddress).toHaveBeenCalledWith(5, { latitude: '11.54', longitude: '-72.9' });
    });
  });

  describe('QUI-1255 — mismo cliente editado en el checkout', () => {
    const T0 = '2026-12-01T10:00:00.000Z';
    const T1 = '2026-12-01T10:05:00.000Z';
    /** Misma persona (id 99) con otro `updated_at` y los cambios dados. */
    const edited = (
      base: CartState,
      updatedAt: string,
      patch: Record<string, unknown> = {},
    ): CartState => ({
      ...base,
      customer: { ...base.customer!, updated_at: updatedAt, ...patch },
    } as unknown as CartState);
    const withAddresses = (base: CartState, line1For33: string) => [
      ...base.customer!.addresses!.filter((a) => a.id !== 33),
      { ...originalAddress, id: 33, is_primary: false, address_line1: line1For33 },
    ];

    const newSale = (patch: Record<string, unknown> = {}): CartState => {
      const state = edited(cart(), T0, patch);
      state.shippingContext = undefined;
      state.linkedOrderId = null;
      return state;
    };

    // Revisión r2 (H1): la edición rápida reponía la fila guardada y borraba en
    // silencio la calle y el punto que el cajero ya había corregido en «Envío».
    it('dirección guardada corregida en «Envío»: editar el cliente conserva la corrección, el punto confirmado y su costo', () => {
      const state = newSale({ preferred_address_id: 33 });
      mount(state);
      expect(component.addressId()).toBe(33);
      const corrected = {
        ...originalAddress, address_line1: 'Carrera corregida 99',
        latitude: 4.7001, longitude: -74.0501, pin_confirmed: true,
      };
      component.onAddressChange(corrected, true);
      fixture.detectChanges();
      latestQuote().next([quote(firstMethod.id, 9300)]);
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(9300);

      fixture.componentRef.setInput('cartState', edited(state, T1, { phone: '3119998877' }));
      fixture.detectChanges();

      expect(component.address()).toEqual(corrected);
      expect(component.addressId()).toBe(33);
      expect(component.addressPinConfirmed()).toBeTrue();
      // Todo cambio del carrito vuelve a cotizar una venta nueva: la cotización
      // vigente tiene que ser la de la dirección corregida, no la guardada.
      expect(calculate.calls.mostRecent().args[1]).toEqual(jasmine.objectContaining({
        address_line1: 'Carrera corregida 99', latitude: 4.7001, longitude: -74.0501,
      }));
      latestQuote().next([quote(firstMethod.id, 9300)]);
      fixture.detectChanges();
      expect(component.shippingCost()).toBe(9300);
    });

    it('editando una orden: ni la ficha ni la facturación del cliente reemplazan su dirección de envío', () => {
      const base = edited(cart(), T0);
      mount(base);
      const addressBefore = component.address();
      calculate.calls.reset();

      fixture.componentRef.setInput('cartState', edited(base, T1, {
        addresses: withAddresses(base, 'Carrera nueva 99'),
        billing_address: { ...originalAddress, id: 33, address_line1: 'Facturación nueva 7' },
      }));
      fixture.detectChanges();

      expect(component.address()).toEqual(addressBefore);
      expect(component.addressId()).toBe(33);
      expect(component.selectedShippingMethod()?.id).toBe(7);
      expect(component.shippingRateId()).toBe(88);
      expect(component.shippingCost()).toBe(12500.5);
      expect(calculate).not.toHaveBeenCalled();
    });

    it('sin dirección activa ni escrita: el teléfono nuevo llega a initialAddress()', () => {
      const state = newSale({ addresses: [] });
      mount(state);
      expect(component.addressId()).toBeNull();
      expect(component.initialAddress()?.phone_number).toBe('3001234567');

      fixture.componentRef.setInput('cartState', edited(state, T1, { phone: '3119998877' }));
      fixture.detectChanges();

      expect(component.initialAddress()?.phone_number).toBe('3119998877');
      expect(calculate).not.toHaveBeenCalled();
    });

    it('un teléfono ya escrito en la dirección de entrega no se pisa con el del cliente', () => {
      const state = newSale({ addresses: [] });
      mount(state);
      component.onAddressChange({
        address_line1: null, address_line2: null, city: null, state_province: null,
        country_code: 'CO', postal_code: null, phone_number: '3201112233',
        latitude: null, longitude: null,
      }, true);

      fixture.componentRef.setInput('cartState', edited(state, T1, { phone: '3119998877' }));
      fixture.detectChanges();

      expect(component.initialAddress()?.phone_number).toBe('3001234567');
      expect(component.address()?.phone_number).toBe('3201112233');
    });

    it('control negativo: mismo updated_at sin dirección no cambia el teléfono inicial', () => {
      const state = newSale({ addresses: [] });
      mount(state);

      fixture.componentRef.setInput('cartState', edited(state, T0, { phone: '3119998877' }));
      fixture.detectChanges();

      expect(component.initialAddress()?.phone_number).toBe('3001234567');
    });
  });
});

describe('posShippingRateIdForPayload', () => {
  it('sends the rate only when there is one and the cost is not manual', () => {
    expect(posShippingRateIdForPayload({ shippingRateId: 5, manualCostOverride: false })).toBe(5);
    expect(posShippingRateIdForPayload({ shippingRateId: 5 })).toBe(5);
    expect(posShippingRateIdForPayload({ shippingRateId: 5, manualCostOverride: true })).toBe(5);
    expect(posShippingRateIdForPayload({ shippingRateId: null })).toBeUndefined();
    expect(posShippingRateIdForPayload(null)).toBeUndefined();
  });
});
