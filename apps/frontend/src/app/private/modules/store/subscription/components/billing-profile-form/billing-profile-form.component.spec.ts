import { Component, input, output, provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of, throwError } from 'rxjs';

import {
  AddressFormFieldsComponent,
  AddressPayload,
} from '../../../../../../shared/components/address-form-fields/address-form-fields.component';
import {
  BillingProfileStatus,
  StoreSubscriptionService,
} from '../../services/store-subscription.service';
import { BillingProfileFormComponent } from './billing-profile-form.component';

@Component({ selector: 'app-address-form-fields', standalone: true, template: '' })
class AddressStubComponent {
  readonly initialAddress = input<AddressPayload | null>(null);
  readonly showErrors = input(false);
  readonly showPhone = input(true);
  readonly addressChange = output<AddressPayload>();
}

describe('BillingProfileFormComponent (QUI-1502)', () => {
  const PROFILE: BillingProfileStatus['profile'] = {
    legal_name: 'Empresa de Prueba SAS',
    tax_id: '900123456-8',
    document_type: '31',
    person_type: '1',
    email: null,
    address: {
      address_line1: 'Calle 1 # 2-3',
      city: 'Riohacha',
      state_province: 'La Guajira',
      municipality_code: '44001',
      country_code: 'CO',
    },
  };
  let service: jasmine.SpyObj<StoreSubscriptionService>;

  function create(status: Partial<BillingProfileStatus> = {}) {
    service.getBillingProfile.and.returnValue(
      of({ enabled: true, complete: false, locked: false, profile: PROFILE, ...status }),
    );
    const fixture = TestBed.createComponent(BillingProfileFormComponent);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const type = (name: string, value: string) => {
      const field = root.querySelector<HTMLInputElement>(`input[name="${name}"]`)!;
      field.value = value;
      field.dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    const person = (value: string) => {
      const select = root.querySelector('select')!;
      select.value = value;
      select.dispatchEvent(new Event('change'));
      fixture.detectChanges();
    };
    return { fixture, form: fixture.componentInstance, text: () => root.textContent ?? '', type, person };
  }

  beforeEach(() => {
    service = jasmine.createSpyObj<StoreSubscriptionService>('subscriptions', ['getBillingProfile']);
    TestBed.configureTestingModule({
      imports: [BillingProfileFormComponent],
      providers: [
        provideZonelessChangeDetection(),
        provideRouter([]),
        { provide: StoreSubscriptionService, useValue: service },
      ],
    });
    TestBed.overrideComponent(BillingProfileFormComponent, {
      remove: { imports: [AddressFormFieldsComponent] },
      add: { imports: [AddressStubComponent] },
    });
  });

  it('starts from what is on file, asks only for what is missing and answers the data', () => {
    const { form, fixture, text, type } = create();
    expect(text()).not.toContain('es obligatorio');

    expect(form.submit()).toBeNull();
    fixture.detectChanges();
    expect(text()).toContain('El correo es obligatorio');
    expect(text()).not.toContain('Completa la dirección');

    type('email', ' facturas@example.com ');
    expect(form.submit()).toEqual({
      legal_name: 'Empresa de Prueba SAS',
      tax_id: '900123456',
      document_type: '31',
      person_type: '1',
      tax_regime: '49',
      email: 'facturas@example.com',
      address: {
        address_line1: 'Calle 1 # 2-3',
        address_line2: undefined,
        city: 'Riohacha',
        state_province: 'La Guajira',
        municipality_code: '44001',
        country_code: 'CO',
        postal_code: undefined,
      },
    });
  });

  it('keeps the VAT regime on file, if the server takes it', () => {
    const regime = (tax_regime: string) => {
      const { form } = create({ profile: { ...PROFILE, email: 'a@example.com', tax_regime } });
      return form.submit()?.tax_regime;
    };
    expect(regime('48')).toBe('48');
    expect(regime('COMUN')).toBe('49');
  });

  it('with nothing on file it marks everything, the address included', () => {
    const { form, fixture, text } = create({ profile: null });
    expect(form.submit()).toBeNull();
    fixture.detectChanges();
    expect(text()).toContain('La razón social es obligatoria');
    expect(text()).toContain('El NIT es obligatorio');
    expect(text()).toContain('Completa la dirección, el departamento y el municipio');
  });

  it('an ID card never becomes the NIT of a company', () => {
    const { form, type, person } = create({ profile: null });
    person('2');
    expect(form.documentType()).toBe('13');
    type('tax_id', '1020304050');

    person('1');
    expect(form.documentType()).toBe('31');
    expect(form.taxId()).toBe('');

    person('2');
    expect(form.documentType()).toBe('13');
    expect(form.taxId()).toBe('1020304050');
  });

  it('sends to Fiscal when that module owns the data', () => {
    const { form, text } = create({ locked: true });
    expect(text()).toContain('Ir a Fiscal');
    expect(form.ready()).toBeFalse();
    expect(form.submit()).toBeNull();
  });

  it('offers to retry when it cannot be read', () => {
    service.getBillingProfile.and.returnValue(throwError(() => ({ status: 0 })));
    const fixture = TestBed.createComponent(BillingProfileFormComponent);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('No pudimos cargar');
    expect(fixture.componentInstance.ready()).toBeFalse();
  });
});
