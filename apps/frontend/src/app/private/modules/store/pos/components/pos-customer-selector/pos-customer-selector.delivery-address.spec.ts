import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideZonelessChangeDetection, signal } from '@angular/core';
import { firstValueFrom, of, throwError } from 'rxjs';

import { PosCustomerSelectorComponent } from './pos-customer-selector.component';
import { PosCustomerService } from '../../services/pos-customer.service';
import { CustomersService } from '../../../customers/services/customers.service';
import { ToastService } from '../../../../../../shared/components/toast/toast.service';
import { PosCustomer } from '../../models/customer.model';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency/currency.pipe';
import {
  AddressFormFieldsComponent,
  AddressPayload,
} from '../../../../../../shared/components/address-form-fields/address-form-fields.component';
import { DianMunicipalityLookupService } from '../../../../../../shared/services/dian-municipality-lookup.service';
import { GeocodingService } from '../../../../ecommerce/services/geocoding.service';

/**
 * Hotfix pos-cliente (Rafael, 2026-12-20) — «Cuando yo cree el cliente, ahí
 * mismo me debe permitir agregar la dirección, de forma rápida y fácil».
 *
 * Como cajero en el POS, en una venta a domicilio con cliente nuevo, escribo
 * su dirección en el mismo formulario de «Crear cliente»; al guardar queda el
 * cliente creado, la dirección guardada y elegida para la entrega.
 */
describe('PosCustomerSelectorComponent — cliente nuevo con dirección de entrega', () => {
  let fixture: ComponentFixture<PosCustomerSelectorComponent>;
  let component: PosCustomerSelectorComponent;
  let service: jasmine.SpyObj<PosCustomerService>;
  let customers: jasmine.SpyObj<CustomersService>;
  let toast: jasmine.SpyObj<ToastService>;
  let emitted: PosCustomer[];

  const created: PosCustomer = {
    id: 321, email: '', first_name: 'Ana', last_name: 'Ruiz', phone: '3001112233', addresses: [],
    created_at: new Date(), updated_at: new Date(),
  };
  const address: AddressPayload = {
    address_line1: 'Calle 5 # 10-20 ', address_line2: null, city: 'Cali',
    state_province: 'Valle del Cauca', country_code: 'CO', postal_code: null,
    phone_number: null, latitude: null, longitude: null, municipality_code: '76001',
  };

  const mount = (delivery = true) => {
    fixture = TestBed.createComponent(PosCustomerSelectorComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('deliveryAddress', delivery);
    fixture.componentRef.setInput('deliveryRequiresLocation', false);
    fixture.componentRef.setInput('initialView', 'search');
    fixture.detectChanges();
    component.setActiveTab('create');
    fixture.detectChanges();
    emitted = [];
    component.customerSelected.subscribe((c) => emitted.push(c));
    component.form.patchValue({ firstName: 'Ana', lastName: 'Ruiz', phone: '3001112233' });
  };

  beforeEach(() => {
    service = jasmine.createSpyObj<PosCustomerService>('PosCustomerService', [
      'searchCustomers', 'topCustomers', 'resolveCustomer',
    ]);
    service.topCustomers.and.returnValue(of([]));
    service.resolveCustomer.and.returnValue(
      of({ customer: created, was_created: true, was_updated: false, matched_by: null, document_conflict: false }),
    );
    customers = jasmine.createSpyObj<CustomersService>('CustomersService', ['createCustomerAddress']);
    customers.createCustomerAddress.and.returnValue(of({ id: 777 }));
    toast = jasmine.createSpyObj('ToastService', ['success', 'error', 'info', 'warning']);
    TestBed.configureTestingModule({
      imports: [PosCustomerSelectorComponent],
      providers: [
        provideZonelessChangeDetection(),
        { provide: PosCustomerService, useValue: service },
        { provide: CustomersService, useValue: customers },
        { provide: ToastService, useValue: toast },
        {
          provide: CurrencyFormatService,
          useValue: { currencySymbol: signal('$'), currencyDecimals: signal(2), loadCurrency: () => {}, format: (v: number) => `$${v}` },
        },
        { provide: GeocodingService, useValue: { forward: () => of(null), reverse: () => of(null), municipalityCenter: () => of(null) } },
        {
          provide: DianMunicipalityLookupService,
          useValue: {
            listDepartments: () => of([]), listByDepartment: () => of([]),
            resolveByCode: () => of(null), resolveByName: () => of(null), setBaseUrl: () => {},
          },
        },
      ],
    });
    TestBed.overrideComponent(AddressFormFieldsComponent, { set: { template: '', imports: [] } });
  });

  it('muestra la sección «Dirección de entrega» en «Crear» solo si la venta es a domicilio', () => {
    mount(true);
    const section = fixture.nativeElement.querySelector('[data-testid="new-customer-delivery-address"]');
    expect(section).toBeTruthy();
    expect(section.textContent).toContain('Dirección de entrega');
    expect(section.textContent).toContain('Opcional');

    fixture.componentRef.setInput('deliveryAddress', false);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('[data-testid="new-customer-delivery-address"]')).toBeNull();
  });

  it('crea el cliente, guarda su dirección y lo emite con ella elegida en un solo paso', async () => {
    mount();
    component.onDeliveryAddressChange(address);
    component.deliveryDraftValid.set(true);
    component.deliveryRefForm.controls.reference.setValue('Barrio El Prado');

    const resolved = await firstValueFrom(component.resolveIfNeeded());

    expect(resolved).toBeTrue();
    expect(customers.createCustomerAddress).toHaveBeenCalledTimes(1);
    const dto = customers.createCustomerAddress.calls.mostRecent().args[0];
    expect(dto).toEqual(jasmine.objectContaining({
      address_line_1: 'Calle 5 # 10-20',
      address_line_2: 'Barrio El Prado',
      city: 'Cali',
      state: 'Valle del Cauca',
      country: 'CO',
      type: 'shipping',
      customer_id: 321,
      is_primary: true,
      municipality_code: '76001',
      phone_number: '3001112233',
    }));
    expect(emitted.length).toBe(1);
    expect(emitted[0].id).toBe(321);
    expect(emitted[0].preferred_address_id).toBe(777);
    expect(emitted[0].addresses?.map((a) => a.id)).toEqual([777]);
    expect(emitted[0].addresses?.[0]).toEqual(jasmine.objectContaining({
      address_line1: 'Calle 5 # 10-20', city: 'Cali', state_province: 'Valle del Cauca',
      phone_number: '3001112233', is_primary: true,
    }));
    // El formulario de dirección queda limpio para el siguiente cliente.
    expect(component.deliveryDraft()).toBeNull();
    expect(component.deliveryRefForm.controls.reference.value).toBe('');
  });

  it('sin dirección escrita (es opcional) crea el cliente como siempre', async () => {
    mount();
    const resolved = await firstValueFrom(component.resolveIfNeeded());
    expect(resolved).toBeTrue();
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
    expect(emitted[0].preferred_address_id).toBeUndefined();
  });

  it('una dirección a medias no deja guardar: pide completarla o dejarla en blanco', async () => {
    mount();
    component.onDeliveryAddressChange({ ...address, city: null });
    component.deliveryDraftValid.set(false);

    const resolved = await firstValueFrom(component.resolveIfNeeded());

    expect(resolved).toBeFalse();
    expect(service.resolveCustomer).not.toHaveBeenCalled();
    expect(component.showDeliveryErrors()).toBeTrue();
    expect(toast.info).toHaveBeenCalled();
    expect(emitted.length).toBe(0);
  });

  it('si la dirección no se puede guardar, el cliente sigue y se avisa', async () => {
    mount();
    customers.createCustomerAddress.and.returnValue(throwError(() => new Error('403')));
    component.onDeliveryAddressChange(address);
    component.deliveryDraftValid.set(true);

    const resolved = await firstValueFrom(component.resolveIfNeeded());

    expect(resolved).toBeTrue();
    expect(emitted[0].id).toBe(321);
    expect(emitted[0].preferred_address_id).toBeUndefined();
    expect(toast.warning).toHaveBeenCalled();
  });

  it('fuera de domicilio no ofrece ni guarda dirección', async () => {
    mount(false);
    component.onDeliveryAddressChange(address);
    component.deliveryDraftValid.set(true);
    await firstValueFrom(component.resolveIfNeeded());
    expect(customers.createCustomerAddress).not.toHaveBeenCalled();
  });
});
