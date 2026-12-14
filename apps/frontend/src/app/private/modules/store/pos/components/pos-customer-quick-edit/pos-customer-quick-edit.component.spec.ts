import { Component, input, output } from '@angular/core';
import { ComponentFixture, TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { of, throwError } from 'rxjs';

import {
  AddressFormFieldsComponent,
  type AddressPayload,
} from '../../../../../../shared/components';
import { CurrencyFormatService } from '../../../../../../shared/pipes/currency';
import { CustomersService } from '../../../customers/services/customers.service';
import type { PosCustomer } from '../../models/customer.model';
import { PosCustomerService } from '../../services/pos-customer.service';
import { PosCustomerQuickEditComponent } from './pos-customer-quick-edit.component';

@Component({
  selector: 'app-address-form-fields',
  standalone: true,
  template: `<div data-testid="address-form-stub"></div>`,
})
class AddressFormFieldsStubComponent {
  readonly initialAddress = input<AddressPayload | null>(null);
  readonly compact = input<boolean>(false);
  readonly showPhone = input<boolean>(true);
  readonly geocodeAddress = input<boolean>(true);
  readonly showErrors = input<boolean>(false);
  readonly addressChange = output<AddressPayload>();
  readonly validChange = output<boolean>();
}

/**
 * QUI-1255 — Formulario compacto inline de edición rápida del cliente dentro
 * del checkout del POS.
 */
describe('PosCustomerQuickEditComponent (QUI-1255)', () => {
  let fixture: ComponentFixture<PosCustomerQuickEditComponent>;
  let component: PosCustomerQuickEditComponent;
  let posCustomerService: jasmine.SpyObj<PosCustomerService>;
  let customersService: jasmine.SpyObj<CustomersService>;

  const baseCustomer: PosCustomer = {
    id: 7,
    email: 'camila@test.co',
    first_name: 'Camila',
    last_name: 'Torres',
    phone: '3001112233',
    document_type: 'CC',
    document_number: '52123456',
    person_type: 'NATURAL',
    tax_regime: null,
    is_withholding_agent: false,
    addresses: [
      {
        id: 55,
        address_line1: 'Cra 10 # 5-20',
        city: 'Riohacha',
        country_code: 'CO',
        type: 'shipping',
        is_primary: true,
      },
    ],
    preferred_address_id: 55,
    created_at: new Date('2026-01-01'),
    updated_at: new Date('2026-01-01'),
  };

  const fullFromServer: PosCustomer = {
    ...baseCustomer,
    tax_regime: 'SIMPLIFICADO',
    billing_address: {
      id: 91,
      address_line1: 'Calle 12 # 4-10',
      city: 'Riohacha',
      state_province: 'La Guajira',
      country_code: 'CO',
      municipality_code: '44001',
      type: 'billing',
      is_primary: false,
    },
  };

  function setup(serverProfile: PosCustomer | null = fullFromServer): void {
    posCustomerService = jasmine.createSpyObj<PosCustomerService>('PosCustomerService', [
      'fetchCustomerById',
      'quickEditCustomer',
    ]);
    posCustomerService.fetchCustomerById.and.returnValue(of(serverProfile));
    posCustomerService.quickEditCustomer.and.callFake((_id, updates, prev) =>
      of({
        ...(prev ?? baseCustomer),
        ...updates,
        updated_at: new Date('2026-12-14T18:00:00Z'),
      } as PosCustomer),
    );

    customersService = jasmine.createSpyObj<CustomersService>('CustomersService', [
      'createCustomerAddress',
      'updateCustomerAddress',
    ]);
    customersService.createCustomerAddress.and.returnValue(
      of({ id: 102, address_line1: 'Cra 7 # 1-1', city: 'Bogotá' }),
    );
    customersService.updateCustomerAddress.and.returnValue(
      of({ id: 91, address_line1: 'Calle 99 # 1-2', city: 'Bogotá' }),
    );

    TestBed.configureTestingModule({
      imports: [PosCustomerQuickEditComponent],
      providers: [
        { provide: PosCustomerService, useValue: posCustomerService },
        { provide: CustomersService, useValue: customersService },
        {
          provide: CurrencyFormatService,
          useValue: {
            loadCurrency: () => {},
            format: (n: number) => String(n),
            currencyFormatStyle: () => 'dot_comma',
            currencyDecimals: () => 0,
          },
        },
      ],
    })
      .overrideComponent(PosCustomerQuickEditComponent, {
        remove: { imports: [AddressFormFieldsComponent] },
        add: { imports: [AddressFormFieldsStubComponent] },
      })
      .compileComponents();

    fixture = TestBed.createComponent(PosCustomerQuickEditComponent);
    component = fixture.componentInstance;
    fixture.componentRef.setInput('customer', baseCustomer);
    fixture.detectChanges();
  }

  it('precarga datos principales, hidrata dirección fiscal y deja ambos desplegables cerrados', () => {
    setup();

    expect(component.form.controls.first_name.value).toBe('Camila');
    expect(component.form.controls.phone.value).toBe('3001112233');
    expect(component.form.controls.tax_regime.value).toBe('SIMPLIFICADO');
    expect(component.fiscalOpen()).toBeFalse();
    expect(component.billingAddressOpen()).toBeFalse();
    expect(
      fixture.nativeElement.querySelector('[data-testid="address-form-stub"]'),
    ).toBeNull();
    expect(component.billingAddressSummary()).toContain('Calle 12 # 4-10');
  });

  it('abrir los desplegables muestra Datos fiscales y monta la dirección de facturación', () => {
    setup();

    const fiscalBtn = fixture.nativeElement.querySelector(
      '[data-testid="quick-edit-fiscal-toggle"]',
    ) as HTMLButtonElement;
    const addressBtn = fixture.nativeElement.querySelector(
      '[data-testid="quick-edit-billing-address-toggle"]',
    ) as HTMLButtonElement;

    fiscalBtn.click();
    addressBtn.click();
    fixture.detectChanges();

    expect(component.fiscalOpen()).toBeTrue();
    expect(component.billingAddressOpen()).toBeTrue();
    expect(fiscalBtn.getAttribute('aria-expanded')).toBe('true');
    expect(addressBtn.getAttribute('aria-expanded')).toBe('true');
    expect(
      fixture.nativeElement.querySelector('[data-testid="address-form-stub"]'),
    ).not.toBeNull();
  });

  it('valida documento, correo y persona jurídica antes de enviar (sin llamar al servidor)', () => {
    setup();

    component.form.controls.email.setValue('correo-malo');
    component.form.controls.identity.setValue({
      documentType: 'CC',
      documentNumber: 'ABC',
    });
    component.onSubmit();
    fixture.detectChanges();

    expect(posCustomerService.quickEditCustomer).not.toHaveBeenCalled();
    expect(component.visibleError('email')).toContain('correo válido');
    expect(component.visibleError('document')).toContain('Número inválido');
  });

  it('calcula y muestra el DV al elegir NIT y lo envía en el PATCH', () => {
    setup();
    const saved = jasmine.createSpy('saved');
    component.saved.subscribe(saved);

    component.form.controls.identity.setValue({
      documentType: 'NIT',
      documentNumber: '900123456',
    });
    fixture.detectChanges();

    const dvHint = fixture.nativeElement.querySelector(
      '[data-testid="quick-edit-nit-dv"]',
    ) as HTMLElement | null;
    expect(dvHint?.textContent).toContain('8');

    component.onSubmit();

    expect(posCustomerService.quickEditCustomer).toHaveBeenCalledWith(
      7,
      jasmine.objectContaining({
        document_type: 'NIT',
        document_number: '900123456',
        verification_digit: '8',
      }),
      jasmine.anything(),
    );
    expect(saved).toHaveBeenCalled();
  });

  it('guardar un cambio de teléfono llama a quick-edit sin tocar /store/addresses y emite el cliente actualizado', () => {
    setup();
    const saved = jasmine.createSpy('saved');
    component.saved.subscribe(saved);

    component.form.controls.phone.setValue('3009998877');
    component.onSubmit();

    expect(posCustomerService.quickEditCustomer).toHaveBeenCalledWith(
      7,
      { first_name: 'Camila', last_name: 'Torres', phone: '3009998877' },
      jasmine.objectContaining({ id: 7 }),
    );
    expect(customersService.createCustomerAddress).not.toHaveBeenCalled();
    expect(customersService.updateCustomerAddress).not.toHaveBeenCalled();
    expect(saved).toHaveBeenCalledWith(
      jasmine.objectContaining({
        id: 7,
        phone: '3009998877',
        billing_address: jasmine.objectContaining({ id: 91 }),
      }),
    );
  });

  it('editar la dirección fiscal existente llama a PATCH /store/addresses/:id y actualiza billing_address', () => {
    setup();
    const saved = jasmine.createSpy('saved');
    component.saved.subscribe(saved);

    component.toggleBillingAddress();
    fixture.detectChanges();

    const stub = fixture.debugElement.query(
      By.directive(AddressFormFieldsStubComponent),
    ).componentInstance as AddressFormFieldsStubComponent;
    const editedAddress: AddressPayload = {
      address_line1: 'Calle 99 # 1-2',
      address_line2: null,
      city: 'Bogotá',
      state_province: 'Cundinamarca',
      country_code: 'CO',
      postal_code: null,
      phone_number: null,
      latitude: null,
      longitude: null,
      municipality_code: '11001',
    };
    stub.addressChange.emit(editedAddress);
    stub.validChange.emit(true);

    component.onSubmit();

    expect(customersService.updateCustomerAddress).toHaveBeenCalledWith(
      91,
      jasmine.objectContaining({
        address_line_1: 'Calle 99 # 1-2',
        city: 'Bogotá',
        municipality_code: '11001',
      }),
    );
    expect(saved).toHaveBeenCalledWith(
      jasmine.objectContaining({
        billing_address: jasmine.objectContaining({
          id: 91,
          address_line1: 'Calle 99 # 1-2',
          type: 'billing',
        }),
      }),
    );
  });

  it('crear una dirección fiscal nueva envía POST /store/addresses con type="billing" y sin is_primary', () => {
    setup({ ...baseCustomer, billing_address: null });
    const saved = jasmine.createSpy('saved');
    component.saved.subscribe(saved);

    component.toggleBillingAddress();
    fixture.detectChanges();

    const stub = fixture.debugElement.query(
      By.directive(AddressFormFieldsStubComponent),
    ).componentInstance as AddressFormFieldsStubComponent;
    stub.addressChange.emit({
      address_line1: 'Cra 7 # 1-1',
      address_line2: null,
      city: 'Bogotá',
      state_province: 'Cundinamarca',
      country_code: 'CO',
      postal_code: null,
      phone_number: null,
      latitude: null,
      longitude: null,
      municipality_code: '11001',
    });
    stub.validChange.emit(true);

    component.onSubmit();

    expect(customersService.createCustomerAddress).toHaveBeenCalledWith(
      jasmine.objectContaining({
        type: 'billing',
        customer_id: 7,
        address_line_1: 'Cra 7 # 1-1',
      }),
    );
    const createdDto = customersService.createCustomerAddress.calls.mostRecent().args[0];
    expect(createdDto.is_primary).toBeUndefined();
    expect(saved).toHaveBeenCalledWith(
      jasmine.objectContaining({
        billing_address: jasmine.objectContaining({ id: 102, type: 'billing' }),
      }),
    );
  });

  it('muestra el error honesto cuando el servidor rechaza la edición (409)', () => {
    setup();
    const saved = jasmine.createSpy('saved');
    component.saved.subscribe(saved);
    posCustomerService.quickEditCustomer.and.returnValue(
      throwError(() => ({
        status: 409,
        error: {
          error_code: 'CUST_GENERIC_READONLY_001',
          message: 'Consumidor final compartido',
        },
      })),
    );

    component.form.controls.phone.setValue('3009998877');
    component.onSubmit();
    fixture.detectChanges();

    const alert = fixture.nativeElement.querySelector(
      '[data-testid="quick-edit-error"]',
    ) as HTMLElement | null;
    expect(alert?.textContent).toContain('Consumidor final');
    expect(saved).not.toHaveBeenCalled();
  });

  it('Cancelar emite cancelled sin guardar cambios', () => {
    setup();
    const cancelled = jasmine.createSpy('cancelled');
    component.cancelled.subscribe(cancelled);

    component.onCancel();

    expect(cancelled).toHaveBeenCalled();
    expect(posCustomerService.quickEditCustomer).not.toHaveBeenCalled();
  });

  it('si persisten los datos principales pero falla la dirección de facturación, informa el error y deja el desplegable abierto', () => {
    setup();
    const saved = jasmine.createSpy('saved');
    component.saved.subscribe(saved);
    customersService.updateCustomerAddress.and.returnValue(
      throwError(() => ({ status: 500 })),
    );

    component.toggleBillingAddress();
    fixture.detectChanges();

    const stub = fixture.debugElement.query(
      By.directive(AddressFormFieldsStubComponent),
    ).componentInstance as AddressFormFieldsStubComponent;
    stub.addressChange.emit({
      address_line1: 'Calle 99 # 1-2',
      address_line2: null,
      city: 'Bogotá',
      state_province: 'Cundinamarca',
      country_code: 'CO',
      postal_code: null,
      phone_number: null,
      latitude: null,
      longitude: null,
      municipality_code: '11001',
    });
    stub.validChange.emit(true);

    component.onSubmit();
    fixture.detectChanges();

    const alert = fixture.nativeElement.querySelector(
      '[data-testid="quick-edit-error"]',
    ) as HTMLElement | null;
    expect(alert?.textContent).toContain('dirección de facturación');
    expect(component.billingAddressOpen()).toBeTrue();
    expect(saved).not.toHaveBeenCalled();
  });
});
